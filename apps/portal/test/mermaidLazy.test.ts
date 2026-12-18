// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import WorkspaceMermaid from '../app/components/workspace/Mermaid.vue'
import { markdownSegments, MARKDOWN_DIAGRAM_TOTAL_CHARS_MAX } from '../app/utils/markdown'
import { oneDiagramAtATime } from '../app/utils/mermaidQueue'

// Security review of #189, L3: a document draws its diagrams when they come near the screen, one at a time, and
// stops at a total size.

const mermaid = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(async (_id: string, code: string) => ({ svg: `<svg xmlns="http://www.w3.org/2000/svg"><text>${code.length}</text></svg>` })),
}))
vi.mock('mermaid', () => ({ default: mermaid }))

let observed: { cb: IntersectionObserverCallback; el: Element; off: boolean }[] = []
class FakeObserver {
  constructor(private cb: IntersectionObserverCallback) {}
  observe(el: Element) {
    observed.push({ cb: this.cb, el, off: false })
  }
  disconnect() {
    for (const o of observed) if (o.cb === this.cb) o.off = true
  }
}
const scrollTo = (i: number) =>
  observed[i]!.cb([{ isIntersecting: true, target: observed[i]!.el } as IntersectionObserverEntry], {} as IntersectionObserver)

const vuetify = createVuetify({ components })
const draw = (props: Record<string, unknown>) => mount(WorkspaceMermaid, { props: { code: 'flowchart TD\n  a --> b', label: 'd', ...props }, global: { plugins: [vuetify] } })

describe('WorkspaceMermaid lazy', () => {
  beforeEach(() => {
    observed = []
    mermaid.render.mockClear()
    vi.stubGlobal('IntersectionObserver', FakeObserver)
  })
  afterEach(() => vi.unstubAllGlobals())

  it('draws a document diagram only once it comes near the screen, and stops watching then', async () => {
    const w = draw({ lazy: true })
    await flushPromises()
    expect(mermaid.render).not.toHaveBeenCalled()
    expect(observed).toHaveLength(1)
    scrollTo(0)
    await flushPromises()
    await vi.waitFor(() => expect(w.find('svg').exists()).toBe(true))
    expect(mermaid.render).toHaveBeenCalledTimes(1)
    expect(observed[0]!.off).toBe(true)
    // Mermaid is told its limits.
    expect(mermaid.initialize).toHaveBeenCalledWith(expect.objectContaining({ securityLevel: 'strict', maxTextSize: 20_000, maxEdges: 500 }))
  })

  it('draws at once in the workspace (not lazy), and never draws code the safety check refuses', async () => {
    const w = draw({})
    await vi.waitFor(() => expect(w.find('svg').exists()).toBe(true))
    expect(observed).toHaveLength(0)
    const bad = draw({ code: 'flowchart TD\n  A-->B; click A href "https://evil.example"' })
    await flushPromises()
    expect(mermaid.render).toHaveBeenCalledTimes(1)
    expect(bad.text()).toContain('workspace.diagram.failed')
  })

  it('skips a diagram that left the page while it waited its turn', async () => {
    const w = draw({ lazy: true })
    await flushPromises()
    let release: (() => void) | undefined
    const blocker = oneDiagramAtATime(() => new Promise<void>((r) => (release = r)))
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    scrollTo(0)
    await flushPromises()
    w.unmount()
    release!()
    await blocker
    await flushPromises()
    expect(mermaid.render).not.toHaveBeenCalled()
  })
})

describe('oneDiagramAtATime', () => {
  it('runs one draw after the other, even when one fails', async () => {
    const order: string[] = []
    const slow = oneDiagramAtATime(async () => {
      order.push('a+')
      await new Promise((r) => setTimeout(r, 5))
      order.push('a-')
      throw new Error('x')
    })
    const next = oneDiagramAtATime(async () => order.push('b'))
    await expect(slow).rejects.toThrow('x')
    await next
    expect(order).toEqual(['a+', 'a-', 'b'])
  })
})

describe('markdownSegments total', () => {
  it('stops drawing once the diagrams of one document reach the total size', () => {
    const body = `flowchart TD\n  ${'a --> b\n  '.repeat(1800)}`.trim()
    const n = Math.floor(MARKDOWN_DIAGRAM_TOTAL_CHARS_MAX / body.length)
    const src = Array.from({ length: n + 2 }, () => '```mermaid\n' + body + '\n```').join('\n\n')
    expect(markdownSegments(src).filter((x) => x.kind === 'mermaid')).toHaveLength(n)
  })
})
