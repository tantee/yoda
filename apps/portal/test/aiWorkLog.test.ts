// @vitest-environment happy-dom
import type { LiveEvent, StepRunView } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import AiWorkLog from '../app/components/AiWorkLog.vue'
import { useI18n } from './support/imports'

/** 1.63.0, agentic steps: the work log on a task page (live progress, the notes, waiting for a runner, stop). */

const RUN = '11111111-1111-4111-8111-111111111111'
const TASK = '22222222-2222-4222-8222-222222222222'

const view = (o: Partial<StepRunView> = {}): StepRunView => ({
  id: RUN,
  kind: 'draft',
  state: 'done',
  fallback: null,
  plan: [{ text: 'ค้นความรู้', status: 'done' }],
  steps: [{ kind: 'knowledge', label: 'ค้น knowledge: HbA1c', status: 'done' }],
  reasoning: null,
  question: null,
  check: [],
  unfinished: [],
  stats: { steps: 4, toolCalls: 2, rounds: 2, inputTokens: 4000, outputTokens: 2000, ms: 9000, model: 'claude-opus-5-5', stop: 'answered' },
  runnerTaskIds: [],
  waitingFor: null,
  trimmed: false,
  startedAt: '2026-12-08T01:00:00.000Z',
  endedAt: '2026-12-08T01:01:00.000Z',
  ...o,
})

let onLive: ((e: LiveEvent) => void) | null = null
function stub(handler: (url: string, opts?: { method?: string }) => unknown) {
  const api = vi.fn(async (url: string, opts?: { method?: string }) => handler(url, opts))
  vi.stubGlobal('useApi', () => api)
  vi.stubGlobal('useLiveEvents', (fn: (e: LiveEvent) => void) => {
    onLive = fn
  })
  vi.stubGlobal('errorKey', () => 'errors.generic')
  for (const [k, v] of Object.entries({ ref, computed, watch, onMounted, onBeforeUnmount, useI18n })) vi.stubGlobal(k, v)
  return api
}

const mountIt = (props: Record<string, unknown>) =>
  mount(AiWorkLog as never, {
    props,
    global: { plugins: [createVuetify({ components, directives })], stubs: { ChatThinkingPanel: { props: ['plan', 'steps', 'live'], template: '<div data-testid="thinking" :data-live="!!live">{{ steps.length }}</div>' } } },
    attachTo: document.body,
  })

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
  onLive = null
})

