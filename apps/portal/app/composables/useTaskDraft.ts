import type { TaskDraftInput, TaskDraftResponse } from '@yoda/shared'

/**
 * Server-side drafts of a task's work (task views D12): what the assignee typed (the form, their own text, the ticked
 * items) is saved a second after they stop typing, and comes back on any device until they submit. `load` returns the
 * saved draft (or null); `schedule` saves the given state soon; `flush` saves now (before leaving the page).
 */
export function useTaskDraft(taskId: string, current: () => TaskDraftInput | null, delayMs = 1000) {
  const api = useApi()
  const savedAt = ref<string | null>(null)
  const saving = ref(false)
  const failed = ref(false)
  let timer: ReturnType<typeof setTimeout> | null = null
  let last = ''

  async function load(): Promise<TaskDraftResponse['draft']> {
    try {
      const { draft } = await api<TaskDraftResponse>(`/tasks/${taskId}/draft`)
      if (draft) {
        savedAt.value = draft.updatedAt
        last = JSON.stringify({ data: draft.data, text: draft.text, checks: draft.checks })
      }
      return draft
    } catch {
      return null // no draft to restore; typing still saves
    }
  }

  async function save() {
    timer = null
    const body = current()
    if (!body) return
    const key = JSON.stringify(body)
    if (key === last) return
    saving.value = true
    try {
      const { draft } = await api<TaskDraftResponse>(`/tasks/${taskId}/draft`, { method: 'PUT', body })
      last = key
      savedAt.value = draft?.updatedAt ?? new Date().toISOString()
      failed.value = false
    } catch {
      failed.value = true // kept on screen; the next change tries again
    } finally {
      saving.value = false
    }
  }

  function schedule() {
    if (timer) clearTimeout(timer)
    timer = setTimeout(save, delayMs)
  }
  async function flush() {
    if (!timer) return
    clearTimeout(timer)
    await save()
  }
  /** After a submit: nothing left to save (the server dropped the draft). */
  function reset() {
    if (timer) clearTimeout(timer)
    timer = null
    last = ''
    savedAt.value = null
  }
  onBeforeUnmount(() => void flush())

  return { load, schedule, flush, reset, savedAt, saving, failed }
}
