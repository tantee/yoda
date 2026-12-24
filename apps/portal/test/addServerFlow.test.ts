// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { AddServerState } from '@yoda/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as vue from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import { ASSET, mockApiFor, stateFor } from '../app/mockups/add-server/data'
import AddServer from '../app/pages/infra/add-server.vue'
import { useI18n } from './support/imports'

/**
 * Add server on one page (1.119.0, owner report): one form, one button, Yoda does the rest; a failure keeps the form
 * (all but the password) for a retry on the same page; a retired address offers restore or start again. The sealing
 * itself is tested in infraSsh.test.ts; here it is a stand-in so the page's own steps can be followed.
 */
vi.mock('../app/utils/infraSsh', async (orig) => ({
  ...(await orig<typeof import('../app/utils/infraSsh')>()),
  checkSealKeys: async () => {},
  bootstrapSeals: async () => [{ runnerId: 'r1', sealed: 'sealed-copy' }],
}))

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never
globalThis.visualViewport ??= new EventTarget() as never

type Call = { url: string; method: string; body: Record<string, unknown> }
let calls: Call[]
let state: AddServerState | null
let answer: (c: Call) => unknown
const route = vue.reactive({ path: '/infra/add-server', query: {} as Record<string, string> })
const base = mockApiFor('form')
const api = async (url: string, opts: { method?: string; body?: Record<string, unknown> } = {}) => {
  const c = { url, method: opts.method ?? 'GET', body: opts.body ?? {} }
  calls.push(c)
  const own = answer(c)
  if (own !== undefined) return own
  if (url.endsWith('/state') || url.endsWith('/key-wait/tick')) return state
  return base(url, opts)
}
const posts = (end: string) => calls.filter((c) => c.method === 'POST' && c.url.endsWith(end))

const slot = { template: '<div><slot /><slot name="meta" /></div>' }
let w: VueWrapper
const open = async () => {
  w = mount(AddServer, { global: { plugins: [createVuetify({ components })], stubs: { PageHeader: slot, SkeletonList: slot, EmptyState: slot } } })
  await settle()
}
const settle = async () => {
  for (let i = 0; i < 12; i++) {
    await flushPromises()
    await new Promise((r) => setTimeout(r, 0))
  }
}
const input = (id: string) => w.find<HTMLInputElement>(`[data-testid="${id}"] input`)
const go = () => w.find<HTMLButtonElement>('[data-testid="add-server-go"]')
const pickProject = async () => {
  w.findAllComponents(components.VSelect).find((s) => String(s.props('label')).includes('infra.addServer.project'))!.vm.$emit('update:modelValue', '7b2c3d4e-0000-4000-8000-000000000010')
  await vue.nextTick()
}

beforeEach(() => {
  calls = []
  state = null
  answer = () => undefined
  route.query = {}
  localStorage.clear()
  for (const [k, v] of Object.entries({ ...vue, useI18n, useApi: () => api, useRoute: () => route, useRouter: () => ({ replace: vi.fn() }), definePageMeta: () => {}, errorKey: () => 'errors.unknown' })) vi.stubGlobal(k, v)
})
afterEach(() => {
  w.unmount()
  vi.unstubAllGlobals()
})

describe('Add server: one form, one button', () => {
  it('names what is missing beside the button (the only site is chosen already)', async () => {
    await open()
    expect(w.find('[data-testid="add-server-missing"]').text()).toBe('infra.addServer.missing(items=infra.addServer.address, infra.addServer.loginUser, infra.addServer.password, infra.addServer.project)')
    expect(go().element.disabled).toBe(true)
  })

  it('then trusts the key on first contact, seals the password once, clears it, and shows the progress', async () => {
    const login: AddServerState = { ...stateFor('form'), stage: 'login' }
    const trust: AddServerState = { ...login, stage: 'trust', hostKey: { ...login.hostKey, status: 'scanned', fingerprint: null, firstContact: false } }
    answer = (c) => {
      if (c.url === '/infra/add-server/start') {
        state = trust
        return { assetId: ASSET }
      }
      if (c.url.endsWith('/trust')) state = login
      if (c.url.endsWith('/bootstrap')) state = stateFor('progress')
      return undefined
    }
    await open()
    await input('add-server-address').setValue('10.20.1.9')
    await input('add-server-login-user').setValue('somchai')
    await input('add-server-password').setValue('a-throwaway-password')
    await pickProject()
    expect(go().element.disabled).toBe(false)
    await go().trigger('click')
    await settle()

    expect(posts('/start')[0]!.body).toMatchObject({ address: '10.20.1.9', port: 22, loginUser: 'somchai' })
    expect(posts('/trust')).toHaveLength(1)
    expect(posts('/trust')[0]!.body).toMatchObject({ compared: false, acknowledged: false })
    const boot = posts('/bootstrap')
    expect(boot).toHaveLength(1)
    expect(boot[0]!.body).toMatchObject({ loginUser: 'somchai', authMethod: 'password', seals: [{ runnerId: 'r1', sealed: 'sealed-copy' }] })
    expect(JSON.stringify(calls)).not.toContain('a-throwaway-password')
    expect(w.find('[data-testid="add-server-steps"]').exists()).toBe(true)
    expect(w.find('[data-testid="add-server-form"]').exists()).toBe(false)
  })
})

