import {
  CALENDAR_MAX_DAYS,
  PERSONAL_MAX_ALL_DAY_DAYS,
  PERSONAL_MAX_TIMED_MINUTES,
  PERSONAL_MINUTES_DEFAULT,
  type Me,
  type PersonalEntry,
  type PersonalEntryCreate,
  type PersonalEntryDeleteQuery,
  type PersonalEntryDraft,
  type PersonalEntryPatch,
  type PersonalLogAction,
  type PersonalLogEntry,
  type PersonalRepeat,
  type PersonalScope,
  type PersonalSource,
  type PersonalVisibility,
} from '@yoda/shared'
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, or, sql } from 'drizzle-orm'
import { forbidden, HttpError, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { people, personalEntries, personalEntryLog } from '../db/schema.js'
import { repeatCountBefore, repeatDates, repeatLastDate, repeatMatches, repeatWeekdays } from './personal-repeat.js'
import { bangkokInstant, bangkokParts, plusDays } from './recurrence.js'

/**
 * นัดหมายส่วนตัว (1.71.0): a person's own calendar entries. Every read and write here is the owner's: another person,
 * an admin included, gets 404 (entries are not probed). Others meet an entry only as busy time (`personalBusy`), with
 * its title when the owner made it visible. Every change is written to the owner's own history.
 */

type Conn = Db | Tx
const DAY_MS = 86_400_000
export type PersonalRow = typeof personalEntries.$inferSelect

type RefuseReason = 'time_range' | 'repeat_too_long' | 'repeat_until' | 'not_an_occurrence' | 'occurrence_required' | 'date_range' | 'too_many_entries' | 'series_too_big'
const refuse = (reason: RefuseReason) => new HttpError(422, { error: 'invalid_state', reason })

/** How many entries one person keeps (a repeat counts once), and how many changed days one repeat keeps. */
export const PERSONAL_MAX_ENTRIES = 1000
export const PERSONAL_MAX_SERIES_DAYS = 200
/** How far back and ahead an entry may start: a year back, five years on. */
export const PERSONAL_PAST_DAYS = 366
export const PERSONAL_FUTURE_DAYS = 5 * 366

/**
 * An entry starts within a year back and five years on (`now`: the server's clock). `floor` lowers the year back to a
 * start that already exists: an old repeat's first start, or an old day of it being changed, may stay where it is.
 */
function checkStartBound(startsAt: Date, now = Date.now(), floor?: Date): void {
  const t = startsAt.getTime()
  const lowest = Math.min(now - PERSONAL_PAST_DAYS * DAY_MS, floor?.getTime() ?? Infinity)
  if (!Number.isFinite(t) || t < lowest || t > now + PERSONAL_FUTURE_DAYS * DAY_MS) throw refuse('date_range')
}

/**
 * Room for one more of `personId`'s entries. The person's row is locked first (writes run in a transaction), so two
 * adds at once cannot both pass the count.
 */
async function ensureRoom(db: Conn, personId: string): Promise<void> {
  await db.select({ id: people.id }).from(people).where(eq(people.id, personId)).for('update')
  const [c] = await db.select({ n: sql<number>`count(*)::int` }).from(personalEntries).where(eq(personalEntries.personId, personId))
  if ((c?.n ?? 0) >= PERSONAL_MAX_ENTRIES) throw refuse('too_many_entries')
}

/** Room for one more changed day of a repeat (removed days plus days made entries of their own). */
async function ensureSeriesRoom(db: Conn, row: PersonalRow): Promise<void> {
  const [c] = await db.select({ n: sql<number>`count(*)::int` }).from(personalEntries).where(eq(personalEntries.seriesParentId, row.id))
  if (row.skipped.length + (c?.n ?? 0) >= PERSONAL_MAX_SERIES_DAYS) throw refuse('series_too_big')
}

/** The Bangkok date an entry occurrence starts on; an all-day entry's last day. */
const startDateOf = (at: Date) => bangkokParts(at).date
const lastDateOf = (row: Pick<PersonalRow, 'allDay' | 'endsAt'>) => (row.allDay ? bangkokParts(new Date(row.endsAt.getTime() - 1)).date : bangkokParts(row.endsAt).date)

export function toEntry(r: PersonalRow): PersonalEntry {
  return {
    id: r.id,
    title: r.title,
    allDay: r.allDay,
    startsAt: r.startsAt.toISOString(),
    endsAt: r.endsAt.toISOString(),
    startDate: startDateOf(r.startsAt),
    endDate: lastDateOf(r),
    location: r.location,
    onlineUrl: r.onlineUrl,
    notes: r.notes,
    visibility: r.visibility as PersonalVisibility,
    busy: r.busy,
    reminderMinutes: [...r.reminderMinutes],
    repeat: r.repeat ?? null,
    skipped: [...r.skipped].sort(),
    source: r.source as PersonalSource,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
  }
}

export const toDraft = (r: PersonalRow | PersonalEntry): PersonalEntryDraft => {
  const e = 'personId' in r ? toEntry(r) : r
  return {
    title: e.title,
    allDay: e.allDay,
    startsAt: e.startsAt,
    endsAt: e.endsAt,
    location: e.location,
    onlineUrl: e.onlineUrl,
    notes: e.notes,
    visibility: e.visibility,
    busy: e.busy,
    reminderMinutes: e.reminderMinutes,
    repeat: e.repeat,
  }
}

// --- Times ---------------------------------------------------------------------------------------------------------

type TimeInput = Pick<PersonalEntryCreate, 'allDay' | 'startsAt' | 'endsAt' | 'startDate' | 'endDate'>

/** An entry's first start and end from what was given, checked: the end after the start, not too long. */
export function entryTimes(input: TimeInput, now = Date.now(), floor?: Date): { startsAt: Date; endsAt: Date; allDay: boolean } {
  if (input.allDay) {
    if (!input.startDate) throw refuse('time_range')
    const last = input.endDate ?? input.startDate
    if (last < input.startDate) throw refuse('time_range')
    const days = Math.round((Date.parse(last) - Date.parse(input.startDate)) / DAY_MS) + 1
    if (days > PERSONAL_MAX_ALL_DAY_DAYS) throw refuse('time_range')
    const startsAt = bangkokInstant(input.startDate, '00:00')
    checkStartBound(startsAt, now, floor)
    return { startsAt, endsAt: bangkokInstant(plusDays(last, 1), '00:00'), allDay: true }
  }
  if (!input.startsAt) throw refuse('time_range')
  const startsAt = new Date(input.startsAt)
  const endsAt = input.endsAt ? new Date(input.endsAt) : new Date(startsAt.getTime() + PERSONAL_MINUTES_DEFAULT * 60_000)
  if (!(endsAt > startsAt) || endsAt.getTime() - startsAt.getTime() > PERSONAL_MAX_TIMED_MINUTES * 60_000) throw refuse('time_range')
  checkStartBound(startsAt, now, floor)
  return { startsAt, endsAt, allDay: false }
}

/** A repeat needs each occurrence to fit in a day, and an `until` on or after the first day. */
function checkRepeat(repeat: PersonalRepeat | null, t: { startsAt: Date; endsAt: Date; allDay: boolean }): void {
  if (!repeat) return
  const length = t.endsAt.getTime() - t.startsAt.getTime()
  if (length > DAY_MS) throw refuse('repeat_too_long')
  if (repeat.until && repeat.until < startDateOf(t.startsAt)) throw refuse('repeat_until')
}

export type Occurrence = { date: string; start: Date; end: Date }

/**
 * The entry's occurrences overlapping the Bangkok days `[from, to]`. A repeat keeps each occurrence's wall-clock time
 * (Bangkok has no daylight saving: whole days of milliseconds).
 */
export function occurrencesOf(row: Pick<PersonalRow, 'startsAt' | 'endsAt' | 'repeat' | 'skipped'> & { repeatUntil?: string | null }, from: string, to: string): Occurrence[] {
  const lo = bangkokInstant(from, '00:00').getTime()
  const hi = bangkokInstant(plusDays(to, 1), '00:00').getTime()
  const first = startDateOf(row.startsAt)
  const length = row.endsAt.getTime() - row.startsAt.getTime()
  if (!row.repeat) {
    return row.startsAt.getTime() < hi && row.endsAt.getTime() > lo ? [{ date: first, start: row.startsAt, end: row.endsAt }] : []
  }
  const skip = new Set(row.skipped)
  const out: Occurrence[] = []
  // From the day before: an occurrence may run past midnight into the range.
  // A stored row knows where its repeat ends (`repeat_until`): no working out on every read.
  for (const d of repeatDates(row.repeat, first, plusDays(from, -1), to, skip, 'repeatUntil' in row ? row.repeatUntil : undefined)) {
    const offset = Math.round((Date.parse(d) - Date.parse(first)) / DAY_MS) * DAY_MS
    const start = new Date(row.startsAt.getTime() + offset)
    const end = new Date(start.getTime() + length)
    if (start.getTime() < hi && end.getTime() > lo) out.push({ date: d, start, end })
  }
  return out
}

/** The occurrence on `date` of a repeating entry (not removed), or null. */
export function occurrenceOn(row: PersonalRow, date: string): Occurrence | null {
  // Days before the entry began are none of its; a day far ahead (year 9999) is refused before anything is worked out
  // from it. Old days of an old repeat stay reachable, to change or remove one.
  if (date < startDateOf(row.startsAt)) return null
  if (!(bangkokInstant(date, '12:00').getTime() <= Date.now() + PERSONAL_FUTURE_DAYS * DAY_MS)) throw refuse('date_range')
  if (!row.repeat) return startDateOf(row.startsAt) === date ? { date, start: row.startsAt, end: row.endsAt } : null
  if (row.skipped.includes(date) || !repeatMatches(row.repeat, startDateOf(row.startsAt), date)) return null
  return occurrencesOf(row, date, date).find((o) => o.date === date) ?? null
}

// --- Reads ---------------------------------------------------------------------------------------------------------

/** Rows of `personIds` that may have an occurrence in the Bangkok days `[from, to]`. */
export async function rowsBetween(db: Conn, personIds: readonly string[], from: string, to: string, opts: { busyOnly?: boolean } = {}): Promise<PersonalRow[]> {
  if (!personIds.length) return []
  const lo = bangkokInstant(plusDays(from, -1), '00:00')
  const hi = bangkokInstant(plusDays(to, 1), '00:00')
  return db
    .select()
    .from(personalEntries)
    .where(
      and(
        inArray(personalEntries.personId, [...personIds]),
        lt(personalEntries.startsAt, hi),
        or(
          and(isNull(personalEntries.repeat), gt(personalEntries.endsAt, lo)),
          and(sql`${personalEntries.repeat} is not null`, or(isNull(personalEntries.repeatUntil), gte(personalEntries.repeatUntil, plusDays(from, -1)))),
        ),
        opts.busyOnly ? eq(personalEntries.busy, true) : undefined,
      ),
    )
    .orderBy(asc(personalEntries.startsAt))
    // Nobody keeps more than PERSONAL_MAX_ENTRIES, so one person's entries never crowd out another's.
    .limit(PERSONAL_MAX_ENTRIES * personIds.length)
}

export type PersonalOccurrence = Occurrence & { row: PersonalRow }

/** Every occurrence of `personIds`' entries in the range, in time order. */
export async function personalOccurrences(db: Conn, personIds: readonly string[], from: string, to: string, opts: { busyOnly?: boolean } = {}): Promise<PersonalOccurrence[]> {
  const out: PersonalOccurrence[] = []
  for (const row of await rowsBetween(db, personIds, from, to, opts)) for (const o of occurrencesOf(row, from, to)) out.push({ ...o, row })
  return out.sort((a, b) => a.start.getTime() - b.start.getTime())
}

/**
 * Busy time from personal entries (for free time and conflicts): occurrences of entries that count as busy, overlapping
 * `[start, end)`. Callers show the title only to the owner, or to others when the entry is visible.
 */
export async function personalBusy(db: Conn, personIds: readonly string[], start: Date, end: Date, excludeEntryId?: string): Promise<PersonalOccurrence[]> {
  const list = await personalOccurrences(db, personIds, bangkokParts(start).date, bangkokParts(new Date(end.getTime() - 1)).date, { busyOnly: true })
  return list.filter((o) => o.row.id !== excludeEntryId && o.start < end && o.end > start)
}

/** The entry, 404 unless it is `me`'s own (admins too: personal entries are never opened by others). */
export async function requireOwnEntry(db: Conn, me: Me, id: string, lock = false): Promise<PersonalRow> {
  if (!me.isStaff) throw forbidden()
  const q = db.select().from(personalEntries).where(and(eq(personalEntries.id, id), eq(personalEntries.personId, me.id)))
  const [row] = lock ? await q.for('update') : await q
  if (!row) throw notFound()
  return row
}

/** `GET /me/calendar-entries`: the caller's entries with an occurrence in the range. */
export async function myEntries(db: Conn, me: Me, from: string, to: string): Promise<PersonalEntry[]> {
  if (!me.isStaff) throw forbidden()
  if ((Date.parse(to) - Date.parse(from)) / DAY_MS + 1 > CALENDAR_MAX_DAYS) throw new HttpError(422, { error: 'invalid_state', reason: 'range_too_long' })
  return (await rowsBetween(db, [me.id], from, to)).filter((r) => occurrencesOf(r, from, to).length).map(toEntry)
}

// --- History -------------------------------------------------------------------------------------------------------

const LOGGED: (keyof PersonalEntryDraft)[] = ['title', 'allDay', 'startsAt', 'endsAt', 'location', 'onlineUrl', 'notes', 'visibility', 'busy', 'reminderMinutes', 'repeat']

/** The fields that differ between two versions of an entry (`{ field: { from, to } }`). */
export function diffEntries(a: PersonalEntryDraft, b: PersonalEntryDraft): Record<string, { from: unknown; to: unknown }> {
  const out: Record<string, { from: unknown; to: unknown }> = {}
  for (const k of LOGGED) {
    if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) out[k] = { from: a[k], to: b[k] }
  }
  return out
}

