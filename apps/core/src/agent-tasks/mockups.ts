import { AgentTaskRevise, ArtifactComment, ArtifactCommentInput, UI_MOCKUP_MAX_ROUNDS, isImageArtifact, type AgentOrigin, type AgentResult, type Me } from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { forbidden, invalidState, notFound, HttpError } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { agentRuns, agentTasks, artifactComments, attachments, people, projects, runnerSettings, workItems } from '../db/schema.js'
import { createEntry } from '../knowledge/service.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { canSeeProject } from '../work/queries.js'
import { builtIn } from './presets.js'
import { insertAgentTask, lockForPerson, requireDecider, type AgentTaskRow } from './service.js'

type Conn = Db | Tx

/**
 * UI mockups (1.52): the "ออกแบบหน้าจอ (UI mockup)" preset hands back screenshots, a prototype zip and a design
 * note. Reviewers comment per image; "แก้ตามคอมเมนต์" sends the open comments back to the same runner and agent
 * session as a new round; a kept mockup may be saved to knowledge as the screen spec.
 */

const unprocessable = (reason: string) => new HttpError(422, { error: 'bad_request', reason })

/** States in which a mockup's files may be commented on: the result is shown (a draft or kept). */
const COMMENTABLE = ['submitted', 'accepted'] as const

async function visibleTask(db: Conn, me: Me, id: string): Promise<AgentTaskRow> {
  if (!me.isStaff) throw forbidden()
  const [row] = await db.select().from(agentTasks).where(eq(agentTasks.id, id))
  if (!row || !(await canSeeProject(db, me, row.projectId))) throw notFound()
  return row
}

function view(r: typeof artifactComments.$inferSelect & { authorName: string }): ArtifactComment {
  return ArtifactComment.parse({
    id: r.id,
    agentTaskId: r.agentTaskId,
    attachmentId: r.attachmentId,
    authorId: r.authorId,
    authorName: r.authorName,
    body: r.body,
    addressedBy: r.addressedBy,
    createdAt: r.createdAt.toISOString(),
  })
}

async function commentsOf(db: Conn, taskIds: string[]): Promise<ArtifactComment[]> {
  if (!taskIds.length) return []
  const rows = await db
    .select({ c: artifactComments, authorName: people.displayName })
    .from(artifactComments)
    .innerJoin(people, eq(people.id, artifactComments.authorId))
    .where(inArray(artifactComments.agentTaskId, taskIds))
    .orderBy(asc(artifactComments.createdAt), asc(artifactComments.id))
  return rows.map((r) => view({ ...r.c, authorName: r.authorName }))
}

/** Comment counts per task (the card's badge). */
export async function commentCounts(db: Conn, taskIds: string[]): Promise<Map<string, number>> {
  if (!taskIds.length) return new Map()
  const rows = await db
    .select({ id: artifactComments.agentTaskId, n: sql<number>`count(*)::int` })
    .from(artifactComments)
    .where(inArray(artifactComments.agentTaskId, taskIds))
    .groupBy(artifactComments.agentTaskId)
  return new Map(rows.map((r) => [r.id, Number(r.n)]))
}

/** `GET /agent-tasks/:id/artifact-comments`: staff who see the project, oldest first. */
export async function listArtifactComments(db: Conn, me: Me, id: string): Promise<ArtifactComment[]> {
  const row = await visibleTask(db, me, id)
  return commentsOf(db, [row.id])
}

/**
 * `POST /agent-tasks/:id/artifact-comments`: staff who see the project comment on one file the task handed back,
 * while its result is shown (submitted or kept). Records `agent_task.commented`.
 */
export async function addArtifactComment(deps: WorkDeps, me: Me, id: string, input: ArtifactCommentInput): Promise<ArtifactComment> {
  const body = ArtifactCommentInput.parse(input)
  if (!me.isStaff) throw forbidden()
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const row = await lockForPerson(ctx.tx, me, id)
    if (!(COMMENTABLE as readonly string[]).includes(row.state)) throw invalidState('not_commentable')
    const [file] = await ctx.tx
      .select({ id: attachments.id })
      .from(attachments)
      .where(and(eq(attachments.id, body.attachmentId), eq(attachments.agentTaskId, row.id)))
    if (!file) throw unprocessable('not_a_task_file')
    const [c] = await ctx.tx.insert(artifactComments).values({ agentTaskId: row.id, attachmentId: file.id, authorId: me.id, body: body.body }).returning()
    await recordEvent(ctx, {
      type: 'agent_task.commented',
      projectId: row.projectId,
      workItemId: row.workItemId,
      taskId: null,
      payload: { agentTaskId: row.id, attachmentId: file.id },
    })
    return view({ ...c!, authorName: me.displayName })
  })
}

