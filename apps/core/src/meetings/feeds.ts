import { CALENDAR_FEEDS_MAX, type CalendarEvent, type CalendarFeed, type CalendarFeedCreate, type Me } from '@yoda/shared'
import { createHash, randomBytes } from 'node:crypto'
import { desc, eq, inArray, sql } from 'drizzle-orm'
import { forbidden, HttpError, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { calendarFeeds, people, projects } from '../db/schema.js'
import { bangkokDate } from '../status/health.js'
import { canSeeProject } from '../work/queries.js'
import { calendarEvents } from './calendar.js'
import { bangkokStamp, escapeText, foldLine } from './ics.js'
import { plusDays } from './recurrence.js'

/**
 * Calendar feeds (§4.9, 1.69.0): a secret address (`/api/cal/<token>.ics`) another calendar app subscribes to. Only
 * the token's SHA-256 is stored. Every fetch checks again that the person is still on staff and, for a project feed,
 * still a member; private meetings appear only to the people in them, declined and cancelled ones not at all.
 * Busy-only feeds say "ไม่ว่าง" instead of titles. The feed carries titles, times and a link, never descriptions,
 * places or minutes. A `me` feed made with `includePersonal` (1.71.0) adds the person's own personal entries (title
 * and time only, never notes or places). One made with `includeHr` (1.74.0) adds the staff and competency cycle dates
 * the person would see on their calendar; no feed carries them otherwise.
 */

type Conn = Db | Tx

/** The feed's window: a month back, half a year ahead. */
export const FEED_DAYS_BACK = 30
export const FEED_DAYS_AHEAD = 180

export const feedTokenHash = (token: string) => createHash('sha256').update(token).digest('hex')

/** A token is 43 base64url characters (32 random bytes). */
export const FEED_TOKEN = /^[A-Za-z0-9_-]{43}$/

type FeedRow = typeof calendarFeeds.$inferSelect

async function toFeeds(db: Conn, rows: FeedRow[]): Promise<CalendarFeed[]> {
  const pIds = [...new Set(rows.flatMap((r) => (r.projectId ? [r.projectId] : [])))]
  const names = pIds.length ? new Map((await db.select({ id: projects.id, name: projects.name }).from(projects).where(inArray(projects.id, pIds))).map((p) => [p.id, p.name])) : new Map<string, string>()
  const personIds = [...new Set(rows.map((r) => r.personId))]
  const persons = personIds.length ? new Map((await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, personIds))).map((p) => [p.id, p.name])) : new Map<string, string>()
  return rows.map((r) => ({
    id: r.id,
    personId: r.personId,
    personName: persons.get(r.personId) ?? null,
    scope: r.scope as CalendarFeed['scope'],
    projectId: r.projectId,
    projectName: r.projectId ? (names.get(r.projectId) ?? null) : null,
    busyOnly: r.busyOnly,
    includePersonal: r.includePersonal,
    includeHr: r.includeHr,
    createdAt: r.createdAt.toISOString(),
    lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
  }))
}

export async function myFeeds(db: Conn, me: Me): Promise<CalendarFeed[]> {
  if (!me.isStaff) throw forbidden()
  return toFeeds(db, await db.select().from(calendarFeeds).where(eq(calendarFeeds.personId, me.id)).orderBy(desc(calendarFeeds.createdAt)))
}

/** `GET /admin/calendar-feeds`: every feed, to revoke any. */
export async function allFeeds(db: Conn, me: Me): Promise<CalendarFeed[]> {
  if (!me.isAdmin) throw forbidden()
  return toFeeds(db, await db.select().from(calendarFeeds).orderBy(desc(calendarFeeds.createdAt)).limit(1000))
}

/** `POST /me/calendar-feeds`: a new address, shown once. A project feed only for a member of the project. */
export async function createFeed(db: Conn, me: Me, input: CalendarFeedCreate, portalUrl: string | null): Promise<{ feed: CalendarFeed; url: string }> {
  if (!me.isStaff) throw forbidden()
  if (input.scope === 'project' && !(await canSeeProject(db, { ...me, isAdmin: false }, input.projectId!))) throw new HttpError(422, { error: 'invalid_state', reason: 'invalid_project' })
  const [{ n } = { n: 0 }] = await db.select({ n: sql<number>`count(*)::int` }).from(calendarFeeds).where(eq(calendarFeeds.personId, me.id))
  if (Number(n) >= CALENDAR_FEEDS_MAX) throw new HttpError(422, { error: 'invalid_state', reason: 'too_many_feeds' })
  const token = randomBytes(32).toString('base64url')
  const [row] = await db
    .insert(calendarFeeds)
    .values({ personId: me.id, scope: input.scope, projectId: input.scope === 'project' ? input.projectId! : null, tokenHash: feedTokenHash(token), busyOnly: input.busyOnly, includePersonal: input.scope === 'me' && input.includePersonal, includeHr: input.scope === 'me' && input.includeHr })
    .returning()
  const path = `/api/cal/${token}.ics`
  return { feed: (await toFeeds(db, [row!]))[0]!, url: portalUrl ? `${portalUrl.replace(/\/+$/, '')}${path}` : path }
}

/** `DELETE /me/calendar-feeds/:id` (own) and `DELETE /admin/calendar-feeds/:id` (admins, any). */
export async function revokeFeed(db: Conn, me: Me, id: string, asAdmin: boolean): Promise<void> {
  if (asAdmin ? !me.isAdmin : !me.isStaff) throw forbidden()
  const [row] = await db.select({ personId: calendarFeeds.personId }).from(calendarFeeds).where(eq(calendarFeeds.id, id))
  if (!row || (!asAdmin && row.personId !== me.id)) throw notFound()
  await db.delete(calendarFeeds).where(eq(calendarFeeds.id, id))
}

