import { INTAKE_EDIT, type Attachment, type Me } from '@yoda/shared'
import { and, desc, eq, gt, gte, inArray, or } from 'drizzle-orm'
import { invalidState, HttpError, notFound } from '../auth/plugin.js'
import { attachmentsByIds } from '../attachments/service.js'
import { awayPeriods, conversations, intakeSessions, messages, projects } from '../db/schema.js'
import { recordEvent, runWork, type WorkDeps } from '../work/context.js'
import { visibleConversation } from '../chat/service.js'
import { otherRunning, stopRunning } from './chat.js'

const conflict = (reason: string) => new HttpError(409, { error: 'invalid_state', reason })
const unprocessable = (reason: string) => new HttpError(422, { error: 'bad_request', reason })

/** Tools whose answer may change something outside the chat (even when a card is not attached). */
const SIDE_EFFECT_KINDS = new Set(['propose', 'runner', 'note', 'intake', 'calendar'])
const FOCUS_LABEL = 'ตั้งโครงการของแชต'

export type ChatUndoOutcome = { messageId: string; text: string; attachments: Attachment[] }

/**
 * `POST /conversations/:id/undo`: takes back the caller's own newest prompt in the chat so it can be edited and sent
 * again. A running secretary turn of the caller is stopped first; its later commit finds the prompt gone and drops
 * everything. Removes the prompt and the AI/system messages generated for it (reply, failure or stopped marker) and
 * returns the prompt text with its files for the composer. Refused (409) when the latest prompt is someone else's,
 * another person's message or notification followed, another person's turn is running, or the completed exchange
 * left side effects that cannot be reverted safely (cards/proposals/tasks/timesheet/meetings/intake drafts or a
 * changed focus project). A `messageId` makes a double click remove the exchange once (the old prompt is gone, so
 * the next own prompt is never borrowed). Records `chat.exchange_undone` on project threads.
 */
const inFlight = new Map<string, Promise<ChatUndoOutcome>>()

export async function undoExchange(deps: WorkDeps, me: Me, conversationId: string, input: { messageId?: string } = {}): Promise<ChatUndoOutcome> {
  // A double click (or two tabs) waits on the one undo already running and gets its result: one exchange is removed.
  const key = `${me.id}:${conversationId}`
  const running = inFlight.get(key)
  if (running) return running
  const p = undoOnce(deps, me, conversationId, input)
  inFlight.set(key, p)
  try {
    return await p
  } finally {
    if (inFlight.get(key) === p) inFlight.delete(key)
  }
}

async function undoOnce(deps: WorkDeps, me: Me, conversationId: string, input: { messageId?: string }): Promise<ChatUndoOutcome> {
  if (otherRunning(conversationId, me.id)) throw conflict('not_your_turn')
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    await tx.select({ id: conversations.id }).from(conversations).where(eq(conversations.id, conversationId)).for('update')
    const c = await visibleConversation(tx, me, conversationId)
    if (!c) throw notFound()
    // An archived project's threads are a record: no undo there (as they take no new message or AI turn).
    if (c.projectId) {
      const [p] = await tx.select({ status: projects.status }).from(projects).where(eq(projects.id, c.projectId))
      if (p?.status === 'archived') throw invalidState('project_archived')
    }
    const [last] = await tx
      .select()
      .from(messages)
      .where(and(eq(messages.conversationId, conversationId), eq(messages.authorKind, 'person')))
      .orderBy(desc(messages.seq))
      .limit(1)
    if (!last) throw unprocessable('nothing_to_undo')
    if (input.messageId && input.messageId !== last.id) {
      const [target] = await tx
        .select({ id: messages.id })
        .from(messages)
        .where(and(eq(messages.conversationId, conversationId), eq(messages.id, input.messageId)))
      if (target) throw conflict('not_latest')
      throw unprocessable('nothing_to_undo')
    }
    if (last.authorId !== me.id) throw conflict('not_latest')
    if (last.cardAnswer || last.text === INTAKE_EDIT.th || last.text === INTAKE_EDIT.en) throw conflict('has_side_effects')

    const after = await tx
      .select()
      .from(messages)
      .where(and(eq(messages.conversationId, conversationId), gt(messages.seq, last.seq)))
      .orderBy(messages.seq)
    for (const m of after) {
      // Only the exchange's own reply/failure/stopped marker (pointing at this prompt) may go.
      if (m.authorKind === 'person' || m.replyToId !== last.id) throw conflict('not_latest')
      if ((m.actions as unknown[]).length) throw conflict('has_side_effects')
      for (const s of m.trace?.steps ?? []) {
        if (SIDE_EFFECT_KINDS.has(s.kind) || s.label === FOCUS_LABEL) throw conflict('has_side_effects')
      }
    }
    // Intake drafts changed by the turn are state outside the exchange: refuse instead of dropping them.
    const [draft] = await tx
      .select({ id: intakeSessions.id })
      .from(intakeSessions)
      .where(and(eq(intakeSessions.conversationId, conversationId), or(gte(intakeSessions.updatedAt, last.createdAt), gte(intakeSessions.createdAt, last.createdAt))))
      .limit(1)
    if (draft) throw conflict('has_side_effects')

    // `set_away` saves at once, and only a finished reply has its steps: a running, stopped or failed turn is checked
    // against the calendar itself.
    if (!c.projectId && !after.some((m) => m.trace)) {
      const [away] = await tx
        .select({ id: awayPeriods.id })
        .from(awayPeriods)
        .where(and(eq(awayPeriods.personId, me.id), gte(awayPeriods.createdAt, last.createdAt)))
        .limit(1)
      if (away) throw conflict('has_side_effects')
    }

    const files = await attachmentsByIds(tx, last.attachmentIds)
    const attachments = last.attachmentIds.flatMap((id) => {
      const a = files.get(id)
      return a ? [a] : []
    })
    const stopped = stopRunning(conversationId, me.id) > 0
    const ids = [last.id, ...after.map((m) => m.id)]
    await tx.delete(messages).where(and(eq(messages.conversationId, conversationId), inArray(messages.id, ids)))
    // The conversation's activity time goes back to what it was before the exchange.
    const [prev] = await tx
      .select({ at: messages.createdAt })
      .from(messages)
      .where(eq(messages.conversationId, conversationId))
      .orderBy(desc(messages.createdAt), desc(messages.seq))
      .limit(1)
    await tx.update(conversations).set({ lastMessageAt: prev?.at ?? null }).where(eq(conversations.id, conversationId))
    // Live: the other open pages of this thread drop the exchange too.
    ctx.emitted.push({ type: 'chat.exchange_undone', conversationId: c.id, projectId: c.projectId, workItemId: c.workItemId, taskId: null, personId: null })
    if (c.projectId) {
      await recordEvent(ctx, {
        type: 'chat.exchange_undone',
        projectId: c.projectId,
        workItemId: c.workItemId,
        taskId: null,
        payload: { conversationId: c.id, messageId: last.id, removed: ids.length, stopped },
      })
    }
    return { messageId: last.id, text: last.text, attachments }
  })
}