describe('Add server: patient data', () => {
  it('waits for one click, worded as accepting the key shown, never as a check', async () => {
    state = stateFor('patient')
    route.query = { asset: ASSET }
    await open()
    expect(posts('/trust')).toHaveLength(0)
    expect(w.find('[data-testid="add-server-scanned-fp"]').text()).toContain(state.hostKey.scanned[0]!.fingerprint)
    expect(w.text()).toContain('infra.addServer.trustPatient')
    await w.find('[data-testid="add-server-trust-btn"]').trigger('click')
    await settle()
    expect(posts('/trust')[0]!.body).toMatchObject({ compared: false, acknowledged: true })
  })
})

describe('Add server: failure and retry on the same page', () => {
  it('a wrong password says so, warns before a lock, keeps all but the password, and another address retargets', async () => {
    state = stateFor('failed')
    route.query = { asset: ASSET }
    await open()
    expect(w.find('[data-testid="add-server-failed"]').text()).toContain('infra.addServer.fail.wrong_password')
    expect(w.find('[data-testid="add-server-lock-warning"]').text()).toBe('infra.addServer.lockWarning(n=2)')
    expect(input('add-server-address').element.value).toBe('10.20.1.9')
    expect(input('add-server-port').element.value).toBe('22')
    expect(input('add-server-login-user').element.value).toBe('somchai')
    expect(input('add-server-password').element.value).toBe('')
    expect(go().element.disabled).toBe(true)

    await input('add-server-address').setValue('10.20.1.10')
    await input('add-server-password').setValue('the-right-throwaway')
    await go().trigger('click')
    await settle()
    expect(posts('/retarget')[0]!.body).toEqual({ address: '10.20.1.10', port: 22, loginUser: 'somchai' })
  })

  it('a server that takes keys only gets the one command, and the password is not used', async () => {
    state = { ...stateFor('form'), authMethods: ['publickey'] }
    answer = (c) => {
      if (c.url.endsWith('/key-wait')) state = stateFor('keyonly')
      return undefined
    }
    route.query = { asset: ASSET }
    await open()
    expect(posts('/key-wait')).toHaveLength(1)
    expect(posts('/bootstrap')).toHaveLength(0)
    expect(w.find('[data-testid="add-server-keys-server"]').exists()).toBe(true)
    expect(w.find('[data-testid="add-server-command"]').text()).toContain("<<'YODA_OPS'")
    expect(w.find('[data-testid="add-server-password"]').exists()).toBe(false)
  })
})

describe('Add server: a retired server at the address', () => {
  it('offers restore or start again, and restore asks for it by name', async () => {
    let tries = 0
    answer = (c) => {
      if (c.url !== '/infra/add-server/start') return undefined
      if (tries++ === 0) throw Object.assign(new Error('409'), { data: { reason: 'retired', assetId: ASSET, name: 'lab-report-db' } })
      state = { ...stateFor('form'), stage: 'login' }
      return { assetId: ASSET }
    }
    await open()
    await input('add-server-address').setValue('10.20.1.9')
    await input('add-server-login-user').setValue('somchai')
    await input('add-server-password').setValue('a-throwaway-password')
    await pickProject()
    await go().trigger('click')
    await settle()
    expect(w.find('[data-testid="add-server-retired"]').text()).toContain('infra.addServer.retiredHit(name=lab-report-db)')
    await w.find('[data-testid="add-server-restore"]').trigger('click')
    await settle()
    expect(posts('/start')[1]!.body).toMatchObject({ retired: 'restore', address: '10.20.1.9' })
    expect(w.find('[data-testid="add-server-retired"]').exists()).toBe(false)
  })
})
