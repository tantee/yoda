import type { GetInfraAssetInput, InfraContextInput, InfraGraphInput } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import { invalidState, notFound } from '../auth/plugin.js'
import { isAgentRun, liveAgentRun } from '../agent-tasks/runs.js'
import { tasks } from '../db/schema.js'
import { nowOf, requireLiveRun, type RunnerCtx, type RunnerDeps } from '../runners/claims.js'
import { canSeeProject } from '../work/queries.js'
import { aiAsset, aiGraph, aiScope, renderOutline, type AiScope } from './ai.js'

/**
 * The infra read tools for a run (infra assets §5.1): the run's project only, which the runner's owner must see, never a
 * "do not send to AI" project, filtered by `ai.ts`.
 */
async function scopeOfRun(deps: RunnerDeps, rc: RunnerCtx, runId: string): Promise<AiScope> {
  let projectId: string
  if (await isAgentRun(deps, runId)) {
    projectId = (await liveAgentRun(deps, rc, runId)).task.projectId
  } else {
    const run = await requireLiveRun(deps.db, rc, runId, nowOf(deps))
    const [t] = await deps.db.select({ projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, run.taskId))
    if (!t) throw notFound()
    projectId = t.projectId
  }
  if (!(await canSeeProject(deps.db, rc.owner, projectId))) throw notFound()
  return aiScope(deps.db, projectId)
}

export async function infraContextForRun(deps: RunnerDeps, rc: RunnerCtx, input: InfraContextInput): Promise<string> {
  return renderOutline(await scopeOfRun(deps, rc, input.runId), { environment: input.environment, now: nowOf(deps) })
}

export async function infraAssetForRun(deps: RunnerDeps, rc: RunnerCtx, input: GetInfraAssetInput): Promise<Record<string, unknown>> {
  const s = await scopeOfRun(deps, rc, input.runId)
  const a = await aiAsset(deps.db, s, input.assetId)
  if (!a) throw invalidState('unknown_asset')
  return a
}

export async function infraGraphForRun(deps: RunnerDeps, rc: RunnerCtx, input: InfraGraphInput): Promise<Record<string, unknown>> {
  const s = await scopeOfRun(deps, rc, input.runId)
  const g = await aiGraph(deps.db, s, input.assetId, input.depth, input.direction)
  if (!g) throw invalidState('unknown_asset')
  return g
}
