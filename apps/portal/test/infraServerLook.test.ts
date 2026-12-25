// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { LookOffer, LookSessionView, LookSettings } from '@yoda/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as vue from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import ServerLookStart from '../app/components/infra/ServerLookStart.vue'
import ServerLookCard from '../app/components/settings/ServerLookCard.vue'
import { setApiResponder, testRoute, useDateFormat, useI18n } from './support/imports'

/** Looking sessions (1.127.0): the start card, the session's page, the setting. */
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never
globalThis.visualViewport ??= new EventTarget() as never

const ID = '11111111-1111-4111-8111-111111111111'
const LOOK = '22222222-2222-4222-8222-222222222222'
const offer = (over: Partial<LookOffer> = {}): LookOffer => ({ assetId: ID, assetName: 'web-1', problems: [], patient: { answer: 'no', linked: false, byName: 'Ann', at: '2026-12-01T00:00:00Z', signs: [], factsMissing: false, canAnswer: true }, commands: false, provider: 'anthropic', maxItems: 40, minutes: 30, outputDays: 30, terms: 'a'.repeat(64), ...over })
const session = (over: Partial<LookSessionView> = {}) => ({ id: LOOK, assetId: ID, assetName: 'web-1', question: 'why full', status: 'ended', endReason: 'done', endDetail: null, startedByName: 'Ann', startedAt: '2026-12-01T00:00:00Z', scope: { appLogs: false, names: false }, sandbox: { state: 'ok', systemd: 252 }, items: [], maxItems: 40, sentChars: 10, model: 'm', finding: null, canStop: false, canDelete: false, ...over }) as unknown as LookSessionView
const step = (over: Record<string, unknown> = {}) => ({ id: ID, seq: 1, kind: 'command', text: 'du -sh /var', why: 'sizes', status: 'done', exitCode: 0, output: 'x', cut: false, hiddenLines: 0, outputGone: null, stopped: true, startedAt: null, finishedAt: null, ...over })

