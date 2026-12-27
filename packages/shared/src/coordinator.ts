import { z } from 'zod'
import { MergeRequestState, PipelineStatus } from './gitlab.js'
import { PhaseShownState, PhaseWait } from './phases.js'
import { LocalizedText } from './work.js'

/**
 * The phase coordinator (ผู้ประสานงาน AI, docs/design/phase-coordinator-proposal.md). Phase A ("watch", D1/D4/D6/D8/
 * D10): a loop in core that watches a work item whose development runs in phases, logs what it sees, notifies the
 * item's planners of problems, and sends a daily digest. It never acts on the work and calls no AI in phase A.
 */

const uuid = z.string().uuid()

/** Department defaults (D6): the cap per item, and the kill switch that stops every coordinator at once. */
export const COORDINATOR_DEFAULTS = { killSwitch: false, capUsd: 15, capRunnerMinutes: 600 } as const

export const CoordinatorCapUsd = z.number().min(0).max(10_000)
export const CoordinatorCapMinutes = z.number().int().min(0).max(45_000)

/** Admins: `GET/PUT /admin/coordinator`. */
export const DepartmentCoordinator = z.object({
  killSwitch: z.boolean(),
  capUsd: CoordinatorCapUsd,
  capRunnerMinutes: CoordinatorCapMinutes,
})
export type DepartmentCoordinator = z.infer<typeof DepartmentCoordinator>

/** A project's switch (off by default, D4) and its caps: null = the department's, never above it. */
export const ProjectCoordinator = z.object({
  enabled: z.boolean(),
  capUsd: CoordinatorCapUsd.nullable(),
  capRunnerMinutes: CoordinatorCapMinutes.nullable(),
})
export type ProjectCoordinator = z.infer<typeof ProjectCoordinator>
export const PROJECT_COORDINATOR_DEFAULTS: ProjectCoordinator = { enabled: false, capUsd: null, capRunnerMinutes: null }

/** `GET /projects/:id/coordinator`: the project's values, the department's, and whether `me` may change them. */
export const ProjectCoordinatorView = z.object({
  project: ProjectCoordinator,
  department: DepartmentCoordinator,
  canManage: z.boolean(),
})
export type ProjectCoordinatorView = z.infer<typeof ProjectCoordinatorView>

/** Thresholds of the health watch (minutes), shared so the portal can say "no progress for 30 minutes". */
export const COORDINATOR_THRESHOLDS = {
  /** A running run with no step from its agent for this long, while its runner is still in touch. */
  noProgressMinutes: 30,
  /** The runner of a running run has not called core for this long. */
  runnerOfflineMinutes: 20,
  /** A runner reported offline counts as back once it has been in touch again for this long (no flapping). */
  runnerBackMinutes: 10,
  /** A held run whose hold ends within this many minutes. */
  holdExpiringMinutes: 120,
  /** An expired run is reported for this long after it expired. */
  expiredRecentMinutes: 60,
  /** A running phase with no run and no event on its item for this long. */
  phaseIdleMinutes: 24 * 60,
  /** Share of a cap that warns (D6: 80%). */
  budgetWarnRatio: 0.8,
  /** The same signal on the same phase (or the item) is notified at most once in this long. */
  notifyCooldownMinutes: 6 * 60,
  /** Signals older than this many minutes since the last look are not shown (the watch is not running). */
  staleMinutes: 30,
} as const

/** What the watch reports (each raised once, cleared when it no longer holds). */
export const CoordinatorSignal = z.enum([
  'no_progress',
  'runner_offline',
  'run_held',
  'hold_expiring',
  'run_expired',
  'checks_failed',
  'phase_idle',
  'budget_warn',
  'budget_cap',
  // 1.67.0: a repository the work needs has no merge request although its phase is done (or no phase covers it).
  'repo_untouched',
])
export type CoordinatorSignal = z.infer<typeof CoordinatorSignal>

export const CoordinatorLevel = z.enum(['info', 'warning', 'error'])
export type CoordinatorLevel = z.infer<typeof CoordinatorLevel>

