import { isoWeekday, plusDays } from './recurrence.js'

/**
 * Thai and English "when" phrases in Asia/Bangkok (1.71.0): "พรุ่งนี้บ่ายสอง", "ศุกร์หน้า 10 โมง", "สัปดาห์หน้า",
 * "20 ธ.ค. 9:30-11:00", "เลื่อนไปเป็นสี่โมง", "ชั่วโมงครึ่ง". Pure code, so the assistant never does date arithmetic in
 * its head: it calls `resolve_when` and builds its card from what comes back. Anything unclear is reported (an
 * ambiguous hour with its readings, a part of the day without an hour) for the assistant to ask about.
 */

export type WhenResult = {
  /** A single day (Bangkok). */
  date: string | null
  /** A span of days ("สัปดาห์หน้า", "เดือนนี้"), when no single day was given. */
  range: { from: string; to: string } | null
  /** HH:MM. */
  start: string | null
  end: string | null
  /** A length ("ชั่วโมงนึง", "30 นาที"); `end` is filled from it when a start is known. */
  minutes: number | null
  allDay: boolean
  /** A part of the day without an hour ("บ่ายนี้", "ตอนเช้า"). */
  partOfDay: 'morning' | 'afternoon' | 'evening' | null
  /** An hour with more than one reading ("สองโมง": 08:00 or 14:00): ask which. `start` holds the likelier one. */
  ambiguous: string[] | null
  /** The day and start are before now. */
  past: boolean
  /** Nothing about a day or a time was found. */
  empty: boolean
}

const THAI_DIGITS = '๐๑๒๓๔๕๖๗๘๙'

