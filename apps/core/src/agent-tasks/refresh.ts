import { AGENT_PRESETS, KNOWLEDGE_REFRESH_DAILY_MAX, knowledgeRefreshOn, LIVE_AGENT_TASK_STATES, type Me } from '@yoda/shared'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { forbidden, invalidState, notFound } from '../auth/plugin.js'
import type { Tx } from '../db/client.js'
import { agentTasks, attachments, knowledgeEntries, projectRepos, projects } from '../db/schema.js'
import { isDue } from '../knowledge/due.js'
import { notGitLabDraft } from '../knowledge/service.js'
import { lockProject } from '../projects/access.js'
import { canSeeProject } from '../work/queries.js'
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
  const ids = await refreshCandidates(tx, projectId, KNOWLEDGE_REFRESH_DAILY_MAX - (await refreshedToday(tx, projectId)))
  if (!ids.length) return null
  const repos = (await linkedRepoIds(tx, projectId)).map((id) => ({ id }))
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

/**
 * Knowledge capture, code merged (1.49): the project's live confirmed entries citing `files` (marked due by the push
 * of the merge) go to one `refresh` task, so a runner agent checks them against the merged code and proposes new
 * versions. The schedule's limits hold (not no-AI, no refresh task live, the runner minutes and the daily entry cap),
 * whether or not the refresh schedule is on: the workflow's `capture: code` asked for it. Returns the task id or null.
 */
export async function queueRefreshFor(ctx: WorkCtx, projectId: string, files: { repo: string; path: string }[], what: string): Promise<string | null> {
  const { tx } = ctx
  if (!files.length) return null
  await lockProject(tx, projectId, 'exclusive')
  const [p] = await tx.select().from(projects).where(eq(projects.id, projectId))
  if (!p || p.status !== 'active' || p.noAi) return null
  const [live] = await tx
    .select({ id: agentTasks.id })
    .from(agentTasks)
    .where(and(eq(agentTasks.projectId, projectId), eq(agentTasks.presetKey, 'refresh'), inArray(agentTasks.state, [...LIVE_AGENT_TASK_STATES])))
    .limit(1)
  if (live) return null
  if (overBudget(await minutesUse(tx, projectId))) return null
  const room = KNOWLEDGE_REFRESH_DAILY_MAX - (await refreshedToday(tx, projectId))
  const due = await refreshCandidates(tx, projectId, 50)
  if (!due.length || room <= 0) return null
  const k = knowledgeEntries
  const pairs = sql.join(files.slice(0, 300).map((f) => sql`(${f.repo.toLowerCase()}, ${f.path.replace(/^\.?\/+/, '')})`), sql`, `)
  const citing = await tx
    .select({ id: k.id })
    .from(k)
    .where(
      and(
        inArray(k.id, due),
        sql`exists (select 1 from jsonb_array_elements(${k.sources}) s where s ? 'repo' and (lower(s->>'repo'), regexp_replace(s->>'path', '^\.?/+', '')) in (${pairs}))`,
      ),
    )
  const ids = due.filter((id) => citing.some((c) => c.id === id)).slice(0, room)
  if (!ids.length) return null
  const repos = await linkedRepoIds(tx, projectId)
  const preset = AGENT_PRESETS.refresh
  const [row] = await tx
    .insert(agentTasks)
    .values({
      projectId,
      workItemId: null,
      presetKey: 'refresh',
      goal: `Review ${ids.length} knowledge ${ids.length === 1 ? 'entry' : 'entries'} of this project citing files that ${what} changed (list_stale_knowledge lists them). Keep what is still correct, propose new versions for what is not.`,
      repoIds: repos,
      outputs: preset.outputs,
      exec: preset.exec,
      web: true,
      timeoutMinutes: preset.timeoutMinutes,
      maxCostUsd: preset.maxCostUsd.toFixed(2),
      createdBy: null,
      origin: 'workflow',
      knowledgeIds: ids,
    })
    .returning({ id: agentTasks.id })
  await recordEvent(ctx, {
    type: 'agent_task.created',
    projectId,
    workItemId: null,
    taskId: null,
    payload: { agentTaskId: row!.id, presetKey: 'refresh', entries: ids.length, repos: repos.length, scheduled: false, capture: true },
  })
  return row!.id
}

