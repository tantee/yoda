import { DESIGN_BODY_CHARS, DESIGN_SYSTEM_LIMITS, designIssues, designSources, DesignSystem, joinDesignDoc, KNOWLEDGE_BODY_CHARS, screenText, splitDesignDoc, type KnowledgeSource, type ListStaleInput, type MarkCheckedInput, type StaleKnowledge, type WriteKnowledgeInput } from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { invalidState } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { knowledgeEntries, knowledgeOnboardings, projectRepos } from '../db/schema.js'
import { dueExpr } from '../knowledge/due.js'
import { cleanSources, createAiEntryOnce, discardDraft, markChecked, proposeVersion, redraftEntry, type EntryRow } from '../knowledge/service.js'
import { asOwner, nowOf, type RunnerCtx, type RunnerDeps } from '../runners/claims.js'
import { runWork, type WorkCtx } from '../work/context.js'
import { noOtherProposal, ONBOARDING_PRESET, reviewable } from './onboarding.js'
import { liveAgentRun, lockLiveAgentRun } from './runs.js'
import type { AgentTaskRow } from './service.js'

/** Knowledge tools are open to an agent run only when its task hands back knowledge (the `refresh` preset). */
function requireKnowledgeOutput(task: AgentTaskRow): void {
  if (!task.outputs.includes('knowledge')) throw invalidState('read_only_task')
}

/** The live versions of the entries the task reviews (an entry edited since the task was queued: its newest version). */
export async function taskEntries(db: Db | Tx, task: AgentTaskRow) {
  if (!task.knowledgeIds.length) return []
  const k = knowledgeEntries
  const rows = await db
    .select({
      id: k.id,
      lineageId: k.lineageId,
      type: k.type,
      title: k.title,
      body: k.body,
      sources: k.sources,
      status: k.status,
      noAi: k.noAi,
      topic: k.topic,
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
  // A codebase read may also rewrite the drafts of an earlier read; nothing marked "do not send to AI" is reviewed.
  return rows.filter((r) => !r.noAi && (r.status === 'confirmed' || isRead(task)))
}

/** A read of the code (`codebase-onboarding`): it checks what Yoda has and drafts what it lacks. */
const isRead = (task: Pick<AgentTaskRow, 'presetKey'>) => task.presetKey === ONBOARDING_PRESET

/** One of the task's entries, live and locked, by its current id; 409 `not_in_task` otherwise. */
async function taskEntry(tx: Tx, task: AgentTaskRow, id: string): Promise<EntryRow> {
  const k = knowledgeEntries
  if (!(await taskEntries(tx, task)).some((e) => e.id === id)) throw invalidState('not_in_task')
  const [row] = await tx.select().from(k).where(eq(k.id, id)).for('update')
  if (!row || row.supersededAt) throw invalidState('not_in_task')
  return row
}

/** `list_stale_knowledge`: the entries this refresh run reviews, with their sources and why they are due. */
export async function agentListStale(deps: RunnerDeps, rc: RunnerCtx, input: ListStaleInput): Promise<{ entries: StaleKnowledge[]; total: number }> {
  const { task } = await liveAgentRun(deps, rc, input.runId)
  requireKnowledgeOutput(task)
  const rows = await taskEntries(deps.db, task)
  const from = input.offset ?? 0
  const entries = rows
    .slice(from, from + (input.limit ?? 20))
    .map((r) => ({
      id: r.id,
      type: r.type as StaleKnowledge['type'],
      status: r.status as StaleKnowledge['status'],
      title: r.title,
      body: r.body,
      sources: r.sources,
      due: r.due ?? null,
      checkedAt: r.checkedAt?.toISOString() ?? null,
      createdAt: r.createdAt.toISOString(),
    }))
  return { entries, total: rows.length }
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
    if (input.body.length > (input.design ? DESIGN_BODY_CHARS : KNOWLEDGE_BODY_CHARS)) throw invalidState(`knowledge_refused: the text is longer than ${input.design ? DESIGN_BODY_CHARS : KNOWLEDGE_BODY_CHARS} characters`)
    // A read of the code publishes drafts to the whole team: screen its text and sources for secrets and
    // personal/patient data before a person ever sees them (same filter as shared memory).
    if (isRead(task)) screenRead(input.title, input.body, input.reason ?? '', input.sources, input.design)
    // Security re-review of PR #164 (N2): shared memory (a project's or the department's, put into every run's system
    // prompt) is written only by a code round's `write_knowledge`, under its per-run quota and sensitive-item check;
    // an agent task (a knowledge refresh) neither writes it nor proposes a version of it.
    if (input.type === 'memory' && !task.workItemId) throw invalidState('memory_refused: an agent task does not share memory')
    if (input.design) return writeDesign(ctx, rc, task, input)
    if (input.noLongerTrue && !input.supersedes) throw invalidState('supersedes_required: noLongerTrue needs the entry it is about')
    if (input.supersedes) {
      const target = await taskEntry(ctx.tx, task, input.supersedes)
      if (target.type === 'memory') throw invalidState('memory_refused: shared memory is changed by people; write a new memory entry')
      if (input.noLongerTrue) return proposeRetired(ctx, rc, task, target, input)
      if (target.type !== input.type) throw invalidState('type_mismatch')
      if (target.topic === 'design') throw invalidState('design_required: the design document is written with its tokens (design)')
      return proposeText(ctx, rc, task, target, input)
    }
    if (isRead(task) && input.type !== 'progress') {
      // The same subject written again is a change of the entry Yoda has, not a second one beside it.
      const same = await sameTitle(ctx.tx, task, input.title)
      if (same) return same.ours ? same.row.id : proposeText(ctx, rc, task, same.row, input)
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
      proposalReason: input.reason ?? null,
    })
  })
}

