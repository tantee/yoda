import { z } from 'zod'
import { CatalogueCode, Level, LevelOrNone } from './competency.js'
import { IsoDate } from './work.js'

/**
 * บุคลากรและสมรรถนะ / Staff & competency, phase 3 (docs/design/staff-management-proposal.md §6.3, §7.1, §9, §10):
 * supervisor planning (a basket of skills and the team's skills per track and competency), expectations per person,
 * personal goals, IDPs (AI-drafted, supervisor-edited, bound to the expectation version), certification status
 * derived from history and the policy, and the cut-over import (D19). Who may see and do what is decided on the
 * server (§7.1); these are the shapes.
 */

const uuid = z.string().uuid()
const Reason = z.string().trim().max(500)
const CommandId = uuid

// ---- team plans ----

/**
 * A supervisor's plan for one cycle: `draft` (being written, in the planning window), `submitted` (waiting for an HR
 * admin), `approved` (locked; an HR admin may reopen one person or reset the whole plan to draft).
 */
export const PlanState = z.enum(['draft', 'submitted', 'approved'])
export type PlanState = z.infer<typeof PlanState>

/** The fewest approved skills a plan chooses for each competency a track needs (RAMA FC: two). */
export const PLAN_MIN_SKILLS_DEFAULT = 2

export const PlanSkillRef = z.object({ skillId: uuid, code: z.string(), title: z.string(), seq: z.number().int().nullable() })
export type PlanSkillRef = z.infer<typeof PlanSkillRef>

/** One competency a track needs at the levels the plan expects, and the skills chosen for it. */
export const PlanRequirement = z.object({
  trackId: uuid,
  trackCode: z.string(),
  trackName: z.string(),
  competencyCode: z.string(),
  competencyTitle: z.string(),
  /** The highest level any member's expectation needs of it. */
  requiredLevel: Level,
  skills: z.array(PlanSkillRef),
  /** Has at least the minimum of chosen skills that are still approved. */
  met: z.boolean(),
})
export type PlanRequirement = z.infer<typeof PlanRequirement>

/** Where a person's current level comes from: a certification, or unknown (none, or not yet verified). */
export const LevelBasis = z.enum(['certified', 'unknown'])
export type LevelBasis = z.infer<typeof LevelBasis>

export const Expectation = z.object({
  id: uuid,
  /** Versions per person per cycle: 1, 2, … (an IDP answer for an older one is dropped). */
  seq: z.number().int(),
  trackId: uuid,
  trackCode: z.string(),
  trackName: z.string(),
  expectedLevel: Level,
  /** The certified level when it was set (null: unknown). */
  currentLevel: LevelOrNone.nullable(),
  basis: LevelBasis,
  reason: z.string(),
  setBy: z.string().nullable(),
  createdAt: z.string(),
})
export type Expectation = z.infer<typeof Expectation>

/** IDP: `pending` (no AI draft asked), `drafting`, `ready` (an AI draft is there), `failed`. */
export const IdpState = z.enum(['pending', 'drafting', 'ready', 'failed'])
export type IdpState = z.infer<typeof IdpState>

export const Idp = z.object({
  id: uuid,
  expectationSeq: z.number().int(),
  state: IdpState,
  /** The AI's draft (a proposal; it never overwrites the supervisor's text). */
  aiText: z.string(),
  /** The plan as the supervisor wrote or accepted it: what the person reads. */
  humanText: z.string(),
  /** The supervisor's text was written for an older expectation version. */
  stale: z.boolean(),
  editedBy: z.string().nullable(),
  editedAt: z.string().nullable(),
  staffComment: z.string(),
  staffCommentAt: z.string().nullable(),
  version: z.number().int(),
})
export type Idp = z.infer<typeof Idp>

export const PersonalGoal = z.object({
  trackId: uuid,
  trackCode: z.string(),
  trackName: z.string(),
  targetLevel: Level,
  note: z.string(),
  updatedAt: z.string(),
  version: z.number().int(),
})
export type PersonalGoal = z.infer<typeof PersonalGoal>

// ---- certification status (derived, never typed in: §2.1, D10) ----

/** `step_down`: the rollover after a failed sitting, one level down, when the cycle's policy says so (phase 5). */
export const CertBasis = z.enum(['exam', 'maintained', 'import', 'step_down'])
export type CertBasis = z.infer<typeof CertBasis>

/**
 * `current` (valid until `expiresOn`), `continuing` (no expiry), `renewal_due` (continuing, but a rubric version was
 * approved after it took effect and the policy renews on a major update), `expired`, `conditional` (a conditional
 * pass), `needs_reverification` (the record is now linked to who recorded or verified it: another HR admin looks again
 * before it counts), `pending_verification` (imported or entered, not yet verified by an HR admin), `not_certified`.
 */
