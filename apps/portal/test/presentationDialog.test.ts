// @vitest-environment happy-dom
import type { PresentationOptions, PresentationState } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import PresentationDialog from '../app/components/PresentationDialog.vue'
import { bothDirections, freeRows, quietRows, roughRows, wrapLabels } from '../app/utils/presentationPicture'
import { apiCalls, savedFiles, setApiResponder } from './support/imports'

/** 1.121.0: slides of a workspace version or a task (docs/design/presentation-export.md). */

const draw = vi.hoisted(() => ({ diagram: vi.fn(), screen: vi.fn(), page: vi.fn() }))
vi.mock('../app/utils/presentationPicture', async (real) => ({ ...(await real<object>()), diagramPicture: draw.diagram, screenPicture: draw.screen }))
vi.mock('../app/utils/documentScreen', () => ({ documentScreen: draw.page }))

const ID = '00000000-0000-4000-8000-0000000000e1'
const state = (over: Partial<PresentationState> = {}): PresentationState => ({ id: ID, state: 'ready', step: null, reason: null, fileName: 'นัด (ใหม่) v3', slides: 9, shorten: 'off', missing: 0, createdAt: '', expiresAt: '', ...over })
const options = (over: Partial<PresentationOptions> = {}): PresentationOptions => ({ versionLabel: 'ข้อกำหนด ฉบับ 3', parts: [{ part: 'background', count: 2 }, { part: 'flows', count: 1 }], ai: 'available', ...over }) as PresentationOptions
const PICTURES = [
  { key: 'f1', kind: 'diagram', title: 'ขั้นตอน', caption: '', code: 'flowchart LR', roundId: null },
  { key: 's1', kind: 'screen', title: 'หน้าจอ', caption: '', code: null, roundId: ID },
]
const png = { png: new Blob(['x']), meta: { cuts: [10], font: 16, head: 0 } }

function open(answers: Partial<Record<string, unknown>> = {}) {
  setApiResponder((url, opts) => {
    const key = `${(opts as { method?: string })?.method ?? 'GET'} ${url}`
    const a = key in answers ? answers[key] : { 'GET /workspaces/w/presentation': options(), 'POST /workspaces/w/presentation': { export: state({ state: 'drawing' }), pictures: PICTURES }, [`POST /presentations/${ID}/start`]: state() }[key]
    if (a instanceof Error) throw a
    return a
  })
  const AppDialog = defineComponent({ setup: (_, { slots }) => () => h('div', [slots.default?.(), slots.actions?.()]) })
  return mount(PresentationDialog as never, { props: { modelValue: true, path: '/workspaces/w', n: 3 }, global: { plugins: [createVuetify({ components, directives })], stubs: { AppDialog } }, attachTo: document.body })
}
const sent = (method: string) => apiCalls.filter((c) => ((c.opts as { method?: string })?.method ?? 'GET') === method)
const make = async (w: ReturnType<typeof open>) => {
  await flushPromises()
  await w.get('[data-testid="presentation-make"]').trigger('click')
  await flushPromises()
}

beforeEach(() => {
  apiCalls.length = 0
  savedFiles.length = 0
  draw.diagram.mockReset().mockResolvedValue(png)
  draw.screen.mockReset().mockResolvedValue(png)
  draw.page.mockReset().mockResolvedValue('data:image/png;base64,AA==')
})
afterEach(() => {
  setApiResponder(null)
  document.body.innerHTML = ''
})

