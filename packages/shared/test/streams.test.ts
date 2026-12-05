import { describe, expect, it } from 'vitest'
import { bumpVersion, compareSemver, healthState, MergePlanInput, parseSemver, ReleaseItemsAdd, StreamCreate, streamBranch, suggestBump } from '../src/index.js'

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
