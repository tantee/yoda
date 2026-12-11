import { PersonalEntryCreate, type ActionCard, type Me } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import { notFound } from '../auth/plugin.js'
import type { Tx } from '../db/client.js'
import { conversations, messages } from '../db/schema.js'
import { createEntry, deleteEntry, draftInput, updateEntry } from './personal.js'

type Card = Extract<ActionCard, { type: 'personal_entry' }>

/**
 * ยืนยัน on a calendar card the secretary prepared (นัดหมายส่วนตัว, 1.71.0): applies it to the person's own calendar,
 * once (a second tap changes nothing). The card is found by its place among the reply's calendar cards, in one of the
 * person's own conversations. `override` (the web's "แก้ไขก่อน" dialog, a create or update only): the entry as the
 * person edited it. Returns the entry id (none once deleted).
 */
export async function confirmPersonalCard(tx: Tx, me: Me, messageId: string, n: number, override?: unknown): Promise<{ entryId: string | null; card: Card }> {
  const [m] = await tx
    .select({ id: messages.id, actions: messages.actions, authorKind: messages.authorKind })
    .from(messages)
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(and(eq(messages.id, messageId), eq(conversations.ownerId, me.id)))
    .for('update', { of: messages })
  const cards = (m?.actions ?? []) as ActionCard[]
  const index = cards.flatMap((c, i) => (c.type === 'personal_entry' ? [i] : []))[n] ?? -1
  const card = cards[index]
  if (!m || m.authorKind !== 'ai' || !card || card.type !== 'personal_entry') throw notFound()
  if (card.done) return { entryId: card.entryId, card }
  const input = override !== undefined && card.action !== 'delete' ? PersonalEntryCreate.parse(override) : draftInput(card.draft)
  let entryId: string | null = card.entryId
  if (card.action === 'create') {
    entryId = (await createEntry(tx, me, input, 'chat')).id
  } else if (card.action === 'update') {
    // An unchanged repeat is left out, so a split keeps the rest of its count and a moved weekly repeat its days.
    const { repeat, ...rest } = input
    const sameRepeat = !!card.before && JSON.stringify(card.before.repeat) === JSON.stringify(repeat)
    entryId = (await updateEntry(tx, me, card.entryId!, { ...rest, ...(sameRepeat ? {} : { repeat }), scope: card.scope, occurrence: card.occurrence ?? undefined }, 'chat')).id
  } else {
    await deleteEntry(tx, me, card.entryId!, { scope: card.scope, occurrence: card.occurrence ?? undefined }, 'chat')
  }
  const done: Card = { ...card, done: true, entryId }
  await tx
    .update(messages)
    .set({ actions: cards.map((c, i) => (i === index ? done : c)) })
    .where(eq(messages.id, messageId))
  return { entryId, card: done }
}
