import { PgBoss } from 'pg-boss'

export type JobName = 'embed-entry' | 'draft-task' | 'secretary-chat' | 'secretary-event' | 'secretary-sweep' | 'discussion-brief' | 'gitlab-issue-sync' | 'gitlab-mr-effect' | 'gitlab-mr-reconcile' | 'code-checks-refresh' | 'runner-lease-sweep' | 'weekly-summary' | 'weekly-summary-project' | 'notify-deliver' | 'gitlab-env-sync' | 'defect-retention' | 'defect-orphan-sweep' | 'channel-chat-flush' | 'test-env-check' | 'test-env-sweep' | 'knowledge-refresh' | 'agent-light-run' | 'infra-import' | 'infra-daily' | 'infra-ops-summary' | 'infra-look' | 'infra-look-plan' | 'chat-maintain' | 'chat-agent-result' | 'step-suggest' | 'code-auto-fix' | 'code-mr-health' | 'code-mr-health-sweep' | 'code-mr-pipeline-sweep' | 'release-merge' | 'conflict-resolution-apply' | 'release-train-tick' | 'branch-import-summary' | 'knowledge-capture' | 'agent-apply-auto' | 'phase-plan' | 'phase-sync' | 'task-briefing' | 'coordinator-tick' | 'coordinator-sweep' | 'coordinator-digest' | 'agenda-deck' | 'topic-actions' | 'topic-actions-overdue' | 'topic-knowledge' | 'step-resume' | 'step-log-retention' | 'timesheet-reminders' | 'meeting-reminders' | 'meeting-series' | 'repo-scope' | 'hr-deadline-reminders' | 'hr-evidence-retention' | 'hr-assessment-autosubmit' | 'approval-translate' | 'request-deferred-due' | 'workspace-runner-import' | 'workspace-draft' | 'workspace-sketches' | 'design-draft' | 'relations-scan' | 'relations-weekly' | 'relations-refresh' | 'xp-deps-check' | 'xp-deps-daily' | 'work-cleanup' | 'work-cleanup-sweep' | 'request-suggest' | 'work-item-embed' | 'xp-question-answered' | 'xp-questions-daily' | 'request-split-files' | 'knowledge-onboarding' | 'task-ai-draft' | 'design-review' | 'presentation-export' | 'presentation-sweep' | 'knowledge-screen' | 'knowledge-screen-sweep'
export const JOB_NAMES: readonly JobName[] = [
  'embed-entry',
  'draft-task',
  'workspace-draft',
  'workspace-sketches',
  'design-draft',
  'secretary-chat',
  'secretary-event',
  'secretary-sweep',
  'discussion-brief',
  'gitlab-issue-sync',
  'gitlab-mr-effect',
  'gitlab-mr-reconcile',
  'code-checks-refresh',
  'runner-lease-sweep',
  'weekly-summary',
  'weekly-summary-project',
  'notify-deliver',
  'gitlab-env-sync',
  'defect-retention',
  'defect-orphan-sweep',
  'channel-chat-flush',
  'test-env-check',
  'test-env-sweep',
  'knowledge-refresh',
  'agent-light-run',
  'infra-import',
  'infra-daily',
  'infra-ops-summary',
  'infra-look',
  'infra-look-plan',
  'chat-maintain',
  'chat-agent-result',
  'step-suggest',
  'code-auto-fix',
  'code-mr-health',
  'code-mr-health-sweep',
  'code-mr-pipeline-sweep',
  'release-merge',
  'conflict-resolution-apply',
  'release-train-tick',
  'branch-import-summary',
  'knowledge-capture',
  'agent-apply-auto',
  'phase-plan',
  'repo-scope',
  'phase-sync',
  'task-briefing',
  'task-ai-draft',
  'design-review',
  'coordinator-tick',
  'coordinator-sweep',
  'coordinator-digest',
  'agenda-deck',
  'topic-actions',
  'topic-knowledge',
  'topic-actions-overdue',
  'step-resume',
  'step-log-retention',
  'workspace-runner-import',
  'timesheet-reminders',
  'meeting-reminders',
  'meeting-series',
  'hr-deadline-reminders',
  'hr-evidence-retention',
  'hr-assessment-autosubmit',
  'approval-translate',
  'request-deferred-due',
  'relations-scan',
  'relations-weekly',
  'relations-refresh',
  'request-suggest',
  'work-item-embed',
  'xp-deps-check',
  'xp-deps-daily',
  'work-cleanup',
  'work-cleanup-sweep',
  'xp-question-answered',
  'xp-questions-daily',
  'request-split-files',
  'knowledge-onboarding',
  'presentation-export',
  'presentation-sweep',
  'knowledge-screen',
  'knowledge-screen-sweep',
]

