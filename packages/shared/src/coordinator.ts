import { z } from 'zod'
import { PipelineStatus } from './gitlab.js'
import { PhaseShownState } from './phases.js'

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
])
export type CoordinatorLogCode = z.infer<typeof CoordinatorLogCode>
export const CoordinatorLogKind = z.enum(['watch', 'person', 'system'])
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
  mr: z.object({ iid: z.number().int(), url: z.string(), pipeline: PipelineStatus }).nullable(),
  signals: z.array(CoordinatorPhaseSignal),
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
})
export type CoordinatorView = z.infer<typeof CoordinatorView>

export const CoordinatorPauseInput = z.object({ reason: z.string().trim().max(500).default('') })
export type CoordinatorPauseInput = z.infer<typeof CoordinatorPauseInput>
