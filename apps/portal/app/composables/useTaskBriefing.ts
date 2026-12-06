import type { TaskBriefingResponse } from '@yoda/shared'

/**
 * The AI briefing of a task (task views phase B, D4): asked for when the page opens; while it is being made the page
 * shows the plain briefing and this checks again every `everyMs` for up to `forMs`. A failure keeps the plain one.
 */
export function useTaskBriefing(taskId: string, opts: { everyMs?: number; forMs?: number } = {}) {
  const api = useApi()
  const data = ref<TaskBriefingResponse | null>(null)
  const refreshing = ref(false)
  const refreshFailed = ref(false)
  const every = opts.everyMs ?? 2000
  const until = opts.forMs ?? 30_000
  let timer: ReturnType<typeof setTimeout> | null = null
  let started = 0
  let stopped = false

  function stop() {
    if (timer) clearTimeout(timer)
    timer = null
  }
  function poll() {
    stop()
    if (stopped || data.value?.state !== 'pending' || Date.now() - started > until) return
    timer = setTimeout(() => void load(false), every)
  }

  async function load(fresh = true) {
    if (fresh) started = Date.now()
    try {
      data.value = await api<TaskBriefingResponse>(`/tasks/${taskId}/briefing`)
    } catch {
      // The plain briefing stays; nothing to show.
      if (fresh) data.value = null
    }
    poll()
  }

  async function refresh() {
    refreshing.value = true
    refreshFailed.value = false
    try {
      data.value = await api<TaskBriefingResponse>(`/tasks/${taskId}/briefing/refresh`, { method: 'POST' })
      started = Date.now()
      poll()
    } catch {
      refreshFailed.value = true
    } finally {
      refreshing.value = false
    }
  }

  onBeforeUnmount(() => {
    stopped = true
    stop()
  })
  return { data, load, refresh, refreshing, refreshFailed }
}
