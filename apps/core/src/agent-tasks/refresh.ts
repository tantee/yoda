import { AGENT_PRESETS, KNOWLEDGE_REFRESH_DAILY_MAX, knowledgeRefreshOn, LIVE_AGENT_TASK_STATES } from '@yoda/shared'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import type { Tx } from '../db/client.js'
import { agentTasks, knowledgeEntries, projectRepos, projects } from '../db/schema.js'
import { isDue } from '../knowledge/due.js'
import { notGitLabDraft } from '../knowledge/service.js'
import { lockProject } from '../projects/access.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { minutesUse, overBudget } from './budget.js'

const TODAY_START = sql`date_trunc('day', now() at time zone 'Asia/Bangkok') at time zone 'Asia/Bangkok'`
const MAX_REPOS = 10

/**
 * Live confirmed entries of the project due for review that a refresh may take: sendable to the AI, no proposed
 * new version waiting for a person, not in a live refresh task. Source changes first, then the longest unchecked.
 */
export async function refreshCandidates(tx: Tx, projectId: string, limit: number): Promise<string[]> {
  if (limit <= 0) return []
  const k = knowledgeEntries
  const rows = await tx
    .select({ id: k.id })
    .from(k)
    .where(
      and(
        eq(k.projectId, projectId),
        isNull(k.supersededAt),
        eq(k.status, 'confirmed'),
        isDue(),
        sql`not ${k.noAi}`,
        sql`not exists (select 1 from attachments a where a.id = ${k.attachmentId} and a.no_ai)`,
        notGitLabDraft(),
        sql`not exists (select 1 from knowledge_entries d where d.supersedes_id = ${k.id} and d.status = 'draft' and d.superseded_at is null)`,
        sql`not exists (select 1 from ${agentTasks} t where t.preset_key = 'refresh' and t.state in ('queued', 'running') and ${k.id} = any(t.knowledge_ids))`,
      ),
    )
    .orderBy(sql`${k.dueAt} is null`, asc(sql`coalesce(${k.checkedAt}, ${k.createdAt})`), asc(k.id))
    .limit(limit)
  return rows.map((r) => r.id)
}

/**
 * Queues one `refresh` agent task for the project when it has knowledge due (D7): refresh on, not no-AI, active,
 * no refresh task live, within its and the department's runner minutes, and at most `KNOWLEDGE_REFRESH_DAILY_MAX`
 * entries given to refresh tasks today. Reads every repo linked to the project; the web as the project allows.
 * Returns the new task's id, or null.
 */
export async function queueRefresh(ctx: WorkCtx, projectId: string): Promise<string | null> {
  const { tx } = ctx
  await lockProject(tx, projectId, 'exclusive')
  const [p] = await tx.select().from(projects).where(eq(projects.id, projectId))
  if (!p || p.status !== 'active' || !knowledgeRefreshOn(p)) return null
  const [live] = await tx
    .select({ id: agentTasks.id })
    .from(agentTasks)
    .where(and(eq(agentTasks.projectId, projectId), eq(agentTasks.presetKey, 'refresh'), inArray(agentTasks.state, [...LIVE_AGENT_TASK_STATES])))
    .limit(1)
  if (live) return null
  if (overBudget(await minutesUse(tx, projectId))) return null
  const [today] = await tx
    .select({ n: sql<number>`coalesce(sum(cardinality(${agentTasks.knowledgeIds})), 0)::int` })
    .from(agentTasks)
    .where(and(eq(agentTasks.projectId, projectId), eq(agentTasks.presetKey, 'refresh'), sql`${agentTasks.createdAt} >= ${TODAY_START}`))
  const ids = await refreshCandidates(tx, projectId, KNOWLEDGE_REFRESH_DAILY_MAX - Number(today?.n ?? 0))
  if (!ids.length) return null
  const repos = await tx
    .select({ id: projectRepos.id })
    .from(projectRepos)
    .where(eq(projectRepos.projectId, projectId))
    .orderBy(asc(projectRepos.pathWithNamespace))
    .limit(MAX_REPOS)
  const preset = AGENT_PRESETS.refresh
  const [row] = await tx
    .insert(agentTasks)
    .values({
      projectId,
      workItemId: null,
      presetKey: 'refresh',
      goal: `Review ${ids.length} knowledge ${ids.length === 1 ? 'entry' : 'entries'} of this project that ${ids.length === 1 ? 'is' : 'are'} due for review (list_stale_knowledge lists them). Keep what is still correct, propose new versions for what is not.`,
      repoIds: repos.map((r) => r.id),
      outputs: preset.outputs,
      exec: preset.exec,
      web: true,
      timeoutMinutes: preset.timeoutMinutes,
      maxCostUsd: preset.maxCostUsd.toFixed(2),
      createdBy: null,
      origin: 'schedule',
      knowledgeIds: ids,
    })
    .returning({ id: agentTasks.id })
  await recordEvent(ctx, {
    type: 'agent_task.created',
    projectId,
    workItemId: null,
    taskId: null,
    payload: { agentTaskId: row!.id, presetKey: 'refresh', entries: ids.length, repos: repos.length, scheduled: true },
  })
  return row!.id
}

/** The daily `knowledge-refresh` job: one refresh task per project that has knowledge due. Returns how many it queued. */
export async function scheduleKnowledgeRefresh(deps: WorkDeps): Promise<number> {
  const candidates = await deps.db
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.status, 'active'),
        eq(projects.noAi, false),
        sql`coalesce(${projects.knowledgeRefresh}, ${projects.autonomy} = 'auto-assign')`,
        sql`exists (select 1 from ${knowledgeEntries} k where k.project_id = ${projects.id} and k.superseded_at is null and k.status = 'confirmed')`,
      ),
    )
  let queued = 0
  for (const { id } of candidates) {
    try {
      const taskId = await runWork(deps, { id: null, kind: 'system' }, (ctx) => queueRefresh(ctx, id))
      if (taskId) queued++
    } catch (err) {
      console.error(`knowledge-refresh: project ${id} failed`, err)
    }
  }
  return queued
}
