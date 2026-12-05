import { describe, expect, it } from 'vitest'
import { nextDeparture, RESOLVE_BRANCH, resolveBranchName, ReleaseTrainInput, AGENT_WRITE_BRANCH, bumpVersion, compareSemver, healthState, MergePlanInput, parseSemver, ReleaseItemsAdd, StreamCreate, streamBranch, suggestBump } from '../src/index.js'

// Large projects phase C: semver and the bump Yoda suggests (D7), branch health (§4.3), stream and plan inputs.

describe('versions (D7)', () => {
  it('suggests major for a breaking change, minor for a feature, else patch', () => {
    expect(suggestBump([{ kind: 'fix', breaking: false }, { kind: 'feature', breaking: true }])).toBe('major')
    expect(suggestBump([{ kind: 'fix', breaking: false }, { kind: 'feature', breaking: false }])).toBe('minor')
    expect(suggestBump([{ kind: 'fix', breaking: false }, { kind: 'other', breaking: false }])).toBe('patch')
    expect(suggestBump([])).toBe('patch')
  })
  it('bumps from the previous version (or starts at 0.1.0 / 1.0.0)', () => {
    expect(bumpVersion('1.4.2', 'major')).toBe('2.0.0')
    expect(bumpVersion('1.4.2', 'minor')).toBe('1.5.0')
    expect(bumpVersion('1.4.2', 'patch')).toBe('1.4.3')
    expect(bumpVersion(null, 'minor')).toBe('0.1.0')
    expect(bumpVersion(null, 'major')).toBe('1.0.0')
  })
  it('parses and orders semver, with or without a v', () => {
    expect(parseSemver('v1.10.0')).toEqual([1, 10, 0])
    expect(parseSemver('1.0')).toBeNull()
    expect(['1.10.0', '1.9.3', '2.0.0'].sort(compareSemver)).toEqual(['1.9.3', '1.10.0', '2.0.0'])
  })
})

describe('branch health (§4.3)', () => {
  const h = { behindBy: 0, conflicts: false, overlaps: [], checkedAt: '2026-12-05T00:00:00Z' }
  it('conflicts win over overlap, overlap over behind', () => {
    expect(healthState({ ...h, checkedAt: null })).toBe('unknown')
    expect(healthState(h)).toBe('up_to_date')
    expect(healthState({ ...h, behindBy: 2 })).toBe('behind')
    expect(healthState({ ...h, behindBy: 2, overlaps: [{ mergeRequestId: crypto.randomUUID(), mrIid: 1, url: '', workItemId: null, files: ['a'] }] })).toBe('overlap')
    expect(healthState({ ...h, behindBy: 2, conflicts: true })).toBe('conflicts')
  })
})

describe('inputs', () => {
  it('a stream key names a git branch', () => {
    expect(streamBranch('billing')).toBe('stream/billing')
    expect(StreamCreate.safeParse({ key: 'Billing', nameTh: 'การเงิน' }).success).toBe(false)
    expect(StreamCreate.safeParse({ key: '../x', nameTh: 'x' }).success).toBe(false)
    expect(StreamCreate.parse({ key: 'billing-2', nameTh: 'การเงิน' })).toMatchObject({ branchMode: 'trunk', leadId: null })
  })
  it('a plan needs an order; adding needs items or a stream', () => {
    expect(MergePlanInput.safeParse({ order: [] }).success).toBe(false)
    expect(ReleaseItemsAdd.safeParse({}).success).toBe(false)
  })
})

// Phase D: release train departures (Asia/Bangkok) and the resolve branch names.
describe('release trains (phase D)', () => {
  const anchor = new Date('2026-12-07T01:00:00Z') // Monday 08:00 Bangkok
  it('weekly: the next matching weekday at the time, Bangkok wall clock', () => {
    expect(nextDeparture({ cadence: 'weekly', day: 3, time: '10:00' }, anchor, anchor).toISOString()).toBe('2026-12-09T03:00:00.000Z')
    // Monday 09:00 Bangkok on a Monday train: later the same day.
    expect(nextDeparture({ cadence: 'weekly', day: 1, time: '09:00' }, anchor, anchor).toISOString()).toBe('2026-12-07T02:00:00.000Z')
    // Exactly at a departure: the next one.
    expect(nextDeparture({ cadence: 'weekly', day: 3, time: '10:00' }, new Date('2026-12-09T03:00:00Z'), anchor).toISOString()).toBe('2026-12-16T03:00:00.000Z')
  })
  it('biweekly: every other week from the train\'s first week', () => {
    const first = nextDeparture({ cadence: 'biweekly', day: 3, time: '10:00' }, anchor, anchor)
    expect(first.toISOString()).toBe('2026-12-09T03:00:00.000Z')
    expect(nextDeparture({ cadence: 'biweekly', day: 3, time: '10:00' }, first, anchor).toISOString()).toBe('2026-12-23T03:00:00.000Z')
  })
  it('monthly: the day of the month, rolling into the next month and year', () => {
    expect(nextDeparture({ cadence: 'monthly', day: 5, time: '10:00' }, anchor, anchor).toISOString()).toBe('2027-01-05T03:00:00.000Z')
    expect(nextDeparture({ cadence: 'monthly', day: 28, time: '23:30' }, anchor, anchor).toISOString()).toBe('2026-12-28T16:30:00.000Z')
  })
  it('a weekly train takes a weekday (1-7); a monthly one a day up to 28', () => {
    expect(ReleaseTrainInput.safeParse({ name: 'W', cadence: 'weekly', day: 8 }).success).toBe(false)
    expect(ReleaseTrainInput.safeParse({ name: 'M', cadence: 'monthly', day: 28 }).success).toBe(true)
    expect(ReleaseTrainInput.safeParse({ name: 'M', cadence: 'monthly', day: 29 }).success).toBe(false)
  })
  it('resolve branches: yoda/<id8>-resolve-<n>, a write branch the item branch matcher leaves alone', () => {
    const b = resolveBranchName('0F1E2D3C-4b5a-4968-8776-a5b4c3d2e1f0', 2)
    expect(b).toBe('yoda/0f1e2d3c-resolve-2')
    expect(RESOLVE_BRANCH.test(b)).toBe(true)
    expect(AGENT_WRITE_BRANCH.test(b)).toBe(true)
    expect(RESOLVE_BRANCH.test('yoda/0f1e2d3c-fix-dose')).toBe(false)
  })
})
