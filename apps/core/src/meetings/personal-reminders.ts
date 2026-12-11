import { PERSONAL_ALL_DAY_REMINDER_AT } from '@yoda/shared'
import { and, asc, eq, gt, gte, isNull, lt, or, sql } from 'drizzle-orm'
import { people, personalEntries } from '../db/schema.js'
import { notify, type NotifyInput } from '../notifications/service.js'
import { bangkokDate } from '../status/health.js'
import { runWork } from '../work/context.js'
import { entryWhenText, occurrencesOf } from './personal.js'
import { bangkokInstant, plusDays } from './recurrence.js'
import type { MeetingJobDeps } from './reminders.js'

/** A reminder fires at its offset, or within this many minutes after it (a later one is dropped as stale). */
const GRACE_MINUTES = 10
/** The largest offset (one day) and a little more. */
const HORIZON_MINUTES = 1441
/** Entries read at a time. */
const PAGE = 2000

/**
 * นัดหมายส่วนตัว (1.71.0): reminders of people's own entries, run with `meeting-reminders` every 5 minutes. Each
 * occurrence, at each of the entry's offsets (an all-day entry counts from 08:00 that day), tells the owner only, on
 * the channels they chose for "นัดหมายส่วนตัว" (in-app, and LINE / Telegram when linked by default). Once per
 * occurrence and offset (dedupe key). Returns how many went out.
 */
export async function personalReminders(deps: MeetingJobDeps, at: Date = new Date()): Promise<number> {
  const day = bangkokDate(at)
  const horizon = new Date(at.getTime() + HORIZON_MINUTES * 60_000)
  const staff = sql<boolean>`(${people.isAdmin} or coalesce(${people.staffOverride}, ${people.lastSeenStaff}, false))`
  const rows: (typeof personalEntries.$inferSelect)[] = []
  // Page through in id order: none dropped however many there are, and only people still on staff.
  for (let after: string | null = null; ; ) {
    const page: { e: typeof personalEntries.$inferSelect }[] = await deps.db
      .select({ e: personalEntries })
      .from(personalEntries)
      .innerJoin(people, eq(people.id, personalEntries.personId))
      .where(
        and(
          staff,
          after ? gt(personalEntries.id, after) : undefined,
          sql`cardinality(${personalEntries.reminderMinutes}) > 0`,
          lt(personalEntries.startsAt, new Date(horizon.getTime() + 86_400_000)),
          or(
            and(isNull(personalEntries.repeat), gte(personalEntries.startsAt, new Date(at.getTime() - 86_400_000))),
            and(sql`${personalEntries.repeat} is not null`, or(isNull(personalEntries.repeatUntil), gte(personalEntries.repeatUntil, plusDays(day, -1)))),
          ),
        ),
      )
      .orderBy(asc(personalEntries.id))
      .limit(PAGE)
    rows.push(...page.map((p) => p.e))
    if (page.length < PAGE) break
    after = page[page.length - 1]!.e.id
  }
  let sent = 0
  for (const row of rows) {
    for (const o of occurrencesOf(row, day, plusDays(day, 2))) {
      const anchor = row.allDay ? bangkokInstant(o.date, PERSONAL_ALL_DAY_REMINDER_AT) : o.start
      if (anchor <= at || anchor > horizon) continue
      const left = (anchor.getTime() - at.getTime()) / 60_000
      const offsets = [...row.reminderMinutes].sort((x, y) => x - y)
      // The smallest offset whose time has come; a larger one only near its own time (no burst for a late entry).
      const due = offsets.find((m, i) => left <= m && (i === 0 || left > m - GRACE_MINUTES))
      if (due === undefined) continue
      const input: NotifyInput = {
        personId: row.personId,
        kind: 'personal',
        title: row.allDay ? `นัดหมาย${due >= 1440 ? 'พรุ่งนี้' : 'วันนี้'}: ${row.title}` : `อีก ${due >= 60 ? `${Math.round(due / 60)} ชม.` : `${due} นาที`}: ${row.title}`,
        body: [entryWhenText({ allDay: row.allDay, startsAt: o.start, endsAt: o.end }), row.location.trim(), row.onlineUrl ? `ออนไลน์: ${row.onlineUrl}` : ''].filter(Boolean).join('\n'),
        link: `/calendar?date=${o.date}`,
        dedupeKey: `personal:${row.id}:${o.start.getTime()}:${due}`,
      }
      const fresh = await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
        const before = ctx.emitted.length
        await notify(ctx, input)
        return ctx.emitted.length > before
      })
      if (fresh) sent++
    }
  }
  return sent
}

