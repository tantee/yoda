import { z } from 'zod'
import { AssetEnvironment, AssetKind, AssetName } from './infra.js'

/**
 * Infra changes (docs/design/infra-assets-proposal.md §6, phases C and D): an AI agent plans a change, people approve
 * it, and it is applied by the ops pipeline (as code, level C) or, on test-like environments only, by the infra runner
 * through infra-control-panel's CI API (level T), then verified, and rolled back when it fails. Production (phase D)
 * is changed as code only (D5), with two approvers inside a change window (D7); shared hosts are never changed here;
 * drift is never fixed automatically (D11); auto mode may plan but never apply (D9).
 */

const uuid = z.string().uuid()

/** How a change is made (§6.2): `code` (C) an MR to an ops or project repo, applied by its pipeline after merge; `panel` (T) a direct, scoped action. */
export const InfraChangeLevel = z.enum(['code', 'panel'])
export type InfraChangeLevel = z.infer<typeof InfraChangeLevel>

/** Test-like environments (phase C): changed as code or directly through the panel. */
export const TestLikeEnvironment = z.enum(['test', 'preview', 'dev'])
export type TestLikeEnvironment = z.infer<typeof TestLikeEnvironment>
/** Environments a change may touch: test-like ones, and production as code only (phase D, D5). Never `shared`. */
export const InfraChangeEnvironment = z.enum(['test', 'preview', 'dev', 'prod'])
export type InfraChangeEnvironment = z.infer<typeof InfraChangeEnvironment>

/**
 * The flow (§6.1): `planning` (the agent task runs) → `dry_run` (level T: the infra runner asks the panel) →
 * `awaiting_approval` → `approved` (level C: waits for the merge; level T: for the infra runner) → `applying` →
 * `verifying` → `done`. Off the main path: `failed`, `rolled_back`, `rejected`, `expired` (the plan is older than
 * 24 hours, or the plan run failed), `cancelled`, and `recorded` (an emergency change people made outside Yoda, D12).
 */
export const InfraChangeState = z.enum([
  'planning',
  'dry_run',
  'awaiting_approval',
  'approved',
  'applying',
  'verifying',
  'done',
  'failed',
  'rolled_back',
  'rejected',
  'expired',
  'cancelled',
  'recorded',
])
export type InfraChangeState = z.infer<typeof InfraChangeState>
/** A change in flight: at most one per environment of a project (§6.8, "รอการเปลี่ยนแปลงก่อนหน้า"). */
export const INFRA_CHANGE_LIVE_STATES = ['planning', 'dry_run', 'awaiting_approval', 'approved', 'applying', 'verifying'] as const satisfies readonly InfraChangeState[]
export const INFRA_CHANGE_FINAL_STATES = ['done', 'failed', 'rolled_back', 'rejected', 'expired', 'cancelled', 'recorded'] as const satisfies readonly InfraChangeState[]

/** What the infra runner does for a level T change, in order: dry run, apply, verify, and rollback when one fails. */
export const InfraChangeStep = z.enum(['dry_run', 'apply', 'verify', 'rollback'])
export type InfraChangeStep = z.infer<typeof InfraChangeStep>

/**
 * Routine actions (§6.7): what an admin may list for auto-approval on `dev` and `preview` (D8). A plan names the one
 * it is, if any; core checks it against the plan's panel action.
 */
export const RoutineInfraAction = z.enum(['reseed', 'update-image', 'extend-preview', 'renew-certificate', 'restart'])
export type RoutineInfraAction = z.infer<typeof RoutineInfraAction>