export const CertStatus = z.enum(['current', 'continuing', 'renewal_due', 'expired', 'conditional', 'pending_verification', 'needs_reverification', 'not_certified'])
export type CertStatus = z.infer<typeof CertStatus>

export const Certification = z.object({
  id: uuid,
  trackId: uuid,
  trackCode: z.string(),
  trackName: z.string(),
  level: Level,
  effectiveFrom: IsoDate,
  expiresOn: IsoDate.nullable(),
  basis: CertBasis,
  conditional: z.boolean(),
  verified: z.boolean(),
  /** Verified by the HR admin who recorded it (an installation with a single HR admin, with a reason). */
  selfVerified: z.boolean(),
  status: CertStatus,
  createdAt: z.string(),
})
export type Certification = z.infer<typeof Certification>

/** A person's standing in one track: the certification that counts (if any) and its status. */
export const CertSummary = z.object({
  trackId: uuid.nullable(),
  trackCode: z.string().nullable(),
  level: LevelOrNone.nullable(),
  status: CertStatus,
  expiresOn: IsoDate.nullable(),
})
export type CertSummary = z.infer<typeof CertSummary>

/** Imported exam history (read-only; never a certification by itself). */
export const LegacyResult = z.object({
  id: uuid,
  trackCode: z.string().nullable(),
  requestedLevel: LevelOrNone.nullable(),
  resultLevel: LevelOrNone.nullable(),
  score: z.number().nullable(),
  examDate: IsoDate.nullable(),
  documentStatus: z.string(),
  conditional: z.boolean(),
})
export type LegacyResult = z.infer<typeof LegacyResult>

export const CertificationInput = z.object({
  staffId: uuid,
  trackId: uuid,
  level: Level,
  effectiveFrom: IsoDate,
  /** Omitted: from the policy (validity in fiscal years for the level), else continuing. */
  expiresOn: IsoDate.nullable().optional(),
  basis: z.enum(['exam', 'maintained']),
  conditional: z.boolean().default(false),
  reason: z.string().trim().min(1).max(500),
  commandId: CommandId,
})
export type CertificationInput = z.infer<typeof CertificationInput>

export const CertificationVerify = z.object({ reason: Reason.default('') })
export type CertificationVerify = z.infer<typeof CertificationVerify>

// ---- what a plan shows ----

export const PlanMember = z.object({
  staffId: uuid,
  personId: uuid.nullable(),
  name: z.string(),
  employeeId: z.string(),
  position: z.string(),
  expectation: Expectation.nullable(),
  idp: Idp.nullable(),
  goal: PersonalGoal.nullable(),
  certification: CertSummary,
  /** An HR admin reopened this person in an approved plan: the supervisor may set their expectation again. */
  reopened: z.boolean(),
  /** The supervisor (or HR admin) may set this person's expectation now. */
  editable: z.boolean(),
})
export type PlanMember = z.infer<typeof PlanMember>

export const PlanningWindow = z.object({ cycleId: uuid, label: z.string(), opensOn: IsoDate, closesOn: IsoDate })
export type PlanningWindow = z.infer<typeof PlanningWindow>

export const PlanCycle = z.object({
  id: uuid,
  label: z.string(),
  assessmentFy: z.number().int(),
  certificationFy: z.number().int(),
  /** The cycle's supervisor planning phase (null: its timeline has none). */
  planning: z.object({ opensOn: IsoDate, closesOn: IsoDate }).nullable(),
  /** The rubric version the requirements come from (null: none chosen). */
  rubricLabel: z.string().nullable(),
  releaseFrozen: z.boolean(),
})
export type PlanCycle = z.infer<typeof PlanCycle>

export const TeamPlan = z.object({
  /** Null until the supervisor first saves something. */
  id: uuid.nullable(),
  cycle: PlanCycle,
  supervisor: z.object({ staffId: uuid, name: z.string() }),
  state: PlanState,
  version: z.number().int(),
  submittedAt: z.string().nullable(),
  approvedAt: z.string().nullable(),
  approvedBy: z.string().nullable(),
  /** An HR admin approved their own plan (allowed, marked: as skills, §7.1). */
  selfApproved: z.boolean(),
  basket: z.array(PlanSkillRef),
  requirements: z.array(PlanRequirement),
  members: z.array(PlanMember),
  minSkills: z.number().int(),
  /** What still keeps the plan from being submitted: `no_expectation:<staffId>`, `skills:<trackCode>:<fcCode>`. */
  problems: z.array(z.string()),
  /** The supervisor may change the basket, skills and expectations now. */
  editable: z.boolean(),
})
export type TeamPlan = z.infer<typeof TeamPlan>

