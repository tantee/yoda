import type { DirectoryCard, RelationView } from '@yoda/shared'
import { compareVersions } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { answersProposal, directoryGroups, evidenceWhere, otherSide, usesLine, versionLine } from '../app/utils/relations'
import { navGroupsFor, isStaffPath } from '../app/utils/nav'

/** Work across projects phase A (1.105.0): the relations tab and the project directory. */
const A = '00000000-0000-4000-8000-00000000000a'
const B = '00000000-0000-4000-8000-00000000000b'
const view = (over: Partial<RelationView> = {}): RelationView => ({
  id: '00000000-0000-4000-8000-000000000001',
  kind: 'uses_library',
  state: 'active',
  consumer: { id: A, name: 'his-portal' },
  provider: { id: B, name: 'nuxt-commons' },
  declaredBy: A,
  what: { packages: [], endpoints: [] },
  evidence: [],
  contacts: [],
  latestVersion: null,
  reason: null,
  createdAt: '2026-12-19T00:00:00.000Z',
  updatedAt: '2026-12-19T00:00:00.000Z',
  ...over,
})
const pkg = (resolved: string | null, repoPath = 'his/portal') => ({ ecosystem: 'npm' as const, name: '@ramathibodi/nuxt-commons', repoId: null, repoPath, range: '^2.1.0', resolved })

describe('relations helpers', () => {
  it('versions in use against the latest release', () => {
    expect(versionLine(view({ what: { packages: [pkg('2.1.0'), pkg('2.10.0', 'his/admin')], endpoints: [] }, latestVersion: '2.4.0' }))).toEqual({ used: ['2.1.0', '2.10.0'], latest: '2.4.0', behind: true })
    expect(versionLine(view({ what: { packages: [pkg('2.4.0')], endpoints: [] }, latestVersion: '2.4.0' })).behind).toBe(false)
    expect(versionLine(view({ what: { packages: [pkg(null)], endpoints: [] }, latestVersion: '2.4.0' }))).toEqual({ used: [], latest: '2.4.0', behind: false })
    expect(compareVersions('v2.10.0', '2.9.1')).toBe(1)
    expect(compareVersions('2.4.0-rc.1', '2.4.0')).toBe(-1)
  })

  it('who answers a proposal, and the other side', () => {
    expect(answersProposal(view({ state: 'proposed' }), B)).toBe(true)
    expect(answersProposal(view({ state: 'proposed' }), A)).toBe(false)
    expect(answersProposal(view({ state: 'active' }), B)).toBe(false)
    // A related link: the side that did not declare it answers.
    expect(answersProposal(view({ kind: 'related', state: 'proposed', declaredBy: B }), A)).toBe(true)
    expect(answersProposal(view({ kind: 'related', state: 'proposed', declaredBy: B }), B)).toBe(false)
    expect(otherSide(view(), A).name).toBe('nuxt-commons')
    expect(otherSide(view(), B).name).toBe('his-portal')
  })

  it('short lines: what is used, where it was found', () => {
    expect(usesLine(view({ what: { packages: [pkg('2.1.0'), pkg('2.1.0', 'his/admin')], endpoints: [] } }))).toBe('@ramathibodi/nuxt-commons')
    expect(usesLine(view({ kind: 'calls_api', what: { packages: [], endpoints: ['https://a', 'https://b', 'https://c'] } }))).toBe('https://a, https://b')
    expect(evidenceWhere({ repoPath: 'his/portal', path: 'apps/web/package.json', line: 5 })).toBe('his/portal · apps/web/package.json:5')
    expect(evidenceWhere({ repoPath: 'his/portal', path: '', line: null })).toBe('his/portal')
  })

  it('the directory groups my projects first; the rail has it for staff only', () => {
    const card = (name: string, member: boolean) => ({ id: name, name, member }) as unknown as DirectoryCard
    const g = directoryGroups([card('b', false), card('z', true), card('a', false), card('c', true)])
    expect([g.mine.map((c) => c.name), g.others.map((c) => c.name)]).toEqual([['c', 'z'], ['a', 'b']])
    const staff = navGroupsFor({ isStaff: true, isAdmin: false } as never).flatMap((x) => x.items.map((i) => i.to))
    expect(staff).toContain('/directory')
    expect(navGroupsFor({ isStaff: false, isAdmin: false } as never).flatMap((x) => x.items.map((i) => i.to))).not.toContain('/directory')
    expect(isStaffPath('/directory')).toBe(true)
  })
})
