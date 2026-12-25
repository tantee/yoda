// @vitest-environment happy-dom
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { flushPromises, mount } from '@vue/test-utils'
import { AttachmentKnowledgeReason, AttachmentKnowledgeState, KnowledgeScreeningBlock, type Attachment, type AttachmentKnowledge, type KnowledgeEntry } from '@yoda/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, onMounted, ref, watch } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import KnowledgeFiles from '../app/components/project/KnowledgeFiles.vue'
import { errorKey } from '../app/utils/errors'
import { fileReasonKey, splitFiles } from '../app/utils/knowledgeFiles'

/** 1.122.0: the project's files on the Knowledge tab, screened by the AI. */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

const load = (l: string) => JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), `../i18n/locales/${l}.json`), 'utf8'))
const en = load('en')
const words = (m: unknown, key: string, args: Record<string, unknown> = {}): string => {
  const v = key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], m)
  if (typeof v !== 'string') throw new Error(`no words for ${key}`)
  return v.replace(/\{(\w+)\}/g, (_, k) => String(args[k]))
}

let n = 0
const file = (fileName: string, k: Partial<AttachmentKnowledge>, over: Partial<Attachment> = {}) =>
  ({ id: `f${++n}`, fileName, sizeBytes: 2048, uploadedByName: 'Dev', createdAt: '2026-12-01T00:00:00Z', noAi: false, hasText: true, knowledge: { state: 'waiting', reason: null, note: null, by: null, at: null, entryId: null, ...k }, ...over }) as Attachment
const entries = [{ id: 'e1', title: 'Appointment test results' }, { id: 'e2', title: 'Interface spec' }] as KnowledgeEntry[]
const FILES = () => [
  file('run-2.txt', { state: 'summarized', by: 'ai', entryId: 'e1' }),
  file('spec.md', { state: 'kept', by: 'person', reason: 'person', entryId: 'e2' }),
  file('model.json', { state: 'skipped', by: 'ai', reason: 'ai', note: 'Raw design data' }),
  file('run-1.txt', { state: 'summarized', by: 'ai', entryId: 'e1' }),
  file('copy.txt', { state: 'skipped', by: 'rule', reason: 'duplicate' }),
  file('screen.png', { state: 'raw', reason: 'no_text' }, { hasText: false }),
  file('new.txt', {}),
]

