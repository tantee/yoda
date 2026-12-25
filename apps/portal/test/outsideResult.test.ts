// @vitest-environment happy-dom
import type { Attachment, ExpectedResult, OutsideLinkIssued, OutsideLinkView, OutsideResultOutcome } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import OutsideResult from '../app/components/task/OutsideResult.vue'
import { useI18n } from './support/imports'

/** 1.86: the brief for working outside Yoda, and วางผลงาน (paste the result back). */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

const outcome = (o: Partial<OutsideResultOutcome> = {}): OutsideResultOutcome => ({ ok: true, data: null, text: '', files: [], blocking: [], warnings: [], notes: [], applied: false, needsReason: false, ...o })

const file = (id: string, fileName: string, o: Partial<Attachment> = {}): Attachment => ({
  id,
  projectId: 'p1',
  conversationId: null,
  workItemId: null,
  taskId: 't1',
  fileName,
  contentType: 'text/plain',
  sizeBytes: 12,
  noAi: false,
  hasText: true,
  uploadedById: 'ba1',
  uploadedByName: 'BA',
  createdAt: '2026-12-23T10:00:00Z',
  role: null,
  purgedAt: null,
  capture: null,
  ...o,
})

const linkView = (state: OutsideLinkView['state'], o: Partial<OutsideLinkView> = {}): OutsideLinkView => ({
  id: 'l1',
  state,
  createdAt: '2026-12-23T10:00:00Z',
  expiresAt: '2026-12-24T10:00:00Z',
  revokedAt: state === 'revoked' ? '2026-12-23T11:00:00Z' : null,
  revokedReason: state === 'revoked' ? 'by_person' : null,
  resultPostedAt: null,
  fileCount: 0,
  maxFiles: 20,
  ...o,
})

const issuedLink = (token: string, link = linkView('active')): OutsideLinkIssued => ({
  link,
  token,
  url: 'http://localhost:3000/api/outside/handback',
  tokenUrl: `http://localhost:3000/api/outside/handback/${token}`,
  instruction: `Authorization: Bearer ${token}\nPOST http://localhost:3000/api/outside/handback`,
})

function mountWith(
  responses: Record<string, (body: unknown) => unknown>,
  props: Record<string, unknown> = {},
  uploads: { uploadDraftFile?: (taskId: string, file: File, opts?: { noAi?: boolean }) => Promise<Attachment>; removeDraftFile?: (taskId: string, id: string) => Promise<void> } = {},
) {
  const api = vi.fn(async (url: string, opts?: { method?: string; body?: unknown }) => {
    const key = `${opts?.method ?? 'GET'} ${url}`
    if (!(key in responses)) throw new Error(`unexpected ${key}`)
    return responses[key]!(opts?.body)
  })
  const uploadDraftFile = vi.fn(uploads.uploadDraftFile ?? (async () => file('f-new', 'file.txt')))
  const removeDraftFile = vi.fn(uploads.removeDraftFile ?? (async () => undefined))
  vi.stubGlobal('useApi', () => api)
  vi.stubGlobal('errorKey', () => 'errors.generic')
  for (const [k, fn] of Object.entries({ ref, computed, watch, onMounted, onBeforeUnmount, useI18n })) vi.stubGlobal(k, fn)
  vi.stubGlobal('useUpload', () => ({ uploadDraftFile, removeDraftFile }))
  const w = mount(OutsideResult as never, {
    props: { taskId: 't1', canBrief: true, canPaste: true, seed: null, ...props },
    global: { plugins: [createVuetify({ components, directives })] },
    attachTo: document.body,
  })
  return { w, api, uploadDraftFile, removeDraftFile }
}

