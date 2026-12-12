// @vitest-environment happy-dom
import type { WorkItemReposView } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, onMounted, ref, watch } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import RepoWorkPanel from '../app/components/workItem/RepoWorkPanel.vue'
import { useI18n } from './support/imports'

/** 1.70.0: the "work per repository" card says what really happens, and offers "add to the plan" by the API's rule. */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

const repo = (path: string, o: Partial<WorkItemReposView['repos'][number]> = {}): WorkItemReposView['repos'][number] => ({
  repoId: `id-${path}`,
  path,
  webUrl: `https://git.example.test/${path}`,
  role: null,
  scope: null,
  reason: null,
  order: null,
  decidedBy: null,
  status: 'undecided',
  after: null,
  readiness: null,
  proceeded: null,
  phases: [],
  mrs: [],
  ...o,
})

const view = (o: Partial<WorkItemReposView> = {}): WorkItemReposView => ({
  repos: [
    repo('his/service', { status: 'in_review', mrs: [{ id: 'm1', mrIid: 519, url: 'https://git.example.test/his/service/-/merge_requests/519', state: 'opened', pipeline: 'none', pipelineKnown: true, draft: false, sourceBranch: 'yoda/x', phaseNumber: null }] }),
    repo('his/ui'),
  ],
  canEdit: true,
  canAdd: true,
  pending: 0,
  planned: 0,
  runnerUpgrade: false,
  decision: null,
  unplanned: 'code_ran',
  waiting: null,
  canProceed: false,
  fixesExhausted: [],
  ...o,
})

