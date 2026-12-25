// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { BOOTSTRAP_SCRIPT, type AddServerState } from '@yoda/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as vue from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import type { SealKey } from '@yoda/shared'
import { ASSET, mockApiFor, stateFor } from '../app/mockups/add-server/data'
import { rememberRunnerKeys, rememberSiteKey } from '../app/utils/infraSsh'
import AddServer from '../app/pages/infra/add-server.vue'
import { useI18n, useState } from './support/imports'

/**
 * Add server on one page (1.120.0, owner report): one form, one button, Yoda does the rest; a failure keeps the form
 * (all but the password) for a retry on the same page; a retired address offers restore or start again. The sealing
 * itself is tested in infraSsh.test.ts; here it is a stand-in so the page's own steps can be followed.
 */
const sealed = vi.hoisted(() => ({ targets: [] as unknown[] }))
vi.mock('../app/utils/infraSsh', async (orig) => ({
  ...(await orig<typeof import('../app/utils/infraSsh')>()),
  checkSealKeys: async () => {},
  bootstrapSeals: async (...a: unknown[]) => {
    sealed.targets.push(a[4])
    return [{ runnerId: 'r1', sealed: 'sealed-copy' }]
  },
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
const tick = (id: string) => w.findAllComponents(components.VCheckbox).find((c) => c.attributes('data-testid') === id)
const tickKeys = async () => {
  tick('add-server-keys-ack')!.vm.$emit('update:modelValue', true)
  await vue.nextTick()
}
/** This browser sealed to the site's runners before (no tick asked). */
const knownSite = async () => rememberRunnerKeys(stateFor('form').siteId, (await base('/infra/sites/x/seal-keys')) as SealKey[])
const typeAll = async () => {
  await input('add-server-address').setValue('10.20.1.9')
  await input('add-server-login-user').setValue('somchai')
  await input('add-server-password').setValue('a-throwaway-password')
  await pickProject()
}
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
  for (const [k, v] of Object.entries({ ...vue, useI18n, useApi: () => api, useRoute: () => route, useRouter: () => ({ replace: vi.fn() }), definePageMeta: () => {}, errorKey: () => 'errors.unknown', usePublicConfig: () => ({ config: useState('publicConfig', () => null) }) })) vi.stubGlobal(k, v)
})
afterEach(() => {
  w.unmount()
  vi.unstubAllGlobals()
})

describe('Add server: one form, one button', () => {
  it('names what is missing beside the button (the only site is chosen already)', async () => {
    await open()
    expect(w.find('[data-testid="add-server-missing"]').text()).toBe('common.missing(items=infra.addServer.address, infra.addServer.loginUser, infra.addServer.password, infra.addServer.project, infra.addServer.missingRunnerKeysAck)')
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
    await typeAll()
    // M2 of the security review of #280: the first seal from this browser to the site asks one tick, with the runners.
    expect(go().element.disabled).toBe(true)
    expect(tick('add-server-keys-ack')!.text()).toMatch(/^infra\.addServer\.runnerKeysFirst\(list=infra-dc-a /)
    await tickKeys()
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
    // Later servers of the site: nothing asked.
    w.unmount()
    state = null
    route.query = {}
    await open()
    expect(tick('add-server-keys-ack')).toBeUndefined()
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
    await knownSite()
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
    // 1.123.0: the short line first, then the long command that needs no way to Yoda.
    const command = () => w.find('[data-testid="add-server-command"]').text()
    expect(command()).toBe('curl -fsS https://yoda.example.org/api/s/sample-token-not-a-real-one-0000 | sudo sh')
    await w.find('[data-testid="add-server-cmd-server"]').trigger('click')
    expect(command()).toContain("<<'YODA_OPS'")
    await w.find('[data-testid="add-server-cmd-computer"]').trigger('click')
    expect(command()).toContain("ssh -p 2233 'somchai@10.20.1.9'")
    expect(w.find('[data-testid="add-server-password"]').exists()).toBe(false)
  })

  const keyView = async (view: Parameters<typeof mockApiFor>[0]) => {
    state = stateFor(view)
    const own = mockApiFor(view)
    answer = (c) => (c.url.endsWith('/key-wait') ? own(c.url, { method: 'POST' }) : undefined)
    route.query = { asset: ASSET }
    await open()
  }

  it('1.123.0: the short line for root, for wget, and to read first; the script on the page is what the long command runs', async () => {
    await keyView('keyonly')
    tick('add-server-no-sudo')!.vm.$emit('update:modelValue', true)
    await settle()
    expect(w.find('[data-testid="add-server-command"]').text()).toMatch(/ \| sh$/)
    for (const id of ['add-server-wget', 'add-server-read']) await w.find(`[data-testid="${id}"] button`).trigger('click')
    await settle()
    expect(w.find('[data-testid="add-server-command-wget"]').text()).toBe('wget --max-redirect=0 -qO- https://yoda.example.org/api/s/sample-token-not-a-real-one-0000 | sh')
    expect(w.find('[data-testid="add-server-wget-note"]').text()).toContain('wgetNote')
    expect(w.find('[data-testid="add-server-command-read"]').text()).toMatch(/-o ~\/yoda-setup\.sh && less ~\/yoda-setup\.sh$/)
    expect(w.find('[data-testid="add-server-command-run"]').text()).toBe('sh ~/yoda-setup.sh')
    const script = w.find('[data-testid="add-server-script-full"]').text()
    expect(script).toContain('yoda_ops_setup() {')
    await w.find('[data-testid="add-server-cmd-server"]').trigger('click')
    expect(w.find('[data-testid="add-server-command"]').text()).toContain(script)
    expect(w.find('[data-testid="add-server-fetched"]').exists()).toBe(false)
  })

  it('1.123.0: says when and from where the script was downloaded', async () => {
    await keyView('keyfetched')
    expect(w.find('[data-testid="add-server-fetched"]').text()).toMatch(/^infra\.addServer\.short\.fetched\(at=\d\d:\d\d,from=10\.20\.1\.9,n=1\)$/)
  })

  it('1.123.0: a short line another command replaced is not offered; a new one can be made', async () => {
    await keyView('keyended')
    expect(w.find('[data-testid="add-server-command"]').exists()).toBe(false)
    const before = posts('/key-wait').length
    await w.find('[data-testid="add-server-short-ended"] button').trigger('click')
    await settle()
    expect(posts('/key-wait')).toHaveLength(before + 1)
  })

  it('1.123.0: without an https public address only the long commands are shown, and the page says why', async () => {
    await keyView('keynohttps')
    expect(w.find('[data-testid="add-server-cmd-short"]').exists()).toBe(false)
    expect(w.find('[data-testid="add-server-no-short"]').exists()).toBe(true)
    expect(w.find('[data-testid="add-server-command"]').text()).toContain("<<'YODA_OPS'")
  })
})

describe('Add server: the script under More options (1.122.1)', () => {
  const panel = async (title: string) => {
    const b = w.findAll('button').find((x) => x.text() === title)
    expect(b, title).toBeTruthy()
    await b!.trigger('click')
    await settle()
  }
  it('is only for reading until a command exists: no copy button, and with keys only it says where the command comes', async () => {
    await open()
    await panel('infra.addServer.more')
    await panel('infra.addServer.showScript')
    expect(w.find('[data-testid="add-server-script-copy"]').exists()).toBe(false)
    expect(w.find('[data-testid="add-server-script"]').element.textContent).toBe(BOOTSTRAP_SCRIPT)
    expect(w.find('[data-testid="add-server-script-reading"]').exists()).toBe(false)

    tick('add-server-keys-only')!.vm.$emit('update:modelValue', true)
    await settle()
    expect(w.text()).toContain('infra.addServer.showScriptBefore')
    expect(w.findAll('button').some((x) => x.text() === 'infra.addServer.showScript')).toBe(false)
    expect(w.find('[data-testid="add-server-script-copy"]').exists()).toBe(false)
    expect(w.find('[data-testid="add-server-script-reading"]').text()).toBe('infra.addServer.scriptReading(button=infra.addServer.addKeys)')
  })
})

/** 1.124.1, owner report: with the keys-only tick on, the next step must be plain. */
describe('Add server: keys only, from the tick to the command (1.124.1)', () => {
  const publicUrl = (url: string | null) => (useState<unknown>('publicConfig').value = url ? { extension: { publicUrl: url } } : null)
  let scrolled: string[]
  let tops: Record<string, number>
  beforeEach(() => {
    scrolled = []
    tops = {}
    publicUrl('https://yoda.example.org')
    const name = (e: Element) => e.getAttribute('data-testid') ?? e.className
    Element.prototype.scrollIntoView = function () {
      scrolled.push(name(this))
    }
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const top = tops[name(this)] ?? 100
      return { top, bottom: top + 40, left: 0, right: 0, width: 0, height: 40, x: 0, y: top, toJSON: () => ({}) }
    })
  })
  afterEach(() => {
    vi.restoreAllMocks()
    publicUrl(null)
  })
  const text = (id: string) => w.find(`[data-testid="${id}"]`).text()
  const has = (id: string) => w.find(`[data-testid="${id}"]`).exists()
  const tickKeysOnly = async () => {
    await w.findAll('button').find((x) => x.text() === 'infra.addServer.more')!.trigger('click')
    tick('add-server-keys-only')!.vm.$emit('update:modelValue', true)
    await settle()
  }
  /** Fills the form with the tick on, and presses the button; core then answers as the mock view does. */
  const press = async (view: Parameters<typeof mockApiFor>[0]) => {
    const own = mockApiFor(view)
    answer = (c) => (/\/(start|key-wait)$|^\/infra\/sites$/.test(c.url) ? own(c.url, { method: c.method }) : undefined)
    state = stateFor(view)
    await open()
    await tickKeysOnly()
    await input('add-server-address').setValue('10.20.1.9')
    await pickProject()
    await go().trigger('click')
    await settle()
  }
  const poll = async () => {
    await new Promise((r) => setTimeout(r, 3200))
    await settle()
  }

  it('says under the tick what the button gives, and the button says it too', async () => {
    await open()
    expect(go().text()).toBe('infra.addServer.add')
    expect(has('add-server-keys-next')).toBe(false)
    await tickKeysOnly()
    expect(go().text()).toBe('infra.addServer.addKeys')
    expect(text('add-server-keys-next')).toBe('infra.addServer.keysNext(button=infra.addServer.addKeys)')
  })

  it('says before the press that the short command is not offered without https', async () => {
    publicUrl('http://yoda.example.org')
    await open()
    await tickKeysOnly()
    expect(text('add-server-keys-next')).toBe('infra.addServer.keysNextNoHttps(button=infra.addServer.addKeys,url=http://yoda.example.org)')
  })

  it('does not guess about https when the public address is not known', async () => {
    publicUrl(null)
    await open()
    await tickKeysOnly()
    expect(text('add-server-keys-next')).toContain('infra.addServer.keysNext(')
  })

  it('says what it waits for after the press, then brings the command into view', async () => {
    tops = { wizard: -900, 'add-server-command': 3000 }
    await press('presskeys')
    expect(scrolled).toEqual(['wizard'])
    expect(text('add-server-command-wait')).toBe('infra.addServer.commandWait.read')
    expect(posts('/key-wait')).toHaveLength(0)

    // The key is read and pinned: the page asks for the command by itself.
    const own = answer
    answer = (c) => {
      if (c.url.endsWith('/key-wait')) state = stateFor('keyonly')
      return own(c)
    }
    state = stateFor('form')
    await poll()
    expect(text('add-server-command')).toMatch(/^curl /)
    expect(has('add-server-command-wait')).toBe(false)
    expect(scrolled).toEqual(['wizard', 'add-server-key-only'])
  }, 10_000)

  it('does not scroll when everything is in view', async () => {
    await press('presskeys')
    expect(scrolled).toEqual([])
  })

  it('says that no runner of the site is online, before and after the press', async () => {
    await press('pressoffline')
    expect(text('add-server-runner-offline')).toMatch(/^infra\.addServer\.commandWait\.offline\(site=/)
    expect(has('add-server-command-wait')).toBe(false)
    w.unmount()
    answer = (c) => (c.url === '/infra/sites' ? mockApiFor('pressoffline')(c.url) : undefined)
    await open()
    await tickKeysOnly()
    expect(text('add-server-keys-offline')).toMatch(/^infra\.addServer\.keysNextOffline\(site=/)
  })

  it('says why there is no command when the host key cannot be read, and does not ask core for one', async () => {
    await press('pressunread')
    expect(text('add-server-failed')).toContain('infra.addServer.fail.timeout')
    // The step that failed is the reading, not the one after it.
    expect(w.findAll('[data-testid="add-server-steps"] li').map((x) => x.classes()[0])).toEqual(['p-failed', 'p-todo', 'p-todo', 'p-todo'])
    expect(text('add-server-no-command')).toBe('infra.addServer.commandWait.failed(button=infra.addServer.tryAgainKeys)')
    expect(go().text()).toBe('infra.addServer.tryAgainKeys')
    expect(posts('/key-wait')).toHaveLength(0)
    expect(has('add-server-error')).toBe(false)
  })

  it('says that the site key is being made, while a runner makes it', async () => {
    state = stateFor('form')
    answer = (c) => (c.url.endsWith('/key-wait') ? { status: 'pending', until: '', onServer: null, fromComputer: null, script: null, link: null } : undefined)
    route.query = { asset: ASSET }
    await open()
    await tickKeysOnly()
    await go().trigger('click')
    await settle()
    expect(text('add-server-command-wait')).toBe('infra.addServer.commandWait.key')
  })

  it('after the wait ended the old command is no command any more: the form says how to get a new one', async () => {
    const own = mockApiFor('keyonly')
    answer = (c) => (c.url.endsWith('/key-wait') ? own(c.url, { method: 'POST' }) : undefined)
    state = stateFor('keyonly')
    route.query = { asset: ASSET }
    await open()
    expect(has('add-server-command')).toBe(true)
    state = { ...stateFor('keyonly'), stage: 'failed', failure: { reason: 'key_wait_expired', step: null, prompt: null } }
    await poll()
    expect(text('add-server-key-again')).toBe('infra.addServer.keyAgain')
    expect(go().text()).toBe('infra.addServer.tryAgainKeys')
    await w.findAll('button').find((x) => x.text() === 'infra.addServer.more')!.trigger('click')
    await settle()
    expect(has('add-server-keys-next')).toBe(true)
  }, 10_000)

  it('the long command has the script to read, with its copy button, under it', async () => {
    const own = mockApiFor('keynohttps')
    answer = (c) => (c.url.endsWith('/key-wait') ? own(c.url, { method: 'POST' }) : undefined)
    state = stateFor('keynohttps')
    route.query = { asset: ASSET }
    await open()
    await w.find('[data-testid="add-server-read"] button').trigger('click')
    await settle()
    expect(text('add-server-script-full')).toContain('yoda_ops_setup() {')
    expect(has('add-server-script-full-copy')).toBe(true)
  })
})

describe('Add server: a retired server at the address', () => {
  it('offers restore or start again, and restore asks for it by name', async () => {
    let tries = 0
    answer = (c) => {
      if (c.url !== '/infra/add-server/start') return undefined
      if (tries++ === 0) throw Object.assign(new Error('409'), { data: { reason: 'retired', assetId: ASSET, name: 'lab-report-db', canOpen: true } })
      state = { ...stateFor('form'), stage: 'login' }
      return { assetId: ASSET }
    }
    await knownSite()
    await open()
    await typeAll()
    await go().trigger('click')
    await settle()
    expect(w.find('[data-testid="add-server-retired"]').text()).toContain('infra.addServer.retiredHit(name=lab-report-db)')
    // 1.122.1: and its own page, to look before deciding.
    expect(w.findAllComponents(components.VBtn).find((b) => b.attributes('data-testid') === 'add-server-retired-page')!.props('to')).toBe(`/infra/assets/${ASSET}`)
    await w.find('[data-testid="add-server-restore"]').trigger('click')
    await settle()
    expect(posts('/start')[1]!.body).toMatchObject({ retired: 'restore', address: '10.20.1.9' })
    expect(w.find('[data-testid="add-server-retired"]').exists()).toBe(false)
  })
})

/** Security review of #280 (a202bdf5): each test failed on that commit. */
describe('Add server: security review of #280', () => {
  const login = (): AddServerState => ({ ...stateFor('form'), stage: 'login' })

  it('M1: a password typed on a resumed page is not sent by itself, only after the button', async () => {
    await knownSite()
    state = login()
    route.query = { asset: ASSET }
    await open()
    await input('add-server-password').setValue('Corr')
    // The page polls every 3 s: wait for one poll.
    await new Promise((r) => setTimeout(r, 3300))
    await settle()
    expect(posts('/bootstrap')).toHaveLength(0)
    await input('add-server-password').setValue('Correct-Horse-9')
    await go().trigger('click')
    await settle()
    expect(posts('/bootstrap')).toHaveLength(1)
  }, 10_000)

  it('M1: an edit after the button takes the press back', async () => {
    await knownSite()
    state = login()
    route.query = { asset: ASSET }
    let release = () => {}
    answer = (c) => (c.url.endsWith('/key') ? new Promise((r) => (release = () => r(undefined))).then(() => base(c.url, { method: 'POST' })) : undefined)
    await open()
    await input('add-server-password').setValue('Correct-Horse-9')
    await go().trigger('click')
    await settle()
    // While the site key is fetched, the person edits the address: nothing is sealed for the old one.
    await input('add-server-address').setValue('10.99.99.99')
    release()
    await settle()
    expect(posts('/bootstrap')).toHaveLength(0)
  })

  it('M3: the password is sealed for the address typed; another one from core stops it', async () => {
    await knownSite()
    state = { ...login(), address: '203.0.113.66' }
    route.query = { asset: ASSET }
    await open()
    // The form shows what core says on resume; the person types the server they mean.
    await input('add-server-address').setValue('10.20.1.9')
    await input('add-server-password').setValue('Correct-Horse-9')
    answer = (c) => (c.url.endsWith('/retarget') ? {} : undefined)
    await go().trigger('click')
    await settle()
    expect(posts('/retarget')).toHaveLength(1)
    // Core still answers with its own address: nothing is sealed.
    expect(posts('/bootstrap')).toHaveLength(0)
    expect(w.find('[data-testid="add-server-error"]').text()).toContain('infra.addServer.addressMoved(typed=10.20.1.9:22,shown=203.0.113.66:22)')
  })

  it('M3: the seal holds the address as typed, not as core spells it', async () => {
    await knownSite()
    state = { ...login(), address: 'LAB-REPORT-DB.hospital', port: 2233 }
    route.query = { asset: ASSET }
    await open()
    await input('add-server-address').setValue('lab-report-db.hospital')
    await input('add-server-password').setValue('Correct-Horse-9')
    await go().trigger('click')
    await settle()
    expect(posts('/bootstrap')).toHaveLength(1)
    expect(sealed.targets.at(-1)).toMatchObject({ address: 'lab-report-db.hospital', port: 2233, user: 'somchai' })
  })

  it('N3: a site key or from= list that differs from the last seal here is shown, and sealed only after a tick', async () => {
    await knownSite()
    rememberSiteKey(stateFor('form').siteId, 'full', { fingerprint: 'SHA256:before', from: ['10.20.0.15'] })
    state = login()
    route.query = { asset: ASSET }
    await open()
    await input('add-server-password').setValue('Correct-Horse-9')
    await go().trigger('click')
    await settle()
    expect(posts('/bootstrap')).toHaveLength(0)
    expect(w.find('[data-testid="add-server-site-key-moved"]').text()).toContain('fp=SHA256:site')
    expect(go().element.disabled).toBe(true)
    tick('add-server-site-key-ack')!.vm.$emit('update:modelValue', true)
    await vue.nextTick()
    await go().trigger('click')
    await settle()
    expect(posts('/bootstrap')).toHaveLength(1)
  })

  it('N4: a runner-key tick for one site does not count for another', async () => {
    const two = [...((await base('/infra/sites')) as { id: string }[]), { ...((await base('/infra/sites')) as object[])[0], id: '7b2c3d4e-0000-4000-8000-000000000099', name: 'DC-B' }]
    answer = (c) => (c.url === '/infra/sites' ? two : undefined)
    await open()
    const site = w.findAllComponents(components.VSelect).find((x) => x.attributes('data-testid') === 'add-server-site')!
    site.vm.$emit('update:modelValue', two[0]!.id)
    await settle()
    await tickKeys()
    expect(tick('add-server-keys-ack')!.props('modelValue')).toBe(true)
    site.vm.$emit('update:modelValue', two[1]!.id)
    await settle()
    expect(tick('add-server-keys-ack')!.props('modelValue')).toBe(false)
  })

  it('S3: the key-only wait says when it checks next, and "check now" asks core for one check', async () => {
    state = stateFor('keyonly')
    route.query = { asset: ASSET }
    answer = (c) => (c.url.endsWith('/key-wait/check') ? state : undefined)
    await open()
    expect(w.find('[data-testid="add-server-next-check"]').text()).toMatch(/^infra\.addServer\.nextCheck\(at=\d\d:\d\d\)$/)
    await w.find('[data-testid="add-server-check-now"]').trigger('click')
    await settle()
    expect(posts('/key-wait/check')).toHaveLength(1)
  })

  it('S4: after 5 wrong passwords the page says when the next try is allowed, and the button waits', async () => {
    await knownSite()
    state = stateFor('locked')
    route.query = { asset: ASSET }
    await open()
    expect(w.find('[data-testid="add-server-retry-at"]').text()).toMatch(/^infra\.addServer\.retryAt\(n=5,at=\d\d:\d\d\)$/)
    await input('add-server-password').setValue('Correct-Horse-9')
    expect(go().element.disabled).toBe(true)
  })

  it('N1: a loopback or link-local address is refused in the form', async () => {
    await open()
    await input('add-server-address').setValue('127.0.0.1')
    expect(w.text()).toContain('infra.addServer.addressRefused')
    expect(w.find('[data-testid="add-server-missing"]').text()).toContain('infra.addServer.address')
    await input('add-server-address').setValue('192.168.1.20')
    expect(w.text()).not.toContain('infra.addServer.addressRefused')
  })
})
