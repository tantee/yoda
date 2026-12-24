import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import {
  adaptDefinition,
  addableSteps,
  type ItemAdaptations,
  keepsFloors,
  LIBRARY_STEP_KEYS,
  libraryStep,
  reorderAdaptations,
  WorkflowTemplateDef as Def,
  type WorkflowTemplateDef,
} from '../src/index.js'

const dir = new URL('../../../apps/core/src/workflow/templates/', import.meta.url)
const builtins = readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => Def.parse(JSON.parse(readFileSync(new URL(f, dir), 'utf8'))))
const byKey = (k: string) => builtins.find((d) => d.key === k)!
const [DATA, SEC, PREVIEW, DOCS] = ['added-data-check', 'added-security-review', 'added-requester-preview', 'added-documentation']

/** Additions as stored: `[after, library]` in the order they were made. */
const adds = (...list: [after: string, library: string][]): ItemAdaptations => ({
  added: list.map(([after, library]) => ({ after, library, step: libraryStep(library)! })),
  skipped: [],
  autoSkipped: [],
})
const keys = (d: WorkflowTemplateDef) => d.steps.map((s) => s.key)
const all = (after = 'intake') => adds([after, 'documentation'], [after, 'requester-preview'], [after, 'security-review'], [after, 'data-check'])

describe('where library steps go', () => {
  const expected: Record<string, string[]> = {
    'new-feature': ['intake', 'ba', 'sa', DATA!, 'dev', SEC!, 'qc', PREVIEW!, DOCS!, 'release', 'close'],
    'software-change': ['intake', 'ba', 'sa', DATA!, 'dev', SEC!, 'qc', PREVIEW!, DOCS!, 'close'],
    'bug-fix': ['intake', DATA!, 'dev', SEC!, 'qc', PREVIEW!, DOCS!, 'close'],
    'quick-change': ['intake', DATA!, 'dev', SEC!, 'qc', PREVIEW!, DOCS!, 'close'],
    // Its only test step is the last one, which stays last.
    defect: ['triage', DATA!, 'fix', SEC!, PREVIEW!, DOCS!, 'verify'],
    'data-request': ['intake', DATA!, 'prepare', SEC!, 'check', PREVIEW!, DOCS!, 'close'],
    'infra-change': ['intake', DATA!, 'change', SEC!, PREVIEW!, DOCS!, 'close'],
    release: ['intake', DATA!, 'prepare', SEC!, PREVIEW!, DOCS!, 'deploy', 'close'],
    incident: ['intake', DATA!, 'restore', SEC!, 'confirm', PREVIEW!, DOCS!, 'review'],
  }
  it.each(Object.entries(expected))('%s', (key, order) => {
    expect(keys(adaptDefinition(byKey(key), all()))).toEqual(order)
  })

  it('every built-in keeps the library order, its first and last step and its floors, whatever `after` says', () => {
    for (const d of builtins) {
      const out = adaptDefinition(d, all(d.steps.at(-1)!.key))
      expect(keys(out).filter((k) => k.startsWith('added-')), d.key).toEqual([DATA, SEC, PREVIEW, DOCS])
      expect(keys(out).at(-1), d.key).toBe(d.steps.at(-1)!.key)
      expect(keys(out)[0], d.key).toBe(d.steps[0]!.key)
      expect(keepsFloors(d, out), d.key).toBe(true)
    }
  })

  it('reads custom workflows by what their steps do, not only their keys', () => {
    const nf = structuredClone(byKey('new-feature'))
    const rename: Record<string, string> = { ba: 'talk', sa: 'plan-it', dev: 'make', qc: 'try-out', release: 'ship' }
    nf.steps.forEach((s) => (s.key = rename[s.key] ?? s.key))
    expect(keys(adaptDefinition(nf, all()))).toEqual(['intake', 'talk', 'plan-it', DATA, 'make', SEC, 'try-out', PREVIEW, DOCS, 'ship', 'close'])
    // A step between design and development does not move the data check; without tests, before the release.
    const bare = { ...nf, steps: nf.steps.filter((s) => s.key !== 'try-out') }
    bare.steps.splice(3, 0, { ...structuredClone(byKey('quick-task').steps[1]!), key: 'order-parts' })
    expect(keys(adaptDefinition(bare, all()))).toEqual(['intake', 'talk', 'plan-it', DATA, 'order-parts', 'make', SEC, PREVIEW, DOCS, 'ship', 'close'])
  })

  it('a workflow of one step gets none', () => {
    const one = { ...byKey('quick-task'), steps: byKey('quick-task').steps.slice(0, 1) }
    expect(adaptDefinition(one, all())).toBe(one)
    expect(addableSteps(one, 'intake')).toEqual([])
  })
})