/** `DELETE /artifact-comments/:id`: its author removes a comment no round was given yet. */
export async function deleteArtifactComment(deps: WorkDeps, me: Me, commentId: string): Promise<void> {
  if (!me.isStaff) throw forbidden()
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const [c] = await ctx.tx.select().from(artifactComments).where(eq(artifactComments.id, commentId))
    if (!c) throw notFound()
    await lockForPerson(ctx.tx, me, c.agentTaskId)
    if (c.authorId !== me.id) throw forbidden()
    if (c.addressedBy) throw invalidState('comment_addressed')
    await ctx.tx.delete(artifactComments).where(eq(artifactComments.id, c.id))
  })
}

/** The goal of a revision round: the first round's goal, then the comments per file and the note (people's words). */
export function revisionGoal(firstGoal: string, round: number, comments: { file: string; body: string; author: string }[], note: string | undefined): string {
  const lines = [firstGoal.trim(), '', `## รอบแก้ไขที่ ${round} (แก้ตามคอมเมนต์ / revise from the comments)`, '']
  lines.push('Change the mockup as the reviewers ask below; keep everything they did not comment on. Hand back every screen again (the runner captures them all).', '')
  const byFile = new Map<string, typeof comments>()
  for (const c of comments) byFile.set(c.file, [...(byFile.get(c.file) ?? []), c])
  for (const [file, list] of byFile) {
    lines.push(`### ${file}`)
    for (const c of list) lines.push(`- ${c.author}: ${c.body.replace(/\s+/g, ' ').trim()}`)
    lines.push('')
  }
  if (note?.trim()) lines.push('### หมายเหตุ (note)', note.trim(), '')
  return [...lines.join('\n').trim()].slice(0, 4000).join('')
}

/** The first round of a chain of rounds (its goal is the person's original request). */
async function firstRound(tx: Conn, row: AgentTaskRow): Promise<AgentTaskRow> {
  let cur = row
  for (let i = 0; cur.revisionOf && i < UI_MOCKUP_MAX_ROUNDS + 2; i++) {
    const [prev] = await tx.select().from(agentTasks).where(eq(agentTasks.id, cur.revisionOf))
    if (!prev) break
    cur = prev
  }
  return cur
}

/** The earlier rounds of a chain (newest first), not `row` itself. */
export async function earlierRounds(tx: Conn, row: Pick<AgentTaskRow, 'revisionOf'>): Promise<string[]> {
  const out: string[] = []
  let next = row.revisionOf
  for (let i = 0; next && i < UI_MOCKUP_MAX_ROUNDS + 2; i++) {
    out.push(next)
    const [prev] = await tx.select({ revisionOf: agentTasks.revisionOf }).from(agentTasks).where(eq(agentTasks.id, next))
    next = prev?.revisionOf ?? null
  }
  return out
}

/**
 * `POST /agent-tasks/:id/revise` ("แก้ตามคอมเมนต์"): a submitted UI mockup round goes back with its open comments (and
 * the note) as a new round on the same work item and step, started as the round was (a workflow step's round stays
 * the step's). The new round reads the earlier round's files (the prototype zip and the note) and is offered first to
 * the runner that made it, which keeps the mockup folder and the agent session (affinity, the admin's window). The
 * earlier round stays shown (`submitted`) while the new one runs: only when the new round hands back its result is the
 * earlier one set aside (`discarded`, reason `revised`, without giving its step back to people). When the new round
 * fails, expires or is cancelled, the earlier round can be kept, discarded or revised again, and its comments are open
 * again. Files of earlier rounds stay drafts until the chain is kept or discarded. Who may: those who may keep or
 * discard it. Returns the new id.
 */