/** Entries given to refresh tasks of the project today (Bangkok day). */
async function refreshedToday(tx: Tx, projectId: string): Promise<number> {
  const [today] = await tx
    .select({ n: sql<number>`coalesce(sum(cardinality(${agentTasks.knowledgeIds})), 0)::int` })
    .from(agentTasks)
    .where(and(eq(agentTasks.projectId, projectId), eq(agentTasks.presetKey, 'refresh'), sql`${agentTasks.createdAt} >= ${TODAY_START}`))
  return Number(today?.n ?? 0)
}

async function linkedRepoIds(tx: Tx, projectId: string): Promise<string[]> {
  const repos = await tx
    .select({ id: projectRepos.id })
    .from(projectRepos)
    .where(eq(projectRepos.projectId, projectId))
    .orderBy(asc(projectRepos.pathWithNamespace))
    .limit(MAX_REPOS)
  return repos.map((r) => r.id)
}

/**
 * "ขอให้ AI อัปเดต" on the knowledge reader: a person queues a `refresh` task for one live, confirmed project entry,
 * whether or not it is due and whether or not the project's refresh schedule is on. The same limits as the schedule
 * hold otherwise: not no-AI (project, entry or its file), not an unreviewed GitLab / GitHub draft, no proposed new
 * version waiting, not already in a live refresh task, within the runner minutes and `KNOWLEDGE_REFRESH_DAILY_MAX`
 * entries a day. Returns the new task's id.
 */
export async function requestEntryRefresh(ctx: WorkCtx, me: Me, entryId: string): Promise<string> {
  const { tx } = ctx
  if (!me.isStaff) throw forbidden()
  const [found] = await tx.select().from(knowledgeEntries).where(eq(knowledgeEntries.id, entryId))
  if (!found || !found.projectId || !(await canSeeProject(tx, me, found.projectId))) throw notFound()
  const projectId = found.projectId
  await lockProject(tx, projectId, 'exclusive')
  const [p] = await tx.select().from(projects).where(eq(projects.id, projectId))
  if (!p) throw notFound()
  if (p.noAi) throw invalidState('no_ai')
  if (p.status !== 'active') throw invalidState('project_archived')
  const [e] = await tx.select().from(knowledgeEntries).where(eq(knowledgeEntries.id, entryId))
  if (!e || e.supersededAt || e.status !== 'confirmed') throw invalidState('not_refreshable')
  if (e.noAi) throw invalidState('no_ai')
  if (e.attachmentId) {
    const [a] = await tx.select({ noAi: attachments.noAi }).from(attachments).where(eq(attachments.id, e.attachmentId))
    if (a?.noAi) throw invalidState('no_ai')
  }
  const [pending] = await tx
    .select({ id: knowledgeEntries.id })
    .from(knowledgeEntries)
    .where(and(eq(knowledgeEntries.supersedesId, e.id), eq(knowledgeEntries.status, 'draft'), isNull(knowledgeEntries.supersededAt)))
    .limit(1)
  if (pending) throw invalidState('proposal_pending')
  const [live] = await tx
    .select({ id: agentTasks.id })
    .from(agentTasks)
    .where(and(eq(agentTasks.presetKey, 'refresh'), inArray(agentTasks.state, [...LIVE_AGENT_TASK_STATES]), sql`${e.id} = any(${agentTasks.knowledgeIds})`))
    .limit(1)
  if (live) throw invalidState('refresh_running')
  if (overBudget(await minutesUse(tx, projectId))) throw invalidState('budget_exceeded')
  if ((await refreshedToday(tx, projectId)) >= KNOWLEDGE_REFRESH_DAILY_MAX) throw invalidState('refresh_daily_limit')
  const repoIds = await linkedRepoIds(tx, projectId)
  const preset = AGENT_PRESETS.refresh
  const [row] = await tx
    .insert(agentTasks)
    .values({
      projectId,
      workItemId: null,
      presetKey: 'refresh',
      goal: `Review the knowledge entry "${e.title.replace(/\s+/g, ' ').slice(0, 200)}" of this project, which a person asked to bring up to date (list_stale_knowledge lists it). Keep it if it is still correct, propose a new version if it is not.`,
      repoIds,
      outputs: preset.outputs,
      exec: preset.exec,
      web: true,
      timeoutMinutes: preset.timeoutMinutes,
      maxCostUsd: preset.maxCostUsd.toFixed(2),
      createdBy: me.id,
      origin: 'person',
      knowledgeIds: [e.id],
    })
    .returning({ id: agentTasks.id })
  await recordEvent(ctx, {
    type: 'agent_task.created',
    projectId,
    workItemId: null,
    taskId: null,
    payload: { agentTaskId: row!.id, presetKey: 'refresh', entries: 1, repos: repoIds.length, scheduled: false },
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
