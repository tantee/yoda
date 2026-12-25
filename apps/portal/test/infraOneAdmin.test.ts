// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { InfraAsset, ServerPlanView, ServerRunView, SettingsAuditEntry } from '@yoda/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as vue from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import AssetDialog from '../app/components/infra/AssetDialog.vue'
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
    expect(sent).toEqual([{ url: `/infra/ops/plans/${view.id}/approve`, method: 'POST', body: { planHash: view.planHash, dryRunHash: view.dryRunHash, blastRadiusAck: true, logDigest: 'd'.repeat(64), alone: { reason: 'the only admin here', read: [] } } }])
  })

  it('shows each command, SSH, firewall and code step with its own tick; none may be left out', async () => {
    const step = (id: string, kind: string, params: object) => ({ id, kind, params, title: id, titleTh: id, why: '' })
    const steps = [
      step('update', 'apt.update', {}),
      step('cmd', 'command', { command: 'curl -s x | sh', asRoot: true }),
      step('conf', 'file.write', { path: '/etc/nginx/conf.d/a.conf', content: 'server_tokens off;\njs_import main.js;\n', owner: 'root', group: 'root', mode: '0644' }),
    ] as never
    await planPage({ ...MAY, plan: { ...WAITING.plan, blastRadiusAck: false, steps } })
    await press('server-plan-approve-alone')
    await at('server-plan-alone-reason').find('textarea').setValue('the only admin here')
    const shown = w.findAll('[data-testid="server-plan-alone-step"]')
    expect(shown.map((x) => x.text())).toEqual([expect.stringContaining('infra.ops.alone.step.command(n=2)'), expect.stringContaining('infra.ops.alone.step.code(n=3)')])
    expect(at('server-plan-alone-code').text()).toBe('js_import main.js;')
    const ticks = w.findAll('[data-testid="server-plan-alone-read"] input')
    await ticks[0]!.setValue(true)
    await settle()
    expect(at('server-plan-alone-go').attributes('disabled')).toBeDefined()
    expect(at('server-plan-alone-missing').text()).toContain('infra.ops.alone.stepShort(n=3)')
    await ticks[1]!.setValue(true)
    await settle()
    await press('server-plan-alone-go')
    expect(sent[0]!.body!.alone).toEqual({ reason: 'the only admin here', read: ['cmd', 'conf'] })
  })

  it('shows that another person turned down a plan on these servers before', async () => {
    await planPage({ ...MAY, earlierRejections: [{ planId: 'p0', goal: 'Upgrade', goalTh: 'อัปเดต', byName: 'Bee', reason: 'not during the clinic', at: new Date().toISOString() }] })
    expect(at('server-plan-earlier-rejections').text()).toContain('Bee')
    expect(at('server-plan-earlier-rejections').text()).toContain('not during the clinic')
    expect(at('server-plan-earlier-rejections').find('a').attributes('href')).toBe('/infra/ops/plans/p0')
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
    await planPage({ tooFew: { names: [], cooling: [] }, oneAdmin: { on: false, never: { reason: 'patient_data_linked', asset: { id: 'db-1', name: 'image-db' }, path: ['image-db', 'web-1'], until: null } } })
    expect(at('server-plan-two-always').text()).toContain('infra.ops.tooFew.never.patient_data_linked(name=image-db,path=image-db → web-1')
    expect(at('server-plan-two-always').find('a').attributes('href')).toBe('/infra/assets/db-1')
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

describe('taking the patient-data mark off', () => {
  const asset = { id: 'a1', kind: 'vm', name: 'pacs', title: null, environment: 'test', criticality: 'normal', holdsPatientData: true, noAi: false, owners: [], attributes: {}, secretRefs: [], notes: '', sourceKind: 'manual', projects: [] } as unknown as InfraAsset
  const off = async () => {
    await open(AssetDialog, { modelValue: true, projectId: null, asset })
    await at('infra-patient').find('input').setValue(false)
    await settle()
  }

  it('says what follows and needs a reason, sent with the change', async () => {
    answer = () => asset
    await off()
    expect(at('infra-unmark').text()).toContain('infra.dialog.unmark.text(days=7)')
    expect(at('infra-save').attributes('disabled')).toBeDefined()
    await at('infra-unmark-reason').find('textarea').setValue('the data moved away')
    await settle()
    await press('infra-save')
    expect(sent[0]).toMatchObject({ url: '/infra/assets/a1', method: 'PATCH', body: { holdsPatientData: false, patientDataReason: 'the data moved away' } })
    expect(w.emitted('saved')).toHaveLength(1)
  })

  it('asks for the sign-in before the reason is typed, and when core says so; keeps quiet when the mark stays', async () => {
    signedInAgo = 3600
    await off()
    expect(at('reauth').text()).toBe('infra.dialog.unmark.reauth')
    w.unmount()
    signedInAgo = 30
    answer = () => REAUTH
    await off()
    expect(at('reauth').exists()).toBe(false)
    await at('infra-unmark-reason').find('textarea').setValue('the data moved away')
    await settle()
    await press('infra-save')
    expect(at('reauth').exists()).toBe(true)
    w.unmount()
    sent = []
    answer = () => asset
    await open(AssetDialog, { modelValue: true, projectId: null, asset })
    expect(at('infra-unmark').exists()).toBe(false)
    await press('infra-save')
    expect(sent[0]!.body).not.toHaveProperty('patientDataReason')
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