export const PlanSummary = z.object({
  id: uuid.nullable(),
  supervisor: z.object({ staffId: uuid, name: z.string() }),
  state: PlanState,
  members: z.number().int(),
  withExpectation: z.number().int(),
  complete: z.boolean(),
  submittedAt: z.string().nullable(),
  approvedAt: z.string().nullable(),
  reopened: z.number().int(),
})
export type PlanSummary = z.infer<typeof PlanSummary>

/** GET /hr/planning: the cycles one can plan or read, the window open today, and what the caller may do. */
export const PlanningContext = z.object({
  cycles: z.array(PlanCycle),
  window: PlanningWindow.nullable(),
  /** Leads people today (has a plan to write). */
  supervisor: z.boolean(),
  /** HR admin or HR viewer: reads every plan. */
  reader: z.boolean(),
  manage: z.boolean(),
  minSkills: z.number().int(),
  /** The IDP AI draft is offered now (null) or why not (as the skill draft). */
  aiBlock: z.enum(['off', 'not_configured', 'self_hosted_only', 'public_host', 'cloud_model']).nullable(),
})
export type PlanningContext = z.infer<typeof PlanningContext>

// ---- commands ----

const PlanVersion = z.object({ cycleId: uuid, version: z.number().int() })

export const PlanBasketSet = PlanVersion.extend({ skillIds: z.array(uuid).max(200) })
export type PlanBasketSet = z.infer<typeof PlanBasketSet>

export const PlanSkillsSet = PlanVersion.extend({
  trackId: uuid,
  competencyCode: CatalogueCode,
  skillIds: z
    .array(uuid)
    .max(20)
    .refine((l) => new Set(l).size === l.length, { message: 'each skill once' }),
})
export type PlanSkillsSet = z.infer<typeof PlanSkillsSet>

export const PlanSubmit = PlanVersion.extend({ commandId: CommandId })
export type PlanSubmit = z.infer<typeof PlanSubmit>

/** HR admin: approve (lock, snapshot), return (back to draft with a reason) or reset (an approved plan to draft). */
export const PlanDecide = z.object({
  decision: z.enum(['approve', 'return', 'reset']),
  version: z.number().int(),
  reason: Reason.default(''),
  commandId: CommandId,
})
export type PlanDecide = z.infer<typeof PlanDecide>

/** HR admin: reopen one person of an approved plan so their expectation can be set again. */
export const PlanReopen = z.object({ staffId: uuid, version: z.number().int(), reason: z.string().trim().min(1).max(500) })
export type PlanReopen = z.infer<typeof PlanReopen>

export const ExpectationSet = z.object({
  cycleId: uuid,
  staffId: uuid,
  trackId: uuid,
  expectedLevel: Level,
  reason: Reason.default(''),
  /** The expectation version read (0: none yet); a stale one answers 409 version_conflict. */
  seq: z.number().int().min(0),
  commandId: CommandId,
})
export type ExpectationSet = z.infer<typeof ExpectationSet>

export const GoalSet = z.object({
  cycleId: uuid,
  trackId: uuid,
  targetLevel: Level,
  note: z.string().trim().max(1000).default(''),
  /** The goal version read (0: none yet). */
  version: z.number().int().min(0),
})
export type GoalSet = z.infer<typeof GoalSet>

export const IdpSave = z.object({ humanText: z.string().trim().max(4000), version: z.number().int() })
export type IdpSave = z.infer<typeof IdpSave>

export const IdpComment = z.object({ comment: z.string().trim().max(1000), version: z.number().int() })
export type IdpComment = z.infer<typeof IdpComment>

/** What an IDP AI draft request answers: the IDP, and `dropped` when the expectation changed meanwhile. */
export const IdpAiResult = z.object({ idp: Idp, outcome: z.enum(['ready', 'dropped', 'failed']) })
export type IdpAiResult = z.infer<typeof IdpAiResult>

// ---- สมรรถนะของฉัน ----

export const MyCompetency = z.object({
  cycles: z.array(PlanCycle),
  cycle: PlanCycle.nullable(),
  expectation: Expectation.nullable(),
  idp: Idp.nullable(),
  goal: PersonalGoal.nullable(),
  /** My standing in the expectation's track (else my latest certification's). */
  certification: CertSummary,
  certifications: z.array(Certification),
  legacyResults: z.array(LegacyResult),
  /** The skills my supervisor's plan chose for the competencies my expected track and level need. */
  skills: z.array(z.object({ competencyCode: z.string(), competencyTitle: z.string(), skills: z.array(PlanSkillRef) })),
  /** Whether my supervisor's plan is approved. */
  planApproved: z.boolean(),
  /** Days until the cycle's portfolio phase closes (null: none). */
  portfolioClosesOn: IsoDate.nullable(),
})
export type MyCompetency = z.infer<typeof MyCompetency>