/** The level of each signal. */
export const SIGNAL_LEVEL: Record<CoordinatorSignal, CoordinatorLevel> = {
  no_progress: 'warning',
  runner_offline: 'warning',
  run_held: 'warning',
  hold_expiring: 'error',
  run_expired: 'error',
  checks_failed: 'error',
  phase_idle: 'info',
  budget_warn: 'warning',
  budget_cap: 'error',
  repo_untouched: 'error',
}

/**
 * Codes of the decision log. `watch`: the coordinator saw something (a signal raised or cleared, a phase's state or
 * progress changed); `person`: someone paused or resumed it; `system`: it started watching, notified, sent a digest.
 */
export const CoordinatorLogCode = z.enum([
  'signal_raised',
  'signal_cleared',
  'phase_state',
  'phase_progress',
  'watch_started',
  'notified',
  'digest_sent',
  'paused',
  'resumed',
  // Phase B (act and ask): an action taken (`params.action`), a question asked, answered, reminded, moved to the PM,
  // forwarded or withdrawn (no longer applies), a phase held or resumed, an action not taken (`params.why`).
  'acted',
  'asked',
  'answered',
  'reminded',
  'escalated',
  'forwarded',
  'withdrawn',
  'phase_hold',
  'phase_resume',
  // 1.109.0: a planner lifted their hold, but the phase still waits on another project (held for that wait).
  'phase_resume_waiting',
  'skipped',
  // Phase C (independent review): a review round started, its verdict, a review not run (`params.why`: no_ai, budget,
  // no_diff, failed), the review rounds used up.
  'review_started',
  'review_done',
  'review_skipped',
  'review_limit',
  // The person's code review waited for the independent review and opened (`params.reason`: a ReviewGateReason).
  'review_gate',
  // Phase D: a re-plan looked at (`params.outcome`: proposed, none, invalid, skipped with `params.why`), the merge order
  // or the release plan changed.
  'replan',
  'merge_order',
  'release_plan',
])
export type CoordinatorLogCode = z.infer<typeof CoordinatorLogCode>
/**
 * Who a log entry is from (proposal §4.7): `watch` (เฝ้าดู), `auto` (ทำเอง: the coordinator acted on its own),
 * `propose` (เสนอ: it asked a person), `person` (คน), `system`.
 */
export const CoordinatorLogKind = z.enum(['watch', 'auto', 'propose', 'person', 'system'])
export type CoordinatorLogKind = z.infer<typeof CoordinatorLogKind>

/**
 * Parameters of a log entry: codes, numbers, ids and dates only, written by core (never text from a runner, a phase
 * or the AI), so the portal renders each entry from its own translated strings.
 */
export const CoordinatorParams = z.record(z.string(), z.union([z.string().max(200), z.number(), z.boolean(), z.null()]))
export type CoordinatorParams = z.infer<typeof CoordinatorParams>

export const CoordinatorLogEntry = z.object({
  id: uuid,
  at: z.string(),
  kind: CoordinatorLogKind,
  code: CoordinatorLogCode,
  level: CoordinatorLevel,
  /** The phase it is about (null: the item), and its number (1-based) for the label. */
  phaseId: uuid.nullable(),
  phaseNumber: z.number().int().nullable(),
  signal: CoordinatorSignal.nullable(),
  params: CoordinatorParams,
  /** For `person` entries: who. */
  actorName: z.string().nullable(),
  /** A person's reason (pause), shown as plain text. */
  reason: z.string().nullable(),
})
export type CoordinatorLogEntry = z.infer<typeof CoordinatorLogEntry>

export const CoordinatorPhaseSignal = z.object({ signal: CoordinatorSignal, level: CoordinatorLevel, since: z.string(), params: CoordinatorParams })
export type CoordinatorPhaseSignal = z.infer<typeof CoordinatorPhaseSignal>

// --- Phase B: act and ask (D2, D5, D6, D7) ---------------------------------------------------------------------

/** What the coordinator may do. Merge, release and tag are never among them (people only, D2). */
export const CoordinatorAction = z.enum(['nudge', 'retry', 'move', 'hold', 'resume', 'split', 'send_back'])
export type CoordinatorAction = z.infer<typeof CoordinatorAction>

