import {
  answerText,
  applyOps,
  redactSecretsInProse,
  RequesterAsk,
  RequesterAskListItem,
  shown,
  WORKSPACE_ASK_BLOCKS_MAX,
  WORKSPACE_ASK_ELEMENT_MAX,
  WORKSPACE_ASK_LINE_MAX,
  WORKSPACE_ASK_SNAPSHOT_MAX_BYTES,
  WORKSPACE_ASK_QUESTIONS_MAX,
  WORKSPACE_ASKS_PER_DAY,
  WS_KIND_INFO,
  WS_KINDS,
  WorkspaceModel,
  type AskElement,
  type AskPreviewQuestion,
  type WorkspaceAskPreview,
  type Me,
  type RequesterAskAnswerInput,
  type WorkspaceAskInput,
  type WorkspaceAskSummary,
  type WorkspaceView,
  type WsKind,
  type WsOp,
} from '@yoda/shared'
import { and, desc, eq, gte, sql } from 'drizzle-orm'
import { HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { events, people, projects, workItems, workspaceAsks, workspaceMessages, workspaces } from '../db/schema.js'
import { notify } from '../notifications/service.js'
import { projectLanguages } from '../ai/language.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { liveTask, lockWorkspace, putVersion, requireAgree, versionOf, visibleWorkspace, type WorkspaceRow } from './service.js'

/**
 * 1.94.0, the BA step as one workspace (docs/design/requirements-workspace.md, "The BA step as one workspace"): the BA
 * sends the requester's open questions from the workspace instead of a separate "answer the questions" task. The
 * requester (staff or not) gets a notification and an entry on "Things I need to answer", and answers on a page that
 * shows only those questions and the elements they block, in plain words: never the rest of the requirement, the chat,
 * the versions or the team's pins. The answers come into the model as one version (source `answers`) with a line in
 * the chat, and the BA hears of it.
 */

type Conn = Db | Tx
type AskRow = typeof workspaceAsks.$inferSelect

const unprocessable = (reason: string) => new HttpError(422, { error: 'bad_request', reason })

/** The open questions for the requester in a model (not answered yet). */
export function requesterQuestions(m: WorkspaceModel) {
  return m.questions.filter((q) => q.to === 'requester' && !shown(q.answer).trim())
}

const toAskSummary = (a: AskRow): WorkspaceAskSummary => ({
  id: a.id,
  state: a.state as WorkspaceAskSummary['state'],
  questionIds: a.questionIds,
  sentAt: a.createdAt.toISOString(),
  answeredAt: a.answeredAt?.toISOString() ?? null,
  answeredN: a.versionN,
})

/** The workspace page's asking part: who answers, whether the viewer may ask (1.98.0: an agreer, not a teammate), the newest ask. */
export async function askingOf(db: Conn, ws: WorkspaceRow, opts: { canAgree: boolean; live: boolean }): Promise<WorkspaceView['asking']> {
  const [item] = await db.select({ requesterId: workItems.requesterId }).from(workItems).where(eq(workItems.id, ws.workItemId))
  const [requester] = item?.requesterId ? await db.select({ name: people.displayName }).from(people).where(eq(people.id, item.requesterId)) : []
  const [last] = await db.select().from(workspaceAsks).where(eq(workspaceAsks.workspaceId, ws.id)).orderBy(desc(workspaceAsks.createdAt)).limit(1)
  return {
    requesterName: requester?.name ?? null,
    canAsk: !!item?.requesterId && opts.canAgree && opts.live,
    ask: last ? toAskSummary(last) : null,
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The BA's side

/**
 * `POST /workspaces/:id/asks`: sends the requester's open questions of the main line (all, or the ones named). An open
 * ask takes the new questions in (one page for the requester); ten asks a day per workspace. Editors only, while the
 * workspace's task is open.
 */
export async function sendAsk(deps: WorkDeps, me: Me, id: string, input: WorkspaceAskInput): Promise<WorkspaceAskSummary> {
  const ws0 = await visibleWorkspace(deps.db, me, id)
  await requireAgree(deps.db, me, ws0)
  const lang = (await projectLanguages(deps.db, deps.config, ws0.projectId)).team
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    const ws = await lockWorkspace(tx, id)
    if (!(await liveTask(tx, ws))) throw invalidState('handed_off')
    // The BA read the preview at `baseN`: a head that moved since may have changed what the questions show, so the
    // dialog reads them again instead (security re-review of PR #182, N1).
    if (ws.headN !== input.baseN) throw invalidState('head_moved')
    const [item] = await tx.select({ requesterId: workItems.requesterId, title: workItems.title }).from(workItems).where(eq(workItems.id, ws.workItemId))
    if (!item?.requesterId) throw invalidState('no_requester')
    const model = WorkspaceModel.parse((await versionOf(tx, ws.id, ws.headN)).model)
    const open = requesterQuestions(model)
    if (!open.length) throw invalidState('no_open_questions')
    if (input.questionIds.some((q) => !open.some((o) => o.id === q))) throw unprocessable('unknown_question')
    const picked = open.filter((q) => input.questionIds.includes(q.id))
    // Sends, not rows (a re-send merges into the open ask): the workspace's `workspace.asked` events of the last day (L3).
    const day = sql`now() - interval '1 day'`
    const [{ n } = { n: 0 }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(events)
      .where(and(eq(events.type, 'workspace.asked'), eq(events.workItemId, ws.workItemId), gte(events.createdAt, day), sql`${events.payload}->>'workspaceId' = ${ws.id}`))
    if (n >= WORKSPACE_ASKS_PER_DAY) throw new HttpError(429, { error: 'rate_limited', reason: 'ask_limit' })
    // What the requester will read, fixed now: the page serves this snapshot, never the live model (review M1).
    const snap = picked.map((q) => previewQuestion(model, q.id, lang)!)

    const [current] = await tx.select().from(workspaceAsks).where(and(eq(workspaceAsks.workspaceId, ws.id), eq(workspaceAsks.state, 'open'))).for('update')
    const note = input.note ? redactSecretsInProse(input.note) : null
    let ask: AskRow
    // The requester was changed since: the open ask is closed and a new one goes to the new requester.
    if (current && current.requesterId !== item.requesterId) await closeAsk(ctx, ws, current)
    if (current && current.requesterId === item.requesterId) {
      const ids = [...new Set([...current.questionIds, ...picked.map((q) => q.id)])].slice(0, WORKSPACE_ASK_QUESTIONS_MAX)
      // A question sent again is shown as it reads now; the others keep what was sent.
      const snapshot = ids.map((id) => snap.find((x) => x.id === id) ?? current.snapshot.find((x) => x.id === id)).filter((x): x is AskPreviewQuestion => !!x)
      snapshotFits(snapshot)
      ;[ask] = (await tx
        .update(workspaceAsks)
        .set({ questionIds: ids, snapshot, note: note ?? current.note, sentBy: me.id, updatedAt: sql`now()` })
        .where(eq(workspaceAsks.id, current.id))
        .returning()) as [AskRow]
    } else {
      snapshotFits(snap.slice(0, WORKSPACE_ASK_QUESTIONS_MAX))
      ;[ask] = (await tx
        .insert(workspaceAsks)
        .values({ workspaceId: ws.id, workItemId: ws.workItemId, projectId: ws.projectId, requesterId: item.requesterId, questionIds: picked.slice(0, WORKSPACE_ASK_QUESTIONS_MAX).map((q) => q.id), snapshot: snap.slice(0, WORKSPACE_ASK_QUESTIONS_MAX), note, sentBy: me.id })
        .returning()) as [AskRow]
    }
    // What this send added, as kept (a merge over the limit drops the rest: re-review of PR #182, N5).
    const ids = picked.map((q) => q.id).filter((q) => ask.questionIds.includes(q))
    await recordEvent(ctx, { type: 'workspace.asked', projectId: ws.projectId, workItemId: ws.workItemId, taskId: ws.taskId, payload: { workspaceId: ws.id, askId: ask.id, questions: ids } })
    await notify(ctx, {
      personId: item.requesterId,
      kind: 'request_update',
      title: `ทีมมีคำถามถึงคุณ ${ask.questionIds.length} ข้อ`,
      body: item.title,
      link: `/questions/${ask.id}`,
      // Once per ask and number of questions: asking again with more questions notifies again.
      dedupeKey: `workspace-ask:${ask.id}:${ask.questionIds.length}`,
    })
    const text = lang === 'th' ? `ส่งคำถาม ${ids.join(', ')} ให้ผู้ขอตอบแล้ว` : `Sent ${ids.join(', ')} to the requester`
    await tx.insert(workspaceMessages).values({ workspaceId: ws.id, authorKind: 'person', personId: me.id, text })
    return toAskSummary(ask)
  })
}

/** Refuses a snapshot above `WORKSPACE_ASK_SNAPSHOT_MAX_BYTES` (422 `ask_too_large`; re-review of PR #182, N2). */
function snapshotFits(snapshot: AskPreviewQuestion[]): void {
  if (Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > WORKSPACE_ASK_SNAPSHOT_MAX_BYTES) throw unprocessable('ask_too_large')
}

/** A question of the model as the requester will read it (null: not an open question for the requester). */
function previewQuestion(m: WorkspaceModel, qid: string, lang: 'th' | 'en'): AskPreviewQuestion | null {
  const q = requesterQuestions(m).find((x) => x.id === qid)
  if (!q) return null
  return { id: q.id, question: clip(shown(q.title), WORKSPACE_ASK_LINE_MAX), blocks: q.blocks.map((b) => plainElement(m, b, lang)).filter((x): x is AskElement => !!x).slice(0, WORKSPACE_ASK_BLOCKS_MAX) }
}

/**
 * `GET /workspaces/:id/asks/preview`: the open questions for the requester of the main line, each exactly as the answer
 * page will show it (its text and the elements it blocks), for the BA to read and tick before sending (review M2).
 */
export async function previewAsk(deps: Pick<WorkDeps, 'db' | 'config'>, me: Me, id: string): Promise<WorkspaceAskPreview> {
  const ws = await visibleWorkspace(deps.db, me, id)
  await requireAgree(deps.db, me, ws)
  const lang = (await projectLanguages(deps.db, deps.config, ws.projectId)).team
  const model = WorkspaceModel.parse((await versionOf(deps.db, ws.id, ws.headN)).model)
  // Only what the BA can send: the questions not waiting in the open ask (re-review of PR #182, N2).
  // (An open ask to an earlier requester does not count: the next send closes it and asks the new one.)
  const [open] = await deps.db
    .select({ questionIds: workspaceAsks.questionIds })
    .from(workspaceAsks)
    .innerJoin(workItems, eq(workItems.id, workspaceAsks.workItemId))
    .where(and(eq(workspaceAsks.workspaceId, ws.id), eq(workspaceAsks.state, 'open'), eq(workspaceAsks.requesterId, workItems.requesterId)))
  const waiting = new Set(open?.questionIds ?? [])
  const questions = requesterQuestions(model)
    .filter((q) => !waiting.has(q.id))
    .slice(0, WORKSPACE_ASK_QUESTIONS_MAX)
    .map((q) => previewQuestion(model, q.id, lang)!)
  return { headN: ws.headN, questions }
}

async function closeAsk(ctx: WorkCtx, ws: { id: string; projectId: string; workItemId: string; taskId: string | null }, ask: AskRow): Promise<void> {
  await ctx.tx.update(workspaceAsks).set({ state: 'closed', updatedAt: sql`now()` }).where(eq(workspaceAsks.id, ask.id))
  await recordEvent(ctx, { type: 'workspace.ask_closed', projectId: ws.projectId, workItemId: ws.workItemId, taskId: ws.taskId, payload: { workspaceId: ws.id, askId: ask.id } })
}

/** The BA handed off (or the item ended): an open ask is closed, so the requester's page says it is no longer needed. */
export async function closeOpenAsks(ctx: WorkCtx, workspaceId: string): Promise<void> {
  const [ws] = await ctx.tx.select().from(workspaces).where(eq(workspaces.id, workspaceId))
  if (!ws) return
  const open = await ctx.tx.select().from(workspaceAsks).where(and(eq(workspaceAsks.workspaceId, workspaceId), eq(workspaceAsks.state, 'open')))
  for (const a of open) await closeAsk(ctx, ws, a)
}

// ---------------------------------------------------------------------------------------------------------------
// The requester's side

/** `GET /me/asks`: the open asks for `me` (any signed-in person), oldest first. */
export async function myAsks(db: Db, me: Me): Promise<RequesterAskListItem[]> {
  const rows = await db
    .select({ a: workspaceAsks, title: workItems.title, projectName: projects.name, askedBy: people.displayName })
    .from(workspaceAsks)
    .innerJoin(workItems, eq(workItems.id, workspaceAsks.workItemId))
    .innerJoin(projects, eq(projects.id, workspaceAsks.projectId))
    .leftJoin(people, eq(people.id, workspaceAsks.sentBy))
    .where(and(eq(workspaceAsks.requesterId, me.id), eq(workspaceAsks.state, 'open'), eq(workItems.state, 'active')))
    .orderBy(workspaceAsks.createdAt)
  const live: typeof rows = []
  for (const r of rows) {
    const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, r.a.workspaceId))
    // An ask whose BA step moved on without a hand-off (the task submitted another way) is not shown.
    if (ws && (await liveTask(db, ws))) live.push(r)
  }
  return live.map((r) =>
    RequesterAskListItem.parse({ id: r.a.id, workItemId: r.a.workItemId, workItemTitle: r.title, projectName: r.projectName, askedBy: r.askedBy, count: r.a.questionIds.length, sentAt: r.a.createdAt.toISOString() }),
  )
}