describe('when library steps are offered', () => {
  it('only once the item reaches the step they follow, and before the next phase', () => {
    const offered = (d: WorkflowTemplateDef) => Object.fromEntries(keys(d).map((k) => [k, addableSteps(d, k)]))
    expect(offered(byKey('new-feature'))).toEqual({
      intake: [],
      ba: [],
      sa: ['data-check'],
      dev: ['security-review'],
      qc: ['requester-preview', 'documentation'],
      release: [],
      close: [],
    })
    const d = adaptDefinition(byKey('new-feature'), adds(['qc', 'requester-preview']))
    expect(addableSteps(d, 'qc')).toEqual(['documentation'])
    expect(addableSteps(d, PREVIEW!)).toEqual(['documentation'])
    // A preview would come before the documentation the item is already at.
    expect(addableSteps(adaptDefinition(byKey('new-feature'), adds(['qc', 'documentation'])), DOCS!)).toEqual([])
  })

  it('what is offered always lands ahead of the item', () => {
    for (const d of builtins) {
      for (const step of keys(d)) {
        for (const k of addableSteps(d, step)) {
          const out = keys(adaptDefinition(d, adds([step, k])))
          expect(out.indexOf(`added-${k}`), `${d.key} ${step} ${k}`).toBeGreaterThan(out.indexOf(step))
        }
      }
    }
  })
})

describe('items with steps added before they had a place', () => {
  // The owner's item: everything was added while it was still in design.
  const owner = adds(['sa', 'security-review'], ['sa', 'requester-preview'], ['sa', 'data-check'])

  it('goes on at development, not past it', () => {
    const r = reorderAdaptations(byKey('new-feature'), owner, PREVIEW!)!
    expect(r.resume).toBe('dev')
    expect(r.steps).toEqual(['intake', 'ba', 'sa', DATA, 'dev', SEC, 'qc', PREVIEW, 'release', 'close'])
    expect(r.adaptations.added.map((a) => [a.library, a.after])).toEqual([['data-check', 'sa'], ['security-review', 'dev'], ['requester-preview', 'qc']])
    expect(reorderAdaptations(byKey('new-feature'), r.adaptations, r.resume)).toBeNull()
  })

  it('a step already behind the item runs after the step it is at', () => {
    const r = reorderAdaptations(byKey('new-feature'), adds(['dev', 'data-check']), 'dev')!
    expect(r).toMatchObject({ resume: 'dev', adaptations: { added: [{ library: 'data-check', late: 'dev', after: 'dev' }] } })
    expect(r.steps.slice(0, 6)).toEqual(['intake', 'ba', 'sa', 'dev', DATA, 'qc'])
  })

  it('never passes by a step the item had not been through, and settles in one go, for every old placement', () => {
    const pairs = LIBRARY_STEP_KEYS.flatMap((a) => LIBRARY_STEP_KEYS.filter((b) => b !== a).map((b) => [a, b] as const))
    for (const d of builtins) {
      const own = keys(d)
      for (const [a, b] of pairs) {
        for (const x of own.slice(0, -1)) {
          for (const y of [...own.slice(own.indexOf(x), -1), `added-${a}`]) {
            const stored = adds([x, a], [y, b])
            const old = [...own]
            old.splice(old.indexOf(x) + 1, 0, `added-${a}`)
            old.splice(old.indexOf(y) + 1, 0, `added-${b}`)
            for (const at of old.slice(old.indexOf(y))) {
              const r = reorderAdaptations(d, stored, at)
              if (!r) continue
              const where = `${d.key} ${a}@${x} ${b}@${y} at ${at}`
              const passed = old.slice(0, old.indexOf(at))
              expect([...r.steps].sort(), where).toEqual([...old].sort())
              expect(r.steps.slice(0, r.steps.indexOf(r.resume)).every((k) => passed.includes(k)), where).toBe(true)
              expect(passed.includes(r.resume), where).toBe(false)
              expect(r.steps.at(-1), where).toBe(own.at(-1))
              expect(keys(adaptDefinition(d, r.adaptations)), where).toEqual(r.steps)
              expect(reorderAdaptations(d, r.adaptations, r.resume), where).toBeNull()
            }
          }
        }
      }
    }
  })
})
