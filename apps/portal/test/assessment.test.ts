import { describe, expect, it } from 'vitest'
import { cellText, draftProblem, scoresComplete, weightTotal } from '../app/utils/assessment'

const comp = (over: Partial<{ name: string; maxScore: number; weight: number; minPercent: number | null }> = {}) =>
  ({ name: 'ข้อเขียน', maxScore: 100, weight: 50, minPercent: null, ...over }) as never

describe('assessment helpers (phase 5)', () => {
  it('weights total in hundredths, so thirds of 100 add up exactly', () => {
    expect(weightTotal([{ weight: 33.33 }, { weight: 33.33 }, { weight: 33.34 }] as never)).toBe(100)
    expect(weightTotal([{ weight: 0.1 }, { weight: 0.2 }] as never)).toBe(0.3)
    expect(weightTotal([])).toBe(0)
  })
  it('a draft needs a component, complete components and at least one pass total', () => {
    expect(draftProblem({ components: [], passRules: { 1: 60 } })).toBe('staff.assess.exam.noComponents')
    expect(draftProblem({ components: [comp({ name: ' ' })], passRules: { 1: 60 } })).toBe('staff.assess.exam.badComponent')
    expect(draftProblem({ components: [comp({ weight: 0 })], passRules: { 1: 60 } })).toBe('staff.assess.exam.badComponent')
    expect(draftProblem({ components: [comp()], passRules: { 1: null } })).toBe('staff.assess.exam.noPassRule')
    expect(draftProblem({ components: [comp()], passRules: { 1: 60 } })).toBeNull()
  })
  it('finalizing asks for every score, within 0 and the maximum', () => {
    const cs = [{ id: 'a', maxScore: 50 }, { id: 'b', maxScore: 20 }]
    expect(scoresComplete(cs, { a: 50, b: 0 })).toBe(true)
    expect(scoresComplete(cs, { a: 50 })).toBe(false)
    expect(scoresComplete(cs, { a: 51, b: 1 })).toBe(false)
    expect(scoresComplete(cs, { a: -1, b: 1 })).toBe(false)
    expect(scoresComplete(cs, { a: Number.NaN, b: 1 })).toBe(false)
  })
  it('a hidden dashboard cell reads "< 5"', () => {
    expect(cellText(null)).toBe('< 5')
    expect(cellText(0)).toBe('0')
    expect(cellText(12)).toBe('12')
  })
})