async function choose(w: ReturnType<typeof mountWith>['w'], files: File[]) {
  const input = w.get('[data-testid="outside-file-input"]')
  Object.defineProperty(input.element, 'files', { value: files, configurable: true })
  await input.trigger('change')
  await flushPromises()
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('OutsideResult', () => {
  it('fetches the brief with the form seed; a no-AI brief is copied only after the promise (D18)', async () => {
    const seed = { view: 'requirements', version: 1, stories: [], outOfScope: [], openQuestions: [] }
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const { w, api } = mountWith({ 'POST /tasks/t1/outside/brief': () => ({ markdown: '# T-1 brief', fileName: 'T-1-brief.md', personOnly: true, sensitive: false }) }, { seed })
    await w.get('[data-testid="outside-brief"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/tasks/t1/outside/brief', { method: 'POST', body: { seed } })
    expect(w.get('[data-testid="outside-brief-ready"]').attributes('data-person-only')).toBe('true')
    expect(w.get('[data-testid="outside-brief-copy"]').attributes('disabled')).toBeDefined()
    await w.get('[data-testid="outside-brief-promise"] input').setValue(true)
    expect(w.get('[data-testid="outside-brief-copy"]').attributes('disabled')).toBeUndefined()
    await w.get('[data-testid="outside-brief-copy"]').trigger('click')
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith('# T-1 brief')
  })

  it('shows what is missing; warnings need a reason, then the result goes to the draft', async () => {
    const warn = { key: 'check:ac', th: 'ทุกเรื่องมีเกณฑ์ยอมรับ 2 ข้อขึ้นไป', en: 'Every story has two or more acceptance criteria' }
    const bodies: unknown[] = []
    let round = 0
    const { w } = mountWith({
      'POST /tasks/t1/outside/result': (body) => {
        bodies.push(body)
        round++
        if (round === 1) return outcome({ ok: false, blocking: [{ key: 'form', th: 'ข้อมูลไม่ตรงกับแบบฟอร์ม', en: 'Expected array', path: 'data.stories[0].ac' }] })
        if (round === 2) return outcome({ warnings: [warn], needsReason: true })
        return outcome({ warnings: [warn], applied: true, notes: [{ key: 'attach_file', th: 'แนบไฟล์ minutes.docx ที่หน้างานก่อนส่งงาน', en: 'Attach' }] })
      },
    })
    await w.get('[data-testid="outside-paste"]').trigger('click')
    expect(w.get('[data-testid="outside-paste-hint"]').text()).toBe('outside.pasteHint')
    await w.get('[data-testid="outside-paste-text"] textarea').setValue('```yoda-result\n{}\n```')
    await w.get('[data-testid="outside-paste-check"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="outside-paste-blocking"]').text()).toContain('ข้อมูลไม่ตรงกับแบบฟอร์ม (data.stories[0].ac)')
    expect(w.find('[data-testid="outside-paste-keep"]').exists()).toBe(false)

    await w.get('[data-testid="outside-paste-check"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="outside-paste-warnings"]').text()).toContain('เกณฑ์ยอมรับ')
    expect(w.get('[data-testid="outside-paste-keep"]').attributes('disabled')).toBeDefined()
    await w.get('[data-testid="outside-paste-reason"] input').setValue('criteria come Monday')
    await w.get('[data-testid="outside-paste-keep"]').trigger('click')
    await flushPromises()
    expect(bodies[2]).toEqual({ bundle: '```yoda-result\n{}\n```', reason: 'criteria come Monday' })
    expect(w.find('[data-testid="outside-paste-applied"]').exists()).toBe(true)
    expect(w.get('[data-testid="outside-paste-applied"]').text()).toContain('outside.pasteAppliedText')
    expect(w.get('[data-testid="outside-paste-warnings"]').text()).toContain('เกณฑ์ยอมรับ')
    expect(w.get('[data-testid="outside-paste-notes"]').text()).toContain('minutes.docx')
    expect(w.emitted('pasted')).toHaveLength(1)
  })

  it('says a recognized form result was applied to the form', async () => {
    const { w } = mountWith({
      'POST /tasks/t1/outside/result': () => outcome({ data: { view: 'requirements', version: 1, stories: [], outOfScope: [], openQuestions: [] }, text: 'Notes', applied: true }),
    })
    await w.get('[data-testid="outside-paste"]').trigger('click')
    await w.get('[data-testid="outside-paste-text"] textarea').setValue('{"view":"requirements","stories":[]}')
    await w.get('[data-testid="outside-paste-check"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="outside-paste-applied"]').text()).toBe('outside.pasteAppliedForm')
  })

  it('offers only what the person may do', async () => {
    const { w } = mountWith({}, { canBrief: false, canPaste: false })
    expect(w.find('[data-testid="outside-brief"]').exists()).toBe(false)
    expect(w.find('[data-testid="outside-paste"]').exists()).toBe(false)
    expect(w.find('[data-testid="outside-paste-hint"]').exists()).toBe(false)
    expect(w.find('[data-testid="outside-files"]').exists()).toBe(false)
    expect(w.find('[data-testid="outside-link"]').exists()).toBe(false)
  })

  it('1.117.11: adds result files from the picker/drop zone to the draft, lists them and removes them', async () => {
    const made = file('f1', 'minutes.txt')
    const { w, uploadDraftFile, removeDraftFile } = mountWith({}, { canBrief: false }, { uploadDraftFile: async () => made })
    expect(w.get('[data-testid="outside-files"]').text()).toContain('outside.filesNote')
    expect(w.find('[data-testid="outside-file-list"]').exists()).toBe(false)
    const f = new File(['hello'], 'minutes.txt', { type: 'text/plain' })
    await choose(w, [f])
    expect(uploadDraftFile).toHaveBeenCalledWith('t1', f, { noAi: false })
    expect(w.get('[data-testid="outside-file-list"]').text()).toContain('minutes.txt')
    expect(w.get('[data-testid="outside-files"]').text()).toContain('outside.filesNeedSubmit')
    expect(w.emitted('files')?.at(-1)).toEqual([[made]])

    // A no-AI project: every file is kept from AI (the server forces it too).
    const noAi = mountWith({}, { canBrief: false, noAi: true }, { uploadDraftFile: async () => made })
    expect(noAi.w.find('[data-testid="outside-files-no-ai"]').exists()).toBe(true)
    await choose(noAi.w, [f])
    expect(noAi.uploadDraftFile).toHaveBeenCalledWith('t1', f, { noAi: true })
    expect(noAi.w.find('[data-testid="outside-files-keep"]').exists()).toBe(false)
    noAi.w.unmount()

    // Remove: the file goes from the draft.
    await w.get('[data-testid="outside-file-chip"] .v-chip__close').trigger('click')
    await flushPromises()
    expect(removeDraftFile).toHaveBeenCalledWith('t1', 'f1')
    expect(w.find('[data-testid="outside-file-list"]').exists()).toBe(false)
    expect(w.emitted('files')?.at(-1)).toEqual([[]])
  })

  it('1.117.15: a file already removed in another tab leaves the list; another failure keeps it', async () => {
    let key = 'errors.generic'
    const { w } = mountWith({}, { canBrief: false, draftFiles: [file('f1', 'minutes.txt')] }, { removeDraftFile: async () => { throw Object.assign(new Error('x'), { key }) } })
    const remove = async () => {
      await w.get('[data-testid="outside-file-chip"] .v-chip__close').trigger('click')
      await flushPromises()
    }
    await remove()
    expect(w.text()).toContain('errors.generic')
    expect(w.emitted('files')).toBeUndefined()
    key = 'errors.notFound'
    await remove()
    expect(w.find('[data-testid="outside-file-list"]').exists()).toBe(false)
    expect(w.emitted('files')).toEqual([[[]]])
  })

  it('1.117.11: files the result names are matched or offered for upload, never silently assumed attached', async () => {
    const expected = {
      schema: 'yoda-expected/1',
      kind: 'text',
      outputs: [{ kind: 'files', files: [{ name: 'minutes.docx' }] }],
      checks: [],
      doneWhen: null,
      language: { team: 'th', work: 'en' },
    } as unknown as ExpectedResult
    const good = new File(['doc'], 'minutes.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' })
    const made = file('f2', 'minutes.docx')
    // Already in the draft: matched.
    const matched = mountWith({}, { canBrief: false, expected, draftFiles: [file('f1', 'minutes.docx')] })
    expect(matched.w.get('[data-testid="outside-named-files"]').text()).toContain('minutes.docx')
    expect(matched.w.find('[data-testid="outside-named-matched"]').exists()).toBe(true)
    expect(matched.w.find('[data-testid="outside-named-upload"]').exists()).toBe(false)
    matched.w.unmount()

    // Missing: named with a warning and its own upload button; a wrong file name is refused before uploading.
    const { w, uploadDraftFile } = mountWith({}, { canBrief: false, expected, draftFiles: [] }, { uploadDraftFile: async () => made })
    expect(w.find('[data-testid="outside-named-missing"]').exists()).toBe(true)
    await w.get('[data-testid="outside-named-upload"]').trigger('click')
    await choose(w, [new File(['x'], 'other.txt', { type: 'text/plain' })])
    expect(w.text()).toContain('outside.fileNameMismatch')
    expect(uploadDraftFile).not.toHaveBeenCalled()
    await w.get('[data-testid="outside-named-upload"]').trigger('click')
    await choose(w, [good])
    expect(uploadDraftFile).toHaveBeenCalledWith('t1', good, { noAi: false })
    expect(w.find('[data-testid="outside-named-matched"]').exists()).toBe(true)
    expect(w.find('[data-testid="outside-named-missing"]').exists()).toBe(false)
  })

  it('1.117.11: creates, copies, regenerates and revokes a temporary hand-back link (token shown once)', async () => {
    const writeText = vi.fn(async () => undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    let round = 0
    const { w, api } = mountWith(
      {
        'POST /tasks/t1/outside/link': () => {
          round++
          return issuedLink(`yoda_ob_${round}`, linkView('active', round > 1 ? { id: 'l2' } : {}))
        },
        'POST /tasks/t1/outside/link/revoke': () => ({ link: linkView('revoked') }),
      },
      { canBrief: false, canLink: true, link: null },
    )
    expect(w.find('[data-testid="outside-link-issued"]').exists()).toBe(false)
    await w.get('[data-testid="outside-link-create"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/tasks/t1/outside/link', { method: 'POST' })
    expect(w.get('[data-testid="outside-link-url"]').text()).toBe('http://localhost:3000/api/outside/handback/yoda_ob_1')
    expect(w.get('[data-testid="outside-link-instruction"]').text()).toContain('Bearer yoda_ob_1')
    await w.get('[data-testid="outside-link-copy"]').trigger('click')
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith('http://localhost:3000/api/outside/handback/yoda_ob_1')
    expect(w.get('[data-testid="outside-link-copy"]').text()).toBe('outside.copied')
    await w.get('[data-testid="outside-link-copy-instruction"]').trigger('click')
    await flushPromises()
    expect(writeText).toHaveBeenLastCalledWith(expect.stringContaining('yoda_ob_1'))

    // The link is active: regenerate is offered; a new token replaces the shown one.
    expect(w.get('[data-testid="outside-link-status"]').attributes('data-state')).toBe('active')
    expect(w.find('[data-testid="outside-link-create"]').exists()).toBe(false)
    await w.get('[data-testid="outside-link-regenerate"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledTimes(2)
    expect(w.get('[data-testid="outside-link-url"]').text()).toContain('yoda_ob_2')

    // Revoke: status says revoked, the token block is gone and create is offered again.
    await w.get('[data-testid="outside-link-revoke"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/tasks/t1/outside/link/revoke', { method: 'POST' })
    expect(w.get('[data-testid="outside-link-status"]').attributes('data-state')).toBe('revoked')
    expect(w.find('[data-testid="outside-link-revoke"]').exists()).toBe(false)
    expect(w.find('[data-testid="outside-link-issued"]').exists()).toBe(false)
    expect(w.find('[data-testid="outside-link-create"]').exists()).toBe(true)
  })

  it('1.117.11: link status is shown only where hand-back applies, without any token; a planner may only end it', () => {
    const hidden = mountWith({}, { canPaste: false, canLink: false, link: linkView('active') })
    expect(hidden.w.find('[data-testid="outside-link"]').exists()).toBe(false)
    hidden.w.unmount()

    const noLink = mountWith({}, { canPaste: true, canLink: false, link: null })
    expect(noLink.w.find('[data-testid="outside-link"]').exists()).toBe(false)
    noLink.w.unmount()

    const status = mountWith({}, { canPaste: true, canLink: false, link: linkView('active', { resultPostedAt: '2026-12-23T10:30:00Z', fileCount: 2 }) })
    expect(status.w.find('[data-testid="outside-link-create"]').exists()).toBe(false)
    expect(status.w.find('[data-testid="outside-link-regenerate"]').exists()).toBe(false)
    expect(status.w.find('[data-testid="outside-link-revoke"]').exists()).toBe(true)
    expect(status.w.get('[data-testid="outside-link-status"]').text()).toContain('outside.linkFiles')
    expect(status.w.find('[data-testid="outside-link-issued"]').exists()).toBe(false)
    status.w.unmount()

    const planner = mountWith({}, { canBrief: false, canPaste: false, canLink: false, canRevokeLink: true, link: linkView('active') })
    expect(planner.w.find('[data-testid="outside-link-revoke"]').exists()).toBe(true)
    expect(planner.w.find('[data-testid="outside-link-regenerate"]').exists()).toBe(false)
    expect(planner.w.find('[data-testid="outside-files"]').exists()).toBe(false)
  })

  const proposal = { id: 'p1', postedAt: '2026-12-23T10:30:00Z', data: null, text: 'What the AI wrote', files: ['minutes.docx'], warnings: [{ key: 'check:ac', th: 'เกณฑ์น้อย', en: 'Few criteria' }], notes: [], needsReason: true }

  it('1.117.11: a result the AI posted is shown and used only when the person says so, with their reason for its warnings', async () => {
    const order: string[] = []
    const { w, api } = mountWith(
      { 'POST /tasks/t1/outside/proposal': () => (order.push('use'), { applied: true }) },
      { proposal, flush: async () => (order.push('save'), true) },
    )
    expect(w.get('[data-testid="outside-proposal-text"]').text()).toContain('What the AI wrote')
    expect(w.get('[data-testid="outside-proposal-warnings"]').text()).toContain('เกณฑ์น้อย')
    expect(w.get('[data-testid="outside-named-files"]').text()).toContain('minutes.docx')
    expect(w.emitted('pasted')).toBeUndefined()
    expect(w.get('[data-testid="outside-proposal-use"]').attributes('disabled')).toBeDefined()
    await w.get('[data-testid="outside-proposal-reason"] input').setValue('fine for now')
    await w.get('[data-testid="outside-proposal-use"]').trigger('click')
    await flushPromises()
    // What is typed is saved first: the server keeps that copy.
    expect(order).toEqual(['save', 'use'])
    expect(api).toHaveBeenCalledWith('/tasks/t1/outside/proposal', { method: 'POST', body: { action: 'use', id: 'p1', reason: 'fine for now' } })
    expect(w.emitted('pasted')).toHaveLength(1)
  })

  it('1.117.11: nothing is replaced when the typing could not be saved; dismissing and bringing the draft back', async () => {
    const failing = mountWith({}, { proposal: { ...proposal, warnings: [], needsReason: false }, flush: async () => false })
    await failing.w.get('[data-testid="outside-proposal-use"]').trigger('click')
    await flushPromises()
    expect(failing.api).not.toHaveBeenCalled()
    expect(failing.w.text()).toContain('outside.saveFirst')
    expect(failing.w.emitted('pasted')).toBeUndefined()
    failing.w.unmount()

    const { w, api } = mountWith({ 'POST /tasks/t1/outside/proposal': (b) => ({ applied: (b as { action: string }).action === 'restore' }) }, { proposal, canRestore: true })
    await w.get('[data-testid="outside-proposal-dismiss"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenLastCalledWith('/tasks/t1/outside/proposal', { method: 'POST', body: { action: 'dismiss', id: 'p1' } })
    expect(w.emitted('refresh')).toHaveLength(1)
    expect(w.emitted('pasted')).toBeUndefined()
    await w.get('[data-testid="outside-restore-btn"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenLastCalledWith('/tasks/t1/outside/proposal', { method: 'POST', body: { action: 'restore' } })
    expect(w.emitted('pasted')).toHaveLength(1)
  })
})
