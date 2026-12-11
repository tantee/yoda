import { PersonalEntryCreate, type ActionCard, type Me, type PersonalEntryPatch } from '@yoda/shared'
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
    // Only what the card changes (against the entry as the card saw it): a field changed on the web since is kept.
    // An unchanged repeat is left out too, so a split keeps the rest of its count and a moved weekly repeat its days.
    entryId = (await updateEntry(tx, me, card.entryId!, { ...cardChanges(card, input), scope: card.scope, occurrence: card.occurrence ?? undefined }, 'chat')).id
  } else {
    await deleteEntry(tx, me, card.entryId!, { scope: card.scope, occurrence: card.occurrence ?? undefined }, 'chat', card.removes)
  }
  const done: Card = { ...card, done: true, entryId }
  await tx
    .update(messages)
    .set({ actions: cards.map((c, i) => (i === index ? done : c)) })
    .where(eq(messages.id, messageId))
  return { entryId, card: done }
}

const TIME_KEYS = ['allDay', 'startsAt', 'endsAt', 'startDate', 'endDate'] as const
const FIELD_KEYS = ['title', 'location', 'onlineUrl', 'notes', 'visibility', 'busy', 'reminderMinutes', 'repeat'] as const

/**
 * The fields an update card (or its edited form) changes, compared with the entry as the card saw it (`before`). The
 * times go together when any of them changed. Without a `before`, everything given.
 */
export function cardChanges(card: Card, input: PersonalEntryCreate): Omit<PersonalEntryPatch, 'scope' | 'occurrence'> {
  if (!card.before) return input
  const was = PersonalEntryCreate.parse(draftInput(card.before))
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
  const out: Record<string, unknown> = {}
  if (TIME_KEYS.some((k) => !same(input[k], was[k]))) for (const k of TIME_KEYS) if (input[k] !== undefined) out[k] = input[k]
  for (const k of FIELD_KEYS) if (!same(input[k], was[k])) out[k] = input[k]
  return out as Omit<PersonalEntryPatch, 'scope' | 'occurrence'>
}