async function log(
  db: Conn,
  me: Me,
  e: { entryId: string; action: PersonalLogAction; title: string; via: PersonalSource; scope?: PersonalScope | null; occurrence?: string | null; changes?: Record<string, { from: unknown; to: unknown }> },
): Promise<void> {
  await db.insert(personalEntryLog).values({
    personId: me.id,
    entryId: e.entryId,
    action: e.action,
    title: e.title,
    via: e.via,
    scope: e.scope ?? null,
    occurrence: e.occurrence ?? null,
    changes: e.changes ?? {},
  })
}

/** `GET /me/calendar-entries/log`: the caller's own history (nobody else's, admins included). */
export async function myEntryLog(db: Conn, me: Me, q: { entryId?: string; limit: number }): Promise<PersonalLogEntry[]> {
  if (!me.isStaff) throw forbidden()
  const rows = await db
    .select()
    .from(personalEntryLog)
    .where(and(eq(personalEntryLog.personId, me.id), q.entryId ? eq(personalEntryLog.entryId, q.entryId) : undefined))
    .orderBy(desc(personalEntryLog.at))
    .limit(q.limit)
  return rows.map((r) => ({
    id: r.id,
    entryId: r.entryId,
    action: r.action as PersonalLogAction,
    scope: (r.scope as PersonalScope | null) ?? null,
    occurrence: r.occurrence,
    via: r.via as PersonalSource,
    title: r.title,
    changes: r.changes,
    at: r.at.toISOString(),
  }))
}