/** Limits (D15). */
export const INFRA_CHANGE_MAX_ASSETS = 20
export const INFRA_PLAN_VALID_HOURS = 24
export const INFRA_PLAN_TIMEOUT_MINUTES = 30
export const INFRA_PLAN_MAX_TIMEOUT_MINUTES = 60
export const INFRA_STEP_TIMEOUT_MINUTES = 30
/** The first runner version that plans infra changes (`propose_infra_change`) and runs their steps. */
export const INFRA_CHANGE_RUNNER_VERSION = '1.29.0'
/** Production approvals (D7): at least this many different people, neither the requester nor the plan run's owner. */
export const INFRA_PROD_APPROVERS = 2
/** The time zone change windows are read in (the hospital's). */
export const INFRA_CHANGE_TIMEZONE = 'Asia/Bangkok'

/** How far a project lets the AI go per environment (§6.5): read only, as code, or direct (test-like only). */
export const InfraLevelCeiling = z.enum(['read', 'code', 'panel'])
export type InfraLevelCeiling = z.infer<typeof InfraLevelCeiling>

/** `HH:MM`, 24-hour. */
const ClockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'HH:MM')

/**
 * A change window (D7, an admin's): the days (ISO: 1 Monday … 7 Sunday) and the hours (Asia/Bangkok) when changes of
 * an environment may be approved and merged. `end` is exclusive and later than `start` (no window across midnight:
 * use two).
 */
export const InfraChangeWindow = z
  .object({ environment: InfraChangeEnvironment, days: z.array(z.number().int().min(1).max(7)).min(1).max(7), start: ClockTime, end: ClockTime })
  .refine((w) => w.end > w.start, { path: ['end'], message: 'the window ends after it starts' })
export type InfraChangeWindow = z.infer<typeof InfraChangeWindow>

/**
 * `projects.infra_policy`: the highest level per environment (the PM may lower them; `panel` is the ceiling on
 * test-like environments and `code` on production), and the routine actions auto-approved on `dev` and `preview`
 * (an admin's list, D8).
 */
export const InfraPolicy = z.object({
  levels: z
    .object({
      dev: InfraLevelCeiling.default('panel'),
      preview: InfraLevelCeiling.default('panel'),
      test: InfraLevelCeiling.default('panel'),
      prod: z.enum(['read', 'code']).default('code'),
    })
    .default({}),
  autoApprove: z.array(RoutineInfraAction).max(RoutineInfraAction.options.length).default([]),
  /**
   * Changes as code (an admin's list): the files a change of a repository may touch per environment, as globs (`*`
   * within a folder, `**` across folders). A change as code needs an entry for its repository and environment, and its
   * MR is refused when it touches any other file (`paths_out_of_scope`): production files are never listed here.
   */
  codePaths: z
    .array(
      z.object({
        repoId: z.string().uuid(),
        environment: InfraChangeEnvironment,
        paths: z.array(z.string().trim().min(1).max(200).regex(/^\S+$/, 'a path glob without spaces').refine((g) => !g.startsWith('/') && !g.split('/').includes('..'), 'a relative path')).min(1).max(20),
      }),
    )
    .max(50)
    .default([]),
  /**
   * Change windows per environment (an admin's, D7): approvals and merges of a change in an environment that has
   * windows happen inside one, unless the change is marked urgent with a reason. Production needs at least one.
   */
  changeWindows: z.array(InfraChangeWindow).max(28).default([]),
})
export type InfraPolicy = z.infer<typeof InfraPolicy>
export const DEFAULT_INFRA_POLICY: InfraPolicy = InfraPolicy.parse({})

