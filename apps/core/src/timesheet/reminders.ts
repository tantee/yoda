import { minutesToHours, type Me } from '@yoda/shared'
import { and, gte, inArray, lte, sql } from 'drizzle-orm'
import type { AppDeps } from '../app.js'
import { people, timeEntries } from '../db/schema.js'
import { notify } from '../notifications/service.js'
import { runWork } from '../work/context.js'
import { bangkokDate } from '../status/health.js'
import { addDays, isoWeekday, mondayOf, prefsOf } from './service.js'
import { suggestionsFor } from './suggestions.js'

export type ReminderDeps = Pick<AppDeps, 'db' | 'bus' | 'jobs' | 'config'>

/** The weekly summary goes out on Friday from this time (Asia/Bangkok). */
export const WEEKLY_DAY = 5
export const WEEKLY_TIME = '16:00'

const bangkokTime = (at: Date): string => at.toLocaleTimeString('en-GB', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit', hour12: false })

/**
 * The timesheet reminders (§3.4), every 15 minutes: at the person's time on their days, "ยังไม่ได้บันทึกงานวันนี้" when
 * nothing is logged today (with today's suggestions), and on Friday afternoon the week's total with the days that have
 * nothing. Each goes once per person and day / week (dedupe keys). Returns how many were due.
 */
export async function timesheetReminders(deps: ReminderDeps, at: Date = new Date()): Promise<number> {
  const day = bangkokDate(at)
  const time = bangkokTime(at)
  const weekday = isoWeekday(day)
  const staff = await deps.db
    .select({ id: people.id, username: people.username, displayName: people.displayName, email: people.email, isAdmin: people.isAdmin })
    .from(people)
    .where(sql`(${people.isAdmin} or coalesce(${people.staffOverride}, ${people.lastSeenStaff}))`)
  if (!staff.length) return 0
  const monday = mondayOf(day)
  const logged = await deps.db
    .select({ personId: timeEntries.personId, date: timeEntries.date, minutes: sql<number>`sum(${timeEntries.minutes})::int` })
    .from(timeEntries)
    .where(and(inArray(timeEntries.personId, staff.map((p) => p.id)), gte(timeEntries.date, monday), lte(timeEntries.date, day)))
    .groupBy(timeEntries.personId, timeEntries.date)
  const byPerson = new Map<string, Map<string, number>>()
  for (const r of logged) {
    const m = byPerson.get(r.personId) ?? new Map<string, number>()
    m.set(r.date, Number(r.minutes))
    byPerson.set(r.personId, m)
  }
  let sent = 0
  for (const p of staff) {
    const prefs = await prefsOf(deps.db, p.id)
    const days = byPerson.get(p.id) ?? new Map<string, number>()
    if (prefs.reminder && prefs.days.includes(weekday) && time >= prefs.reminderTime && !days.has(day)) {
      const me: Me = { id: p.id, username: p.username, displayName: p.displayName, email: p.email, isAdmin: p.isAdmin, isStaff: true }
      const hints = (await suggestionsFor(deps.db, me, day)).slice(0, 3).map((s) => s.description)
      await runWork(deps, { id: null, kind: 'system' }, (ctx) =>
        notify(ctx, {
          personId: p.id,
          kind: 'timesheet',
          title: 'ยังไม่ได้บันทึกงานวันนี้',
          body: hints.length ? `วันนี้คุณน่าจะทำ: ${hints.join(' · ')}\nตอบในแชตได้เลย เช่น "วันนี้แก้ bug 2 ชม. ประชุม 1 ชม."` : 'ตอบในแชตได้เลย เช่น "วันนี้แก้ bug 2 ชม. ประชุม 1 ชม." หรือบันทึกที่หน้าบันทึกงาน',
          link: `/timesheet?date=${day}`,
          dedupeKey: `timesheet:${p.id}:${day}`,
        }),
      )
      sent++
    }
    if (prefs.weekly && weekday === WEEKLY_DAY && time >= WEEKLY_TIME) {
      const workdays = [0, 1, 2, 3, 4, 5, 6].map((i) => addDays(monday, i)).filter((d) => d <= day && prefs.days.includes(isoWeekday(d)))
      const missing = workdays.filter((d) => !days.has(d))
      const total = [...days.values()].reduce((n, m) => n + m, 0)
      await runWork(deps, { id: null, kind: 'system' }, (ctx) =>
        notify(ctx, {
          personId: p.id,
          kind: 'timesheet',
          title: `สรุปบันทึกงานสัปดาห์นี้: ${minutesToHours(total)} ชม.`,
          body: missing.length ? `วันที่ยังไม่ได้บันทึก: ${missing.join(', ')}` : 'บันทึกครบทุกวันทำงานแล้ว',
          link: `/timesheet?date=${monday}`,
          dedupeKey: `timesheet-week:${p.id}:${monday}`,
        }),
      )
      sent++
    }
  }
  return sent
}