// --- Writes --------------------------------------------------------------------------------------------------------

type Values = Omit<typeof personalEntries.$inferInsert, 'id' | 'personId' | 'createdAt' | 'updatedAt'>

/**
 * A row's values, checked. The start is checked against the bound (a year back, five years on), the year back lowered
 * to `floor` when given: a start already there (an old repeat moved as a whole may not move further back than it began;
 * an old day changed may stay on its day).
 */
function values(input: Omit<PersonalEntryCreate, 'startsAt' | 'endsAt' | 'startDate' | 'endDate'>, t: { startsAt: Date; endsAt: Date; allDay: boolean }, source: PersonalSource, floor?: Date): Values {
  checkStartBound(t.startsAt, Date.now(), floor)
  checkRepeat(input.repeat, t)
  const repeat = input.repeat ?? null
  return {
    title: input.title,
    allDay: t.allDay,
    startsAt: t.startsAt,
    endsAt: t.endsAt,
    location: input.location,
    onlineUrl: input.onlineUrl ?? null,
    notes: input.notes,
    visibility: input.visibility,
    busy: input.busy ?? !t.allDay,
    reminderMinutes: input.reminderMinutes,
    repeat,
    repeatUntil: repeat ? repeatLastDate(repeat, startDateOf(t.startsAt)) : null,
    source,
  }
}