/** The ask, only for the person it was sent to (anyone else: 404, staff included). */
async function askFor(db: Conn, me: Me, askId: string, lock = false): Promise<AskRow> {
  if (!/^[0-9a-f-]{36}$/i.test(askId)) throw notFound()
  const q = db.select().from(workspaceAsks).where(eq(workspaceAsks.id, askId))
  const [a] = lock ? await q.for('update') : await q
  if (!a || a.requesterId !== me.id) throw notFound()
  return a
}

/** An element in plain words for the requester: its title and, for a story, who wants what and why and its criteria. */
function plainElement(m: WorkspaceModel, id: string, lang: 'th' | 'en'): AskElement | null {
  for (const kind of WS_KINDS as readonly WsKind[]) {
    // Only the plain kinds: a question never shows the team's rules, data, lifecycles or other questions.
    if (!PLAIN_KINDS.has(kind)) continue
    const list = m[WS_KIND_INFO[kind].list] as { id: string; title: unknown; detail?: unknown }[]
    const e = list.find((x) => x.id === id)
    if (!e) continue
    const lines: string[] = []
    if (kind === 'story') {
      const s = m.stories.find((x) => x.id === id)!
      lines.push(lang === 'th' ? `ในฐานะ ${shown(s.role)} ต้องการ ${shown(s.want)}${shown(s.so).trim() ? ` เพื่อ ${shown(s.so)}` : ''}` : `As ${shown(s.role)}, I want ${shown(s.want)}${shown(s.so).trim() ? ` so that ${shown(s.so)}` : ''}`)
      for (const c of s.ac) lines.push(`• ${shown(c.text)}`)
    } else if (kind === 'flow') {
      const f = m.flows.find((x) => x.id === id)!
      for (const n of f.nodes.filter((x) => x.type === 'step' || x.type === 'decision')) lines.push(`• ${shown(n.label)}`)
    } else if (e.detail) {
      lines.push(shown(e.detail as never))
    }
    // Bounded (re-review of PR #182, N2): each line, and the element as a whole.
    const title = clip(shown(e.title as never), WORKSPACE_ASK_LINE_MAX)
    let room = WORKSPACE_ASK_ELEMENT_MAX - title.length
    const kept: string[] = []
    for (const l of lines.filter((x) => x.trim()).slice(0, 20)) {
      if (room <= 0) break
      const line = clip(l, Math.min(WORKSPACE_ASK_LINE_MAX, room))
      kept.push(line)
      room -= line.length
    }
    return { id, kind, title, lines: kept }
  }
  return null
}
/** `text` cut to `max` characters, ending in "…" when cut. */
function clip(text: string, max: number): string {
  const chars = [...text]
  return chars.length <= max ? text : `${chars.slice(0, Math.max(0, max - 1)).join('')}…`
}
const PLAIN_KINDS = new Set<WsKind>(['goal', 'feature', 'story', 'flow', 'outOfScope', 'screen', 'useCase'])

