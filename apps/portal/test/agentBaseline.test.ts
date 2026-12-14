import type { ScanItem } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { advisedPicks, bytes, pickable, pluginParts, scanGroups, sourceLabel, toggledParts } from '../app/utils/agent-baseline'

const scan = (over: Partial<ScanItem>): ScanItem => ({ key: 'k', kind: 'skill', name: 'n', description: '', source: '', git: null, advice: 'include', why: '', uploadable: true, files: 1, bytes: 1, ...over })

describe('agent baseline helpers (1.83.0)', () => {
  it('labels where an item comes from', () => {
    const t = (k: string) => k
    expect(sourceLabel({ source: { type: 'git', repo: 'onmax/nuxt-skills', commit: 'a'.repeat(40), path: 'skills/vue' } }, t)).toBe('onmax/nuxt-skills/skills/vue @aaaaaaaa')
    expect(sourceLabel({ source: { type: 'git', repo: 'obra/superpowers', commit: 'b'.repeat(40), path: '', marketplace: 'anthropics/claude-plugins-official' } }, t)).toBe('anthropics/claude-plugins-official → obra/superpowers @bbbbbbbb')
    expect(sourceLabel({ source: { type: 'upload' } }, t)).toBe('baseline.source.upload')
  })
  it('lists a plugin\'s parts and switches them', () => {
    const files = ['skills/tdd/SKILL.md', 'skills/tdd/ref.md', 'skills/brainstorming/SKILL.md', 'agents/r.md', 'README.md'].map((path) => ({ path, sha256: 'c'.repeat(64), size: 1 }))
    expect(pluginParts({ files, disabledParts: ['skills/brainstorming'] })).toEqual([
      { part: 'agents/r.md', off: false },
      { part: 'skills/brainstorming', off: true },
      { part: 'skills/tdd', off: false },
    ])
    expect(toggledParts(['skills/brainstorming'], 'skills/tdd', false)).toEqual(['skills/brainstorming', 'skills/tdd'])
    expect(toggledParts(['skills/brainstorming'], 'skills/brainstorming', true)).toEqual([])
  })
  it('groups a scan, advised first, and never picks what needs a credential', () => {
    const items = [
      scan({ key: 'skill:b', name: 'b', advice: 'exclude' }),
      scan({ key: 'skill:a', name: 'a' }),
      scan({ key: 'mcp:gitlab', kind: 'mcp', advice: 'credential', uploadable: false }),
      scan({ key: 'plugin:sp', kind: 'plugin', uploadable: false, git: { repo: 'x/y', ref: 'HEAD', path: 'sp', marketplace: true } }),
      scan({ key: 'hook:rtk', kind: 'hook', advice: 'include', uploadable: false }),
    ]
    expect(scanGroups(items).map((g) => [g.kind, g.items.map((i) => i.key)])).toEqual([
      ['skill', ['skill:a', 'skill:b']],
      ['plugin', ['plugin:sp']],
      ['mcp', ['mcp:gitlab']],
      ['hook', ['hook:rtk']],
    ])
    expect(pickable(items[2]!)).toBe(false)
    expect(advisedPicks(items)).toEqual(['skill:a', 'plugin:sp'])
  })
  it('prints sizes', () => {
    expect([bytes(10), bytes(12_000), bytes(3_500_000)]).toEqual(['10 B', '12 KB', '3.3 MB'])
  })
})
