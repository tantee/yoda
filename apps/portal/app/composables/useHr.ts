import type { HrMe } from '@yoda/shared'
import { computed } from 'vue'
import { useState } from '#imports'
import { hrNavOf } from '~/utils/nav'

/**
 * The staff directory as the signed-in person sees it (`GET /hr/me`), shared by the shell, the role middleware and
 * the บุคลากร pages. Loaded once per sign-in, for staff only; unknown or failed counts as "module off", so no HR
 * menu or page ever shows by mistake. The server decides access either way.
 */
export function useHr() {
  const hr = useState<HrMe | null>('hrMe', () => null)
  const loadedFor = useState<string | null>('hrMeFor', () => null)
  const nav = computed(() => hrNavOf(hr.value))

  async function refresh(): Promise<HrMe | null> {
    try {
      hr.value = await useApi()<HrMe>('/hr/me')
    } catch {
      hr.value = null
    }
    return hr.value
  }

  /** Loads it for `personId` unless already loaded for them. */
  async function ensure(personId: string): Promise<HrMe | null> {
    if (loadedFor.value === personId) return hr.value
    loadedFor.value = personId
    return refresh()
  }

  function clear() {
    hr.value = null
    loadedFor.value = null
  }

  return { hr, nav, refresh, ensure, clear }
}
