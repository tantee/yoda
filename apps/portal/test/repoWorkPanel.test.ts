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
  phases: [],
  mrs: [],
  ...o,
})

const view = (o: Partial<WorkItemReposView> = {}): WorkItemReposView => ({
  repos: [
    repo('his/service', { status: 'in_review', mrs: [{ id: 'm1', mrIid: 519, url: 'https://git.example.test/his/service/-/merge_requests/519', state: 'opened', pipeline: 'none', draft: false, sourceBranch: 'yoda/x', phaseNumber: null }] }),
    repo('his/ui'),
  ],
  canEdit: true,
  canAdd: true,
  pending: 0,
  planned: 0,
  runnerUpgrade: false,
  decision: null,
  unplanned: 'code_ran',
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
})