/** Recurring jobs (cron, Asia/Bangkok): pg-boss sends them; tests run them with `InlineJobQueue.runScheduled`. */
export const SCHEDULES: Partial<Record<JobName, string>> = {
  // Actions from meetings past their due date (1.58): owner and chair are told once.
  'topic-actions-overdue': '0 8 * * *',
  // Request triage (1.90): deferred requests whose date has come are back in the inbox.
  'request-deferred-due': '5 7 * * *',
  // Request triage phase B (1.111): work items without an embedding yet, for the duplicate search.
  'work-item-embed': '*/30 * * * *',
  'secretary-sweep': '*/15 * * * *',
  'runner-lease-sweep': '* * * * *',
  'weekly-summary': '0 8 * * 1',
  // GitLab environments for Yoda Reporter URL mapping (webhooks keep them current between runs).
  'gitlab-env-sync': '30 3 * * *',
  // Yoda Reporter files: retention after the item closes, then objects a crashed upload left behind.
  'defect-retention': '0 3 * * *',
  'defect-orphan-sweep': '15 3 * * *',
  // Knowledge due for review goes to runner agents (agent tasks D7): at most 10 entries per project a day.
  'knowledge-refresh': '0 2 * * *',
  // File screening (1.122.0): projects with files nobody decided on yet (runs' and workspaces' files, old projects).
  'knowledge-screen-sweep': '*/20 * * * *',
  // Infrastructure (infra assets §3.6): compose and code-host imports that are due, certificate and backup reminders.
  'infra-daily': '0 4 * * *',
  // Large projects §4.3: every open merge request's health (behind, conflicts, files), so the chips stay current.
  'code-mr-health-sweep': '45 4 * * *',
  // 1.79.2: merge requests of work items whose head pipeline is not known or not settled (a webhook may never come).
  // 1.128.5: and those that work waits for (their merge may have reached no webhook).
  'code-mr-pipeline-sweep': '*/10 * * * *',
  // Release trains (phase D): open the next release before a departure, carry over, notify.
  'release-train-tick': '*/15 * * * *',
  // The phase coordinator (phase A): watch every phased item that has it on, and the daily digest (D8).
  'coordinator-sweep': '*/10 * * * *',
  'coordinator-digest': '30 17 * * *',
  // Agentic steps (1.63.0): work logs past their retention keep only their numbers; missed runner results resume.
  'step-log-retention': '20 3 * * *',
  // บันทึกงาน (1.66.0): the end-of-day reminder at each person's time, and the Friday summary.
  'timesheet-reminders': '*/15 * * * *',
  // การประชุม (1.68.0): reminders before each meeting, the 08:00 digest, the chair's day-before and after nudges.
  'meeting-reminders': '*/5 * * * *',
  // ประชุมประจำ (1.69.0): each running series' meetings made 12 weeks ahead.
  'meeting-series': '10 1 * * *',
  // บุคลากรและสมรรถนะ (1.74.0): a cycle phase opening today, closing in three days, closing today.
  'hr-deadline-reminders': '0 8 * * *',
  // บุคลากรและสมรรถนะ (1.76.0): evidence of people who left, past the retention (D17); readings stuck running.
  'hr-evidence-retention': '40 3 * * *',
  // Work across projects (1.109.0): waits on other projects looked at again; needed-by dates passed told once.
  'xp-deps-daily': '0 8 * * *',
  // Work across projects phase C (1.112.0, D13): open questions from other projects past 3 business days, to B's PMs once.
  'xp-questions-daily': '0 9 * * *',
  // After midnight Bangkok: what is still open the day after the last day to submit is submitted as it stands.
  'hr-assessment-autosubmit': '20 0 * * *',
  // Work across projects (1.104.0): every project's repositories looked at again on Sunday morning (relation suggestions).
  'relations-weekly': '30 5 * * 0',
  // 1.110.0: cancelled work whose code host could not be reached is cleaned up again (merge requests, Yoda's branches).
  'work-cleanup-sweep': '40 * * * *',
  // 1.121.0: presentations made more than a day ago, with their pictures.
  'presentation-sweep': '25 * * * *',
}

