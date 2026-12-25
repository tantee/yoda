// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { ServerPlanView, ServerRunView, SettingsAuditEntry } from '@yoda/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as vue from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import RequestNeeds from '../app/components/infra/RequestNeeds.vue'
import ServerPlanCard from '../app/components/infra/ServerPlanCard.vue'
import ServerRunCard from '../app/components/infra/ServerRunCard.vue'
import OneAdminCard from '../app/components/settings/OneAdminCard.vue'
import { plan as sample } from '../app/mockups/infra/data'
import { auditLine } from '../app/utils/settings'
import { setApiResponder, testRoute, useDateFormat, useI18n } from './support/imports'

/** The "one admin" setting (1.126.0): its card on the Security page, and approving alone on the plan page. */
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never
globalThis.visualViewport ??= new EventTarget() as never

const REAUTH = Object.assign(new Error('401'), { data: { error: 'reauth_required' } })
const WAITING: ServerPlanView = { ...sample, serialsNeeded: 0, can: { confirm: false, approve: false, reject: true, start: false, recheck: false, startUrgent: false, approveAlone: false } }
let view: ServerPlanView
let sent: { url: string; method: string; body?: Record<string, unknown> }[]
let answer: (url: string, method: string) => unknown
let signedInAgo = 30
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
const dialog = { props: ['modelValue', 'title'], template: '<div v-if="modelValue"><slot /><slot name="start" /><slot name="actions" /></div>' }
const confirm = { props: ['modelValue', 'text', 'error', 'confirmTestid'], emits: ['confirm'], template: '<div v-if="modelValue" data-testid="confirm">{{ text }} {{ error }}<button :data-testid="confirmTestid" @click="$emit(\'confirm\')" /></div>' }
async function open(what: vue.Component, props: Record<string, unknown> = {}) {
  w = mount(what, {
    props,
    global: {
      plugins: [createVuetify({ components })],
      stubs: {
        AppDialog: dialog, ConfirmDialog: confirm, InfraServerStepDetail: true, InfraServerRunCard: true,
        NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
        SettingsReauthDialog: { props: ['modelValue', 'text'], template: '<div v-if="modelValue" data-testid="reauth">{{ text }}</div>' },
      },
    },
  })
  await settle()
}
const at = (id: string) => w.find(`[data-testid="${id}"]`)
const press = async (id: string) => {
  await at(id).trigger('click')
  await settle()
}
const planPage = (over: Partial<ServerPlanView> = {}, props: Record<string, unknown> = {}) => {
  view = { ...WAITING, ...over }
  return open(ServerPlanCard, { planId: view.id, full: true, logDigest: 'd'.repeat(64), ...props })
}

beforeEach(() => {
  sent = []
  signedInAgo = 30
  testRoute.path = '/'
  answer = (url) => (url.startsWith('/infra/ops/plans/') ? view : {})
  setApiResponder((url, opts) => api(url, opts as never))
  const keycloak = () => ({ $keycloak: { tokenParsed: { auth_time: Date.now() / 1000 - signedInAgo } } })
  for (const [k, v] of Object.entries({ ...vue, useI18n, useDateFormat, useApi: () => api, useNuxtApp: keycloak })) vi.stubGlobal(k, v)
})
afterEach(() => {
  w?.unmount()
  setApiResponder(null)
  vi.unstubAllGlobals()
})

describe('approving alone on the plan page', () => {
  const MAY = { can: { ...WAITING.can, approveAlone: true }, tooFew: { names: [], cooling: [] }, oneAdmin: { on: true, never: null } }

  it('needs the blast radius ticked and a reason, and sends the hashes shown with it', async () => {
    await planPage(MAY)
    expect(at('server-plan-approve').exists()).toBe(false)
    await press('server-plan-approve-alone')
    const go = () => at('server-plan-alone-go').attributes('disabled') !== undefined
    expect(go()).toBe(true)
    await at('server-plan-alone-reason').find('textarea').setValue('too short')
    await at('server-plan-alone-ack').find('input').setValue(true)
    expect(go()).toBe(true)
    await at('server-plan-alone-reason').find('textarea').setValue('the only admin here')
    await settle()
    expect(go()).toBe(false)
    await press('server-plan-alone-go')
    expect(sent).toEqual([{ url: `/infra/ops/plans/${view.id}/approve`, method: 'POST', body: { planHash: view.planHash, dryRunHash: view.dryRunHash, blastRadiusAck: true, logDigest: 'd'.repeat(64), alone: { reason: 'the only admin here' } } }])
  })

  it('waits for the dry-run log, and is not offered on the chat\'s card', async () => {
    await planPage(MAY, { logDigest: null })
    expect(at('server-plan-approve-alone').attributes('disabled')).toBeDefined()
    w.unmount()
    await planPage(MAY, { full: false })
    expect(at('server-plan-approve-alone').exists()).toBe(false)
    expect(at('server-plan-review').exists()).toBe(true)
  })

  it('asks for the sign-in again before anything is typed; also when core says so', async () => {
    signedInAgo = 3600
    await planPage(MAY)
    await press('server-plan-approve-alone')
    expect(at('reauth').text()).toBe('infra.ops.alone.reauth')
    expect(at('server-plan-alone-go').exists()).toBe(false)
    w.unmount()
    signedInAgo = 30
    answer = (_url, method) => (method === 'POST' ? REAUTH : view)
    await planPage(MAY)
    await press('server-plan-approve-alone')
    await at('server-plan-alone-ack').find('input').setValue(true)
    await at('server-plan-alone-reason').find('textarea').setValue('the only admin here')
    await press('server-plan-alone-go')
    expect(at('reauth').exists()).toBe(true)
  })

  it('marks the approval, the run, and one that no longer counts', async () => {
    await planPage({ status: 'approved', waitingFor: [], aloneVoid: true, approvals: [{ personName: 'Ann', decision: 'approve', reason: 'the only admin here', at: view?.createdAt ?? '', alone: true }] })
    expect(at('server-plan-alone').exists()).toBe(true)
    expect(at('server-plan-alone-void').exists()).toBe(true)
    w.unmount()
    const run = { id: 'r1', planId: 'p1', status: 'done', hosts: [], counts: { ok: 0, running: 0, waiting: 0, failed: 0, stopped: 0 }, batchCount: 1, batchIndex: 0, can: {}, createdAt: '', approvedAlone: { byName: 'Ann', reason: 'the only admin here' } } as unknown as ServerRunView
    answer = () => run
    await open(ServerRunCard, { runId: 'r1' })
    expect(at('server-run-alone').text()).toContain('infra.ops.alone.marked(name=Ann)')
    expect(at('server-run-alone').text()).toContain('the only admin here')
  })
})