const LEVEL_RANK: Record<InfraLevelCeiling, number> = { read: 0, code: 1, panel: 2 }
/** Does `path` match the glob (`*`: any characters but `/`; `**`: any, `/` included; `?`: one character)? */
export function pathGlobMatches(glob: string, path: string): boolean {
  let re = ''
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!
    if (ch === '*' && glob[i + 1] === '*') {
      re += glob[i + 2] === '/' ? '(?:.*/)?' : '.*'
      i += glob[i + 2] === '/' ? 2 : 1
    } else if (ch === '*') re += '[^/]*'
    else if (ch === '?') re += '[^/]'
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`).test(path)
}

/** The globs a change as code of `repoId` in `environment` may touch (empty: none, the change is refused). */
export function codePathsFor(policy: InfraPolicy, repoId: string, environment: string): string[] {
  return policy.codePaths.filter((c) => c.repoId === repoId && c.environment === environment).flatMap((c) => c.paths)
}

/** Does the policy allow a change at `level` in `environment`? Production is never direct (D5), whatever is stored. */
export function infraLevelAllowed(policy: InfraPolicy, environment: InfraChangeEnvironment, level: InfraChangeLevel): boolean {
  if (environment === 'prod' && level !== 'code') return false
  return LEVEL_RANK[policy.levels[environment]] >= LEVEL_RANK[level]
}

/** Weekday (ISO 1–7) and `HH:MM` of `at` in Asia/Bangkok. */
export function changeClock(at: Date): { day: number; time: string } {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: INFRA_CHANGE_TIMEZONE, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(at)
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
  const day = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(get('weekday')) + 1
  return { day, time: `${get('hour')}:${get('minute')}` }
}

/** The windows of an environment (none: no window rule there, except production, which then has no open window). */
export function changeWindowsFor(policy: InfraPolicy, environment: string): InfraChangeWindow[] {
  return policy.changeWindows.filter((w) => w.environment === environment)
}

/**
 * Is a change window of `environment` open at `at`? An environment with no windows is always open, except
 * production: with none set, production changes cannot be requested (`no_change_window`).
 */
export function changeWindowOpen(policy: InfraPolicy, environment: string, at: Date): boolean {
  const windows = changeWindowsFor(policy, environment)
  if (!windows.length) return environment !== 'prod'
  const { day, time } = changeClock(at)
  return windows.some((w) => w.days.includes(day) && time >= w.start && time < w.end)
}

/** The panel's instance ids and service keys (infra-control-panel CI API). */
const PanelId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'lowercase letters, digits and dashes')
const ServiceKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/)

/**
 * A level T action (§6.2): one `PUT /api/ci/instances/{instance}` on the panel that runs the instance, through the
 * CI-scoped token of its source. Exactly the body the panel takes (no `wait`, no `dryRun`: the runner sets them).
 */
export const PanelAction = z.object({
  instance: PanelId,
  templateId: z.string().trim().min(1).max(100),
  infraInstanceId: z.string().trim().max(100).nullable().default(null),
  /** Image per service; services left out keep theirs, `""` returns one to its catalog image. */
  images: z.record(ServiceKey, z.string().trim().max(300)).default({}),
  reseed: z.boolean().default(false),
  seed: z
    .object({
      service: ServiceKey,
      command: z
        .array(z.string().max(200).refine((a) => !a.startsWith('-'), 'arguments must not start with "-"'))
        .min(1)
        .max(20),
    })
    .nullable()
    .default(null),
})
export type PanelAction = z.infer<typeof PanelAction>

/** One thing the panel's dry run says it would change. */
export const PanelChange = z.object({
  field: z.string().max(60),
  service: z.string().max(80).optional(),
  from: z.unknown().optional(),
  to: z.unknown().optional(),
})
export type PanelChange = z.infer<typeof PanelChange>

/** The panel's dry-run answer, as the runner reports it (scrubbed by core). */
export const PanelDryRun = z.object({
  action: z.enum(['create', 'update', 'none']),
  changes: z.array(PanelChange).max(100).default([]),
  warnings: z.array(z.string().max(300)).max(50).default([]),
})
export type PanelDryRun = z.infer<typeof PanelDryRun>

/** An asset a plan names: kind and name, as in the inventory. */
export const PlanAssetRef = z.object({ kind: AssetKind, name: AssetName })
export type PlanAssetRef = z.infer<typeof PlanAssetRef>

/**
 * `propose_infra_change` (MCP, the plan run of an `infra-change` task): the plan the agent made. Called once or
 * again (the last one counts) before the run ends. Core refuses a plan that touches assets outside the change's
 * scope (logged), more than 20 assets, a panel action on a change as code, or a secret in any text.
 */
export const ProposeInfraChangeInput = z.object({
  runId: uuid,
  /** What will change, in a sentence (Thai first). */
  summary: z.string().trim().min(3).max(500),
  /** "สิ่งที่จะเปลี่ยน": each field from → to. */
  changes: z
    .array(z.object({ asset: AssetName, field: z.string().trim().min(1).max(80), from: z.string().max(300).nullable().default(null), to: z.string().max(300).nullable().default(null) }))
    .min(1)
    .max(50),
  /** Every asset the change touches (within the change's scope). */
  affectedAssets: z.array(PlanAssetRef).min(1).max(INFRA_CHANGE_MAX_ASSETS),
  /** The dry run the agent ran (`docker compose config`, `tofu plan`, `ansible --check`): passed, and its output. Level T adds the panel's own. */
  dryRun: z.object({ ok: z.boolean(), command: z.string().max(200).default(''), output: z.string().max(20_000).default('') }),
  expectedDowntime: z.string().trim().max(200).default(''),
  /** How to undo it: "revert MR", "restore snapshot …", a named step. */
  rollback: z.string().trim().min(3).max(2000),
  /** What verify checks (health URL answers, the new value is observed). */
  checks: z.array(z.string().trim().min(1).max(300)).max(10).default([]),
  /** The routine action it is (§6.7), if any. */
  routine: RoutineInfraAction.nullable().default(null),
  /** Level T: the panel action to run after approval. Required for a `panel` change, refused for `code`. */
  panel: PanelAction.nullable().default(null),
})
export type ProposeInfraChangeInput = z.infer<typeof ProposeInfraChangeInput>

/** The plan as stored (`infra_changes.plan`) and shown on the plan card. */
export const InfraPlan = ProposeInfraChangeInput.omit({ runId: true }).extend({
  /** The panel's dry run (level T), once the infra runner reported it. */
  panelDryRun: PanelDryRun.nullable().default(null),
})
export type InfraPlan = z.infer<typeof InfraPlan>

/** `POST /projects/:id/infra-changes`: a DEV or PM of the project asks for a change. */
export const InfraChangeRequest = z
  .object({
    goal: z.string().trim().min(3).max(4000),
    environment: InfraChangeEnvironment,
    level: InfraChangeLevel,
    /** Production: why the change is needed (D7, a written reason; the approvers read it). */
    reason: z.string().trim().max(1000).optional(),
    /** Production: approvals and the merge may happen outside the change window; needs `urgentReason`. */
    urgent: z.boolean().default(false),
    urgentReason: z.string().trim().max(1000).optional(),
    assetIds: z.array(uuid).min(1).max(INFRA_CHANGE_MAX_ASSETS),
    /** Level C: the ops or project repository to change (one the project lets agent tasks write). */
    repoId: uuid.optional(),
    /** Plan time limit; default 30 minutes, ceiling 1 hour (D15). */
    timeoutMinutes: z.number().int().min(5).max(INFRA_PLAN_MAX_TIMEOUT_MINUTES).optional(),
  })
  .refine((r) => r.level !== 'code' || !!r.repoId, { path: ['repoId'], message: 'a change as code needs the repository to change' })
  .refine((r) => r.environment !== 'prod' || r.level === 'code', { path: ['level'], message: 'production is changed as code only' })
  .refine((r) => r.environment !== 'prod' || (r.reason?.length ?? 0) >= 10, { path: ['reason'], message: 'a production change needs a written reason' })
  .refine((r) => !r.urgent || (r.urgentReason?.length ?? 0) >= 10, { path: ['urgentReason'], message: 'an urgent change says why it cannot wait' })
export type InfraChangeRequest = z.input<typeof InfraChangeRequest>

/**
 * `POST /infra-changes/:id/approve`: the plan hash the approver saw (a changed plan is refused). Production: the
 * approver acknowledges the blast radius (what the change affects, its downtime and rollback).
 */
export const InfraChangeApprove = z.object({ planHash: z.string().regex(/^[0-9a-f]{64}$/), blastRadiusAck: z.boolean().default(false) })
/** `POST /infra-changes/:id/review` (D12): a PM or an admin reviews an emergency change after the fact. */
export const InfraEmergencyReview = z.object({ note: z.string().trim().min(3).max(2000) })
/** `POST /infra-changes/:id/reject` (ไม่อนุมัติ) and `/revise` (ขอแก้ไข: a new plan with the note). */
export const InfraChangeReject = z.object({ reason: z.string().trim().max(500).default('') })
export const InfraChangeRevise = z.object({ note: z.string().trim().min(3).max(2000) })

/**
 * `POST /projects/:id/infra-changes/emergency` (D12 break-glass): people changed something directly, outside Yoda,
 * and record it afterwards. Any environment, production included; nothing runs.
 */
export const InfraEmergencyRecord = z.object({
  environment: AssetEnvironment,
  assetIds: z.array(uuid).min(1).max(INFRA_CHANGE_MAX_ASSETS),
  summary: z.string().trim().min(3).max(1000),
  reason: z.string().trim().min(3).max(1000),
  happenedAt: z.string().datetime({ offset: true }),
})
export type InfraEmergencyRecord = z.infer<typeof InfraEmergencyRecord>

export const InfraChangeApproval = z.object({
  personId: uuid.nullable(),
  name: z.string(),
  at: z.string(),
  planHash: z.string(),
  /** Auto-approved routine action (dev/preview, D8): no person. */
  auto: z.boolean(),
  /** Pre-filled from the change it rolls back (§6.1). */
  prefilled: z.boolean().default(false),
  /**
   * Did the code host take the approval (level C)? null: not asked; `skipped`: the approver asked or ran the plan;
   * `production`: never given for production (its pipeline's own protected approval decides).
   */
  codeHost: z.enum(['approved', 'failed', 'skipped', 'production']).nullable().default(null),
  /** Production: what this approval stands for (the PM, an owner of these assets, an admin) and the blast radius acknowledged. */
  as: z.object({ pm: z.boolean(), owner: z.array(uuid).max(20), admin: z.boolean() }).nullable().default(null),
  blastRadiusAck: z.boolean().default(false),
  /** Level C: the MR head commit approved (the merge must land exactly this commit). */
  commit: z.string().max(64).nullable().default(null),
})
export type InfraChangeApproval = z.infer<typeof InfraChangeApproval>

/** What the runner or the pipeline reported: apply, verify and rollback results. */
export const InfraStepResult = z.object({
  ok: z.boolean(),
  at: z.string(),
  detail: z.string().max(2000).default(''),
  checks: z.array(z.object({ name: z.string().max(200), ok: z.boolean(), detail: z.string().max(500).default('') })).max(20).default([]),
})
export type InfraStepResult = z.infer<typeof InfraStepResult>

export const InfraChangeView = z.object({
  id: uuid,
  projectId: uuid,
  projectName: z.string(),
  environment: AssetEnvironment,
  level: InfraChangeLevel.nullable(),
  state: InfraChangeState,
  reason: z.string().nullable(),
  goal: z.string(),
  origin: z.enum(['person', 'auto', 'rollback', 'emergency']),
  requestedBy: z.object({ id: uuid, name: z.string() }).nullable(),
  agentTaskId: uuid.nullable(),
  assets: z.array(z.object({ id: uuid, kind: AssetKind, name: z.string(), holdsPatientData: z.boolean() })),
  plan: InfraPlan.nullable(),
  planHash: z.string().nullable(),
  plannedAt: z.string().nullable(),
  planExpiresAt: z.string().nullable(),
  mergeRequest: z.object({ url: z.string(), iid: z.number().int(), path: z.string(), commit: z.string().nullable(), mergeCommit: z.string().nullable().optional() }).nullable(),
  approvals: z.array(InfraChangeApproval),
  /** Production: the written reason, and urgency (outside the change window). */
  requestReason: z.string().nullable(),
  urgent: z.boolean(),
  urgentReason: z.string().nullable(),
  /** Is a change window of the environment open now (always true where none is set, except production)? */
  windowOpen: z.boolean(),
  /** Emergency records (D12): the review after the fact. */
  review: z.object({ by: z.object({ id: uuid, name: z.string() }), at: z.string(), note: z.string() }).nullable(),
  apply: InfraStepResult.nullable(),
  verify: InfraStepResult.nullable(),
  rollback: InfraStepResult.nullable(),
  rollbackOf: uuid.nullable(),
  rolledBackBy: uuid.nullable(),
  step: InfraChangeStep.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** What the viewer may do on the plan card. */
  can: z.object({ approve: z.boolean(), reject: z.boolean(), cancel: z.boolean(), review: z.boolean() }),
  /**
   * What approval still needs, as text keys: `patient_data_owner`, `merge_in_code_host`; production adds
   * `prod_pm`, `prod_owner:<asset name>`, `prod_second_person`, `change_window`; emergency records `emergency_review`.
   */
  needs: z.array(z.string()),
})
export type InfraChangeView = z.infer<typeof InfraChangeView>

// ---------------------------------------------------------------------------------------------------------------
// The infra runner's side (MCP, runner kind `infra` with `infra-apply`)
// ---------------------------------------------------------------------------------------------------------------

/** `infra_claim_step`: the next step of an approved (or planned) level T change this runner may run, or none. */
export const InfraStepClaim = z.object({
  changeId: uuid,
  step: InfraChangeStep,
  /** The panel to call (from the source's settings) and the runner credentials to call it with, by name. */
  panel: z.object({ baseUrl: z.string(), ciCredential: z.string(), inventoryCredential: z.string() }),
  action: PanelAction,
  /** The dry run the approvers saw (apply refuses if the panel now answers otherwise: the base changed). */
  approvedDryRun: PanelDryRun.nullable(),
  /** What the instance was before apply (rollback restores it; null: apply created it, rollback deletes it). */
  before: z.object({ templateId: z.string(), infraInstanceId: z.string().nullable(), images: z.record(z.string(), z.string()) }).nullable(),
  /** When apply finished (verify reads the panel's audit from then). */
  appliedAt: z.string().nullable(),
})
export type InfraStepClaim = z.infer<typeof InfraStepClaim>

export const ReportInfraStepInput = z.object({
  changeId: uuid,
  step: z.enum(['dry_run', 'apply', 'rollback']),
  ok: z.boolean(),
  /** Why it failed (scrubbed by core); `base_changed` when apply's fresh dry run differs from the approved one. */
  error: z.string().max(1000).nullable().default(null),
  dryRun: PanelDryRun.nullable().default(null),
  before: InfraStepClaim.shape.before.default(null),
  /** The panel's answer: instance status and the deployment job's status. */
  status: z.string().max(40).nullable().default(null),
  jobStatus: z.string().max(40).nullable().default(null),
  /** Apply: the real call reached the panel (something may have changed: a failure is rolled back). */
  called: z.boolean().default(false),
})
export type ReportInfraStepInput = z.infer<typeof ReportInfraStepInput>

export const RecordInfraVerificationInput = z.object({
  changeId: uuid,
  ok: z.boolean(),
  checks: InfraStepResult.shape.checks,
  detail: z.string().max(2000).default(''),
})
export type RecordInfraVerificationInput = z.infer<typeof RecordInfraVerificationInput>
