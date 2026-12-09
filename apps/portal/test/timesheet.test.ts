import { describe, expect, it } from 'vitest'
import type { TimeEntry } from '@yoda/shared'
import { addDays, entryWhat, exportPath, hoursText, isoWeekday, mondayOf, monthRange, parseHours, pivot, timesheetError, totalsBy, weekDays, weekGrid } from '../app/utils/timesheet'
import { bangkokToday } from '../app/utils/status'

const P1 = '00000000-0000-4000-8000-000000000001'
const P2 = '00000000-0000-4000-8000-000000000002'
const W1 = '00000000-0000-4000-8000-000000000011'
function entry(over: Partial<TimeEntry>): TimeEntry {
  return {
    id: crypto.randomUUID(), personId: P1, personName: 'Ann', date: '2026-12-07', minutes: 60, startTime: null, endTime: null,
    projectId: null, projectName: null, workItemId: null, workItemTitle: null, taskId: null, taskLabel: null, agendaId: null, agendaTitle: null,
    category: 'dev', description: 'x', privateNote: null, source: 'manual', createdById: P1, createdAt: '', updatedAt: '', editable: true, ...over,
  }
}

describe('timesheet dates', () => {
  it('weeks start on Monday (ISO)', () => {
    expect(isoWeekday('2026-12-06')).toBe(7) // Sunday
    expect(mondayOf('2026-12-06')).toBe('2026-11-30')
    expect(mondayOf('2026-12-07')).toBe('2026-12-07')
    expect(weekDays('2026-12-28')).toEqual(['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03'])
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29')
  })
  it('month ranges', () => {
    expect(monthRange('2026-02-14')).toEqual({ from: '2026-02-01', to: '2026-02-28' })
    expect(monthRange('2026-12-09')).toEqual({ from: '2026-12-01', to: '2026-12-31' })
  })
  it('today is the Bangkok day', () => {
    expect(bangkokToday(new Date('2026-12-08T18:30:00Z'))).toBe('2026-12-09')
  })
})

describe('hours', () => {
  it('reads what people type, in steps of 5 minutes', () => {
    expect(parseHours('1.5')).toBe(90)
    expect(parseHours('1,5')).toBe(90)
    expect(parseHours('1:30')).toBe(90)
    expect(parseHours('90m')).toBe(90)
    expect(parseHours('45 นาที')).toBe(45)
    expect(parseHours('2 ชม.')).toBe(120)
    expect(parseHours('2h')).toBe(120)
    expect(parseHours('0.33')).toBe(20)
  })
  it('refuses nonsense and out-of-range durations', () => {
    expect(parseHours('')).toBeNull()
    expect(parseHours('abc')).toBeNull()
    expect(parseHours('0')).toBeNull()
    expect(parseHours('25')).toBeNull()
    expect(parseHours('-1')).toBeNull()
  })
  it('shows minutes as hours', () => {
    expect(hoursText(90)).toBe('1.5')
    expect(hoursText(20)).toBe('0.33')
    expect(hoursText(0)).toBe('–')
  })
})

describe('week grid and pivots', () => {
  const rows = [
    entry({ date: '2026-12-07', minutes: 60, projectId: P1, projectName: 'Alpha', workItemId: W1, workItemTitle: 'Login' }),
    entry({ date: '2026-12-08', minutes: 30, projectId: P1, projectName: 'Alpha', workItemId: W1, workItemTitle: 'Login' }),
    entry({ date: '2026-12-08', minutes: 120, category: 'meeting' }),
    entry({ date: '2026-12-15', minutes: 600 }), // next week: not in the grid
  ]
  it('groups by what, with day and row totals', () => {
    const g = weekGrid(rows, '2026-12-07', 'none')
    expect(g.rows.map(r => [r.label, r.minutes, r.total])).toEqual([
      ['Alpha · Login', [60, 30, 0, 0, 0, 0, 0], 90],
      ['none', [0, 120, 0, 0, 0, 0, 0], 120],
    ])
    expect(g.dayTotals).toEqual([60, 150, 0, 0, 0, 0, 0])
    expect(g.total).toBe(210)
  })
  it('names a row by its most specific link', () => {
    expect(entryWhat(entry({ projectName: 'A', workItemTitle: 'W', taskLabel: 'Dev' }), '-')).toBe('A · W · Dev')
    expect(entryWhat(entry({ agendaTitle: 'Standup' }), '-')).toBe('- · Standup')
  })
  it('pivots person × project and project × category', () => {
    const team = [
      entry({ personName: 'Ann', projectName: 'Alpha', minutes: 60 }),
      entry({ personName: 'Bob', personId: P2, projectName: 'Alpha', minutes: 30, category: 'test' }),
      entry({ personName: 'Bob', personId: P2, projectName: null, minutes: 15 }),
    ]
    const ctx = { locale: 'en', none: 'none', week: (m: string) => m }
    const pp = pivot(team, 'personProject', ctx)
    expect(pp.rows).toEqual(['Ann', 'Bob'])
    expect(pp.cols).toEqual(['Alpha', 'none'])
    expect(pp.cell('Bob', 'Alpha')).toBe(30)
    expect(pp.rowTotal('Bob')).toBe(45)
    expect(pp.colTotal('Alpha')).toBe(90)
    expect(pp.total).toBe(105)
    const pc = pivot(team, 'projectCategory', ctx)
    expect(pc.cell('Alpha', 'Testing')).toBe(30)
    const wp = pivot([...team, entry({ date: '2026-11-30', minutes: 5 })], 'weekPerson', ctx)
    expect(wp.rows).toEqual(['2026-11-30', '2026-12-07'])
  })
  it('totals by a key, largest first', () => {
    expect(totalsBy(rows, e => e.category)).toEqual([['dev', 690], ['meeting', 120]])
  })
})

describe('export and errors', () => {
  it('builds the export path without empty filters (and never a token)', () => {
    expect(exportPath('xlsx', 'team', { from: '2026-12-01', to: '2026-12-31', projectId: undefined, personId: P1 }))
      .toBe(`/timesheet/export?format=xlsx&scope=team&from=2026-12-01&to=2026-12-31&personId=${P1}`)
  })
  it('names known refusal reasons, else the generic error', () => {
    const t = (k: string) => k
    expect(timesheetError({ data: { error: 'invalid_state', reason: 'outside_edit_window' } }, t)).toBe('timesheet.reason.outside_edit_window')
    expect(timesheetError({ data: { error: 'invalid_state', reason: 'something_else' } }, t)).not.toMatch(/^timesheet\./)
  })
})
