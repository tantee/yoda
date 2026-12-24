import { AGENT_PRESETS, KNOWLEDGE_READ_MAX_REPOS, KNOWLEDGE_REVIEW_MAX, KNOWLEDGE_TOPICS, knowledgeReadCostGuide, LIVE_AGENT_TASK_STATES, type KnowledgeReadRequest, type KnowledgeTopic, type Me } from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { Tx } from '../db/client.js'
import { agentTasks, knowledgeEntries, knowledgeOnboardings, projectRepos, projects } from '../db/schema.js'
import { isDue } from '../knowledge/due.js'
import { lockProject } from '../projects/access.js'
import { canSeeProject } from '../work/queries.js'
import { recordEvent, runWork, type WorkDeps } from '../work/context.js'
import { minutesUse, overBudget } from './budget.js'

export const ONBOARDING_PRESET = 'codebase-onboarding' as const
const PRESET = AGENT_PRESETS[ONBOARDING_PRESET]
/** A task reads at most this many repositories; later repositories are queued by their own task. */
const MAX_REPOS = KNOWLEDGE_READ_MAX_REPOS

const TOPIC_NAMES: Record<KnowledgeTopic, string> = { overview: 'overview', design: 'design system', api: 'API', data: 'data model', conventions: 'conventions' }
const NOTE = 'Note from the person who asked: '

/** What one read looks for in one repository. */
type ReadTarget = { id: string; path: string; branch: string; topics: KnowledgeTopic[]; review: boolean }

/** What the task asks, in one paragraph (the bounds are said out loud; the details are in the brief, `readBrief`). */
function goalOf(targets: ReadTarget[], notes: string[]): string {
  const topics = KNOWLEDGE_TOPICS.filter((t) => targets.some((x) => x.topics.includes(t)))
  const what = [
    topics.length ? `draft knowledge for the team (${topics.map((t) => TOPIC_NAMES[t]).join(', ')})` : null,
    targets.some((t) => t.review) ? 'check the knowledge Yoda already has against the current code' : null,
  ].filter(Boolean)
  return [
    `Read ${targets.map((t) => t.path).join(', ')} (read-only): ${what.join(' and ')}. Cite repository, path and commit; never copy secrets, credentials, .env values or personal/patient data.`,
    ...notes.map((n) => `${NOTE}${n}`),
  ].join('\n')
}

const notesOf = (goal: string): string[] => goal.split('\n').flatMap((l) => (l.startsWith(NOTE) ? [l.slice(NOTE.length)] : []))
const topicsOf = (list: Iterable<string>): KnowledgeTopic[] => {
  const set = new Set(list)
  return KNOWLEDGE_TOPICS.filter((t) => set.has(t))
}

export type OnboardingTrigger = 'auto' | 'manual'

/** Repos a submitted or accepted task has already read (the overview) for the branch it was queued on. */
async function coveredRepos(tx: Tx, projectId: string): Promise<Set<string>> {
  const rows = await tx
    .select({ repoId: knowledgeOnboardings.repoId, branch: knowledgeOnboardings.branch })
    .from(knowledgeOnboardings)
    .innerJoin(agentTasks, eq(agentTasks.id, knowledgeOnboardings.agentTaskId))
    .where(
      and(
        eq(knowledgeOnboardings.projectId, projectId),
        sql`'overview' = any(${knowledgeOnboardings.topics})`,
        inArray(agentTasks.state, ['submitted', 'accepted']),
      ),
    )
  return new Set(rows.map((r) => `${r.repoId}:${r.branch}`))
}

/**
 * The entries a read checks (at most `KNOWLEDGE_REVIEW_MAX`; `left`: how many wait for the next one). First the ones that
 * came due since a read had them, then the longest since a check or a read: one a read had and left open (a proposal
 * waits, or it could not tell) goes behind those that waited, so the next read takes what this one had no room for. They are the project's live facts and documents that cite a repository read with `review`, confirmed or still an
 * earlier read's draft; entries with no source at all when every linked repository is read; and the design document
 * when the design system is looked for. Never decisions (people's, not the code's), memory, uploads, "do not send to
 * AI", nor an entry for which something else's proposal waits for a person.
 */