/** ทำเอง (it acts), เสนอ (it asks a person and acts on the answer), คนเท่านั้น (never the coordinator). */
export const CoordinatorActionClass = z.enum(['auto', 'propose', 'people'])
export type CoordinatorActionClass = z.infer<typeof CoordinatorActionClass>

/** The class of each action by the project's autonomy (proposal §7). Merge, release and tag: people only, always. */
export const ACTION_CLASS: Record<'propose' | 'auto-assign', Record<CoordinatorAction | 'merge' | 'release' | 'tag', CoordinatorActionClass>> = {
  propose: { nudge: 'auto', retry: 'auto', move: 'propose', hold: 'auto', resume: 'auto', split: 'propose', send_back: 'propose', merge: 'people', release: 'people', tag: 'people' },
  'auto-assign': { nudge: 'auto', retry: 'auto', move: 'auto', hold: 'auto', resume: 'auto', split: 'propose', send_back: 'propose', merge: 'people', release: 'people', tag: 'people' },
}

/** Loop limits (D7) and when each action is due. */
/**
 * Phase C (independent review, D3): a finding of the reviewer. `blocking` and `should_fix` go back to the phase's code
 * task as a fix request; a `note` never blocks. The reviewer's text is shown as text, never HTML.
 */
export const ReviewSeverity = z.enum(['blocking', 'should_fix', 'note'])
export type ReviewSeverity = z.infer<typeof ReviewSeverity>
export const ReviewFinding = z.object({
  severity: ReviewSeverity,
  file: z.string().trim().max(500).default(''),
  line: z.number().int().min(1).max(10_000_000).nullable().default(null),
  title: z.string().trim().min(1).max(300),
  scenario: z.string().trim().max(2000).default(''),
  fix: z.string().trim().max(2000).default(''),
})
export type ReviewFinding = z.infer<typeof ReviewFinding>
export const ReviewState = z.enum(['queued', 'running', 'clean', 'blocking', 'failed', 'cancelled'])
export type ReviewState = z.infer<typeof ReviewState>
/** Severities that send the code back (as the person's "changes" would). */
export const REVIEW_FIX_SEVERITIES: readonly ReviewSeverity[] = ['blocking', 'should_fix']

/**
 * The findings of a reviewer's result note (`"findings": [...]`): malformed entries skipped, at most 30, the most
 * severe first. Reads the last `yoda-result` note of the agent's final message.
 */
export function reviewFindingsOf(meta: Record<string, unknown> | undefined): ReviewFinding[] {
  const list = Array.isArray(meta?.findings) ? meta.findings : []
  const rank: Record<ReviewSeverity, number> = { blocking: 0, should_fix: 1, note: 2 }
  return list
    .flatMap((f) => {
      if (!f || typeof f !== 'object') return []
      const o = f as Record<string, unknown>
      const line = typeof o.line === 'number' ? Math.round(o.line) : typeof o.line === 'string' && /^\d+$/.test(o.line) ? Number(o.line) : null
      const p = ReviewFinding.safeParse({ ...o, line: line && line >= 1 ? line : null, title: typeof o.title === 'string' ? o.title.slice(0, 300) : o.title, scenario: typeof o.scenario === 'string' ? o.scenario.slice(0, 2000) : undefined, fix: typeof o.fix === 'string' ? o.fix.slice(0, 2000) : undefined, file: typeof o.file === 'string' ? o.file.slice(0, 500) : undefined })
      return p.success ? [p.data] : []
    })
    .sort((a, b) => rank[a.severity] - rank[b.severity])
    .slice(0, 30)
}