/** Thai digits to ASCII, lower case, spaces collapsed. */
export function normaliseWhen(text: string): string {
  return text
    .replace(/[๐-๙]/g, (c) => String(THAI_DIGITS.indexOf(c)))
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

const NUM_WORDS: [string, number][] = [
  ['สิบสอง', 12],
  ['สิบเอ็ด', 11],
  ['สิบ', 10],
  ['เก้า', 9],
  ['แปด', 8],
  ['เจ็ด', 7],
  ['หก', 6],
  ['ห้า', 5],
  ['สี่', 4],
  ['สาม', 3],
  ['สอง', 2],
  ['หนึ่ง', 1],
  ['นึง', 1],
]
const NUM = `((?<!\\d)\\d{1,2}(?!\\d)|${NUM_WORDS.map(([w]) => w).join('|')})`
const num = (s: string | undefined): number | null => {
  if (!s) return null
  if (/^\d+$/.test(s)) return Number(s)
  return NUM_WORDS.find(([w]) => w === s)?.[1] ?? null
}

const pad = (n: number) => String(n).padStart(2, '0')
const hhmm = (h: number, m = 0) => `${pad(h)}:${pad(m)}`

type TimeHit = { time: string; ambiguous?: string[]; index: number; length: number }

/** The first clock time in `s` (its position too, so a second one can be looked for after it). */
export function findTime(s: string): TimeHit | null {
  const hits: TimeHit[] = []
  const add = (m: RegExpExecArray | null, time: string | null, ambiguous?: string[]) => {
    if (m && time) hits.push({ time, ambiguous, index: m.index, length: m[0].length })
  }
  let m: RegExpExecArray | null
  // 14:30, 9.30 น., 14.00
  const clock = /(?<![\d.:/-])([01]?\d|2[0-3])[:.]([0-5]\d)(?![\d/])\s*(?:น\.?|นาฬิกา)?/g
  while ((m = clock.exec(s))) add(m, hhmm(Number(m[1]), Number(m[2])))
  // 3pm, 10 am, 3:30pm
  const ampm = /(?<!\d)(1[0-2]|0?[1-9])(?::([0-5]\d))?\s*(am|pm|a\.m\.|p\.m\.)/g
  while ((m = ampm.exec(s))) {
    const h = Number(m[1]) % 12
    add(m, hhmm(m[3]!.startsWith('p') ? h + 12 : h, Number(m[2] ?? 0)))
  }
  add(/\bnoon\b/.exec(s), '12:00')
  add(/\bmidnight\b/.exec(s), '00:00')
  // 14 นาฬิกา
  m = new RegExp(`${NUM}\\s*นาฬิกา`).exec(s)
  if (m) {
    const h = num(m[1])
    add(m, h !== null && h <= 23 ? hhmm(h) : null)
  }
  // เที่ยงคืน, เที่ยง(ครึ่ง)
  m = /เที่ยงคืน/.exec(s)
  add(m, '00:00')
  m = /เที่ยง(?!คืน)(วัน)?\s*(ครึ่ง)?/.exec(s)
  add(m, m ? hhmm(12, m[2] ? 30 : 0) : null)
  // บ่ายโมง, บ่ายสอง(โมง)(ครึ่ง), บ่าย 3
  m = new RegExp(`บ่าย\\s*(?:${NUM}\\s*)?โมง\\s*(ครึ่ง)?|บ่าย\\s*${NUM}\\s*(?:โมง)?\\s*(ครึ่ง)?`).exec(s)
  if (m) {
    const n = m[1] !== undefined ? num(m[1]) : m[3] !== undefined ? num(m[3]) : 1
    const half = !!(m[2] || m[4])
    add(m, n !== null && n >= 1 && n <= 5 ? hhmm(12 + n, half ? 30 : 0) : n === 12 ? hhmm(12, half ? 30 : 0) : null)
  }
  // N โมงเย็น
  m = new RegExp(`${NUM}\\s*โมง\\s*(ครึ่ง)?\\s*เย็น|${NUM}\\s*โมงเย็น\\s*(ครึ่ง)?`).exec(s)
  if (m) {
    const n = num(m[1] ?? m[3])
    const half = !!(m[2] || m[4])
    add(m, n !== null && n >= 1 && n <= 6 ? hhmm(12 + n, half ? 30 : 0) : null)
  }
  // N โมงเช้า, โมงเช้า
  m = new RegExp(`(?:${NUM}\\s*)?โมง\\s*(ครึ่ง)?\\s*เช้า|(?:${NUM}\\s*)?โมงเช้า\\s*(ครึ่ง)?`).exec(s)
  if (m) {
    const n = num(m[1] ?? m[3])
    const half = !!(m[2] || m[4])
    const h = n === null || n === 1 ? 7 : n >= 2 && n <= 5 ? n + 6 : n >= 6 && n <= 11 ? n : null
    add(m, h !== null ? hhmm(h, half ? 30 : 0) : null)
  }
  // ทุ่มนึง, หนึ่งทุ่ม, สองทุ่ม(ครึ่ง)
  m = new RegExp(`(?:${NUM}\\s*)?ทุ่ม\\s*(นึง|หนึ่ง)?\\s*(ครึ่ง)?`).exec(s)
  if (m) {
    const n = m[1] !== undefined ? num(m[1]) : 1
    add(m, n !== null && n >= 1 && n <= 5 ? hhmm(18 + n, m[3] ? 30 : 0) : null)
  }
  // ตีหนึ่ง … ตีห้า
  m = new RegExp(`ตี\\s*${NUM}\\s*(ครึ่ง)?`).exec(s)
  if (m) {
    const n = num(m[1])
    add(m, n !== null && n >= 1 && n <= 5 ? hhmm(n, m[2] ? 30 : 0) : null)
  }
  // Bare "N โมง(ครึ่ง)" (not เช้า / เย็น / บ่าย): 7–12 is the morning or noon, 3–6 the afternoon, สองโมง either.
  const bare = new RegExp(`(?<!บ่าย\\s?)${NUM}\\s*โมง\\s*(ครึ่ง)?(?!\\s*(?:เช้า|เย็น|ครึ่ง\\s*(?:เช้า|เย็น)))`, 'g')
  while ((m = bare.exec(s))) {
    const n = num(m[1])
    const mm = m[2] ? 30 : 0
    if (n === null) continue
    if (n >= 7 && n <= 12) add(m, hhmm(n, mm))
    else if (n >= 3 && n <= 6) add(m, hhmm(n + 12, mm))
    else if (n === 2) add(m, hhmm(14, mm), [hhmm(14, mm), hhmm(8, mm)])
    else if (n === 1) add(m, hhmm(13, mm))
  }
  if (!hits.length) return null
  // The earliest match; at one place, the longest (บ่ายสองโมง over สองโมง).
  hits.sort((a, b) => a.index - b.index || b.length - a.length)
  return hits[0]!
}

/** A length in minutes ("ชั่วโมงนึง", "2 ชม.", "ชั่วโมงครึ่ง", "ครึ่งชั่วโมง", "45 นาที", "1.5 hours", "30 min"). */
export function findMinutes(s: string): number | null {
  let m = /ครึ่ง\s*(?:ชั่วโมง|ชม)/.exec(s)
  if (m) return 30
  m = new RegExp(`(\\d+(?:\\.\\d+)?|${NUM_WORDS.map(([w]) => w).join('|')})?\\s*(?:ชั่วโมง|ชม\\.?)\\s*(นึง|หนึ่ง)?\\s*(ครึ่ง)?`).exec(s)
  if (m) {
    const n = m[1] ? (/^[\d.]+$/.test(m[1]) ? Number(m[1]) : num(m[1])) : 1
    if (n !== null && n > 0) {
      let mins = Math.round(n * 60) + (m[3] ? 30 : 0)
      const more = /(\d{1,2})\s*นาที/.exec(s.slice(m.index + m[0].length))
      if (more) mins += Number(more[1])
      return mins
    }
  }
  m = new RegExp(`(\\d{1,3}|${NUM_WORDS.map(([w]) => w).join('|')})\\s*นาที`).exec(s)
  if (m) return num(m[1]) ?? Number(m[1])
  m = /(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h)\b/.exec(s)
  if (m) return Math.round(Number(m[1]) * 60)
  if (/\ban hour\b/.test(s)) return 60
  m = /(\d{1,3})\s*(?:minutes?|mins?|m)\b/.exec(s)
  if (m) return Number(m[1])
  return null
}

const TH_MONTHS: [RegExp, number][] = [
  [/มกราคม|ม\.ค\.?/, 1],
  [/กุมภาพันธ์|ก\.พ\.?/, 2],
  [/มีนาคม|มี\.ค\.?/, 3],
  [/เมษายน|เม\.ย\.?/, 4],
  [/พฤษภาคม|พ\.ค\.?/, 5],
  [/มิถุนายน|มิ\.ย\.?/, 6],
  [/กรกฎาคม|ก\.ค\.?/, 7],
  [/สิงหาคม|ส\.ค\.?/, 8],
  [/กันยายน|ก\.ย\.?/, 9],
  [/ตุลาคม|ต\.ค\.?/, 10],
  [/พฤศจิกายน|พ\.ย\.?/, 11],
  [/ธันวาคม|ธ\.ค\.?/, 12],
]
const EN_MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec']

const TH_WEEKDAYS: [RegExp, number][] = [
  [/จันทร์/, 1],
  [/อังคาร/, 2],
  [/พุธ/, 3],
  [/พฤหัส(?:บดี)?|พฤ\./, 4],
  [/ศุกร์/, 5],
  [/เสาร์/, 6],
]
const EN_WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday']

const validDate = (y: number, mo: number, d: number): string | null => {
  const iso = `${y}-${pad(mo)}-${pad(d)}`
  const t = new Date(`${iso}T00:00:00Z`)
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === iso ? iso : null
}

/** A year as written: Buddhist era (2569, or 69 read as 2569) or common era. */
const yearOf = (y: string): number => {
  const n = Number(y)
  if (y.length <= 2) return n >= 50 ? 2500 + n - 543 : 2000 + n
  return n > 2400 ? n - 543 : n
}

/** The next date with that month and day on or after `today` (this year, else next year). */
function nextMonthDay(today: string, mo: number, d: number): string | null {
  const y = Number(today.slice(0, 4))
  const iso = validDate(y, mo, d)
  if (iso && iso >= today) return iso
  return validDate(y + 1, mo, d) ?? iso
}

const mondayOf = (d: string) => plusDays(d, 1 - isoWeekday(d))

type DayHit = { date?: string; range?: { from: string; to: string } }

/** The day or days in `s`, relative to `today`. */
export function findDay(s: string, today: string): DayHit | null {
  // ISO and day/month(/year).
  let m = /(\d{4})-(\d{2})-(\d{2})/.exec(s)
  if (m) {
    const iso = validDate(yearOf(m[1]!), Number(m[2]), Number(m[3]))
    if (iso) return { date: iso }
  }
  m = /(?<![\d:.])(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?(?![\d:])/.exec(s)
  if (m) {
    const iso = m[3] ? validDate(yearOf(m[3]), Number(m[2]), Number(m[1])) : nextMonthDay(today, Number(m[2]), Number(m[1]))
    if (iso) return { date: iso }
  }
  // 20 ธ.ค. (2569), 20 ธันวาคม, 20 dec, dec 20
  for (const [re, mo] of TH_MONTHS) {
    const r = new RegExp(`(\\d{1,2})\\s*(?:${re.source})\\s*(\\d{4}|\\d{2}(?!\\s*[:.]))?`).exec(s)
    if (r) {
      const iso = r[2] ? validDate(yearOf(r[2]), mo, Number(r[1])) : nextMonthDay(today, mo, Number(r[1]))
      if (iso) return { date: iso }
    }
  }
  for (let i = 0; i < 12; i++) {
    const name = EN_MONTHS[i]
    const r = new RegExp(`(\\d{1,2})\\s*${name}[a-z]*\\.?\\s*(\\d{4})?|${name}[a-z]*\\.?\\s*(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s*(\\d{4}))?`).exec(s)
    if (r) {
      const d = Number(r[1] ?? r[3])
      const y = r[2] ?? r[4]
      const iso = y ? validDate(Number(y), i + 1, d) : nextMonthDay(today, i + 1, d)
      if (iso) return { date: iso }
    }
  }
  // วันที่ 20 (this month, or next month once it has passed)
  m = /วันที่\s*(\d{1,2})(?!\s*[/\d])/.exec(s)
  if (m) {
    const d = Number(m[1])
    const y = Number(today.slice(0, 4))
    const mo = Number(today.slice(5, 7))
    let iso = validDate(y, mo, d)
    if (!iso || iso < today) iso = mo === 12 ? validDate(y + 1, 1, d) : validDate(y, mo + 1, d)
    if (iso) return { date: iso }
  }
  // Relative days.
  if (/มะรืน|day after tomorrow/.test(s)) return { date: plusDays(today, 2) }
  if (/พรุ่งนี้|tomorrow/.test(s)) return { date: plusDays(today, 1) }
  if (/เมื่อวานซืน/.test(s)) return { date: plusDays(today, -2) }
  if (/เมื่อวาน|yesterday/.test(s)) return { date: plusDays(today, -1) }
  // Weeks (สัปดาห์ / อาทิตย์ นี้ หน้า), with a weekday in them if given.
  const nextWeek = /(?:สัปดาห์|(?<!วัน\s?)อาทิตย์)\s*หน้า|next week/.test(s)
  const thisWeek = /(?:สัปดาห์|(?<!วัน\s?)อาทิตย์)\s*นี้|this week/.test(s)
  let weekday: number | null = null
  let weekdayNext = false
  for (const [re, w] of TH_WEEKDAYS) {
    const r = new RegExp(`(?:${re.source})\\s*(หน้า)?`).exec(s)
    if (r) {
      weekday = w
      weekdayNext = !!r[1]
      break
    }
  }
  if (weekday === null) {
    // Sunday: "วันอาทิตย์", or "อาทิตย์" not followed by นี้ / หน้า (that is a week).
    const r = /วัน\s?อาทิตย์\s*(หน้า)?|อาทิตย์(?!\s*(?:นี้|หน้า))/.exec(s)
    if (r) {
      weekday = 7
      weekdayNext = !!r[1]
    }
  }
  if (weekday === null) {
    for (let i = 0; i < 7; i++) {
      const r = new RegExp(`(next\\s+)?${EN_WEEKDAYS[i]}`).exec(s)
      if (r) {
        weekday = i + 1
        weekdayNext = !!r[1]
        break
      }
    }
  }
  if (weekday !== null) {
    if (nextWeek || weekdayNext) return { date: plusDays(mondayOf(today), 7 + weekday - 1) }
    const diff = (weekday - isoWeekday(today) + 7) % 7
    return { date: plusDays(today, diff) }
  }
  if (nextWeek) {
    const mon = plusDays(mondayOf(today), 7)
    return { range: { from: mon, to: plusDays(mon, 6) } }
  }
  if (thisWeek) return { range: { from: today, to: plusDays(mondayOf(today), 6) } }
  if (/เดือนหน้า|next month/.test(s)) {
    const y = Number(today.slice(0, 4))
    const mo = Number(today.slice(5, 7))
    const first = mo === 12 ? `${y + 1}-01-01` : `${y}-${pad(mo + 1)}-01`
    const nextFirst = mo === 11 ? `${y + 1}-01-01` : mo === 12 ? `${y + 1}-02-01` : `${y}-${pad(mo + 2)}-01`
    return { range: { from: first, to: plusDays(nextFirst, -1) } }
  }
  if (/เดือนนี้|this month/.test(s)) {
    const y = Number(today.slice(0, 4))
    const mo = Number(today.slice(5, 7))
    const nextFirst = mo === 12 ? `${y + 1}-01-01` : `${y}-${pad(mo + 1)}-01`
    return { range: { from: today, to: plusDays(nextFirst, -1) } }
  }
  if (/วันนี้|today|tonight|คืนนี้/.test(s)) return { date: today }
  return null
}

const addMinutes = (t: string, mins: number): string | null => {
  const total = Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)) + mins
  return total > 0 && total < 24 * 60 ? hhmm(Math.floor(total / 60), total % 60) : null
}