/** `POST /me/calendar-entries`, and the chat's confirmed card: a new entry of the caller's own. */
export async function createEntry(db: Conn, me: Me, input: PersonalEntryCreate, via: PersonalSource = 'web'): Promise<PersonalEntry> {
  if (!me.isStaff) throw forbidden()
  const v = values(input, entryTimes(input), via)
  await ensureRoom(db, me.id)
  const [row] = await db
    .insert(personalEntries)
    .values({ personId: me.id, ...v })
    .returning()
  await log(db, me, { entryId: row!.id, action: 'created', title: row!.title, via })
  return toEntry(row!)
}

/** The current values of a row as create input (times as given, for merging a patch). */
function asInput(row: PersonalRow): PersonalEntryCreate {
  const e = toEntry(row)
  return {
    title: e.title,
    allDay: e.allDay,
    startsAt: e.startsAt,
    endsAt: e.endsAt,
    startDate: e.startDate,
    endDate: e.endDate,
    location: e.location,
    onlineUrl: e.onlineUrl,
    notes: e.notes,
    visibility: e.visibility,
    busy: e.busy,
    reminderMinutes: e.reminderMinutes,
    repeat: e.repeat,
  }
}

/** The patch's times, or the occurrence's own when the patch gives none. An old occurrence may keep its old day. */
function patchedTimes(patch: PersonalEntryPatch, occ: { start: Date; end: Date }, allDay: boolean): { startsAt: Date; endsAt: Date; allDay: boolean } {
  const floor = occ.start
  const toAllDay = patch.allDay ?? allDay
  const timesGiven = patch.startsAt !== undefined || patch.endsAt !== undefined || patch.startDate !== undefined || patch.endDate !== undefined || patch.allDay !== undefined
  if (!timesGiven) return { startsAt: occ.start, endsAt: occ.end, allDay }
  if (toAllDay) {
    const startDate = patch.startDate ?? startDateOf(occ.start)
    const length = Math.max(1, Math.round((occ.end.getTime() - occ.start.getTime()) / DAY_MS))
    return entryTimes({ allDay: true, startDate, endDate: patch.endDate ?? (allDay && !patch.startDate ? plusDays(startDate, length - 1) : startDate) }, Date.now(), floor)
  }
  const startsAt = patch.startsAt ?? (allDay ? bangkokInstant(startDateOf(occ.start), '09:00').toISOString() : occ.start.toISOString())
  // A new start without an end keeps the length (a timed entry), or takes the default (from all-day).
  const length = allDay ? PERSONAL_MINUTES_DEFAULT * 60_000 : occ.end.getTime() - occ.start.getTime()
  const endsAt = patch.endsAt ?? new Date(new Date(startsAt).getTime() + length).toISOString()
  return entryTimes({ allDay: false, startsAt, endsAt }, Date.now(), floor)
}

