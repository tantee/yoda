import {
  restrictedReason,
  XP_QUESTION_REMIND_BUSINESS_DAYS,
  XP_QUESTIONS_PER_PERSON_DAY,
  XpQuestionCard,
  type Me,
  type XpQuestionAnswer,
  type XpQuestionAsk,
  type XpQuestionConvert,
  type XpQuestionPanels,
  type XpQuestionView,
} from '@yoda/shared'
import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import { ensurePersonalConversation, postMessage } from '../chat/service.js'
import type { Db, Tx } from '../db/client.js'
import { conversations, people, projectMembers, projects, projectRelations, projectSurfaces, proposals, requests, workItems, xpQuestions } from '../db/schema.js'
import { createEntry } from '../knowledge/service.js'
import { holidaySet } from '../meetings/planning.js'
import { notify } from '../notifications/service.js'
import { personAsMe } from '../proposals/service.js'
import { fileRequest, requestLabel } from '../requests/service.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { memberRoles } from '../work/engine.js'
import { canSeeProject } from '../work/queries.js'
import { ordinaryProject, relationBetween, requireListedOrMember } from './xp.js'

/**
 * Work across projects phase C (docs/design/2026-12-19-cross-project.md §7.1, §11, D13, D14; 1.112.0): a question from a
 * person in project A to project B (คำถามจากโครงการอื่น), for what B's published surface does not answer. A question is
 * not a request: it creates no work in B and has no SLA. B's contacts are told; any member of B (or an admin) answers
 * it, may keep the answer as knowledge shared with related projects (บันทึกเป็นความรู้ที่แชร์), or turns it into a
 * request in B's inbox with the asker as requester (เปลี่ยนเป็นคำขอ). Still open after 3 business days, it is shown to
 * B's PMs once. The answer goes back to the chat it was asked from and onto A's work item's timeline.
 *
 * A person sends it (from the page, or by pressing ส่งคำถาม on the chat's card); the AI only drafts it (D8). Text with
 * patient data (a Thai national ID) or marked restricted by the sender is refused (§7.3). A question from a "do not
 * send to AI" project is marked so and keeps no AI working text.
 */

type Conn = Db | Tx
type QuestionRow = typeof xpQuestions.$inferSelect

const DAY = 86_400_000
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** The people B's question goes to: the relation's contacts, else B's default contacts, else B's PMs. */
export async function contactsFor(db: Conn, fromProjectId: string, toProjectId: string): Promise<string[]> {
  const rels = await db
    .select({ contacts: projectRelations.contacts })
    .from(projectRelations)
    .where(
      and(
        eq(projectRelations.state, 'active'),
        or(
          and(eq(projectRelations.consumerProjectId, fromProjectId), eq(projectRelations.providerProjectId, toProjectId)),
          and(eq(projectRelations.consumerProjectId, toProjectId), eq(projectRelations.providerProjectId, fromProjectId)),
        ),
      ),
    )
  const members = new Set(
    (await db.select({ id: projectMembers.personId }).from(projectMembers).where(eq(projectMembers.projectId, toProjectId))).map((m) => m.id),
  )
  // Contacts who left B are skipped (they no longer answer for it).
  const fromRelation = [...new Set(rels.flatMap((r) => r.contacts))].filter((id) => members.has(id))
  if (fromRelation.length) return fromRelation
  const [s] = await db.select({ contacts: projectSurfaces.defaultContacts }).from(projectSurfaces).where(eq(projectSurfaces.projectId, toProjectId))
  const defaults = (s?.contacts ?? []).filter((id) => members.has(id))
  if (defaults.length) return defaults
  return pmsOf(db, toProjectId)
}

async function pmsOf(db: Conn, projectId: string): Promise<string[]> {
  return (
    await db
      .select({ id: projectMembers.personId })
      .from(projectMembers)
      .where(and(eq(projectMembers.projectId, projectId), sql`'PM' = any(${projectMembers.roles})`))
  ).map((r) => r.id)
}

