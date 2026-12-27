import { ref, useI18n } from '#imports'
import type { MergeRequestState } from '@yoda/shared'

/**
 * After "check again" on a merge request (`MrCheck`, 1.128.5): loads the card again, and keeps what was found in
 * `notice` once it is no longer open, because its button goes away then. `changed`: the work moved on (the page).
 */
export function useMrChecked(reload: () => unknown, changed: () => void) {
  const { t } = useI18n()
  const notice = ref('')
  function checked(state: MergeRequestState, iid: number) {
    notice.value = state === 'opened' ? '' : t(`mrCheck.${state}Notice`, { iid })
    void reload()
    if (state !== 'opened') changed()
  }
  return { notice, checked }
}
