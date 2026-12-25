import { RUNNER_UPDATE_TURN_MAX_MINUTES, RUNNER_UPDATE_TURN_MINUTES, RUNNER_UPDATE_TURN_PAUSE_MINUTES, type RunnerInfraInfo, type RunnerUpdateReport } from '@yoda/shared'
import { and, asc, count, eq, gt, isNotNull, isNull, ne, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { infraChanges, infraRunnerKeys, infraSites, infraSshJobs, runners } from '../db/schema.js'
import { ONLINE_MS } from './queue.js'
import { VERSION } from '../version.js'
import type { RunnerRow } from './records.js'

/**
 * 1.124.0: the automatic update of infra runners (apps/runner/src/infra-update.ts). Core installs nothing and names no
 * version: it only keeps two runners of one site from updating at the same moment, and shows what each one reports.
 */

/** The site of a runner whose key is confirmed. */
async function siteOf(db: Pick<Db, 'select'>, runnerId: string): Promise<string | null> {
  const [k] = await db.select({ siteId: infraRunnerKeys.siteId, status: infraRunnerKeys.status }).from(infraRunnerKeys).where(eq(infraRunnerKeys.runnerId, runnerId))
  return k?.status === 'confirmed' ? k.siteId : null
}

/**
 * Takes (or keeps) this runner's turn to update; false while another runner of its site has one. The site's row is locked,
 * so two runners that ask at once do not both get it. A turn ends when the runner starts again, or by itself; one runner has it
 * for 3 hours at most, then an hour is for the others, so none can keep a site from updating (review of #289, N1).
 */
export async function takeUpdateTurn(db: Db, runner: RunnerRow, now = new Date()): Promise<boolean> {
  return db.transaction(async (tx) => {
    const siteId = await siteOf(tx, runner.id)
    if (siteId) {
      await tx.select({ id: infraSites.id }).from(infraSites).where(eq(infraSites.id, siteId)).for('update')
      const [other] = await tx
        .select({ id: runners.id })
        .from(infraRunnerKeys)
        .innerJoin(runners, eq(runners.id, infraRunnerKeys.runnerId))
        .where(and(eq(infraRunnerKeys.siteId, siteId), eq(infraRunnerKeys.status, 'confirmed'), ne(runners.id, runner.id), isNull(runners.revokedAt), gt(runners.updateTurnUntil, now)))
        .limit(1)
      if (other) return false
    }
    // From the row, not from the runner's own report: a start ends a turn but does not begin a new 3 hours.
    const [own] = await tx.select({ since: runners.updateTurnSince }).from(runners).where(eq(runners.id, runner.id)).for('update')
    const minutes = own?.since ? (now.getTime() - own.since.getTime()) / 60_000 : Infinity
    const fresh = minutes >= RUNNER_UPDATE_TURN_MAX_MINUTES + RUNNER_UPDATE_TURN_PAUSE_MINUTES
    if (!fresh && minutes >= RUNNER_UPDATE_TURN_MAX_MINUTES) return false
    const until = new Date(now.getTime() + RUNNER_UPDATE_TURN_MINUTES * 60_000)
    await tx.update(runners).set({ updateTurnUntil: until, ...(fresh ? { updateTurnSince: now } : {}) }).where(eq(runners.id, runner.id))
    return true
  })
}

export async function recordUpdateState(db: Db, runner: RunnerRow, { started, ...state }: RunnerUpdateReport): Promise<void> {
  await db
    .update(runners)
    .set({ updateState: state, ...(started ? { updateTurnUntil: null } : {}) })
    .where(eq(runners.id, runner.id))
}

/** What the runner's own menu and doctor show: its site, the site's other runners, and its jobs as counts. */
export async function infraInfo(db: Db, runner: RunnerRow, now = new Date()): Promise<RunnerInfraInfo> {
  const siteId = await siteOf(db, runner.id)
  const [site] = siteId ? await db.select({ name: infraSites.name, fromAddresses: infraSites.fromAddresses }).from(infraSites).where(eq(infraSites.id, siteId)) : []
  const others = siteId
    ? await db
        .select({ name: runners.name, lastSeenAt: runners.lastSeenAt, version: runners.version })
        .from(infraRunnerKeys)
        .innerJoin(runners, eq(runners.id, infraRunnerKeys.runnerId))
        .where(and(eq(infraRunnerKeys.siteId, siteId), eq(infraRunnerKeys.status, 'confirmed'), ne(runners.id, runner.id), isNull(runners.revokedAt)))
        .orderBy(asc(runners.name))
    : []
  const [ssh] = await db
    .select({
      running: sql<number>`count(*) filter (where ${infraSshJobs.status} = 'running' and ${infraSshJobs.runnerId} = ${runner.id})::int`,
      waiting: sql<number>`count(*) filter (where ${infraSshJobs.status} = 'queued' and ${infraSshJobs.siteId} = ${siteId})::int`,
    })
    .from(infraSshJobs)
  const [steps] = await db.select({ n: count() }).from(infraChanges).where(and(eq(infraChanges.stepRunnerId, runner.id), isNotNull(infraChanges.step), isNotNull(infraChanges.stepClaimedAt)))
  return {
    site: site ?? null,
    runners: others.map((r) => ({ name: r.name, version: r.version, online: !!r.lastSeenAt && now.getTime() - r.lastSeenAt.getTime() < ONLINE_MS })),
    jobs: { running: Number(ssh?.running ?? 0) + Number(steps?.n ?? 0), waiting: Number(ssh?.waiting ?? 0) },
    coreVersion: VERSION,
  }
}
