// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { InfraAsset, InfraRequestWays } from '@yoda/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as vue from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import en from '../i18n/locales/en.json'
import th from '../i18n/locales/th.json'
import AssetChanges from '../app/components/infra/AssetChanges.vue'
import ChangeDialog from '../app/components/infra/ChangeDialog.vue'
import ChangeHistory from '../app/components/infra/ChangeHistory.vue'
import RequestNeeds from '../app/components/infra/RequestNeeds.vue'
import ServerPlanRow from '../app/components/infra/ServerPlanRow.vue'
import { assetMockApi, ASSET } from '../app/mockups/add-server/data'
import { changeBlock, reasonLink, wayReason } from '../app/utils/infraChanges'
import { resetStates, useDateFormat, useI18n, useState } from './support/imports'

/**
 * Asking for a change to an asset (1.125.0, owner reports): the empty history tab named a button that was not there,
 * production servers could not be worked on from their page, and the dialog offered ways that could not work.
 */
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never
globalThis.visualViewport ??= new EventTarget() as never

const base = (await assetMockApi('active', 'removed')(`/infra/assets/${ASSET}`)) as InfraAsset
const PROD: InfraAsset = { ...base, id: 'srv', name: 'pacs-prod', kind: 'vm', environment: 'prod', noAi: false, state: 'active', canEdit: true, projects: [{ projectId: 'p1', projectName: 'PACS', relation: 'owns' }] }
const DB: InfraAsset = { ...PROD, id: 'db', name: 'pacs-db', kind: 'database', environment: 'test' }
const people = { names: ['Ann', 'Bee'], cooling: [], missing: [] }
const win = { needed: true, set: true, open: false, nextOpen: '2026-12-28T11:00:00.000Z', late: false }
const SERVER: NonNullable<InfraRequestWays['server']> = { ok: true, problems: [], rule: 'two', why: ['production'], approvers: people, window: win, canSetWindow: false, alone: false, aloneOff: false, notes: [] }
const NO_CODE = { ok: false, reason: 'no_repo', repoIds: [], approvers: null, window: null }
const CODE = { ok: true, reason: null, repoIds: ['r1'], approvers: people, window: win }

let ways: InfraRequestWays
let sent: { url: string; method: string; body?: Record<string, unknown> }[]
let answers: Record<string, unknown>
const asked: Record<string, string>[] = []
const api = async (url: string, opts: { method?: string; query?: Record<string, string>; body?: Record<string, unknown> } = {}) => {
  if (opts.method && opts.method !== 'GET') sent.push({ url, method: opts.method, body: opts.body })
  if (url === '/infra/request-ways') asked.push(opts.query!)
  if (url in answers) {
    const a = answers[url]
    if (a instanceof Error) throw a
    return a
  }
  if (url === '/infra/request-ways') return structuredClone(ways)
  if (url === '/infra/assets') return [PROD, DB]
  if (url === '/projects/p1/repos') return [{ id: 'r1', pathWithNamespace: 'ops/infra' }, { id: 'r2', pathWithNamespace: 'ops/other' }]
  if (url === '/projects/p1') return { id: 'p1', agentWriteRepoIds: ['r1', 'r2'], members: [] }
  if (url === '/projects') return [{ id: 'p1', name: 'PACS' }]
  return []
}

const link = { props: ['to'], template: '<a :href="to"><slot /></a>' }
const empty = { props: ['title', 'text'], template: '<div data-testid="empty">{{ title }} {{ text }}<slot /></div>' }
const dialog = { props: ['modelValue'], template: '<div v-if="modelValue"><slot /><slot name="start" /><slot name="actions" /></div>' }
let w: VueWrapper
const settle = async () => {
  for (let i = 0; i < 8; i++) await flushPromises()
}
async function open(what: vue.Component, props: Record<string, unknown>) {
  w = mount(what, {
    props,
    global: {
      plugins: [createVuetify({ components })],
      components: { InfraRequestNeeds: RequestNeeds, InfraChangeHistory: ChangeHistory, InfraServerPlanRow: ServerPlanRow },
      stubs: { AppDialog: dialog, NuxtLink: link, EmptyState: empty, SkeletonList: true, ErrorState: true, InfraChangeCard: { props: ['change'], template: '<div class="change">{{ change.id }}</div>' } },
    },
  })
  await settle()
}
const at = (id: string) => w.find(`[data-testid="${id}"]`)
const ask = (over: Record<string, unknown> = {}) => open(ChangeDialog, { modelValue: true, projectId: 'p1', asset: PROD, ...over })
const type = async (id: string, v: string) => {
  await at(id).find('textarea').setValue(v)
  await settle()
}
const press = async (id: string) => {
  await at(id).trigger('click')
  await settle()
}
const picked = () => w.findComponent(components.VRadioGroup).props('modelValue')
const off = (id: string) => at(id).attributes('disabled') !== undefined