/**
 * Whether an ask can still be answered: open, its item active and the workspace's task live. An ask that cannot is
 * shown as closed (and closed, when it was still open), so its page never outlives the BA step (review L2).
 */
async function askLive(db: Conn, a: AskRow): Promise<boolean> {
  if (a.state !== 'open') return false
  const [item] = await db.select({ state: workItems.state }).from(workItems).where(eq(workItems.id, a.workItemId))
  if (item?.state !== 'active') return false
  const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, a.workspaceId))
  return !!ws && !!(await liveTask(db, ws))
}

/**
 * `GET /me/asks/:id`: the questions of the ask and what each one blocks, **as they were sent** (the snapshot), with
 * the answers once answered. Never the live model (security review of PR #182, M1): an open ask leaves out a question
 * the BA has since turned to the team or removed; a closed one shows no questions at all, only that it is no longer
 * needed. Nothing else of the workspace.
 */
export async function myAsk(deps: Pick<WorkDeps, 'db' | 'config' | 'bus' | 'jobs'>, me: Me, askId: string): Promise<RequesterAsk> {
  const { db } = deps
  let a = await askFor(db, me, askId)
  if (a.state === 'open' && !(await askLive(db, a))) {
    await runWork(deps as WorkDeps, { id: null, kind: 'system' }, async (ctx) => {
      const [ws] = await ctx.tx.select().from(workspaces).where(eq(workspaces.id, a.workspaceId))
      const [row] = await ctx.tx.select().from(workspaceAsks).where(eq(workspaceAsks.id, a.id)).for('update')
      if (ws && row?.state === 'open') await closeAsk(ctx, ws, row)
    })
    a = await askFor(db, me, askId)
  }
  const [item] = await db.select({ title: workItems.title }).from(workItems).where(eq(workItems.id, a.workItemId))
  const [project] = await db.select({ name: projects.name }).from(projects).where(eq(projects.id, a.projectId))
  const [by] = a.sentBy ? await db.select({ name: people.displayName }).from(people).where(eq(people.id, a.sentBy)) : []
  let still: Set<string> | null = null
  if (a.state === 'open') {
    // Only whether each question is still an open question for the requester (ids, never content).
    const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, a.workspaceId))
    const model = ws ? WorkspaceModel.parse((await versionOf(db, ws.id, ws.headN)).model) : null
    still = new Set((model ? requesterQuestions(model) : []).filter((q) => sameQuestion(a, q.id, shown(q.title))).map((q) => q.id))
  }
  const given = new Map(a.answers.map((x) => [x.id, x]))
  const questions =
    a.state === 'closed'
      ? []
      : a.snapshot
          .filter((x) => a.state === 'answered' || still!.has(x.id))
          .map((x) => {
            const g = given.get(x.id)
            return { id: x.id, question: x.question, blocks: x.blocks, answer: g ? g.answer : null, teamDecides: g?.teamDecides ?? false }
          })
  return RequesterAsk.parse({
    id: a.id,
    state: a.state,
    workItemId: a.workItemId,
    workItemTitle: item?.title ?? '',
    projectName: project?.name ?? '',
    askedBy: by?.name ?? null,
    note: a.state === 'closed' ? null : a.note,
    sentAt: a.createdAt.toISOString(),
    answeredAt: a.answeredAt?.toISOString() ?? null,
    questions,
  })
}

