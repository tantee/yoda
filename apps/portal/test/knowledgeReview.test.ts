// @vitest-environment happy-dom
import { DesignSystem, joinDesignDoc, splitDesignDoc } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, ref, watch } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import DesignTokens from '../app/components/knowledge/DesignTokens.vue'
import ReviewList from '../app/components/knowledge/ReviewList.vue'
import { correctDesign, paintable, tokenSections } from '../app/utils/designTokens'
import { setApiResponder } from './support/imports'
import { decideAll } from '../app/utils/knowledgeReview'

/** 1.118.0: deciding many proposals together, and checking the design document's values. */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never
globalThis.visualViewport ??= new EventTarget() as never
const T = (k: string, p?: Record<string, unknown>) => (p ? `${k} ${JSON.stringify(p)}` : k)
const setup = (api: unknown = vi.fn()) => {
  setApiResponder(api as never)
  vi.stubGlobal('useI18n', () => ({ t: T, te: () => true, locale: ref('en') }))
  for (const [k, fn] of Object.entries({ ref, computed, watch })) vi.stubGlobal(k, fn)
  return { plugins: [createVuetify({ components, directives })] }
}
afterEach(() => {
  setApiResponder(null)
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

const entry = (id: string, over: Record<string, unknown> = {}) => ({ id, lineageId: id, title: `T-${id}`, body: `body ${id}`, type: 'fact', status: 'draft', supersedesId: null, supersededAt: null, proposes: null, proposalReason: null, sources: [], sourceKind: 'ai', createdAt: '2026-12-24T00:00:00Z', ...over })
const current = entry('cur', { status: 'confirmed', body: 'old text' })
const list = [entry('n1'), entry('n2'), entry('c1', { supersedesId: 'cur', body: 'new text', proposalReason: 'It moved.' }), entry('r1', { supersedesId: 'gone', proposes: 'retire' })]

describe('ReviewList', () => {
  const mountList = (api: unknown) => mount(ReviewList as never, { props: { projectId: 'p1', entries: list, all: [...list, current], repos: [], canDecide: true }, global: setup(api), attachTo: document.body })
  const click = async (id: string) => {
    document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!.click()
    await flushPromises()
  }
  const check = async (id: string) => {
    document.querySelector<HTMLInputElement>(`[data-testid="${id}"] input`)!.click()
    await flushPromises()
  }

  it('confirms only new entries unless changed and retired ones are chosen in the dialog, and reports what was skipped', async () => {
    const api = vi.fn(async (_url: string, init: { body: { ids: string[] } }) => ({ done: ['n1'], skipped: init.body.ids.includes('n2') ? [{ id: 'n2', title: 'T-n2', reason: 'changed' }] : [] }))
    const w = mountList(api)
    await check('select-all')
    await click('bulk-confirm')
    await click('bulk-ok')
    expect(api).toHaveBeenLastCalledWith('/projects/p1/knowledge/decide', { method: 'POST', body: { action: 'confirm', ids: ['n1', 'n2'], kinds: ['new'] } })
    expect(w.get('[data-testid="bulk-result"]').text()).toContain('T-n2 — knowledge.bulk.skip.changed')
    expect(w.emitted('changed')).toHaveLength(1)

    await check('select-all')
    await click('bulk-confirm')
    await check('with-changed')
    await check('with-retired')
    await click('bulk-ok')
    expect(api.mock.lastCall![1].body).toEqual({ action: 'confirm', ids: ['n1', 'n2', 'c1', 'r1'], kinds: ['new', 'changed', 'retired'] })
    w.unmount()
  })

  it('says which drafts were written from files', () => {
    const w = mount(ReviewList as never, { props: { projectId: 'p1', entries: [entry('f1', { sourceRef: 'screen:staff:a' }), entry('f2', { sourceRef: 'screen:a' }), entry('n1')], all: [], repos: [], canDecide: true }, global: setup(vi.fn()) })
    expect(w.findAll('[data-testid="review-row"]').map(r => r.find('[data-testid="review-from-files"]').exists())).toEqual([true, true, false])
  })

  it('selects all of the shown kind, and shows a change beside the current text with its reason', async () => {
    const api = vi.fn(async () => ({ done: ['c1'], skipped: [] }))
    const w = mountList(api)
    expect(w.get('[data-testid="review-reason"]').text()).toBe('It moved.')
    // The entry the "no longer true" proposal is about was edited since: it says so.
    expect(w.findAll('[data-testid="review-conflict"]')).toHaveLength(1)
    await click('kind-changed')
    expect(w.findAll('[data-testid="review-row"]')).toHaveLength(1)
    await click('review-expand')
    expect(w.get('[data-testid="version-diff"]').text()).toContain('old text')
    await check('select-all')
    await click('bulk-discard')
    await click('bulk-ok')
    expect(api).toHaveBeenCalledWith('/projects/p1/knowledge/decide', expect.objectContaining({ body: expect.objectContaining({ action: 'discard', ids: ['c1'] }) }))
    w.unmount()
  })

  it('sends a large selection in parts and keeps what was done when one fails', async () => {
    const ids = Array.from({ length: 250 }, (_, i) => String(i))
    const send = vi.fn(async (b: { ids: string[] }) => {
      if (b.ids[0] === '200') throw new Error('down')
      return { done: b.ids, skipped: [] }
    })
    const r = await decideAll(send as never, 'confirm', ids, ['new'])
    expect(send.mock.calls.map(c => c[0].ids.length)).toEqual([100, 100, 50])
    expect(r.done).toHaveLength(200)
    expect(r.failed).toBeInstanceOf(Error)
  })
})

const source = { repo: 'lab/app', path: 'src/theme.ts', line: 4 }
const design = DesignSystem.parse({
  apps: [
    {
      repo: 'lab/app', name: 'Portal', primary: true,
      colors: [{ name: 'primary', value: '#0b2545', dark: '#8fb3e0', source, guess: true }],
      typography: [{ name: 'body', size: '16px', source }],
      kit: { button: { height: '40px', uppercase: false, source, guess: true }, shell: { brand: 'Lab', navBg: '#fff', menu: [{ label: 'Home', icon: 'mdi-home' }, { label: 'Old' }], source } },
    },
    { repo: 'lab/admin', name: 'Admin' },
  ],
})
const md = joinDesignDoc('# Design', design)

describe('design values', () => {
  const rows = tokenSections(design.apps[0]!, 0).flatMap(s => s.rows)
  const key = (label: string) => JSON.stringify(rows.find(r => r.label === label)!.path)

  it('corrects values in place, drops the guess of what a person set, and moves the main app', () => {
    const r = correctDesign(md, rows, { [key('primary')]: '#123456', [key('primary (dark)')]: '', [key('button · height')]: '44px', [key('shell · menu')]: 'Home\nReports' }, 1)
    if ('error' in r) throw new Error(r.error)
    const { design: d, prose } = splitDesignDoc(r.markdown)
    expect(prose).toBe('# Design')
    expect(d!.apps.map(a => a.primary)).toEqual([false, true])
    const a = d!.apps[0]!
    expect(a.colors[0]).toMatchObject({ value: '#123456', dark: null, guess: false })
    expect(a.kit!.button).toMatchObject({ height: '44px', guess: true, except: { height: { guess: false } } })
    expect(a.kit!.shell!.menu).toEqual([{ label: 'Home', icon: 'mdi-home' }, { label: 'Reports', icon: null }])
  })

  it('refuses a value that is not plain CSS, and paints only real colours', () => {
    expect(correctDesign(md, rows, { [key('primary')]: 'red; x' })).toMatchObject({ error: expect.stringContaining('colors.0.value') })
    expect(correctDesign(md, rows, { [key('primary')]: '' })).toHaveProperty('error')
    expect(['#fff', 'rgb(1 2 3)', 'navy', 'var(--x)', '12px'].map(paintable)).toEqual([true, true, true, false, false])
  })

  it('shows each value with its source and guess, and saves the corrected document', async () => {
    const w = mount(DesignTokens as never, { props: { body: md, repos: [], projectId: 'p1', canEdit: true, saveLabel: 'save' }, global: setup(), attachTo: document.body })
    expect(w.findAll('[data-testid="design-app"]')).toHaveLength(2)
    const row = w.findAll('[data-testid="design-row"]')[0]!
    expect(row.text()).toContain('src/theme.ts:4')
    expect(row.find('[data-testid="design-guess"]').exists()).toBe(true)
    await w.get('[data-testid="design-correct"]').trigger('click')
    await w.get('input[aria-label="primary"]').setValue('#222222')
    await w.get('[data-testid="design-save"]').trigger('click')
    expect(splitDesignDoc((w.emitted('save')![0] as string[])[0]!).design!.apps[0]!.colors[0]!.value).toBe('#222222')
    w.unmount()
  })
})