/** A phase's independent review, as the panel and the code-review task show it. */
export const CoordinatorReview = z.object({
  id: uuid,
  round: z.number().int(),
  maxRounds: z.number().int(),
  state: ReviewState,
  /** `clean`: nothing to fix; `blocking`: fixes went (or go) back to the code; null while it runs. */
  verdict: z.enum(['clean', 'blocking']).nullable(),
  headSha: z.string().nullable(),
  findings: z.array(ReviewFinding),
  summary: z.string().nullable(),
  /** The writer's and the reviewer's model when the runners reported them; `sameModel` when both are known and equal. */
  writerModel: z.string().nullable(),
  reviewerModel: z.string().nullable(),
  reviewerRunner: z.string().nullable(),
  sameModel: z.boolean(),
  /** The fixes were sent to the code task (a new attempt). */
  sentBack: z.boolean(),
  /** The fixes were not sent back: the person's code review was already open, so they are attached to it instead. */
  attached: z.boolean().default(false),
  agentTaskId: uuid.nullable(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
})
export type CoordinatorReview = z.infer<typeof CoordinatorReview>

/** Why a phase gets no AI review (the panel says so). */
export const ReviewOff = z.enum(['no_ai', 'budget', 'limit'])

/**
 * D3: why the person's code review opened (the gate before it): the review found nothing blocking (`clean`), the
 * rounds were used up and a person chose their review (`limit`), a planner skipped it (`skipped`), no reviewer runner
 * took it in time (`no_runner`), the project does not use AI (`no_ai`), or the review could not run (`budget`,
 * `no_diff`, `no_mr`, `failed`), or the coordinator stopped, paused or handed the phase to a person.
 */
export const ReviewGateReason = z.enum(['clean', 'limit', 'skipped', 'no_runner', 'no_ai', 'budget', 'no_diff', 'no_mr', 'failed', 'stopped', 'paused', 'manual', 'unchanged', 'timeout'])
export type ReviewGateReason = z.infer<typeof ReviewGateReason>
export const ReviewGate = z.object({
  state: z.enum(['held', 'open']),
  since: z.string(),
  reason: ReviewGateReason.nullable(),
  byName: z.string().nullable(),
  note: z.string().nullable(),
  /** A planner may skip a held gate (with a reason). */
  canSkip: z.boolean().default(false),
})
export type ReviewGate = z.infer<typeof ReviewGate>
export const ReviewGateSkipInput = z.object({ reason: z.string().trim().min(1).max(500) })
export type ReviewGateSkipInput = z.infer<typeof ReviewGateSkipInput>
export type ReviewOff = z.infer<typeof ReviewOff>

/** GET /work-items/:id/independent-review: a phase item's review rounds, newest first (`phase` false: not a phase item). */
export const PhaseItemReviews = z.object({ phase: z.boolean(), rounds: z.array(CoordinatorReview), off: ReviewOff.nullable(), maxRounds: z.number().int(), gate: ReviewGate.nullable().default(null) })
export type PhaseItemReviews = z.infer<typeof PhaseItemReviews>

export const COORDINATOR_LIMITS = {
  /** Retries (re-queue a stalled run) per phase in 24 hours. */
  retriesPerPhasePerDay: 2,
  /** Moves to another runner per phase. */
  movesPerPhase: 2,
  /** Re-plans (a split, or a revised plan a person applied) per item without a person starting one. */
  replansPerItem: 2,
  /** A question about the last review round, asked of the PM (or with no PM to move to), opens the gate after this. */
  reviewAskBoundHours: 72,
  /** Questions open or waiting their turn per item. */
  openQuestionsPerItem: 5,
  /** Phase C (D7): independent review rounds per phase (each blocking round sends fixes back once). */
  reviewRoundsPerPhase: 3,
  /** Failed review runs at one head before it gives up on that head. */
  reviewFailuresPerHead: 2,
  /** D3: the person's review waits at most this long for a reviewer runner to take the review. */
  reviewGateWaitMinutes: 120,
  /** The diff given to the reviewer: at most this many files and characters (the rest is listed by name). */
  reviewDiffFiles: 200,
  reviewDiffChars: 60_000,
  /** A stalled run (no step) is nudged at noProgressMinutes and re-queued at this many minutes. */
  retryAfterMinutes: 60,
  /** A run whose runner is gone (offline or held) this long is moved to another runner (or that is asked). */
  moveAfterMinutes: 60,
  /** The phase's code task at this attempt (three rounds of changes) asks a person. */
  stuckAttempts: 4,
  /** Checks failing this many times on a phase asks a person. */
  sameFailure: 2,
  /** An unanswered question is reminded after this many hours and moved to the PM after `escalateHours` (D5). */
  remindHours: 24,
  escalateHours: 48,
  /** Stuck work recommends a person takes it over at this attempt (five rounds of changes) or failed checks. */
  handOverAttempts: 6,
  handOverChecks: 4,
} as const

/** What a person does to a phase on the coordinator's panel besides answering (logged as theirs). */
export const CoordinatorPersonAction = z.enum(['take_over', 'give_back'])
export type CoordinatorPersonAction = z.infer<typeof CoordinatorPersonAction>

/** Why the coordinator asks. */
export const CoordinatorAskReason = z.enum(['runner_gone', 'repeated_rework', 'checks_failing', 'retries_used', 'moves_used', 'review_limit', 'replan'])
export type CoordinatorAskReason = z.infer<typeof CoordinatorAskReason>

/** The choices a question offers (2 to 4 of these); their labels and effects are the portal's own texts. */
export const CoordinatorChoice = z.enum(['move_now', 'wait', 'retry', 'split', 'send_back', 'take_over', 'person_review', 'fix_again', 'apply_replan', 'keep_plan'])
export type CoordinatorChoice = z.infer<typeof CoordinatorChoice>

export const CoordinatorAskState = z.enum(['open', 'queued', 'answered', 'withdrawn'])
export type CoordinatorAskState = z.infer<typeof CoordinatorAskState>

/** A split the AI drafted for a stuck phase: two smaller phases replacing it (plain text, shown as text). */
const SplitPart = z.object({
  title: z.string().trim().min(1).max(200),
  scope: z.string().max(4000),
  /** This half's share of the phase's acceptance criteria and test cases. */
  acceptance: z.string().max(8000).default(''),
  testCases: z.string().max(8000).default(''),
})
export const CoordinatorSplitDraft = z.object({ first: SplitPart, second: SplitPart })
export type CoordinatorSplitDraft = z.infer<typeof CoordinatorSplitDraft>

// --- Phase D: re-plan (D7), merge order and release (D2) ---------------------------------------------------------

/**
 * What showed the plan may need to change: new scope in a phase's result, a phase split, a phase sent back, or
 * (1.67.0) a person adding a repository to the planned set or taking one out.
 */
export const ReplanTrigger = z.enum(['new_scope', 'split', 'send_back', 'repos_changed'])
export type ReplanTrigger = z.infer<typeof ReplanTrigger>
/** One change of a proposed re-plan (the AI's titles and reasons: plain text, shown as text). */
export const ReplanChange = z.object({
  op: z.enum(['add', 'split', 'edit', 'move', 'remove']),
  title: z.string().max(200),
  /** split: the phase it splits; move: its new position (1-based). */
  from: z.string().max(200).nullable().default(null),
  position: z.number().int().nullable().default(null),
  why: z.string().max(500).default(''),
})
export type ReplanChange = z.infer<typeof ReplanChange>
/** A revised phase plan the coordinator proposes; a PM or SA applies it (the plan's own checks) or keeps the plan. */
export const CoordinatorReplan = z.object({
  trigger: ReplanTrigger,
  reason: z.string().max(1000),
  changes: z.array(ReplanChange).max(20),
  /** The plan after the change, in order. */
  phases: z.array(z.object({ title: z.string().max(200), started: z.boolean(), isNew: z.boolean() })).max(30),
})
export type CoordinatorReplan = z.infer<typeof CoordinatorReplan>

/** What a phase's merge request waits for before it merges (the merge order). */
export const MergeNeed = z.enum(['after_phase', 'stacked_on', 'review_open', 'checks_failing', 'checks_running', 'conflicts', 'behind', 'migration_collision'])
export type MergeNeed = z.infer<typeof MergeNeed>
/** Why it sits where it does in the order (codes). */
export const MergeWhy = z.enum(['depends', 'stacked', 'fewer_files', 'ready', 'migration'])
export const MergeStep = z.object({
  phaseId: uuid,
  phaseNumber: z.number().int(),
  title: z.string(),
  position: z.number().int(),
  mr: z.object({ id: uuid, iid: z.number().int(), url: z.string(), pipeline: PipelineStatus, state: z.enum(['opened', 'merged']) }),
  /** Nothing in the way: a person may merge it now (through the release view and its gates). */
  ready: z.boolean(),
  needs: z.array(z.object({ code: MergeNeed, params: CoordinatorParams })),
  why: z.array(MergeWhy),
})
export type MergeStep = z.infer<typeof MergeStep>
/** The planned merge order of the phase merge requests. People merge; the coordinator prepares and recommends (D2). */
export const CoordinatorMergeOrder = z.object({
  steps: z.array(MergeStep),
  /** auto-assign projects: it updates a branch from its target itself when nothing conflicts; propose: it says so. */
  updatesBranches: z.boolean(),
})
export type CoordinatorMergeOrder = z.infer<typeof CoordinatorMergeOrder>

/** What stands between a phase and its release. */
export const ReleaseBlocker = z.enum(['approvals', 'review_open', 'checks', 'conflicts', 'behind', 'not_merged', 'no_release', 'flag_depends'])
export type ReleaseBlocker = z.infer<typeof ReleaseBlocker>
export const ReleaseGroup = z.object({
  /** `with_item`: the phases that ship with the work item; `alone`: one that ships on its own behind its flag. */
  kind: z.enum(['with_item', 'alone']),
  phases: z.array(z.object({ id: uuid, number: z.number().int(), title: z.string(), flag: z.string().nullable() })),
  /** The release it is in, or the one proposed (`proposed`: not added yet; a person adds it). */
  release: z.object({ id: uuid, version: z.string(), state: z.string(), proposed: z.boolean(), train: z.string().nullable() }).nullable(),
  blockers: z.array(z.object({ code: ReleaseBlocker, phaseNumber: z.number().int().nullable(), params: CoordinatorParams })),
})
export type ReleaseGroup = z.infer<typeof ReleaseGroup>
/** Which phases go out in which release, in what order, what blocks them, and draft release notes. People tag. */
export const CoordinatorReleasePlan = z.object({
  groups: z.array(ReleaseGroup),
  /** Draft notes from the phases' results (plain text; a person edits them in the release). */
  notes: z.object({ th: z.string(), en: z.string() }),
})
export type CoordinatorReleasePlan = z.infer<typeof CoordinatorReleasePlan>

/** A question the coordinator asked a person (D5: never resolves itself; reminded at 24 h, moved to the PM at 48 h). */
export const CoordinatorAsk = z.object({
  id: uuid,
  workItemId: uuid,
  phaseId: uuid.nullable(),
  phaseNumber: z.number().int().nullable(),
  reason: CoordinatorAskReason,
  /** Codes, numbers and names for the question's text (portal translations). */
  params: CoordinatorParams,
  state: CoordinatorAskState,
  askedToId: uuid,
  askedToName: z.string(),
  askedAt: z.string(),
  remindedAt: z.string().nullable(),
  escalatedAt: z.string().nullable(),
  choices: z.array(CoordinatorChoice).min(2).max(4),
  recommended: CoordinatorChoice,
  /** Who recommended: the AI (its reason, plain text) or the rules (a template). */
  recommendedBy: z.enum(['ai', 'rules']),
  aiReason: z.string().nullable(),
  split: CoordinatorSplitDraft.nullable(),
  /** Phase D: the revised plan a re-plan question proposes. */
  replan: CoordinatorReplan.nullable().default(null),
  answer: CoordinatorChoice.nullable(),
  note: z.string().nullable(),
  answeredByName: z.string().nullable(),
  answeredAt: z.string().nullable(),
  /** May the viewer answer it (the person asked, or a PM, SA or the stream lead)? */
  canAnswer: z.boolean(),
  /** May the viewer choose a planner's choice (take over, split): a PM, SA or the stream lead. */
  canPlan: z.boolean().default(false),
  createdAt: z.string(),
})
export type CoordinatorAsk = z.infer<typeof CoordinatorAsk>

/** `POST /coordinator/questions/:id/answer`. */
export const CoordinatorAnswerInput = z.object({
  choice: CoordinatorChoice,
  note: z.string().trim().max(2000).default(''),
  /** take_over: who takes the phase's work (a project member); the person answering when absent. */
  assignTo: uuid.nullable().default(null),
})
/** What an answer did: applied, or withdrawn because it no longer applied (the runner came back, the run moves on). */
export const CoordinatorAnswerResult = z.object({ outcome: z.enum(['applied', 'withdrawn']) })
export type CoordinatorAnswerResult = z.infer<typeof CoordinatorAnswerResult>
export type CoordinatorAnswerInput = z.infer<typeof CoordinatorAnswerInput>

/** `GET /me/coordinator-questions` (To-do): open questions asked of me, with their item. */
export const MyCoordinatorAsk = CoordinatorAsk.extend({ workItemTitle: z.string(), projectName: z.string() })
export type MyCoordinatorAsk = z.infer<typeof MyCoordinatorAsk>

/** A phase's hold by the coordinator or a person: no runner takes its tasks until it is resumed. */
export const CoordinatorPhaseHold = z.object({ at: z.string(), byName: z.string().nullable(), reason: z.string().nullable() })
export type CoordinatorPhaseHold = z.infer<typeof CoordinatorPhaseHold>

/** `POST /work-items/:id/coordinator/phases/:phaseId/hold`. */
export const CoordinatorHoldInput = z.object({ reason: z.string().trim().max(500).default('') })
export type CoordinatorHoldInput = z.infer<typeof CoordinatorHoldInput>

/** What a phase under way needs people for (1.128.2); the discussion points are those the engine holds the step for. */
export const CoordinatorWaiting = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('discussions'), discussions: z.array(z.object({ id: uuid, question: z.string() })) }),
  /** The coordinator's own question, answered on the panel. */
  z.object({ kind: z.literal('question'), person: z.string() }),
  z.object({ kind: z.literal('proposal'), proposalKind: z.string(), workItemId: uuid }),
  /** A runner asks to run a command. */
  z.object({ kind: z.literal('approval'), taskId: uuid, title: LocalizedText }),
  /** A person's task (a code review, …); `person` null: nobody has it yet. */
  z.object({ kind: z.literal('task'), taskId: uuid, title: LocalizedText, person: z.string().nullable() }),
])
export type CoordinatorWaiting = z.infer<typeof CoordinatorWaiting>

