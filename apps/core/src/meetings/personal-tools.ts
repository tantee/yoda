import { PERSONAL_REMINDER_CHOICES, PersonalEntryPatch, PersonalRepeat, type ActionCard, type Me, type PersonalEntryDraft, type PersonalScope } from '@yoda/shared'
import { tool, type ToolSet } from 'ai'
import { z } from 'zod'
import { HttpError } from '../auth/plugin.js'
import type { Db } from '../db/client.js'
import { ToolRefusal, type PendingAction } from '../secretary/tools.js'
import { noAiAgendas, today } from '../timesheet/service.js'
import { busyTimes } from './availability.js'
import { dayWindows, type Interval } from './freetime.js'
import { draftInput, entryTimes, entryWhenText, occurrenceOn, personalOccurrences, previewUpdate, requireOwnEntry, seriesFamily, toDraft } from './personal.js'
import { repeatText } from './personal-repeat.js'
import { holidaysBetween, officeHours } from './planning.js'
import { bangkokInstant, bangkokParts, isoWeekday, plusDays } from './recurrence.js'
import { meetingConflicts } from './service.js'
import { resolveWhen } from './when.js'

const uuid = z.string().uuid()
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/)

/** Calendar cards one reply may carry. */
const MAX_CARDS = 3
/** Days `my_free_time` looks over at once. */
const FREE_MAX_DAYS = 14

const reminder = z
  .array(z.number().int())
  .max(3)
  .describe(`minutes before: ${PERSONAL_REMINDER_CHOICES.join(', ')} (1440 = a day)`)

const RepeatInput = z
  .object({
    freq: z.enum(['daily', 'weekly', 'monthly']),
    interval: z.number().int().min(1).max(12).optional(),
    weekdays: z.array(z.number().int().min(1).max(7)).max(7).optional().describe('weekly: ISO weekdays, 1 = Monday'),
    until: isoDate.optional(),
    count: z.number().int().min(1).max(366).optional(),
  })
  .describe('only when the person asked for a repeat')