const AWAY_TH: Record<string, string> = { leave: 'ลา', training: 'อบรม', offsite: 'นอกสถานที่', other: 'ไม่อยู่' }
const PART_TH: Record<string, string> = { full: '', am: ' (ช่วงเช้า)', pm: ' (ช่วงบ่าย)' }

const dateValue = (d: string) => d.replace(/-/g, '')

/** One VEVENT per calendar entry: timed ones in Bangkok time, dates as all-day events. */
export function feedEvent(e: CalendarEvent, busyOnly: boolean, portalUrl: string | null, now: Date): string[] {
  const title =
    e.kind === 'holiday'
      ? e.title
      : busyOnly
        ? 'ไม่ว่าง'
        : e.kind === 'away'
          ? // One's own with its kind; a project member's as "<name> ไม่อยู่" (no kind).
            `${e.away?.kind ? AWAY_TH[e.away.kind] : `${e.title} ไม่อยู่`}${PART_TH[e.away?.part ?? 'full'] ?? ''}`
          : e.title
  const lines = ['BEGIN:VEVENT', `UID:feed-${e.key.replace(/[^A-Za-z0-9:._-]/g, '')}@yoda`, `DTSTAMP:${now.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`]
  if (e.allDay) {
    const last = e.end && e.end > e.start ? e.end : e.start
    lines.push(`DTSTART;VALUE=DATE:${dateValue(e.start)}`, `DTEND;VALUE=DATE:${dateValue(plusDays(last, 1))}`, 'TRANSP:TRANSPARENT')
  } else {
    const start = new Date(e.start)
    const end = e.end ? new Date(e.end) : new Date(start.getTime() + 15 * 60_000)
    const opaque = e.kind === 'meeting' || (e.kind === 'personal' && e.busy)
    lines.push(`DTSTART;TZID=Asia/Bangkok:${bangkokStamp(start)}`, `DTEND;TZID=Asia/Bangkok:${bangkokStamp(end)}`, `TRANSP:${opaque ? 'OPAQUE' : 'TRANSPARENT'}`)
  }
  lines.push(`SUMMARY:${escapeText(title)}`)
  if (!busyOnly && e.link && portalUrl) lines.push(`URL:${portalUrl.replace(/\/+$/, '')}${e.link}`)
  lines.push('END:VEVENT')
  return lines
}

const VTIMEZONE = ['BEGIN:VTIMEZONE', 'TZID:Asia/Bangkok', 'BEGIN:STANDARD', 'DTSTART:19700101T000000', 'TZOFFSETFROM:+0700', 'TZOFFSETTO:+0700', 'TZNAME:+07', 'END:STANDARD', 'END:VTIMEZONE']

/**
 * `GET /cal/:token.ics` (public, rate-limited): the feed's calendar, or null when the token is unknown, revoked, or its
 * person may no longer see it (all answered as 404).
 */
export async function feedCalendar(db: Db, token: string, portalUrl: string | null, now: Date = new Date()): Promise<string | null> {
  if (!FEED_TOKEN.test(token)) return null
  const [feed] = await db.select().from(calendarFeeds).where(eq(calendarFeeds.tokenHash, feedTokenHash(token)))
  if (!feed) return null
  const [p] = await db
    .select({ id: people.id, username: people.username, displayName: people.displayName, email: people.email, staff: sql<boolean>`(${people.isAdmin} or coalesce(${people.staffOverride}, ${people.lastSeenStaff}, false))`, off: people.accountDisabledAt })
    .from(people)
    .where(eq(people.id, feed.personId))
  // An account turned off from Admin → People: its feeds are removed then; this covers a race with that.
  if (!p?.staff || p.off) return null
  // Never with admin sight: a feed shows what the person is in or a member of, not everything an admin may open.
  const me: Me = { id: p.id, username: p.username, displayName: p.displayName, email: p.email, isAdmin: false, isStaff: true }
  if (feed.scope === 'project' && !(feed.projectId && (await canSeeProject(db, me, feed.projectId)))) return null
  const day = bangkokDate(now)
  const events = await calendarEvents(
    db,
    me,
    { from: plusDays(day, -FEED_DAYS_BACK), to: plusDays(day, FEED_DAYS_AHEAD), scope: feed.scope as 'me' | 'project', projectId: feed.projectId ?? undefined },
    // Personal entries (1.71.0) only in the owner's own feed that asked for them.
    // Cycle dates (1.74.0) only in a `me` feed whose owner asked for them (security review L2).
    { maxDays: FEED_DAYS_BACK + FEED_DAYS_AHEAD + 1, personal: feed.scope === 'me' && feed.includePersonal, hr: feed.scope === 'me' && feed.includeHr },
  )
  const kept = events.filter((e) => e.kind !== 'meeting' || (e.state !== 'cancelled' && e.response !== 'declined'))
  if (!feed.lastUsedAt || now.getTime() - feed.lastUsedAt.getTime() > 3_600_000) {
    await db.update(calendarFeeds).set({ lastUsedAt: now }).where(eq(calendarFeeds.id, feed.id))
  }
  const name = feed.scope === 'project' ? `Yoda: ${(await db.select({ name: projects.name }).from(projects).where(eq(projects.id, feed.projectId!)))[0]?.name ?? ''}` : 'Yoda'
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Yoda//Calendar feed//TH',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    `X-WR-CALNAME:${escapeText(name)}`,
    'X-WR-TIMEZONE:Asia/Bangkok',
    'REFRESH-INTERVAL;VALUE=DURATION:PT1H',
    ...VTIMEZONE,
    ...kept.flatMap((e) => feedEvent(e, feed.busyOnly, portalUrl, now)),
    'END:VCALENDAR',
  ]
  return `${lines.map(foldLine).join('\r\n')}\r\n`
}
