// @vitest-environment happy-dom
import { aiIntakeOn, KNOWLEDGE_REVIEW_DAYS_MAX, KNOWLEDGE_REVIEW_DAYS_MIN, knowledgeRefreshOn, ProjectDetail } from '@yoda/shared'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, defineComponent, h, onMounted, ref, watch } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import AiWorkSettings from '../app/components/project/AiWorkSettings.vue'
import GeneralTab from '../app/components/project/GeneralTab.vue'
import ImportIssueDialog from '../app/components/project/ImportIssueDialog.vue'
import ImportMenu from '../app/components/project/ImportMenu.vue'
import { useI18n } from './support/imports'

/** Project page, phase 2 (1.117.37): the settings that moved, and the one นำเข้า menu. */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never
globalThis.visualViewport ??= new EventTarget() as never

const P = '00000000-0000-4000-8000-0000000000aa'
const project = (o: Record<string, unknown> = {}) =>
  ProjectDetail.parse({ id: P, name: 'ระบบแล็บ', description: '', kind: 'project', autonomy: 'propose', noAi: false, aiBudgetUsd: null, status: 'active', createdAt: '2026-11-24T02:00:00.000Z', members: [], ...o })
const REPOS = [{ id: 'r1', pathWithNamespace: 'lab/api' }, { id: 'r2', pathWithNamespace: 'lab/web' }]

let repos: unknown[]
let fail: unknown
let api: ReturnType<typeof vi.fn>
let navigateTo: ReturnType<typeof vi.fn>
let w: VueWrapper

const AppDialog = defineComponent({ props: { modelValue: Boolean }, setup: (p, { slots }) => () => (p.modelValue ? h('div', [slots.default?.(), slots.actions?.()]) : null) })
const opened = (name: string) => defineComponent({ props: { modelValue: Boolean }, emits: ['created', 'imported', 'update:modelValue'], setup: p => () => h('div', { 'data-dialog': name, 'data-open': String(p.modelValue) }) })
function show(component: unknown, props: Record<string, unknown>) {
  w = mount(component as never, {
    props: props as never,
    global: {
      plugins: [createVuetify({ components, directives })],
      stubs: {
        AppDialog, ProjectImportIssueDialog: opened('issue'), WorkItemImportBranchDialog: opened('branch'), TriageIssueImportDialog: opened('requests'),
        ProjectLanguageSetting: { template: '<div data-testid="language-setting" />' }, TriageSettings: true, AgentPresetEditor: true, AgentFileTemplates: true, ProjectWorkflowSettings: true,
      },
      config: { warnHandler: () => {} },
    },
    attachTo: document.body,
  })
}
const input = (id: string) => w.get<HTMLInputElement>(`[data-testid="${id}"] input`)
const has = (id: string) => w.find(`[data-testid="${id}"]`).exists()
const writes = () => api.mock.calls.filter(([, o]) => o?.method).map(([url, o]) => [url, o.body])

