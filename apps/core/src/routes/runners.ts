import { DEFAULT_AFFINITY_MINUTES, RunnerCreate, RunnerPairingOptions, RunnerPairRequest, RunnerPatch, RunnerSettings, RunnerUpdateReport, validInfraCapabilities, type RunnerInfo, type RunnerPaired, type RunnerUpdateTurn } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { emptyPatch, forbidden, HttpError, invalidState, notFound, notStaff, requireAdmin, requireStaff } from '../auth/plugin.js'
import { infraSites, people, runners, runnerSettings } from '../db/schema.js'
import { nowOf, takeLimit } from '../local/http.js'
import { releaseHeldRun } from '../runners/claims.js'
import { diffRunner, listRunnerChanges, recordRunnerChange } from '../runners/changes.js'
import { createPairing, pairingInfo, redeemPairing, runnerRepos, runnerSelf } from '../runners/pairing.js'
import { authenticateRunner, getRunner, listRunners, meFromPerson, revokeRunner, RUNNER_VERSION_HEADER, type RunnerRow } from '../runners/records.js'
import { infraInfo, recordUpdateState, takeUpdateTurn } from '../runners/infra-update.js'
import { newRunnerToken } from '../runners/tokens.js'
import { requeueRunnerWork, runnerQueue } from '../runners/queue.js'
import { RateLimiter } from '../settings/rate-limit.js'

const IdParams = z.object({ id: z.string().uuid() })
const ListQuery = z.object({ all: z.string().optional() })
const RunnerSettingsPatch = RunnerSettings.partial()

async function readSettings(app: FastifyInstance): Promise<RunnerSettings> {
  const [row] = await app.deps.db.select().from(runnerSettings).where(eq(runnerSettings.id, 1))
  return {
    paused: row?.paused ?? false,
    allowPersonalUnattended: row?.allowPersonalUnattended ?? false,
    allowUnsandboxedChecks: row?.allowUnsandboxedChecks ?? false,
    affinityMinutes: row?.affinityMinutes ?? DEFAULT_AFFINITY_MINUTES,
    autoFixPipelines: row?.autoFixPipelines ?? true,
  }
}

const MIN = 60_000

/** Pairing limits per client address: calls, and failed codes (checked first, counted only when a code fails). */
export function pairingLimits(now: () => number = Date.now) {
  return {
    calls: new RateLimiter([{ max: 20, windowMs: MIN }], now),
    failures: new RateLimiter([{ max: 10, windowMs: 15 * MIN }], now),
  }
}