beforeEach(() => {
  ways = { server: SERVER, panel: null, code: NO_CODE }
  sent = []
  asked.length = 0
  answers = { '/infra/assets/srv/profile': Object.assign(new Error('x'), { statusCode: 404 }), '/infra/server-requests': { conversationId: 'c1' }, '/projects/p1/infra-changes': { id: 'ch1' } }
  resetStates()
  for (const [k, v] of Object.entries({ ...vue, useI18n, useDateFormat, useApi: () => api, useMe: () => ({ me: vue.ref({ id: 'me', isAdmin: false }) }), useState, errorKey: () => 'errors.unknown' })) vi.stubGlobal(k, v)
})
afterEach(() => {
  w?.unmount()
  vi.unstubAllGlobals()
})

describe('the request dialog', () => {
  it('a production server: on the server by default, says who approves and when, and sends the words to the chat', async () => {
    await ask()
    expect(asked.at(-1)).toEqual({ assetIds: 'srv', projectId: 'p1' })
    expect(picked()).toBe('server')
    // The way that cannot work is there with its reason and where to put it right, and cannot be chosen.
    expect(at('infra-way-code').find('input').attributes('disabled')).toBeDefined()
    expect(at('infra-way-code-why').text()).toContain('infra.request.reason.no_repo')
    expect(at('infra-way-code-why').find('a').attributes('href')).toBe('/projects/p1?tab=repos')
    expect(at('infra-way-panel').exists()).toBe(false)
    expect(at('infra-request-approvers').text()).toContain('Ann, Bee')
    expect(at('infra-request-window').text()).toContain('2026-12-28T11:00:00.000Z')
    expect(at('infra-request-missing').exists()).toBe(false)
    expect(at('infra-request-reads').exists()).toBe(true)
    await type('infra-change-goal', 'ตรวจว่าทำไมเครื่องใช้พื้นที่เยอะ')
    await press('infra-change-submit')
    expect(sent).toEqual([{ url: '/infra/server-requests', method: 'POST', body: { assetIds: ['srv'], goal: 'ตรวจว่าทำไมเครื่องใช้พื้นที่เยอะ' } }])
    expect(w.emitted('sent')).toEqual([['c1']])
  })

  it('says which approvers and which window are missing', async () => {
    ways.server = { ...SERVER, why: ['first_run'], approvers: { names: [], cooling: ['Cee'], missing: ['approvers:2', 'owner:pacs-prod'] }, window: { ...win, set: false, nextOpen: null } }
    await ask()
    expect(w.text()).toContain('infra.request.noApprovers')
    expect(w.text()).toContain('infra.request.cooling(names=Cee)')
    expect(at('infra-request-missing').text()).toContain('infra.ops.waiting.approvers(n=2), infra.ops.waiting.owner(host=pacs-prod)')
    expect(at('infra-request-no-window').text()).toContain('infra.request.window.askServer')
    w.unmount()
    ways.server = { ...ways.server, canSetWindow: true }
    await ask()
    expect(at('infra-request-no-window').find('a').attributes('href')).toBe('/infra/ops')
  })

  it('when no way fits: every reason with its page, and nothing to send', async () => {
    ways = { server: { ...SERVER, ok: false, problems: ['host_key_unconfirmed', 'no_login'].map((reason) => ({ assetId: 'srv', name: 'pacs-prod', reason })) }, panel: null, code: NO_CODE }
    await ask()
    expect(at('infra-change-none').exists()).toBe(true)
    expect(at('infra-way-server-why').text()).toContain('pacs-prod: ')
    expect(at('infra-way-server-why').findAll('a').map((a) => a.attributes('href'))).toEqual(['/infra/assets/srv?tab=server'])
    expect(at('infra-change-missing').text()).toContain('infra.request.usableWay')
    expect(at('infra-request-needs').exists()).toBe(false)
    expect(off('infra-change-submit')).toBe(true)
  })

  it('both ways fit: the person chooses; as code asks for the reason and offers only the repositories that take it', async () => {
    ways = { server: SERVER, panel: null, code: CODE }
    await ask()
    expect(picked()).toBe('server')
    expect(at('infra-change-reason').exists()).toBe(false)
    w.findComponent(components.VRadioGroup).vm.$emit('update:modelValue', 'code')
    await settle()
    expect(at('infra-request-needs').text()).toContain('infra.request.rule.code')
    const repo = w.findAllComponents(components.VSelect).find((s) => s.attributes('data-testid') === 'infra-change-repo' || s.props('label') === 'infra.changes.dialog.repo')!
    expect(repo.props('items')).toEqual([{ value: 'r1', title: 'ops/infra' }])
    await type('infra-change-goal', 'raise the memory')
    await press('infra-change-submit')
    expect(sent).toEqual([])
    await type('infra-change-reason', 'clinic opens on Monday')
    await press('infra-change-submit')
    expect(sent).toEqual([{ url: '/projects/p1/infra-changes', method: 'POST', body: { goal: 'raise the memory', environment: 'prod', level: 'code', assetIds: ['srv'], repoId: 'r1', reason: 'clinic opens on Monday' } }])
    expect(w.emitted('created')).toEqual([[{ id: 'ch1' }]])
  })

  it('no project: work on the server still fits, and linking to a project is offered', async () => {
    ways.code = { ...NO_CODE, reason: 'no_project' }
    const asset = { ...PROD, projects: [] }
    await ask({ projectId: null, asset })
    expect(asked.at(-1)).toEqual({ assetIds: 'srv' })
    expect(picked()).toBe('server')
    await press('infra-change-link-open')
    w.findComponent(components.VAutocomplete).vm.$emit('update:modelValue', 'p1')
    await settle()
    await press('infra-change-link-save')
    expect(sent).toEqual([{ url: '/infra/assets/srv', method: 'PATCH', body: { projects: [{ projectId: 'p1', relation: 'owns' }] } }])
    expect(w.emitted('linked')).toHaveLength(1)
    // The page reads the asset again: what was typed stays.
    await type('infra-change-goal', 'keep me')
    await w.setProps({ projectId: 'p1', asset: PROD })
    await settle()
    expect(asked.at(-1)).toEqual({ assetIds: 'srv', projectId: 'p1' })
    expect((at('infra-change-goal').find('textarea').element as HTMLTextAreaElement).value).toBe('keep me')
    expect(at('infra-change-no-project').exists()).toBe(false)
  })

  it('from a project\'s tab: asks for the assets first, and starts in an environment that has some', async () => {
    await ask({ asset: null })
    expect(asked).toEqual([])
    expect(at('infra-change-pick').exists()).toBe(true)
    const env = w.findAllComponents(components.VSelect).find((s) => s.props('label') === 'infra.changes.dialog.environment')!
    expect(env.props('modelValue')).toBe('test')
  })

  it('a refusal after sending is in words, and the ways are read again', async () => {
    await ask()
    answers['/infra/server-requests'] = Object.assign(new Error('x'), { statusCode: 422, data: { reason: 'host_key_changed' } })
    await type('infra-change-goal', 'update the packages')
    const before = asked.length
    await press('infra-change-submit')
    expect(at('infra-change-error').text()).toBe('infra.request.reason.host_key_changed')
    expect(asked.length).toBe(before + 1)
    expect(w.emitted('sent')).toBeUndefined()
  })
})

