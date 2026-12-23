import { HandBackInput, HandoffIssueInput, HandoffRedeemInput, OUTSIDE_LINK_TOKEN_RE, OutsideBriefInput, OutsideMarkInput, OutsideResultInput } from '@yoda/shared'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import type { AttachmentStoredHook } from '../attachments/service.js'
import { readUpload } from '../attachments/upload.js'
import { HttpError, notFound, requireStaff } from '../auth/plugin.js'
import { handoffBundle } from '../handoffs/bundle.js'
import { outsideBrief, pasteResult } from '../handoffs/outside.js'
import {
  authenticateOutsideLink,
  issueOutsideLink,
  outsideLinkStatus,
  postOutsideLinkResult,
  revokeOutsideLink,
  storeOutsideLinkFile,
} from '../handoffs/outside-links.js'
import {
  authenticateHandoff,
  clearOutside,
  handBack,
  issueHandoff,
  markOutside,
  outsideView,
  redeemHandoff,
  releaseHandoff,
  revokeHandoff,
  type HandoffCtx,
} from '../handoffs/service.js'
import { outsideLinkTokenHash } from '../handoffs/tokens.js'
import { takeLimit } from '../local/http.js'
import { RateLimiter } from '../settings/rate-limit.js'

const IdParams = z.object({ id: z.string().uuid() })
const LinkTokenParams = z.object({ token: z.string().min(1).max(200) })
const MIN = 60_000
/** The CLI's version header (the same name as the runner's). */
const CLI_VERSION_HEADER = 'x-yoda-runner-version'
/** 1.117.11: JSON result body limit for the public hand-back link (the bundle itself is max 200000 characters,
 *  which in UTF-8 with JSON escaping can reach about 1 MB). */
const LINK_RESULT_BODY_LIMIT = 1024 * 1024

/** Redeem limits per client address: calls, and failed codes (checked first, counted only when a code fails). */
export function handoffLimits(now: () => number = Date.now) {
  return {
    calls: new RateLimiter([{ max: 20, windowMs: MIN }], now),
    failures: new RateLimiter([{ max: 10, windowMs: 15 * MIN }], now),
    /**
     * Failed codes from every address together (security review L9): watched, never refused (re-review N2). A refusal
     * here would let anyone lock every developer out of `take` with bogus codes from a few addresses. A code is 8 of
     * 31 characters (~8.5 × 10^11) and lives 15 minutes, so guessing needs far more than this ceiling; past it the
     * log warns, once a window.
     */
    allFailures: new RateLimiter([{ max: 2000, windowMs: 15 * MIN }], now),
    allFailuresAlert: new RateLimiter([{ max: 1, windowMs: 15 * MIN }], now),
  }
}

/** Limits of the public hand-back link (1.117.11). */
export function outsideLinkLimits(now: () => number = Date.now) {
  return {
    /** Requests per client address (all link routes). */
    calls: new RateLimiter([{ max: 60, windowMs: MIN }, { max: 400, windowMs: 60 * MIN }], now),
    /** Failed/expired/revoked tokens per client address; checked before use and counted on failure. */
    failures: new RateLimiter([{ max: 20, windowMs: 15 * MIN }], now),
    /** File uploads per token hash (each may be parsed). */
    uploads: new RateLimiter([{ max: 20, windowMs: MIN }, { max: 100, windowMs: 60 * MIN }], now),
  }
}

/**
 * Work outside Yoda (docs/design/code-agent-handoff.md): the task page's panel and mark (Keycloak, staff), the
 * CLI's `/handoff/*` calls (a handoff token, never a Keycloak or runner token), and the public hand-back link
 * (`/outside/handback/:token`, authenticated only by its scoped `yoda_ob_…` token).
 */
