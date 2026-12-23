import { screenText, type ListStaleInput, type MarkCheckedInput, type StaleKnowledge, type WriteKnowledgeInput } from '@yoda/shared'
import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import { invalidState } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { knowledgeEntries } from '../db/schema.js'
import { dueExpr } from '../knowledge/due.js'
import { createAiEntryOnce, markChecked, proposeVersion } from '../knowledge/service.js'
import { asOwner, nowOf, type RunnerCtx, type RunnerDeps } from '../runners/claims.js'
import { runWork } from '../work/context.js'
import { liveAgentRun, lockLiveAgentRun } from './runs.js'
import type { AgentTaskRow } from './service.js'

/** Knowledge tools are open to an agent run only when its task hands back knowledge (the `refresh` preset). */
function requireKnowledgeOutput(task: AgentTaskRow): void {
  if (!task.outputs.includes('knowledge')) throw invalidState('read_only_task')
}

/** The live versions of the entries the task reviews (an entry edited since the task was queued: its newest version). */
async function taskEntries(db: Db | Tx, task: AgentTaskRow) {
  if (!task.knowledgeIds.length) return []
  const k = knowledgeEntries
  return db
    .select({
      id: k.id,
      lineageId: k.lineageId,
      type: k.type,
      title: k.title,
      body: k.body,
      sources: k.sources,
      status: k.status,
      noAi: k.noAi,
      checkedAt: k.checkedAt,
      createdAt: k.createdAt,
      due: dueExpr(),
    })
    .from(k)
    .where(
      and(
        isNull(k.supersededAt),
        eq(k.projectId, task.projectId),
        inArray(k.lineageId, db.select({ l: knowledgeEntries.lineageId }).from(knowledgeEntries).where(inArray(knowledgeEntries.id, task.knowledgeIds))),
      ),
    )
    .orderBy(asc(k.createdAt), asc(k.id))
}

/** One of the task's entries, live and confirmed (by its current id); 409 `not_in_task` otherwise. */
async function taskEntry(tx: Tx, task: AgentTaskRow, id: string) {
  const hit = (await taskEntries(tx, task)).find((e) => e.id === id)
  if (!hit || hit.status !== 'confirmed' || hit.noAi) throw invalidState('not_in_task')
  return hit
}

/** `list_stale_knowledge`: the entries this refresh run reviews, with their sources and why they are due. */
export async function agentListStale(deps: RunnerDeps, rc: RunnerCtx, input: ListStaleInput): Promise<StaleKnowledge[]> {
  const { task } = await liveAgentRun(deps, rc, input.runId)
  requireKnowledgeOutput(task)
  const rows = await taskEntries(deps.db, task)
  return rows
    .filter((r) => r.status === 'confirmed' && !r.noAi)
    .slice(0, input.limit ?? 20)
    .map((r) => ({
      id: r.id,
      type: r.type as StaleKnowledge['type'],
      title: r.title,
      body: r.body,
      sources: r.sources,
      due: r.due ?? null,
      checkedAt: r.checkedAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
    }))
}

/**
 * `write_knowledge` for an agent run whose task hands back knowledge: with `supersedes` (one of the task's entries) a
 * proposed new version people compare side by side; without, a new draft on the task's work item (or project).
 */
export async function agentWriteKnowledge(deps: RunnerDeps, rc: RunnerCtx, input: WriteKnowledgeInput): Promise<string> {
  const now = nowOf(deps)
  return runWork(deps, asOwner(rc), async (ctx) => {
    const { task } = await lockLiveAgentRun(ctx.tx, rc, input.runId, now)
    requireKnowledgeOutput(task)
    if (task.state !== 'running') throw invalidState('task_unavailable')
    // Codebase onboarding reads code and publishes drafts to the whole team: screen its text and sources for
    // secrets and personal/patient data before a person ever sees them (same filter as shared memory).
    if (task.presetKey === 'codebase-onboarding') {
      const hits = [
        ...screenText(`${input.title}\n${input.body}`).blocked,
        ...screenText(input.sources?.length ? JSON.stringify(input.sources) : '').blocked,
      ]
      const labels = [...new Set(hits.map((h) => h.label))]
      if (labels.length) throw invalidState(`knowledge_refused: ${labels.join(', ')}`)
    }
    // Security re-review of PR #164 (N2): shared memory (a project's or the department's, put into every run's system
    // prompt) is written only by a code round's `write_knowledge`, under its per-run quota and sensitive-item check;
    // an agent task (a knowledge refresh) neither writes it nor proposes a version of it.
    if (input.type === 'memory' && !task.workItemId) throw invalidState('memory_refused: an agent task does not share memory')
    if (input.supersedes) {
      const target = await taskEntry(ctx.tx, task, input.supersedes)
      if (target.type !== input.type) throw invalidState('type_mismatch')
      if (target.type === 'memory') throw invalidState('memory_refused: shared memory is changed by people; write a new memory entry')
      return proposeVersion(ctx, rc.owner, { targetId: target.id, projectId: task.projectId, title: input.title, body: input.body, sources: input.sources, sourceRef: task.id })
    }
    // Once per task and title: a retried run does not post the same entry twice (see `createAiEntryOnce`).
    return createAiEntryOnce(ctx, rc.owner, {
      scope: task.workItemId ? 'work_item' : 'project',
      projectId: task.projectId,
      workItemId: task.workItemId ?? undefined,
      type: input.type,
      title: input.title,
      body: input.body,
      noAi: false,
      status: 'draft',
      sourceKind: 'ai',
      sourceRef: task.id,
      sources: input.sources,
    })
  })
}

/** `mark_knowledge_checked`: one of the task's entries is still correct (as of a commit); its review period restarts. */
export async function agentMarkChecked(deps: RunnerDeps, rc: RunnerCtx, input: MarkCheckedInput): Promise<void> {
  const now = nowOf(deps)
  await runWork(deps, asOwner(rc), async (ctx) => {
    const { task } = await lockLiveAgentRun(ctx.tx, rc, input.runId, now)
    requireKnowledgeOutput(task)
    if (task.state !== 'running') throw invalidState('task_unavailable')
    const target = await taskEntry(ctx.tx, task, input.knowledgeId)
    await markChecked(ctx, null, target.id, { commit: input.commit, note: input.note })
  })
}

/** Entries of the task still waiting for review (for the context pack). */
export async function refreshList(db: Db, task: AgentTaskRow): Promise<{ id: string; title: string; due: string | null }[]> {
  const rows = await taskEntries(db, task)
  return rows.filter((r) => r.status === 'confirmed' && !r.noAi).map((r) => ({ id: r.id, title: r.title, due: r.due ?? null }))
}

