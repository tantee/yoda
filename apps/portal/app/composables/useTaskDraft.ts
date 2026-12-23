import type { TaskDraftInput, TaskDraftResponse } from '@yoda/shared'

/**
 * Server-side drafts of a task's work (task views D12): what the assignee typed (the form, their own text, the ticked
 * items) is saved a second after they stop typing, and comes back on any device until they submit. `load` returns the
 * saved draft (or null); `schedule` saves the given state soon; `flush` saves now (before leaving the page) and says
 * whether everything typed is on the server. 1.117.11: `stale` when a result from outside Yoda replaced the draft
 * elsewhere: saving stops, so neither side is overwritten, until the page loads the new draft.
 */
export function useTaskDraft(taskId: string, current: () => TaskDraftInput | null, delayMs = 1000) {
  const api = useApi()
  const savedAt = ref<string | null>(null)
  const saving = ref(false)
  const failed = ref(false)
  let timer: ReturnType<typeof setTimeout> | null = null
  let last = ''
  let basis: string | null = null
  let round = 0 // moves on when the page starts over, so what was queued before is not sent
  let running: Promise<void> | null = null
  const stale = ref(false)

  async function load(): Promise<TaskDraftResponse['draft']> {
    try {
      const { draft } = await api<TaskDraftResponse>(`/tasks/${taskId}/draft`)
      basis = draft?.appliedId ?? null
      stale.value = false
      if (draft) {
        savedAt.value = draft.updatedAt
        last = JSON.stringify({ data: draft.data, text: draft.text, checks: draft.checks })
      }
      return draft
    } catch {
      return null // no draft to restore; typing still saves
    }
  }

  /** One save at a time, so an earlier one never lands after a later one. */
  function save(): Promise<void> {
    timer = null
    // Taken now: by the time an earlier save is done, the page may already show another draft.
    const body = current()
    const from = { basis, round }
    running = (running ?? Promise.resolve()).then(() => put(body, from))
    return running
  }
  async function put(body: TaskDraftInput | null, from: { basis: string | null; round: number }) {
    if (!body || stale.value || from.round !== round) return
    const key = JSON.stringify(body)
    if (key === last) return
    saving.value = true
    try {
      const { draft } = await api<TaskDraftResponse>(`/tasks/${taskId}/draft`, { method: 'PUT', body: { ...body, basis: from.basis } })
      last = key
      savedAt.value = draft?.updatedAt ?? new Date().toISOString()
      failed.value = false
    } catch (e) {
      stale.value = (e as { data?: { reason?: string } })?.data?.reason === 'draft_changed'
      failed.value = true // kept on screen; the next change tries again
    } finally {
      saving.value = false
    }
  }

  function schedule() {
    if (timer) clearTimeout(timer)
    timer = setTimeout(save, delayMs)
  }
  async function flush(): Promise<boolean> {
    if (timer || failed.value) {
      if (timer) clearTimeout(timer)
      await save()
    } else await running
    return !failed.value
  }
  /** After a submit: nothing left to save (the server dropped the draft). */
  function reset() {
    if (timer) clearTimeout(timer)
    timer = null
    last = ''
    round++
    basis = null
    stale.value = false
    failed.value = false
    savedAt.value = null
  }
  onBeforeUnmount(() => void flush())

  return { load, schedule, flush, reset, savedAt, saving, failed, stale }
}