/** A piece of a phase's time: AI or a runner worked, it waited for people, or neither (in the queue). */
export const CoordinatorPeriodKind = z.enum(['work', 'people', 'idle'])
export type CoordinatorPeriodKind = z.infer<typeof CoordinatorPeriodKind>
export const CoordinatorPeriod = z.object({ kind: CoordinatorPeriodKind, from: z.string(), to: z.string() })
export type CoordinatorPeriod = z.infer<typeof CoordinatorPeriod>

/** A live phase card. */
export const CoordinatorPhase = z.object({
  id: uuid,
  number: z.number().int(),
  title: z.string(),
  state: PhaseShownState,
  childId: uuid.nullable(),
  runner: z.object({ name: z.string(), online: z.boolean(), running: z.boolean() }).nullable(),
  /** The phase item's step tasks: accepted out of all. */
  progress: z.object({ done: z.number().int(), total: z.number().int() }),
  lastActivityAt: z.string().nullable(),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  /** `id` (Yoda's own) and `state`: since 1.128.5, for "check again" while the next phase waits for its merge. */
  mr: z.object({ id: uuid, state: MergeRequestState, iid: z.number().int(), url: z.string(), pipeline: PipelineStatus }).nullable(),
  signals: z.array(CoordinatorPhaseSignal),
  /** Phase B: held (no runner takes it), handed to a person (the coordinator leaves it alone), its loop counters. */
  hold: CoordinatorPhaseHold.nullable().default(null),
  manual: z.boolean().default(false),
  counters: z.object({ retriesToday: z.number().int(), moves: z.number().int() }).default({ retriesToday: 0, moves: 0 }),
  /** Phase C: the latest independent review round, or why there is none (`reviewOff`). */
  review: CoordinatorReview.nullable().default(null),
  reviewOff: ReviewOff.nullable().default(null),
  /** D3: the gate before the person's code review (held while the independent review runs), or null. */
  reviewGate: ReviewGate.nullable().default(null),
  /** 1.128.2: what it needs people for, and whether nothing goes on until they act. */
  waiting: z.array(CoordinatorWaiting).default([]),
  waitsForPeople: z.boolean().default(false),
  /** Why a planned phase has not started, and the numbers of the phases it waits for (as on the phases card). */
  wait: PhaseWait.nullable().default(null),
  dependsOn: z.array(z.number().int()).default([]),
  /** How its time went, from its start to its end (or now). */
  periods: z.array(CoordinatorPeriod).default([]),
})
export type CoordinatorPhase = z.infer<typeof CoordinatorPhase>