describe('too few people', () => {
  it('names who could approve; only an admin reads that the setting exists, with its link', async () => {
    await planPage({ tooFew: { names: ['Ann'], cooling: ['Bee'] } })
    expect(at('server-plan-too-few').text()).toContain('infra.ops.tooFew.names(names=Ann)')
    expect(at('server-plan-too-few').text()).toContain('names=Bee')
    expect(at('server-plan-one-admin').exists()).toBe(false)
    w.unmount()
    await planPage({ tooFew: { names: [], cooling: [] }, oneAdmin: { on: false, never: null } })
    expect(at('server-plan-too-few').text()).toContain('infra.ops.tooFew.nobody')
    expect(at('server-plan-one-admin').find('a').attributes('href')).toBe('/admin/settings/security#one-admin')
  })

  it('says two people always approve where the setting never helps', async () => {
    await planPage({ tooFew: { names: [], cooling: [] }, oneAdmin: { on: false, never: 'patient_data' } })
    expect(at('server-plan-two-always').text()).toBe('infra.ops.tooFew.never.patient_data')
    expect(at('server-plan-one-admin').exists()).toBe(false)
  })

  it('says nothing when there are enough people', async () => {
    await planPage({ oneAdmin: { on: false, never: null } })
    expect(at('server-plan-too-few').exists()).toBe(false)
  })

  it('the request dialog says an admin may approve alone instead of what is missing', async () => {
    const props = { kind: 'server', rule: 'two', why: ['production'], approvers: { names: [], cooling: [], missing: ['approvers:2'] }, window: { needed: false, set: false, open: false, nextOpen: null, late: false } }
    await open(RequestNeeds, { ...props, alone: true })
    expect([at('infra-request-alone').exists(), at('infra-request-missing').exists()]).toEqual([true, false])
    w.unmount()
    await open(RequestNeeds, props)
    expect([at('infra-request-alone').exists(), at('infra-request-missing').exists()]).toEqual([false, true])
    expect(at('infra-request-alone-off').exists()).toBe(false)
    w.unmount()
    await open(RequestNeeds, { ...props, aloneOff: true })
    expect(at('infra-request-alone-off').text()).toContain('infra.ops.tooFew.oneAdminLink')
  })
})

describe('the setting on the Security page', () => {
  it('says what is lost, asks before turning on, and turns off at once', async () => {
    let on = false
    answer = (_url, method) => (method === 'PUT' ? { on: (on = sent.at(-1)!.body!.on as boolean) } : { on })
    await open(OneAdminCard)
    for (const k of ['lostCheck', 'lostAccount', 'keepsTwo', 'keepsCode']) expect(w.text()).toContain(`settings.oneAdmin.${k}`)
    expect(at('one-admin-state').text()).toBe('settings.oneAdmin.off')
    await press('one-admin-turn-on')
    expect(sent).toEqual([])
    expect(at('confirm').text()).toContain('settings.oneAdmin.confirmText')
    await press('one-admin-confirm')
    expect(sent.map((s) => s.body)).toEqual([{ on: true }])
    expect(at('one-admin-state').text()).toBe('settings.oneAdmin.on')
    await press('one-admin-turn-off')
    expect(sent.map((s) => s.body)).toEqual([{ on: true }, { on: false }])
    expect(w.emitted('saved')).toHaveLength(2)
  })

  it('hands an old sign-in to the page and stays off', async () => {
    answer = (_url, method) => (method === 'PUT' ? REAUTH : { on: false })
    await open(OneAdminCard)
    await press('one-admin-turn-on')
    await press('one-admin-confirm')
    expect(w.emitted('reauth')).toHaveLength(1)
    expect(at('one-admin-state').text()).toBe('settings.oneAdmin.off')
  })

  it('reads in the change log with the old and the new value', () => {
    const e = { id: 1, at: '', actor: { personId: 'x', label: 'Ann' }, source: 'ui', action: 'infra.one_admin_approval', key: 'department', category: null, oldValue: null, newValue: { from: false, to: true }, oldFp: null, newFp: null, result: 'ok', ip: null, requestId: null } as SettingsAuditEntry
    expect(auditLine(e)).toMatchObject({ actionKey: 'settings.audit.action.infra_one_admin_approval', key: null, from: 'false', to: 'true' })
  })
})
