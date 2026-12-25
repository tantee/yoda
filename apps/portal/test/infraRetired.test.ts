// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import type { InfraAsset } from '@yoda/shared'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as vue from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import StateSelect from '../app/components/infra/StateSelect.vue'
import Tab from '../app/components/infra/Tab.vue'
import { assetMockApi, ASSET } from '../app/mockups/add-server/data'
import AssetPage from '../app/pages/infra/assets/[id].vue'
import IndexPage from '../app/pages/infra/index.vue'
import { resetStates, useDateFormat, useI18n, useState } from './support/imports'

/**
 * Finding a retired asset again (1.122.1, owner's question): the infrastructure page and a project's tab list the
 * retired assets on request, and the page of a retired asset says where that list is.
 */
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never
globalThis.visualViewport ??= new EventTarget() as never

const sample = (await assetMockApi('active', 'removed')(`/infra/assets/${ASSET}`)) as InfraAsset
const LIVE: InfraAsset = { ...sample, id: 'a-live', name: 'lab-live' }
const OLD: InfraAsset = { ...sample, id: 'a-old', name: 'lab-old', state: 'retired', retiredAt: '2026-12-24T09:20:00.000Z' }

type Query = Record<string, string>
let route: { path: string; params: Record<string, string>; query: Query }
let queries: Query[]
let retired: InfraAsset[]
let fail: boolean
let other: ((url: string, opts?: { method?: string }) => unknown) | null
const replace = vi.fn(({ query }: { query: Query }) => void (route.query = query))
const push = vi.fn(async () => {})
const api = async (url: string, opts: { method?: string; query?: Query } = {}) => {
  if (other) return other(url, opts)
  if (url !== '/infra/assets' && url !== '/infra/map') return []
  queries.push(opts.query ?? {})
  if (fail) throw new Error('down')
  const rows = opts.query?.state === 'retired' ? retired : [LIVE]
  return url === '/infra/map' ? { assets: rows, links: [] } : rows
}

const slot = { template: '<div><slot /><slot name="actions" /><slot name="meta" /></div>' }
const link = { props: ['to'], template: '<a :href="to"><slot /></a>' }
const empty = { props: ['title'], template: '<div>{{ title }}<slot /></div>' }
let w: VueWrapper
const settle = async () => {
  for (let i = 0; i < 6; i++) await flushPromises()
}
async function open(page: vue.Component, props = {}) {
  w = mount(page, {
    props,
    global: {
      plugins: [createVuetify({ components })],
      components: { InfraStateSelect: StateSelect },
      stubs: { PageHeader: slot, EmptyState: empty, SkeletonList: true, SkeletonDetail: true, ErrorState: { template: '<div data-testid="failed" />' }, NuxtLink: link, InfraChips: { props: ['asset'], template: '<i class="chip">{{ asset.state }}</i>' }, InfraChangeHistory: true, InfraChangeDialog: true, InfraEmergencyDialog: true, InfraPolicyDialog: true, InfraAssetDialog: true, InfraImportDialog: true, ConfirmDialog: true, AppDialog: true },
    },
  })
  await settle()
}
const choose = async (v: string) => {
  w.findComponent(StateSelect).findComponent(components.VSelect).vm.$emit('update:modelValue', v)
  await settle()
}
const at = (id: string) => w.find(`[data-testid="${id}"]`)

beforeEach(() => {
  route = vue.reactive({ path: '/infra', params: {}, query: {} })
  queries = []
  retired = [OLD]
  fail = false
  other = null
  resetStates()
  push.mockClear()
  replace.mockClear()
  for (const [k, v] of Object.entries({ ...vue, useI18n, useDateFormat, useApi: () => api, useRoute: () => route, useRouter: () => ({ replace, push }), useMe: () => ({ me: vue.ref({ isAdmin: false }) }), useState, useBreadcrumb: () => {}, definePageMeta: () => {}, errorKey: () => 'errors.unknown' })) vi.stubGlobal(k, v)
})
afterEach(() => {
  w.unmount()
  vi.unstubAllGlobals()
})