beforeEach(() => {
  repos = REPOS
  fail = null
  api = vi.fn(async (url: string, o?: { method?: string }) => {
    if (o?.method && fail) throw fail
    return url.endsWith('/repos') ? repos : { id: 'wi1' }
  })
  navigateTo = vi.fn()
  const globals = { ref, computed, watch, onMounted, useI18n, useApi: () => api, navigateTo, errorKey: () => 'errors.generic', aiIntakeOn, knowledgeRefreshOn, KNOWLEDGE_REVIEW_DAYS_MAX, KNOWLEDGE_REVIEW_DAYS_MIN }
  for (const [k, v] of Object.entries(globals)) vi.stubGlobal(k, v)
})
afterEach(() => {
  w.unmount()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

const MOVED = ['web-setting', 'refresh-setting', 'agent-exec-setting', 'runner-auto-mode-setting', 'agent-write-setting']

describe('what the AI may do (ตั้งค่า › AI และงบประมาณ)', () => {
  it('holds the settings that left ทั่วไป, which keeps the language', async () => {
    show(AiWorkSettings, { project: project(), canManage: true })
    expect(MOVED.filter(has)).toEqual(MOVED)
    w.unmount()
    show(GeneralTab, { project: project(), canManage: true })
    expect(MOVED.filter(has)).toEqual([])
    expect(has('language-setting')).toBe(true)
  })

  it('a member reads them and changes nothing', () => {
    show(AiWorkSettings, { project: project(), canManage: false })
    expect(MOVED.filter(has)).toEqual(MOVED)
    expect(w.findAll('input')).toEqual([])
  })

  it('a PM saves a switch, and a refused one says so beside the runner settings', async () => {
    show(AiWorkSettings, { project: project(), canManage: true })
    await input('agent-exec-switch').setValue(false)
    await flushPromises()
    expect(writes()).toEqual([[`/projects/${P}`, { agentExec: false }]])
    fail = new Error('no')
    await input('runner-auto-mode-switch').setValue(false)
    await flushPromises()
    expect(has('runner-settings-error')).toBe(true)
    expect(has('web-error')).toBe(false)
  })

  it('keeps typed sites when another setting is saved, and follows sites that did change', async () => {
    show(AiWorkSettings, { project: project({ webBlockedDomains: ['a.example'] }), canManage: true })
    await input('web-blocked').setValue('a.example, b.exa')
    await w.setProps({ project: project({ webBlockedDomains: ['a.example'], agentExec: false }) } as never)
    expect(input('web-blocked').element.value).toBe('a.example, b.exa')
    await w.setProps({ project: project({ webBlockedDomains: ['c.example'] }) } as never)
    expect(input('web-blocked').element.value).toBe('c.example')
  })
})

describe('the release branch switch (ตั้งค่า › ทั่วไป)', () => {
  it('a PM changes it, and it goes back when refused', async () => {
    show(GeneralTab, { project: project(), canManage: true })
    await input('release-branches-toggle').setValue(true)
    await flushPromises()
    expect(writes()).toEqual([[`/projects/${P}`, { releaseBranches: true }]])
    expect(w.emitted('changed')).toHaveLength(1)
    w.unmount()
    fail = new Error('no')
    show(GeneralTab, { project: project(), canManage: true })
    await input('release-branches-toggle').setValue(true)
    await flushPromises()
    expect(input('release-branches-toggle').element.checked).toBe(false)
    expect(has('release-branches-error')).toBe(true)
  })

  it('a member reads it; the shared space has none', () => {
    show(GeneralTab, { project: project({ releaseBranches: true }), canManage: false })
    expect(w.get('[data-testid="release-branches-label"]').text()).toContain('projects.web.on')
    w.unmount()
    show(GeneralTab, { project: project({ kind: 'shared' }), canManage: true })
    expect(has('release-branches-setting')).toBe(false)
  })
})

describe('the นำเข้า menu', () => {
  const entry = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)
  const ENTRIES = ['import-issue-open', 'branch-import-new', 'issue-import-open']
  const shown = () => ENTRIES.filter(entry)
  async function openMenu(props: Record<string, unknown>) {
    show(ImportMenu, { projectId: P, ...props })
    await w.get('[data-testid="import-menu"]').trigger('click')
    await flushPromises()
  }

  it('opens each import, and goes to the work item one made', async () => {
    await openMenu({ canWork: true, canRequest: true })
    expect(shown()).toEqual(ENTRIES)
    for (const [id, dialog] of [['import-issue-open', 'issue'], ['branch-import-new', 'branch'], ['issue-import-open', 'requests']] as const) {
      entry(id)!.click()
      await flushPromises()
      expect(w.get(`[data-dialog="${dialog}"]`).attributes('data-open')).toBe('true')
    }
    w.getComponent('[data-dialog="branch"]').vm.$emit('created', { id: 'wi9' })
    expect(navigateTo).toHaveBeenCalledWith('/work-items/wi9')
    w.getComponent('[data-dialog="requests"]').vm.$emit('imported')
    expect(w.emitted('requests')).toHaveLength(1)
  })

  it('shows only what the person may use, and nothing at all when that is nothing', async () => {
    await openMenu({ canWork: false, canRequest: true })
    expect(shown()).toEqual(['issue-import-open'])
    w.unmount()
    document.body.innerHTML = ''
    await openMenu({ canWork: true, canRequest: false })
    expect(shown()).toEqual(['import-issue-open', 'branch-import-new'])
    w.unmount()
    show(ImportMenu, { projectId: P, canWork: false, canRequest: false })
    expect(has('import-menu')).toBe(false)
  })

  it('without a linked repository says where to link one', async () => {
    repos = []
    await openMenu({ canWork: true, canRequest: true })
    expect(entry('import-no-repo')).not.toBeNull()
    expect(ENTRIES.every(id => entry(id)!.classList.contains('v-list-item--disabled'))).toBe(true)
  })
})

describe('a work item from an issue', () => {
  it('imports from the repository the person chose', async () => {
    show(ImportIssueDialog, { modelValue: true, projectId: P })
    await flushPromises()
    w.getComponent(components.VSelect).vm.$emit('update:modelValue', 'r2')
    await input('import-iid').setValue('42')
    await w.get('[data-testid="import-submit"]').trigger('click')
    await flushPromises()
    expect(writes()).toEqual([[`/projects/${P}/import-issue`, { repoId: 'r2', issueIid: 42 }]])
    expect(w.emitted('created')).toEqual([[{ id: 'wi1' }]])
  })

  it('says when the issue is already a work item, and stays open', async () => {
    fail = { data: { error: 'invalid_state' } }
    show(ImportIssueDialog, { modelValue: true, projectId: P })
    await flushPromises()
    await input('import-iid').setValue('42')
    await w.get('[data-testid="import-submit"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="import-error"]').text()).toBe('gitlab.import.duplicate')
    expect(w.emitted('update:modelValue')).toBeUndefined()
  })
})
