// @vitest-environment happy-dom
import type { Discussion } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as vue from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import en from '../i18n/locales/en.json'
import th from '../i18n/locales/th.json'
import { errorKey } from '../app/utils/errors'
import { useI18n } from './support/imports'

/** Recording a decision (1.128.4): the text is an optional detail once an option that says enough is chosen. */
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

const point = (options: { key: string; title: string; needsDetail?: boolean }[]): Discussion => ({
  id: 'd1', question: 'กฎ 3 ข้อถูกต้องไหม', state: 'open', voteCounts: {}, myVote: null, decidedOptionKey: null,
  brief: { context: '', options: options.map(o => ({ pros: '', cons: '', ...o })), recommendation: '', recommendedKey: null, source: 'person', status: 'ready', failReason: null },
}) as unknown as Discussion
const OPTIONS = [{ key: 'ok', title: 'ถูกต้องทั้ง 3 ข้อ' }, { key: 'fix', title: 'มีข้อที่ต้องแก้', needsDetail: true }]

async function open(options = OPTIONS, fail?: unknown) {
  const api = vi.fn(async (_url: string, _opts?: { body?: unknown }) => {
    if (fail) throw fail
  })
  for (const k of ['ref', 'computed', 'watch'] as const) vi.stubGlobal(k, vue[k])
  for (const [k, v] of Object.entries({ useI18n, useApi: () => api, errorKey })) vi.stubGlobal(k, v)
  const Dialog = (await import('../app/components/discussions/DecideDialog.vue')).default
  const w = mount(Dialog as never, {
    props: { modelValue: false, discussion: point(options) } as never,
    global: { plugins: [createVuetify({ components, directives })], stubs: { AppDialog: { template: '<div><slot /><slot name="actions" /></div>' } } },
    attachTo: document.body,
  })
  await w.setProps({ modelValue: true } as never)
  const field = () => w.find('[data-testid="decide-text"]')
  const pick = async (i: number) => {
    await w.findAll('input[type="radio"]')[i]!.setValue(true)
    await flushPromises()
  }
  const save = async () => {
    await w.find('[data-testid="decide-submit"]').trigger('click')
    await flushPromises()
  }
  return { w, api, field, pick, save }
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('record the decision', () => {
  it('an option chosen: the text is optional, and nothing is sent for it when left out', async () => {
    const { w, api, field, pick, save } = await open()
    await pick(0)
    expect(field().text()).toContain('discussions.decide.detailOptional')
    expect(field().text()).toContain('discussions.decide.detailHint')
    await save()
    expect(api).toHaveBeenCalledWith('/discussions/d1/decide', { method: 'POST', body: { optionKey: 'ok' } })
    expect(w.emitted('decided')).toHaveLength(1)
  })

  it('no option chosen, or none to choose: the text is required, and the error waits for the first save', async () => {
    for (const options of [OPTIONS, []]) {
      const { w, api, field, save } = await open(options)
      expect(field().text()).toContain('discussions.decide.textRequired')
      expect(field().text()).not.toContain('discussions.decide.textMissing')
      await save()
      expect(field().text()).toContain('discussions.decide.textMissing')
      expect(api).not.toHaveBeenCalled()
      w.unmount()
    }
  })

  it('an option marked as needing a detail says so and is not saved without one', async () => {
    const { w, api, field, pick, save } = await open()
    expect(w.findAll('[data-testid="decide-needs-detail"]')).toHaveLength(1)
    await save() // no option yet: the error shows …
    await pick(1)
    // … and goes away with another choice, until it is tried.
    expect(field().text()).toContain('discussions.decide.detailRequired')
    expect(field().text()).not.toContain('Missing')
    await save()
    expect(field().text()).toContain('discussions.decide.detailMissing')
    expect(api).not.toHaveBeenCalled()
    await field().find('textarea').setValue(' ข้อ 2 ')
    await save()
    expect(api).toHaveBeenCalledWith('/discussions/d1/decide', { method: 'POST', body: { decision: 'ข้อ 2', optionKey: 'fix' } })
  })

  it('core refusing a missing detail (the option was marked meanwhile) is said in words', async () => {
    const { w, pick, save } = await open(OPTIONS, { statusCode: 422, data: { error: 'invalid_state', reason: 'decision_detail_required' } })
    await pick(0)
    await save()
    expect(w.find('[data-testid="decide-error"]').text()).toBe('discussions.decide.detailMissing')
  })

  it('every text exists in both languages', () => {
    for (const m of [th, en]) {
      const d = m.discussions.decide as Record<string, string>
      for (const k of ['textRequired', 'textHint', 'textMissing', 'detailOptional', 'detailHint', 'detailRequired', 'detailRequiredHint', 'detailMissing', 'needsDetail']) expect(d[k], k).toBeTruthy()
      expect((m.discussions as unknown as Record<string, string>).needsDetail).toBeTruthy()
    }
  })
})