/** Patch fields other than times, merged over the row's. */
function mergedFields(row: PersonalRow, patch: PersonalEntryPatch): PersonalEntryCreate {
  const cur = asInput(row)
  return {
    ...cur,
    title: patch.title ?? cur.title,
    location: patch.location ?? cur.location,
    onlineUrl: patch.onlineUrl !== undefined ? patch.onlineUrl : cur.onlineUrl,
    notes: patch.notes ?? cur.notes,
    visibility: patch.visibility ?? cur.visibility,
    busy: patch.busy ?? (patch.allDay !== undefined && patch.allDay !== row.allDay ? !patch.allDay : cur.busy),
    reminderMinutes: patch.reminderMinutes ?? cur.reminderMinutes,
    repeat: patch.repeat !== undefined ? patch.repeat : cur.repeat,
  }
}

/** Weekdays moved by a whole number of days (a weekly repeat whose day changed). */
function shiftWeekdays(r: PersonalRepeat, startDate: string, days: number): PersonalRepeat {
  const shift = ((days % 7) + 7) % 7
  if (r.freq !== 'weekly' || !shift) return r
  return { ...r, weekdays: repeatWeekdays(r, startDate).map((w) => ((w - 1 + shift) % 7) + 1).sort() }
}

/**
 * `PATCH /me/calendar-entries/:id`, and the chat's confirmed card. On a repeating entry: `this` takes the occurrence out
 * of the repeat and keeps it as an entry of its own (changed); `following` ends the repeat the day before and starts a
 * new one from the occurrence; `all` changes the repeat, a new time moving every occurrence by as much as the one
 * opened moved. Returns the entry as changed (the new one for `this` and `following`).
 */
