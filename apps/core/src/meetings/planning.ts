import { AWAY_MAX_DAYS, OFFICE_HOURS_DEFAULT, OfficeHours, type AwayCreate, type AwayKind, type AwayPart, type AwayPeriod, type Holiday, type HolidaysSaved, type Me } from '@yoda/shared'
import { and, asc, eq, gte, inArray, lte, sql } from 'drizzle-orm'
import { forbidden, HttpError, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { awayPeriods, departmentSettings, holidays } from '../db/schema.js'
import type { WorkCtx } from '../work/context.js'
import { plusDays } from './recurrence.js'
import { skipHolidayMeetings } from './series.js'

/**
 * Planning data (§4.7, 1.69.0): away periods (ไม่อยู่), public holidays (วันหยุด) and the department's office hours
 * (เวลาทำงาน). Away is a planning marker, not a leave request (D7): it never asks anyone's approval.
 */

type Conn = Db | Tx

// --- Office hours -------------------------------------------------------------------------------------------------

export async function officeHours(db: Conn): Promise<OfficeHours> {
  const [row] = await db.select({ h: departmentSettings.officeHours }).from(departmentSettings).where(eq(departmentSettings.id, 1))
  const parsed = OfficeHours.safeParse(row?.h)
  return parsed.success ? parsed.data : OFFICE_HOURS_DEFAULT
}

export async function putOfficeHours(db: Conn, me: Me, hours: OfficeHours): Promise<OfficeHours> {
  if (!me.isAdmin) throw forbidden()
  await db
    .insert(departmentSettings)
    .values({ id: 1, officeHours: hours, updatedBy: me.id })
    .onConflictDoUpdate({ target: departmentSettings.id, set: { officeHours: hours, updatedBy: me.id, updatedAt: sql`now()` } })
  return officeHours(db)
}

// --- Holidays -----------------------------------------------------------------------------------------------------

export async function holidaysBetween(db: Conn, from: string, to: string): Promise<Holiday[]> {
  return db
    .select({ date: holidays.date, nameTh: holidays.nameTh, nameEn: holidays.nameEn })
    .from(holidays)
    .where(and(gte(holidays.date, from), lte(holidays.date, to)))
    .orderBy(asc(holidays.date))
}

export async function holidaySet(db: Conn, from: string, to: string): Promise<Set<string>> {
  return new Set((await holidaysBetween(db, from, to)).map((h) => h.date))
}

/** `PUT /admin/holidays/:year`: the year's list, replacing it (every date must fall in that year). */
/**
 * The year's holidays replaced. Series that skip holidays lose their meetings still to come on them (review M3: the
 * meetings are made 12 weeks ahead, so a list saved in December already finds January's there).
 */
export async function putHolidays(ctx: WorkCtx, me: Me, year: number, list: Holiday[]): Promise<HolidaysSaved> {
  if (!me.isAdmin) throw forbidden()
  const { tx } = ctx
  const from = `${year}-01-01`
  const to = `${year}-12-31`
  if (list.some((h) => h.date < from || h.date > to)) throw new HttpError(422, { error: 'invalid_state', reason: 'holiday_year' })
  const unique = new Map(list.map((h) => [h.date, h]))
  await tx.delete(holidays).where(and(gte(holidays.date, from), lte(holidays.date, to)))
  if (unique.size) await tx.insert(holidays).values([...unique.values()].map((h) => ({ date: h.date, nameTh: h.nameTh, nameEn: h.nameEn, updatedBy: me.id })))
  const cancelledMeetings = await skipHolidayMeetings(ctx, new Map([...unique.values()].map((h) => [h.date, h.nameTh])))
  return { holidays: await holidaysBetween(tx, from, to), cancelledMeetings }
}

/**
 * Thailand's public holidays that fall on the same date every year, for "โหลดวันหยุดราชการ". The Buddhist holidays
 * (มาฆบูชา, วิสาขบูชา, อาสาฬหบูชา, เข้าพรรษา) follow the lunar calendar and substitution days are announced each year:
 * the admin adds those.
 */
export function thaiFixedHolidays(year: number): Holiday[] {
  const days: [string, string, string][] = [
    ['01-01', 'วันขึ้นปีใหม่', "New Year's Day"],
    ['04-06', 'วันจักรี', 'Chakri Memorial Day'],
    ['04-13', 'วันสงกรานต์', 'Songkran Festival'],
    ['04-14', 'วันสงกรานต์', 'Songkran Festival'],
    ['04-15', 'วันสงกรานต์', 'Songkran Festival'],
    ['05-01', 'วันแรงงานแห่งชาติ', 'National Labour Day'],
    ['05-04', 'วันฉัตรมงคล', 'Coronation Day'],
    ['06-03', 'วันเฉลิมพระชนมพรรษาสมเด็จพระราชินี', "Queen Suthida's Birthday"],
    ['07-28', 'วันเฉลิมพระชนมพรรษาพระบาทสมเด็จพระเจ้าอยู่หัว', "King Vajiralongkorn's Birthday"],
    ['08-12', 'วันแม่แห่งชาติ', "Mother's Day"],
    ['10-13', 'วันนวมินทรมหาราช', 'King Bhumibol Memorial Day'],
    ['10-23', 'วันปิยมหาราช', 'Chulalongkorn Day'],
    ['12-05', 'วันพ่อแห่งชาติ', "Father's Day"],
    ['12-10', 'วันรัฐธรรมนูญ', 'Constitution Day'],
    ['12-31', 'วันสิ้นปี', "New Year's Eve"],
  ]
  return days.map(([md, nameTh, nameEn]) => ({ date: `${year}-${md}`, nameTh, nameEn }))
}

// --- Away ---------------------------------------------------------------------------------------------------------

export type AwayRow = typeof awayPeriods.$inferSelect

export const toAway = (r: AwayRow): AwayPeriod => ({
  id: r.id,
  personId: r.personId,
  startDate: r.startDate,
  endDate: r.endDate,
  part: r.part as AwayPart,
  kind: r.kind as AwayKind,
  note: r.note,
  createdAt: r.createdAt.toISOString(),
})

/** Away periods of `personIds` that touch the range (no visibility check: callers decide what to show). */
export async function awayBetween(db: Conn, personIds: readonly string[], from: string, to: string): Promise<AwayRow[]> {
  if (!personIds.length) return []
  return db
    .select()
    .from(awayPeriods)
    .where(and(inArray(awayPeriods.personId, [...personIds]), lte(awayPeriods.startDate, to), gte(awayPeriods.endDate, from)))
    .orderBy(asc(awayPeriods.startDate))
    .limit(2000)
}

/** The days in the range each person is away all day (timesheet reminders and the week's expected days). */
export async function fullAwayDays(db: Conn, personIds: readonly string[], from: string, to: string): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>()
  for (const r of await awayBetween(db, personIds, from, to)) {
    if (r.part !== 'full') continue
    const set = out.get(r.personId) ?? new Set<string>()
    for (let d = r.startDate < from ? from : r.startDate; d <= r.endDate && d <= to; d = plusDays(d, 1)) set.add(d)
    out.set(r.personId, set)
  }
  return out
}

