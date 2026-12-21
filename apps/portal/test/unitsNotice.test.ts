import { beforeAll, describe, expect, it, vi } from 'vitest'
import { computed } from 'vue'
import { useI18n } from './support/imports'
import UnitsNotice from '../app/components/project/UnitsNotice.vue'
import UnitFilter from '../app/components/project/UnitFilter.vue'
import { render } from './support/render'

/** 1.113.4: the project list says why no unit shows, and the unit filter stays on the page while there is none. */
describe('no owning unit yet', () => {
  // The components use Nuxt's auto-imports.
  beforeAll(() => {
    for (const [k, v] of Object.entries({ computed, useI18n })) vi.stubGlobal(k, v)
  })

  it('the notice says what to do: turn the staff directory on, add units, or fill from PMs', async () => {
    const off = await render(UnitsNotice, { state: 'module_off', unitless: 3 })
    expect(off).toContain('data-state="module_off"')
    expect(off).toContain('units.notice.moduleOff')
    expect(off).toContain('units-notice-module')
    expect(off).not.toContain('units-notice-fill')

    const empty = await render(UnitsNotice, { state: 'no_units', unitless: 3 })
    expect(empty).toContain('units.notice.noUnits')
    expect(empty).toContain('units-notice-units')

    const some = await render(UnitsNotice, { state: 'ready', unitless: 2 })
    expect(some).toContain('units.notice.unitless')
    expect(some).toContain('units-notice-fill')

    expect(await render(UnitsNotice, { state: 'ready', unitless: 0 })).not.toContain('units-notice')
    expect(await render(UnitsNotice, { state: 'ready', unitless: 1, filled: { filled: 2, left: 1 } })).toContain('units.notice.filled')
    expect(await render(UnitsNotice, { state: 'ready', unitless: 0, filled: { filled: 2, left: 0 } })).toContain('units.notice.filledAll')
  })

  it('the filter stays, disabled with the reason, while there is no unit to pick', async () => {
    const off = await render(UnitFilter, { units: [], state: 'module_off', modelValue: null })
    expect(off).toContain('unit-filter')
    expect(off).toContain('units.filterModuleOff')
    expect(off).toMatch(/v-input--disabled|disabled/)
    expect(await render(UnitFilter, { units: [], state: 'no_units', modelValue: null })).toContain('units.filterNoUnits')
    // Not loaded yet: nothing.
    expect(await render(UnitFilter, { units: [], state: null, modelValue: null })).not.toContain('unit-filter')
    const ready = await render(UnitFilter, { units: [{ id: crypto.randomUUID(), code: 'IT', nameTh: 'ไอที', nameEn: 'IT', closed: false, parentId: null }], state: 'ready', modelValue: null })
    expect(ready).toContain('units.all')
    expect(ready).not.toContain('v-input--disabled')
  })
})
