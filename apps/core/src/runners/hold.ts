import { sql, type SQL } from 'drizzle-orm'
import { agentRuns } from '../db/schema.js'

/**
 * The hold (runner network resilience). A run's lease is short (`runners.leaseSeconds`): past it the runner is
 * silent. Past the lease but before `hold_until` the run is *held* for that runner (network down, the machine
 * asleep, the runner restarting): it stays `running`, no other runner may claim the task, and the same runner can
 * come back (any call on the run revives it) and continue. Past `hold_until` the sweep expires it. The hold is
 * `runners.holdHours` from the last contact (0: no hold, the lease alone decides). Time spent held is added to
 * `held_seconds` and is not counted as runner minutes or toward an agent task's timeout.
 */

type HoldConfig = { config: { runnerLeaseSeconds: number; runnerHoldHours?: number } }

const toTs = (d: Date) => sql`${d.toISOString()}::timestamptz`

/** The lease from a contact at `now`. */
export const leaseAt = (deps: HoldConfig, now: Date) => new Date(now.getTime() + deps.config.runnerLeaseSeconds * 1000)

/** The hold from a contact at `now`: `holdHours` later, never before the lease. */
export const holdAt = (deps: HoldConfig, now: Date) =>
  new Date(Math.max(leaseAt(deps, now).getTime(), now.getTime() + (deps.config.runnerHoldHours ?? 0) * 3_600_000))

/** Until when a run is live (may still be worked by its runner): its hold, or its lease when it has none. */
export const liveUntil = sql<Date>`coalesce(${agentRuns.holdUntil}, ${agentRuns.leaseExpiresAt})`

/** The run is live at `now` (SQL condition). */
export const liveAt = (now: Date): SQL => sql`coalesce(${agentRuns.holdUntil}, ${agentRuns.leaseExpiresAt}) > ${toTs(now)}`

/** Its live window has passed at `now`: the sweep expires it (SQL condition). */
export const deadAt = (now: Date): SQL => sql`coalesce(${agentRuns.holdUntil}, ${agentRuns.leaseExpiresAt}) < ${toTs(now)}`

/** The same in JS, for a run row. */
export const isLive = (run: { holdUntil: Date | null; leaseExpiresAt: Date }, now: Date) => (run.holdUntil ?? run.leaseExpiresAt) > now

/** Held at `now`: live, but its runner silent past the lease. */
export const isHeld = (run: { state: string; holdUntil: Date | null; leaseExpiresAt: Date }, now: Date) =>
  run.state === 'running' && run.leaseExpiresAt <= now && isLive(run, now)

/** Seconds the run has been held up to `now`: `held_seconds`, plus the current silence when it is held now. */
export const heldSecondsAt = (
  run: { heldSeconds: number; holdUntil: Date | null; leaseExpiresAt: Date },
  now: Date,
): number => {
  const silent = run.holdUntil && run.holdUntil > run.leaseExpiresAt ? Math.max(0, Math.floor((now.getTime() - run.leaseExpiresAt.getTime()) / 1000)) : 0
  return run.heldSeconds + silent
}

/**
 * `held_seconds` after the run is heard from (or ends) at `at`: plus the time since its lease passed, when it has a
 * hold and the lease did pass. In an UPDATE's SET the columns are the row's values before the update.
 */
export const heldThrough = (at: SQL | Date): SQL => {
  const t = at instanceof Date ? toTs(at) : at
  return sql`${agentRuns.heldSeconds} + case when ${agentRuns.holdUntil} > ${agentRuns.leaseExpiresAt}
    then greatest(0, floor(extract(epoch from (${t} - ${agentRuns.leaseExpiresAt}))))::int else 0 end`
}

/** The columns of a contact at `now` (claim, heartbeat, progress): lease and hold from now, held time counted. */
export const contactAt = (deps: HoldConfig, now: Date) => ({
  heartbeatAt: now,
  leaseExpiresAt: leaseAt(deps, now),
  holdUntil: holdAt(deps, now),
  heldSeconds: heldThrough(now),
})