describe('the change history tab of an asset', () => {
  const tab = (over: Partial<InfraAsset> = {}, canRequest = true) => open(AssetChanges, { asset: { ...PROD, ...over }, canRequest })

  it('empty: has the button it speaks of', async () => {
    await tab()
    expect(at('infra-changes-empty').text()).toContain('infra.request.emptyHint')
    await press('infra-changes-request')
    expect(w.emitted('request')).toHaveLength(1)
  })

  it('empty without the button: says why instead', async () => {
    await tab({ canEdit: false }, false)
    expect(at('infra-changes-request').exists()).toBe(false)
    expect(at('infra-changes-empty').text()).toContain('infra.request.why.noRight(project=PACS)')
    expect(at('infra-changes-empty').text()).not.toContain('emptyHint')
    w.unmount()
    answers['/infra/assets/srv/profile'] = { access: { ready: true, canOperate: true }, runs: [] }
    await tab({ canEdit: false }, false)
    expect(at('infra-changes-chat').exists()).toBe(true)
  })

  it('lists the server\'s plans and runs among the changes, newest first', async () => {
    answers['/infra/assets/srv/changes'] = [{ id: 'old', createdAt: '2026-12-01T00:00:00Z', state: 'done' }, { id: 'new', createdAt: '2026-12-20T00:00:00Z', state: 'done' }]
    answers['/infra/assets/srv/plans'] = [
      { id: 'pl1', goalTh: 'อัปเดต', status: 'finished', risk: 'low', runId: 'run1', runStatus: 'done', createdAt: '2026-12-10T00:00:00Z' },
      { id: 'pl2', goalTh: 'ตรวจ', status: 'awaiting_approval', risk: 'high', runId: null, runStatus: null, createdAt: '2026-12-21T00:00:00Z' },
    ]
    await tab()
    expect(w.findAll('.change, [data-testid="infra-history-plan"] a').map((e) => e.attributes('href') ?? e.text())).toEqual(['/infra/ops/plans/pl2', 'new', '/infra/ops/runs/run1?host=srv', 'old'])
    expect(at('infra-changes-empty').exists()).toBe(false)
  })

  it('plans that cannot be read: says so, never "no changes"; nothing when the person may not see them', async () => {
    answers['/infra/assets/srv/plans'] = Object.assign(new Error('x'), { statusCode: 500 })
    await tab()
    expect(at('infra-plans-failed').exists()).toBe(true)
    expect(at('infra-changes-empty').exists()).toBe(false)
    w.unmount()
    answers['/infra/assets/srv/plans'] = Object.assign(new Error('x'), { statusCode: 403 })
    await tab()
    expect(at('infra-plans-failed').exists()).toBe(false)
    expect(at('infra-changes-empty').exists()).toBe(true)
  })
})