/** A decision waiting for a person: the phase plan to confirm, or a pending proposal on the item or a phase item. */
export const CoordinatorQuestion = z.object({
  id: z.string(),
  kind: z.enum(['plan', 'proposal']),
  /** The proposal's kind (step_advance, …) for its label. */
  proposalKind: z.string().nullable(),
  /** The proposal's summary (plain text). */
  summary: z.string(),
  workItemId: uuid,
  phaseNumber: z.number().int().nullable(),
  createdAt: z.string(),
})
export type CoordinatorQuestion = z.infer<typeof CoordinatorQuestion>

export const CoordinatorBudget = z.object({
  usd: z.number(),
  capUsd: z.number(),
  minutes: z.number().int(),
  capMinutes: z.number().int(),
})
export type CoordinatorBudget = z.infer<typeof CoordinatorBudget>

/**
 * `GET /work-items/:id/coordinator`. `applies` is false (and the panel hidden) unless the project turned the
 * coordinator on and the item has a confirmed phase plan. `state`: `watching`, `paused` (a person, this item),
 * `stopped` (the department's kill switch) or `not_watched` (the item or its project is no longer active; the log
 * stays readable, signals are not shown).
 */
export const CoordinatorView = z.object({
  applies: z.boolean(),
  state: z.enum(['watching', 'paused', 'stopped', 'not_watched']),
  paused: z.object({ byName: z.string().nullable(), at: z.string(), reason: z.string().nullable() }).nullable(),
  canControl: z.boolean(),
  lastTickAt: z.string().nullable(),
  budget: CoordinatorBudget.nullable(),
  /** Item-level signals (budget). */
  signals: z.array(CoordinatorPhaseSignal),
  phases: z.array(CoordinatorPhase),
  questions: z.array(CoordinatorQuestion),
  log: z.array(CoordinatorLogEntry),
  /** Phase B: the project's autonomy (which actions it takes alone), whether it acts now and why not. */
  mode: z.enum(['propose', 'auto-assign']).default('propose'),
  acting: z.enum(['yes', 'paused', 'stopped', 'budget', 'not_watched']).default('yes'),
  /** Rules only: the project sends nothing to the AI. */
  rulesOnly: z.boolean().default(false),
  replans: z.number().int().default(0),
  /** Its questions: open and waiting ones, then the last answered. */
  asks: z.array(CoordinatorAsk).default([]),
  /** Who a planner may hand a phase's work to (staff members of the project); empty for others. */
  assignees: z.array(z.object({ id: uuid, name: z.string() })).default([]),
  /** Phase D: the planned merge order of the phase merge requests, and the release plan (null: nothing to show). */
  mergeOrder: CoordinatorMergeOrder.nullable().default(null),
  releasePlan: CoordinatorReleasePlan.nullable().default(null),
})
export type CoordinatorView = z.infer<typeof CoordinatorView>

export const CoordinatorPauseInput = z.object({ reason: z.string().trim().max(500).default('') })
export type CoordinatorPauseInput = z.infer<typeof CoordinatorPauseInput>
