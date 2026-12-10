import { describe, expect, it } from 'vitest'
import { bangkokParts, byDay, meetingRange, monthGrid, plusMinutes, rangeFor, shiftAnchor, timeRange, weekOf } from '../app/utils/meetings'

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