/**
 * Resolves a phrase against `today` (Bangkok date) and `now` (Bangkok HH:MM). A phrase with a time but no day is
 * read as today, or tomorrow once that time has passed.
 */
export function resolveWhen(text: string, today: string, now = '00:00'): WhenResult {
  const s = normaliseWhen(text)
  const out: WhenResult = { date: null, range: null, start: null, end: null, minutes: null, allDay: false, partOfDay: null, ambiguous: null, past: false, empty: true }
  const day = findDay(s, today)
  if (day?.date) out.date = day.date
  if (day?.range) out.range = day.range
  out.allDay = /ทั้งวัน|all[- ]day/.test(s)
  const first = findTime(s)
  if (first) {
    out.start = first.time
    out.ambiguous = first.ambiguous ?? null
    // An end: "ถึง …", "- …", "– …", "to …", "until …" after the start.
    const rest = s.slice(first.index + first.length)
    const sep = /^\s*(?:ถึง|จน(?:ถึง)?|-|–|—|to\b|until\b)\s*/.exec(rest)
    if (sep) {
      let tail = rest.slice(sep[0].length)
      // "บ่ายสองถึงสี่โมง": a bare number after a บ่าย start is in the afternoon too.
      if (/^บ่าย/.test(s.slice(first.index)) && new RegExp(`^${NUM}\\s*(?:โมง)?(?!\\s*เช้า)`).test(tail) && !/^บ่าย/.test(tail)) tail = `บ่าย${tail}`
      const second = findTime(tail)
      if (second && second.index === 0) out.end = second.time
      else {
        const n = /^(\d{1,2})(?![\d:.])/.exec(tail)
        if (n) out.end = hhmm(Number(n[1]) < Number(out.start.slice(0, 2)) ? Number(n[1]) + 12 : Number(n[1]))
      }
    }
  }
  if (!out.start) {
    if (/บ่าย/.test(s)) out.partOfDay = 'afternoon'
    else if (/เย็น|evening|tonight|คืนนี้/.test(s)) out.partOfDay = 'evening'
    else if (/เช้า|morning/.test(s)) out.partOfDay = 'morning'
  }
  const length = findMinutes(first ? s.slice(0, first.index) + ' ' + s.slice(first.index + first.length) : s)
  if (length !== null && length > 0 && length <= 24 * 60) out.minutes = length
  if (out.start && !out.end && out.minutes) out.end = addMinutes(out.start, out.minutes)
  if (out.start && out.end && !out.minutes) {
    const diff = Number(out.end.slice(0, 2)) * 60 + Number(out.end.slice(3, 5)) - (Number(out.start.slice(0, 2)) * 60 + Number(out.start.slice(3, 5)))
    if (diff > 0) out.minutes = diff
  }
  // A time without a day: today, or tomorrow once it has passed.
  if (out.start && !out.date && !out.range) out.date = out.start > now ? today : plusDays(today, 1)
  if (out.date) out.past = out.date < today || (out.date === today && !!out.start && out.start <= now)
  out.empty = !out.date && !out.range && !out.start && !out.partOfDay && out.minutes === null && !out.allDay
  return out
}
