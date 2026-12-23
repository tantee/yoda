// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { BUILTIN_REQUEST_TYPES } from '@yoda/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, defineComponent, h, onMounted, reactive, ref, watch } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import TriageSettings from '../app/components/triage/TriageSettings.vue'
import WorkItemCreateDialog from '../app/components/WorkItemCreateDialog.vue'
import { errorKey } from '../app/utils/errors'
import { useI18n } from './support/imports'

/** 1.116.4: a PM's new item is a request unless they switch on "start work now"; the settings show what skips triage. */
const PROJECT = '00000000-0000-4000-8000-0000000000aa'
const TEMPLATES = [{ key: 'new-feature', name: { th: 'ความสามารถใหม่', en: 'New feature' }, description: null, steps: [] }]

function setup(component: unknown, props: Record<string, unknown>) {
  const api = vi.fn(async (url: string, _opts?: { method?: string; body?: unknown }) => {
    if (url.endsWith('/workflow-templates')) return TEMPLATES
    if (url === '/people' || url.endsWith('/request-labels')) return []
    return { id: 'wi', requestId: 'r', number: 1, workItemId: null }
  })
  vi.stubGlobal('useApi', () => api)
  for (const [k, v] of Object.entries({ ref, computed, watch, reactive, onMounted, useI18n, errorKey, BUILTIN_REQUEST_TYPES })) vi.stubGlobal(k, v)
  const AppDialog = defineComponent({ setup: (_, { slots }) => () => h('div', [slots.default?.(), slots.actions?.()]) })
  const w = mount(component as never, { props: props as never, global: { plugins: [createVuetify({ components, directives })], stubs: { AppDialog, SkeletonList: true, TriageLabelChip: true } }, attachTo: document.body })
  return { w, api, posts: () => api.mock.calls.filter(([, o]) => o?.method === 'POST' || o?.method === 'PATCH').map(([url, o]) => [url, o!.body]) }
}
afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

async function create(startNow: boolean) {
  const s = setup(WorkItemCreateDialog, { modelValue: false, projectId: PROJECT, templates: TEMPLATES, members: [], mayStart: true })
  await s.w.setProps({ modelValue: true } as never)
  await flushPromises()
  await s.w.find('[data-testid="wi-title"] input').setValue('งาน')
  if (startNow) await s.w.find('[data-testid="wi-start-now"] input').setValue(true)
  await s.w.find('[data-testid="wi-submit"]').trigger('click')
  await flushPromises()
  return s.posts().map(([url]) => url)
}

describe('a PM creating from the project page', () => {
  it('files a request by default', async () => {
    expect(await create(false)).toEqual([`/projects/${PROJECT}/requests`])
  })
  it('starts the work only when they say so', async () => {
    expect(await create(true)).toEqual([`/projects/${PROJECT}/work-items`])
  })
})

describe('what may start without triage', () => {
  const at = (w: ReturnType<typeof setup>['w'], id: string) => w.find(`[data-testid="${id}"] input`)
  it('shows the defaults and saves one switch at a time', async () => {
    const { w, posts } = setup(TriageSettings, { projectId: PROJECT, triage: { enabled: true, alwaysReview: [], maxWaiting: null, autoAccept: false, incidentsAtOnce: true }, canManage: true })
    await flushPromises()
    expect((at(w, 'triage-auto-accept').element as HTMLInputElement).checked).toBe(false)
    expect((at(w, 'triage-incidents').element as HTMLInputElement).checked).toBe(true)
    await at(w, 'triage-auto-accept').setValue(true)
    await flushPromises()
    expect(posts()).toEqual([[`/projects/${PROJECT}`, { triage: { autoAccept: true } }]])
  })
  it('a member sees them but cannot change them', async () => {
    const { w } = setup(TriageSettings, { projectId: PROJECT, canManage: false })
    await flushPromises()
    expect(at(w, 'triage-auto-accept').attributes('disabled')).toBeDefined()
    expect(at(w, 'triage-incidents').attributes('disabled')).toBeDefined()
  })
})