/** Refused when the text holds patient data, or the sender marked it restricted (§7.3). */
function requireUnrestricted(text: string, restricted: boolean): void {
  if (restricted || restrictedReason(text)) throw new HttpError(422, { error: 'invalid_state', reason: 'xp_restricted' })
}

/**
 * Asks B (`toProjectId`) from A (`input.fromProjectId`): any staff member of A (D4), B listed or theirs; at most 20 a
 * day per person (D14). Returns the question's id.
 */
export async function askProject(ctx: WorkCtx, me: Me, toProjectId: string, input: XpQuestionAsk): Promise<{ id: string }> {
  const { tx } = ctx
  if (!me.isStaff) throw forbidden()
  if (input.fromProjectId === toProjectId) throw invalidState('same_project')
  const from = await ordinaryProject(tx, input.fromProjectId)
  if (!from || !(await canSeeProject(tx, me, from.id))) throw notFound()
  const to = await ordinaryProject(tx, toProjectId)
  if (!to) throw notFound()
  await requireListedOrMember(tx, me, to.id)
  requireUnrestricted(input.question, input.restricted)
  if (restrictedReason(input.workingText)) throw new HttpError(422, { error: 'invalid_state', reason: 'xp_restricted' })
  let workItem: { id: string; title: string } | null = null
  if (input.workItemId) {
    const [w] = await tx.select({ id: workItems.id, title: workItems.title, projectId: workItems.projectId }).from(workItems).where(eq(workItems.id, input.workItemId))
    if (!w || w.projectId !== from.id) throw notFound()
    // Its title is shown to B with the question (review L7): never one that holds patient data.
    if (restrictedReason(w.title)) throw new HttpError(422, { error: 'invalid_state', reason: 'xp_restricted' })
    workItem = { id: w.id, title: w.title }
  }
  let conversationId: string | null = null
  if (input.conversationId) {
    const [c] = await tx.select({ id: conversations.id, ownerId: conversations.ownerId, kind: conversations.kind }).from(conversations).where(eq(conversations.id, input.conversationId))
    // Only the asker's own chat: an answer is never posted into a thread others read.
    if (c && c.ownerId === me.id && (c.kind === 'personal' || c.kind === 'intake')) conversationId = c.id
  }
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`xp-ask:${me.id}`}))`)
  const [{ n } = { n: 0 }] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(xpQuestions)
    .where(and(eq(xpQuestions.askedBy, me.id), gt(xpQuestions.createdAt, new Date(Date.now() - DAY))))
  if (n >= XP_QUESTIONS_PER_PERSON_DAY) throw new HttpError(429, { error: 'rate_limited', reason: 'xp_questions_per_day' })
  const [q] = await tx
    .insert(xpQuestions)
    .values({
      fromProjectId: from.id,
      toProjectId: to.id,
      fromWorkItemId: workItem?.id ?? null,
      askedBy: me.id,
      question: input.question,
      // A "do not send to AI" project's question carries no AI working text (§7.3).
      workingText: from.noAi ? '' : input.workingText,
      noAi: from.noAi,
      conversationId,
    })
    .returning({ id: xpQuestions.id })
  const id = q!.id
  const payload = { questionId: id, fromProjectId: from.id, toProjectId: to.id }
  await recordEvent(ctx, { type: 'xp_question.asked', projectId: from.id, workItemId: workItem?.id ?? null, taskId: null, payload: { ...payload, toProjectName: to.name } })
  await recordEvent(ctx, { type: 'xp_question.asked', projectId: to.id, workItemId: null, taskId: null, payload: { ...payload, fromProjectName: from.name } })
  for (const personId of await contactsFor(tx, from.id, to.id)) {
    if (personId === me.id) continue
    await notify(ctx, {
      personId,
      kind: 'project_relation',
      title: `คำถามจากโครงการ ${clip(from.name, 80)}`,
      body: clip(input.question, 300),
      link: `/projects/${to.id}?tab=requests&xp=questions`,
      dedupeKey: `xp-question:${id}`,
    })
  }
  if (input.proposalId) await settleCard(ctx, me, input.proposalId, from.id, id)
  return { id }
}

/** The chat's question card, settled as sent (only the drafter's own). */
async function settleCard(ctx: WorkCtx, me: Me, proposalId: string, fromProjectId: string, questionId: string): Promise<void> {
  const [p] = await ctx.tx.select().from(proposals).where(eq(proposals.id, proposalId)).for('update')
  if (!p || p.kind !== 'xp_question' || p.projectId !== fromProjectId || p.onBehalfOf !== me.id) throw notFound()
  if (p.state !== 'pending') throw invalidState()
  await ctx.tx
    .update(proposals)
    .set({ state: 'accepted', decidedAt: sql`now()`, decidedBy: me.id, payload: { ...((p.payload ?? {}) as Record<string, unknown>), questionId } })
    .where(eq(proposals.id, p.id))
}

/** The question card (`xp_question` proposal) sent when its drafter presses ส่งคำถาม. */
export async function sendQuestionCard(ctx: WorkCtx, me: Me, p: { id: string; projectId: string | null; payload: unknown }): Promise<{ questionId: string }> {
  if (!p.projectId) throw invalidState()
  const card = XpQuestionCard.parse(p.payload)
  const { id } = await askProject(ctx, me, card.toProjectId, {
    fromProjectId: p.projectId,
    ...(card.workItemId ? { workItemId: card.workItemId } : {}),
    question: card.question,
    workingText: card.workingText,
    restricted: false,
    ...(card.conversationId ? { conversationId: card.conversationId } : {}),
  })
  return { questionId: id }
}

async function lockQuestion(tx: Tx | Conn, id: string): Promise<QuestionRow> {
  const [q] = await (tx as Tx).select().from(xpQuestions).where(eq(xpQuestions.id, id)).for('update')
  if (!q) throw notFound()
  return q
}

/** Who answers for B: B's members and admins (contacts are members). */
async function mayAnswer(db: Conn, me: Me, q: QuestionRow): Promise<boolean> {
  return me.isAdmin || (await memberRoles(db, q.toProjectId, me.id)) !== null
}

/** Who withdraws for A: the asker while still in A, A's PMs, admins. */
async function mayWithdraw(db: Conn, me: Me, q: QuestionRow): Promise<boolean> {
  if (me.isAdmin) return true
  const roles = await memberRoles(db, q.fromProjectId, me.id)
  if (roles === null) return false
  return q.askedBy === me.id || roles.includes('PM')
}

/** The reader sees a question from A's side (A's members) or B's side (B's members), or as an admin. */
async function requireSees(db: Conn, me: Me, q: QuestionRow): Promise<void> {
  if (!me.isStaff) throw notFound()
  if (me.isAdmin) return
  if ((await memberRoles(db, q.fromProjectId, me.id)) !== null) return
  if ((await memberRoles(db, q.toProjectId, me.id)) !== null) return
  throw notFound()
}

/** B answers (§7.1 step 3); `saveAsKnowledge` keeps it as B's entry shared with related projects. */
export async function answerQuestion(ctx: WorkCtx, me: Me, id: string, input: XpQuestionAnswer): Promise<void> {
  const { tx } = ctx
  const q = await lockQuestion(tx, id)
  await requireSees(tx, me, q)
  if (!(await mayAnswer(tx, me, q))) throw forbidden()
  if (q.state !== 'open') throw invalidState('xp_question_closed')
  if (restrictedReason(input.answer) || (input.knowledgeTitle && restrictedReason(input.knowledgeTitle))) {
    throw new HttpError(422, { error: 'invalid_state', reason: 'xp_restricted' })
  }
  let savedEntryId: string | null = null
  let savedShared = false
  if (input.saveAsKnowledge) {
    // The entry is B's answer only, never A's question (review B1, M1): A addressed it to B alone, and a "do not send
    // to AI" A's text must never reach an AI. Its title is the one the answerer wrote, else the answer's first line.
    const to = await ordinaryProject(tx, q.toProjectId)
    const title = input.knowledgeTitle ?? clip(input.answer.split('\n').find((l) => l.trim())!.trim(), 200)
    // D11: sharing with related projects is B's PM's (or an admin's) call; anyone else saves it for B, and B's PMs are
    // asked to share it.
    savedShared = me.isAdmin || ((await memberRoles(tx, q.toProjectId, me.id)) ?? []).includes('PM')
    savedEntryId = await createEntry(ctx, me, {
      scope: 'project',
      projectId: q.toProjectId,
      type: 'fact',
      title,
      body: input.answer,
      // An answer to a "do not send to AI" project (or in one) stays away from AI, like the question.
      noAi: q.noAi || !!to?.noAi,
      share: savedShared ? 'related' : 'none',
    })
    if (!savedShared) {
      for (const personId of await pmsOf(tx, q.toProjectId)) {
        if (personId === me.id) continue
        await notify(ctx, {
          personId,
          kind: 'project_relation',
          title: 'คำตอบถึงโครงการอื่นถูกบันทึกเป็นความรู้ รอ PM ตัดสินใจแชร์',
          body: clip(title, 300),
          link: `/projects/${q.toProjectId}/knowledge/${savedEntryId}`,
          dedupeKey: `xp-question-saved:${q.id}`,
        })
      }
    }
  }
  await tx
    .update(xpQuestions)
    .set({ state: 'answered', answer: input.answer, answeredBy: me.id, answeredAt: new Date(), savedEntryId, updatedAt: new Date() })
    .where(eq(xpQuestions.id, q.id))
  const payload = { questionId: q.id, fromProjectId: q.fromProjectId, toProjectId: q.toProjectId, ...(savedEntryId ? { savedEntryId } : {}) }
  await recordEvent(ctx, { type: 'xp_question.answered', projectId: q.fromProjectId, workItemId: q.fromWorkItemId, taskId: null, payload })
  await recordEvent(ctx, { type: 'xp_question.answered', projectId: q.toProjectId, workItemId: null, taskId: null, payload })
  const toName = (await ordinaryProject(tx, q.toProjectId))?.name ?? ''
  if (q.askedBy && q.askedBy !== me.id) {
    await notify(ctx, {
      personId: q.askedBy,
      kind: 'project_relation',
      title: `${clip(toName, 80)} ตอบคำถามแล้ว`,
      body: clip(input.answer, 300),
      link: `/projects/${q.fromProjectId}?tab=requests&xp=questions`,
      dedupeKey: `xp-question-answered:${q.id}`,
    })
  }
  ctx.jobs.push({ name: 'xp-question-answered', id: q.id })
}

/** Job `xp-question-answered`: the answer card in the asker's chat (the one asked from, else their own), if still in A. */
export async function postAnswer(deps: WorkDeps, id: string): Promise<void> {
  const [q] = await deps.db.select().from(xpQuestions).where(eq(xpQuestions.id, id))
  if (!q?.askedBy) return
  const asker = await personAsMe(deps.db, q.askedBy)
  if (!asker?.isStaff) return
  if (!(await canSeeProject(deps.db, asker, q.fromProjectId))) return
  const conversationId = q.conversationId ?? (await ensurePersonalConversation(deps.db, asker))
  const toName = (await ordinaryProject(deps.db, q.toProjectId))?.name ?? ''
  const text = clip(`${toName} ตอบคำถามของคุณแล้ว: ${q.question.replace(/\s+/g, ' ')}`, 400)
  await runWork(deps, { id: null, kind: 'system' }, (ctx) => postMessage(ctx, { conversationId, authorKind: 'system', authorId: null, text, actions: [{ type: 'xp_answer', questionId: q.id }] }))
}

/** เปลี่ยนเป็นคำขอ (§7.1): B's member files it in B's inbox as a request from A, the asker as requester. */
export async function convertQuestion(ctx: WorkCtx, me: Me, id: string, input: XpQuestionConvert): Promise<{ requestId: string; number: number }> {
  const { tx } = ctx
  const q = await lockQuestion(tx, id)
  await requireSees(tx, me, q)
  if (!(await mayAnswer(tx, me, q))) throw forbidden()
  if (q.state !== 'open') throw invalidState('xp_question_closed')
  // The request is read by A's asker (its requester): no patient data in what B adds (review M2).
  if (restrictedReason(input.title) || restrictedReason(input.note)) throw new HttpError(422, { error: 'invalid_state', reason: 'xp_restricted' })
  const from = await ordinaryProject(tx, q.fromProjectId)
  if (!from) throw invalidState('project_gone')
  const relation = await relationBetween(tx, q.fromProjectId, q.toProjectId)
  const summary = [`คำถามจากโครงการ ${from.name}:`, q.question, input.note ? `\nหมายเหตุจากทีม: ${input.note}` : ''].filter(Boolean).join('\n')
  const filed = await fileRequest(ctx, {
    projectId: q.toProjectId,
    title: input.title,
    summary,
    source: 'project',
    sourceRef: { fromProjectId: q.fromProjectId, ...(q.fromWorkItemId ? { fromWorkItemId: q.fromWorkItemId } : {}), ...(relation ? { relationId: relation.id } : {}) },
    crossProject: {
      reason: q.question.slice(0, 2000),
      acceptance: '',
      interface: [],
      neededBy: null,
      condition: 'done',
      versionRange: null,
      workingText: q.noAi ? '' : q.workingText,
      fromNoAi: q.noAi,
      availableIn: null,
    },
    requesterId: q.askedBy,
    filedBy: me.id,
  })
  await tx.update(xpQuestions).set({ state: 'converted', convertedRequestId: filed.id, updatedAt: new Date() }).where(eq(xpQuestions.id, q.id))
  const payload = { questionId: q.id, fromProjectId: q.fromProjectId, toProjectId: q.toProjectId, requestId: filed.id, number: filed.number }
  await recordEvent(ctx, { type: 'xp_question.converted', projectId: q.fromProjectId, workItemId: q.fromWorkItemId, taskId: null, payload })
  await recordEvent(ctx, { type: 'xp_question.converted', projectId: q.toProjectId, workItemId: null, taskId: null, requestId: filed.id, payload })
  if (q.askedBy && q.askedBy !== me.id) {
    const toName = (await ordinaryProject(tx, q.toProjectId))?.name ?? ''
    await notify(ctx, {
      personId: q.askedBy,
      kind: 'project_relation',
      title: `${clip(toName, 80)} เปลี่ยนคำถามของคุณเป็นคำขอ ${requestLabel(filed.number)}`,
      body: clip(input.title, 300),
      link: `/projects/${q.fromProjectId}?tab=requests&xp=questions`,
      dedupeKey: `xp-question-converted:${q.id}`,
    })
  }
  return { requestId: filed.id, number: filed.number }
}

/** A's side takes the question back while it is open. */
export async function withdrawQuestion(ctx: WorkCtx, me: Me, id: string): Promise<void> {
  const { tx } = ctx
  const q = await lockQuestion(tx, id)
  await requireSees(tx, me, q)
  if (!(await mayWithdraw(tx, me, q))) throw forbidden()
  if (q.state !== 'open') throw invalidState('xp_question_closed')
  await tx.update(xpQuestions).set({ state: 'withdrawn', updatedAt: new Date() }).where(eq(xpQuestions.id, q.id))
  const payload = { questionId: q.id, fromProjectId: q.fromProjectId, toProjectId: q.toProjectId }
  await recordEvent(ctx, { type: 'xp_question.withdrawn', projectId: q.fromProjectId, workItemId: q.fromWorkItemId, taskId: null, payload })
  await recordEvent(ctx, { type: 'xp_question.withdrawn', projectId: q.toProjectId, workItemId: null, taskId: null, payload })
}

/* ---------- reading ---------- */

async function toViews(db: Conn, me: Me, rows: QuestionRow[], side: 'from' | 'to' | 'either'): Promise<XpQuestionView[]> {
  if (!rows.length) return []
  const projectIds = [...new Set(rows.flatMap((r) => [r.fromProjectId, r.toProjectId]))]
  const personIds = [...new Set(rows.flatMap((r) => [r.askedBy, r.answeredBy]).filter((x): x is string => !!x))]
  const itemIds = [...new Set(rows.map((r) => r.fromWorkItemId).filter((x): x is string => !!x))]
  const requestIds = [...new Set(rows.map((r) => r.convertedRequestId).filter((x): x is string => !!x))]
  const pNames = new Map((await db.select({ id: projects.id, name: projects.name }).from(projects).where(inArray(projects.id, projectIds))).map((p) => [p.id, p.name]))
  const names = personIds.length ? new Map((await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, personIds))).map((p) => [p.id, p.name])) : new Map<string, string>()
  const items = itemIds.length ? new Map((await db.select({ id: workItems.id, title: workItems.title }).from(workItems).where(inArray(workItems.id, itemIds))).map((w) => [w.id, w.title])) : new Map<string, string>()
  const reqs = requestIds.length ? new Map((await db.select({ id: requests.id, number: requests.number }).from(requests).where(inArray(requests.id, requestIds))).map((r) => [r.id, r.number])) : new Map<string, number>()
  const mineFrom = new Map<string, string[] | null>()
  const mineTo = new Map<string, string[] | null>()
  for (const r of rows) {
    if (!mineFrom.has(r.fromProjectId)) mineFrom.set(r.fromProjectId, await memberRoles(db, r.fromProjectId, me.id))
    if (!mineTo.has(r.toProjectId)) mineTo.set(r.toProjectId, await memberRoles(db, r.toProjectId, me.id))
  }
  return rows.map((r) => {
    const fromRoles = mineFrom.get(r.fromProjectId) ?? null
    const toRoles = mineTo.get(r.toProjectId) ?? null
    // B's side sees A's work item title (the question names it); A's side sees its own item.
    const item = r.fromWorkItemId && items.has(r.fromWorkItemId) ? { id: r.fromWorkItemId, title: items.get(r.fromWorkItemId)! } : null
    return {
      id: r.id,
      fromProject: { id: r.fromProjectId, name: pNames.get(r.fromProjectId) ?? '' },
      toProject: { id: r.toProjectId, name: pNames.get(r.toProjectId) ?? '' },
      workItem: item,
      askedBy: r.askedBy && names.has(r.askedBy) ? { id: r.askedBy, name: names.get(r.askedBy)! } : null,
      question: r.question,
      state: r.state as XpQuestionView['state'],
      answer: r.answer,
      answeredBy: r.answeredBy && names.has(r.answeredBy) ? { id: r.answeredBy, name: names.get(r.answeredBy)! } : null,
      answeredAt: r.answeredAt?.toISOString() ?? null,
      savedEntryId: r.savedEntryId,
      convertedRequest: r.convertedRequestId && reqs.has(r.convertedRequestId) ? { id: r.convertedRequestId, number: reqs.get(r.convertedRequestId)! } : null,
      noAi: r.noAi,
      createdAt: r.createdAt.toISOString(),
      canAnswer: r.state === 'open' && side !== 'from' && (me.isAdmin || toRoles !== null),
      canShareAnswer: me.isAdmin || (toRoles ?? []).includes('PM'),
      canWithdraw: r.state === 'open' && side !== 'to' && (me.isAdmin || (fromRoles !== null && (r.askedBy === me.id || fromRoles.includes('PM')))),
    }
  })
}

/** `GET /projects/:id/xp-questions`: questions to the project (incoming) and from it (outgoing); members and admins. */
export async function questionPanels(db: Db, me: Me, projectId: string): Promise<XpQuestionPanels> {
  if (!(await canSeeProject(db, me, projectId))) throw notFound()
  const incoming = await db
    .select()
    .from(xpQuestions)
    .where(eq(xpQuestions.toProjectId, projectId))
    .orderBy(sql`case when ${xpQuestions.state} = 'open' then 0 else 1 end`, desc(xpQuestions.createdAt))
    .limit(200)
  const outgoing = await db
    .select()
    .from(xpQuestions)
    .where(eq(xpQuestions.fromProjectId, projectId))
    .orderBy(sql`case when ${xpQuestions.state} = 'answered' then 0 when ${xpQuestions.state} = 'open' then 1 else 2 end`, desc(xpQuestions.createdAt))
    .limit(200)
  return { incoming: await toViews(db, me, incoming, 'to'), outgoing: await toViews(db, me, outgoing, 'from') }
}

/** `GET /xp-questions/:id` (the answer card reads it live). */
export async function getQuestion(db: Db, me: Me, id: string): Promise<XpQuestionView> {
  const [q] = await db.select().from(xpQuestions).where(eq(xpQuestions.id, id))
  if (!q) throw notFound()
  await requireSees(db, me, q)
  return (await toViews(db, me, [q], 'either'))[0]!
}

/** Open questions to the projects `me` answers for (their คำถามถึงฉัน): B's contacts, else B's members. */
export async function openQuestionsForMe(db: Db, me: Me): Promise<XpQuestionView[]> {
  if (!me.isStaff) return []
  const mine = (await db.select({ id: projectMembers.projectId }).from(projectMembers).where(eq(projectMembers.personId, me.id))).map((m) => m.id)
  if (!mine.length) return []
  const rows = await db.select().from(xpQuestions).where(and(inArray(xpQuestions.toProjectId, mine), eq(xpQuestions.state, 'open'))).orderBy(desc(xpQuestions.createdAt)).limit(100)
  const out: QuestionRow[] = []
  for (const r of rows) if ((await contactsFor(db, r.fromProjectId, r.toProjectId)).includes(me.id)) out.push(r)
  return toViews(db, me, out, 'to')
}

/* ---------- the daily look (D13) ---------- */

/** Business days (Monday to Friday, not a public holiday) between `from` and `to`. */
async function businessDaysBetween(db: Conn, from: Date, to: Date): Promise<number> {
  const day = (d: Date) => new Date(d.toLocaleString('en-US', { timeZone: 'Asia/Bangkok' }))
  const a = day(from)
  const b = day(to)
  const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const holidays = await holidaySet(db, iso(a), iso(b))
  let n = 0
  const d = new Date(a)
  d.setDate(d.getDate() + 1)
  while (d <= b) {
    const wd = d.getDay()
    if (wd !== 0 && wd !== 6 && !holidays.has(iso(d))) n++
    d.setDate(d.getDate() + 1)
  }
  return n
}

/** Job `xp-questions-daily`: open questions older than 3 business days, shown to B's PMs once. Returns how many. */
export async function remindOpenQuestions(deps: WorkDeps, now = new Date()): Promise<number> {
  const rows = await deps.db
    .select()
    .from(xpQuestions)
    .where(
      and(
        eq(xpQuestions.state, 'open'),
        isNull(xpQuestions.remindedAt),
        lt(xpQuestions.createdAt, new Date(now.getTime() - 3 * DAY)),
        // Review L3: never for a project archived since; the oldest first, so newer ones never starve due ones.
        sql`exists (select 1 from projects p where p.id = ${xpQuestions.toProjectId} and p.status = 'active')`,
        sql`exists (select 1 from projects p where p.id = ${xpQuestions.fromProjectId} and p.status = 'active')`,
      ),
    )
    .orderBy(asc(xpQuestions.createdAt))
    .limit(500)
  let n = 0
  for (const q of rows) {
    if ((await businessDaysBetween(deps.db, q.createdAt, now)) < XP_QUESTION_REMIND_BUSINESS_DAYS) continue
    await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
      const [locked] = await ctx.tx.select().from(xpQuestions).where(eq(xpQuestions.id, q.id)).for('update')
      if (!locked || locked.state !== 'open' || locked.remindedAt) return
      await ctx.tx.update(xpQuestions).set({ remindedAt: now }).where(eq(xpQuestions.id, q.id))
      const fromName = (await ordinaryProject(ctx.tx, q.fromProjectId))?.name ?? ''
      for (const personId of await pmsOf(ctx.tx, q.toProjectId)) {
        await notify(ctx, {
          personId,
          kind: 'project_relation',
          title: `คำถามจากโครงการ ${clip(fromName, 80)} ยังไม่มีคนตอบ`,
          body: clip(q.question, 300),
          link: `/projects/${q.toProjectId}?tab=requests&xp=questions`,
          dedupeKey: `xp-question-remind:${q.id}`,
        })
      }
      n++
    })
  }
  return n
}
