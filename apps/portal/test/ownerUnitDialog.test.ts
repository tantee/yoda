// @vitest-environment happy-dom
import type { OrgUnitList } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, defineComponent, h, reactive, ref, watch } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import OwnerUnitDialog from '../app/components/project/OwnerUnitDialog.vue'
import { unitOptions } from '../app/utils/ownerUnits'
import { errorKey } from '../app/utils/errors'
import { useI18n } from './support/imports'

/** 1.113.6: the owning-unit picker while the tree is empty: admins and HR admins add a unit and it is selected. */

const PROJECT = { id: '00000000-0000-4000-8000-0000000000aa', ownerUnitId: null }
const IT = { id: '00000000-0000-4000-8000-0000000000b1', code: 'IT', nameTh: 'ฝ่ายไอที', nameEn: '', closed: false, parentId: null }

function setup(start: OrgUnitList, after?: OrgUnitList) {
  const list = ref<OrgUnitList>(start)
  const api = vi.fn(async (url: string, opts?: { method?: string; body?: unknown }) => {
    if (url === '/org-units' && opts?.method === 'POST') {
      if (after) list.value = after
      return IT
    }
    return {}
  })
  vi.stubGlobal('useApi', () => api)
  vi.stubGlobal('useOrgUnits', () => ({
    units: computed(() => list.value.units),
    mine: computed(() => list.value.mine),
    state: computed(() => list.value.state),
    canAdd: computed(() => list.value.canAdd),
    hrAdmins: computed(() => list.value.hrAdmins),
    load: vi.fn(async () => {}),
  }))
  for (const [k, v] of Object.entries({ ref, computed, watch, reactive, useI18n, errorKey, unitOptions })) vi.stubGlobal(k, v)
  // AppDialog: its content and actions, no overlay.
  const AppDialog = defineComponent({ setup: (_, { slots }) => () => h('div', [slots.default?.(), slots.actions?.()]) })
  const w = mount(OwnerUnitDialog as never, {
    props: { modelValue: true, project: PROJECT },
    global: { plugins: [createVuetify({ components, directives })], stubs: { AppDialog } },
    attachTo: document.body,
  })
  return { w, api }
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('the owning-unit picker with no unit yet', () => {
  it('an admin adds the first unit (name, code) and it is selected, ready to save', async () => {
    const { w, api } = setup(
      { units: [], mine: null, state: 'no_units', canAdd: true, hrAdmins: [] },
      { units: [IT], mine: null, state: 'ready', canAdd: true, hrAdmins: [] },
    )
    await flushPromises()
    expect(w.find('[data-testid="owner-unit-add"]').exists()).toBe(true)
    expect(w.text()).toContain('units.add.first')
    await w.get('[data-testid="owner-unit-add-name"] input').setValue('ฝ่ายไอที')
    await w.get('[data-testid="owner-unit-add-code"] input').setValue('IT')
    await w.get('[data-testid="owner-unit-add-save"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/org-units', { method: 'POST', body: { nameTh: 'ฝ่ายไอที', nameEn: '', code: 'IT', parentId: null } })
    expect(w.find('[data-testid="owner-unit-add"]').exists()).toBe(false)
    expect(w.get('[data-testid="owner-unit-select"]').text()).toContain('ฝ่ายไอที')
    expect(w.get('[data-testid="owner-unit-save"]').attributes('disabled')).toBeUndefined()
  })

  it('refuses a code with spaces before sending it', async () => {
    const { w, api } = setup({ units: [], mine: null, state: 'no_units', canAdd: true, hrAdmins: [] })
    await flushPromises()
    await w.get('[data-testid="owner-unit-add-name"] input').setValue('ไอที')
    await w.get('[data-testid="owner-unit-add-code"] input').setValue('no spaces')
    expect(w.get('[data-testid="owner-unit-add-save"]').attributes('disabled')).toBeDefined()
    expect(api).not.toHaveBeenCalled()
  })

  it('a PM who cannot add units is told who can (the HR admins by name)', async () => {
    const { w } = setup({ units: [], mine: null, state: 'no_units', canAdd: false, hrAdmins: ['วิภา'] })
    await flushPromises()
    expect(w.find('[data-testid="owner-unit-add"]').exists()).toBe(false)
    expect(w.get('[data-testid="owner-unit-ask"]').text()).toContain('units.add.askNamed')
    expect(w.get('[data-testid="owner-unit-ask"]').text()).toContain('วิภา')
  })

  it('with units listed, a PM sees "unit not listed?" and who to ask; an admin can open the add form', async () => {
    const pm = setup({ units: [IT], mine: null, state: 'ready', canAdd: false, hrAdmins: [] })
    await flushPromises()
    expect(pm.w.get('[data-testid="owner-unit-ask-more"]').text()).toContain('units.add.ask')
    pm.w.unmount()
    const admin = setup({ units: [IT], mine: null, state: 'ready', canAdd: true, hrAdmins: [] })
    await flushPromises()
    expect(admin.w.find('[data-testid="owner-unit-add"]').exists()).toBe(false)
    await admin.w.get('[data-testid="owner-unit-add-open"]').trigger('click')
    expect(admin.w.find('[data-testid="owner-unit-add"]').exists()).toBe(true)
  })

  it('with the staff directory off it says so and offers nothing to add', async () => {
    const { w } = setup({ units: [], mine: null, state: 'module_off', canAdd: false, hrAdmins: [] })
    await flushPromises()
    expect(w.get('[data-testid="owner-unit-module-off"]').text()).toContain('units.add.moduleOff')
    expect(w.find('[data-testid="owner-unit-add-open"]').exists()).toBe(false)
  })
})
