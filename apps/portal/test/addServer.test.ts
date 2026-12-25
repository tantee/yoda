// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as vue from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import AddServer from '../app/pages/infra/add-server.vue'
import { useI18n } from './support/imports'

/** Add server (1.117.39, owner report): the button was disabled with nothing saying why. Since 1.120.0 the one form. */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never
globalThis.visualViewport ??= new EventTarget() as never

const site = (id: string, from: string[]) => ({ id, name: id, note: '', fromAddresses: from, runners: [], hostCount: 0, createdAt: '' })
let sites: unknown[]
const api = async (url: string) => {
  if (url === '/infra/ssh/me') return { isAdmin: true, isInfraOperator: true, canManage: true, canSeeVault: true }
  if (url === '/infra/sites') return sites
  if (url === '/projects') return [{ id: 'p1', name: 'ระบบแล็บ', status: 'active' }]
  if (url.endsWith('/seal-keys')) return []
  throw new Error(url)
}
const slot = { template: '<div><slot /><slot name="meta" /></div>' }
let w: VueWrapper
const open = async () => {
  w = mount(AddServer, { global: { plugins: [createVuetify({ components })], stubs: { PageHeader: slot, SkeletonList: slot, EmptyState: slot } } })
  await flushPromises()
}
const missing = () => w.find('[data-testid="add-server-missing"]')
const next = () => w.find<HTMLButtonElement>('[data-testid="add-server-go"]')
const pick = async (label: string, value: string) => {
  w.findAllComponents(components.VSelect).find((s) => String(s.props('label')).includes(label))!.vm.$emit('update:modelValue', value)
  await vue.nextTick()
}

beforeEach(() => {
  for (const [k, v] of Object.entries({ ...vue, useI18n, useApi: () => api, useRoute: () => ({ path: '/infra/add-server', query: {} }), useRouter: () => ({ replace: vi.fn() }), definePageMeta: () => {}, errorKey: () => 'errors.unknown', usePublicConfig: () => ({ config: vue.ref(null) }) })) vi.stubGlobal(k, v)
  sites = [site('s1', ['192.0.2.10']), site('s2', [])]
})
afterEach(() => {
  w.unmount()
  vi.unstubAllGlobals()
})

describe('Add server says what is missing', () => {
  it('names each missing field beside the disabled button, and nothing once the step is complete', async () => {
    await open()
    expect(missing().text()).toBe('common.missing(items=infra.vault.site, infra.addServer.address, infra.addServer.loginUser, infra.addServer.password, infra.addServer.project)')
    expect(next().element.disabled).toBe(true)
    expect(next().attributes('aria-describedby')).toBe(missing().attributes('id'))
    await pick('infra.vault.site', 's1')
    await w.find('[data-testid="add-server-address"] input').setValue('192.0.2.21')
    expect(missing().text()).toBe('common.missing(items=infra.addServer.loginUser, infra.addServer.password, infra.addServer.project)')
    await w.find('[data-testid="add-server-login-user"] input').setValue('somchai')
    await w.find('[data-testid="add-server-password"] input').setValue('a-throwaway-password')
    await pick('infra.addServer.project', 'p1')
    expect(missing().exists()).toBe(false)
    expect(next().element.disabled).toBe(false)
  })

  it('a wrong address, and a site without runner addresses, are named too', async () => {
    await open()
    await pick('infra.vault.site', 's2')
    await pick('infra.addServer.project', 'p1')
    await w.find('[data-testid="add-server-address"] input').setValue('not an address')
    expect(missing().text()).toBe('common.missing(items=infra.addServer.missingFrom, infra.addServer.address, infra.addServer.loginUser, infra.addServer.password)')
    expect(w.text()).toContain('infra.addServer.addressBad')
  })

  it('marks the required fields in their labels, and says when there is no site yet', async () => {
    sites = []
    await open()
    for (const f of ['infra.vault.site', 'infra.addServer.address', 'infra.addServer.port', 'infra.addServer.loginUser', 'infra.addServer.password', 'infra.addServer.project']) expect(w.text()).toContain(`infra.addServer.required(label=${f})`)
    expect(w.text()).toContain('infra.ssh.access.noSite')
  })
})
