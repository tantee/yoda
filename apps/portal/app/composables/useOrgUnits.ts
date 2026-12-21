import type { OrgUnitList } from '@yoda/shared'
import { storedUnitFilter, unitFilterKey, type UnitFilterPage } from '~/utils/ownerUnits'

/**
 * 1.108.0: the department's unit tree (`GET /org-units`), loaded once per session for the owning-unit chips, picker
 * and filters. `units` is empty until loaded, and when HR keeps no units or the staff module is off (`state` says
 * which; 1.113.4: the filters then stay, disabled, with a hint).
 */
export function useOrgUnits() {
  const list = useState<OrgUnitList | null>('orgUnits', () => null)
  const loading = useState<Promise<void> | null>('orgUnitsLoading', () => null)
  function load(force = false): Promise<void> {
    if (list.value && !force) return Promise.resolve()
    loading.value ??= useApi()<OrgUnitList>('/org-units')
      .then((r) => { list.value = r })
      // An older core without the route: no units, nothing shown.
      .catch(() => { list.value ??= { units: [], mine: null, state: 'no_units', canAdd: false, hrAdmins: [] } })
      .finally(() => { loading.value = null })
    return loading.value
  }
  return {
    units: computed(() => list.value?.units ?? []),
    mine: computed(() => list.value?.mine ?? null),
    /** 1.113.4: why the list is empty (`module_off`, `no_units`); null until loaded. An older core says nothing: `ready`. */
    state: computed(() => (list.value ? (list.value.state ?? 'ready') : null)),
    /** 1.113.6: the reader may add a unit from the picker (admin or HR admin); else `hrAdmins` are who to ask. */
    canAdd: computed(() => !!list.value?.canAdd),
    hrAdmins: computed(() => list.value?.hrAdmins ?? []),
    load,
  }
}

/**
 * The unit filter of a page: `unit` (a unit id; null = every unit), remembered per person on this browser and given
 * back on the next visit while the unit still exists. `ready` turns true once the stored choice is read.
 */
export function useUnitFilter(page: UnitFilterPage) {
  const { me } = useMe()
  const { units, state, load } = useOrgUnits()
  const unit = ref<string | null>(null)
  const ready = ref(false)
  onMounted(async () => {
    await load()
    try {
      if (me.value) unit.value = storedUnitFilter(localStorage.getItem(unitFilterKey(page, me.value.id)), units.value)
    } catch { /* storage off: no filter */ }
    ready.value = true
    watch(unit, (v) => {
      if (!me.value) return
      try {
        if (v) localStorage.setItem(unitFilterKey(page, me.value.id), v)
        else localStorage.removeItem(unitFilterKey(page, me.value.id))
      } catch { /* storage off */ }
    })
  })
  return { unit, ready, units, state }
}
