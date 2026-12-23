// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import KnowledgeOnboarding from '../app/components/project/KnowledgeOnboarding.vue'

/** 1.117.13: knowledge from code — the project Knowledge tab's onboarding card and action. */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

const task = (state: string, over: Record<string, unknown> = {}) => ({
  id: `t-${state}`,
  projectId: 'p1',
  presetKey: 'codebase-onboarding',
  origin: 'schedule',
  state,
  route: 'runner',
  createdAt: '2026-12-24T00:00:00Z',
  createdById: null,
  createdByName: null,
  ...over,
})

function mountWith(opts: { canStart: boolean; canManage?: boolean; lists: unknown[][]; failStart?: boolean }) {
  const lists = [...opts.lists]
  const api = vi.fn(async (url: string, init?: { method?: string }) => {
    if (init?.method === 'POST' && url === '/projects/p1/knowledge/onboarding') {
      if (opts.failStart) throw { statusCode: 409, data: { error: 'invalid_state', reason: 'no_ai' } }
      return task('queued', { origin: 'person' })
    }
    if (url === '/projects/p1/agent-tasks') {
      const next = lists.length > 1 ? lists.shift()! : lists[0]!
      return { tasks: next, monthMinutes: 12, monthBudget: 600, projectMonthMinutes: 12, projectMonthBudget: 600 }
    }
    if (/^\/agent-tasks\/.*\/(accept|discard|cancel)$/.test(url)) return undefined
    throw new Error(`unexpected ${init?.method ?? 'GET'} ${url}`)
  })
  vi.stubGlobal('useApi', () => api)
  vi.stubGlobal('useMe', () => ({ me: ref({ id: 'p1', isStaff: true }) }))
  vi.stubGlobal('useI18n', () => ({ t: (k: string) => k, te: () => true }))
  vi.stubGlobal('errorKey', () => 'errors.generic')
  vi.stubGlobal('agentErrorText', () => 'errors.noAi')
  vi.stubGlobal('isLiveAgentTask', (x: { state: string }) => x.state === 'queued' || x.state === 'running')
  vi.stubGlobal('canDecideAgentTask', () => true)
  for (const [k, fn] of Object.entries({ ref, computed, watch, onMounted, onBeforeUnmount })) vi.stubGlobal(k, fn)
  const w = mount(KnowledgeOnboarding as never, {
    props: { projectId: 'p1', canStart: opts.canStart, canManage: opts.canManage ?? false },
    global: {
      plugins: [createVuetify({ components, directives })],
      stubs: { AgentTaskCard: { props: ['task'], template: '<div data-testid="task-card">{{ task.id }}</div>' } },
    },
    attachTo: document.body,
  })
  return { w, api }
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('KnowledgeOnboarding', () => {
  it('is hidden to a member who may not start and has no runs', async () => {
    const { w, api } = mountWith({ canStart: false, lists: [[]] })
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/projects/p1/agent-tasks', { query: { preset: 'codebase-onboarding' } })
    expect(w.find('[data-testid="knowledge-onboarding"]').exists()).toBe(false)
    w.unmount()
  })

  it('starts onboarding, shows the queued notice and running state, and does not post again while live', async () => {
    const { w, api } = mountWith({ canStart: true, lists: [[], [task('queued', { origin: 'person' })]] })
    await flushPromises()
    const start = w.get('[data-testid="knowledge-onboard"]')
    expect(start.text()).toContain('knowledge.onboarding.start')
    await start.trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/projects/p1/knowledge/onboarding', { method: 'POST', body: {} })
    expect(w.get('[data-testid="onboarding-notice"]').text()).toContain('knowledge.onboarding.queued')
    expect(w.get('[data-testid="task-card"]').text()).toBe('t-queued')
    const live = w.get('[data-testid="knowledge-onboard"]')
    expect(live.text()).toContain('knowledge.onboarding.running')
    expect(live.attributes('disabled')).toBeDefined()
    await live.trigger('click')
    await flushPromises()
    expect(api.mock.calls.filter(([url, init]) => url === '/projects/p1/knowledge/onboarding' && init?.method === 'POST')).toHaveLength(1)
    expect(w.emitted('changed')).toHaveLength(1)
    w.unmount()
  })

  it('shows the result ready to review, or done after it was kept, and offers a re-run', async () => {
    const ready = mountWith({ canStart: true, lists: [[task('submitted')]] })
    await flushPromises()
    expect(ready.w.get('[data-testid="onboarding-ready"]').text()).toContain('knowledge.onboarding.readyHint')
    expect(ready.w.get('[data-testid="knowledge-onboard"]').text()).toContain('knowledge.onboarding.rerun')
    expect(ready.w.find('[data-testid="onboarding-done"]').exists()).toBe(false)
    ready.w.unmount()

    const done = mountWith({ canStart: true, lists: [[task('accepted')]] })
    await flushPromises()
    expect(done.w.get('[data-testid="onboarding-done"]').text()).toContain('knowledge.onboarding.doneHint')
    expect(done.w.get('[data-testid="knowledge-onboard"]').text()).toContain('knowledge.onboarding.rerun')
    done.w.unmount()
  })

  it('shows a refusal in words (no-AI project) and stays startable', async () => {
    const { w } = mountWith({ canStart: true, lists: [[]], failStart: true })
    await flushPromises()
    await w.get('[data-testid="knowledge-onboard"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="onboarding-error"]').text()).toBe('agentTasks.reason.no_ai')
    expect(w.get('[data-testid="knowledge-onboard"]').attributes('disabled')).toBeUndefined()
    w.unmount()
  })

  it('is wired into the project Knowledge tab and has both locales', async () => {
    const here = dirname(fileURLToPath(import.meta.url))
    const tab = readFileSync(join(here, '../app/components/project/KnowledgeTab.vue'), 'utf8')
    expect(tab).toContain('<ProjectKnowledgeOnboarding ref="onboarding"')
    expect(tab).toContain('onboarding.value?.reload()')
    for (const f of ['en', 'th']) {
      const locale = JSON.parse(readFileSync(join(here, `../i18n/locales/${f}.json`), 'utf8')) as Record<string, any>
      expect(locale.knowledge.onboarding).toMatchObject({ title: expect.any(String), start: expect.any(String), rerun: expect.any(String), running: expect.any(String), queued: expect.any(String), readyHint: expect.any(String), doneHint: expect.any(String) })
      expect(typeof locale.agentTasks.presets['codebase-onboarding']).toBe('string')
    }
  })
})