export async function updateEntry(db: Conn, me: Me, id: string, patch: PersonalEntryPatch, via: PersonalSource = 'web'): Promise<PersonalEntry> {
  const row = await requireOwnEntry(db, me, id, true)
  const before = toDraft(row)
  const first = startDateOf(row.startsAt)
  const scope: PersonalScope = row.repeat ? patch.scope : 'all'
  let occ: Occurrence = { date: first, start: row.startsAt, end: row.endsAt }
  if (row.repeat && patch.occurrence) {
    const o = occurrenceOn(row, patch.occurrence)
    if (!o) throw refuse('not_an_occurrence')
    occ = o
  } else if (row.repeat && scope !== 'all') throw refuse('occurrence_required')

  const fields = mergedFields(row, patch)
  const t = patchedTimes(patch, occ, row.allDay)

  if (scope === 'this' && row.repeat) {
    // The occurrence leaves the repeat and becomes an entry of its own.
    await ensureRoom(db, me.id)
    await ensureSeriesRoom(db, row)
    const [child] = await db
      .insert(personalEntries)
      .values({ personId: me.id, ...values({ ...fields, repeat: null }, t, row.source as PersonalSource, occ.start), seriesParentId: row.id })
      .returning()
    await db
      .update(personalEntries)
      .set({ skipped: [...new Set([...row.skipped, occ.date])], updatedAt: sql`now()` })
      .where(eq(personalEntries.id, row.id))
    const changes = diffEntries({ ...before, startsAt: occ.start.toISOString(), endsAt: occ.end.toISOString(), repeat: null }, toDraft(child!))
    await log(db, me, { entryId: row.id, action: 'updated', title: child!.title, via, scope, occurrence: occ.date, changes })
    // The day's own history starts with the change that made it.
    await log(db, me, { entryId: child!.id, action: 'updated', title: child!.title, via, scope, occurrence: occ.date, changes })
    return toEntry(child!)
  }

  if (scope === 'following' && row.repeat && occ.date > first) {
    // The repeat ends the day before; a new one starts at the occurrence with the rest of the count.
    const before_ = repeatCountBefore(row.repeat, first, occ.date)
    const oldRepeat: PersonalRepeat = { ...row.repeat, until: plusDays(occ.date, -1), count: null }
    let nextRepeat = fields.repeat
    if (nextRepeat && patch.repeat === undefined && row.repeat.count !== null) nextRepeat = { ...nextRepeat, count: Math.max(1, row.repeat.count - before_), until: null }
    if (nextRepeat) nextRepeat = shiftWeekdays(nextRepeat, occ.date, Math.round((Date.parse(startDateOf(t.startsAt)) - Date.parse(occ.date)) / DAY_MS))
    // A monthly or every-n repeat counts from its new first day: keep the occurrence's own place in it.
    await ensureRoom(db, me.id)
    const [next] = await db
      .insert(personalEntries)
      .values({
        personId: me.id,
        ...values({ ...fields, repeat: nextRepeat }, t, row.source as PersonalSource, occ.start),
        skipped: row.skipped.filter((d) => d > occ.date),
        seriesParentId: row.id,
      })
      .returning()
    await db
      .update(personalEntries)
      .set({ repeat: oldRepeat, repeatUntil: oldRepeat.until, skipped: row.skipped.filter((d) => d < occ.date), updatedAt: sql`now()` })
      .where(eq(personalEntries.id, row.id))
    const changes = diffEntries(before, toDraft(next!))
    await log(db, me, { entryId: row.id, action: 'updated', title: next!.title, via, scope, occurrence: occ.date, changes })
    await log(db, me, { entryId: next!.id, action: 'updated', title: next!.title, via, scope, occurrence: occ.date, changes })
    return toEntry(next!)
  }

  // The whole entry (or a repeat from its first occurrence): a new time moves the first by as much as the one opened.
  let times = t
  let repeat = fields.repeat
  if (row.repeat && occ.date !== first) {
    const delta = t.startsAt.getTime() - occ.start.getTime()
    times = { startsAt: new Date(row.startsAt.getTime() + delta), endsAt: new Date(row.startsAt.getTime() + delta + (t.endsAt.getTime() - t.startsAt.getTime())), allDay: t.allDay }
  }
  const dayShift = Math.round((Date.parse(startDateOf(times.startsAt)) - Date.parse(first)) / DAY_MS)
  if (repeat && row.repeat && patch.repeat === undefined) repeat = shiftWeekdays(repeat, first, dayShift)
  const v = values({ ...fields, repeat }, times, row.source as PersonalSource, row.startsAt)
  // Moving every occurrence by days moves the days taken out of it, and the days made entries of their own, as much.
  // Whole days only: a day made its own keeps its own time of day.
  const shiftSecs = (dayShift * DAY_MS) / 1000
  const skipped = repeat ? (dayShift && row.repeat ? row.skipped.map((d) => plusDays(d, dayShift)) : row.skipped) : []
  const [after] = await db
    .update(personalEntries)
    .set({ ...v, source: row.source, skipped, updatedAt: sql`now()` })
    .where(eq(personalEntries.id, row.id))
    .returning()
  if (row.repeat && dayShift) {
    await db
      .update(personalEntries)
      .set({ startsAt: sql`${personalEntries.startsAt} + make_interval(secs => ${shiftSecs})`, endsAt: sql`${personalEntries.endsAt} + make_interval(secs => ${shiftSecs})`, updatedAt: sql`now()` })
      .where(and(eq(personalEntries.seriesParentId, row.id), eq(personalEntries.personId, me.id), isNull(personalEntries.repeat)))
  }
  const changes = diffEntries(before, toDraft(after!))
  await log(db, me, { entryId: row.id, action: 'updated', title: after!.title, via, scope: row.repeat ? 'all' : null, occurrence: row.repeat ? occ.date : null, changes })
  return toEntry(after!)
}

