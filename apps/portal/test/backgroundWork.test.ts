// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import type { TaskAskHistory } from '@yoda/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { effectScope, nextTick, ref } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import AskAi from '../app/components/task/AskAi.vue'
import { usePollWhile } from '../app/composables/usePollWhile'
import { promptTaken } from '../app/utils/workspace'
import { apiCalls, setApiResponder } from './support/imports'

// 1.117.22: AI work goes on in core when its page is left; the pages pick it up again.

beforeEach(() => {
  vi.useFakeTimers()
  apiCalls.length = 0
})
afterEach(() => {
  vi.useRealTimers()
  setApiResponder(null)
  document.body.innerHTML = ''
})

describe('usePollWhile', () => {
  it('reads while the condition holds, stops when it ends and when the component goes', async () => {
    const on = ref(true)
    const read = vi.fn()
    const scope = effectScope()
    scope.run(() => usePollWhile(() => on.value, read, 1000))
    vi.advanceTimersByTime(2500)
    expect(read).toHaveBeenCalledTimes(2)
    on.value = false
    await nextTick()
    vi.advanceTimersByTime(5000)
    expect(read).toHaveBeenCalledTimes(2)
    on.value = true
    await nextTick()
    vi.advanceTimersByTime(1000)
    expect(read).toHaveBeenCalledTimes(3)
    scope.stop()
    vi.advanceTimersByTime(5000)
    expect(read).toHaveBeenCalledTimes(3)
  })
})

describe('promptTaken', () => {
  const mine = { id: 'm2', authorKind: 'person', authorId: 'me' }
  const known = new Set(['m1'])
  it('is true when only the connection was lost and core has the new prompt', () => {
    expect(promptTaken(undefined, undefined, known, [mine], 'me', 'tmp')).toBe(true)
    expect(promptTaken(undefined, 504, known, [mine], 'me', 'tmp')).toBe(true)
  })
  it('is false for an answer of core, the page\'s own copy, an earlier message or someone else\'s', () => {
    expect(promptTaken('turn_running', 409, known, [mine], 'me', 'tmp')).toBe(false)
    expect(promptTaken(undefined, 500, known, [mine], 'me', 'tmp')).toBe(false)
    expect(promptTaken(undefined, undefined, known, [{ ...mine, id: 'tmp' }, { ...mine, id: 'm1' }, { ...mine, authorId: 'x' }], 'me', 'tmp')).toBe(false)
    expect(promptTaken(undefined, undefined, known, undefined, 'me', 'tmp')).toBe(false)
  })
})

describe('AskAi when the person comes back', () => {
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as never
  const turn = (id: string, question: string) => ({ id, question, answer: [`ตอบ ${question}`], sources: [], handoff: false, steps: [] })
  const history = (o: Partial<TaskAskHistory> = {}): TaskAskHistory => ({ turns: [], running: null, failed: null, left: 20, ...o })
  const mountAsk = async () => {
    const w = mount(AskAi as never, {
      props: { taskId: 't1', context: { workItemId: 'w', projectId: 'p' } },
      global: { plugins: [createVuetify({ components, directives, display: { mobileBreakpoint: 1, thresholds: { sm: 1, md: 2, lg: 3, xl: 4, xxl: 5 } } as never })], stubs: { NuxtLink: true } },
      attachTo: document.body,
    })
    await flushPromises()
    return w
  }
  const box = (w: Awaited<ReturnType<typeof mountAsk>>) => w.get('[data-testid="ask-input"] textarea').element as HTMLTextAreaElement

  it('shows the kept answers and the question still being answered, then its answer', async () => {
    let h = history({ turns: [turn('a', 'ข้อแรก')], running: { question: 'ข้อสอง' } })
    setApiResponder(() => h)
    const w = await mountAsk()
    expect(w.findAll('[data-testid="ask-turn"]')).toHaveLength(1)
    expect(w.find('[data-testid="ask-working"]').exists()).toBe(true)
    expect(box(w).value).toBe('ข้อสอง')
    h = history({ turns: [turn('a', 'ข้อแรก'), turn('b', 'ข้อสอง')] })
    await vi.advanceTimersByTimeAsync(3000)
    await flushPromises()
    expect(w.findAll('[data-testid="ask-turn"]').map((x) => x.text())).toEqual([expect.stringContaining('ข้อแรก'), expect.stringContaining('ตอบ ข้อสอง')])
    expect(w.find('[data-testid="ask-working"]').exists()).toBe(false)
    expect(box(w).value).toBe('')
    // Nothing runs any more: no more reads.
    const n = apiCalls.length
    await vi.advanceTimersByTimeAsync(10_000)
    expect(apiCalls).toHaveLength(n)
    w.unmount()
  })

  it('a lost connection while asking is not an error when core works on; core\'s own refusal is', async () => {
    let post: unknown = new Error('network')
    let h = history()
    setApiResponder((_url, opts) => {
      if ((opts as { method?: string } | undefined)?.method !== 'POST') return h
      h = history({ running: { question: 'ถามต่อ' } })
      throw post
    })
    const w = await mountAsk()
    await w.get('[data-testid="ask-input"] textarea').setValue('ถามต่อ')
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.find('[data-testid="ask-error"]').exists()).toBe(false)
    expect(w.find('[data-testid="ask-working"]').exists()).toBe(true)
    h = history({ failed: { question: 'ถามต่อ', reason: 'budget_exceeded' } })
    await vi.advanceTimersByTimeAsync(3000)
    await flushPromises()
    expect(w.get('[data-testid="ask-error"]').text()).toContain('taskView.ask.error.budget')
    expect(box(w).value).toBe('ถามต่อ')
    post = { data: { reason: 'ask_limit' } }
    await w.get('form').trigger('submit')
    await flushPromises()
    expect(w.get('[data-testid="ask-error"]').text()).toContain('taskView.ask.error.limit')
    w.unmount()
  })
})
