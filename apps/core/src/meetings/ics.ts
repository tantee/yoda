/**
 * iCalendar (RFC 5545) for meetings (§4.3, §4.9): an invite (`REQUEST`), an update (same UID, SEQUENCE + 1), a
 * cancellation (`CANCEL`) and a single-meeting download (`PUBLISH`). Times are written in Asia/Bangkok with a
 * VTIMEZONE block (Bangkok has no daylight saving), so Outlook, Google and Apple place it at the same wall-clock time.
 *
 * Invites name the organizer and the recipient by placeholder: the email channel fills in the sender and the
 * recipient's own address when it sends, so no other person's address is ever stored or attached.
 */

export type IcsMethod = 'REQUEST' | 'CANCEL' | 'PUBLISH'

export type IcsMeeting = {
  id: string
  sequence: number
  title: string
  description: string
  location: string
  onlineUrl: string | null
  /** The meeting page (absolute). */
  url: string | null
  meetingAt: Date
  endsAt: Date
  /** The chair's name, shown as the organizer's name. */
  organizerName: string | null
  cancelled: boolean
  /**
   * ประชุมประจำ (1.69.0): the series' UID. With `rrule` the event is the whole series (from its first meeting, holidays
   * and deleted meetings as EXDATE); with `recurrenceId` it is one meeting of it (its planned start), changed or
   * cancelled on its own.
   */
  seriesId?: string | null
  rrule?: string | null
  exdates?: Date[]
  recurrenceId?: Date | null
}

/** Filled in by the email channel: the sender address and the recipient's address. */
export const ICS_ORGANIZER_MAILTO = 'mailto:organizer@invalid'
export const ICS_ATTENDEE_MAILTO = 'mailto:attendee@invalid'

const BKK_MS = 7 * 3600_000

/** `20261210T140000` in Bangkok wall-clock time. */
export function bangkokStamp(d: Date): string {
  return new Date(d.getTime() + BKK_MS).toISOString().slice(0, 19).replace(/[-:]/g, '')
}

const utcStamp = (d: Date) => `${d.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`

/** TEXT escaping (§3.3.11): backslash, semicolon, comma, newline. */
export function escapeText(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r\n|\r|\n/g, '\\n')
}

/** A parameter value (CN): quoted, with the characters a quoted value may not hold dropped. */
const paramValue = (s: string) => `"${s.replace(/["\r\n]/g, '').slice(0, 100)}"`

/** Folds a content line at 75 octets (§3.1), never inside a UTF-8 character (Thai is 3 octets each). */
export function foldLine(line: string): string {
  const enc = new TextEncoder()
  const out: string[] = []
  let cur = ''
  let size = 0
  for (const ch of line) {
    const n = enc.encode(ch).length
    // The first line holds 75 octets; continuation lines start with a space, so they hold 74.
    if (size + n > (out.length ? 74 : 75)) {
      out.push(cur)
      cur = ''
      size = 0
    }
    cur += ch
    size += n
  }
  out.push(cur)
  return out.join('\r\n ')
}

const VTIMEZONE = ['BEGIN:VTIMEZONE', 'TZID:Asia/Bangkok', 'BEGIN:STANDARD', 'DTSTART:19700101T000000', 'TZOFFSETFROM:+0700', 'TZOFFSETTO:+0700', 'TZNAME:+07', 'END:STANDARD', 'END:VTIMEZONE']

/** A stable UID per meeting, so updates and cancellations replace the same event in the person's calendar. */
export const meetingUid = (id: string) => `meeting-${id}@yoda`
/** One UID for a whole series (1.69.0): its meetings are its instances (RECURRENCE-ID). */
export const seriesUid = (id: string) => `series-${id}@yoda`

export function buildIcs(m: IcsMeeting, method: IcsMethod, now: Date = new Date()): string {
  const cancel = method === 'CANCEL' || m.cancelled
  const desc = [m.description.trim(), m.onlineUrl ? `เข้าร่วมออนไลน์ / Join online: ${m.onlineUrl}` : '', m.url ?? ''].filter(Boolean).join('\n\n')
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Yoda//Meetings//TH',
    'CALSCALE:GREGORIAN',
    `METHOD:${method}`,
    ...VTIMEZONE,
    'BEGIN:VEVENT',
    `UID:${m.seriesId ? seriesUid(m.seriesId) : meetingUid(m.id)}`,
    ...(m.seriesId && m.recurrenceId ? [`RECURRENCE-ID;TZID=Asia/Bangkok:${bangkokStamp(m.recurrenceId)}`] : []),
    `SEQUENCE:${m.sequence}`,
    `DTSTAMP:${utcStamp(now)}`,
    `DTSTART;TZID=Asia/Bangkok:${bangkokStamp(m.meetingAt)}`,
    `DTEND;TZID=Asia/Bangkok:${bangkokStamp(m.endsAt)}`,
    ...(m.seriesId && m.rrule ? [`RRULE:${m.rrule}`, ...(m.exdates ?? []).map((d) => `EXDATE;TZID=Asia/Bangkok:${bangkokStamp(d)}`)] : []),
    `SUMMARY:${escapeText(m.title)}`,
    ...(desc ? [`DESCRIPTION:${escapeText(desc)}`] : []),
    ...(m.location.trim() || m.onlineUrl ? [`LOCATION:${escapeText(m.location.trim() || m.onlineUrl!)}`] : []),
    ...(m.url ? [`URL:${m.url}`] : []),
    `STATUS:${cancel ? 'CANCELLED' : 'CONFIRMED'}`,
    'TRANSP:OPAQUE',
    ...(method !== 'PUBLISH'
      ? [
          `ORGANIZER;CN=${paramValue(m.organizerName ?? 'Yoda')}:${ICS_ORGANIZER_MAILTO}`,
          `ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=FALSE:${ICS_ATTENDEE_MAILTO}`,
        ]
      : []),
    'END:VEVENT',
    'END:VCALENDAR',
  ]
  return `${lines.map(foldLine).join('\r\n')}\r\n`
}

/** The method an invite's .ics was built with (the email channel sets the matching content type). */
export function icsMethod(ics: string): IcsMethod | null {
  const m = /^METHOD:(REQUEST|CANCEL|PUBLISH)\r?$/m.exec(ics)
  return (m?.[1] as IcsMethod | undefined) ?? null
}

/** The bare address of a sender like `Yoda <yoda@example.org>`. */
export function bareAddress(from: string): string {
  const m = /<([^<>\s]+@[^<>\s]+)>/.exec(from)
  return (m?.[1] ?? from).trim()
}

/** Fills the placeholders for one recipient (the email channel, at send time). */
export function personalizeIcs(ics: string, from: string, to: string): string {
  const clean = (s: string) => s.replace(/[\r\n:;,"]/g, '')
  // Only the ORGANIZER and ATTENDEE properties: the same text in a description or location stays as written (review L7).
  const lines = ics
    .replace(/\r\n /g, '')
    .split('\r\n')
    .filter(Boolean)
    .map((l) => {
      if (l.startsWith('ORGANIZER') && l.endsWith(ICS_ORGANIZER_MAILTO)) return `${l.slice(0, -ICS_ORGANIZER_MAILTO.length)}mailto:${clean(bareAddress(from))}`
      if (l.startsWith('ATTENDEE') && l.endsWith(ICS_ATTENDEE_MAILTO)) return `${l.slice(0, -ICS_ATTENDEE_MAILTO.length)}mailto:${clean(to)}`
      return l
    })
  return `${lines.map(foldLine).join('\r\n')}\r\n`
}