export async function reviseMockup(deps: WorkDeps, me: Me, id: string, input: AgentTaskRevise = {}): Promise<string> {
  const body = AgentTaskRevise.parse(input)
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    const row = await lockForPerson(tx, me, id)
    await requireDecider(tx, me, row)
    if (row.presetKey !== 'ui-mockup') throw invalidState('not_a_mockup')
    if (row.state !== 'submitted') throw invalidState('not_submitted')
    await requireNoLiveRevision(tx, row)
    if (row.round >= UI_MOCKUP_MAX_ROUNDS) throw invalidState('too_many_rounds')
    if (row.workItemId) {
      const [item] = await tx.select({ state: workItems.state }).from(workItems).where(eq(workItems.id, row.workItemId))
      if (item?.state !== 'active') throw invalidState('work_item_not_active')
    }
    const open = await tx
      .select({ id: artifactComments.id, body: artifactComments.body, file: attachments.title, fileName: attachments.fileName, author: people.displayName })
      .from(artifactComments)
      .innerJoin(attachments, eq(attachments.id, artifactComments.attachmentId))
      .innerJoin(people, eq(people.id, artifactComments.authorId))
      .where(and(eq(artifactComments.agentTaskId, row.id), isNull(artifactComments.addressedBy)))
      .orderBy(asc(artifactComments.createdAt))
    if (!open.length && !body.note) throw unprocessable('nothing_to_revise')
    const first = await firstRound(tx, row)
    // The earlier round's prototype and note go to in/ (a fresh session starts from them when the runner kept nothing).
    const files = await tx
      .select({ id: attachments.id, format: attachments.format })
      .from(attachments)
      .where(and(eq(attachments.agentTaskId, row.id), isNull(attachments.purgedAt)))
    const inputs = files.filter((f) => f.format === 'zip' || f.format === 'md').map((f) => f.id)
    const round = row.round + 1
    const newId = await insertAgentTask(ctx, {
      projectId: row.projectId,
      workItemId: row.workItemId,
      taskId: row.taskId,
      conversationId: row.conversationId,
      preset: builtIn('ui-mockup'),
      goal: revisionGoal(first.goal, round, open.map((c) => ({ file: c.file ?? c.fileName, body: c.body, author: c.author })), body.note),
      repoIds: row.repoIds,
      exec: row.exec,
      web: row.web,
      timeoutMinutes: row.timeoutMinutes,
      createdBy: row.createdBy,
      origin: row.origin as AgentOrigin,
      artifactFormat: 'png',
      attachmentIds: [...new Set([...row.attachmentIds, ...inputs])].slice(0, 10),
    })
    // Affinity: the runner that made this round, for the admin's window (runner settings; 0 turns it off).
    const [last] = await tx
      .select({ runnerId: agentRuns.runnerId })
      .from(agentRuns)
      .where(and(eq(agentRuns.agentTaskId, row.id), eq(agentRuns.state, 'succeeded')))
      .orderBy(desc(agentRuns.startedAt))
      .limit(1)
    const [settings] = await tx.select({ minutes: runnerSettings.affinityMinutes }).from(runnerSettings).where(eq(runnerSettings.id, 1))
    const minutes = settings?.minutes ?? 10
    await tx
      .update(agentTasks)
      .set({
        revisionOf: row.id,
        round,
        ...(last && minutes > 0 ? { homeRunnerId: last.runnerId, homeUntil: sql`now() + make_interval(mins => ${minutes})` } : {}),
      })
      .where(eq(agentTasks.id, newId))
    if (open.length) await tx.update(artifactComments).set({ addressedBy: newId }).where(inArray(artifactComments.id, open.map((c) => c.id)))
    await recordEvent(ctx, {
      type: 'agent_task.revised',
      projectId: row.projectId,
      workItemId: row.workItemId,
      taskId: null,
      payload: { agentTaskId: row.id, revisionId: newId, round, comments: open.length, ...(last ? { homeRunnerId: last.runnerId } : {}) },
    })
    return newId
  })
}

/**
 * `POST /agent-tasks/:id/save-spec`: a kept UI mockup becomes the project's screen spec in knowledge (a `document`
 * entry, confirmed by the person who saves it): the design note, then the screens with their files. Once per task.
 */
export async function saveScreenSpec(deps: WorkDeps, me: Me, id: string): Promise<string> {
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    const row = await lockForPerson(tx, me, id)
    await requireDecider(tx, me, row)
    if (row.presetKey !== 'ui-mockup') throw invalidState('not_a_mockup')
    if (row.state !== 'accepted') throw invalidState('not_kept')
    const [ev] = await tx.execute<{ one: number }>(sql`select 1 as one from events where type = 'agent_task.spec_saved' and payload->>'agentTaskId' = ${row.id} limit 1`)
    if (ev) throw invalidState('spec_already_saved')
    const files = await tx
      .select({ id: attachments.id, title: attachments.title, fileName: attachments.fileName, format: attachments.format, text: attachments.extractedText, noAi: attachments.noAi })
      .from(attachments)
      .where(and(eq(attachments.agentTaskId, row.id), isNull(attachments.purgedAt)))
      .orderBy(asc(attachments.createdAt))
    const note = files.find((f) => f.format === 'md')
    const result = row.result as AgentResult | null
    const title = `สเปกหน้าจอ: ${[...(result?.summary.split('\n')[0] ?? row.goal).replace(/\s+/g, ' ')].slice(0, 160).join('')}`
    const screens = files.filter((f) => f.format && isImageArtifact(f.format)).map((f) => `- ${f.title ?? f.fileName} (\`${f.fileName}\`, attachment ${f.id})`)
    const zip = files.find((f) => f.format === 'zip')
    const body = [
      note?.text?.trim() || result?.report.trim() || row.goal,
      '',
      '## ภาพหน้าจอ (screens)',
      '',
      ...(screens.length ? screens : ['- (none)']),
      ...(zip ? ['', `ต้นแบบ (prototype): \`${zip.fileName}\`, attachment ${zip.id}`] : []),
      '',
      `ที่มา: agent task ${row.id} รอบที่ ${row.round}`,
    ].join('\n')
    // As the runner's own knowledge is: a draft (AI-made) on the work item (or the project) that people confirm, kept
    // from the AI when the project or any of its files is "do not send to AI".
    const [project] = await tx.select({ noAi: projects.noAi }).from(projects).where(eq(projects.id, row.projectId))
    const entryId = await createEntry(ctx, me, {
      scope: row.workItemId ? 'work_item' : 'project',
      projectId: row.projectId,
      ...(row.workItemId ? { workItemId: row.workItemId } : {}),
      type: 'document',
      noAi: !!project?.noAi || files.some((f) => f.noAi),
      status: 'draft',
      sourceKind: 'ai',
      title,
      body: [...body].slice(0, 100_000).join(''),
      sourceRef: `agent-task:${row.id}:spec`,
      ...(note ? { attachmentId: note.id } : {}),
    })
    await recordEvent(ctx, {
      type: 'agent_task.spec_saved',
      projectId: row.projectId,
      workItemId: row.workItemId,
      taskId: null,
      payload: { agentTaskId: row.id, entryId },
    })
    return entryId
  })
}

