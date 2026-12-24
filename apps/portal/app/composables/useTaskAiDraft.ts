import type { TaskAiDraftResponse } from '@yoda/shared'

/**
 * The AI's draft of a person's task (docs/design/task-ai-draft.md): asked for with the page, then again while the AI
 * writes (`everyMs`) or a runner reads the code (`runnerEveryMs`), for up to `forMs`. A failed request shows nothing:
 * the task never depends on it.
 */
export function useTaskAiDraft(taskId: string, opts: { everyMs?: number; runnerEveryMs?: number; forMs?: number } = {}) {
  const api = useApi()
  const data = ref<TaskAiDraftResponse | null>(null)
  const busy = ref(false)
  const failed = ref(false)
  const until = opts.forMs ?? 30 * 60_000
  let timer: ReturnType<typeof setTimeout> | null = null
  let started = 0
  let stopped = false
  let seq = 0

  function stop() {
    if (timer) clearTimeout(timer)
    timer = null
  }
  function poll() {
    stop()
    const state = data.value?.state
    if (stopped || (state !== 'pending' && state !== 'runner') || Date.now() - started > until) return
    timer = setTimeout(() => void read(), state === 'runner' ? (opts.runnerEveryMs ?? 20_000) : (opts.everyMs ?? 4000))
  }
  async function read() {
    const mine = ++seq
    try {
      const now = await api<TaskAiDraftResponse>(`/tasks/${taskId}/ai-draft`)
      if (mine === seq) data.value = now
    } catch {
      // What is on screen stays.
    }
    if (mine === seq) poll()
  }
  /** Reads the draft now and follows it while it is being made. */
  async function load() {
    started = Date.now()
    await read()
  }
  async function change(method: 'POST' | 'DELETE'): Promise<boolean> {
    busy.value = true
    failed.value = false
    const mine = ++seq
    try {
      const now = await api<TaskAiDraftResponse>(`/tasks/${taskId}/ai-draft`, { method })
      if (mine === seq) data.value = now
      started = Date.now()
      return true
    } catch {
      failed.value = true
      return false
    } finally {
      busy.value = false
      if (mine === seq) poll()
    }
  }

  onBeforeUnmount(() => {
    stopped = true
    stop()
  })
  return { data, busy, failed, load, redraft: () => change('POST'), discard: () => change('DELETE') }
}
