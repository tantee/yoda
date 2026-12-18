// @vitest-environment happy-dom
import type { AgentArtifact, ArtifactComment } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import MockupViewer from '../app/components/agent/MockupViewer.vue'
import { mockupScreens } from '../app/utils/mockups'

// The UI mockup viewer (1.100.1) mounted: the toolbar, ← / → through the screens, the device toggle, the comments
// panel that folds away, the original (PNG only) and the prototype link.

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never
;(globalThis as { visualViewport?: unknown }).visualViewport ??= Object.assign(new EventTarget(), { width: 1280, height: 800, scale: 1, offsetLeft: 0, offsetTop: 0 })

const file = (n: number, fileName: string, format: AgentArtifact['format'] = 'png'): AgentArtifact =>
  ({ id: `00000000-0000-4000-8000-00000000000${n}`, title: `T ${fileName}`, fileName, format, contentType: 'image/png', sizeBytes: 1, draft: true, previewId: null, createdAt: '' }) as AgentArtifact
const A = [file(1, 'list-desktop.png'), file(2, 'list-phone.png'), file(3, 'form-desktop.png'), file(4, 'chart.svg', 'svg')]
const screens = mockupScreens(A)
const urls = Object.fromEntries(A.map((a) => [a.id, `blob:test/${a.id}`]))
const comment: ArtifactComment = { id: '00000000-0000-4000-8000-000000000099', agentTaskId: A[0]!.id, attachmentId: A[0]!.id, authorId: 'me', authorName: 'Som', body: 'Move the button', addressedBy: null, createdAt: '' }

const mounted: { unmount: () => void }[] = []
afterEach(() => {
  mounted.splice(0).forEach((w) => w.unmount())
  document.body.innerHTML = ''
  window.localStorage.clear()
})

function mountViewer(open: string, extra: Record<string, unknown> = {}) {
  const shown: (string | null)[] = []
  const w = mount(MockupViewer, {
    attachTo: document.body,
    props: {
      modelValue: open,
      screens,
      urls,
      comments: [comment],
      canComment: true,
      busy: false,
      meId: 'me',
      prototypeBase: '/agent-tasks/t1/prototype',
      'onUpdate:modelValue': (v: string | null) => {
        shown.push(v)
        void w.setProps({ modelValue: v })
      },
      ...extra,
    },
    global: { plugins: [createVuetify({ components, directives })] },
  })
  mounted.push(w)
  return { w, shown }
}
const q = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
const key = async (k: string, target: EventTarget = window) => {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }))
  await flushPromises()
}

describe('mockup viewer (mounted)', () => {
  it('shows the screen, its place, the zoom tools, the comments, and the original and prototype links', async () => {
    mountViewer(A[0]!.id)
    await flushPromises()
    expect(q('mockup-viewer')).not.toBeNull()
    expect(q('mockup-viewer-count')!.textContent).toContain('agentTasks.mockup.viewer.count(n=1,of=3)')
    expect(q('mockup-viewer-image')!.getAttribute('src')).toBe(urls[A[0]!.id])
    for (const id of ['mockup-viewer-zoom-in', 'mockup-viewer-zoom-out', 'mockup-viewer-fit', 'mockup-viewer-actual', 'mockup-viewer-desktop', 'mockup-viewer-phone']) expect(q(id), id).not.toBeNull()
    expect(q('mockup-viewer-panel')!.textContent).toContain('Move the button')
    expect(q('mockup-viewer-original')!.getAttribute('href')).toBe(urls[A[0]!.id])
    expect(q('mockup-viewer-original')!.getAttribute('target')).toBe('_blank')
    expect(q('mockup-viewer-prototype')!.getAttribute('href')).toBe('/agent-tasks/t1/prototype?screen=list&device=desktop')
  })

  it('← / → walk the screens on the same device and wrap; the toggle switches device; typing in the comment box does not', async () => {
    const { shown } = mountViewer(A[1]!.id)
    await flushPromises()
    await key('ArrowRight')
    // The form screen has no phone picture: its desktop one.
    expect(shown.at(-1)).toBe(A[2]!.id)
    await key('ArrowRight')
    expect(shown.at(-1)).toBe(A[3]!.id)
    await key('ArrowLeft')
    expect(shown.at(-1)).toBe(A[2]!.id)
    await key('ArrowLeft')
    expect(shown.at(-1)).toBe(A[0]!.id)
    q('mockup-viewer-phone')!.click()
    await flushPromises()
    expect(shown.at(-1)).toBe(A[1]!.id)
    const n = shown.length
    const box = document.querySelector<HTMLTextAreaElement>('[data-testid="mockup-comment-input"] textarea')!
    await key('ArrowRight', box)
    expect(shown.length).toBe(n)
  })

  it('an SVG has no "open original" (never an SVG at the portal address); no prototype link without a prototype', async () => {
    mountViewer(A[3]!.id, { prototypeBase: null })
    await flushPromises()
    expect(q('mockup-viewer-original')).toBeNull()
    expect(q('mockup-viewer-prototype')).toBeNull()
  })

  it('the comments panel folds away and stays folded on this browser; + and 0 set the zoom', async () => {
    mountViewer(A[0]!.id)
    await flushPromises()
    q('mockup-viewer-comments-toggle')!.click()
    await flushPromises()
    expect(q('mockup-viewer-panel')).toBeNull()
    expect(window.localStorage.getItem('yoda.mockupViewer.comments')).toBe('closed')
    await key('0')
    expect(q('mockup-viewer-zoom')!.textContent).toBe('100%')
    await key('+')
    expect(q('mockup-viewer-zoom')!.textContent).toBe('125%')
    await key('-')
    await key('-')
    expect(q('mockup-viewer-zoom')!.textContent).toBe('80%')
  })

  it('the close button closes it', async () => {
    const { shown } = mountViewer(A[0]!.id)
    await flushPromises()
    q('mockup-viewer-close')!.click()
    await flushPromises()
    expect(shown.at(-1)).toBeNull()
  })
})
