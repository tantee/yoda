// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { dryRunLogDigest, type LookSessionView, type RemoveSeen, type RunLogEntry, type ServerPlanView, type ServerRunView, type SetAsideRow } from '@yoda/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as vue from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import ServerLookPropose from '../app/components/infra/ServerLookPropose.vue'
import ServerPlanCard from '../app/components/infra/ServerPlanCard.vue'
import ServerRunCard from '../app/components/infra/ServerRunCard.vue'
import ServerRunLog from '../app/components/infra/ServerRunLog.vue'
import ServerSetAside from '../app/components/infra/ServerSetAside.vue'
import ServerStepDetail from '../app/components/infra/ServerStepDetail.vue'
import { plan as sample } from '../app/mockups/infra/data'
import { byteSize } from '../app/utils/infraDisk'
import { setApiResponder, testRoute, useDateFormat, useI18n } from './support/imports'

/** A plan after a look (1.128.0): what the page shows before anybody approves, and what the run gave back. */
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never
globalThis.visualViewport ??= new EventTarget() as never

const LOOK = '22222222-2222-4222-8222-222222222222'
let answer: (url: string, method: string) => unknown
let sent: { url: string; body?: unknown }[]
let went: string[]
const api = async (url: string, opts: { method?: string; body?: unknown } = {}) => {
  if (opts.method && opts.method !== 'GET') sent.push({ url, body: opts.body })
  const a = answer(url, opts.method ?? 'GET')
  if (a instanceof Error) throw a
  return structuredClone(vue.toRaw(a))
}
let w: VueWrapper
const settle = async () => {
  for (let i = 0; i < 8; i++) await flushPromises()
}
async function open(what: unknown, props: Record<string, unknown>) {
  w = mount(what as never, {
    props: props as never,
    global: {
      plugins: [createVuetify({ components })],
      components: { InfraServerStepDetail: ServerStepDetail },
      stubs: {
        AppDialog: { props: ['modelValue'], template: '<div v-if="modelValue"><slot /><slot name="start" /><slot name="actions" /></div>' },
        InfraServerRunCard: true, SettingsReauthDialog: true, ErrorState: true, SkeletonList: true,
        NuxtLink: { props: ['to'], template: '<a :href="to"><slot /></a>' },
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

const step = (id: string, kind: string, params: object, more: object = {}) => ({ id, kind, params, title: id, titleTh: `ชื่อ ${id}`, why: '', rollback: 'manual', claim: { effect: `says ${id}`, effectTh: `บอกว่า ${id}`, steps: [3] }, ...more })
const NOW = Date.parse('2026-12-26T00:00:00Z') / 1000
const row = (stepId: string, seen: RemoveSeen | null, over: Partial<RunLogEntry> = {}): RunLogEntry => ({ seq: 1, assetId: 'h', hostName: 'web-1', stepId, kind: 'remove.files', phase: 'check', status: 'changed', command: 'c', output: '', diff: null, note: null, exitCode: 0, changed: true, startedAt: '2026-12-26T00:00:00Z', finishedAt: '2026-12-26T00:00:00Z', expect: seen && JSON.stringify(seen), space: null, redacted: false, ...over }) as unknown as RunLogEntry
const file = (path: string, bytes: number, daysOld: number) => ({ path, identity: '1:2', bytes, mtime: NOW - daysOld * 86_400 })
const MB = 1_048_576
const ID = `sha256:${'a'.repeat(64)}`
const steps = [
  step('s1', 'remove.files', { paths: ['/srv/a/old.log', '/srv/a/gone.txt'] }),
  step('s2', 'remove.folder', { path: '/opt/app/releases', now: false }),
  step('s3', 'remove.images', { ids: [ID] }),
  step('s4', 'program', { program: 'docker', args: ['stop', 'web 1'], asRoot: true, back: null }),
]
const log = [
  row('s1', { what: 'files', items: [file('/srv/a/old.log', 300 * MB, 10)] }),
  row('s2', { what: 'folder', items: [{ path: '/opt/app/releases', hash: 'b'.repeat(64), entries: 12, bytes: 700 * MB, mtime: NOW, signIn: { count: 0, names: [] }, young: { count: 0, names: [] } }] }),
  row('s3', { what: 'images', items: [{ id: ID, tags: ['web:1'], bytes: 200 * MB, shared: true, created: '2026-01-02T00:00:00Z' }] }),
]
const planView = (over: Partial<ServerPlanView> = {}): ServerPlanView => ({
  ...sample,
  serialsNeeded: 0,
  plan: { ...sample.plan, blastRadiusAck: false, steps: steps as never, stepRisks: steps.map((s) => ({ stepId: s.id, risk: 'high' as const, reasons: [] })), origin: { kind: 'look', sessionId: LOOK } },
  can: { confirm: false, approve: true, reject: true, start: false, recheck: false, startUrgent: false, approveAlone: false },
  ...over,
})
const openPlan = (over: Partial<ServerPlanView> = {}, props: Record<string, unknown> = {}) => {
  const view = planView(over)
  answer = () => view
  return open(ServerPlanCard, { planId: view.id, full: true, logDigest: 'd'.repeat(64), log, ...props })
}

beforeEach(() => {
  sent = []
  went = []
  testRoute.path = '/'
  setApiResponder((url, opts) => api(url, opts as never))
  const g = { ...vue, useI18n, useDateFormat, useApi: () => api, useRouter: () => ({ push: async (to: string) => void went.push(to) }), useNuxtApp: () => ({ $keycloak: { tokenParsed: { auth_time: Date.now() / 1000 } } }) }
  for (const [k, v] of Object.entries(g)) vi.stubGlobal(k, v)
})
afterEach(() => {
  w?.unmount()
  vi.useRealTimers()
  setApiResponder(null)
  vi.unstubAllGlobals()
})

it('writes sizes down to the byte', () => {
  expect([0, 900, 5000, 300 * MB].map(byteSize)).toEqual(['0 B', '900 B', '5 KB', '300 MB'])
})

describe('the plan page', () => {
  it('says first what goes, how much comes back and what cannot be undone; the button repeats it', async () => {
    await openPlan()
    const goes = at('server-plan-goes').text()
    expect(goes).toContain('infra.ops.remove.total(n=2,size=infra.ops.space.atMost(size=500 MB))')
    expect(goes).toContain('infra.ops.remove.totalAside(n=1,size=700 MB)')
    expect(goes).toContain('infra.ops.remove.forGood(steps=1)')
    expect(goes).toContain('infra.ops.remove.programs(steps=4)')
    expect(at('server-plan-approve').text()).toBe('infra.ops.remove.approve(n=2,size=infra.ops.space.atMost(size=500 MB))')
  })

  it('lists every item from the dry run, those it did not find, the warnings, and the way back', async () => {
    await openPlan()
    const [files, folder, images, program] = w.findAll('[data-testid="server-remove"]')
    expect(files!.find('[data-testid="server-remove-items"]').text()).toContain('/srv/a/old.log')
    expect(files!.find('[data-testid="server-remove-absent"]').text()).toContain('/srv/a/gone.txt')
    expect(files!.find('[data-testid="server-remove-warning"]').text()).toContain('infra.ops.remove.warning.young_logs')
    expect(files!.find('[data-testid="server-remove-back"]').text()).toBe('infra.ops.remove.back.none')
    expect(files!.find('[data-testid="server-remove-back"]').classes()).toContain('text-error')
    expect(folder!.text()).toContain('infra.ops.remove.folderAside')
    expect(images!.text()).toContain('≤ 200 MB')
    expect(images!.text()).toContain('infra.ops.remove.shared')
    expect(program!.find('[data-testid="server-step-command"]').text()).toContain('docker stop "web 1"')
    expect(program!.find('[data-testid="server-remove-back"]').text()).toBe('infra.ops.remove.back.unknown')
  })

  it('keeps the words of the AI under the step, marked as its own, with links to what it read', async () => {
    await openPlan()
    const claim = at('server-plan-claim')
    expect(claim.text()).toContain('infra.ops.detail.aiWords')
    expect(claim.text()).toContain('says s1')
    expect(claim.find('a').attributes('href')).toBe(`/infra/looks/${LOOK}#step-3`)
    const first = w.find('.step-list li')
    expect(first.text().indexOf('/srv/a/old.log')).toBeLessThan(first.text().indexOf('says s1'))
  })

  it('says why a server counts as production, what the second AI doubts, and that it did not run', async () => {
    const why = { assetId: sample.hosts[0]!.assetId, why: 'shared' as const, name: null, until: null }
    await openPlan({ production: [why], secondCheck: { state: 'done', steps: [{ stepId: 's1', says: 'matches' }, { stepId: 's2', says: 'does_not_match' }] } })
    expect(at('server-plan-production').text()).toContain(`infra.ops.production.shared(host=${sample.hosts[0]!.name}`)
    expect(at('server-plan-doubts').text()).toBe('infra.ops.second.does_not_match(n=2)')
    w.unmount()
    await openPlan({ secondCheck: { state: 'not_run', steps: [] } })
    expect(at('server-plan-second').text()).toBe('infra.ops.second.not_run')
    expect(at('server-plan-doubts').exists()).toBe(false)
  })

  it('a folder with sign-in logs or young logs in it says how many, with some names', async () => {
    const seen = { what: 'folder' as const, items: [{ path: '/srv/logs/web1', hash: 'b'.repeat(64), entries: 12, bytes: MB, mtime: NOW, signIn: { count: 11, names: ['/srv/logs/web1/auth.log'] }, young: { count: 1, names: ['/srv/logs/web1/app.log'] } }] }
    await open(ServerStepDetail, { step: step('f', 'remove.folder', { path: '/srv/logs/web1', now: true }), hostName: (x: string) => x, row: row('f', seen) })
    expect(w.findAll('[data-testid="server-remove-warning"]').map((x) => x.text())).toEqual([
      'infra.ops.remove.warning.sign_in_logs: /srv/logs/web1/auth.log infra.ops.remove.more(n=10)',
      'infra.ops.remove.warning.young_logs: /srv/logs/web1/app.log',
    ])
  })

  it('a command says that Yoda cannot know what it does, and more on production', async () => {
    const why = { assetId: sample.hosts[0]!.assetId, why: 'environment' as const, name: null, until: null }
    await openPlan()
    expect(at('server-remove-program-warning').text()).toBe('infra.ops.remove.programUnknown')
    expect(at('server-plan-program-production').exists()).toBe(false)
    w.unmount()
    await openPlan({ production: [why] })
    expect(at('server-plan-program-production').text()).toBe('infra.ops.remove.programsProduction')
  })

  it('on production, where one admin may approve alone, it says that the AI chose the items', async () => {
    const why = { assetId: sample.hosts[0]!.assetId, why: 'environment' as const, name: null, until: null }
    const shown = async (over: Partial<ServerPlanView>) => {
      await openPlan(over)
      const is = at('server-plan-ai-chose').exists()
      w.unmount()
      return is
    }
    expect(await shown({ production: [why], oneAdmin: { on: true, never: null } })).toBe(true)
    expect(await shown({ production: [], oneAdmin: { on: true, never: null } })).toBe(false)
    expect(await shown({ production: [why], oneAdmin: { on: false, never: null } })).toBe(false)
    expect(await shown({ production: [why], oneAdmin: { on: true, never: { reason: 'ai_command', asset: null, path: [], until: null } } })).toBe(false)
    await openPlan({ plan: { ...planView().plan, origin: undefined }, production: [why], oneAdmin: { on: true, never: null } })
    expect(at('server-plan-ai-chose').exists()).toBe(false)
  })

  it('cannot be approved while the second AI compares; a doubt does not stop anybody', async () => {
    await openPlan({ secondCheck: { state: 'running', steps: [] } })
    expect(at('server-plan-approve').attributes('disabled')).toBeDefined()
    expect(at('server-plan-comparing').exists()).toBe(true)
    w.unmount()
    for (const secondCheck of [{ state: 'done' as const, steps: [{ stepId: 's1', says: 'does_not_match' as const }] }, { state: 'not_run' as const, steps: [] }]) {
      await openPlan({ secondCheck })
      expect(at('server-plan-approve').attributes('disabled')).toBeUndefined()
      expect(at('server-plan-comparing').exists()).toBe(false)
      w.unmount()
    }
    await openPlan()
  })

  it('opens approving by itself when the second AI has finished, and then stops asking', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let asked = 0
    let secondCheck: ServerPlanView['secondCheck'] = { state: 'running', steps: [] }
    await openPlan()
    w.unmount()
    answer = () => (asked++, planView({ status: 'awaiting_approval', secondCheck }))
    await open(ServerPlanCard, { planId: 'p', full: true, logDigest: 'd'.repeat(64), log })
    expect(at('server-plan-approve').attributes('disabled')).toBeDefined()
    secondCheck = { state: 'done', steps: [{ stepId: 's1', says: 'does_not_match' }] }
    await vi.advanceTimersByTimeAsync(3000)
    await settle()
    expect(at('server-plan-approve').attributes('disabled')).toBeUndefined()
    expect(at('server-plan-doubts').exists()).toBe(true)
    expect(asked).toBe(2)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(asked).toBe(2)
  })

  it('says at the top which steps take sign-in records with them', async () => {
    await openPlan()
    expect(at('server-plan-sign-in').exists()).toBe(false)
    w.unmount()
    await openPlan({}, { log: [log[0], row('s2', { what: 'folder', items: [{ path: '/opt/app/releases', hash: 'b'.repeat(64), entries: 2, bytes: MB, mtime: NOW, signIn: { count: 1, names: ['/opt/app/releases/auth.log'] }, young: { count: 0, names: [] } }] })] })
    expect(at('server-plan-sign-in').text()).toBe('infra.ops.remove.signIn(steps=2)')
  })

  it('cannot be approved before the list has loaded; the chat card only leads here', async () => {
    await openPlan({}, { log: null, logDigest: null })
    expect(at('server-plan-approve').attributes('disabled')).toBeDefined()
    expect(at('server-remove-absent').text()).toContain('infra.ops.remove.notReadYet')
    w.unmount()
    await openPlan({ proposingOff: true }, { full: false })
    expect(at('server-plan-approve').exists()).toBe(false)
    expect(at('server-plan-goes').exists()).toBe(false)
    expect(at('server-plan-proposing-off').exists()).toBe(true)
  })

  it('approving alone shows each list again with its own tick', async () => {
    await openPlan({ can: { ...planView().can, approve: false, approveAlone: true } })
    await press('server-plan-approve-alone')
    const shown = w.findAll('[data-testid="server-plan-alone-step"]')
    expect(shown).toHaveLength(4)
    expect(shown[0]!.text()).toContain('/srv/a/old.log')
    expect(shown[3]!.text()).toContain('docker stop "web 1"')
    expect(at('server-plan-alone-go').attributes('disabled')).toBeDefined()
    expect(at('server-plan-alone-go').text()).toContain('n=2,size=infra.ops.space.atMost(size=500 MB)')
  })

  it('the journal: from what date entries remain, and that it holds sign-ins', async () => {
    const s = step('j', 'journal.trim', { keepDays: 120 })
    await open(ServerStepDetail, { step: s, hostName: (x: string) => x, row: row('j', { what: 'journal', items: [file('/var/log/journal/x/system@1.journal', 8 * MB, 200)], keptFrom: NOW - 119 * 86_400 }) })
    expect(at('server-remove-kept-from').text()).toBe('infra.ops.remove.keptFrom(when=2026-08-29T00:00:00.000Z)')
    expect(w.findAll('[data-testid="server-remove-warning"]').map((x) => x.text())).toEqual(['infra.ops.remove.warning.journal_sign_in'])
    w.unmount()
    await open(ServerStepDetail, { step: { ...s, params: { keepDays: 30 } }, hostName: (x: string) => x, row: null })
    expect(w.findAll('[data-testid="server-remove-warning"]')).toHaveLength(2)
  })
})

describe('the log and the run', () => {
  it('gives the rows together with their digest, and names what stayed', async () => {
    const rows = [...log, row('s1', null, { seq: 9, phase: 'run', space: { removed: 1, freed: 5, atMost: false, aside: false, unsure: false, before: null, after: null, skipped: [{ item: '/srv/a/old.log', why: 'in_use' }] } })]
    answer = (url) => (url === '/log' ? rows : {})
    await open(ServerRunLog, { url: '/log' })
    const [digest, entries] = w.emitted('loaded')![0] as [string, RunLogEntry[]]
    expect(entries).toHaveLength(4)
    expect(digest).toBe(await dryRunLogDigest(entries))
    expect(at('server-run-log-stayed').text()).toContain('/srv/a/old.log · infra.ops.remove.skip.in_use')
  })

  it('puts the promise beside what went and what the disk really gained', async () => {
    const run = { id: 'r', planId: 'p', status: 'done', hosts: [{ assetId: 'h', name: 'web-1', batch: 0, status: 'ok' }], counts: { ok: 1, running: 0, waiting: 0, failed: 0, stopped: 0 }, batchCount: 1, batchIndex: 0, can: {}, createdAt: '', summary: 'x', space: { promised: 500 * MB, promisedAtMost: true, freed: 300 * MB, measured: -2 * MB, aside: 1, skipped: 2, unsure: 1 } } as unknown as ServerRunView
    answer = () => run
    await open(ServerRunCard, { runId: 'r' })
    expect(at('server-run-space').findAll('dd').map((x) => x.text())).toEqual(['infra.ops.space.atMost(size=500 MB)', '300 MB', 'infra.ops.space.less(size=2 MB)'])
    expect(at('server-run-unsure').text()).toBe('infra.ops.space.unsure(n=1)')
    expect(at('server-run-skipped').text()).toBe('infra.ops.space.skipped(n=2)')
    expect(w.text()).toContain('infra.ops.space.aside(n=1)')
  })
})

describe('asking for a plan', () => {
  const look = (over: Partial<LookSessionView>) => ({ id: LOOK, proposal: null, proposeProblem: null, ...over }) as LookSessionView
  const proposal = (over: object) => ({ id: 'x', status: 'planned', reason: null, wish: '', askedByName: 'Ann', planId: 'p1', createdAt: '', ...over }) as LookSessionView['proposal']

  it('happens only on the press, with the wish', async () => {
    answer = () => look({ proposal: proposal({ status: 'running', planId: null }), proposeProblem: 'running' })
    await open(ServerLookPropose, { look: look({}) })
    expect(sent).toEqual([])
    await at('look-propose-wish').find('textarea').setValue(' keep three images ')
    await press('look-propose-go')
    expect(sent).toEqual([{ url: `/infra/looks/${LOOK}/propose`, body: { wish: 'keep three images' } }])
    await w.setProps({ look: (w.emitted('changed')![0] as [LookSessionView])[0] })
    expect(at('look-propose-running').exists()).toBe(true)
    expect(at('look-propose-go').exists()).toBe(false)
  })

  it('leads to the plan, or says why there is none', async () => {
    await open(ServerLookPropose, { look: look({ proposal: proposal({}), proposeProblem: 'busy_plan' }) })
    expect(at('look-propose-plan').attributes('href')).toBe('/infra/ops/plans/p1')
    expect(at('look-propose-blocked').text()).toBe('infra.look.propose.why.busy_plan')
    await w.setProps({ look: look({ proposal: proposal({ status: 'none', reason: 'All of it is in use', planId: null }) }) })
    expect(at('look-propose-none').text()).toBe('All of it is in use')
    await w.setProps({ look: look({ proposal: proposal({ status: 'failed', reason: 'refused_too_often', planId: null }) }) })
    expect(at('look-propose-failed').text()).toContain('infra.look.propose.why.refused_too_often')
    expect(at('look-propose-go').text()).toBe('infra.look.propose.again')
  })
})

describe('folders moved aside', () => {
  const aside = (over: Partial<SetAsideRow> = {}): SetAsideRow => ({ id: 'a1', path: '/opt/app/releases', at: '/opt/app/.yoda-aside-12345678-s2/releases', entries: 12, bytes: 700 * MB, movedAt: '2026-12-20T00:00:00Z', planId: 'p1', whole: true, openPlanId: null, canAct: true, ...over })

  it('one whose removal broke off says it is not certain, and offers to delete what is left', async () => {
    answer = () => [aside(), aside({ id: 'a2', whole: false })]
    await open(ServerSetAside, { assetId: 'h' })
    expect(w.findAll('[data-testid="server-set-aside-unsure"]')).toHaveLength(1)
    expect(w.findAll('[data-testid="server-set-aside-delete"]').map((x) => x.text())).toEqual(['infra.ops.setAside.delete', 'infra.ops.setAside.deleteRest'])
  })

  it('waits while the server is read, then opens the plan', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let read = false
    answer = (_u, method) => (method === 'POST' ? { planId: read ? 'p2' : null, reading: !read } : [aside()])
    await open(ServerSetAside, { assetId: 'h' })
    await press('server-set-aside-restore')
    expect(w.text()).toContain('infra.ops.setAside.reading')
    expect(went).toEqual([])
    read = true
    await vi.advanceTimersByTimeAsync(5000)
    await settle()
    expect(went).toEqual(['/infra/ops/plans/p2'])
    expect(sent.map((x) => x.body)).toEqual([{ action: 'restore' }, { action: 'restore' }])
  })

  it('shows nothing without a folder, no buttons without the right, and the open plan', async () => {
    answer = () => []
    await open(ServerSetAside, { assetId: 'h' })
    expect(at('server-set-aside').exists()).toBe(false)
    w.unmount()
    answer = () => [aside({ canAct: false }), aside({ id: 'a2', openPlanId: 'p3' })]
    await open(ServerSetAside, { assetId: 'h' })
    expect(at('server-set-aside-delete').exists()).toBe(false)
    expect(at('server-set-aside-open').attributes('href')).toBe('/infra/ops/plans/p3')
  })
})
