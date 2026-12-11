import { PersonalRepeat } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { entryTimes, occurrencesOf } from '../src/meetings/personal.js'
import { repeatDates, repeatLastDate, repeatText } from '../src/meetings/personal-repeat.js'
import { bangkokInstant } from '../src/meetings/recurrence.js'
import { findMinutes, findTime, resolveWhen } from '../src/meetings/when.js'

const rep = (r: Partial<PersonalRepeat> & Pick<PersonalRepeat, 'freq'>) => PersonalRepeat.parse(r)

// 2026-12-11 is a Friday.
const TODAY = '2026-12-11'

describe('resolve_when: Thai and English phrases (pure)', () => {
  const at = (phrase: string, now = '09:00') => resolveWhen(phrase, TODAY, now)

  it.each([
    ['พรุ่งนี้บ่ายสอง', '2026-12-12', '14:00'],
    ['พรุ่งนี้บ่ายโมงครึ่ง', '2026-12-12', '13:30'],
    ['มะรืนนี้ 10 โมง', '2026-12-13', '10:00'],
    ['วันจันทร์ 9:30', '2026-12-14', '09:30'],
    ['ศุกร์นี้สี่โมงเย็น', '2026-12-11', '16:00'],
    ['ศุกร์หน้า สิบโมงเช้า', '2026-12-18', '10:00'],
    ['วันพุธหน้า สามโมงเช้า', '2026-12-16', '09:00'],
    ['สัปดาห์หน้าวันอังคาร เที่ยง', '2026-12-15', '12:00'],
    ['20 ธ.ค. 14.30 น.', '2026-12-20', '14:30'],
    ['20 ธันวาคม 2569 ทุ่มนึง', '2026-12-20', '19:00'],
    ['วันที่ 5 สองทุ่มครึ่ง', '2027-01-05', '20:30'],
    ['5/1 ตีห้า', '2027-01-05', '05:00'],
    ['2027-02-01 8:00', '2027-02-01', '08:00'],
    ['วันอาทิตย์ เจ็ดโมงเช้า', '2026-12-13', '07:00'],
    ['tomorrow 3pm', '2026-12-12', '15:00'],
    ['next monday 10:00', '2026-12-14', '10:00'],
    ['จันทร์หน้า 10:00', '2026-12-14', '10:00'],
    ['Dec 24 noon', '2026-12-24', '12:00'],
    ['๒๐ ธ.ค. ๙ โมง', '2026-12-20', '09:00'],
  ])('%s → %s %s', (phrase, date, start) => {
    const r = at(phrase)
    expect(r.date).toBe(date)
    expect(r.start).toBe(start)
    expect(r.ambiguous).toBeNull()
  })

  it('reads ranges, lengths, ends and whole days', () => {
    expect(at('สัปดาห์หน้า').range).toEqual({ from: '2026-12-14', to: '2026-12-20' })
    expect(at('อาทิตย์หน้าว่างวันไหนบ้าง').range).toEqual({ from: '2026-12-14', to: '2026-12-20' })
    expect(at('สัปดาห์นี้').range).toEqual({ from: '2026-12-11', to: '2026-12-13' })
    expect(at('เดือนหน้า').range).toEqual({ from: '2027-01-01', to: '2027-01-31' })
    expect(at('พรุ่งนี้ 9:00-11:30')).toMatchObject({ start: '09:00', end: '11:30', minutes: 150 })
    expect(at('พรุ่งนี้บ่ายสองถึงสี่โมง')).toMatchObject({ start: '14:00', end: '16:00' })
    expect(at('พรุ่งนี้บ่ายสอง ชั่วโมงครึ่ง')).toMatchObject({ start: '14:00', end: '15:30', minutes: 90 })
    expect(at('จันทร์ 10 โมง 45 นาที')).toMatchObject({ start: '10:00', end: '10:45' })
    expect(at('พรุ่งนี้ทั้งวัน')).toMatchObject({ date: '2026-12-12', allDay: true, start: null })
    expect(findMinutes('ชั่วโมงนึง')).toBe(60)
    expect(findMinutes('2 ชม.')).toBe(120)
    expect(findMinutes('ครึ่งชั่วโมง')).toBe(30)
    expect(findMinutes('for 1.5 hours')).toBe(90)
  })

  it('reads bare Thai hours the way people say them, and says when an hour could be either', () => {
    expect(findTime('สี่โมง')!.time).toBe('16:00')
    expect(findTime('ห้าโมงครึ่ง')!.time).toBe('17:30')
    expect(findTime('สิบเอ็ดโมง')!.time).toBe('11:00')
    expect(findTime('สี่โมงเช้า')!.time).toBe('10:00')
    expect(findTime('หกโมงเย็น')!.time).toBe('18:00')
    expect(findTime('เที่ยงคืน')!.time).toBe('00:00')
    const two = at('พรุ่งนี้สองโมง')
    expect(two.start).toBe('14:00')
    expect(two.ambiguous).toEqual(['14:00', '08:00'])
  })

  it('a time alone is today, or tomorrow once passed; a part of the day without an hour is reported; past days flagged', () => {
    expect(at('สี่โมง', '09:00')).toMatchObject({ date: TODAY, start: '16:00', past: false })
    expect(at('แปดโมง', '09:00')).toMatchObject({ date: '2026-12-12', start: '08:00' })
    expect(at('พรุ่งนี้บ่าย')).toMatchObject({ date: '2026-12-12', start: null, partOfDay: 'afternoon' })
    expect(at('เมื่อวาน 10 โมง')).toMatchObject({ date: '2026-12-10', past: true })
    expect(at('หมอฟัน').empty).toBe(true)
  })
})

