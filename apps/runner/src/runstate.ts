import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { RunnerConfig } from './config.js'

/**
 * What the runner keeps on disk about a run it is working, so that after a restart (the service restarted, the
 * machine rebooted or woke) it can continue a run core still holds for it: `<workRoot>/<runId>.run.json`, next
 * to the run's folder (outside it: an agent task's folder is the agent's working directory). The agent session id is the run id; `sessionStarted` says whether there is a
 * session to resume. Removed when the run ends.
 */
export const RunState = z.object({
  runId: z.string(),
  sessionStarted: z.boolean(),
  /** The agent session the run works in when it is not the run id (D8: a kept session it continues). */
  sessionId: z.string().regex(/^[A-Za-z0-9-]{1,64}$/).optional(),
  /** The run folder its worktree is in when it is not the run id (D8: a kept worktree it continues). */
  worktreeKey: z.string().regex(/^[A-Za-z0-9-]{1,64}$/).optional(),
  savedAt: z.string(),
})
export type RunState = z.infer<typeof RunState>

const SAFE_ID = /^[A-Za-z0-9-]+$/
export const runStatePath = (cfg: Pick<RunnerConfig, 'workRoot'>, runId: string) => {
  if (!SAFE_ID.test(runId)) throw new Error('invalid run id')
  return join(cfg.workRoot, `${runId}.run.json`)
}

export async function saveRunState(cfg: Pick<RunnerConfig, 'workRoot'>, s: Omit<RunState, 'savedAt'>): Promise<void> {
  const path = runStatePath(cfg, s.runId)
  await mkdir(cfg.workRoot, { recursive: true })
  await writeFile(path, JSON.stringify({ ...s, savedAt: new Date().toISOString() }), { mode: 0o600 })
}

export async function loadRunState(cfg: Pick<RunnerConfig, 'workRoot'>, runId: string): Promise<RunState | null> {
  try {
    const parsed = RunState.safeParse(JSON.parse(await readFile(runStatePath(cfg, runId), 'utf8')))
    return parsed.success && parsed.data.runId === runId ? parsed.data : null
  } catch {
    return null
  }
}

export async function removeRunState(cfg: Pick<RunnerConfig, 'workRoot'>, runId: string): Promise<void> {
  await rm(runStatePath(cfg, runId), { force: true }).catch(() => undefined)
}