async function entriesToReview(tx: Tx, projectId: string, targets: ReadTarget[], linkedCount: number): Promise<{ ids: string[]; left: number }> {
  const k = knowledgeEntries
  const reviewed = targets.filter((t) => t.review)
  const design = targets.some((t) => t.topics.includes('design'))
  const wanted = [
    ...(reviewed.length
      ? [sql`exists (select 1 from jsonb_array_elements(${k.sources}) s where s ? 'repo' and lower(s->>'repo') in (${sql.join(reviewed.map((t) => sql`${t.path.toLowerCase()}`), sql`, `)}))`]
      : []),
    ...(reviewed.length === linkedCount ? [sql`${k.sources} = '[]'::jsonb`] : []),
    ...(design ? [sql`${k.topic} = 'design'`] : []),
  ]
  if (!wanted.length) return { ids: [], left: 0 }
  // Rewriting the design document takes the design topic's instructions: other reads leave it alone.
  const scope = design ? sql`true` : sql`${k.topic} is null`
  // When a finished read last had the entry on its list.
  const hadAt = sql`(select max(o.read_at) from knowledge_onboardings o join agent_tasks t on t.id = o.agent_task_id where t.project_id = ${projectId} and ${k.id} = any(t.knowledge_ids))`
  const rows = await tx
    .select({ id: k.id })
    .from(k)
    .where(and(reviewable(projectId), sql`(${sql.join(wanted, sql` or `)})`, scope, noOtherProposal()))
    .orderBy(
      sql`${k.topic} is null`,
      sql`not (${isDue()} and (${hadAt} is null or coalesce(${k.dueAt} > ${hadAt}, false)))`,
      sql`greatest(${k.checkedAt}, ${k.createdAt}, ${hadAt})`,
      asc(k.id),
    )
  return { ids: rows.slice(0, KNOWLEDGE_REVIEW_MAX).map((r) => r.id), left: Math.max(0, rows.length - KNOWLEDGE_REVIEW_MAX) }
}

/** Task ids (as `source_ref`) of the project's reads: a draft with one of them is an AI draft nobody confirmed. */
const readTaskRefs = (projectId: string) => sql`(select t.id::text from ${agentTasks} t where t.project_id = ${projectId} and t.preset_key = ${ONBOARDING_PRESET})`

/** SQL: a live project fact or document a read may check, or rewrite while it is an earlier read's own draft. */
export function reviewable(projectId: string) {
  const k = knowledgeEntries
  return and(
    eq(k.projectId, projectId),
    eq(k.scope, 'project'),
    isNull(k.supersededAt),
    isNull(k.supersedesId),
    inArray(k.type, ['fact', 'document']),
    sql`not ${k.noAi}`,
    // A file's own text is not checked against code: only what people or the AI wrote.
    inArray(k.sourceKind, ['person', 'ai']),
    isNull(k.attachmentId),
    sql`(${k.status} = 'confirmed' or (${k.sourceKind} = 'ai' and ${k.sourceRef} in ${readTaskRefs(projectId)}))`,
  )
}

/** SQL: no proposal of the entry waits that something other than a read wrote (a capture's, a scheduled refresh's). */
export const noOtherProposal = () => sql`not exists (
  select 1 from knowledge_entries d
  where d.supersedes_id = ${knowledgeEntries.id} and d.status = 'draft' and d.superseded_at is null
    and coalesce(d.source_ref, '') not in ${readTaskRefs2()})`
const readTaskRefs2 = () => sql`(select t.id::text from ${agentTasks} t where t.project_id = d.project_id and t.preset_key = ${ONBOARDING_PRESET})`

/**
 * Queues (or extends) the one live codebase-onboarding task of a project: at most one queued/running task per
 * project. Automatic calls (`trigger: 'auto'`, no `me`) skip archived/no-AI projects, projects over their runner
 * minutes, projects with no repositories, and repositories and default branches already read; they look for the
 * overview only. A manual call (`me`, 1.118.0) is a person's read: the repositories, topics and note they chose, and a check
 * of the knowledge Yoda already has against the code. A task still queued takes the new repositories, topics and note
 * too (never a second live task); while one runs, a request it does not already cover is refused
 * (`knowledge_read_running`). Returns the task id, or null when an automatic call has nothing to do. Records
 * `agent_task.created` with the origin (`schedule` for automatic, `person` for manual).
 */