export const CareerTrackOption = z.object({ id: uuid, code: z.string(), nameTh: z.string(), maxLevel: Level, groupCode: z.string().default('') })
export type CareerTrackOption = z.infer<typeof CareerTrackOption>

// ---- the cut-over import (§10, D19): a generic staff bundle, after the staff CSV and the catalogue ----

export const CUTOVER_FORMAT = 'yoda-staff-bundle'
export const CUTOVER_SECTIONS = ['plans', 'expectations', 'idps', 'certifications', 'legacyResults'] as const
export type CutoverSection = (typeof CUTOVER_SECTIONS)[number]
export const CUTOVER_MAX_ROWS = 5000

const SourceRef = z.string().trim().min(1).max(200)
const EmployeeRef = z.string().trim().regex(/^[A-Za-z0-9._-]{1,32}$/)

export const CutoverPlan = z.object({
  sourceRef: SourceRef,
  cycleLabel: z.string().trim().min(1).max(200),
  supervisorEmployeeId: EmployeeRef,
  state: z.enum(['draft', 'approved']).default('draft'),
  /** Skills by their approved title (or an alias) in Yoda's registry. */
  basket: z.array(z.string().trim().min(1).max(200)).max(200).default([]),
  skills: z.array(z.object({ trackCode: CatalogueCode, competencyCode: CatalogueCode, skillTitle: z.string().trim().min(1).max(200) })).max(2000).default([]),
})
export type CutoverPlan = z.infer<typeof CutoverPlan>

export const CutoverExpectation = z.object({
  sourceRef: SourceRef,
  cycleLabel: z.string().trim().min(1).max(200),
  employeeId: EmployeeRef,
  trackCode: CatalogueCode,
  expectedLevel: Level,
  reason: z.string().trim().max(500).default(''),
})
export type CutoverExpectation = z.infer<typeof CutoverExpectation>

export const CutoverIdp = z.object({ sourceRef: SourceRef, expectationRef: SourceRef, text: z.string().trim().min(1).max(4000) })
export type CutoverIdp = z.infer<typeof CutoverIdp>

export const CutoverCertification = z.object({
  sourceRef: SourceRef,
  employeeId: EmployeeRef,
  trackCode: CatalogueCode,
  level: Level,
  effectiveFrom: IsoDate,
  /** Null: continuing; omitted: from the policy. */
  expiresOn: IsoDate.nullable().optional(),
  conditional: z.boolean().default(false),
})
export type CutoverCertification = z.infer<typeof CutoverCertification>

export const CutoverLegacyResult = z.object({
  sourceRef: SourceRef,
  employeeId: EmployeeRef,
  trackCode: CatalogueCode.nullable().default(null),
  requestedLevel: LevelOrNone.nullable().default(null),
  resultLevel: LevelOrNone.nullable().default(null),
  score: z.number().min(0).max(1000).nullable().default(null),
  examDate: IsoDate.nullable().default(null),
  documentStatus: z.string().trim().max(100).default(''),
  conditional: z.boolean().default(false),
})
export type CutoverLegacyResult = z.infer<typeof CutoverLegacyResult>

export const CutoverRequest = z.object({ bundle: z.unknown(), dryRun: z.boolean(), commandId: uuid.optional() })
export type CutoverRequest = z.infer<typeof CutoverRequest>

const CutoverCounts = z.object({ create: z.number().int(), unchanged: z.number().int(), conflict: z.number().int(), error: z.number().int() })

export const CutoverResult = z.object({
  dryRun: z.boolean(),
  applied: z.boolean(),
  counts: z.object({ plans: CutoverCounts, expectations: CutoverCounts, idps: CutoverCounts, certifications: CutoverCounts, legacyResults: CutoverCounts }),
  /** Rows refused (`invalid`, `unknown_employee`, `unknown_track`, `unknown_cycle`, `unknown_skill`, …). */
  errors: z.array(z.object({ section: z.enum(CUTOVER_SECTIONS), index: z.number().int(), code: z.string(), value: z.string().optional() })),
  /** Rows left alone because Yoda already holds something else for them (never overwritten). */
  conflicts: z.array(z.object({ section: z.enum(CUTOVER_SECTIONS), index: z.number().int(), code: z.string() })),
  /** People the bundle names: with a Yoda account linked, and records not linked to an account yet. */
  people: z.object({ named: z.number().int(), linked: z.number().int(), notLinked: z.number().int() }),
  fileError: z.string().nullable(),
  bundleHash: z.string().nullable(),
})
export type CutoverResult = z.infer<typeof CutoverResult>