describe('personal repeats (pure)', () => {
  it('expands daily, weekly and monthly repeats with interval, until, count and removed days', () => {
    // 2027-01-04 is a Monday.
    expect(repeatDates(rep({ freq: 'daily', interval: 2 }), '2027-01-04', '2027-01-04', '2027-01-10')).toEqual(['2027-01-04', '2027-01-06', '2027-01-08', '2027-01-10'])
    expect(repeatDates(rep({ freq: 'weekly', weekdays: [1, 4] }), '2027-01-04', '2027-01-04', '2027-01-17')).toEqual(['2027-01-04', '2027-01-07', '2027-01-11', '2027-01-14'])
    expect(repeatDates(rep({ freq: 'weekly', interval: 2 }), '2027-01-04', '2027-01-04', '2027-02-07')).toEqual(['2027-01-04', '2027-01-18', '2027-02-01'])
    // The 31st: months without one are skipped.
    expect(repeatDates(rep({ freq: 'monthly' }), '2027-01-31', '2027-01-01', '2027-05-31')).toEqual(['2027-01-31', '2027-03-31', '2027-05-31'])
    const counted = rep({ freq: 'weekly', count: 3 })
    expect(repeatDates(counted, '2027-01-04', '2027-01-01', '2027-12-31', new Set(['2027-01-11']))).toEqual(['2027-01-04', '2027-01-18'])
    expect(repeatLastDate(counted, '2027-01-04')).toBe('2027-01-18')
    expect(repeatDates(rep({ freq: 'daily', until: '2027-01-06' }), '2027-01-04', '2027-01-01', '2027-12-31')).toHaveLength(3)
    // A repeat with no end is walked from the range, decades later.
    expect(repeatDates(rep({ freq: 'daily' }), '2027-01-04', '2060-01-01', '2060-01-03')).toEqual(['2060-01-01', '2060-01-02', '2060-01-03'])
    expect(repeatText(rep({ freq: 'weekly', weekdays: [1, 3] }), '2027-01-04')).toBe('ทุกสัปดาห์ (จ., พ.)')
    expect(repeatText(rep({ freq: 'monthly', count: 6 }), '2027-01-15', false)).toBe('every month on day 15, 6 times')
  })

  it('keeps each occurrence at the same wall-clock time, including one running past midnight into the range', () => {
    const row = {
      startsAt: bangkokInstant('2027-01-04', '23:00'),
      endsAt: bangkokInstant('2027-01-05', '01:00'),
      repeat: rep({ freq: 'daily' }),
      skipped: ['2027-01-06'],
    }
    const occ = occurrencesOf(row, '2027-01-07', '2027-01-07')
    // The 6th is removed, so only the 7th's own occurrence (23:00) touches the 7th... and the 6th's would have.
    expect(occ.map((o) => o.date)).toEqual(['2027-01-07'])
    expect(occurrencesOf(row, '2027-01-06', '2027-01-06').map((o) => o.date)).toEqual(['2027-01-05'])
    expect(occ[0]!.start.toISOString()).toBe(bangkokInstant('2027-01-07', '23:00').toISOString())
  })

  it('checks times: all-day spans midnights, timed entries need an end after the start', () => {
    const t = entryTimes({ allDay: true, startDate: '2027-01-04', endDate: '2027-01-05' })
    expect(t.startsAt.toISOString()).toBe('2027-01-03T17:00:00.000Z')
    expect(t.endsAt.toISOString()).toBe('2027-01-05T17:00:00.000Z')
    expect(() => entryTimes({ allDay: false, startsAt: '2027-01-04T10:00:00+07:00', endsAt: '2027-01-04T09:00:00+07:00' })).toThrow()
    expect(entryTimes({ allDay: false, startsAt: '2027-01-04T10:00:00+07:00' }).endsAt.toISOString()).toBe('2027-01-04T04:00:00.000Z')
  })
})
