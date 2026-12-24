import type { DesignReviewResponse } from '@yoda/shared'

/** The refusals the card explains (docs/design/design-review-qa.md); any other failure is "try again". */
const EXPLAINED = ['design_review_limit', 'design_answer_limit', 'answers_being_checked', 'design_review_running', 'question_settled', 'question_rounds_used', 'design_review_unavailable', 'design_runner_running', 'design_runner_limit', 'no_material', 'no_repo', 'no_runner', 'runner_offline', 'runner_minutes']

/**
 * The deep AI review of a design under approval: read with the page, then every few seconds while the AI works
 * (`everyMs`), slower while a runner does (`runnerMs`), and now and then while questions are open (`idleMs`), since others may answer them too.
 */
export function useDesignReview(taskId: string, opts: { everyMs?: number; runnerMs?: number; idleMs?: number } = {}) {
  const api = useApi()
  const data = ref<DesignReviewResponse | null>(null)
  const busy = ref(false)
  /** i18n key of what went wrong with the last action. */
  const error = ref('')
  let timer: ReturnType<typeof setTimeout> | null = null
  let stopped = false
  let seq = 0

  const working = computed(() => data.value?.state === 'pending' || !!data.value?.questions.some(q => q.state === 'checking'))
  const runnerLive = computed(() => ['queued', 'running'].includes(data.value?.runner.state ?? ''))

  function stopTimer() {
    if (timer) clearTimeout(timer)
    timer = null
  }
  function poll() {
    stopTimer()
    const waits = working.value ? (opts.everyMs ?? 4000) : runnerLive.value ? (opts.runnerMs ?? 10_000) : data.value?.canAnswer && data.value.openCount ? (opts.idleMs ?? 30_000) : 0
    if (!stopped && waits) timer = setTimeout(() => void load(), waits)
  }
  async function load() {
    const mine = ++seq
    try {
      const now = await api<DesignReviewResponse>(`/tasks/${taskId}/design-review`)
      if (mine === seq) data.value = now
    } catch {
      // What is on screen stays.
    }
    if (mine === seq) poll()
  }
  async function change(path: string, body?: Record<string, unknown>): Promise<void> {
    if (busy.value) return
    busy.value = true
    error.value = ''
    const mine = ++seq
    try {
      const now = await api<DesignReviewResponse>(`/tasks/${taskId}/design-review${path}`, { method: 'POST', body })
      if (mine === seq) data.value = now
      if (mine === seq) poll()
    } catch (e) {
      const reason = (e as { data?: { reason?: string } }).data?.reason ?? ''
      error.value = `taskView.designReview.error.${EXPLAINED.includes(reason) ? reason : 'failed'}`
      // Someone else may have answered, or the task was decided: show it as it is now.
      await load()
    } finally {
      busy.value = false
    }
  }

  onBeforeUnmount(() => {
    stopped = true
    stopTimer()
  })
  return {
    data,
    busy,
    error,
    working,
    load,
    redo: () => change(''),
    stop: () => change('/stop'),
    sendToRunner: (note: string) => change('/runner', { note }),
    stopRunner: () => change('/runner/stop'),
    addRunner: () => change('/runner/add'),
    answer: (questionId: string, answer: string) => change(`/questions/${questionId}/answer`, { answer }),
    settle: (questionId: string, resolution: string) => change(`/questions/${questionId}/settle`, { resolution }),
  }
}