/** `attempt` starts at 1; with RETRY_LIMIT 2 the 3rd attempt is final (`retryLimit(name)` per queue). */
/** `signal` (pg-boss) aborts when the job expires or is cancelled; the inline test queue omits it. */
export type JobRun = { id: string; attempt: number; isFinalAttempt: boolean; signal?: AbortSignal }
export type JobHandler = (run: JobRun) => Promise<void>

/** `startAfterSeconds`: run no earlier than this many seconds from now (the LINE / Telegram chat debounce). */
export type SendOptions = { startAfterSeconds?: number }

export interface JobQueue {
  /** `false` when pg-boss dropped the job as a duplicate of one already queued for the id (singleton queues). */
  send(name: JobName, data: { id: string }, opts?: SendOptions): Promise<void | boolean>
  work(name: JobName, handler: JobHandler): Promise<void>
  stop(): Promise<void>
  /** True while the queue is running (readiness). */
  started(): boolean
}

export const RETRY_LIMIT = 2
export const RETRY_DELAY_SECONDS = 30
export const EXPIRE_IN_SECONDS = 10 * 60

const QUEUE_OPTIONS = { retryLimit: RETRY_LIMIT, retryDelay: RETRY_DELAY_SECONDS, expireInSeconds: EXPIRE_IN_SECONDS }

/**
 * `draft-task` (singletonKey = task id) and `discussion-brief` (= discussion id) are sent on `exclusive`
 * queues, so at most one job per task / discussion is queued, retrying or active; a duplicate send is dropped
 * by pg-boss. `gitlab-issue-sync` (= work item id) is `stately`: one active and one queued per work item, so a
 * change made during a running sync is still picked up by the next one; `gitlab-mr-reconcile` (= work item id)
 * likewise, so the sweep and new code-change tasks never pile up reconciles of one item. `runner-lease-sweep` is
 * `exclusive` too, so a slow sweep never overlaps the next minute's. `weekly-summary-project`
 * (= `<projectId>:<week>`, with `:force` for a regenerate) is `exclusive`, so a restart re-sending the fan-out
 * never queues a second run of one project-week. `notify-deliver` (= notification id) is `exclusive`, so two
 * deliveries of one notification never run at once (its `sent` rows make a later re-run a no-op). The policy only applies when the
 * queue is first created (pg-boss cannot change an existing queue's policy).
 */
