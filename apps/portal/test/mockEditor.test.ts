// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { MOCK_HTML_MAX_BYTES, MOCK_GLOBAL_ATTRS, MOCK_SVG_ATTRS, MOCK_TAG_ATTRS, MOCK_TAGS, mockFrameDocument } from '@yoda/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { defineComponent, h } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import ScreenEditor from '../app/components/workspace/ScreenEditor.vue'
import {
  dropAt,
  duplicate,
  duplicateFits,
  elAt,
  fits,
  hitAt,
  insertBlock,
  makeBlock,
  moveTo,
  outline,
  PALETTE,
  pageBytes,
  pageOfDoc,
  parsePage,
  removeEl,
  serialize,
  setAttr,
  setSize,
  setText,
  step,
  type LayoutEl,
  type PaletteWords,
} from '../app/utils/mockEditor'
import { handErrorKey } from '../app/utils/workspace'

// The hand editor of the mock screens (1.96.0): edits of an inert copy of the page, the frame's layout, the editor.

const WORDS: PaletteWords = { heading: 'H', text: 'T', label: 'L', placeholder: 'P', option: 'O', checkbox: 'C', button: 'B', column: 'Col', cell: 'c', item: 'I', image: 'Img', card: 'Card' }
const PAGE = { head: '<style>h1{color:#0B2545}</style>', body: '<main><h1>นัดของฉัน</h1><div class="card"><p>วันที่</p><button data-goto="S-2">เลื่อน</button></div><p>ท้าย</p></main>' }
const doc = () => parsePage(PAGE)
const order = (d: Document, path = '0') => Array.from(elAt(d, path)!.children).map((c) => c.localName)

describe('the page copy the editor works on', () => {
  it('reads the page out of the frame document core wraps, and builds the same element paths as the frame', () => {
    const wrapped = mockFrameDocument(PAGE, { csp: "default-src 'none'" })
    expect(pageOfDoc(wrapped)).toEqual(PAGE)
    expect(pageOfDoc('<html></html>')).toBeNull()
    const d = doc()
    expect(elAt(d, '0.1.1')!.textContent).toBe('เลื่อน')
    expect(outline(d).map((i) => i.path)).toEqual(['0', '0.0', '0.1', '0.1.0', '0.1.1', '0.2'])
  })

  it('drops what the frame never builds (so a path names the same element in both)', () => {
    const d = parsePage({ head: '<title>x</title><style>p{}</style>', body: '<script>alert(1)</script><title>t</title><p>a</p><iframe></iframe><p>b</p>' })
    expect(serialize(d)).toEqual({ head: '<style>p{}</style>', body: '<p>a</p><p>b</p>' })
  })
})

