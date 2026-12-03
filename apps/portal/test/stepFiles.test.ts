// @vitest-environment happy-dom
import type { FileTemplateList, FileTemplateView, StepFilesState } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, onMounted, ref, watch } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import FileTemplates from '../app/components/agent/FileTemplates.vue'
import StepFilesNote from '../app/components/runner/StepFilesNote.vue'
import { useI18n } from './support/imports'

/** 1.30.0, runner step files: the files note with the old-runner warning, and the template library. */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

function stubApi(handler: (url: string, opts?: { method?: string; body?: unknown }) => unknown) {
  const api = vi.fn(async (url: string, opts?: { method?: string; body?: unknown }) => handler(url, opts))
  vi.stubGlobal('useApi', () => api)
  vi.stubGlobal('useDateFormat', () => ({ relative: (s: string) => `rel(${s})`, dateTime: (s: string) => s }))
  vi.stubGlobal('useUpload', () => ({ saveTemplate: vi.fn(), downloadTemplate: vi.fn() }))
  for (const [k, v] of Object.entries({ ref, computed, watch, onMounted, useI18n })) vi.stubGlobal(k, v)
  return api
}

const mountIt = (comp: unknown, props: Record<string, unknown>) =>
  mount(comp as never, {
    props,
    global: { plugins: [createVuetify({ components, directives })], stubs: { AppDialog: true, ConfirmDialog: true } },
    attachTo: document.body,
  })

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

const state = (o: Partial<StepFilesState> = {}): StepFilesState => ({ count: 3, textOnly: false, upgradeTo: null, ...o })

describe('StepFilesNote', () => {
  it('shows how many files go to the runner, without a warning when a runner can take them', async () => {
    stubApi(() => undefined)
    const w = mountIt(StepFilesNote, { state: state(), endpoint: '/tasks/t1/text-only', canChoose: true })
    expect(w.get('[data-testid="step-files-count"]').text()).toContain('stepFiles.count(n=3)')
    expect(w.find('[data-testid="step-files-upgrade"]').exists()).toBe(false)
  })

  it('warns to upgrade and lets a person run text only', async () => {
    const api = stubApi(() => undefined)
    const w = mountIt(StepFilesNote, { state: state({ upgradeTo: '1.30.0' }), endpoint: '/tasks/t1/text-only', canChoose: true })
    expect(w.get('[data-testid="step-files-upgrade"]').text()).toContain('stepFiles.upgrade(version=1.30.0)')
    await w.get('[data-testid="step-files-text-only"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/tasks/t1/text-only', { method: 'POST', body: { textOnly: true } })
    expect(w.emitted('changed')).toHaveLength(1)
  })

  it('offers no choice to people who may not make it; a text-only step can go back to files', async () => {
    stubApi(() => undefined)
    const ro = mountIt(StepFilesNote, { state: state({ upgradeTo: '1.30.0' }), endpoint: '/tasks/t1/text-only', canChoose: false })
    expect(ro.find('[data-testid="step-files-text-only"]').exists()).toBe(false)
    const api = stubApi(() => undefined)
    const w = mountIt(StepFilesNote, { state: state({ textOnly: true }), endpoint: '/agent-tasks/a1/text-only', canChoose: true })
    expect(w.find('[data-testid="step-files-upgrade"]').exists()).toBe(false)
    expect(w.get('[data-testid="step-files-text-only-note"]').text()).toContain('stepFiles.textOnlyNote(n=3)')
    await w.get('[data-testid="step-files-with-files"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/agent-tasks/a1/text-only', { method: 'POST', body: { textOnly: false } })
  })
})

const tpl = (o: Partial<FileTemplateView>): FileTemplateView => ({
  id: '00000000-0000-4000-8000-000000000001',
  key: 'test-report',
  scope: 'department',
  projectId: null,
  name: 'รายงานผลทดสอบ',
  description: 'แบบฟอร์มกลาง',
  fileName: 'report.docx',
  format: 'docx',
  contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  sizeBytes: 4096,
  version: 2,
  noAi: false,
  updatedByName: 'admin',
  updatedAt: '2026-12-01T00:00:00.000Z',
  ...o,
})

describe('FileTemplates', () => {
  it('lists the department templates; editing is for those who may', async () => {
    const list: FileTemplateList = { templates: [tpl({})], canEdit: false }
    const api = stubApi(() => list)
    const w = mountIt(FileTemplates, {})
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/admin/file-templates')
    const row = w.get('[data-testid="file-template-row"]')
    expect(row.text()).toContain('รายงานผลทดสอบ')
    expect(row.text()).toContain('test-report')
    expect(row.text()).toContain('fileTemplates.version(n=2)')
    expect(w.find('[data-testid="file-template-add"]').exists()).toBe(false)
    expect(w.find('[data-testid="file-template-edit"]').exists()).toBe(false)
  })

  it('a project lists its own templates, then the department ones it may use', async () => {
    const own = tpl({ id: '00000000-0000-4000-8000-000000000002', scope: 'project', projectId: 'p1', name: 'ของโครงการ' })
    const api = stubApi(() => ({ templates: [own, tpl({})], canEdit: true }) satisfies FileTemplateList)
    const w = mountIt(FileTemplates, { projectId: 'p1' })
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/projects/p1/file-templates')
    expect(w.findAll('[data-testid="file-template-row"]').map((r) => r.text())).toEqual([expect.stringContaining('ของโครงการ')])
    expect(w.get('[data-testid="file-template-inherited"]').text()).toContain('รายงานผลทดสอบ')
    expect(w.find('[data-testid="file-template-add"]').exists()).toBe(true)
  })

  it('marks a template that is not sent to AI', async () => {
    stubApi(() => ({ templates: [tpl({ noAi: true })], canEdit: true }))
    const w = mountIt(FileTemplates, {})
    await flushPromises()
    expect(w.get('[data-testid="file-template-no-ai"]').text()).toBe('fileTemplates.noAiChip')
  })

  it('says so when there is none', async () => {
    stubApi(() => ({ templates: [], canEdit: true }))
    const w = mountIt(FileTemplates, {})
    await flushPromises()
    expect(w.get('[data-testid="file-templates-empty"]').text()).toBe('fileTemplates.empty')
  })
})
