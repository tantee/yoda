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
import ReadDialog from '../app/components/knowledge/ReadDialog.vue'
import { setApiResponder } from './support/imports'
import KnowledgeOnboarding from '../app/components/project/KnowledgeOnboarding.vue'

/** 1.117.13: knowledge from code — the project Knowledge tab's onboarding card and action. */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never
globalThis.visualViewport ??= new EventTarget() as never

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

const repo = (n: string, state: string, over: Record<string, unknown> = {}) => ({
  repoId: `r-${n}`, path: `lab/${n}`, webUrl: `https://git.example/lab/${n}`, branch: 'main', state, readAt: state === 'never' ? null : '2026-12-20T00:00:00Z', readCommit: state === 'never' ? null : 'a1b2c3d4e5', headCommit: 'f6a7b8c9d0', topics: ['overview'], live: false, ...over,
})

function mountWith(opts: { canStart: boolean; canManage?: boolean; lists: unknown[][]; failStart?: boolean; repos?: unknown[]; design?: unknown }) {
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
    if (url === '/projects/p1/knowledge/repos') return opts.repos ?? []
    if (url === '/projects/p1/design-system') {
      if (opts.design) return opts.design
      throw { statusCode: 404 }
    }
    if (/^\/agent-tasks\/.*\/(accept|discard|cancel)$/.test(url)) return undefined
    throw new Error(`unexpected ${init?.method ?? 'GET'} ${url}`)
  })
  vi.stubGlobal('useApi', () => api)
  setApiResponder(api as never)
  vi.stubGlobal('useMe', () => ({ me: ref({ id: 'p1', isStaff: true }) }))
  vi.stubGlobal('useI18n', () => ({ t: (k: string) => k, te: () => true }))
  vi.stubGlobal('useDateFormat', () => ({ relative: (v: string) => v }))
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
  setApiResponder(null)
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

  it('starts a read of the chosen repositories and topics; a waiting read takes more, a running one does not', async () => {
    const { w, api } = mountWith({ canStart: true, repos: [repo('app', 'moved'), repo('api', 'current')], lists: [[], [task('queued', { origin: 'person' })]] })
    await flushPromises()
    const start = w.get('[data-testid="knowledge-onboard"]')
    expect(start.text()).toContain('knowledge.onboarding.start')
    await start.trigger('click')
    await flushPromises()
    const dialog = w.getComponent(ReadDialog)
    const pick = (id: string) => dialog.findComponent(`[data-testid="${id}"]`) as ReturnType<typeof dialog.findComponent>
    // Only the repository whose code moved is picked to begin with.
    ;(pick('read-topic-design') as any).vm.$emit('update:modelValue', ['overview', 'design'])
    ;(pick('read-note') as any).vm.$emit('update:modelValue', ' the forms ')
    await flushPromises()
    // The amount is a guide and the time is the runner's shared rule: a read has no limit of its own.
    expect(document.querySelector('[data-testid="read-cost"]')!.textContent).toContain('knowledge.read.costGuide')
    expect(document.querySelector('[data-testid="read-time-rule"]')!.textContent).toContain('agentTasks.dialog.timeRule')
    document.querySelector<HTMLElement>('[data-testid="read-start"]')!.click()
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/projects/p1/knowledge/onboarding', { method: 'POST', body: { repoIds: ['r-app'], topics: ['overview', 'design'], review: true, note: 'the forms' } })
    expect(w.get('[data-testid="onboarding-notice"]').text()).toContain('knowledge.onboarding.queued')
    expect(w.get('[data-testid="task-card"]').text()).toBe('t-queued')
    expect(w.get('[data-testid="knowledge-onboard"]').text()).toContain('knowledge.read.addToQueued')
    expect(w.get('[data-testid="knowledge-onboard"]').attributes('disabled')).toBeUndefined()
    expect(w.emitted('changed')).toHaveLength(1)
    w.unmount()

    const busy = mountWith({ canStart: true, lists: [[task('running')]] })
    await flushPromises()
    expect(busy.w.get('[data-testid="knowledge-onboard"]').text()).toContain('knowledge.onboarding.running')
    expect(busy.w.get('[data-testid="knowledge-onboard"]').attributes('disabled')).toBeDefined()
    busy.w.unmount()
  })

  it('shows per repository when and at which commit it was read and whether the code moved, and the design document', async () => {
    const { w } = mountWith({ canStart: true, lists: [[]], repos: [repo('app', 'moved'), repo('api', 'never', { live: true })], design: { entryId: 'd1', proposalId: 'd2', status: 'confirmed', markdown: '# D' } })
    await flushPromises()
    const rows = w.findAll('[data-testid="read-repo-row"]')
    expect(rows[0]!.text()).toContain('knowledge.read.state.moved')
    expect(rows[0]!.text()).toContain('a1b2c3d4')
    expect(rows[0]!.text()).toContain('f6a7b8c9')
    expect(rows[1]!.text()).toContain('knowledge.read.reading')
    await w.get('[data-testid="design-open"]').trigger('click')
    expect(w.emitted('open')).toEqual([['d2']])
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

  it('says how many entries are left for the next read, and nothing when all had room', async () => {
    const ids = Array.from({ length: 60 }, (_, i) => `k${i}`)
    for (const [state, left, key] of [['running', 24, 'leftLive'], ['submitted', 24, 'leftDone'], ['accepted', 0, null]] as const) {
      // A later read that checked no entries does not hide the count.
      const { w } = mountWith({ canStart: true, lists: [[task('accepted', { id: 'auto', knowledgeIds: [], knowledgeLeft: 0 }), task(state, { knowledgeIds: ids, knowledgeLeft: left })]] })
      await flushPromises()
      const line = w.find('[data-testid="read-left"]')
      expect(line.exists() ? line.text() : null).toBe(key && `knowledge.read.${key}`)
      w.unmount()
    }
    for (const f of ['en', 'th']) {
      const { read } = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), `../i18n/locales/${f}.json`), 'utf8')).knowledge
      for (const k of ['leftLive', 'leftDone']) expect(read[k]).toMatch(/\{n\}.*\{left\}/)
      expect(read.costGuide).toContain('{cost}')
    }
  })

  it('shows a refusal in words (no-AI project) and stays startable', async () => {
    const { w } = mountWith({ canStart: true, lists: [[]], repos: [repo('app', 'never')], failStart: true })
    await flushPromises()
    await w.get('[data-testid="knowledge-onboard"]').trigger('click')
    await flushPromises()
    document.querySelector<HTMLElement>('[data-testid="read-start"]')!.click()
    await flushPromises()
    expect(document.querySelector('[data-testid="read-error"]')!.textContent).toContain('agentTasks.reason.no_ai')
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
