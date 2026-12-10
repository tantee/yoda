import { and, asc, eq, gt, gte, inArray, lt, ne, sql } from 'drizzle-orm'
import type { AppDeps } from '../app.js'
import { agendaItems, agendas, discussions, meetingAttendees, meetingPrefs } from '../db/schema.js'
import { notify, type NotifyInput } from '../notifications/service.js'
import { bangkokDate } from '../status/health.js'
import { addDays } from '../timesheet/service.js'
import { runWork } from '../work/context.js'
import { whenText } from './service.js'

export type MeetingJobDeps = Pick<AppDeps, 'db' | 'bus' | 'jobs' | 'config'>

/** A reminder fires at its offset, or within this many minutes after it (a later one is dropped as stale). */
const GRACE_MINUTES = 10
/** The 08:00 day digest goes out between 08:00 and this time (Asia/Bangkok). */
const DIGEST_FROM = '08:00'
const DIGEST_UNTIL = '10:00'
/** The chair's "วาระพรุ่งนี้" goes out the day before, from this time. */
const BEFORE_FROM = '15:00'
/** Meetings that ended longer ago than this get no "บันทึกผลการประชุม" (an old backlog never floods anyone). */
const AFTER_WINDOW_HOURS = 24

const bangkokTime = (at: Date): string => at.toLocaleTimeString('en-GB', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit', hour12: false })
const TIME = new Intl.DateTimeFormat('th-TH', { timeZone: 'Asia/Bangkok', hour: '2-digit', minute: '2-digit', hour12: false })

/**
 * `meeting-reminders`, every 5 minutes (§4.8, §4.4):
 * - before each meeting, at each of its `reminder_minutes`, every attendee who has not declined (once per offset);
 * - from 08:00, one "ประชุมวันนี้" for people who turned the digest on and have meetings today;
 * - the day before, from 15:00, the chair gets "วาระพรุ่งนี้" with topics missing a decision line or a deck;
 * - once a meeting has ended, it is marked held and the chair gets "บันทึกผลการประชุม" (once, unless minutes are saved).
 * Each goes once (dedupe keys). Returns how many new notifications went out.
 */
export async function meetingReminders(deps: MeetingJobDeps, at: Date = new Date()): Promise<number> {
  let sent = 0
  const send = async (input: NotifyInput) => {
    const fresh = await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
      const before = ctx.emitted.length
      await notify(ctx, input)
      return ctx.emitted.length > before
    })
    if (fresh) sent++
  }
  const day = bangkokDate(at)
  const time = bangkokTime(at)

  // Reminders: meetings starting within the largest offset (one day).
  const soon = await deps.db
    .select({ a: agendas, personId: meetingAttendees.personId })
    .from(agendas)
    .innerJoin(meetingAttendees, eq(meetingAttendees.agendaId, agendas.id))
    .where(and(eq(agendas.state, 'scheduled'), gt(agendas.meetingAt, at), lt(agendas.meetingAt, new Date(at.getTime() + 1441 * 60_000)), ne(meetingAttendees.response, 'declined')))
    .orderBy(asc(agendas.meetingAt))
  for (const { a, personId } of soon) {
    const left = (a.meetingAt.getTime() - at.getTime()) / 60_000
    const offsets = [...a.reminderMinutes].sort((x, y) => x - y)
    // The smallest offset whose time has come; a larger one only near its own time (no burst for a late booking).
    const due = offsets.find((o, i) => left <= o && (i === 0 || left > o - GRACE_MINUTES))
    if (due === undefined) continue
    await send({
      personId,
      kind: 'meeting',
      title: `อีก ${due >= 60 ? `${Math.round(due / 60)} ชม.` : `${due} นาที`} ประชุม: ${a.title}`,
      body: [whenText(a.meetingAt, a.endsAt), a.location.trim(), a.onlineUrl ? `เข้าร่วมออนไลน์: ${a.onlineUrl}` : ''].filter(Boolean).join('\n'),
      link: `/agendas/${a.id}`,
      dedupeKey: `meeting:${a.id}:${a.meetingAt.getTime()}:${personId}:${due}`,
    })
  }

  // The day digest, for people who turned it on.
  if (time >= DIGEST_FROM && time < DIGEST_UNTIL) {
    const fans = (await deps.db.select({ id: meetingPrefs.personId }).from(meetingPrefs).where(eq(meetingPrefs.digest, true))).map((r) => r.id)
    if (fans.length) {
      const start = new Date(`${day}T00:00:00+07:00`)
      const end = new Date(`${addDays(day, 1)}T00:00:00+07:00`)
      const today = await deps.db
        .select({ a: agendas, personId: meetingAttendees.personId })
        .from(agendas)
        .innerJoin(meetingAttendees, eq(meetingAttendees.agendaId, agendas.id))
        .where(and(ne(agendas.state, 'cancelled'), gte(agendas.meetingAt, start), lt(agendas.meetingAt, end), inArray(meetingAttendees.personId, fans), ne(meetingAttendees.response, 'declined')))
        .orderBy(asc(agendas.meetingAt))
      const byPerson = new Map<string, (typeof today)[number]['a'][]>()
      for (const r of today) byPerson.set(r.personId, [...(byPerson.get(r.personId) ?? []), r.a])
      for (const [personId, list] of byPerson) {
        await send({
          personId,
          kind: 'meeting',
          title: `ประชุมวันนี้ ${list.length} รายการ`,
          body: list.map((a) => `• ${TIME.format(a.meetingAt)}–${TIME.format(a.endsAt)} ${a.title}`).join('\n'),
          link: '/calendar',
          dedupeKey: `meeting-digest:${personId}:${day}`,
        })
      }
    }
  }

  // The day before: the chair's "วาระพรุ่งนี้".
  if (time >= BEFORE_FROM) {
    const tomorrow = addDays(day, 1)
    const start = new Date(`${tomorrow}T00:00:00+07:00`)
    const end = new Date(`${addDays(tomorrow, 1)}T00:00:00+07:00`)
    const rows = await deps.db
      .select()
      .from(agendas)
      .where(and(eq(agendas.state, 'scheduled'), gte(agendas.meetingAt, start), lt(agendas.meetingAt, end), sql`${agendas.chairId} is not null`))
    for (const a of rows) {
      const items = await deps.db
        .select({ question: discussions.question, decisionNeeded: agendaItems.decisionNeeded, deckState: agendaItems.deckState })
        .from(agendaItems)
        .innerJoin(discussions, eq(discussions.id, agendaItems.discussionId))
        .where(eq(agendaItems.agendaId, a.id))
        .orderBy(asc(agendaItems.position))
      const missing = items.filter((i) => !i.decisionNeeded.trim() || i.deckState !== 'ready').map((i) => `• ${i.question}${!i.decisionNeeded.trim() ? ' (ยังไม่มีสิ่งที่ต้องตัดสินใจ)' : ' (ยังไม่มีสไลด์)'}`)
      const body = [
        whenText(a.meetingAt, a.endsAt),
        items.length ? `หัวข้อ ${items.length} เรื่อง${missing.length ? ` ยังต้องเตรียม ${missing.length} เรื่อง:` : ' พร้อมแล้ว'}` : a.extraPoints.length ? `วาระ ${a.extraPoints.length} ข้อ` : 'ยังไม่มีหัวข้อในวาระ',
        ...missing.slice(0, 8),
      ].join('\n')
      await send({ personId: a.chairId!, kind: 'meeting', title: `วาระพรุ่งนี้: ${a.title}`, body, link: `/agendas/${a.id}?tab=agenda`, dedupeKey: `meeting-before:${a.id}:${a.meetingAt.getTime()}` })
    }
  }

  // After the end: held, and the chair is asked for the outcome (once).
  const ended = await deps.db
    .update(agendas)
    .set({ state: 'held', updatedAt: sql`now()` })
    .where(and(eq(agendas.state, 'scheduled'), lt(agendas.endsAt, at)))
    .returning()
  const recent = at.getTime() - AFTER_WINDOW_HOURS * 3600_000
  for (const a of ended) {
    if (!a.chairId || a.endsAt.getTime() < recent || a.generalNotes.trim()) continue
    await send({
      personId: a.chairId,
      kind: 'meeting',
      title: `บันทึกผลการประชุม: ${a.title}`,
      body: 'บันทึกการประชุมและผลของแต่ละหัวข้อ เพื่อให้งานที่ตามมาเดินต่อได้',
      link: `/agendas/${a.id}?tab=minutes`,
      dedupeKey: `meeting-after:${a.id}:${a.endsAt.getTime()}`,
    })
  }
  return sent
}
