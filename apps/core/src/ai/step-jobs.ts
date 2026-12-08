import { eq } from 'drizzle-orm'
import { LIVE_AGENT_TASK_STATES } from '@yoda/shared'
import { agentTasks, aiStepRuns } from '../db/schema.js'
import { resumeDraft, type DrafterDeps } from './drafter.js'
import { reclaimStaleRun, STEP_RUNNER_TASKS_MAX } from './steps.js'

/**
 * `step-resume` (1.63.0, id = step run id): the runner a step asked for has ended (submitted, failed, cancelled or
 * expired), so the step continues with its outcome. Queued by the agent task's event (agent-tasks/service.ts) and,
 * for a missed event, by the daily retention sweep. A run no longer waiting, or whose runner still works, is left;
 * a resumed run whose loop died mid-way (a crash or restart) is taken over (re-review A).
 */
export async function resumeStepRun(deps: DrafterDeps, runId: string, run: { isFinalAttempt: boolean; signal?: AbortSignal }): Promise<void> {
  // A resumed run may ask for its next runner, which can end before this job returns. The queue keeps one
  // step-resume per run, so the resume that event sends is dropped while this one is active: go on here instead
  // (re-review B). Bounded by the runners a run may ask for.
  for (let round = 0; round <= STEP_RUNNER_TASKS_MAX; round++) {
    let [row] = await deps.db.select().from(aiStepRuns).where(eq(aiStepRuns.id, runId))
    if (row?.state === 'running') row = (await reclaimStaleRun(deps.db, row)) ?? row
    if (!row || row.state !== 'waiting_runner') return
    if (row.waitingFor) {
      const [agent] = await deps.db.select({ state: agentTasks.state }).from(agentTasks).where(eq(agentTasks.id, row.waitingFor))
      if (agent && (LIVE_AGENT_TASK_STATES as readonly string[]).includes(agent.state)) return
    }
    // Wave 1: only task drafts ask runners.
    if (row.kind !== 'draft') return
    await resumeDraft(deps, row, run)
  }
}
