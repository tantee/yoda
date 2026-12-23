// @vitest-environment happy-dom
import type { OutsideResultOutcome } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, onMounted, ref, watch } from 'vue'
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

function mountWith(responses: Record<string, (body: unknown) => unknown>, props: Record<string, unknown> = {}) {
  const api = vi.fn(async (url: string, opts?: { method?: string; body?: unknown }) => {
    const key = `${opts?.method ?? 'GET'} ${url}`
    if (!(key in responses)) throw new Error(`unexpected ${key}`)
    return responses[key]!(opts?.body)
  })
  vi.stubGlobal('useApi', () => api)
  vi.stubGlobal('errorKey', () => 'errors.generic')
  for (const [k, fn] of Object.entries({ ref, computed, watch, onMounted, useI18n })) vi.stubGlobal(k, fn)
  const w = mount(OutsideResult as never, {
    props: { taskId: 't1', canBrief: true, canPaste: true, seed: null, ...props },
    global: { plugins: [createVuetify({ components, directives })] },
    attachTo: document.body,
  })
  return { w, api }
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
  })
})