export function runnerRoutes(app: FastifyInstance, limits = pairingLimits()): void {
  const db = () => app.deps.db

  /**
   * The pairing options (1.114.0): only an admin's code may add an infra runner (E3, for a runner that is not one),
   * allow it `infra-apply` (the code's ceiling), or name the site an infra runner's key joins (E2). The site must exist.
   */
  async function pairingOptions(request: FastifyRequest, kind: string, opts: RunnerPairingOptions): Promise<{ infra: boolean; infraApply: boolean; siteId: string | null }> {
    const infra = !!opts.infra
    const infraApply = !!opts.infraApply
    const siteId = opts.siteId ?? null
    if (!infra && !infraApply && !siteId) return { infra, infraApply, siteId }
    if (!request.me.isAdmin) throw forbidden()
    if (infra && kind === 'infra') throw new HttpError(400, { error: 'bad_request', reason: 'infra_runner_needs_no_companion' })
    if (infraApply && !infra) throw new HttpError(400, { error: 'bad_request', reason: 'infra_apply_without_infra' })
    if (siteId) {
      const [site] = await db().select({ id: infraSites.id }).from(infraSites).where(eq(infraSites.id, siteId))
      if (!site) throw notFound()
    }
    return { infra, infraApply, siteId }
  }

  /** The runner, if the signed-in staff person owns it or is an admin; otherwise 404. */
  async function ownRunner(request: FastifyRequest): Promise<RunnerRow> {
    const { id } = IdParams.parse(request.params)
    const [row] = await db().select().from(runners).where(eq(runners.id, id))
    if (!row || (row.ownerId !== request.me.id && !request.me.isAdmin)) throw notFound()
    return row
  }

  /** The runner queue (1.40): waiting and running runner work with why each waits, and the runners. Staff. */
  app.get('/runner-queue', async (request) => {
    requireStaff(request)
    return runnerQueue(db(), request.me)
  })

  /** Puts a running agent task or workflow run back in the queue (its run ends `released`, reason `requeued`). */
  app.post('/runner-queue/:kind/:id/requeue', async (request, reply) => {
    requireStaff(request)
    const { kind, id } = z.object({ kind: z.enum(['agent', 'workflow']), id: z.string().uuid() }).parse(request.params)
    await requeueRunnerWork(app.deps, request.me, kind, id)
    return reply.code(204).send()
  })

  app.get('/runners', async (request) => {
    requireStaff(request)
    const { all } = ListQuery.parse(request.query)
    if (all === '1' && request.me.isAdmin) return listRunners(db())
    return listRunners(db(), eq(runners.ownerId, request.me.id))
  })

  app.post('/runners', async (request, reply) => {
    requireStaff(request)
    const body = RunnerCreate.parse(request.body)
    checkInfraCapabilities(body.kind, body.capabilities)
    // 1.116.3: an infra runner runs no AI, so it has no account type; every other runner needs one.
    if (body.kind === 'infra' && body.accountType !== undefined) throw new HttpError(400, { error: 'bad_request', reason: 'infra_account_type' })
    if (body.kind !== 'infra' && body.accountType === undefined) throw new HttpError(400, { error: 'bad_request', reason: 'account_type_required' })
    const me = request.me
    const pairOpts = body.pairing ? await pairingOptions(request, body.kind, { infra: body.pairingInfra, infraApply: body.pairingInfraApply, siteId: body.pairingSiteId }) : null
    if (!body.pairing && (body.pairingInfra || body.pairingInfraApply || body.pairingSiteId)) throw new HttpError(400, { error: 'bad_request', reason: 'pairing_options_without_pairing' })
    const ownerId = body.ownerId ?? me.id
    if (!me.isAdmin) {
      // Staff register their own machines; server runners and runners for others are an admin's call.
      if (body.kind !== 'dev-machine' || ownerId !== me.id) throw forbidden()
    } else if (ownerId !== me.id) {
      const [owner] = await db().select().from(people).where(eq(people.id, ownerId))
      if (!owner || !meFromPerson(owner).isStaff) throw notStaff()
    }
    // With pairing the token made here is never shown: the machine gets its own when it redeems the code.
    const { token, hash, prefix } = newRunnerToken()
    const [row] = await db()
      .insert(runners)
      .values({
        name: body.name,
        kind: body.kind,
        ownerId,
        accountType: body.kind === 'infra' ? null : body.accountType,
        capabilities: body.capabilities,
        mode: body.mode,
        maxConcurrent: body.maxConcurrent,
        workingHours: body.workingHours,
        tokenHash: hash,
        tokenPrefix: prefix,
        createdBy: me.id,
      })
      .returning({ id: runners.id })
    await recordRunnerChange(db(), {
      runnerId: row!.id,
      actorId: me.id,
      action: 'created',
      changes: Object.fromEntries(
        Object.entries({ name: body.name, capabilities: body.capabilities, mode: body.mode, maxConcurrent: body.maxConcurrent, workingHours: body.workingHours }).map(
          ([k, v]) => [k, { from: null, to: v ?? null }],
        ),
      ),
    })
    const runner = await getRunner(db(), row!.id)
    if (pairOpts) return reply.status(201).send({ runner, pairing: await createPairing(db(), row!.id, me.id, nowOf(app), pairOpts) })
    // The only response that carries the token.
    return reply.status(201).send({ runner, token })
  })

  // A new pairing code for an existing runner (a new machine, or a lost token): redeeming it replaces the token.
  app.post('/runners/:id/pairing', async (request) => {
    requireStaff(request)
    const row = await ownRunner(request)
    if (row.revokedAt) throw invalidState()
    const opts = await pairingOptions(request, row.kind, RunnerPairingOptions.parse(request.body ?? {}))
    return { pairing: await createPairing(db(), row.id, request.me.id, nowOf(app), opts) }
  })

  // `yoda-runner pair <url> <code>`: public (the code is the credential), rate limited per address. A wrong,
  // used or expired code, or a revoked runner, all answer the same 401.
  function pairingGate(request: FastifyRequest, reply: FastifyReply): void {
    if (!app.deps.config.mcpEnabled) throw notFound()
    takeLimit(limits.calls, request.ip, reply)
    const failed = limits.failures.check(request.ip)
    if (!failed.ok) {
      reply.header('retry-after', String(failed.retryAfter))
      throw new HttpError(429, { error: 'rate_limited', retryAfter: failed.retryAfter })
    }
  }

  // What a code would pair, without using it (1.114.0: the installer asks whether to add the infra runner it allows).
  // The same limits as pairing: a wrong code counts as a failure.
  app.post('/runner-pairing/info', { config: { public: true } }, async (request, reply) => {
    pairingGate(request, reply)
    const { code } = z.object({ code: z.string().trim().min(1).max(32) }).parse(request.body)
    const info = await pairingInfo(db(), code, nowOf(app))
    if (!info) {
      limits.failures.take(request.ip)
      throw new HttpError(401, { error: 'invalid_code' })
    }
    reply.header('cache-control', 'no-store')
    return info
  })

  app.post('/runner-pairing', { config: { public: true } }, async (request, reply) => {
    pairingGate(request, reply)
    const body = RunnerPairRequest.parse(request.body)
    if (body.role === 'infra' && !body.ssh) throw new HttpError(400, { error: 'bad_request', reason: 'ssh_key_required' })
    const paired = await redeemPairing(db(), body.code, nowOf(app), { role: body.role, infra: body.infra, ssh: body.ssh })
    if (!paired) {
      limits.failures.take(request.ip)
      throw new HttpError(401, { error: 'invalid_code' })
    }
    request.log.info({ runnerId: paired.runner.id, role: body.role, sshKey: paired.ssh?.status ?? null, siteCreated: paired.ssh?.siteCreated ?? false }, 'runner paired')
    reply.header('cache-control', 'no-store')
    return { ...paired, coreUrl: app.deps.config.runnerCoreUrl ?? null } satisfies RunnerPaired
  })

  // For `yoda-runner setup` and `doctor`: authenticated by the runner token (like /mcp), never a Keycloak token.
  app.get('/runner/info', { config: { public: true } }, async (request) => {
    if (!app.deps.config.mcpEnabled) throw notFound()
    const rc = await authenticateRunner(db(), request.headers.authorization, request.headers[RUNNER_VERSION_HEADER])
    if (!rc) throw new HttpError(401, { error: 'unauthorized' })
    return {
      runner: runnerSelf(rc.runner),
      repos: await runnerRepos(db(), rc.owner),
      serverTime: new Date().toISOString(),
      ...(rc.runner.kind === 'infra' ? { infra: await infraInfo(db(), rc.runner) } : {}),
    } satisfies RunnerInfo
  })

  /** 1.124.0: an infra runner by its token, for its automatic update; 404 for any other runner. */
  async function infraRunner(request: FastifyRequest): Promise<RunnerRow> {
    if (!app.deps.config.mcpEnabled) throw notFound()
    const rc = await authenticateRunner(db(), request.headers.authorization, request.headers[RUNNER_VERSION_HEADER])
    if (!rc) throw new HttpError(401, { error: 'unauthorized' })
    if (rc.runner.kind !== 'infra') throw notFound()
    return rc.runner
  }
  app.post('/runner/update-turn', { config: { public: true } }, async (request) => {
    return { go: await takeUpdateTurn(db(), await infraRunner(request)) } satisfies RunnerUpdateTurn
  })
  app.post('/runner/update-state', { config: { public: true }, bodyLimit: 4096 }, async (request, reply) => {
    const runner = await infraRunner(request)
    await recordUpdateState(db(), runner, RunnerUpdateReport.parse(request.body))
    return reply.code(204).send()
  })

  app.patch('/runners/:id', async (request) => {
    requireStaff(request)
    const row = await ownRunner(request)
    const patch = RunnerPatch.parse(request.body)
    if (Object.keys(patch).length === 0) throw emptyPatch()
    if (row.revokedAt) throw invalidState()
    if (patch.capabilities) {
      checkInfraCapabilities(row.kind, patch.capabilities)
      // Server operations abilities are an admin's call (1.114.0): an owner who is not one adds or removes none of them.
      if (!request.me.isAdmin && INFRA_ABILITIES.some((c) => row.capabilities.includes(c) !== patch.capabilities!.includes(c))) throw forbidden()
    }
    const changes = diffRunner(row, patch)
    await db().transaction(async (tx) => {
      await tx.update(runners).set(patch).where(eq(runners.id, row.id))
      if (Object.keys(changes).length) await recordRunnerChange(tx, { runnerId: row.id, actorId: request.me.id, action: 'updated', changes })
    })
    if (Object.keys(changes).length) request.log.info({ runnerId: row.id, personId: request.me.id, fields: Object.keys(changes) }, 'runner updated')
    return getRunner(db(), row.id)
  })

  /** The runner's audit (1.41.1): its owner or an admin. */
  app.get('/runners/:id/changes', async (request) => {
    requireStaff(request)
    const row = await ownRunner(request)
    return listRunnerChanges(db(), row.id)
  })

  app.delete('/runners/:id', async (request) => {
    requireStaff(request)
    const row = await ownRunner(request)
    const wasRevoked = !!row.revokedAt
    await revokeRunner(app.deps, request.me, row.id)
    if (!wasRevoked) await recordRunnerChange(db(), { runnerId: row.id, actorId: request.me.id, action: 'revoked' })
    return getRunner(db(), row.id)
  })

  /** Stop waiting for a held run's silent runner: the task goes back to the queue (see `releaseHeldRun`). */
  app.post('/runs/:id/release-hold', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await releaseHeldRun(app.deps, request.me, id)
    return reply.code(204).send()
  })

  app.get('/admin/runner-settings', async (request) => {
    requireAdmin(request)
    return readSettings(app)
  })

  app.patch('/admin/runner-settings', async (request) => {
    requireAdmin(request)
    const patch = RunnerSettingsPatch.parse(request.body)
    if (Object.keys(patch).length === 0) throw emptyPatch()
    // Upsert: the migration seeds the row, but never fail if it is missing.
    await db()
      .insert(runnerSettings)
      .values({ id: 1, ...patch })
      .onConflictDoUpdate({ target: runnerSettings.id, set: patch })
    return readSettings(app)
  })
}

/** The capabilities only an admin adds to or removes from a runner. */
const INFRA_ABILITIES = ['infra', 'infra-ssh', 'infra-apply'] as const

/**
 * An infra runner only collects infrastructure facts (infra assets §6.5), and with `infra-apply` (phase C) also runs
 * approved level T changes on test-like environments: its capabilities are `infra` and optionally `infra-apply`, and
 * no other runner may have either, so infra credentials never share a machine profile with general tasks.
 */
function checkInfraCapabilities(kind: string, capabilities: readonly string[]): void {
  if (!validInfraCapabilities(kind, capabilities)) {
    throw new HttpError(400, { error: 'bad_request', reason: 'infra_capability' })
  }
}