describe('the words', () => {
  it('the button is there in every environment; only a firm reason takes it away', () => {
    for (const environment of ['test', 'preview', 'dev', 'prod', 'shared'] as const) expect(changeBlock({ ...PROD, environment })).toBeNull()
    expect(changeBlock({ ...PROD, projects: [] } as InfraAsset)).toBeNull()
    expect(changeBlock({ ...DB, environment: 'shared' })).toBe('shared')
    expect(changeBlock({ ...PROD, state: 'retired', canEdit: false })).toBe('retired')
    expect(changeBlock({ ...PROD, noAi: true })).toBe('noAi')
    expect(changeBlock({ ...PROD, canEdit: false })).toBe('noRight')
  })

  it('every reason core gives has words in both languages, and none names the control panel by its internal name', () => {
    const reasons = ['not_server', 'retired', 'no_ai', 'not_allowed', 'several_sites', 'no_access_settings', 'no_login', 'out_of_scope', 'host_key_unconfirmed', 'host_key_changed', 'host_key_needs_manager', 'password_not_authorized', 'sudo_not_authorized', 'no_project', 'not_pm_dev', 'asset_no_ai', 'asset_environment', 'asset_not_in_project', 'change_in_flight', 'level_not_allowed', 'no_change_window', 'no_repo', 'repo_write_not_allowed', 'no_code_paths', 'prod_not_ready', 'patient_data']
    for (const [l, all] of Object.entries({ th, en })) {
      const at = (k: string) => k.split('.').reduce<unknown>((o, x) => (o as Record<string, unknown> | undefined)?.[x], all) as string
      for (const r of reasons) {
        const text = wayReason((k) => at(k), (k) => typeof at(k) === 'string', r)
        expect(text, `${l} ${r}`).not.toBe(at('errors.generic'))
        const to = reasonLink(r, { assetId: 'a', projectId: 'p' })
        if (to) expect(typeof at(`infra.request.link.${to.key}`), r).toBe('string')
      }
      expect(JSON.stringify([all.infra.request, all.infra.changes.dialog, all.infra.changes.level, all.infra.changes.reason])).not.toContain('infra-control-panel')
    }
  })
})
