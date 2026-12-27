// @vitest-environment happy-dom
import type { PhasePlanView } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as vue from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import MrCheck from '../app/components/workItem/MrCheck.vue'
import CodePanel from '../app/components/workItem/CodePanel.vue'
import PhasePanel from '../app/components/workItem/PhasePanel.vue'
import RepoWorkPanel from '../app/components/workItem/RepoWorkPanel.vue'
import { setApiResponder, useApi, useI18n } from './support/imports'

// 1.128.5: "check MR status again" beside an open merge request asks the host now.

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

let api: ReturnType<typeof vi.fn>
beforeEach(() => {
  api = vi.fn()
  // `MrCheck` takes `useApi` from `#imports`, the panels from Nuxt's auto-imports: one responder answers both.
  setApiResponder((url, opts) => api(url, opts))
  for (const k of ['ref', 'computed', 'watch', 'onMounted', 'onBeforeUnmount'] as const) vi.stubGlobal(k, vue[k])
  vi.stubGlobal('useApi', useApi)
  vi.stubGlobal('useI18n', useI18n)
  vi.stubGlobal('errorKey', () => 'errors.generic')
  vi.stubGlobal('errorParams', () => ({}))
})
afterEach(() => {
  setApiResponder(null)
  vi.unstubAllGlobals()
})
const global = { plugins: [createVuetify({ components, directives })], components: { WorkItemMrCheck: MrCheck }, stubs: { StatusChip: true, AiWorkLog: true, XpDependencies: true, XpRequestDialog: true, AppDialog: true, NuxtLink: true } }

describe('MrCheck', () => {
  const button = () => mount(MrCheck, { props: { mergeRequestId: 'm1', iid: 526 }, global })
  it('asks the host and tells what it said', async () => {
    api.mockResolvedValueOnce({ state: 'opened' }).mockResolvedValueOnce({ state: 'merged' })
    const w = button()
    await w.get('[data-testid="mr-check"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/merge-requests/m1/check', { method: 'POST' })
    expect(w.get('[data-testid="mr-check-result"]').text()).toBe('mrCheck.opened')
    await w.get('[data-testid="mr-check"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="mr-check-result"]').text()).toBe('')
    expect(w.emitted('checked')).toEqual([['opened', 526], ['merged', 526]])
  })
  it('says why not: checked a moment ago, or the host did not answer', async () => {
    const w = button()
    for (const [reason, key] of [['mr_checked_recently', 'mrCheck.recently'], ['mr_host_unavailable', 'mrCheck.hostDown'], ['mr_not_on_host', 'mrCheck.notFound']]) {
      api.mockRejectedValueOnce({ data: { error: reason === 'mr_checked_recently' ? 'rate_limited' : 'invalid_state', reason } })
      await w.get('[data-testid="mr-check"]').trigger('click')
      await flushPromises()
      expect(w.get('[data-testid="mr-check-result"]').text()).toBe(key)
    }
    expect(w.emitted('checked')).toBeUndefined()
  })
})

