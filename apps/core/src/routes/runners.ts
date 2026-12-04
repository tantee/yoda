import { DEFAULT_AFFINITY_MINUTES, RunnerCreate, RunnerPairRequest, RunnerPatch, RunnerSettings, validInfraCapabilities, type RunnerInfo, type RunnerPaired } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { emptyPatch, forbidden, HttpError, invalidState, notFound, notStaff, requireAdmin, requireStaff } from '../auth/plugin.js'
import { people, runners, runnerSettings } from '../db/schema.js'
import { nowOf, takeLimit } from '../local/http.js'
import { releaseHeldRun } from '../runners/claims.js'
import { diffRunner, listRunnerChanges, recordRunnerChange } from '../runners/changes.js'
import { createPairing, redeemPairing, runnerRepos, runnerSelf } from '../runners/pairing.js'
import { authenticateRunner, getRunner, listRunners, meFromPerson, revokeRunner, RUNNER_VERSION_HEADER, type RunnerRow } from '../runners/records.js'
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
    const me = request.me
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
        accountType: body.accountType,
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
    if (body.pairing) return reply.status(201).send({ runner, pairing: await createPairing(db(), row!.id, me.id, nowOf(app)) })
    // The only response that carries the token.
    return reply.status(201).send({ runner, token })
  })

  // A new pairing code for an existing runner (a new machine, or a lost token): redeeming it replaces the token.
  app.post('/runners/:id/pairing', async (request) => {
    requireStaff(request)
    const row = await ownRunner(request)
    if (row.revokedAt) throw invalidState()
    return { pairing: await createPairing(db(), row.id, request.me.id, nowOf(app)) }
  })

  // `yoda-runner pair <url> <code>`: public (the code is the credential), rate limited per address. A wrong,
  // used or expired code, or a revoked runner, all answer the same 401.
  app.post('/runner-pairing', { config: { public: true } }, async (request, reply) => {
    if (!app.deps.config.mcpEnabled) throw notFound()
    takeLimit(limits.calls, request.ip, reply)
    const failed = limits.failures.check(request.ip)
    if (!failed.ok) {
      reply.header('retry-after', String(failed.retryAfter))
      throw new HttpError(429, { error: 'rate_limited', retryAfter: failed.retryAfter })
    }
    const { code } = RunnerPairRequest.parse(request.body)
    const paired = await redeemPairing(db(), code, nowOf(app))
    if (!paired) {
      limits.failures.take(request.ip)
      throw new HttpError(401, { error: 'invalid_code' })
    }
    request.log.info({ runnerId: paired.runner.id }, 'runner paired')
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
    } satisfies RunnerInfo
  })

  app.patch('/runners/:id', async (request) => {
    requireStaff(request)
    const row = await ownRunner(request)
    const patch = RunnerPatch.parse(request.body)
    if (Object.keys(patch).length === 0) throw emptyPatch()
    if (row.revokedAt) throw invalidState()
    if (patch.capabilities) checkInfraCapabilities(row.kind, patch.capabilities)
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