describe('edits', () => {
  it("1.119.0: on a page in Yoda's look every new block is made of the kit's classes, with no look of its own", () => {
    for (const kind of PALETTE) {
      const d = doc()
      const at = insertBlock(d, kind, WORDS, null, true)!
      expect(elAt(d, at)!.outerHTML, kind).not.toContain('style=')
    }
    expect(makeBlock(doc(), 'button', WORDS, true).className).toBe('y-btn is-primary')
    expect(makeBlock(doc(), 'button', WORDS).getAttribute('style')).toContain('background')
  })

  it('moves an element before, after or into another, never into itself', () => {
    const d = doc()
    expect(moveTo(d, '0.2', { path: '0.0', where: 'before' })).toBe('0.0')
    expect(order(d)).toEqual(['p', 'h1', 'div'])
    expect(moveTo(d, '0.0', { path: '0.2', where: 'inside' })).toBe('0.1.2')
    expect(order(d, '0.1')).toEqual(['p', 'button', 'p'])
    expect(moveTo(d, '0.1', { path: '0.1.0', where: 'after' })).toBeNull()
    // Only a holder takes an element inside it.
    expect(moveTo(d, '0.0', { path: '0.1.1', where: 'inside' })).toBeNull()
  })

  it('moves with the keyboard: up, down, out of its parent and into the element above', () => {
    const d = doc()
    expect(step(d, '0.0', 'up')).toBeNull()
    expect(step(d, '0.0', 'down')).toBe('0.1')
    expect(order(d)).toEqual(['div', 'h1', 'p'])
    expect(step(d, '0.0.1', 'out')).toBe('0.1')
    expect(order(d)).toEqual(['div', 'button', 'h1', 'p'])
    expect(step(d, '0.1', 'in')).toBe('0.0.1')
    expect(step(d, '0', 'out')).toBeNull()
  })

  it('removes and duplicates, and selects what follows', () => {
    const d = doc()
    expect(removeEl(d, '0.1')).toBe('0.1')
    expect(order(d)).toEqual(['h1', 'p'])
    expect(duplicate(d, '0.0')).toBe('0.1')
    expect(order(d)).toEqual(['h1', 'h1', 'p'])
  })

  it('#190 L3: never duplicates past the size core keeps, so copies of copies cannot blow up the page', () => {
    const d = doc()
    let copies = 0
    // Duplicating the block that holds every earlier copy doubles the page each time: it stops below the cap.
    while (duplicateFits(d, '0')) {
      const before = pageBytes(d)
      expect(duplicate(d, '0')).toBe('1')
      elAt(d, '0')!.append(elAt(d, '1')!)
      expect(pageBytes(d)).toBeGreaterThan(before)
      copies++
      expect(copies).toBeLessThan(40)
    }
    expect(copies).toBeGreaterThan(5)
    expect(fits(d)).toBe(true)
    const at = pageBytes(d)
    expect(duplicate(d, '0')).toBeNull()
    expect(pageBytes(d)).toBe(at)
    expect(at).toBeLessThanOrEqual(MOCK_HTML_MAX_BYTES)
  })

  it('sets text as text only, and only the attributes it knows, checked', () => {
    const d = doc()
    expect(setText(d, '0.0', '<img src=x onerror=alert(1)>')).toBe(true)
    expect(serialize(d).body).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(setText(d, '0.1', 'x')).toBe(false) // it holds elements
    expect(setAttr(d, '0.1.1', 'data-goto', 'javascript:alert(1)')).toBe(true)
    expect(elAt(d, '0.1.1')!.hasAttribute('data-goto')).toBe(false)
    expect(setAttr(d, '0.1.1', 'data-goto', 's-3')).toBe(true)
    expect(elAt(d, '0.1.1')!.getAttribute('data-goto')).toBe('S-3')
    expect(setAttr(d, '0.0', 'placeholder', 'x')).toBe(false)
    expect(setAttr(d, '0.0', 'onclick' as never, 'alert(1)')).toBe(false)
    expect(setAttr(d, '0.0', 'data-state', 'List <b>"x"')).toBe(true)
    expect(elAt(d, '0.0')!.getAttribute('data-state')).toBe('list bx')
  })

  it('sizes in pixels within limits, never wider than the screen, and back to the page own size', () => {
    const d = doc()
    expect(setSize(d, '0.1', { width: 99999, height: 2 })).toBe(true)
    const style = elAt(d, '0.1')!.getAttribute('style')!
    expect(style).toContain('width: 4000px')
    expect(style).toContain('max-width: 100%')
    expect(style).toContain('height: 8px')
    setSize(d, '0.1', { width: null, height: null })
    expect(elAt(d, '0.1')!.hasAttribute('style')).toBe(false)
  })

  it('makes palette blocks only of what the sanitizer keeps (no markup parsed, no address, no handler)', () => {
    const d = doc()
    const tags = new Set(MOCK_TAGS)
    const svgAttrs = new Set(MOCK_SVG_ATTRS)
    for (const kind of PALETTE) {
      const block = makeBlock(d, kind, WORDS)
      for (const el of [block, ...Array.from(block.querySelectorAll('*'))]) {
        const tag = el.localName.toLowerCase()
        expect(tags.has(tag), `${kind}: <${tag}>`).toBe(true)
        const svg = el.namespaceURI === 'http://www.w3.org/2000/svg'
        for (const a of Array.from(el.attributes)) {
          const ok = MOCK_GLOBAL_ATTRS.includes(a.name) || /^aria-/.test(a.name) || (svg ? svgAttrs.has(a.name.toLowerCase()) : (MOCK_TAG_ATTRS[tag] ?? []).includes(a.name))
          expect(ok, `${kind}: <${tag} ${a.name}>`).toBe(true)
          expect(a.value).not.toMatch(/url\(|https?:|javascript:/i)
        }
      }
    }
    // A block goes after the selected element, inside a holder it was dropped in, or at the end of the main part.
    expect(insertBlock(d, 'button', WORDS, { path: '0.0', where: 'after' })).toBe('0.1')
    expect(insertBlock(d, 'text', WORDS, { path: '0.2', where: 'inside' })).toBe('0.2.2')
    expect(insertBlock(d, 'divider', WORDS, null)).toBe('0.4')
  })
})

describe('the frame layout: what is under the pointer and where a drag drops', () => {
  const L: LayoutEl[] = [
    { p: '0', t: 'main', x: 0, y: 0, w: 400, h: 300 },
    { p: '0.0', t: 'h1', x: 0, y: 0, w: 400, h: 40 },
    { p: '0.1', t: 'div', x: 0, y: 40, w: 400, h: 200 },
    { p: '0.1.0', t: 'p', x: 0, y: 40, w: 200, h: 40 },
    { p: '0.1.1', t: 'button', x: 200, y: 40, w: 100, h: 40 },
  ]
  const holds = (p: string) => p === '0' || p === '0.1'
  it('picks the smallest element under the point', () => {
    expect(hitAt(L, 10, 10)?.p).toBe('0.0')
    expect(hitAt(L, 250, 60)?.p).toBe('0.1.1')
    expect(hitAt(L, 350, 200)?.p).toBe('0.1')
    expect(hitAt(L, 999, 999)).toBeNull()
  })
  it('drops above or below, across in a row, inside a holder in its middle, never on the dragged element', () => {
    expect(dropAt(L, 10, 5, null, holds)).toMatchObject({ path: '0.0', where: 'before' })
    expect(dropAt(L, 10, 35, null, holds)).toMatchObject({ path: '0.0', where: 'after' })
    expect(dropAt(L, 290, 60, null, holds)).toMatchObject({ path: '0.1.1', where: 'after', row: true })
    expect(dropAt(L, 350, 150, null, holds)).toMatchObject({ path: '0.1', where: 'inside' })
    expect(dropAt(L, 250, 60, '0.1.1', holds)).toMatchObject({ path: '0.1' })
  })
})

describe('the editor', () => {
  // The frame is stood in for: the editor's layer (its overlay slot) at scale 1, and the layout it would report.
  const Frame = defineComponent({
    props: ['doc', 'page', 'editing', 'state', 'device', 'pins', 'pinMode', 'title'],
    emits: ['layout'],
    setup: (_p, { slots }) => () => h('div', { class: 'frame-stub' }, slots.overlay?.({ scale: 1, width: 1280, height: 720 })),
  })
  const Dialog = defineComponent({ props: ['modelValue'], setup: (p, { slots }) => () => (p.modelValue ? h('div', { class: 'dialog-stub' }, [slots.default?.(), slots.actions?.()]) : null) })
  const wrapped = mockFrameDocument(PAGE, { csp: "default-src 'none'" })
  const mountIt = () =>
    mount(ScreenEditor as never, {
      props: { doc: wrapped, device: 'desktop', state: null, states: [{ id: 'list', label: 'มีนัด' }], screens: [{ id: 'S-2', title: 'เลื่อนนัด' }], title: 'S-1', busy: false, error: '' },
      global: { plugins: [createVuetify({ components, directives })], components: { WorkspaceMockFrame: Frame, AppDialog: Dialog } },
      attachTo: document.body,
    })
  afterEach(() => {
    document.body.innerHTML = ''
  })
  const saved = (w: ReturnType<typeof mountIt>) => (w.emitted('save')?.at(-1)?.[0] as string) ?? ''

  it('adds a palette block, edits it from the keyboard, undoes, and saves the whole page', async () => {
    const w = mountIt()
    expect(w.get('[data-testid="ws-hand-save"]').attributes('disabled')).toBeDefined()
    await w.get('[data-testid="ws-hand-add-button"]').trigger('click')
    expect(w.get('[data-testid="ws-hand-props"]').text()).toContain('workspace.handEdit.tag.button')
    expect(w.emitted('dirty')?.at(-1)).toEqual([true])
    // Nothing was selected: the button went to the end of the main part, and is selected. Moved up from the keyboard
    // (above the last line), then its text changed.
    const list = w.get('[data-testid="ws-hand-outline"]')
    await list.trigger('keydown', { key: 'ArrowUp', altKey: true })
    await w.get('[data-testid="ws-hand-text"] textarea').setValue('บันทึก')
    await w.get('[data-testid="ws-hand-save"]').trigger('click')
    let html = saved(w)
    expect(html).toMatch(/^<!doctype html><html><head><style>/)
    expect(html).toMatch(/<\/div><button [^>]*type="button"[^>]*>บันทึก<\/button><p>ท้าย<\/p><\/main>/)
    // Delete, then undo it.
    await list.trigger('keydown', { key: 'Delete' })
    await w.get('[data-testid="ws-hand-save"]').trigger('click')
    expect(saved(w)).not.toContain('บันทึก')
    await list.trigger('keydown', { key: 'z', ctrlKey: true })
    await w.get('[data-testid="ws-hand-save"]').trigger('click')
    html = saved(w)
    expect(html).toContain('บันทึก')
  })

  it('moves an element by dragging it on the page, as the keyboard does', async () => {
    const w = mountIt()
    const frame = w.findComponent(Frame)
    frame.vm.$emit('layout', [
      { p: '0', t: 'main', x: 0, y: 0, w: 400, h: 300 },
      { p: '0.0', t: 'h1', x: 0, y: 0, w: 400, h: 40 },
      { p: '0.1', t: 'div', x: 0, y: 40, w: 400, h: 100 },
      { p: '0.2', t: 'p', x: 0, y: 260, w: 400, h: 40 },
    ])
    await flushPromises()
    const canvas = w.get('[data-testid="ws-hand-canvas"]')
    const el = canvas.element as HTMLElement
    el.getBoundingClientRect = () => ({ left: 0, top: 0, right: 1280, bottom: 720, width: 1280, height: 720, x: 0, y: 0, toJSON: () => ({}) })
    Object.defineProperty(el, 'offsetWidth', { value: 1280 })
    await canvas.trigger('pointerdown', { button: 0, clientX: 10, clientY: 10, pointerId: 1 })
    expect(w.find('[data-testid="ws-hand-selection"]').exists()).toBe(true)
    await canvas.trigger('pointermove', { clientX: 10, clientY: 200, pointerId: 1 })
    await canvas.trigger('pointermove', { clientX: 10, clientY: 290, pointerId: 1 })
    await canvas.trigger('pointerup', { clientX: 10, clientY: 290, pointerId: 1 })
    await w.get('[data-testid="ws-hand-save"]').trigger('click')
    expect(saved(w)).toMatch(/<p>ท้าย<\/p><h1>นัดของฉัน<\/h1><\/main>/)
  })

  it('asks before throwing changes away, and turns saving off when a newer page arrived', async () => {
    const w = mountIt()
    await w.get('[data-testid="ws-hand-add-divider"]').trigger('click')
    await w.get('[data-testid="ws-hand-cancel"]').trigger('click')
    expect(w.emitted('cancel')).toBeUndefined()
    await w.get('[data-testid="ws-hand-discard-yes"]').trigger('click')
    expect(w.emitted('cancel')).toHaveLength(1)
    await w.setProps({ stale: true } as never)
    expect(w.find('[data-testid="ws-hand-stale"]').exists()).toBe(true)
    expect(w.get('[data-testid="ws-hand-save"]').attributes('disabled')).toBeDefined()
  })
})

describe('what a refused save says', () => {
  it('names the page moving on, the AI at work, and the limits', () => {
    expect(handErrorKey('screen_changed')).toBe('workspace.handEdit.error.changed')
    expect(handErrorKey('screen_busy')).toBe('workspace.handEdit.error.busy')
    expect(handErrorKey('changed_since')).toBe('workspace.handEdit.error.modelChanged')
    expect(handErrorKey('mock_too_complex')).toBe('workspace.handEdit.error.tooLarge')
    expect(handErrorKey('rate_limited', 429)).toBe('workspace.error.tooFast')
    expect(handErrorKey('hand_saving', 429)).toBe('workspace.handEdit.error.later')
  })
})