/**
 * `DELETE /me/calendar-entries/:id`, and the chat's confirmed card: the entry, or on a repeating one this occurrence
 * (`this`), this and the ones after (`following`) or all of it.
 */
/**
 * `only` (a chat card's): delete no entry but these, the ones the card showed (a part split off since is kept).
 */
export async function deleteEntry(db: Conn, me: Me, id: string, q: PersonalEntryDeleteQuery, via: PersonalSource = 'web', only?: readonly string[]): Promise<void> {
  const row = await requireOwnEntry(db, me, id, true)
  const first = startDateOf(row.startsAt)
  if (row.repeat && q.scope !== 'all') {
    if (!q.occurrence) throw refuse('occurrence_required')
    if (!occurrenceOn(row, q.occurrence)) throw refuse('not_an_occurrence')
    if (q.scope === 'this') {
      await ensureSeriesRoom(db, row)
      await db
        .update(personalEntries)
        .set({ skipped: [...new Set([...row.skipped, q.occurrence])], updatedAt: sql`now()` })
        .where(eq(personalEntries.id, row.id))
      await log(db, me, { entryId: row.id, action: 'deleted', title: row.title, via, scope: 'this', occurrence: q.occurrence })
      return
    }
    if (q.occurrence > first) {
      const repeat: PersonalRepeat = { ...row.repeat, until: plusDays(q.occurrence, -1), count: null }
      await db
        .update(personalEntries)
        .set({ repeat, repeatUntil: repeat.until, skipped: row.skipped.filter((d) => d < q.occurrence!), updatedAt: sql`now()` })
        .where(eq(personalEntries.id, row.id))
      await log(db, me, { entryId: row.id, action: 'deleted', title: row.title, via, scope: 'following', occurrence: q.occurrence })
      return
    }
  }
  if (!row.repeat) {
    await db.delete(personalEntries).where(eq(personalEntries.id, row.id))
    await log(db, me, { entryId: row.id, action: 'deleted', title: row.title, via, scope: null })
    return
  }
  // Every time: the whole repeat as first made, with its later parts (split off) and days made entries of their own.
  const all = await seriesFamily(db, me.id, row)
  const family = only ? all.filter((f) => f.id === row.id || only.includes(f.id)) : all
  await db.delete(personalEntries).where(and(inArray(personalEntries.id, family.map((f) => f.id)), eq(personalEntries.personId, me.id)))
  for (const f of family) await log(db, me, { entryId: f.id, action: 'deleted', title: f.title, via, scope: 'all' })
}

/** A repeat's family: its first part (up the split chain) and every part and day split off it, the row included. */
export async function seriesFamily(db: Conn, personId: string, row: PersonalRow): Promise<{ id: string; title: string }[]> {
  let root: { id: string; title: string; parent: string | null } = { id: row.id, title: row.title, parent: row.seriesParentId }
  for (let i = 0; root.parent && i < PERSONAL_MAX_ENTRIES; i++) {
    const [p] = await db
      .select({ id: personalEntries.id, title: personalEntries.title, parent: personalEntries.seriesParentId })
      .from(personalEntries)
      .where(and(eq(personalEntries.id, root.parent), eq(personalEntries.personId, personId)))
    if (!p) break
    root = p
  }
  const out = new Map<string, { id: string; title: string }>([[root.id, { id: root.id, title: root.title }]])
  let frontier = [root.id]
  while (frontier.length && out.size < PERSONAL_MAX_ENTRIES) {
    const kids = await db
      .select({ id: personalEntries.id, title: personalEntries.title })
      .from(personalEntries)
      .where(and(inArray(personalEntries.seriesParentId, frontier), eq(personalEntries.personId, personId)))
    frontier = kids.map((k) => k.id).filter((id) => !out.has(id))
    for (const k of kids) out.set(k.id, k)
  }
  out.set(row.id, { id: row.id, title: row.title })
  return [...out.values()]
}