/** Refuses a read's text that holds a secret or personal data: `knowledge_refused` names what was found. */
function screenRead(title: string, body: string, reason: string, sources: unknown, design: unknown): void {
  const hits = [`${title}\n${body}`, reason, sources ? JSON.stringify(sources) : '', design ? JSON.stringify(design, null, 1) : ''].flatMap((t) => screenText(t).blocked)
  const labels = [...new Set(hits.map((h) => h.label))]
  if (labels.length) throw invalidState(`knowledge_refused: ${labels.join(', ')}`)
}

/**
 * The project's fact or document with this title, whatever its case and spacing, that a read may change. `ours`: this
 * task wrote it and a person confirmed it meanwhile, so a retried run leaves it alone.
 */
async function sameTitle(tx: Tx, task: AgentTaskRow, title: string): Promise<{ row: EntryRow; ours: boolean } | null> {
  const k = knowledgeEntries
  const [row] = await tx
    .select()
    .from(k)
    .where(and(reviewable(task.projectId), sql`${k.topic} is null`, sql`lower(regexp_replace(btrim(${k.title}), '\\s+', ' ', 'g')) = ${title.trim().replace(/\s+/g, ' ').toLowerCase()}`))
    .orderBy(desc(k.createdAt))
    .limit(1)
    .for('update')
  return row ? { row, ours: row.status === 'confirmed' && row.sourceRef === task.id } : null
}

type Written = Pick<WriteKnowledgeInput, 'title' | 'body' | 'sources' | 'reason'>

/**
 * New text for an entry: nothing when it says the same (the entry counts as checked), an earlier read's draft rewritten
 * in place, and for an entry in force a proposed version beside it. A proposal something else wrote is never replaced.
 */
async function proposeText(ctx: WorkCtx, rc: RunnerCtx, task: AgentTaskRow, target: EntryRow, input: Written, topic?: 'design'): Promise<string> {
  const same = target.title.trim() === input.title.trim() && target.body.trim() === input.body.trim()
  if (target.status === 'draft') {
    if (same) return target.id
    return redraftEntry(ctx, target.id, { title: input.title, body: input.body, sources: input.sources, proposalReason: input.reason ?? null })
  }
  if (same && isRead(task)) {
    await markChecked(ctx, null, target.id)
    return target.id
  }
  if (isRead(task)) await assertNoOtherProposal(ctx.tx, target.id)
  return proposeVersion(ctx, rc.owner, { targetId: target.id, projectId: task.projectId, title: input.title, body: input.body, sources: input.sources, sourceRef: task.id, reason: input.reason, topic })
}

/** "No longer true": an earlier read's draft goes; an entry in force stays until a person agrees. */
async function proposeRetired(ctx: WorkCtx, rc: RunnerCtx, task: AgentTaskRow, target: EntryRow, input: Written): Promise<string> {
  if (!input.reason) throw invalidState('reason_required: say why the entry is no longer true')
  if (target.status === 'draft') {
    await discardDraft(ctx, null, target.id)
    return target.id
  }
  if (isRead(task)) await assertNoOtherProposal(ctx.tx, target.id)
  return proposeVersion(ctx, rc.owner, { targetId: target.id, projectId: task.projectId, title: target.title, body: target.body, sources: input.sources ?? target.sources, sourceRef: task.id, proposes: 'retire', reason: input.reason })
}