const TH_WEEKDAY = ['', 'จันทร์', 'อังคาร', 'พุธ', 'พฤหัสบดี', 'ศุกร์', 'เสาร์', 'อาทิตย์']
const EN_WEEKDAY = ['', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']

function explain(err: unknown): never {
  if (err instanceof ToolRefusal) throw err
  if (err instanceof HttpError) {
    switch (err.body.reason) {
      case 'time_range':
        throw new ToolRefusal('The end must be after the start; a timed entry is at most 7 days, an all-day one at most 60.')
      case 'repeat_too_long':
        throw new ToolRefusal('A repeating entry must fit in one day.')
      case 'repeat_until':
        throw new ToolRefusal('The repeat must end on or after its first day.')
      case 'not_an_occurrence':
        throw new ToolRefusal('That date is not one of the entry\'s occurrences: check my_calendar for its dates.')
      case 'occurrence_required':
        throw new ToolRefusal('The entry repeats: give the occurrence (its date from my_calendar) and a scope.')
      case 'date_range':
        throw new ToolRefusal('An entry must start within the past year and the next five years.')
      case 'too_many_entries':
        throw new ToolRefusal('The person already keeps the most personal entries allowed (1000): they need to delete old ones first.')
      case 'series_too_big':
        throw new ToolRefusal('This repeat has too many changed or removed days (200): change it as a whole, or end it and start a new one.')
    }
    if (err.statusCode === 404 || err.statusCode === 403) throw new ToolRefusal('Not found: use an entryId from my_calendar (the person\'s own entries only).')
  }
  if (err instanceof z.ZodError) throw new ToolRefusal(`Invalid input: ${err.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`)
  console.warn(`personal calendar tool failed: ${err instanceof Error ? err.message.split('\n')[0] : 'error'}`)
  throw new ToolRefusal('Something went wrong while doing that.')
}

const nowHhmm = () => bangkokParts(new Date()).time

/**
 * The secretary's tools for the person's own calendar (นัดหมายส่วนตัว, 1.71.0): staff, the person's own conversation
 * only (the entries are theirs: never in a team thread, a project's knowledge or anyone else's chat). Dates and times
 * are resolved by code (`resolve_when`); every create, change or delete is a card the person confirms with one tap.
 */
export function personalTools(db: Db, me: Me, pending: PendingAction[], ctx: { thai: boolean }): ToolSet {
  if (!me.isStaff) return {}
  let cards = 0
  /** Entries a card on this reply already changes. */
  const touched = new Set<string>()

  /** Own clashes (meetings, other entries) as card lines. Meetings withheld from the AI show without a title. */
  async function clashes(start: Date, end: Date, excludeEntryId?: string): Promise<string[]> {
    if (end.getTime() - start.getTime() > 12 * 3_600_000) return []
    const list = await meetingConflicts(db, me, { personIds: [me.id], meetingAt: start.toISOString(), endsAt: end.toISOString(), excludeEntryId })
    const withheld = await noAiAgendas(db, list.flatMap((c) => (c.agendaId ? [c.agendaId] : [])))
    return list.slice(0, 20).map((c) => {
      const what = c.away ? (ctx.thai ? 'ไม่อยู่' : 'away') : c.title && !(c.agendaId && withheld.has(c.agendaId)) ? c.title : ctx.thai ? 'ไม่ว่าง' : 'busy'
      return `${what} ${entryWhenText({ allDay: false, startsAt: c.meetingAt, endsAt: c.endsAt })}`
    })
  }

  /**
   * Claims a card slot before any await (tool calls of one step run concurrently); the returned function gives it back
   * when the card could not be made.
   */
  function claim(entryId: string | null): () => void {
    if (cards >= MAX_CARDS) throw new ToolRefusal(`At most ${MAX_CARDS} calendar cards per reply: do the rest in the next reply.`)
    if (entryId && touched.has(entryId)) throw new ToolRefusal('A card for that entry is already on this reply.')
    cards++
    if (entryId) touched.add(entryId)
    return () => {
      cards--
      if (entryId) touched.delete(entryId)
    }
  }

  function card(c: Omit<Extract<ActionCard, { type: 'personal_entry' }>, 'type' | 'done'>) {
    pending.push(async () => ({ type: 'personal_entry', ...c, done: false }))
  }

  /** Date + times from the tool input as the entry's times (Bangkok). */
  function timesFrom(input: { date: string; start?: string; end?: string; allDay?: boolean; endDate?: string }) {
    if (input.allDay || !input.start) {
      if (!input.allDay) throw new ToolRefusal('No start time: ask for one (resolve_when helps), or make it allDay when the person meant the whole day.')
      return entryTimes({ allDay: true, startDate: input.date, endDate: input.endDate ?? input.date })
    }
    const startsAt = bangkokInstant(input.date, input.start)
    let endsAt = input.end ? bangkokInstant(input.endDate ?? input.date, input.end) : undefined
    // "22:00–01:00": the end is the next day.
    if (endsAt && endsAt <= startsAt && !input.endDate) endsAt = bangkokInstant(plusDays(input.date, 1), input.end!)
    return entryTimes({ allDay: false, startsAt: startsAt.toISOString(), endsAt: endsAt?.toISOString() })
  }

  const repeatOf = (r: z.infer<typeof RepeatInput> | undefined) =>
    r ? PersonalRepeat.parse({ freq: r.freq, interval: r.interval ?? 1, weekdays: r.weekdays ?? [], until: r.until ?? null, count: r.until ? null : (r.count ?? null) }) : null

  const reminders = (r: number[] | undefined): number[] => {
    const bad = (r ?? []).filter((n) => !(PERSONAL_REMINDER_CHOICES as readonly number[]).includes(n))
    if (bad.length) throw new ToolRefusal(`Reminders must be among ${PERSONAL_REMINDER_CHOICES.join(', ')} minutes.`)
    return [...new Set(r ?? [])].sort((a, b) => b - a)
  }

  const summary = (d: PersonalEntryDraft) => ({
    title: d.title,
    when: entryWhenText(d),
    ...(d.location ? { location: d.location } : {}),
    ...(d.repeat ? { repeat: repeatText(d.repeat, bangkokParts(new Date(d.startsAt)).date, ctx.thai) } : {}),
    ...(d.reminderMinutes.length ? { reminders: d.reminderMinutes } : {}),
  })

  return {
    resolve_when: tool({
      description:
        'Turn a Thai or English day/time phrase into exact Asia/Bangkok dates and times, by code: "พรุ่งนี้บ่ายสอง", "ศุกร์หน้า 10 โมง", "สัปดาห์หน้า", "20 ธ.ค. 9:30-11:00", "สี่โมงเย็น", "ชั่วโมงครึ่ง". Call it before any calendar card or free-time question instead of working dates out yourself. Pass only the words about the day and time. `ambiguous` lists readings of an hour to ask about; `partOfDay` without `start` means no hour was given; `past` means it is before now.',
      inputSchema: z.object({ phrase: z.string().trim().min(1).max(200) }),
      execute: async ({ phrase }) => {
        const t = today()
        const r = resolveWhen(phrase, t, nowHhmm())
        const day = r.date ? `${r.date} (${ctx.thai ? TH_WEEKDAY[isoWeekday(r.date)] : EN_WEEKDAY[isoWeekday(r.date)]})` : null
        return { today: `${t} (${ctx.thai ? TH_WEEKDAY[isoWeekday(t)] : EN_WEEKDAY[isoWeekday(t)]})`, now: nowHhmm(), ...r, day, ...(r.empty ? { note: 'Nothing about a day or time was found: ask the person.' } : {}) }
      },
    }),

    my_free_time: tool({
      description:
        "When the person themself is free (\"สัปดาห์หน้าว่างวันไหนบ้าง\", \"พรุ่งนี้บ่ายว่างไหม\"): for each day in the range (Asia/Bangkok, up to 14 days), the free stretches and what is busy (their meetings not declined, their away days, their own calendar entries that count as busy). Office hours by default; hours 'day' looks at 07:00–21:00. Public holidays and days off are marked. For several people use find_free_time instead.",
      inputSchema: z.object({
        from: isoDate.optional().describe('default today'),
        to: isoDate.optional().describe('default from + 6 days'),
        hours: z.enum(['office', 'day']).optional(),
        minMinutes: z.number().int().min(15).max(480).optional().describe('only free stretches at least this long (default 30)'),
      }),
      execute: async ({ from, to, hours, minMinutes }) => {
        try {
          const start = from ?? today()
          const end = to ?? plusDays(start, 6)
          if (end < start || (Date.parse(end) - Date.parse(start)) / 86_400_000 + 1 > FREE_MAX_DAYS) throw new ToolRefusal('Use a range of 1 to 14 days.')
          const office = await officeHours(db)
          const busy = (await busyTimes(db, [me.id], start, end)).get(me.id) ?? []
          const holidays = new Map((await holidaysBetween(db, start, end)).map((h) => [h.date, h.nameTh]))
          const own = await personalOccurrences(db, [me.id], start, end)
          const min = (minMinutes ?? 30) * 60_000
          const now = Date.now()
          const days = []
          for (let d = start; d <= end; d = plusDays(d, 1)) {
            const workday = office.days.includes(isoWeekday(d)) && !holidays.has(d)
            const windows: Interval[] = hours === 'day' ? [{ start: bangkokInstant(d, '07:00').getTime(), end: bangkokInstant(d, '21:00').getTime() }] : workday ? dayWindows(d, office) : []
            const free: string[] = []
            for (const w of windows) {
              let cursor = Math.max(w.start, now)
              const inside = busy.filter((b) => b.start < w.end && b.end > w.start).sort((a, b) => a.start - b.start)
              for (const b of inside) {
                if (b.start - cursor >= min) free.push(`${bangkokParts(new Date(cursor)).time}–${bangkokParts(new Date(b.start)).time}`)
                cursor = Math.max(cursor, b.end)
              }
              if (w.end - cursor >= min) free.push(`${bangkokParts(new Date(cursor)).time}–${bangkokParts(new Date(w.end)).time}`)
            }
            const entries = own.filter((o) => o.date === d || (o.start.getTime() < bangkokInstant(plusDays(d, 1), '00:00').getTime() && o.end.getTime() > bangkokInstant(d, '00:00').getTime()))
            days.push({
              date: d,
              weekday: ctx.thai ? TH_WEEKDAY[isoWeekday(d)] : EN_WEEKDAY[isoWeekday(d)],
              ...(holidays.has(d) ? { holiday: holidays.get(d) } : !workday && hours !== 'day' ? { dayOff: true } : {}),
              free,
              busy: busy
                .filter((b) => b.start < bangkokInstant(plusDays(d, 1), '00:00').getTime() && b.end > bangkokInstant(d, '00:00').getTime())
                .map((b) => `${bangkokParts(new Date(b.start)).time}–${bangkokParts(new Date(b.end)).time}`),
              ...(entries.length ? { myEntries: entries.map((o) => `${o.row.allDay ? (ctx.thai ? 'ทั้งวัน' : 'all day') : `${bangkokParts(o.start).time}–${bangkokParts(o.end).time}`} ${o.row.title}`) } : {}),
            })
          }
          return { note: 'From Yoda\'s calendar only. Name the free days and times plainly; meeting titles are in my_calendar.', days }
        } catch (err) {
          explain(err)
        }
      },
    }),

    propose_personal_entry: tool({
      description:
        "Prepare a NEW entry on the person's own calendar (\"พรุ่งนี้บ่ายสองนัดหมอฟัน\"): a card they confirm with one tap; nothing is saved before that. date and start/end come from resolve_when. Timed entries need a start (ask if none was given); allDay for a whole day or several days (endDate). Lists clashes with their meetings and entries. Only for the person themself: to meet other people, use propose_meeting.",
      inputSchema: z.object({
        title: z.string().trim().min(1).max(200),
        date: isoDate,
        start: hhmm.optional(),
        end: hhmm.optional().describe('default start + 60 minutes'),
        allDay: z.boolean().optional(),
        endDate: isoDate.optional().describe('all-day: the last day'),
        location: z.string().trim().max(200).optional(),
        onlineUrl: z.string().trim().max(1000).optional(),
        notes: z.string().trim().max(2000).optional(),
        reminderMinutes: reminder.optional(),
        repeat: RepeatInput.optional(),
        visibility: z.enum(['private', 'visible']).optional().describe('default private; visible only when the person asks colleagues to see the title'),
        busy: z.boolean().optional().describe('default: timed yes, all-day no'),
      }),
      execute: async (input) => {
        let release = () => {}
        try {
          release = claim(null)
          const t = timesFrom(input)
          if (t.endsAt.getTime() <= Date.now()) throw new ToolRefusal('That time has passed. Check the day with resolve_when, or ask.')
          if (input.onlineUrl && !/^https:\/\/\S+$/i.test(input.onlineUrl)) throw new ToolRefusal('The online link must be an https address.')
          const draft: PersonalEntryDraft = {
            title: input.title,
            allDay: t.allDay,
            startsAt: t.startsAt.toISOString(),
            endsAt: t.endsAt.toISOString(),
            location: input.location ?? '',
            onlineUrl: input.onlineUrl ?? null,
            notes: input.notes ?? '',
            visibility: input.visibility ?? 'private',
            busy: input.busy ?? !t.allDay,
            reminderMinutes: reminders(input.reminderMinutes),
            repeat: repeatOf(input.repeat),
          }
          // The same checks as saving (lengths, the repeat), before the card is shown.
          entryTimes(draftInput(draft))
          if (draft.repeat && t.endsAt.getTime() - t.startsAt.getTime() > 86_400_000) throw new ToolRefusal('A repeating entry must fit in one day.')
          const conflicts = draft.busy && !draft.allDay ? await clashes(t.startsAt, t.endsAt) : []
          card({ action: 'create', entryId: null, occurrence: null, scope: 'all', draft, before: null, conflicts })
          return { status: 'prepared', note: 'A card is attached to your reply. Nothing is saved until the person taps ยืนยัน on it; say so in one short sentence and mention any clashes.', entry: summary(draft), clashes: conflicts }
        } catch (err) {
          release()
          explain(err)
        }
      },
    }),

    propose_personal_change: tool({
      description:
        "Prepare a change to one of the person's own entries (\"เลื่อนนัดวันศุกร์ไปเป็นสี่โมง\"): entryId (and, for a repeating entry, occurrence = its date) from my_calendar; give only what changes. New times: date and/or start/end from resolve_when (a new start keeps the length). scope for a repeating entry: this (that day only), following (that day and later) or all. A card the person confirms with one tap; nothing is saved before that.",
      inputSchema: z.object({
        entryId: uuid,
        occurrence: isoDate.optional(),
        scope: z.enum(['this', 'following', 'all']).optional().describe('repeating entries; default this'),
        title: z.string().trim().min(1).max(200).optional(),
        date: isoDate.optional(),
        start: hhmm.optional(),
        end: hhmm.optional(),
        allDay: z.boolean().optional(),
        endDate: isoDate.optional(),
        location: z.string().trim().max(200).optional(),
        onlineUrl: z.string().trim().max(1000).nullable().optional(),
        notes: z.string().trim().max(2000).optional(),
        reminderMinutes: reminder.optional(),
        visibility: z.enum(['private', 'visible']).optional(),
        busy: z.boolean().optional(),
      }),
      execute: async (input) => {
        let release = () => {}
        try {
          release = claim(input.entryId)
          const row = await requireOwnEntry(db, me, input.entryId)
          const scope: PersonalScope = row.repeat ? (input.scope ?? 'this') : 'all'
          if (row.repeat && !input.occurrence) throw new ToolRefusal('The entry repeats: give occurrence (the date from my_calendar).')
          const occ = row.repeat ? occurrenceOn(row, input.occurrence!) : { date: bangkokParts(row.startsAt).date, start: row.startsAt, end: row.endsAt }
          if (!occ) throw new ToolRefusal("That date is not one of the entry's occurrences: check my_calendar.")
          const patch: Record<string, unknown> = { scope, occurrence: row.repeat ? occ.date : undefined }
          const toAllDay = input.allDay ?? row.allDay
          if (input.date || input.start || input.end || input.allDay !== undefined || input.endDate) {
            const day = input.date ?? occ.date
            if (toAllDay) Object.assign(patch, { allDay: true, startDate: day, endDate: input.endDate ?? day })
            else {
              const start = input.start ?? (row.allDay ? '09:00' : bangkokParts(occ.start).time)
              const length = row.allDay ? 60 * 60_000 : occ.end.getTime() - occ.start.getTime()
              const startsAt = bangkokInstant(day, start)
              let endsAt = input.end ? bangkokInstant(input.endDate ?? day, input.end) : new Date(startsAt.getTime() + length)
              if (endsAt <= startsAt && input.end && !input.endDate) endsAt = bangkokInstant(plusDays(day, 1), input.end)
              Object.assign(patch, { allDay: false, startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString() })
            }
          }
          for (const k of ['title', 'location', 'notes', 'visibility', 'busy'] as const) if (input[k] !== undefined) patch[k] = input[k]
          if (input.onlineUrl !== undefined) {
            if (input.onlineUrl && !/^https:\/\/\S+$/i.test(input.onlineUrl)) throw new ToolRefusal('The online link must be an https address.')
            patch.onlineUrl = input.onlineUrl || null
          }
          if (input.reminderMinutes) patch.reminderMinutes = reminders(input.reminderMinutes)
          const parsed = PersonalEntryPatch.parse(patch)
          const { before, after } = previewUpdate(row, parsed)
          if (new Date(after.endsAt).getTime() <= Date.now() && (patch.startsAt || patch.startDate)) throw new ToolRefusal('That time has passed. Check the day with resolve_when, or ask.')
          const conflicts = after.busy && !after.allDay ? await clashes(new Date(after.startsAt), new Date(after.endsAt), row.id) : []
          card({ action: 'update', entryId: row.id, occurrence: row.repeat ? occ.date : null, scope, draft: after, before, conflicts })
          return { status: 'prepared', note: 'A card with the change is attached to your reply. Nothing is saved until the person taps ยืนยัน; say so in one short sentence.', before: summary(before), after: summary(after), scope, clashes: conflicts }
        } catch (err) {
          release()
          explain(err)
        }
      },
    }),

    propose_personal_cancel: tool({
      description:
        "Prepare deleting one of the person's own entries (\"ยกเลิกนัดหมอฟัน\"): entryId (and occurrence for a repeating entry) from my_calendar; scope this, following or all for a repeating one (default this). When several entries could be meant, ask which with ask_meeting_choice first. A card the person confirms with one tap; nothing is deleted before that.",
      inputSchema: z.object({ entryId: uuid, occurrence: isoDate.optional(), scope: z.enum(['this', 'following', 'all']).optional() }),
      execute: async ({ entryId, occurrence, scope }) => {
        let release = () => {}
        try {
          release = claim(entryId)
          const row = await requireOwnEntry(db, me, entryId)
          const s: PersonalScope = row.repeat ? (scope ?? 'this') : 'all'
          if (row.repeat && s !== 'all' && !occurrence) throw new ToolRefusal('The entry repeats: give occurrence (the date from my_calendar).')
          const occ = row.repeat && occurrence ? occurrenceOn(row, occurrence) : { date: bangkokParts(row.startsAt).date, start: row.startsAt, end: row.endsAt }
          if (!occ) throw new ToolRefusal("That date is not one of the entry's occurrences: check my_calendar.")
          const draft = { ...toDraft(row), startsAt: occ.start.toISOString(), endsAt: occ.end.toISOString() }
          // Every time: the whole repeat, with its parts split off and days made their own. The card names them all.
          const family = row.repeat && s === 'all' ? await seriesFamily(db, me.id, row) : null
          card({ action: 'delete', entryId: row.id, occurrence: row.repeat && occurrence ? occ.date : null, scope: s, draft, before: null, conflicts: [], ...(family ? { removes: family.map((f) => f.id) } : {}) })
          const many = family && family.length > 1 ? ` It removes ${family.length} entries: the repeat, its parts split off and days changed on their own; say how many.` : ''
          return { status: 'prepared', note: `A card is attached to your reply. Nothing is deleted until the person taps ยืนยัน; say so in one short sentence.${many}`, entry: summary(draft), scope: s, removes: family ? family.length : 1 }
        } catch (err) {
          release()
          explain(err)
        }
      },
    }),
  }
}