export const POLICY: Partial<Record<JobName, 'exclusive' | 'stately'>> = {
  'draft-task': 'exclusive',
  // 1.94.0: one first draft per workspace task (= task id).
  'workspace-draft': 'exclusive',
  // 1.117.21: one run of sketches per workspace (= workspace id), one queued behind it (asked again right after a stop).
  'workspace-sketches': 'stately',
  // 1.117.8: one automatic first draft per design workspace (= workspace id).
  'design-draft': 'exclusive',
  // One light run per agent task (= agent task id) at a time (agent tasks §5.1).
  'agent-light-run': 'exclusive',
  'discussion-brief': 'exclusive',
  'gitlab-issue-sync': 'stately',
  'gitlab-mr-reconcile': 'stately',
  // A burst of check events for one pull request: one refresh queued behind the running one.
  'code-checks-refresh': 'stately',
  'runner-lease-sweep': 'exclusive',
  'weekly-summary': 'exclusive',
  'weekly-summary-project': 'exclusive',
  'notify-deliver': 'exclusive',
  // One environment sync per repo (or one nightly sweep) at a time: a retry never runs beside a slow run.
  'gitlab-env-sync': 'exclusive',
  'defect-retention': 'exclusive',
  'defect-orphan-sweep': 'exclusive',
  // Test environments: one check per work item and one sweep per project running, one more queued behind it.
  'test-env-check': 'stately',
  'test-env-sweep': 'stately',
  'knowledge-refresh': 'exclusive',
  // One automatic fix per merge request at a time (D10).
  'code-auto-fix': 'exclusive',
  // One health check per merge request running, one queued behind it (a burst of events).
  'code-mr-health': 'stately',
  'code-mr-health-sweep': 'exclusive',
  'code-mr-pipeline-sweep': 'exclusive',
  // One merge run per release at a time (D6): merges are sequential; a waiting run queues its next look behind it.
  'release-merge': 'stately',
  // One apply per conflict resolution at a time (phase D).
  'conflict-resolution-apply': 'stately',
  'release-train-tick': 'exclusive',
  // Knowledge capture (1.48): one batch per work item running, one queued behind it (later triggers join it).
  'knowledge-capture': 'stately',
  // One briefing per task at a time (task views phase B): a second open while it runs is answered "pending".
  'task-briefing': 'exclusive',
  // One AI draft per person's task (= task id) running, one look queued behind it (its runner ended meanwhile).
  'task-ai-draft': 'stately',
  // One review or check of answers per design approval (= task id) running, one queued behind it (an answer meanwhile).
  'design-review': 'stately',
  // The phase coordinator (phase A): one tick per item running, one queued behind it; one sweep and one digest at a time.
  'coordinator-tick': 'stately',
  'coordinator-sweep': 'exclusive',
  'coordinator-digest': 'exclusive',
  // One deck run per agenda item at a time (1.58): a second request while it runs is refused (`deck_pending`).
  'agenda-deck': 'exclusive',
  'topic-actions': 'exclusive',
  'topic-knowledge': 'exclusive',
  'topic-actions-overdue': 'exclusive',
  'request-deferred-due': 'exclusive',
  // Phase B: one suggestion run per request (= request id), and one embedding sweep at a time.
  'request-suggest': 'exclusive',
  'work-item-embed': 'exclusive',
  // One resume per step run at a time (= run id), and one retention sweep.
  'step-resume': 'exclusive',
  'step-log-retention': 'exclusive',
  // One import of a runner task's pages at a time (= agent task id; security review of PR #181, M2).
  'workspace-runner-import': 'exclusive',
  // Work across projects (1.104.0): one look per project (= project id) running, one queued behind it (a burst of pushes).
  'relations-scan': 'stately',
  'relations-weekly': 'exclusive',
  // Suggestions recomputed after a project's listing or packages changed (re-review of PR #211, N2): one at a time.
  'relations-refresh': 'stately',
  // Waits on one provider project looked at again (= project id) after its events: one running, one queued.
  'xp-deps-check': 'stately',
  'xp-deps-daily': 'exclusive',
  // 1.110.0: one clean-up per cancelled work item running (= work item id), one queued behind it (a phase cancelled meanwhile).
  'work-cleanup': 'stately',
  'work-cleanup-sweep': 'exclusive',
  'xp-questions-daily': 'exclusive',
  // 1.117.13: one onboarding look per project running (= project id), one queued behind it (links in a burst).
  'knowledge-onboarding': 'stately',
  // 1.121.0: one run per presentation (= person and export id).
  'presentation-export': 'exclusive',
  'presentation-sweep': 'exclusive',
  // File screening (1.122.0): one batch per project running (= project id), one queued behind it.
  'knowledge-screen': 'stately',
  'knowledge-screen-sweep': 'exclusive',
}
export const SINGLETON: readonly JobName[] = ['draft-task', 'workspace-draft', 'workspace-sketches', 'design-draft', 'agent-light-run', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-reconcile', 'code-checks-refresh', 'weekly-summary-project', 'notify-deliver', 'gitlab-env-sync', 'test-env-check', 'test-env-sweep', 'code-mr-health', 'release-merge', 'conflict-resolution-apply', 'knowledge-capture', 'task-briefing', 'task-ai-draft', 'design-review', 'coordinator-tick', 'agenda-deck', 'topic-actions', 'topic-knowledge', 'step-resume', 'workspace-runner-import', 'relations-scan', 'relations-refresh', 'xp-deps-check', 'work-cleanup', 'knowledge-onboarding', 'presentation-export', 'knowledge-screen']

/** Retries of an outside-channel delivery: about 30 s, doubling up to about 16 minutes (roughly 30 min in all). */
export const NOTIFY_RETRY_LIMIT = 6
const NOTIFY_RETRY_DELAY_MAX_SECONDS = 16 * 60

/**
 * Per-queue retry overrides. Outside channels ride out a short SMTP / LINE / Telegram outage: 6 retries with
 * exponential backoff (pg-boss: 30 s × 2^n with jitter, capped at 16 minutes). Delivery is at least once after
 * the job is queued; an outage longer than this window drops the message for that channel (the feed keeps it).
 */
/**
 * Agentic steps (1.63.0) may work up to `STEP_SECONDS_MAX` (30 minutes) of model time; with the gateway's hard stop and
 * a margin for loading and handing in, their jobs get this long before pg-boss expires them.
 */
export const STEP_EXPIRE_IN_SECONDS = 1800 + 90 + 210

const QUEUE_OVERRIDES: Partial<Record<JobName, { retryLimit?: number; retryBackoff?: boolean; retryDelayMax?: number; expireInSeconds?: number }>> = {
  'draft-task': { expireInSeconds: STEP_EXPIRE_IN_SECONDS },
  // A paid draft is not tried again after it ran (it leaves a line in the chat); a busy workspace is (two tries).
  'workspace-draft': { expireInSeconds: STEP_EXPIRE_IN_SECONDS },
  // Up to six deep-model calls; a retry goes on with the screens not tried yet.
  'workspace-sketches': { expireInSeconds: STEP_EXPIRE_IN_SECONDS },
  'design-draft': { expireInSeconds: STEP_EXPIRE_IN_SECONDS },
  // One long deep-model call over the whole design; tried once more at most, since each try costs as much.
  'design-review': { retryLimit: 1, expireInSeconds: STEP_EXPIRE_IN_SECONDS },
  'discussion-brief': { expireInSeconds: STEP_EXPIRE_IN_SECONDS },
  'step-resume': { expireInSeconds: STEP_EXPIRE_IN_SECONDS },
  // Wave 2 (1.64.0): a phase plan and a deck are agentic steps too.
  'phase-plan': { expireInSeconds: STEP_EXPIRE_IN_SECONDS },
  // Wave 3 (1.65.0): a coordinator tick may re-plan step by step (8 minutes by default) after its other work.
  'coordinator-tick': { expireInSeconds: STEP_EXPIRE_IN_SECONDS },
  'notify-deliver': { retryLimit: NOTIFY_RETRY_LIMIT, retryBackoff: true, retryDelayMax: NOTIFY_RETRY_DELAY_MAX_SECONDS },
  // A task brief is never retried: a retry costs as much as the first try, and the page has the plain brief.
  'task-briefing': { retryLimit: 0 },
  // A deck is never retried either: the failure is shown with its reason and a person asks again.
  'agenda-deck': { retryLimit: 0, expireInSeconds: STEP_EXPIRE_IN_SECONDS },
  // 1.127.0: a looking session is never tried again: it ends with its reason and a person starts another one.
  'infra-look': { retryLimit: 0, expireInSeconds: STEP_EXPIRE_IN_SECONDS },
  'infra-look-plan': { retryLimit: 0, expireInSeconds: STEP_EXPIRE_IN_SECONDS },
  // 1.121.0: the failure is shown with its reason and a person makes the presentation again.
  'presentation-export': { retryLimit: 0 },
  'topic-actions': { retryLimit: 0 },
  'topic-knowledge': { retryLimit: 0 },
  // A look reads for at most 90 s a repository and parses in a worker with a time limit (PR #211 review, B1): it is
  // ended well before the default expiry, and tried once more at most (the weekly sweep comes anyway).
  'relations-scan': { retryLimit: 1, expireInSeconds: 900 },
  // 1.110.0: a code host that cannot be reached is tried again over about half an hour; then the hourly sweep goes on.
  'work-cleanup': { retryLimit: 5, retryBackoff: true, retryDelayMax: 10 * 60 },
}
const queueOptions = (name: JobName) => ({ ...QUEUE_OPTIONS, ...QUEUE_OVERRIDES[name] })
/** Retries after the first attempt for jobs of `name`. */
export const retryLimit = (name: JobName): number => QUEUE_OVERRIDES[name]?.retryLimit ?? RETRY_LIMIT

/** pg-boss backed queue (its own `pgboss` schema in the app database). Used only by server.ts. */
export async function createPgBossQueue(databaseUrl: string, concurrency: number): Promise<JobQueue> {
  const boss = new PgBoss(databaseUrl)
  boss.on('error', (err) => console.error('pg-boss error', err))
  await boss.start()
  let running = true
  for (const name of JOB_NAMES) {
    // createQueue is insert-if-absent; updateQueue applies changed retry settings to an existing queue.
    const policy = POLICY[name]
    await boss.createQueue(name, policy ? { ...queueOptions(name), policy } : queueOptions(name))
    await boss.updateQueue(name, queueOptions(name))
  }
  for (const [name, cron] of Object.entries(SCHEDULES)) {
    // Insert-or-update by queue name, so every instance may call it on start.
    await boss.schedule(name, cron, { id: 'scheduled' }, { tz: 'Asia/Bangkok' })
  }
  return {
    async send(name, data, opts) {
      const base = SINGLETON.includes(name) ? { ...queueOptions(name), singletonKey: data.id } : queueOptions(name)
      const delay = opts?.startAfterSeconds
      return (await boss.send(name, data, delay && delay > 0 ? { ...base, startAfter: Math.ceil(delay) } : base)) !== null
    },
    async work(name, handler) {
      await boss.work<{ id: string }>(name, { localConcurrency: concurrency, batchSize: 1 }, async (jobs) => {
        for (const job of jobs) {
          await handler({
            id: job.data.id,
            attempt: job.retryCount + 1,
            isFinalAttempt: job.retryCount >= retryLimit(name),
            signal: job.signal,
          })
        }
      })
    },
    async stop() {
      running = false
      await boss.stop({ graceful: true })
    },
    started: () => running,
  }
}

/**
 * In-process queue for tests: a sent job starts on the next tick (callers send after commit), with the same
 * retry semantics as pg-boss but no delays. A final-attempt failure is reported to `onError` and swallowed.
 */
export class InlineJobQueue implements JobQueue {
  /** Every queue with a job in flight: a test's leftover jobs must finish before the next test resets the db. */
  private static busy = new Set<InlineJobQueue>()
  private handlers = new Map<JobName, JobHandler>()
  private pending = new Set<Promise<void>>()

  /** Resolves once no inline queue in this process has a job in flight (tests, before resetting the db). */
  static async drainAll(): Promise<void> {
    while (InlineJobQueue.busy.size > 0) await Promise.allSettled([...InlineJobQueue.busy].map((q) => q.drain()))
  }

  constructor(
    private opts: {
      onError?: (err: unknown, name: JobName, id: string) => void
      /** Jobs dropped on send (tests that drive AI tasks by hand keep the drafter out of the way). */
      ignore?: readonly JobName[]
      /** Opt-in jobs (`INLINE_OPT_IN`) this queue runs. */
      include?: readonly JobName[]
    } = {},
  ) {}

  /**
   * Jobs the inline queue drops unless a test includes them: the chat's AI housekeeping after a reply (title and
   * rolling summary) is one more model call, which would shift every scripted model's answers.
   */
  static readonly INLINE_OPT_IN: readonly JobName[] = ['request-suggest', 'chat-maintain', 'knowledge-capture', 'knowledge-screen', 'task-briefing', 'task-ai-draft', 'design-review', 'agenda-deck', 'topic-actions', 'topic-knowledge']

  async send(name: JobName, data: { id: string }, opts?: SendOptions): Promise<void | boolean> {
    if (this.opts.ignore?.includes(name)) return
    if (InlineJobQueue.INLINE_OPT_IN.includes(name) && !this.opts.include?.includes(name)) return
    const delayMs = Math.max(0, (opts?.startAfterSeconds ?? 0) * 1000)
    const wait = delayMs > 0 ? new Promise<void>((resolve) => setTimeout(resolve, delayMs)) : new Promise<void>((resolve) => setImmediate(resolve))
    const p = wait.then(() => this.run(name, data.id))
    this.pending.add(p)
    InlineJobQueue.busy.add(this)
    void p.finally(() => {
      this.pending.delete(p)
      if (this.pending.size === 0) InlineJobQueue.busy.delete(this)
    })
  }

  async work(name: JobName, handler: JobHandler): Promise<void> {
    this.handlers.set(name, handler)
  }

  async stop(): Promise<void> {
    await this.drain()
  }

  started(): boolean {
    return true
  }

  /** Runs a recurring job once, as pg-boss would at its cron time (tests). */
  async runScheduled(name: JobName): Promise<void> {
    await this.run(name, 'scheduled')
  }

  /** Resolves once every sent job (including jobs sent by running jobs) has finished. */
  async drain(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending])
  }

  private async run(name: JobName, id: string): Promise<void> {
    const handler = this.handlers.get(name)
    if (!handler) return
    const attempts = retryLimit(name) + 1
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const isFinalAttempt = attempt === attempts
      try {
        await handler({ id, attempt, isFinalAttempt })
        return
      } catch (err) {
        if (isFinalAttempt) this.opts.onError?.(err, name, id)
      }
    }
  }
}