async function assertNoOtherProposal(tx: Tx, id: string): Promise<void> {
  const [free] = await tx.select({ id: knowledgeEntries.id }).from(knowledgeEntries).where(and(eq(knowledgeEntries.id, id), noOtherProposal()))
  if (!free) throw invalidState('proposal_pending: another proposed version of this entry waits for a person; leave it')
}

/**
 * The project's design document (1.118.0): the agent's prose and its typed tokens, joined into the one Markdown text
 * people read and edit. The first is a draft; later ones are proposed versions of it. Apps of repositories this read did
 * not cover keep the tokens they have.
 */
async function writeDesign(ctx: WorkCtx, rc: RunnerCtx, task: AgentTaskRow, input: WriteKnowledgeInput): Promise<string> {
  const k = knowledgeEntries
  const read = await ctx.tx
    .select({ path: projectRepos.pathWithNamespace, topics: knowledgeOnboardings.topics })
    .from(knowledgeOnboardings)
    .innerJoin(projectRepos, eq(projectRepos.id, knowledgeOnboardings.repoId))
    .where(eq(knowledgeOnboardings.agentTaskId, task.id))
  const mine = new Set(read.filter((r) => r.topics.includes('design')).map((r) => r.path.toLowerCase()))
  if (!mine.size) throw invalidState('design_refused: this task does not look for the design system')
  if (input.type !== 'document') throw invalidState('type_mismatch')
  const parsed = DesignSystem.safeParse(input.design)
  if (!parsed.success) throw invalidState(`design_refused: ${designIssues(parsed.error)}`)
  const [current] = await ctx.tx.select().from(k).where(and(eq(k.projectId, task.projectId), eq(k.topic, 'design'), isNull(k.supersededAt), isNull(k.supersedesId))).orderBy(desc(k.createdAt)).limit(1).for('update')
  if (current?.noAi) throw invalidState('no_ai')
  const had = current ? (splitDesignDoc(current.body).design?.apps ?? []) : []

  const known = new Set([...read.map((r) => r.path.toLowerCase()), ...had.map((a) => a.repo.toLowerCase())])
  const design = parsed.data
  const strange = [...design.apps.map((a) => a.repo), ...designSources(design).map((s) => s.repo)].find((r) => !known.has(r.toLowerCase()))
  if (strange) throw invalidState(`design_refused: ${strange.slice(0, 100)} is not a repository of this task`)
  // What this read did not look at stays as people have it, whatever the agent sent for it.
  const kept = had.filter((a) => !mine.has(a.repo.toLowerCase()))
  const fresh = design.apps.filter((a) => mine.has(a.repo.toLowerCase()))
  const apps = [...fresh, ...kept.map((a) => (fresh.some((f) => f.primary) ? { ...a, primary: false } : a))].slice(0, DESIGN_SYSTEM_LIMITS.apps)
  if (!apps.length) throw invalidState('design_refused: no app of a repository of this task')
  const full: DesignSystem = { schema: 1, apps }

  const cited: KnowledgeSource[] = [...(input.sources ?? []), ...designSources(full)]
  const seen = new Set<string>()
  const sources = cleanSources(cited).filter((s) => {
    const key = 'path' in s ? `${s.repo.toLowerCase()}:${s.path}` : JSON.stringify(s)
    return !seen.has(key) && !!seen.add(key)
  })
  const written = { title: input.title, body: joinDesignDoc(input.body, full), sources: sources.slice(0, 30), reason: input.reason }
  if (current) return proposeText(ctx, rc, task, current, written, 'design')
  return createAiEntryOnce(ctx, rc.owner, {
    scope: 'project',
    projectId: task.projectId,
    type: 'document',
    title: written.title,
    body: written.body,
    noAi: false,
    status: 'draft',
    sourceKind: 'ai',
    sourceRef: task.id,
    sources: written.sources,
    proposalReason: input.reason ?? null,
    topic: 'design',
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
    // A draft nobody confirmed has no review period: it waits for a person as it is.
    if (target.status !== 'confirmed') return
    await markChecked(ctx, null, target.id, { commit: input.commit, note: input.note })
  })
}

/** Entries of the task still waiting for review (for the context pack). */
export async function refreshList(db: Db, task: AgentTaskRow): Promise<{ id: string; title: string; due: string | null }[]> {
  const rows = await taskEntries(db, task)
  return rows.map((r) => ({ id: r.id, title: r.title, due: r.due ?? null }))
}