describe('AiWorkLog', () => {
  it('shows nothing for a task without a run', async () => {
    stub(() => null)
    const w = mountIt({ taskId: TASK })
    await flushPromises()
    expect(w.find('[data-testid="ai-work-log"]').exists()).toBe(false)
  })

  it('shows a finished run with its question, what still fails the check and what is unfinished', async () => {
    const api = stub(() => view({ question: { text: 'กี่เดือน?', choices: ['6', '12'] }, check: ['Add Assumptions'], unfinished: ['AI ทำไม่เสร็จ'] }))
    const w = mountIt({ taskId: TASK })
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`/tasks/${TASK}/step-run`)
    expect(w.get('[data-testid="work-log-state"]').text()).toBe('stepLog.state.done')
    expect(w.get('[data-testid="work-log-question"]').text()).toContain('กี่เดือน? (6 / 12)')
    expect(w.get('[data-testid="work-log-check"]').text()).toContain('Add Assumptions')
    expect(w.get('[data-testid="work-log-unfinished"]').text()).toContain('AI ทำไม่เสร็จ')
    expect(w.find('[data-testid="work-log-stop"]').exists()).toBe(false)
  })

  it('says why a draft took the quick path; a trimmed log keeps only its numbers', async () => {
    stub(() => view({ state: 'fell_back', fallback: 'budget_low', plan: [], steps: [] }))
    const w = mountIt({ discussionId: TASK })
    await flushPromises()
    expect(w.get('[data-testid="work-log-fallback"]').text()).toBe('stepLog.fallback.budget_low')
    expect(w.find('[data-testid="thinking"]').exists()).toBe(false)
    stub(() => view({ trimmed: true, plan: [], steps: [] }))
    const t = mountIt({ taskId: TASK })
    await flushPromises()
    expect(t.find('[data-testid="work-log-trimmed"]').exists()).toBe(true)
  })

  it('follows live progress for its own task only, and reloads when the run ends', async () => {
    let stored: StepRunView = view({ state: 'running', endedAt: null, steps: [] })
    const api = stub(() => stored)
    const w = mountIt({ taskId: TASK, canStop: true })
    await flushPromises()
    const progress = (taskId: string, state: StepRunView['state'], n: number) =>
      onLive!({ type: 'ai_step.progress', projectId: null, workItemId: null, taskId: null, payload: { runId: RUN, kind: 'draft', taskId, discussionId: null, state, phase: 'working', plan: [], steps: Array.from({ length: n }, () => ({ kind: 'knowledge', label: 'x', status: 'done' })), reasoning: null, startedAt: '2026-12-08T01:00:00.000Z' } } as never)
    progress('33333333-3333-4333-8333-333333333333', 'running', 5)
    await flushPromises()
    expect(w.get('[data-testid="thinking"]').text()).toBe('0')
    progress(TASK, 'running', 3)
    await flushPromises()
    expect(w.get('[data-testid="thinking"]').text()).toBe('3')
    expect(w.get('[data-testid="thinking"]').attributes('data-live')).toBe('true')
    expect(w.find('[data-testid="work-log-stop"]').exists()).toBe(true)

    stored = view()
    const calls = api.mock.calls.length
    progress(TASK, 'done', 3)
    await flushPromises()
    expect(api.mock.calls.length).toBe(calls + 1)
    expect(w.emitted('ended')).toHaveLength(1)
    expect(w.get('[data-testid="work-log-state"]').text()).toBe('stepLog.state.done')
  })

  it('a run waiting for a runner says so; a PM stops it', async () => {
    const api = stub((url, opts) => (opts?.method === 'POST' ? view({ state: 'cancelled' }) : view({ state: 'waiting_runner', waitingFor: RUN, endedAt: null })))
    const w = mountIt({ taskId: TASK, canStop: true })
    await flushPromises()
    expect(w.get('[data-testid="work-log-waiting"]').text()).toContain('stepLog.waiting')
    await w.get('[data-testid="work-log-stop"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`/step-runs/${RUN}/stop`, { method: 'POST' })
    expect(w.emitted('ended')).toHaveLength(1)
    expect(w.get('[data-testid="work-log-state"]').text()).toBe('stepLog.state.cancelled')
  })

  it("1.64.0: a work item's phase plan and an agenda item's slides; each follows its own kind and subject only", async () => {
    const ITEM = '44444444-4444-4444-8444-444444444444'
    const api = stub(() => view({ kind: 'phase_plan', state: 'running', endedAt: null, steps: [] }))
    const w = mountIt({ workItemId: ITEM })
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`/work-items/${ITEM}/step-run`)
    const progress = (kind: string, workItemId: string | null, agendaItemId: string | null, n: number) =>
      onLive!({ type: 'ai_step.progress', projectId: null, workItemId: null, taskId: null, payload: { runId: RUN, kind, taskId: null, discussionId: null, workItemId, agendaItemId, state: 'running', phase: 'working', plan: [], steps: Array.from({ length: n }, () => ({ kind: 'knowledge', label: 'x', status: 'done' })), reasoning: null, startedAt: '2026-12-08T01:00:00.000Z' } } as never)
    progress('phase_plan', '55555555-5555-4555-8555-555555555555', null, 4)
    progress('ask', ITEM, null, 6)
    await flushPromises()
    expect(w.get('[data-testid="thinking"]').text()).toBe('0')
    progress('phase_plan', ITEM, null, 2)
    await flushPromises()
    expect(w.get('[data-testid="thinking"]').text()).toBe('2')

    const deckApi = stub(() => view({ kind: 'deck' }))
    const d = mountIt({ agendaItemId: ITEM })
    await flushPromises()
    expect(deckApi).toHaveBeenCalledWith(`/agenda-items/${ITEM}/step-run`)
    expect(d.text()).toContain('stepLog.title')
  })

  it("1.65.0: the coordinator's re-plan on a work item follows re-plan runs only, and a planner may stop it", async () => {
    const ITEM = '66666666-6666-4666-8666-666666666666'
    const api = stub((url, opts) => (opts?.method === 'POST' ? view({ kind: 'replan', state: 'cancelled' }) : view({ kind: 'replan', state: 'running', endedAt: null, steps: [] })))
    const w = mountIt({ workItemId: ITEM, kind: 'replan', canStop: true })
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`/work-items/${ITEM}/step-run?kind=replan`)
    const progress = (kind: string, n: number) =>
      onLive!({ type: 'ai_step.progress', projectId: null, workItemId: null, taskId: null, payload: { runId: RUN, kind, taskId: null, discussionId: null, workItemId: ITEM, agendaItemId: null, state: 'running', phase: 'working', plan: [], steps: Array.from({ length: n }, () => ({ kind: 'knowledge', label: 'x', status: 'done' })), reasoning: null, startedAt: '2026-12-08T01:00:00.000Z' } } as never)
    progress('phase_plan', 5)
    await flushPromises()
    expect(w.get('[data-testid="thinking"]').text()).toBe('0')
    progress('replan', 2)
    await flushPromises()
    expect(w.get('[data-testid="thinking"]').text()).toBe('2')
    await w.get('[data-testid="work-log-stop"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`/step-runs/${RUN}/stop`, { method: 'POST' })
  })

  it("a brief's run can be stopped too, by whoever may edit the brief (review #12)", async () => {
    const api = stub((url, opts) => (opts?.method === 'POST' ? view({ kind: 'brief', state: 'cancelled' }) : view({ kind: 'brief', state: 'running', endedAt: null })))
    const viewer = mountIt({ discussionId: TASK })
    await flushPromises()
    expect(viewer.find('[data-testid="work-log-stop"]').exists()).toBe(false)
    const w = mountIt({ discussionId: TASK, canStop: true })
    await flushPromises()
    await w.get('[data-testid="work-log-stop"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`/step-runs/${RUN}/stop`, { method: 'POST' })
    expect(w.emitted('ended')).toHaveLength(1)
  })
})