function mountWith(v: WorkItemReposView) {
  const api = vi.fn(async () => v)
  vi.stubGlobal('useApi', () => api)
  vi.stubGlobal('errorKey', () => 'errors.generic')
  vi.stubGlobal('errorParams', () => ({}))
  for (const [k, fn] of Object.entries({ ref, computed, watch, onMounted, useI18n })) vi.stubGlobal(k, fn)
  const w = mount(RepoWorkPanel as never, {
    props: { workItemId: 'w1', active: true },
    global: { plugins: [createVuetify({ components, directives })], stubs: { StatusChip: true, AppDialog: true } },
    attachTo: document.body,
  })
  return { w, api }
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('RepoWorkPanel', () => {
  it('an item whose code ran without a plan says so, and offers to add the untouched repository at the code step', async () => {
    const { w, api } = mountWith(view())
    await flushPromises()
    const text = w.get('[data-testid="repo-work-unplanned"]')
    expect(text.attributes('data-state')).toBe('code_ran')
    expect(text.text()).toBe('repoWork.unplanned.code_ran')
    // The repository with a merge request cannot be added or removed; the other one can be added.
    expect(w.findAll('[data-testid="repo-work-change"]')).toHaveLength(1)
    await w.get('[data-testid="repo-work-change"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/work-items/w1/repos/id-his/ui/scope', { method: 'PUT', body: { scope: 'change', reason: '' } })
  })

  it('past the code step: no "add to the plan", and the card says to send the work back first', async () => {
    const { w } = mountWith(view({ canAdd: false, unplanned: 'past_code' }))
    await flushPromises()
    expect(w.get('[data-testid="repo-work-unplanned"]').text()).toBe('repoWork.unplanned.past_code')
    expect(w.findAll('[data-testid="repo-work-change"]')).toHaveLength(0)
  })

  it('past the code step with a plan: removing stays, adding is hidden with the reason', async () => {
    const { w } = mountWith(view({
      canAdd: false,
      unplanned: null,
      planned: 1,
      repos: [repo('his/service', { scope: 'change', status: 'pending' }), repo('his/ui')],
    }))
    await flushPromises()
    expect(w.get('[data-testid="repo-work-planned"]').text()).toContain('repoWork.planned')
    expect(w.findAll('[data-testid="repo-work-change"]')).toHaveLength(0)
    expect(w.findAll('[data-testid="repo-work-no-change"]')).toHaveLength(1)
    expect(w.get('[data-testid="repo-work-past-code"]').text()).toBe('repoWork.pastCode')
  })

  it('before the code: the AI decides first', async () => {
    const { w } = mountWith(view({ unplanned: 'before_code', repos: [repo('his/service'), repo('his/ui')] }))
    await flushPromises()
    expect(w.get('[data-testid="repo-work-unplanned"]').text()).toBe('repoWork.unplanned.before_code')
    expect(w.findAll('[data-testid="repo-work-change"]')).toHaveLength(2)
  })

  it('1.79.0: the next repository waits for one that is not ready; a PM may let it go on, and undo that', async () => {
    const mr = { id: 'm1', mrIid: 519, url: 'https://git.example.test/his/service/-/merge_requests/519', state: 'opened', pipeline: 'failed', pipelineKnown: true, draft: false, sourceBranch: 'yoda/x', phaseNumber: null } as const
    const { w, api } = mountWith(view({
      unplanned: null,
      planned: 2,
      pending: 1,
      canProceed: true,
      repos: [
        repo('his/service', { scope: 'change', order: 1, status: 'in_review', readiness: 'pipeline_failed', mrs: [mr] }),
        repo('his/ui', { scope: 'change', order: 2, status: 'pending' }),
      ],
      waiting: { repoId: 'id-his/ui', path: 'his/ui', on: [{ repoId: 'id-his/service', path: 'his/service', readiness: 'pipeline_failed', mrUrl: mr.url, mrId: 'm1', headSha: 'abc123', open: [{ mrId: 'm1', headSha: 'abc123' }] }] },
      fixesExhausted: [{ mrId: 'm1', path: 'his/service', mrIid: 519, attempts: 2 }],
    }))
    await flushPromises()
    expect(w.get('[data-testid="repo-work-readiness"]').attributes('data-readiness')).toBe('pipeline_failed')
    expect(w.get('[data-testid="repo-work-after"]').text()).toBe('repoWork.afterEarlier')
    expect(w.get('[data-testid="repo-work-waiting-on"]').attributes('data-path')).toBe('his/service')
    expect(w.findAll('[data-testid="repo-work-fixes-exhausted"]')).toHaveLength(1)
    await w.get('[data-testid="repo-work-proceed"]').trigger('click')
    await flushPromises()
    expect(w.vm.$.setupState.proceedFor).toEqual(expect.objectContaining({ repoId: 'id-his/service' }))
    const state = w.vm.$.setupState as { proceedFor: { mrId: string; headSha: string }; proceed: (id: string, r: string | null, seen?: unknown) => Promise<void> }
    await state.proceed('id-his/service', 'the UI only reads the old API', state.proceedFor)
    // Given for the merge request and head commit it showed.
    expect(api).toHaveBeenCalledWith('/work-items/w1/repos/id-his/service/proceed', { method: 'POST', body: { reason: 'the UI only reads the old API', mrId: 'm1', headSha: 'abc123', open: [{ mrId: 'm1', headSha: 'abc123' }] } })
  })

  it('1.79.0: a proceeded repository shows who let the work go on, and a parallel one says so', async () => {
    const { w, api } = mountWith(view({
      unplanned: null,
      planned: 2,
      canProceed: true,
      repos: [
        repo('his/service', { scope: 'change', order: 1, status: 'in_review', readiness: 'conflict', proceeded: { by: 'Pm', at: '2026-12-12T00:00:00Z', reason: 'urgent', expired: true } }),
        repo('his/ui', { scope: 'change', order: 2, status: 'pending', after: [] }),
      ],
    }))
    await flushPromises()
    expect(w.get('[data-testid="repo-work-proceeded"]').text()).toContain('repoWork.proceeded')
    // Given for an earlier head of the merge request: shown as needing a new decision.
    expect(w.get('[data-testid="repo-work-proceeded-expired"]').text()).toBe('repoWork.proceededExpired')
    expect(w.get('[data-testid="repo-work-after"]').text()).toBe('repoWork.parallel')
    await w.get('[data-testid="repo-work-proceed-undo"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/work-items/w1/repos/id-his/service/proceed', { method: 'DELETE' })
  })

  it('1.79.2: each open merge request shows its head pipeline, or that core is still checking it; the readiness says so too', async () => {
    const mr = (id: string, iid: number, o: { pipeline: 'none' | 'failed' | 'success'; pipelineKnown: boolean; state?: 'opened' | 'merged' }) => ({ id, mrIid: iid, url: `https://git.example.test/his/x/-/merge_requests/${iid}`, state: o.state ?? 'opened', pipeline: o.pipeline, pipelineKnown: o.pipelineKnown, draft: false, sourceBranch: `yoda/${iid}`, phaseNumber: null })
    const { w } = mountWith(view({
      unplanned: null,
      planned: 2,
      repos: [
        repo('his/service', { scope: 'change', order: 1, status: 'in_review', readiness: 'pipeline_checking', mrs: [mr('m1', 519, { pipeline: 'none', pipelineKnown: false })] }),
        repo('his/ui', { scope: 'change', order: 2, status: 'in_review', readiness: 'pipeline_failed', mrs: [mr('m2', 715, { pipeline: 'failed', pipelineKnown: true }), mr('m3', 700, { pipeline: 'none', pipelineKnown: true, state: 'merged' })] }),
      ],
    }))
    await flushPromises()
    expect(w.findAll('[data-testid="repo-work-readiness"]').map((c) => c.attributes('data-readiness'))).toEqual(['pipeline_checking', 'pipeline_failed'])
    expect(w.findAll('[data-testid="repo-work-readiness"]')[0]!.text()).toBe('repoWork.readiness.pipeline_checking')
    // A merged merge request without a pipeline shows none (nothing to wait for).
    expect(w.findAll('[data-testid="repo-work-mr-pipeline"]').map((c) => c.attributes('data-pipeline'))).toEqual(['checking', 'failed'])
  })
})
