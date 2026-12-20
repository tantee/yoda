import { appendFileSync, chmodSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { OPS_RUNNER_LOG_DAYS, type OpsJob } from '@yoda/shared'

/**
 * The runner-side log of server operations (§7.1 step 7, phase 3): every step of every ops job, masked exactly as
 * what goes to core but not cut at 256 KB, one JSON line per step in `<dir>/<yyyy-mm-dd>/<job>.jsonl`. The folder is
 * 0700 and the files 0600; folders older than 30 days are removed when a job starts. Core keeps up to 1 MB per host
 * and step; this is where a person reads the rest, on the runner, for a month.
 */

export type OpsLogEntry = {
  assetId: string
  stepId: string
  kind: string
  phase: string
  status: string
  exitCode: number | null
  command: string
  output: string
  diff: string | null
  note: string | null
  startedAt: string
  endedAt: string
}

/** Removes day folders older than `days` (names are dates; anything else is left alone). */
export function pruneOpsLog(dir: string, now = new Date(), days = OPS_RUNNER_LOG_DAYS): number {
  let removed = 0
  let names: string[] = []
  try {
    names = readdirSync(dir)
  } catch {
    return 0
  }
  const cutoff = now.getTime() - days * 86_400_000
  for (const n of names) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(n)) continue
    const at = Date.parse(`${n}T00:00:00Z`)
    if (Number.isFinite(at) && at + 86_400_000 <= cutoff) {
      rmSync(join(dir, n), { recursive: true, force: true })
      removed++
    }
  }
  return removed
}

/** A writer for one job's log (null-safe: a disk problem is logged once and the job goes on). */
export function opsLogWriter(dir: string, job: Pick<OpsJob, 'id' | 'kind' | 'plan'>, log: (l: string) => void, now = new Date()): (e: OpsLogEntry) => void {
  let broken = false
  let file: string | null = null
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    chmodSync(dir, 0o700)
    pruneOpsLog(dir, now)
    const day = join(dir, now.toISOString().slice(0, 10))
    mkdirSync(day, { recursive: true, mode: 0o700 })
    file = join(day, `${job.id}.jsonl`)
    appendFileSync(file, `${JSON.stringify({ job: job.id, kind: job.kind, planId: job.plan.planId, at: now.toISOString() })}\n`, { mode: 0o600 })
    if ((statSync(file).mode & 0o077) !== 0) chmodSync(file, 0o600)
  } catch (e) {
    broken = true
    log(`yoda-runner: ops log not kept (${e instanceof Error ? e.message.slice(0, 80) : 'error'})`)
  }
  return (e) => {
    if (broken || !file) return
    try {
      appendFileSync(file, `${JSON.stringify(e)}\n`, { mode: 0o600 })
    } catch {
      broken = true
      log('yoda-runner: ops log write failed; the job goes on')
    }
  }
}
