import { describe, expect, it } from 'vitest'
import { bangkokParts, byDay, isoWeekdayOf, meetingRange, monthGrid, plusMinutes, rangeFor, recurrenceBody, recurrenceLabel, REPEAT_NONE, shiftAnchor, spreadDays, timeRange, weekOf } from '../app/utils/meetings'

describe('calendar days', () => {
  it('reads an instant as a Bangkok day and time', () => {
    expect(bangkokParts('2026-12-09T18:30:00.000Z')).toEqual({ date: '2026-12-10', time: '01:30' })
  })
  it('weeks start on Monday and months fill six weeks', () => {
    expect(weekOf('2026-12-10')).toEqual(['2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10', '2026-12-11', '2026-12-12', '2026-12-13'])
    const g = monthGrid('2026-12-20')
    expect(g).toHaveLength(42)
    expect(g[0]).toBe('2026-11-30')
    expect(g[41]).toBe('2027-01-10')
  })
  it('asks for the days each view shows, and steps a view at a time', () => {
    expect(rangeFor('week', '2026-12-10')).toEqual({ from: '2026-12-07', to: '2026-12-13' })
    expect(rangeFor('month', '2026-12-10')).toEqual({ from: '2026-11-30', to: '2027-01-10' })
    expect(rangeFor('list', '2026-12-10')).toEqual({ from: '2026-12-10', to: '2027-01-06' })
    expect(shiftAnchor('week', '2026-12-10', 1)).toBe('2026-12-17')
    expect(shiftAnchor('month', '2026-12-31', 1)).toBe('2027-01-01')
    expect(shiftAnchor('month', '2026-01-15', -1)).toBe('2025-12-01')
    expect(shiftAnchor('list', '2026-12-10', -1)).toBe('2026-11-12')
  })
})

describe('events by day', () => {
  it('groups on the Bangkok day, all-day entries first, then by time', () => {
    const late = { title: 'B', start: '2026-12-10T07:00:00.000Z', end: '2026-12-10T08:00:00.000Z', allDay: false }
    const early = { title: 'A', start: '2026-12-10T02:00:00.000Z', end: null, allDay: false }
    const due = { title: 'Z', start: '2026-12-10', end: null, allDay: true }
    const night = { title: 'N', start: '2026-12-10T20:00:00.000Z', end: null, allDay: false }
    const days = byDay([late, early, due, night])
    expect(days.get('2026-12-10')!.map(e => e.title)).toEqual(['Z', 'A', 'B'])
    expect(days.get('2026-12-11')!.map(e => e.title)).toEqual(['N'])
    expect(timeRange(late)).toBe('14:00–15:00')
    expect(timeRange(early)).toBe('09:00')
    expect(timeRange(due)).toBe('')
  })
})

describe('the meeting dialog times', () => {
  it('turns a Bangkok day and times into instants, refusing an end before the start', () => {
    expect(meetingRange('2026-12-10', '09:00', '10:30')).toEqual({ meetingAt: '2026-12-10T02:00:00.000Z', endsAt: '2026-12-10T03:30:00.000Z' })
    expect(meetingRange('2026-12-10', '10:00', '10:00')).toBeNull()
    expect(meetingRange('2026-12-10', '9:00', '10:00')).toBeNull()
    expect(meetingRange('', '09:00', '10:00')).toBeNull()
  })
  it('adds minutes within the day', () => {
    expect(plusMinutes('09:30', 60)).toBe('10:30')
    expect(plusMinutes('23:30', 60)).toBe('23:59')
  })
})

describe('planning (1.69.0)', () => {
  it('shows an away period on each of its days inside the range', () => {
    const away = { key: 'away:1', start: '2026-12-09', end: '2026-12-12', allDay: true }
    expect(spreadDays([away], '2026-12-10', '2026-12-20').map(e => [e.key, e.start])).toEqual([
      ['away:1:2026-12-10', '2026-12-10'],
      ['away:1:2026-12-11', '2026-12-11'],
      ['away:1:2026-12-12', '2026-12-12'],
    ])
    const one = { key: 'due:1', start: '2026-12-10', end: null, allDay: true }
    const timed = { key: 'meeting:1', start: '2026-12-10T03:00:00.000Z', end: '2026-12-10T04:00:00.000Z', allDay: false }
    expect(spreadDays([one, timed], '2026-12-07', '2026-12-13')).toEqual([one, timed])
  })
  it('turns the repeat choices into the rule the API takes', () => {
    expect(recurrenceBody(REPEAT_NONE)).toBeNull()
    expect(recurrenceBody({ ...REPEAT_NONE, freq: 'weekly', weekdays: [3, 1, 3] })).toEqual({ freq: 'weekly', weekdays: [1, 3], until: null, count: null, skipHolidays: true })
    expect(recurrenceBody({ ...REPEAT_NONE, freq: 'monthly', weekdays: [2], end: 'count', count: 6, skipHolidays: false })).toEqual({ freq: 'monthly', weekdays: [], until: null, count: 6, skipHolidays: false })
    expect(recurrenceBody({ ...REPEAT_NONE, freq: 'daily', end: 'until', until: '2027-03-31' })).toMatchObject({ until: '2027-03-31', count: null })
    // An end chosen but not filled in is not ready.
    expect(recurrenceBody({ ...REPEAT_NONE, freq: 'daily', end: 'until', until: '' })).toBeUndefined()
    expect(recurrenceBody({ ...REPEAT_NONE, freq: 'daily', end: 'count', count: 0 })).toBeUndefined()
  })
  it('describes a series in words', () => {
    const t = (k: string, v?: Record<string, unknown>) => `${k}${v ? JSON.stringify(v) : ''}`
    const day = (n: number) => ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][n]!
    const base = { weekdays: [] as number[], until: null, count: null, skipHolidays: true }
    expect(isoWeekdayOf('2026-12-13')).toBe(7)
    expect(recurrenceLabel({ ...base, freq: 'weekly', weekdays: [1, 3] }, '2026-12-07', t, day, d => d)).toBe('meetings.repeat.label.weekly{"days":"Mon, Wed"}')
    expect(recurrenceLabel({ ...base, freq: 'monthly', count: 4 }, '2026-12-08', t, day, d => d)).toBe('meetings.repeat.label.monthly{"day":"Tue","n":2} · meetings.repeat.label.count{"n":4}')
    expect(recurrenceLabel({ ...base, freq: 'monthly' }, '2026-12-29', t, day, d => d)).toBe('meetings.repeat.label.monthlyLast{"day":"Tue"}')
    expect(recurrenceLabel({ ...base, freq: 'daily', until: '2027-01-31' }, '2026-12-07', t, day, d => d)).toBe('meetings.repeat.label.daily · meetings.repeat.label.until{"date":"2027-01-31"}')
  })
})