export function handoffRoutes(
  app: FastifyInstance,
  opts: { onStored: AttachmentStoredHook },
  limits = handoffLimits(),
  linkLimits = outsideLinkLimits(),
): void {
  const deps = () => app.deps

  app.get('/tasks/:id/outside', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return outsideView(deps(), request.me, id)
  })

  app.put('/tasks/:id/outside', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return markOutside(deps(), request.me, id, OutsideMarkInput.parse(request.body))
  })

  app.delete('/tasks/:id/outside', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return clearOutside(deps(), request.me, id)
  })

  /** 1.86: the brief to work a task outside Yoda (§14.5); built on request, never stored. */
  app.post('/tasks/:id/outside/brief', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    reply.header('cache-control', 'no-store')
    return outsideBrief(deps(), request.me, id, OutsideBriefInput.parse(request.body ?? {}))
  })

  /** 1.86: วางผลงาน, a pasted result checked against the expected result and put in the assignee's draft (§14.3). */
  app.post('/tasks/:id/outside/result', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return pasteResult(deps(), request.me, id, OutsideResultInput.parse(request.body))
  })

  /**
   * 1.117.11: a temporary hand-back link for an AI assistant. Only the assignee of a non-code, current task marked
   * ทำนอก Yoda, in a project that uses AI and is not archived; the token and URL are shown once (only the hash is stored).
   */
  app.post('/tasks/:id/outside/link', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    reply.header('cache-control', 'no-store')
    return reply.status(201).send(await issueOutsideLink(deps(), request.me, id))
  })

  /** 1.117.11: revoke the live hand-back link (the assignee, a planner or an admin). */
  app.post('/tasks/:id/outside/link/revoke', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    reply.header('cache-control', 'no-store')
    return revokeOutsideLink(deps(), request.me, id)
  })

  app.post('/tasks/:id/handoffs', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { agentKind } = HandoffIssueInput.parse(request.body)
    reply.header('cache-control', 'no-store')
    return reply.status(201).send(await issueHandoff(deps(), request.me, id, agentKind))
  })

  app.post('/handoffs/:id/revoke', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await revokeHandoff(deps(), request.me, id)
    return reply.code(204).send()
  })

  // --- The CLI (`yoda-runner take`, `hand-back`): public to the Keycloak hook, authenticated by the code or token.

  async function handoffOf(request: FastifyRequest): Promise<HandoffCtx> {
    if (!app.deps.config.mcpEnabled) throw notFound()
    const hc = await authenticateHandoff(deps(), request.headers.authorization)
    if (!hc) throw new HttpError(401, { error: 'unauthorized' })
    return hc
  }
  const noStore = (reply: FastifyReply) => reply.header('cache-control', 'no-store')

  // The one-time code is the credential: rate limited per address; a wrong, used or expired code answers 401.
  app.post('/handoff/redeem', { config: { public: true } }, async (request, reply) => {
    if (!app.deps.config.mcpEnabled) throw notFound()
    takeLimit(limits.calls, request.ip, reply)
    const failed = limits.failures.check(request.ip)
    if (!failed.ok) {
      reply.header('retry-after', String(failed.retryAfter))
      throw new HttpError(429, { error: 'rate_limited', retryAfter: failed.retryAfter })
    }
    const { code } = HandoffRedeemInput.parse(request.body)
    const version = request.headers[CLI_VERSION_HEADER]
    const out = await redeemHandoff(deps(), code, { ip: request.ip ?? null, version: typeof version === 'string' ? version : null })
    if (!out) {
      limits.failures.take(request.ip)
      if (!limits.allFailures.take('all').ok && limits.allFailuresAlert.take('all').ok) request.log.warn('handoff codes: many failed codes across addresses (possible guessing)')
      throw new HttpError(401, { error: 'invalid_code' })
    }
    request.log.info({ handoffId: out.handoffId }, 'handoff started')
    noStore(reply)
    return out
  })

  app.get('/handoff/bundle', { config: { public: true } }, async (request, reply) => {
    const hc = await handoffOf(request)
    noStore(reply)
    return handoffBundle(deps(), hc)
  })

  /** Keeps the token alive (authenticating renews the idle limit) and tells the CLI where things stand. */
  app.post('/handoff/heartbeat', { config: { public: true } }, async (request, reply) => {
    const hc = await handoffOf(request)
    noStore(reply)
    return { handoffId: hc.handoff.id, state: hc.handoff.state, draft: hc.handoff.draft ?? null }
  })

  app.post('/handoff/hand-back', { config: { public: true }, bodyLimit: 1024 * 1024 }, async (request, reply) => {
    const hc = await handoffOf(request)
    const input = HandBackInput.parse(request.body)
    noStore(reply)
    return handBack(deps(), hc, input)
  })

  app.post('/handoff/release', { config: { public: true } }, async (request, reply) => {
    const hc = await handoffOf(request)
    await releaseHandoff(deps(), hc)
    return reply.code(204).send()
  })

  // --- The public hand-back link (1.117.11): authenticated only by the scoped `yoda_ob_…` token.

  const linkNoStore = (reply: FastifyReply) => {
    reply.header('cache-control', 'no-store')
    reply.header('x-content-type-options', 'nosniff')
  }
  const linkKey = (token: string, ip: string) => (OUTSIDE_LINK_TOKEN_RE.test(token) ? outsideLinkTokenHash(token) : `ip:${ip}`)
  const rateLimited = (reply: FastifyReply, retryAfter: number): never => {
    reply.header('retry-after', String(retryAfter))
    throw new HttpError(429, { error: 'rate_limited', retryAfter })
  }
  /** Per-address call limit and failure window; returns the address key. */
  function linkGate(request: FastifyRequest, reply: FastifyReply): string {
    const key = `ip:${request.ip ?? 'unknown'}`
    const call = linkLimits.calls.take(key)
    if (!call.ok) rateLimited(reply, call.retryAfter)
    const failed = linkLimits.failures.check(key)
    if (!failed.ok) rateLimited(reply, failed.retryAfter)
    return key
  }
  const linkFail = (key: string) => {
    linkLimits.failures.take(key)
  }
  const linkUnauthorized = () => new HttpError(401, { error: 'unauthorized' })

  /** Status and limits only (no task data); a wrong, expired or revoked token answers 401. */
  app.get('/outside/handback/:token', { config: { public: true } }, async (request, reply) => {
    linkNoStore(reply)
    const ipKey = linkGate(request, reply)
    const { token } = LinkTokenParams.parse(request.params)
    const status = await outsideLinkStatus(deps(), token)
    if (!status) {
      linkFail(ipKey)
      throw linkUnauthorized()
    }
    return status
  })

  /** The AI's result bundle: same check and draft as วางผลงาน, channel `link`; never submits or approves. */
  app.post('/outside/handback/:token', { config: { public: true }, bodyLimit: LINK_RESULT_BODY_LIMIT }, async (request, reply) => {
    linkNoStore(reply)
    const ipKey = linkGate(request, reply)
    const { token } = LinkTokenParams.parse(request.params)
    if (!(await authenticateOutsideLink(deps(), token))) {
      linkFail(ipKey)
      throw linkUnauthorized()
    }
    const input = OutsideResultInput.parse(request.body)
    const outcome = await postOutsideLinkResult(deps(), token, input)
    if (!outcome) {
      linkFail(ipKey)
      throw linkUnauthorized()
    }
    return outcome
  })

  /** One result file: same allowed types and size limit as any upload, plus the link's own limits. */
  app.post('/outside/handback/:token/files', { config: { public: true } }, async (request, reply) => {
    linkNoStore(reply)
    const ipKey = linkGate(request, reply)
    const { token } = LinkTokenParams.parse(request.params)
    if (!(await authenticateOutsideLink(deps(), token))) {
      linkFail(ipKey)
      throw linkUnauthorized()
    }
    const { file } = await readUpload(request, reply, linkLimits.uploads, linkKey(token, ipKey))
    const out = await storeOutsideLinkFile(deps(), token, file)
    if (!out) {
      linkFail(ipKey)
      throw linkUnauthorized()
    }
    await opts.onStored(out.row, out.text)
    return reply.status(201).send({ id: out.row.id, fileName: out.row.fileName, contentType: out.row.contentType, sizeBytes: out.row.sizeBytes })
  })
}