async function show(opts: { files?: Attachment[]; screening?: unknown; canDecide?: boolean; canManage?: boolean; fail?: unknown } = {}) {
  const files = opts.files ?? FILES()
  const api = vi.fn(async (url: string, init?: { method?: string; body?: unknown }) => {
    if (init?.method && opts.fail) throw opts.fail
    if (init?.method === 'PATCH') {
      const f = files.find(x => url === `/attachments/${x.id}`)!
      const b = init.body as { knowledge?: string; noAi?: boolean }
      if (b.knowledge) f.knowledge = { ...f.knowledge!, state: b.knowledge === 'keep' ? 'kept' : 'skipped', reason: 'person', by: 'person', note: null, entryId: b.knowledge === 'keep' ? 'e2' : null }
      if (b.noAi !== undefined) f.noAi = b.noAi
      return f
    }
    if (init?.method === 'POST') return undefined
    if (url.endsWith('/screening')) return opts.screening ?? { waiting: 1, blocked: null }
    return files.map(f => ({ ...f }))
  })
  const download = vi.fn(async () => undefined)
  vi.stubGlobal('useApi', () => api)
  vi.stubGlobal('useUpload', () => ({ download }))
  vi.stubGlobal('useI18n', () => ({ t: (k: string, a?: Record<string, unknown>) => words(en, k, a) }))
  vi.stubGlobal('useDateFormat', () => ({ date: (s: string) => s.slice(0, 10) }))
  vi.stubGlobal('errorKey', errorKey)
  for (const [k, fn] of Object.entries({ ref, computed, watch, onMounted })) vi.stubGlobal(k, fn)
  const w = mount(KnowledgeFiles as never, {
    props: { projectId: 'p1', entries, canDecide: opts.canDecide ?? true, canManage: opts.canManage ?? false },
    global: { plugins: [createVuetify({ components, directives })], stubs: { StatusChip: { props: ['kind', 'value'], template: '<i>{{ kind }}:{{ value }}</i>' } } },
    attachTo: document.body,
  })
  await flushPromises()
  const names = (within = '') => w.findAll(`${within} [data-testid="attachment-row"]`).map(r => r.get('.font-weight-medium').text())
  const rowOf = (name: string) => w.findAll('[data-testid="attachment-row"]').find(r => r.text().includes(name))!
  return { w, api, download, names, rowOf }
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('the files of the Knowledge tab', () => {
  it('shows the files that are knowledge, under their entry; the rest is folded with its number', async () => {
    const { w, names } = await show()
    expect(names()).toEqual(['run-2.txt', 'run-1.txt', 'spec.md'])
    expect(w.get('[data-testid="files-known"]').text()).toBe('3')
    const groups = w.findAll('[data-testid="file-group"]')
    expect(groups).toHaveLength(2)
    expect(groups[0]!.text()).toContain('AI summary of 2 files')
    expect(groups[0]!.get('[data-testid="file-entry"]').attributes('href')).toBe('/projects/p1/knowledge/e1')
    await groups[0]!.get('[data-testid="file-entry"]').trigger('click')
    expect(w.emitted('open')).toEqual([['e1']])

    const toggle = w.get('[data-testid="files-rest-toggle"]')
    expect(toggle.text()).toBe('Raw files and files AI left out (4)')
    expect(toggle.attributes('aria-expanded')).toBe('false')
    await toggle.trigger('click')
    expect(toggle.attributes('aria-expanded')).toBe('true')
    expect(names('[data-testid="files-rest"]')).toEqual(['model.json', 'copy.txt', 'screen.png', 'new.txt'])
    expect(w.findAll('[data-testid="files-rest"] [data-testid="file-why"]').map(x => x.text())).toEqual(['Raw design data', 'Same text as another file.', 'No readable text, such as an image.'])
    w.unmount()
  })

  it('a person keeps a left-out file and leaves out a kept one; the counts follow', async () => {
    const { w, api, rowOf } = await show()
    await w.get('[data-testid="files-rest-toggle"]').trigger('click')
    // No text to keep: no button. Left out already: only "keep".
    expect(rowOf('screen.png').find('[data-testid="file-keep"]').exists()).toBe(false)
    expect(rowOf('copy.txt').find('[data-testid="file-skip"]').exists()).toBe(false)
    await rowOf('model.json').get('[data-testid="file-keep"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(expect.stringMatching(/^\/attachments\//), { method: 'PATCH', body: { knowledge: 'keep' } })
    expect(w.get('[data-testid="files-known"]').text()).toBe('4')
    expect(w.get('[data-testid="files-rest-toggle"]').text()).toContain('(3)')
    expect(w.emitted('changed')).toHaveLength(1)
    await rowOf('spec.md').get('[data-testid="file-skip"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="files-known"]').text()).toBe('3')
    w.unmount()
  })

  it('keeps the "No AI" box and the download on every row', async () => {
    const { w, api, download, rowOf } = await show()
    await rowOf('spec.md').get('input[type="checkbox"]').setValue(true)
    await flushPromises()
    expect(api).toHaveBeenCalledWith(expect.any(String), { method: 'PATCH', body: { noAi: true } })
    await rowOf('spec.md').get('[data-testid="attachment-download"]').trigger('click')
    expect(download).toHaveBeenCalledWith(expect.any(String), 'spec.md')
    w.unmount()
  })

  it('says how many files wait and why; only a PM starts it by hand', async () => {
    const pm = await show({ canManage: true, screening: { waiting: 40, blocked: null } })
    expect(pm.w.get('[data-testid="files-waiting"]').text()).toContain('40 files are waiting')
    await pm.w.get('[data-testid="files-screen-now"]').trigger('click')
    await flushPromises()
    expect(pm.api).toHaveBeenCalledWith('/projects/p1/knowledge/screening', { method: 'POST' })
    expect(pm.w.get('[data-testid="files-waiting-why"]').text()).toBe('AI has started.')
    pm.w.unmount()
    const dev = await show()
    expect(dev.w.find('[data-testid="files-screen-now"]').exists()).toBe(false)
    dev.w.unmount()
    const off = await show({ canManage: true, screening: { waiting: 2, blocked: 'ai_unavailable' } })
    expect(off.w.get('[data-testid="files-waiting-why"]').text()).toContain('AI is not set up')
    expect(off.w.find('[data-testid="files-screen-now"]').exists()).toBe(false)
    off.w.unmount()
  })

  it('a refusal shows in words; a reader who may not decide has no buttons', async () => {
    const { w } = await show({ canManage: true, fail: { statusCode: 409, data: { error: 'invalid_state', reason: 'screening_budget' } } })
    await w.get('[data-testid="files-screen-now"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="files-error"]').text()).toContain('budget for this month is used up')
    w.unmount()
    const r = await show({ canDecide: false })
    expect(r.w.find('[data-testid="file-skip"]').exists()).toBe(false)
    r.w.unmount()
  })

  it('pages and searches a long list of raw files', async () => {
    const { w, names } = await show({ files: Array.from({ length: 45 }, (_, i) => file(`log-${i}.txt`, { state: 'skipped', reason: 'ai', by: 'ai' })), screening: { waiting: 0, blocked: null } })
    expect(w.find('[data-testid="files-waiting"]').exists()).toBe(false)
    expect(w.get('[data-testid="files-none-kept"]').exists()).toBe(true)
    await w.get('[data-testid="files-rest-toggle"]').trigger('click')
    expect(names()).toHaveLength(20)
    await w.get('[data-testid="files-rest-more"]').trigger('click')
    expect(names()).toHaveLength(40)
    await w.get('[data-testid="files-find"] input').setValue('LOG-44')
    expect(names()).toEqual(['log-44.txt'])
    w.unmount()
  })
})

it('a kept file whose entry is not loaded still shows, by its own name', () => {
  const { groups } = splitFiles([file('a.txt', { state: 'kept', entryId: 'gone' }), file('b.txt', { state: 'kept' })], entries)
  expect(groups.map(g => [g.entryId, g.title])).toEqual([['gone', 'a.txt'], [null, 'b.txt']])
})

it('every state, reason and hold-up has words in both languages', () => {
  for (const m of [en, load('th')]) {
    for (const s of AttachmentKnowledgeState.options) expect(words(m, `chip.knowledgeFile.${s}`)).toBeTruthy()
    for (const reason of AttachmentKnowledgeReason.options)
      for (const state of AttachmentKnowledgeState.options) {
        const key = fileReasonKey({ state, reason, note: null, by: null, at: null, entryId: null })
        if (key) expect(words(m, key)).toBeTruthy()
      }
    for (const b of KnowledgeScreeningBlock.options) {
      const key = errorKey({ statusCode: 409, data: { error: 'invalid_state', reason: `screening_${b}` } })
      expect(key).toBe(`knowledge.files.blocked.${b}`)
      expect(words(m, key)).toBeTruthy()
    }
    for (const e of ['screened', 'retired']) expect(m.events.knowledge[e]).toBeTruthy()
  }
})