export async function queueCodebaseOnboarding(
  deps: WorkDeps,
  projectId: string,
  opts: { me?: Me; trigger?: OnboardingTrigger; request?: KnowledgeReadRequest } = {},
): Promise<string | null> {
  const me = opts.me ?? null
  const manual = me !== null
  const request: KnowledgeReadRequest = opts.request ?? { topics: ['overview'], review: manual }
  return runWork(deps, manual ? { id: me.id, kind: 'person' } : { id: null, kind: 'system' }, async (ctx) => {
    const { tx } = ctx
    await lockProject(tx, projectId, 'exclusive')
    const [p] = await tx.select({ status: projects.status, noAi: projects.noAi }).from(projects).where(eq(projects.id, projectId))
    if (!p) {
      // An automatic job for a project deleted while queued is a no-op.
      if (!manual) return null
      throw notFound()
    }
    if (manual && !(await canSeeProject(tx, me, projectId))) throw notFound()
    if (p.status !== 'active' || p.noAi) {
      if (!manual) return null
      throw invalidState(p.noAi ? 'no_ai' : 'project_archived')
    }
    const linked = await tx
      .select({ id: projectRepos.id, path: projectRepos.pathWithNamespace, defaultBranch: projectRepos.defaultBranch })
      .from(projectRepos)
      .where(eq(projectRepos.projectId, projectId))
      .orderBy(asc(projectRepos.pathWithNamespace), asc(projectRepos.id))
    if (!linked.length) {
      if (!manual) return null
      throw invalidState('repo_not_linked')
    }
    const chosen = request.repoIds ? new Set(request.repoIds) : null
    if (chosen && [...chosen].some((id) => !linked.some((r) => r.id === id))) throw new HttpError(422, { error: 'bad_request', reason: 'unknown_repo' })
    const covered = manual ? new Set<string>() : await coveredRepos(tx, projectId)
    const wanted: ReadTarget[] = linked
      .filter((r) => (chosen ? chosen.has(r.id) : !covered.has(`${r.id}:${r.defaultBranch ?? ''}`)))
      .map((r) => ({ id: r.id, path: r.path, branch: r.defaultBranch ?? '', topics: topicsOf(request.topics), review: request.review }))
    const notes = manual && request.note ? [request.note.replace(/\s+/g, ' ')] : []

    const live = (
      await tx
        .select()
        .from(agentTasks)
        .where(
          and(
            eq(agentTasks.projectId, projectId),
            eq(agentTasks.presetKey, ONBOARDING_PRESET),
            inArray(agentTasks.state, [...LIVE_AGENT_TASK_STATES]),
          ),
        )
        .orderBy(desc(agentTasks.createdAt), desc(agentTasks.id))
        .limit(1)
    )[0]
    if (live) {
      const rows = await tx.select().from(knowledgeOnboardings).where(eq(knowledgeOnboardings.agentTaskId, live.id))
      const has = (t: ReadTarget) => {
        const row = rows.find((r) => r.repoId === t.id)
        return !!row && t.topics.every((x) => row.topics.includes(x)) && (!t.review || row.review)
      }
      // A running task keeps its scope; its submit queues this job again for the repositories it did not cover.
      if (live.state !== 'queued') {
        if (manual && (notes.length || !wanted.every(has))) throw invalidState('knowledge_read_running')
        return live.id
      }
      // A queued task has not been claimed yet, so it can safely take more. A repository unlinked meanwhile leaves it.
      const targets: ReadTarget[] = linked.flatMap((r) => {
        const row = rows.find((x) => x.repoId === r.id)
        const add = wanted.find((w) => w.id === r.id)
        if (!row) return []
        return [{ id: r.id, path: r.path, branch: row.branch, topics: topicsOf([...row.topics, ...(add?.topics ?? [])]), review: row.review || !!add?.review }]
      })
      const missing = wanted.filter((w) => !targets.some((t) => t.id === w.id))
      const room = Math.max(0, MAX_REPOS - targets.length)
      if (chosen && missing.length > room) throw invalidState('too_many_repos')
      targets.push(...missing.slice(0, room))
      await saveTargets(tx, live.id, projectId, targets)
      const { ids, left } = await entriesToReview(tx, projectId, targets, linked.length)
      await tx
        .update(agentTasks)
        .set({
          repoIds: targets.map((r) => r.id),
          knowledgeIds: ids,
          knowledgeLeft: left,
          goal: goalOf(targets, [...new Set([...notesOf(live.goal), ...notes])]),
          maxCostUsd: costGuideOf(targets),
          updatedAt: sql`now()`,
        })
        .where(eq(agentTasks.id, live.id))
      return live.id
    }

    if (overBudget(await minutesUse(tx, projectId))) {
      if (!manual) return null
      throw invalidState('budget_exceeded')
    }
    const targets = wanted.slice(0, MAX_REPOS)
    if (!targets.length) return null
    const { ids, left } = await entriesToReview(tx, projectId, targets, linked.length)
    const [row] = await tx
      .insert(agentTasks)
      .values({
        projectId,
        workItemId: null,
        taskId: null,
        presetKey: ONBOARDING_PRESET,
        goal: goalOf(targets, notes),
        repoIds: targets.map((r) => r.id),
        knowledgeIds: ids,
        knowledgeLeft: left,
        outputs: PRESET.outputs,
        exec: PRESET.exec,
        // The onboarding agent reads the code only: no outside web lookups of internal names or code.
        web: PRESET.web ?? false,
        maxCostUsd: costGuideOf(targets),
        createdBy: manual ? me.id : null,
        origin: manual ? 'person' : 'schedule',
        route: 'runner',
        state: 'queued',
      })
      .returning({ id: agentTasks.id })
    if (!row) throw new Error('agent task insert returned no row')
    await saveTargets(tx, row.id, projectId, targets)
    await recordEvent(ctx, {
      type: 'agent_task.created',
      projectId,
      workItemId: null,
      taskId: null,
      payload: {
        agentTaskId: row.id,
        presetKey: ONBOARDING_PRESET,
        origin: manual ? 'person' : 'schedule',
        route: 'runner',
        repos: targets.length,
        repoIds: targets.map((r) => r.id),
        topics: topicsOf(targets.flatMap((t) => t.topics)),
        entries: ids.length,
        ...(left ? { entriesLeft: left } : {}),
        trigger: manual ? 'manual' : (opts.trigger ?? 'auto'),
        ...(manual ? { rerun: true } : { automatic: true }),
      },
    })
    return row.id
  })
}

