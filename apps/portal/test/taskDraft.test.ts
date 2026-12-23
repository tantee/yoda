// @vitest-environment happy-dom
import type { TaskDraftInput } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { onBeforeUnmount, ref } from 'vue'
import { useTaskDraft } from '../app/composables/useTaskDraft'

/** 1.117.11: autosave beside results that replace the draft from outside. */

type Body = TaskDraftInput & { basis: string | null }
let state: TaskDraftInput
let puts: Body[]
let onPut: (b: Body) => Promise<unknown>
let appliedId: string | null

function setup() {
  let draft!: ReturnType<typeof useTaskDraft>
  const w = mount({ setup: () => ((draft = useTaskDraft('t1', () => state)), () => null) })
  return { w, draft }
}
const typed = (text: string): TaskDraftInput => ({ data: null, text, checks: [] })

beforeEach(() => {
  vi.useFakeTimers()
  puts = []
  appliedId = 'a1'
  onPut = async () => ({ draft: { updatedAt: 'now' } })
  vi.stubGlobal('ref', ref)
  vi.stubGlobal('onBeforeUnmount', onBeforeUnmount)
  vi.stubGlobal('useApi', () => async (_url: string, o?: { body?: Body }) => {
    if (!o) return { draft: { ...typed('saved'), updatedAt: 'then', appliedId } }
    puts.push(o.body!)
    return onPut(o.body!)
  })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('useTaskDraft', () => {
  it('sends the draft it started from, and stops when another one took its place, until the page loads that', async () => {
    const { draft } = setup()
    await draft.load()
    state = typed('one')
    onPut = async () => {
      throw { data: { reason: 'draft_changed' } }
    }
    draft.schedule()
    await vi.advanceTimersByTimeAsync(1000)
    expect(puts).toMatchObject([{ text: 'one', basis: 'a1' }])
    expect(draft.stale.value).toBe(true)
    expect(await draft.flush()).toBe(false)
    state = typed('two')
    draft.schedule()
    await vi.advanceTimersByTimeAsync(1000)
    expect(puts).toHaveLength(1)

    appliedId = 'a2'
    onPut = async () => ({ draft: { updatedAt: 'now' } })
    draft.reset()
    await draft.load()
    expect(draft.stale.value).toBe(false)
    draft.schedule()
    expect(await draft.flush()).toBe(true)
    expect(puts.at(-1)).toMatchObject({ text: 'two', basis: 'a2' })
  })

  it('flush waits for a save under way; what was queued before the page starts over is not sent', async () => {
    const { draft } = setup()
    await draft.load()
    let done!: () => void
    onPut = () => new Promise((r) => (done = () => r({ draft: { updatedAt: 'now' } })))
    state = typed('one')
    draft.schedule()
    await vi.advanceTimersByTimeAsync(1000)
    let flushed = false
    void draft.flush().then(() => (flushed = true))
    await flushPromises()
    expect(flushed).toBe(false)
    state = typed('two')
    draft.schedule()
    await vi.advanceTimersByTimeAsync(1000)
    draft.reset()
    done()
    await flushPromises()
    expect(flushed).toBe(true)
    expect(puts.map((p) => p.text)).toEqual(['one'])
  })
})