describe('the phase card', () => {
  const phase = (n: number, o: Record<string, unknown>) => ({ id: `p${n}`, position: n - 1, title: `P${n}`, scope: '', acceptance: '', testCases: '', dependsOn: n > 1 ? [`p${n - 1}`] : [], shipsSeparately: false, featureFlag: null, branchMode: null, state: 'done', wait: null, cancelReason: null, repos: [], child: null, mrs: [], ...o })
  const mr = (state: string) => ({ id: 'm1', repoPath: 'fin/pay', mrIid: 526, url: 'https://git.example.test/526', state, pipeline: 'success', draft: false, sourceBranch: 'yoda/x' })
  const view = (state: string, canPlan = true) =>
    ({ stepKey: 'dev', stepName: null, canPlan, stepStarted: true, repos: [], plan: { state: 'confirmed', branchMode: 'after-merge', source: 'ai', reason: null, confirmedAt: null, confirmedByName: null, updatedAt: '' }, phases: [phase(1, { mrs: [mr(state)] }), phase(2, state === 'opened' ? { state: 'waiting', wait: 'merge' } : { state: 'running' })] }) as unknown as PhasePlanView

  it('checks an open merge request; the next phase has started without a reload of the page, and the card says so', async () => {
    let merged = false
    api.mockImplementation(async (url: string) => (url.endsWith('/check') ? ((merged = true), { state: 'merged' }) : view(merged ? 'merged' : 'opened')))
    const w = mount(PhasePanel, { props: { workItemId: 'w1', active: true }, global })
    await flushPromises()
    expect(w.get('[data-testid="phase-wait"]').text()).toBe('phases.wait.merge(phases=P1)')
    await w.get('[data-testid="mr-check"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="mr-check"]').exists()).toBe(false)
    expect(w.find('[data-testid="phase-wait"]').exists()).toBe(false)
    expect(w.get('[data-testid="mr-check-notice"]').text()).toContain('mrCheck.mergedNotice(iid=526)')
    expect(w.emitted('changed')).toHaveLength(1)
  })
  it('is not offered to people who may not plan the item', async () => {
    api.mockResolvedValue(view('opened', false))
    const w = mount(PhasePanel, { props: { workItemId: 'w1', active: true }, global })
    await flushPromises()
    expect(w.find('[data-testid="phase-mr"]').exists()).toBe(true)
    expect(w.find('[data-testid="mr-check"]').exists()).toBe(false)
  })
})

describe('work without phases', () => {
  const press = async (w: ReturnType<typeof mount>) => {
    await flushPromises()
    await w.get('[data-testid="mr-check"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-testid="mr-check"]').exists()).toBe(false)
    expect(w.get('[data-testid="mr-check-notice"]').text()).toContain('mrCheck.closedNotice(iid=526)')
    expect(w.emitted('changed')).toHaveLength(1)
  }
  let state = 'opened'
  const answer = (view: () => unknown) => {
    state = 'opened'
    api.mockImplementation(async (url: string) => (url.endsWith('/check') ? { state: (state = 'closed') } : view()))
  }
  const mr = () => ({ id: 'm1', repoId: 'r1', repoPath: 'fin/pay', pathWithNamespace: 'fin/pay', mrIid: 526, title: 'x', url: 'https://git.example.test/526', state, pipeline: 'success', pipelineKnown: true, draft: false, sourceBranch: 'yoda/x', phaseNumber: null })

  it('the code card has the button, for those who work on the item', async () => {
    answer(() => ({ repos: [], issues: [], mergeRequests: [mr()], branches: [], imported: null }))
    const props = { workItemId: 'w1', projectId: 'p1', canManage: false, active: false, canUpdateBranch: true }
    await press(mount(CodePanel as never, { props, global }))
    state = 'opened'
    const w = mount(CodePanel as never, { props: { ...props, canUpdateBranch: false }, global })
    await flushPromises()
    expect(w.findAll('[data-testid="code-mr"]')).toHaveLength(1)
    expect(w.find('[data-testid="mr-check"]').exists()).toBe(false)
  })
  it('so does the card of work across repositories', async () => {
    const repo = (o: object) => ({ repoId: 'r1', path: 'fin/pay', webUrl: '', role: null, scope: null, reason: null, order: null, decidedBy: null, status: 'in_review', after: null, readiness: null, proceeded: null, phases: [], mrs: [], ...o })
    answer(() => ({ repos: [repo({ mrs: [mr()] }), repo({ repoId: 'r2', path: 'fin/ui' })], canEdit: true, canAdd: false, pending: 0, planned: 0, runnerUpgrade: false, decision: null, unplanned: null, waiting: null, canProceed: false, fixesExhausted: [] }))
    await press(mount(RepoWorkPanel as never, { props: { workItemId: 'w1', active: true }, global }))
  })
})