/** `GET /me/away`: the caller's own periods (staff). */
export async function myAway(db: Conn, me: Me, from: string, to: string): Promise<AwayPeriod[]> {
  if (!me.isStaff) throw forbidden()
  return (await awayBetween(db, [me.id], from, to)).map(toAway)
}

/** `POST /me/away`, and the chat's `set_away`: the caller's own; never more than `AWAY_MAX_DAYS` at once. */
export async function addAway(db: Conn, me: Me, input: AwayCreate): Promise<AwayPeriod> {
  if (!me.isStaff) throw forbidden()
  const days = (Date.parse(input.endDate) - Date.parse(input.startDate)) / 86_400_000 + 1
  if (days > AWAY_MAX_DAYS) throw new HttpError(422, { error: 'invalid_state', reason: 'range_too_long' })
  const [row] = await db
    .insert(awayPeriods)
    .values({ personId: me.id, startDate: input.startDate, endDate: input.endDate, part: input.part, kind: input.kind, note: input.note })
    .returning()
  return toAway(row!)
}

/** `DELETE /me/away/:id`: the person's own (admins any). */
export async function removeAway(db: Conn, me: Me, id: string): Promise<void> {
  if (!me.isStaff) throw forbidden()
  const [row] = await db.select().from(awayPeriods).where(eq(awayPeriods.id, id))
  if (!row || (row.personId !== me.id && !me.isAdmin)) throw notFound()
  await db.delete(awayPeriods).where(eq(awayPeriods.id, id))
}
