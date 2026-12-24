import { describe, expect, it } from 'vitest'
import { closesItself, DesignSystem, designSources, KnowledgeDecide, KnowledgeReadRequest, knowledgeProposalKind, knowledgeReadLimits, joinDesignDoc, kitSource, splitDesignDoc } from '../src/index.js'

const source = { repo: 'lab/app', path: './src/theme.ts', line: 3 }
const app = (over: Record<string, unknown> = {}) => ({ repo: 'lab/app', name: 'Portal', colors: [{ name: 'primary', value: '#0b2545', role: 'primary', source }], ...over })
const parse = (over: Record<string, unknown> = {}) => DesignSystem.safeParse({ apps: [app(over)] })
const color = (value: unknown) => parse({ colors: [{ name: 'x', value, source }] }).success

describe('design system structure', () => {
  it('needs a source on every value and fills in what an app leaves out', () => {
    const p = parse()
    expect(p.success && p.data.apps[0]).toMatchObject({ primary: false, designFile: null, modes: ['light'], library: null, spacing: [], colors: [{ guess: false, dark: null, source: { path: 'src/theme.ts' } }] })
    expect(parse({ colors: [{ name: 'x', value: '#fff' }] }).success).toBe(false)
    expect(parse({ colors: [{ name: 'x', value: '#fff', source: { repo: 'lab/app', path: '../../etc/passwd' } }] }).success).toBe(false)
  })

  it('takes plain CSS values and refuses ones that would break out of a declaration or load something', () => {
    for (const ok of ['#fff', 'rgb(11 37 69)', '0 1px 2px rgba(0,0,0,.1)', '"IBM Plex Sans", sans-serif', 'var(--x, calc(1px + 2px))', 400]) expect(color(ok), String(ok)).toBe(true)
    for (const bad of ['red; color: blue', 'red}', '</style>', 'url(https://x.example/a.png)', 'URL (x)', 'expression(1)', 'red /* x', 'rgb(1,2', '"Open', "it's", 'a)', '(]', 'a\nb', 'a\\b', '']) expect(color(bad), bad).toBe(false)
    expect(closesItself('fn("(")')).toBe(true)
  })

  it('allows at most one primary app', () => {
    expect(DesignSystem.safeParse({ apps: [app({ primary: true }), app({ name: 'Admin' })] }).success).toBe(true)
    expect(DesignSystem.safeParse({ apps: [app({ primary: true }), app({ name: 'Admin', primary: true })] }).success).toBe(false)
  })

  it('keeps the kit optional, with a source per group and per field', () => {
    const button = { height: '40px', primary: 'solid', source, except: { height: { guess: true } } }
    const p = parse({ kit: { button, shell: { kind: 'sidebar', brand: 'Lab', menu: [{ label: 'Home' }], source: { repo: 'lab/app', path: 'layout.vue' } } } })
    if (!p.success) throw p.error
    const kit = p.data.apps[0]!.kit!
    expect(kitSource(kit.button!, 'height')).toEqual({ source: { repo: 'lab/app', path: 'src/theme.ts', line: 3 }, guess: true })
    expect(kitSource(kit.button!, 'primary').guess).toBe(false)
    expect(kit.shell!.menu).toEqual([{ label: 'Home', icon: null }])
    expect(designSources(p.data)).toEqual([{ repo: 'lab/app', path: 'src/theme.ts' }, { repo: 'lab/app', path: 'layout.vue' }])
    expect(parse({ kit: { button: { height: '40px' } } }).success).toBe(false)
    expect(parse({ kit: { button: { height: 'calc(1px', source } } }).success).toBe(false)
  })

  it('round-trips through the Markdown document, which is the only copy', () => {
    const design = DesignSystem.parse({ apps: [app()] })
    const md = joinDesignDoc('# Design\n\n```css\n:root{}\n```', design)
    expect(splitDesignDoc(md)).toEqual({ prose: '# Design\n\n```css\n:root{}\n```', design, error: null })
    // Joining again does not add a second block; Windows line ends do not hide it.
    expect(joinDesignDoc(md, design)).toBe(md)
    expect(splitDesignDoc(md.replace(/\n/g, '\r\n')).design).toEqual(design)
    expect(splitDesignDoc('# Only prose')).toMatchObject({ design: null, error: 'missing' })
    expect(splitDesignDoc('```json design-system\n{oops\n```').error).toBeTruthy()
    expect(splitDesignDoc('```json design-system\n{"apps":[]}\n```').error).toContain('apps')
  })
})

describe('knowledge reads', () => {
  it('reads every repository for the overview and checks what there is unless told otherwise', () => {
    expect(KnowledgeReadRequest.parse({})).toEqual({ topics: ['overview'], review: true })
    expect(KnowledgeReadRequest.safeParse({ topics: [], review: false }).success).toBe(false)
    expect(KnowledgeReadRequest.safeParse({ topics: ['secrets'] }).success).toBe(false)
    expect([0, 1, 3].map(knowledgeReadLimits)).toEqual([{ timeoutMinutes: 30, maxCostUsd: 2 }, { timeoutMinutes: 30, maxCostUsd: 2 }, { timeoutMinutes: 60, maxCostUsd: 4 }])
  })

  it('tells proposals apart, and accepts only new ones by default', () => {
    const e = { status: 'draft' as const, supersedesId: null, supersededAt: null }
    expect(knowledgeProposalKind(e)).toBe('new')
    expect(knowledgeProposalKind({ ...e, supersedesId: 'x' })).toBe('changed')
    expect(knowledgeProposalKind({ ...e, supersedesId: 'x', proposes: 'retire' })).toBe('retired')
    expect(knowledgeProposalKind({ ...e, status: 'confirmed' })).toBeNull()
    expect(knowledgeProposalKind({ ...e, supersededAt: '2026-01-01' })).toBeNull()
    expect(KnowledgeDecide.parse({ action: 'confirm', ids: ['7b0c8f4e-5d0a-4a57-9f0b-0f3a3c1b2d10'] }).kinds).toEqual(['new'])
  })
})