/** Keeping or discarding the last round settles the chain: the earlier rounds' draft files go. Their storage keys. */
export async function settleEarlierRounds(ctx: WorkCtx, row: Pick<AgentTaskRow, 'revisionOf'>): Promise<string[]> {
  const ids = await earlierRounds(ctx.tx, row)
  if (!ids.length) return []
  const rows = await ctx.tx
    .delete(attachments)
    .where(and(inArray(attachments.agentTaskId, ids), eq(attachments.draft, true)))
    .returning({ key: attachments.storageKey })
  return rows.map((r) => r.key)
}

/** States in which a round is still on its way (asked, waiting for approval, queued or running). */
const LIVE_STATES = ['proposed', 'approval', 'queued', 'running'] as const

/** Ids of UI mockup rounds that revise one of `ids` and are still on their way. */
export async function liveRevisions(db: Conn, ids: string[]): Promise<Set<string>> {
  if (!ids.length) return new Set()
  const rows = await db
    .select({ of: agentTasks.revisionOf })
    .from(agentTasks)
    .where(and(inArray(agentTasks.revisionOf, ids), inArray(agentTasks.state, [...LIVE_STATES])))
  return new Set(rows.flatMap((r) => (r.of ? [r.of] : [])))
}

/** A round whose revision is on its way waits for it: it is kept, discarded or revised again only after it ends. */
export async function requireNoLiveRevision(db: Conn, row: Pick<AgentTaskRow, 'id' | 'presetKey'>): Promise<void> {
  if (row.presetKey !== 'ui-mockup') return
  if ((await liveRevisions(db, [row.id])).has(row.id)) throw invalidState('revision_in_progress')
}

/**
 * A revision round ended (`recordAgentEvent`). Handed back: the earlier round, still shown, is set aside (`discarded`,
 * reason `revised`, its step not given back to people; its files stay drafts until the chain settles). Failed, expired
 * or cancelled: the earlier round stays as it was and its comments are open again. Returns true when the earlier round
 * is still the shown result (the caller then leaves the workflow step alone).
 */
export async function revisionEnded(ctx: WorkCtx, row: Pick<AgentTaskRow, 'id' | 'revisionOf' | 'presetKey'>, outcome: 'submitted' | 'failed' | 'expired' | 'cancelled'): Promise<boolean> {
  if (row.presetKey !== 'ui-mockup' || !row.revisionOf) return false
  const [earlier] = await ctx.tx.select().from(agentTasks).where(eq(agentTasks.id, row.revisionOf)).for('update')
  if (!earlier || earlier.state !== 'submitted') return false
  if (outcome === 'submitted') {
    await ctx.tx
      .update(agentTasks)
      .set({
        state: 'discarded',
        reason: 'revised',
        decidedAt: sql`now()`,
        updatedAt: sql`now()`,
        // A draft apply of the earlier round goes with it (as a discard does).
        ...(earlier.apply && (earlier.apply.state === 'draft' || earlier.apply.state === 'scheduled')
          ? { apply: { ...earlier.apply, state: 'discarded' as const, closedAt: new Date().toISOString() }, applyDueAt: null }
          : {}),
      })
      .where(eq(agentTasks.id, earlier.id))
    return false
  }
  await ctx.tx.update(artifactComments).set({ addressedBy: null }).where(eq(artifactComments.addressedBy, row.id))
  return true
}