/** The question in the model is the one that was sent (an id reused after a restore is not: review L4). */
function sameQuestion(a: AskRow, id: string, text: string): boolean {
  const sent = a.snapshot.find((x) => x.id === id)
  return !!sent && sent.question === text
}

/**
 * `POST /me/asks/:id/answers`: the requester's answers, once. Each answered question still open in the main line's head
 * gets its answer (a blank one stays open); the version is the requester's (source `answers`), with a line in the chat,
 * and the BA (the task's assignee, else whoever sent the ask) is told. Refused when the ask is closed or answered, or
 * the BA step was handed off meanwhile (the ask closes).
 */
export async function answerAsk(deps: WorkDeps, me: Me, askId: string, input: RequesterAskAnswerInput): Promise<{ n: number | null }> {
  const lang = await (async () => {
    const a = await askFor(deps.db, me, askId)
    return (await projectLanguages(deps.db, deps.config, a.projectId)).team
  })()
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    // The workspace first, then the ask: the order sendAsk and the hand-off take them in (no deadlock, review L1).
    const first = await askFor(tx, me, askId)
    const ws = await lockWorkspace(tx, first.workspaceId)
    const a = await askFor(tx, me, askId, true)
    if (a.state !== 'open') throw invalidState('ask_closed')
    const [item] = await tx.select({ state: workItems.state }).from(workItems).where(eq(workItems.id, a.workItemId))
    const task = item?.state === 'active' ? await liveTask(tx, ws) : null
    if (!task) {
      await closeAsk(ctx, ws, a)
      return { closed: true as const }
    }
    const asked = new Set(a.questionIds)
    const answers = input.answers.filter((x) => asked.has(x.id)).map((x) => ({ id: x.id, answer: redactSecretsInProse(x.answer).slice(0, 2000), teamDecides: x.teamDecides }))
    if (!answers.some((x) => x.answer.trim() || x.teamDecides)) throw unprocessable('no_answers')
    const head = WorkspaceModel.parse((await versionOf(tx, ws.id, ws.headN)).model)
    const ops: WsOp[] = []
    for (const x of answers) {
      const text = answerText(x)
      const q = head.questions.find((y) => y.id === x.id && y.to === 'requester')
      // Only into the question that was sent (same text), still open: never a new question that reuses its id (L4).
      if (!text || !q || shown(q.answer).trim() || !sameQuestion(a, q.id, shown(q.title))) continue
      ops.push({ op: 'update', id: q.id, fields: { answer: text } })
    }
    let n: number | null = null
    const answered = ops.map((o) => ('id' in o ? o.id : '')).filter(Boolean)
    if (ops.length) {
      const r = applyOps(head, ops, 'person')
      const summary = lang === 'th' ? `คำตอบจากผู้ขอ ${answered.join(', ')}` : `The requester answered ${answered.join(', ')}`
      n = await putVersion(ctx, ws, { model: r.model, ops, source: 'answers', authorKind: 'person', authorId: me.id, summary: summary.slice(0, 300) }, lang)
    }
    await tx.update(workspaceAsks).set({ state: 'answered', answers, versionN: n, answeredAt: sql`now()`, updatedAt: sql`now()` }).where(eq(workspaceAsks.id, a.id))
    await recordEvent(ctx, { type: 'workspace.ask_answered', projectId: ws.projectId, workItemId: ws.workItemId, taskId: ws.taskId, payload: { workspaceId: ws.id, askId: a.id, answered, n } })
    const text = lang === 'th' ? `ผู้ขอตอบคำถาม ${answered.join(', ') || '(ไม่มีข้อใหม่)'}${n ? ` เป็นฉบับที่ ${n}` : ''}` : `The requester answered ${answered.join(', ') || '(nothing new)'}${n ? `: version ${n}` : ''}`
    await tx.insert(workspaceMessages).values({ workspaceId: ws.id, authorKind: 'person', personId: me.id, text, versionN: n })
    const ba = task.assigneeId ?? a.sentBy
    if (ba) {
      const [item] = await tx.select({ title: workItems.title }).from(workItems).where(eq(workItems.id, ws.workItemId))
      await notify(ctx, {
        personId: ba,
        kind: 'task_assigned',
        title: lang === 'th' ? `ผู้ขอตอบคำถามแล้ว ${answered.length} ข้อ` : `The requester answered ${answered.length} question(s)`,
        body: item?.title ?? '',
        link: `/workspaces/${ws.id}`,
        dedupeKey: `workspace-ask-answered:${a.id}`,
      })
    }
    return { n }
  }).then((r) => {
    if ('closed' in r) throw invalidState('ask_closed')
    return r
  })
}

/** For tests and the hand-off: the asks of a workspace, newest first. */
export async function asksOf(db: Conn, workspaceId: string): Promise<AskRow[]> {
  return db.select().from(workspaceAsks).where(eq(workspaceAsks.workspaceId, workspaceId)).orderBy(desc(workspaceAsks.createdAt))
}