const costGuideOf = (targets: ReadTarget[]): string => knowledgeReadCostGuide(topicsOf(targets.flatMap((t) => t.topics)).length).toFixed(2)

async function saveTargets(tx: Tx, taskId: string, projectId: string, targets: ReadTarget[]): Promise<void> {
  if (!targets.length) return
  await tx
    .insert(knowledgeOnboardings)
    .values(targets.map((r) => ({ projectId, repoId: r.id, branch: r.branch, agentTaskId: taskId, topics: r.topics, review: r.review })))
    .onConflictDoUpdate({
      target: [knowledgeOnboardings.agentTaskId, knowledgeOnboardings.repoId],
      set: { topics: sql`excluded.topics`, review: sql`excluded.review` },
    })
}

/** A run of the read was handed in: its repositories were read now (`knowledge_onboardings.read_at`). */
export async function markReposRead(tx: Tx, taskId: string, now: Date): Promise<void> {
  await tx.update(knowledgeOnboardings).set({ readAt: now }).where(eq(knowledgeOnboardings.agentTaskId, taskId))
}

/** Each repository's last finished read. */
export async function lastReads(tx: Tx | WorkDeps['db'], projectId: string) {
  return tx
    .selectDistinctOn([knowledgeOnboardings.repoId])
    .from(knowledgeOnboardings)
    .where(and(eq(knowledgeOnboardings.projectId, projectId), isNotNull(knowledgeOnboardings.readAt)))
    .orderBy(knowledgeOnboardings.repoId, desc(knowledgeOnboardings.readAt))
}
