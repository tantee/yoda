import { AgendaItemCreate, MeetingCreate, type ActionCard, type Me } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import { HttpError, notFound } from '../auth/plugin.js'
import { conversations, messages } from '../db/schema.js'
import { addTopicToAgenda } from '../discussions/agenda-items.js'
import type { WorkCtx } from '../work/context.js'
import { createMeeting, respondMeeting } from './service.js'

/**
 * นัดเลย on a meeting card (§4.10): books the meeting the secretary prepared in one of the person's own conversations,
 * as they see it now (`override`: the dialog's edited fields), puts its topics on the agenda and marks the card booked.
 * A card already booked returns its meeting (a second tap books nothing). Topics that can no longer go on it (decided
 * meanwhile) are skipped.
 */
export async function confirmMeetingCard(ctx: WorkCtx, me: Me, messageId: string, override?: unknown): Promise<string> {
  const { tx } = ctx
  const [m] = await tx
    .select({ id: messages.id, actions: messages.actions, authorKind: messages.authorKind })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(and(eq(messages.id, messageId), eq(conversations.ownerId, me.id)))
    .for('update', { of: messages })
  const cards = (m?.actions ?? []) as ActionCard[]
  const index = cards.findIndex((c) => c.type === 'meeting_proposal')
  const card = cards[index]
  if (!m || m.authorKind !== 'ai' || !card || card.type !== 'meeting_proposal') throw notFound()
  if (card.agendaId) return card.agendaId
  const d = card.draft
  const input = override
    ? MeetingCreate.parse(override)
    : MeetingCreate.parse({
        title: d.title,
        meetingAt: d.meetingAt,
        endsAt: d.endsAt,
        projectId: d.projectId,
        location: d.location,
        onlineUrl: d.onlineUrl,
        description: d.description,
        attendeeIds: d.attendees.filter((a) => !a.optional).map((a) => a.id),
        optionalIds: d.attendees.filter((a) => a.optional).map((a) => a.id),
      })
  // A card confirmed after its time (tapped the next day): refused, nobody is invited to the past (review L5).
  if (new Date(input.meetingAt).getTime() <= Date.now()) throw new HttpError(422, { error: 'invalid_state', reason: 'time_past' })
  const agendaId = await createMeeting(ctx, me, input)
  for (const t of d.topics) {
    // Each topic in a savepoint: one that cannot go on any more is skipped, the meeting stays.
    await tx
      .transaction((sp) => addTopicToAgenda({ ...ctx, tx: sp }, me, t.id, AgendaItemCreate.parse({ agendaId, makeDeck: false })))
      .catch(() => undefined)
  }
  const next = cards.map((c, i) => (i === index ? { ...card, agendaId } : c))
  await tx.update(messages).set({ actions: next }).where(eq(messages.id, messageId))
  return agendaId
}

/**
 * Saves the answer a secretary reply in one of `me`'s own conversations prepared (`meeting_response`, review L6), once:
 * the card is marked done. The meeting rules apply as on the meeting page (invited, not cancelled).
 */
export async function confirmMeetingResponse(ctx: WorkCtx, me: Me, messageId: string, which: { agendaId: string } | { n: number }): Promise<string> {
  const { tx } = ctx
  const [m] = await tx
    .select({ id: messages.id, actions: messages.actions, authorKind: messages.authorKind })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(and(eq(messages.id, messageId), eq(conversations.ownerId, me.id)))
    .for('update', { of: messages })
  const cards = (m?.actions ?? []) as ActionCard[]
  // By the meeting (web), or by its place among the reply's answer cards (a chat button's data is short).
  const answers = cards.flatMap((c, i) => (c.type === 'meeting_response' ? [i] : []))
  const index = 'n' in which ? (answers[which.n] ?? -1) : cards.findIndex((c) => c.type === 'meeting_response' && c.agendaId === which.agendaId)
  const card = cards[index]
  if (!m || m.authorKind !== 'ai' || !card || card.type !== 'meeting_response') throw notFound()
  if (card.done) return card.agendaId
  await respondMeeting(ctx, me, card.agendaId, { response: card.response, comment: card.comment, scope: 'this' })
  const next = cards.map((c, i) => (i === index ? { ...card, done: true } : c))
  await tx.update(messages).set({ actions: next }).where(eq(messages.id, messageId))
  return card.agendaId
}