describe('the slides dialog', () => {
  it('starts nothing by itself: it asks what the version on screen holds, and waits for the person', async () => {
    const w = open()
    await flushPromises()
    expect(apiCalls).toEqual([{ url: '/workspaces/w/presentation', opts: { query: { n: 3 } } }])
    expect(w.get('[data-testid="presentation-version"]').text()).toContain('ข้อกำหนด ฉบับ 3')
    expect(w.findAll('[data-testid^="presentation-part-"]')).toHaveLength(2)
  })

  it('sends the chosen parts and each picture, then saves the file', async () => {
    const w = open()
    await flushPromises()
    await w.get('[data-testid="presentation-part-background"] input').setValue(false)
    await make(w)
    expect(sent('POST')[0]!.opts).toMatchObject({ body: { parts: ['flows'], shorten: false, n: 3 } })
    expect(sent('PUT').map((c) => c.url)).toEqual([`/presentations/${ID}/pictures/f1`, `/presentations/${ID}/pictures/s1`])
    expect(draw.page.mock.calls[0]![2]).toBe(1100)
    expect(savedFiles).toEqual([{ path: `/presentations/${ID}/file`, name: 'นัด-ใหม่-v3.pptx' }])
    expect(w.get('[data-testid="presentation-ready"]').text()).toContain('presentation.ready(n=9)')
  })

  it('still makes the file when one picture cannot be drawn, and says so', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    draw.diagram.mockRejectedValue(new Error('unsafe diagram'))
    const w = open({ [`POST /presentations/${ID}/start`]: state({ missing: 1 }) })
    await make(w)
    expect(sent('PUT').map((c) => c.url)).toEqual([`/presentations/${ID}/pictures/s1`])
    expect(w.get('[data-testid="presentation-ready"]').text()).toContain('presentation.missing(n=1)')
  })

  it('gives the reason of a failure, and the person can try again', async () => {
    const w = open({ [`POST /presentations/${ID}/start`]: state({ state: 'failed', reason: 'timeout' }) })
    await make(w)
    expect(w.get('[data-testid="presentation-error"]').text()).toBe('presentation.error.timeout')
    expect(savedFiles).toEqual([])
    expect(w.find('[data-testid="presentation-make"]').exists()).toBe(true)
    const busy = open({ 'POST /workspaces/w/presentation': Object.assign(new Error('x'), { statusCode: 429 }) })
    await make(busy)
    expect(busy.get('[data-testid="presentation-error"]').text()).toBe('presentation.error.busy')
  })

  it('works without AI, says why, and never offers it to a requester', async () => {
    const off = open({ 'GET /workspaces/w/presentation': options({ ai: 'no_ai' }) })
    await flushPromises()
    expect(off.get('[data-testid="presentation-shorten"] input').attributes('disabled')).toBeDefined()
    expect(off.text()).toContain('presentation.noAi.no_ai')
    expect(off.get('[data-testid="presentation-make"]').attributes('disabled')).toBeUndefined()
    const requester = open({ 'GET /workspaces/w/presentation': options({ ai: 'requester' }) })
    await flushPromises()
    expect(requester.find('[data-testid="presentation-shorten"]').exists()).toBe(false)
  })

  it('can still be made when there is almost nothing to show', async () => {
    const w = open({ 'GET /workspaces/w/presentation': options({ parts: [] }) })
    await flushPromises()
    expect(w.find('[data-testid="presentation-empty"]').exists()).toBe(true)
    expect(w.get('[data-testid="presentation-make"]').attributes('disabled')).toBeUndefined()
  })

  it('stops when it is closed', async () => {
    let done = (_: unknown) => {}
    draw.diagram.mockReturnValue(new Promise((r) => (done = r)))
    const w = open()
    await make(w)
    await w.get('[data-testid="presentation-close"]').trigger('click')
    done(png)
    await flushPromises()
    expect(w.emitted('update:modelValue')).toEqual([[false]])
    expect(sent('POST').map((c) => c.url)).toEqual(['/workspaces/w/presentation'])
    expect(savedFiles).toEqual([])
  })
})

describe('where a tall picture may be cut', () => {
  it('between boxes that leave room, never through one', () => {
    expect(freeRows([{ top: 0, bottom: 40 }, { top: 60, bottom: 100 }, { top: 90, bottom: 130 }, { top: 134, bottom: 180 }], 200)).toEqual([50])
  })
  it('rather through one line of a flow than through the branches of a decision', () => {
    expect(roughRows([50, 150, 250], [{ top: 40, bottom: 60 }, { top: 140, bottom: 160 }, { top: 140, bottom: 260 }])).toEqual([150])
  })
  it('a flow and a state diagram are drawn in both directions', () => {
    expect(bothDirections('flowchart TD\n  a --> b')).toEqual(['flowchart TD\n  a --> b', 'flowchart LR\n  a --> b'])
    expect(bothDirections('stateDiagram-v2\n  a --> b')[1]).toBe('stateDiagram-v2\n  direction LR\n  a --> b')
    expect(bothDirections('flowchart LR\n  subgraph s["x"]\n  end')).toHaveLength(1)
    expect(bothDirections('sequenceDiagram\n  a->>b: x')).toHaveLength(1)
  })
  it('breaks a label between words, Thai too, and never inside a code', () => {
    const wrap = (s: string, n: number) => wrapLabels(`flowchart TD\n  a["${s}"]`, n, (x) => x.length).split('"')[1]!.split('<br/>')
    expect(wrap('บันทึกนัดใหม่และส่ง SMS', 14)).toEqual(['บันทึกนัดใหม่', 'และส่ง SMS'])
    expect(wrap('เว็บผู้ป่วย (OPD Portal)', 14)).toEqual(['เว็บผู้ป่วย', '(OPD Portal)'])
    expect(wrap('one two#45;three', 8)).toEqual(['one two#45;', 'three'])
    expect(wrapLabels('flowchart LR\n  subgraph sys["a b c d"]', 2, (x) => x.length)).toContain('"a b c d"')
  })
  it('where rows of pixels repeat', () => {
    const w = 4
    const rows = Array.from({ length: 60 }, (_, y) => (y < 20 || y >= 40 ? Array.from({ length: w }, (_, x) => y * 10 + x) : Array(w).fill(7)))
    expect(quietRows(new Uint32Array(rows.flat()), w, 60)).toEqual([31])
  })
})