// --- Words ---------------------------------------------------------------------------------------------------------

const TH_DATE = new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', weekday: 'short', day: 'numeric', month: 'short' })
const TH_TIME = new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit', hour12: false })

/** "ศ. 12 ธ.ค. 14:00–15:00", or an all-day entry's days ("ศ. 12 ธ.ค. ทั้งวัน", "ศ. 12 – อา. 14 ธ.ค."). */
export function entryWhenText(e: { allDay: boolean; startsAt: string | Date; endsAt: string | Date }): string {
  const start = new Date(e.startsAt)
  const end = new Date(e.endsAt)
  if (e.allDay) {
    const last = new Date(end.getTime() - 1)
    return bangkokParts(start).date === bangkokParts(last).date ? `${TH_DATE.format(start)} ทั้งวัน` : `${TH_DATE.format(start)} – ${TH_DATE.format(last)}`
  }
  const sameDay = bangkokParts(start).date === bangkokParts(end).date
  return sameDay ? `${TH_DATE.format(start)} ${TH_TIME.format(start)}–${TH_TIME.format(end)}` : `${TH_DATE.format(start)} ${TH_TIME.format(start)} – ${TH_DATE.format(end)} ${TH_TIME.format(end)}`
}


/**
 * What an update would do, without writing (the chat's card): the occurrence opened before and after. For a repeat
 * changed as a whole (`all`) the occurrence shows how each one moves.
 */
export function previewUpdate(row: PersonalRow, patch: PersonalEntryPatch): { before: PersonalEntryDraft; after: PersonalEntryDraft; occurrence: string | null } {
  const first = startDateOf(row.startsAt)
  let occ: Occurrence = { date: first, start: row.startsAt, end: row.endsAt }
  if (row.repeat) {
    if (!patch.occurrence) {
      if (patch.scope !== 'all') throw refuse('occurrence_required')
    } else {
      const o = occurrenceOn(row, patch.occurrence)
      if (!o) throw refuse('not_an_occurrence')
      occ = o
    }
  }
  const fields = mergedFields(row, patch)
  const t = patchedTimes(patch, occ, row.allDay)
  checkRepeat(patch.scope === 'this' ? null : fields.repeat, t)
  const before = { ...toDraft(row), startsAt: occ.start.toISOString(), endsAt: occ.end.toISOString() }
  const after: PersonalEntryDraft = {
    title: fields.title,
    allDay: t.allDay,
    startsAt: t.startsAt.toISOString(),
    endsAt: t.endsAt.toISOString(),
    location: fields.location,
    onlineUrl: fields.onlineUrl ?? null,
    notes: fields.notes,
    visibility: fields.visibility,
    busy: fields.busy ?? !t.allDay,
    reminderMinutes: fields.reminderMinutes,
    repeat: row.repeat && patch.scope === 'this' ? null : fields.repeat,
  }
  return { before, after, occurrence: row.repeat ? occ.date : null }
}

/** A card's draft as create input (all-day: its days). */
export function draftInput(d: PersonalEntryDraft): PersonalEntryCreate {
  const start = new Date(d.startsAt)
  const end = new Date(d.endsAt)
  return {
    title: d.title,
    allDay: d.allDay,
    startsAt: d.allDay ? undefined : d.startsAt,
    endsAt: d.allDay ? undefined : d.endsAt,
    startDate: d.allDay ? startDateOf(start) : undefined,
    endDate: d.allDay ? bangkokParts(new Date(end.getTime() - 1)).date : undefined,
    location: d.location,
    onlineUrl: d.onlineUrl,
    notes: d.notes,
    visibility: d.visibility,
    busy: d.busy,
    reminderMinutes: d.reminderMinutes,
    repeat: d.repeat,
  }
}