describe('the infrastructure page', () => {
  it('shows assets in use by default, without a word in the address', async () => {
    await open(IndexPage)
    expect(queries).toEqual([{}])
    expect(at('infra-list').text()).toContain('lab-live')
    expect(route.query).toEqual({})
  })

  it('lists only the retired ones on request, marked, dated, linked to their page, and in the address', async () => {
    await open(IndexPage)
    await choose('retired')
    expect(queries.at(-1)).toEqual({ state: 'retired' })
    expect(route.query).toEqual({ state: 'retired' })
    const row = at('infra-list').find('a')
    expect(row.attributes('href')).toBe('/infra/assets/a-old')
    expect(row.text()).toContain('lab-old')
    expect(row.find('.chip').text()).toBe('retired')
    expect(at('infra-retired-at').text()).toContain(`infra.retired.when(when=${OLD.retiredAt})`)
    expect(at('infra-list').text()).not.toContain('lab-live')
  })

  it('opens on the retired list from its address, together with the other filters', async () => {
    route.query = { state: 'retired', environment: 'prod', kind: 'host', q: 'lab' }
    await open(IndexPage)
    expect(queries).toEqual([{ state: 'retired', environment: 'prod', kind: 'host', q: 'lab' }])
  })

  it('goes back to the assets in use when the menu link drops the choice', async () => {
    route.query = { state: 'retired' }
    await open(IndexPage)
    route.query = {}
    await settle()
    expect(at('infra-list').text()).toContain('lab-live')
  })

  it('drops "due", which only an asset in use can be', async () => {
    route.query = { due: '1' }
    await open(IndexPage)
    await choose('retired')
    expect(queries.at(-1)).toEqual({ state: 'retired' })
  })

  it('says plainly that nothing is retired, or that the filters match none', async () => {
    retired = []
    route.query = { state: 'retired' }
    await open(IndexPage)
    expect(at('infra-retired-empty').text()).toBe('infra.retired.empty')
    w.unmount()
    route.query = { state: 'retired', kind: 'vm' }
    await open(IndexPage)
    expect(at('infra-retired-empty').text()).toBe('infra.retired.noMatch')
  })

  it('never leaves the assets in use under the retired choice when the load fails', async () => {
    await open(IndexPage)
    fail = true
    await choose('retired')
    expect(at('infra-list').exists()).toBe(false)
    expect(at('failed').exists()).toBe(true)
  })

  it('clearing the search box works', async () => {
    route.query = { q: 'lab' }
    await open(IndexPage)
    w.findComponent(components.VTextField).vm.$emit('update:modelValue', null)
    await new Promise((r) => setTimeout(r, 350))
    await settle()
    expect(queries.at(-1)).toEqual({})
  })
})

describe("a project's infrastructure tab", () => {
  it('has the same choice', async () => {
    await open(Tab, { projectId: 'p1', canEdit: true, canManage: false })
    expect(at('infra-asset-row').text()).toContain('lab-live')
    await choose('retired')
    expect(queries.at(-1)).toEqual({ projectId: 'p1', state: 'retired' })
    expect(w.findAll('[data-testid="infra-asset-row"]').map((r) => r.find('a').attributes('href'))).toEqual(['/infra/assets/a-old'])
    expect(at('infra-retired-at').exists()).toBe(true)
  })

  it('says when the project has none retired, and shows no old rows when the load fails', async () => {
    retired = []
    await open(Tab, { projectId: 'p1', canEdit: true, canManage: false })
    await choose('retired')
    expect(at('infra-retired-empty').text()).toBe('infra.retired.emptyProject')
    await choose('active')
    fail = true
    await choose('retired')
    expect(at('infra-asset-row').exists()).toBe(false)
    expect(at('failed').exists()).toBe(true)
  })
})

describe('the page of a retired asset', () => {
  it('says where to find it again, right after retiring it, with a link to the retired list', async () => {
    other = assetMockApi('active', 'removed')
    route.params = { id: ASSET }
    await open(AssetPage)
    expect(at('infra-retired-note').exists()).toBe(false)
    w.findAllComponents({ name: 'ConfirmDialog' })[0]!.vm.$emit('confirm')
    await settle()
    expect(at('infra-retired-note').text()).toContain('infra.retired.where')
    expect(at('infra-retired-link').attributes('href')).toBe('/infra?state=retired')
  })
})