let sent: { url: string; method: string; body?: Record<string, unknown> }[]
let answer: (url: string, method: string) => unknown
const went: string[] = []
const api = async (url: string, opts: { method?: string; body?: Record<string, unknown> } = {}) => {
  const method = opts.method ?? 'GET'
  if (method !== 'GET') sent.push({ url, method, body: opts.body })
  const a = answer(url, method)
  if (a instanceof Error) throw a
  return structuredClone(vue.toRaw(a))
}
let w: VueWrapper
const settle = async () => {
  for (let i = 0; i < 8; i++) await flushPromises()
}
const at = (id: string) => w.find(`[data-testid="${id}"]`)
const press = async (id: string) => {
  await at(id).trigger('click')
  await settle()
}
async function open(c: unknown, props: Record<string, unknown> = {}) {
  w = mount(c as never, {
    props: props as never,
    global: {
      plugins: [createVuetify({ components })],
      stubs: { NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' }, ErrorState: true, SkeletonList: true, PageHeader: { template: '<div><slot name="context" /><slot name="actions" /></div>' }, ConfirmDialog: { props: ['modelValue'], emits: ['confirm'], template: '<button v-if="modelValue" data-testid="sure" @click="$emit(\'confirm\')" />' } },
    },
  })
  await settle()
}

beforeEach(() => {
  sent = []
  went.length = 0
  testRoute.path = '/'
  setApiResponder((url, opts) => api(url, opts as never))
  const g = { ...vue, useI18n, useDateFormat, useApi: () => api, navigateTo: async (to: string) => void went.push(to), definePageMeta: () => undefined, useRoute: () => ({ params: { id: LOOK }, hash: '' }) }
  for (const [k, v] of Object.entries(g)) vi.stubGlobal(k, v)
})
afterEach(() => {
  w?.unmount()
  setApiResponder(null)
  vi.unstubAllGlobals()
})

describe('the start card', () => {
  it('names the AI provider, starts nothing by itself, and sends the question with the terms that were shown', async () => {
    answer = (url) => (url === '/infra/looks' ? { id: LOOK } : offer())
    await open(ServerLookStart, { assetId: ID })
    expect(at('server-look-provider').text()).toContain('provider=anthropic')
    expect(at('server-look-go').attributes('disabled')).toBeDefined()
    expect(sent).toEqual([])
    await at('server-look-question').find('textarea').setValue('why is it full')
    await press('server-look-go')
    expect(sent).toEqual([{ url: '/infra/looks', method: 'POST', body: { assetId: ID, offerId: expect.any(String), question: 'why is it full', scope: { appLogs: false, names: false }, terms: 'a'.repeat(64) } }])
    expect(went).toEqual([`/infra/looks/${LOOK}`])
  })

  it('shows changed terms again instead of starting', async () => {
    let commands = false
    answer = () => offer({ commands })
    await open(ServerLookStart, { assetId: ID, question: 'why is it full' })
    commands = true
    await press('server-look-go')
    expect(sent).toEqual([])
    expect(at('server-look-error').text()).toBe('infra.look.problem.terms_changed')
    expect(w.text()).toContain('infra.look.reads.commands')
  })

  it('asks once about patient data, with no answer chosen for the person; who may not answer sees who can', async () => {
    const ask = offer({ problems: ['patient_not_answered'], patient: { answer: 'not_answered', linked: false, byName: null, at: null, signs: ['container his-db'], factsMissing: false, canAnswer: true } })
    answer = (_u, method) => (method === 'POST' ? offer() : ask)
    await open(ServerLookStart, { assetId: ID })
    expect(at('server-look-go').exists()).toBe(false)
    expect(at('server-look-patient').text()).toContain('container his-db')
    expect(at('server-look-patient-save').attributes('disabled')).toBeDefined()
    await at('server-look-patient-no').find('input').setValue(true)
    await press('server-look-patient-save')
    expect(sent).toEqual([{ url: `/infra/assets/${ID}/patient-data`, method: 'POST', body: { holds: false, signs: ['container his-db'] } }])
    expect(at('server-look-go').exists()).toBe(true)
    w.unmount()
    expect(at('server-look-no-facts').exists()).toBe(false)
    answer = () => ({ ...ask, patient: { ...ask.patient, factsMissing: true, canAnswer: false } })
    await open(ServerLookStart, { assetId: ID })
    expect(at('server-look-patient-save').exists()).toBe(false)
    expect(w.text()).toContain('infra.look.patient.others')
    expect(at('server-look-no-facts').text()).toBe('infra.look.patient.noFacts')
  })

  it('says why it cannot start, and a used card in the chat links to its session', async () => {
    answer = () => offer({ problems: ['patient_data', 'runner_off'] })
    await open(ServerLookStart, { assetId: ID })
    expect(at('server-look-blocked').text()).toContain('infra.look.problem.patient_data')
    expect(at('server-look-go').exists()).toBe(false)
    w.unmount()
    answer = (url) => (url === '/infra/looks' ? [{ id: LOOK, question: 'q', status: 'ended' }] : offer())
    await open(ServerLookStart, { assetId: ID, offerId: LOOK })
    expect(at('server-look-open').attributes('href')).toBe(`/infra/looks/${LOOK}`)
    expect(at('server-look-go').exists()).toBe(false)
  })
})

describe('the session page', () => {
  const page = async () => (await import('../app/pages/infra/looks/[id].vue')).default

  it('shows what the server and the AI wrote as text only, with links to the steps', async () => {
    const evil = '<img src=x onerror=alert(1)> [click](https://evil.test)'
    answer = () => session({ items: [step({ output: evil, why: evil, hiddenLines: 2 })] as never, finding: { cause: evil, evidence: [{ step: 1, shows: evil }], notSeen: evil, next: evil } })
    await open(await page())
    expect(w.findAll('img')).toHaveLength(0)
    expect(w.findAll('a').map((a) => a.attributes('href'))).toEqual([`/infra/assets/${ID}?tab=server`, '#step-1'])
    expect(at('look-finding').text()).toContain(evil)
    expect(at('look-finding').text()).toContain('infra.look.byAi')
  })

  it('stops and deletes, says why it ended, and folds long outputs', async () => {
    let s = session({ status: 'active', endReason: null, canStop: true, items: [step({ output: Array.from({ length: 30 }, (_, i) => `line${i}`).join('\n') })] as never })
    answer = (url, method) => {
      if (method === 'POST') s = session({ endReason: 'stopped', canDelete: true, items: s.items })
      if (method === 'DELETE') s = session({ endReason: 'stopped', items: [step({ output: null, outputGone: 'deleted' })] as never })
      return s
    }
    await open(await page())
    expect(at('look-doing').text()).toBe('infra.look.thinking')
    expect(w.text()).not.toContain('line29')
    await press('look-stop')
    expect(at('look-ended').text()).toContain('infra.look.end.stopped')
    await press('look-delete')
    await press('sure')
    expect(sent.map((x) => `${x.method} ${x.url}`)).toEqual([`POST /infra/looks/${LOOK}/stop`, `DELETE /infra/looks/${LOOK}/outputs`])
    expect(w.text()).toContain('infra.look.gone.deleted')
  })
})

describe('the setting', () => {
  it('is off, needs a recent sign-in for more, and checks the form of a patient number', async () => {
    const REAUTH = Object.assign(new Error('401'), { data: { error: 'reauth_required' } })
    let refuse = true
    answer = (_u, method): LookSettings | Error => (method === 'PUT' ? (refuse ? REAUTH : { mode: 'readers', patientNumber: 'HN######', propose: true }) : { mode: 'off', patientNumber: '', propose: false }) as never
    await open(ServerLookCard)
    expect(at('server-look-state').text()).toBe('settings.serverLook.state.off')
    expect(at('server-look-save').attributes('disabled')).toBeDefined()
    await at('server-look-mode-readers').find('input').setValue(true)
    await at('server-look-patient-number').find('input').setValue('HN##')
    await settle()
    expect(at('server-look-save').attributes('disabled')).toBeDefined()
    await at('server-look-patient-number').find('input').setValue('#######')
    await settle()
    expect(at('server-look-digits-only').text()).toBe('settings.serverLook.digitsOnly')
    await at('server-look-patient-number').find('input').setValue('HN######')
    await settle()
    expect(at('server-look-digits-only').exists()).toBe(false)
    expect((at('server-look-propose').find('input').element as HTMLInputElement).checked).toBe(false)
    await at('server-look-propose').find('input').setValue(true)
    await press('server-look-save')
    expect(w.emitted('reauth')).toHaveLength(1)
    expect(at('server-look-state').text()).toBe('settings.serverLook.state.off')
    refuse = false
    await press('server-look-save')
    expect(sent.at(-1)).toEqual({ url: '/infra/looks/settings', method: 'PUT', body: { mode: 'readers', propose: true, patientNumber: 'HN######', noPatientNumber: false } })
    expect(w.emitted('saved')).toHaveLength(1)
  })

  it('without a patient number form, turning it on waits until the admin says there is none', async () => {
    answer = (_u, method): LookSettings => (method === 'PUT' ? { mode: 'readers', patientNumber: '', propose: false } : { mode: 'off', patientNumber: '', propose: false })
    await open(ServerLookCard)
    expect(at('server-look-no-number').exists()).toBe(false)
    await at('server-look-mode-readers').find('input').setValue(true)
    await settle()
    expect(at('server-look-save').attributes('disabled')).toBeDefined()
    await at('server-look-no-number').find('input').setValue(true)
    await settle()
    await press('server-look-save')
    expect(sent.at(-1)!.body).toEqual({ mode: 'readers', propose: false, patientNumber: '', noPatientNumber: true })
    expect((at('server-look-no-number').find('input').element as HTMLInputElement).checked).toBe(true)
  })
})