/** Owner report: "nothing happens when I click" the confirm button. Each action of the page says what it did. */
describe('the actions of an asset page answer (1.122.1)', () => {
  const NOW = '2026-12-25T02:00:00.000Z'
  let detail: Record<string, unknown>
  let refuse: string | null
  const show = async (over: Record<string, unknown>) => {
    detail = { ...sample, checkedByName: 'Wipa', checkedAt: '2026-08-01T00:00:00.000Z', checkDueAt: '2027-01-01T00:00:00.000Z', due: false, links: [], history: [], ...over }
    refuse = null
    other = (url, opts) => {
      if (opts?.method && refuse === url) throw Object.assign(new Error('403'), { statusCode: 403 })
      if (url.endsWith('/confirm')) return (detail = { ...detail, drift: 'none', due: false, checkedByName: 'Prayut', checkedAt: NOW, checkDueAt: detail.sourceKind === 'manual' ? '2027-03-25T02:00:00.000Z' : null })
      return url === `/infra/assets/${ASSET}` ? detail : opts?.method ? {} : []
    }
    route.params = { id: ASSET }
    await open(AssetPage)
  }
  const button = () => w.findAllComponents(components.VBtn).find((b) => b.attributes('data-testid') === 'infra-confirm')!
  const press = async (id: string) => {
    await at(id).trigger('click')
    await settle()
  }

  it('confirming says who, when and the next check, and turns the button quiet', async () => {
    await show({ due: true })
    expect(button().props()).toMatchObject({ color: 'primary', variant: 'flat' })
    expect(at('infra-done').exists()).toBe(false)
    await press('infra-confirm')
    expect(at('infra-done').text()).toBe(`infra.check.confirmed(name=Prayut,when=${NOW}) infra.check.next(date=2027-03-25T02:00:00.000Z)`)
    expect(at('infra-done').attributes('role')).toBe('status')
    expect(at('infra-checked').text()).toBe(`infra.check.last(name=Prayut,date=${NOW})`)
    expect(button().props('variant')).toBe('text')
    expect(button().props('color')).toBeUndefined()
  })

  it('is quiet while no check is due, with the last check beside it and its meaning as its description', async () => {
    await show({})
    expect(button().props('variant')).toBe('text')
    expect(at('infra-checked').text()).toContain('name=Wipa')
    expect(at('infra-check-due').text()).toContain('2027-01-01')
    expect(at('infra-confirm').attributes('aria-describedby')).toBe('infra-confirm-help')
    expect(document.getElementById('infra-confirm-help')?.textContent).toBe('infra.check.confirmHelp')
  })

  it('adopting a found asset is the main action, and says so', async () => {
    await show({ drift: 'unmanaged', sourceKind: 'proxmox', checkedAt: null, checkedByName: null, checkDueAt: null })
    expect(button().props('variant')).toBe('flat')
    expect(at('infra-checked').exists()).toBe(false)
    expect(document.getElementById('infra-confirm-help')?.textContent).toBe('infra.check.adoptHelp')
    await press('infra-confirm')
    expect(at('infra-done').text()).toBe(`infra.check.adopted(name=Prayut,when=${NOW})`)
  })

  it('a refused confirm shows the error and no success', async () => {
    await show({ due: true })
    refuse = `/infra/assets/${ASSET}/confirm`
    await press('infra-confirm')
    expect(at('infra-action-error').text()).toBe('errors.unknown')
    expect(at('infra-done').exists()).toBe(false)
  })

  it('collecting again, restoring and saving say so', async () => {
    await show({ sourceKind: 'proxmox', sourceId: 's1' })
    await press('infra-recollect')
    expect(at('infra-done').text()).toBe('infra.done.recollect')
    w.findComponent({ name: 'InfraAssetDialog' }).vm.$emit('saved', ASSET)
    await settle()
    expect(at('infra-done').text()).toBe('infra.done.saved')
    w.unmount()
    await show({ state: 'retired' })
    w.findAllComponents({ name: 'ConfirmDialog' })[1]!.vm.$emit('confirm')
    await settle()
    expect(at('infra-done').text()).toBe('infra.done.restored')
  })

  it('deleting for good goes to the list, which says what was deleted, once', async () => {
    await show({ state: 'retired', kind: 'dns' })
    w.findAllComponents({ name: 'ConfirmDialog' })[2]!.vm.$emit('confirm')
    await settle()
    expect(push).toHaveBeenCalledWith('/infra')
    w.unmount()
    other = null
    await open(IndexPage)
    expect(at('infra-deleted').text()).toBe('infra.done.deleted(name=lab-report-db)')
    w.unmount()
    await open(IndexPage)
    expect(at('infra-deleted').exists()).toBe(false)
  })
})
