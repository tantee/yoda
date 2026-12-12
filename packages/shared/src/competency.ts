import { z } from 'zod'
import { IsoDate } from './work.js'

/**
 * A rule or score value stored in hundredths (`numeric(…, 2)`): more than two decimals is refused, never rounded
 * (1.77.0, L3), so what is stored is exactly what was entered.
 */
export const Hundredths = z
  .number()
  .finite()
  .refine((n) => Math.abs(Math.round(n * 100) - n * 100) < 1e-6, { message: 'too_many_decimals' })

/**
 * บุคลากรและสมรรถนะ / Staff & competency, phase 2: the competency catalogue, the skill registry, cycles and skill
 * releases (docs/design/staff-management-proposal.md §6.2, §7, §9). The catalogue is the organisation's own data
 * (D11): nothing of it ships with Yoda; it is imported or entered by HR admins. Who may see and do what is decided on
 * the server (§7.1); these are the shapes.
 */

const uuid = z.string().uuid()
const Name = z.string().trim().min(1).max(200)
const ShortText = z.string().trim().max(200)
const LongText = z.string().trim().max(2000)
const Reason = z.string().trim().max(500)

/** A catalogue code as the organisation writes it (competencies, tracks, criteria, track groups). */
export const CatalogueCode = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9._-]{1,32}$/, 'code: 1–32 letters, digits, ".", "_" or "-"')

/** Competency levels: 0 none, 1 Basic, 2 Intermediate, 3 Advanced, 4 Expert. */
export const LEVELS = [1, 2, 3, 4] as const
export const Level = z.number().int().min(1).max(4)
export const LevelOrNone = z.number().int().min(0).max(4)

// ---- catalogue: competencies and career tracks ----

export const Competency = z.object({
  id: uuid,
  code: z.string(),
  titleTh: z.string(),
  titleEn: z.string(),
  description: z.string(),
  active: z.boolean(),
})
export type Competency = z.infer<typeof Competency>

export const CompetencyInput = z.object({
  code: CatalogueCode,
  titleTh: Name,
  titleEn: ShortText.default(''),
  description: LongText.default(''),
  active: z.boolean().default(true),
})
export type CompetencyInput = z.infer<typeof CompetencyInput>

export const CompetencyPatch = CompetencyInput.omit({ code: true }).partial()
export type CompetencyPatch = z.infer<typeof CompetencyPatch>

export const CareerTrack = z.object({
  id: uuid,
  code: z.string(),
  nameTh: z.string(),
  nameEn: z.string(),
  /** Tracks in one group share a committee (phase 3 onwards). */
  groupCode: z.string(),
  maxLevel: Level,
  active: z.boolean(),
})
export type CareerTrack = z.infer<typeof CareerTrack>

export const CareerTrackInput = z.object({
  code: CatalogueCode,
  nameTh: Name,
  nameEn: ShortText.default(''),
  groupCode: z.union([CatalogueCode, z.literal('')]).default(''),
  maxLevel: Level.default(4),
  active: z.boolean().default(true),
})
export type CareerTrackInput = z.infer<typeof CareerTrackInput>

export const CareerTrackPatch = CareerTrackInput.omit({ code: true }).partial()
export type CareerTrackPatch = z.infer<typeof CareerTrackPatch>

// ---- rubric versions (immutable once approved) ----

export const RubricState = z.enum(['draft', 'approved', 'retired'])
export type RubricState = z.infer<typeof RubricState>

/** Which level of a competency a track needs at one of its career levels. */
export const TrackRequirement = z.object({
  trackCode: CatalogueCode,
  competencyCode: CatalogueCode,
  careerLevel: Level,
  requiredLevel: LevelOrNone,
})
export type TrackRequirement = z.infer<typeof TrackRequirement>

/** A document criterion; `rule` is data for the deterministic scorer (phase 4), kept as given. */
export const RubricCriterion = z.object({
  competencyCode: CatalogueCode,
  variant: z.string().trim().max(64).default(''),
  level: Level,
  code: CatalogueCode,
  title: z.string().trim().min(1).max(1000),
  manualReview: z.boolean().default(false),
  rule: z.record(z.string(), z.unknown()).default({}),
})
export type RubricCriterion = z.infer<typeof RubricCriterion>

export const ThresholdOperator = z.enum(['>', '>='])
export type ThresholdOperator = z.infer<typeof ThresholdOperator>

export const RubricThreshold = z.object({
  competencyCode: CatalogueCode,
  variant: z.string().trim().max(64).default(''),
  level: Level,
  minPercent: Hundredths.pipe(z.number().min(0).max(100)),
  operator: ThresholdOperator.default('>='),
})
export type RubricThreshold = z.infer<typeof RubricThreshold>

export const RubricInput = z.object({
  label: Name,
  requirements: z.array(TrackRequirement).max(5000).default([]),
  criteria: z.array(RubricCriterion).max(5000).default([]),
  thresholds: z.array(RubricThreshold).max(5000).default([]),
})
export type RubricInput = z.infer<typeof RubricInput>

export const RubricVersion = z.object({
  id: uuid,
  label: z.string(),
  state: RubricState,
  approvedBy: z.string().nullable(),
  approvedAt: z.string().nullable(),
  /** sha256 of the canonical content: two imports of the same file give the same hash. */
  sourceHash: z.string(),
  createdAt: z.string(),
  counts: z.object({ requirements: z.number().int(), criteria: z.number().int(), thresholds: z.number().int() }),
})
export type RubricVersion = z.infer<typeof RubricVersion>

export const RubricDetail = RubricVersion.extend({
  requirements: z.array(TrackRequirement),
  criteria: z.array(RubricCriterion),
  thresholds: z.array(RubricThreshold),
})
export type RubricDetail = z.infer<typeof RubricDetail>

export const RubricStateChange = z.object({ state: z.enum(['approved', 'retired']), reason: Reason.default('') })
export type RubricStateChange = z.infer<typeof RubricStateChange>

// ---- certification policies (versioned, D10) ----

/** Years a certification at a level stays valid; null: it continues (until a major update or a level change). */
const Validity = z.number().int().min(1).max(10).nullable()

export const CertPolicyRules = z.object({
  validityYears: z.object({ '1': Validity, '2': Validity, '3': Validity, '4': Validity }),
  /** A continuing certification needs renewing after a major update of the catalogue. */
  renewOnMajorUpdate: z.boolean(),
  /** A fail drops the certified level by one the next year. */
  failStepDown: z.boolean(),
  /** People who did not sit this year must sit the next. */
  mandatorySitting: z.boolean(),
  /**
   * Phase 4: evidence whose work date is more than this many months before the cycle's portfolio cut-off is stale
   * (shown, not counted). Absent or null: evidence goes stale only on its own `staleAfter` date.
   */
  evidenceMaxAgeMonths: z.number().int().min(1).max(120).nullable().optional(),
  note: LongText.default(''),
})
export type CertPolicyRules = z.infer<typeof CertPolicyRules>

export const CertPolicyInput = z.object({ label: Name, rules: CertPolicyRules })
export type CertPolicyInput = z.infer<typeof CertPolicyInput>

export const CertPolicy = z.object({
  id: uuid,
  version: z.number().int(),
  label: z.string(),
  rules: CertPolicyRules,
  createdBy: z.string().nullable(),
  createdAt: z.string(),
})
export type CertPolicy = z.infer<typeof CertPolicy>

// ---- the skill registry ----

export const SkillKind = z.enum(['hard', 'soft'])
export type SkillKind = z.infer<typeof SkillKind>

export const SkillOrigin = z.enum(['human', 'ai', 'import'])
export type SkillOrigin = z.infer<typeof SkillOrigin>

/**
 * A skill's state, derived from its decisions: `draft` (no approved revision yet: new or imported, "proposed"),
 * `approved` (an approved revision is current; a newer draft may wait), `obsolete`, `merged` (into another skill),
 * `cancelled` (its only draft was cancelled).
 */
export const SkillState = z.enum(['draft', 'approved', 'obsolete', 'merged', 'cancelled'])
export type SkillState = z.infer<typeof SkillState>

/** `reopen` (HR admins): a cancelled new skill's last draft waits for a decision again. */
export const SkillDecisionKind = z.enum(['approve', 'obsolete', 'cancel_draft', 'merge', 'reopen'])
export type SkillDecisionKind = z.infer<typeof SkillDecisionKind>

/** The role a decision was taken in (kept as it was at the time). */
export const SkillActorRole = z.enum(['hr_admin', 'supervisor'])
export type SkillActorRole = z.infer<typeof SkillActorRole>

export const FcLink = z.object({ code: CatalogueCode, rationale: z.string().trim().max(500).default('') })
export type FcLink = z.infer<typeof FcLink>

export const SkillLevel = z.object({
  level: Level,
  expectation: z.string().trim().max(1000),
  evidence: z.array(z.string().trim().min(1).max(300)).max(10).default([]),
})
export type SkillLevel = z.infer<typeof SkillLevel>

/** What a revision says: the text people approve. */
export const SkillContent = z.object({
  kind: SkillKind,
  title: Name,
  description: LongText.default(''),
  fcLinks: z
    .array(FcLink)
    .max(20)
    .default([])
    .refine((l) => new Set(l.map((x) => x.code)).size === l.length, { message: 'each competency once' }),
  levels: z
    .array(SkillLevel)
    .max(4)
    .default([])
    .refine((l) => new Set(l.map((x) => x.level)).size === l.length, { message: 'each level once' }),
})
export type SkillContent = z.infer<typeof SkillContent>

export const SkillRevision = z.object({
  id: uuid,
  seq: z.number().int(),
  kind: SkillKind,
  title: z.string(),
  description: z.string(),
  fcLinks: z.array(FcLink),
  levels: z.array(SkillLevel),
  origin: SkillOrigin,
  reason: z.string(),
  contentHash: z.string(),
  createdBy: z.string().nullable(),
  createdAt: z.string(),
})
export type SkillRevision = z.infer<typeof SkillRevision>

export const SkillDecision = z.object({
  id: uuid,
  decision: SkillDecisionKind,
  revisionSeq: z.number().int().nullable(),
  reason: z.string(),
  actorName: z.string().nullable(),
  actorRole: SkillActorRole,
  mergedInto: z.string().nullable(),
  /** An HR admin approved their own draft (allowed for HR admins only, and marked). */
  selfApproved: z.boolean().default(false),
  createdAt: z.string(),
})
export type SkillDecision = z.infer<typeof SkillDecision>

export const SkillSummary = z.object({
  id: uuid,
  code: z.string(),
  /** The current approved title, else the draft's. */
  title: z.string(),
  kind: SkillKind,
  fcCodes: z.array(z.string()),
  /** Earlier names (merged skills, renamed revisions), searchable. */
  aliases: z.array(z.string()),
  state: SkillState,
  currentSeq: z.number().int().nullable(),
  /** A draft revision waiting for a decision (readers and supervisors only; null for everyone else). */
  draftSeq: z.number().int().nullable(),
  draftOrigin: SkillOrigin.nullable(),
  mergedInto: z.object({ id: uuid, code: z.string(), title: z.string() }).nullable(),
  updatedAt: z.string(),
  /** Compare-and-swap for revisions and decisions. */
  version: z.number().int(),
})
export type SkillSummary = z.infer<typeof SkillSummary>

export const SkillDetail = SkillSummary.extend({
  current: SkillRevision.nullable(),
  draft: SkillRevision.nullable(),
  /** Every revision, newest first (empty for staff who may read approved skills only). */
  revisions: z.array(SkillRevision),
  decisions: z.array(SkillDecision),
  /** The skill's draft was written by the caller (a supervisor cannot approve their own draft). */
  ownDraft: z.boolean(),
})
export type SkillDetail = z.infer<typeof SkillDetail>

/** A command's receipt: repeating it with the same id returns the first answer (double submit, retries). */
const CommandId = uuid

export const SkillCreate = SkillContent.extend({
  reason: Reason.default(''),
  /** The receipt of the AI draft this content came from (marks the revision as AI-drafted). */
  aiReceiptId: uuid.optional(),
  commandId: CommandId,
})
export type SkillCreate = z.infer<typeof SkillCreate>

export const SkillRevise = SkillContent.extend({
  /** The skill version read; a stale one answers 409 version_conflict. */
  version: z.number().int(),
  reason: Reason.default(''),
  aiReceiptId: uuid.optional(),
  commandId: CommandId,
})
export type SkillRevise = z.infer<typeof SkillRevise>

export const SkillDecide = z.object({
  decision: z.enum(['approve', 'obsolete', 'cancel_draft', 'reopen']),
  version: z.number().int(),
  reason: Reason.default(''),
  commandId: CommandId,
})
export type SkillDecide = z.infer<typeof SkillDecide>

/** Merge this skill into a survivor the person chose: its title and aliases become the survivor's aliases. */
export const SkillMerge = z.object({
  intoId: uuid,
  version: z.number().int(),
  reason: z.string().trim().min(1).max(500),
  commandId: CommandId,
})
export type SkillMerge = z.infer<typeof SkillMerge>

/** What a registry command answers (and answers again when repeated with the same command id). */
export const SkillReceipt = z.object({
  skillId: uuid,
  code: z.string(),
  state: SkillState,
  version: z.number().int(),
  revisionId: uuid.nullable(),
  decisionId: uuid.nullable(),
})
export type SkillReceipt = z.infer<typeof SkillReceipt>

export const SkillListQuery = z.object({
  q: z.string().trim().max(200).optional(),
  state: SkillState.optional(),
  fc: CatalogueCode.optional(),
})
export type SkillListQuery = z.infer<typeof SkillListQuery>

export const DuplicateVerdict = z.enum(['same', 'overlapping', 'different'])
export type DuplicateVerdict = z.infer<typeof DuplicateVerdict>

export const SimilarSkill = z.object({
  id: uuid,
  code: z.string(),
  title: z.string(),
  state: SkillState,
  /** Trigram word similarity, 0–1. */
  similarity: z.number(),
  verdict: DuplicateVerdict.nullable(),
  verdictReason: z.string().nullable(),
})
export type SimilarSkill = z.infer<typeof SimilarSkill>

export const DuplicateCheckRequest = z.object({
  title: Name,
  description: LongText.default(''),
  /** Ask the AI to compare the candidates too (when HR AI is on). */
  ai: z.boolean().default(false),
  /** Leave this skill out (checking a revision of it). */
  excludeId: uuid.optional(),
})
export type DuplicateCheckRequest = z.infer<typeof DuplicateCheckRequest>

/** `ai`: what happened to the AI comparison: not asked, HR AI off / unavailable, done, failed. */
export const DuplicateCheckResult = z.object({
  candidates: z.array(SimilarSkill),
  ai: z.enum(['not_asked', 'off', 'unavailable', 'done', 'failed']),
})
export type DuplicateCheckResult = z.infer<typeof DuplicateCheckResult>

export const SkillAiDraftRequest = z.object({
  title: Name,
  kind: SkillKind.optional(),
  /** Track context: its name and the competencies it needs (no person). */
  trackId: uuid.optional(),
})
export type SkillAiDraftRequest = z.infer<typeof SkillAiDraftRequest>

/** An AI draft: a proposal only; it becomes a draft revision when the person saves it (and an approver approves). */
export const SkillAiDraft = z.object({
  receiptId: uuid,
  content: SkillContent,
  model: z.string(),
  /** Competency codes the model returned that were not in the allow-list it was given (dropped). */
  dropped: z.array(z.string()),
})
export type SkillAiDraft = z.infer<typeof SkillAiDraft>

// ---- cycles and their phase timeline ----

/** The ten phases of a cycle (§2.1), in order. */
export const CYCLE_PHASES = [
  'skill_revision',
  'supervisor_planning',
  'portfolio',
  'submission',
  'supervisor_review',
  'committee_review',
  'exam_registration',
  'exam_sessions',
  'results',
  'certification_effective',
] as const
export const CyclePhaseKind = z.enum(CYCLE_PHASES)
export type CyclePhaseKind = z.infer<typeof CyclePhaseKind>

export const CycleState = z.enum(['draft', 'published', 'active', 'closed', 'archived'])
export type CycleState = z.infer<typeof CycleState>

/** The moves a cycle may make (an HR admin, with a reason): published by publishing its first timeline. */
export const CYCLE_MOVES: Record<CycleState, CycleState[]> = {
  draft: [],
  published: ['active'],
  active: ['closed'],
  closed: ['archived', 'active'],
  archived: [],
}

/** A phase's window: Asia/Bangkok dates, both days included. */
export const CyclePhase = z
  .object({ phase: CyclePhaseKind, opensOn: IsoDate, closesOn: IsoDate })
  .refine((p) => p.opensOn <= p.closesOn, { message: 'opens after it closes', path: ['closesOn'] })
export type CyclePhase = z.infer<typeof CyclePhase>

/** A fiscal year, Common Era (the portal shows Buddhist-era years). */
export const FiscalYear = z.number().int().min(2000).max(2200)

export const CycleInput = z.object({
  label: Name,
  assessmentFy: FiscalYear,
  certificationFy: FiscalYear,
  policyId: uuid.nullable().default(null),
  rubricVersionId: uuid.nullable().default(null),
})
export type CycleInput = z.infer<typeof CycleInput>

export const CyclePatch = z.object({
  version: z.number().int(),
  label: Name.optional(),
  policyId: uuid.nullable().optional(),
  rubricVersionId: uuid.nullable().optional(),
  state: CycleState.optional(),
  reason: Reason.default(''),
})
export type CyclePatch = z.infer<typeof CyclePatch>

/** Publish the timeline: the first publish makes the cycle published; each later one needs a reason. */
export const TimelinePublish = z.object({
  version: z.number().int(),
  phases: z
    .array(CyclePhase)
    .min(1)
    .max(CYCLE_PHASES.length)
    .refine((l) => new Set(l.map((p) => p.phase)).size === l.length, { message: 'each phase once' }),
  reason: Reason.default(''),
})
export type TimelinePublish = z.infer<typeof TimelinePublish>

export const Cycle = z.object({
  id: uuid,
  label: z.string(),
  assessmentFy: z.number().int(),
  certificationFy: z.number().int(),
  state: CycleState,
  policy: z.object({ id: uuid, version: z.number().int(), label: z.string() }).nullable(),
  rubric: z.object({ id: uuid, label: z.string(), state: RubricState }).nullable(),
  /** The published timeline (0: none yet). */
  timelineRevision: z.number().int(),
  phases: z.array(CyclePhase),
  releaseId: uuid.nullable(),
  version: z.number().int(),
  createdAt: z.string(),
})
export type Cycle = z.infer<typeof Cycle>

export const TimelineRevision = z.object({
  revision: z.number().int(),
  publishedBy: z.string().nullable(),
  publishedAt: z.string(),
  reason: z.string(),
  phases: z.array(CyclePhase),
})
export type TimelineRevision = z.infer<typeof TimelineRevision>

export const CycleDetail = Cycle.extend({ revisions: z.array(TimelineRevision) })
export type CycleDetail = z.infer<typeof CycleDetail>

// ---- skill releases (frozen per cycle, immutable) ----

export const ReleaseChange = z.enum(['new', 'updated', 'unchanged'])
export type ReleaseChange = z.infer<typeof ReleaseChange>

export const SkillReleaseInfo = z.object({
  id: uuid,
  cycleId: uuid,
  cycleLabel: z.string(),
  frozenAt: z.string(),
  frozenBy: z.string().nullable(),
  count: z.number().int(),
  previous: z.object({ id: uuid, cycleLabel: z.string() }).nullable(),
})
export type SkillReleaseInfo = z.infer<typeof SkillReleaseInfo>

export const SkillReleaseItem = z.object({
  skillId: uuid,
  code: z.string(),
  title: z.string(),
  seq: z.number().int(),
  change: ReleaseChange,
  previousSeq: z.number().int().nullable(),
})
export type SkillReleaseItem = z.infer<typeof SkillReleaseItem>

export const SkillReleaseObsolete = z.object({
  skillId: uuid,
  code: z.string(),
  title: z.string(),
  previousSeq: z.number().int(),
  mergedInto: z.string().nullable(),
})
export type SkillReleaseObsolete = z.infer<typeof SkillReleaseObsolete>

export const SkillReleaseDetail = SkillReleaseInfo.extend({
  items: z.array(SkillReleaseItem),
  obsolete: z.array(SkillReleaseObsolete),
  counts: z.object({ new: z.number().int(), updated: z.number().int(), unchanged: z.number().int(), obsolete: z.number().int() }),
})
export type SkillReleaseDetail = z.infer<typeof SkillReleaseDetail>

export const ReleaseFreeze = z.object({ commandId: uuid, reason: Reason.default('') })
export type ReleaseFreeze = z.infer<typeof ReleaseFreeze>

// ---- what the registry pages need to know about the caller ----

/** HR AI (§7.3): the department switch and which models may read HR text (D7). */
export const HrAiModel = z.enum(['self_hosted', 'department'])
export type HrAiModel = z.infer<typeof HrAiModel>

/** A host an admin allows as self-hosted (a compose service name, an internal DNS name): no scheme, port or path. */
export const HrAiHost = z
  .string()
  .trim()
  .toLowerCase()
  .min(1)
  .max(253)
  .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/, 'a host name, no scheme, port or path')
export const HR_AI_HOSTS_MAX = 20

export const HrAiSettings = z.object({
  enabled: z.boolean(),
  model: HrAiModel,
  /** Hosts that count as self-hosted besides loopback and private addresses. */
  hosts: z.array(HrAiHost).max(HR_AI_HOSTS_MAX).default([]),
})
export type HrAiSettings = z.infer<typeof HrAiSettings>

/**
 * Why the draft model is not self-hosted for HR AI (D7): its provider type is a cloud service, its base URL's host is
 * neither loopback, private nor allowed, or the model is an Ollama cloud model (`…:cloud`, `…-cloud`).
 */
export const HrAiEndpointProblem = z.enum(['cloud_provider', 'public_host', 'cloud_model'])
export type HrAiEndpointProblem = z.infer<typeof HrAiEndpointProblem>

/** GET /admin/hr-ai (Yoda admins): the settings and where the draft model runs today. */
export const HrAiState = HrAiSettings.extend({
  draftModel: z.string().nullable(),
  /** The draft provider's host (from its base URL, or the service's own), for the admin to check. */
  draftHost: z.string().nullable(),
  draftSelfHosted: z.boolean(),
  draftProblem: HrAiEndpointProblem.nullable(),
})
export type HrAiState = z.infer<typeof HrAiState>

/**
 * Why an HR AI button is not offered: switched off, no model, or the draft model is not self-hosted while
 * self-hosted is required (`self_hosted_only`: a cloud provider type, `public_host`, `cloud_model`).
 */
export const HrAiBlock = z.enum(['off', 'not_configured', 'self_hosted_only', 'public_host', 'cloud_model'])
export type HrAiBlock = z.infer<typeof HrAiBlock>

export const SkillWindow = z.object({ cycleId: uuid, label: z.string(), opensOn: IsoDate, closesOn: IsoDate })
export type SkillWindow = z.infer<typeof SkillWindow>

export const CompetencyContext = z.object({
  /** HR admin: everything. */
  manage: z.boolean(),
  /** HR admin or HR viewer: drafts, history and the catalogue's drafts. */
  reader: z.boolean(),
  /** Sees skill drafts and history: an HR reader or a supervisor. */
  seesDrafts: z.boolean(),
  /** Add and revise skills now (HR admin; a supervisor while the skill revision window is open). */
  canDraft: z.boolean(),
  /** Approve and cancel drafts now (same as canDraft; never one's own draft unless HR admin). */
  canDecide: z.boolean(),
  /** The open skill revision window, if any. */
  window: SkillWindow.nullable(),
  /** HR AI offered to this person now (null) or why not. */
  aiBlock: HrAiBlock.nullable(),
})
export type CompetencyContext = z.infer<typeof CompetencyContext>

// ---- catalogue import (JSON, D11) ----

export const CatalogueSkill = SkillContent.extend({
  /** An existing skill's code to revise; omitted: a new skill. */
  code: z.string().trim().max(32).optional(),
  aliases: z.array(Name).max(20).default([]),
})
export type CatalogueSkill = z.infer<typeof CatalogueSkill>

export const CATALOGUE_SECTIONS = ['competencies', 'tracks', 'rubric', 'policy', 'skills'] as const
export type CatalogueSection = (typeof CATALOGUE_SECTIONS)[number]

export const CatalogueImportRequest = z.object({
  /** The bundle as parsed JSON: checked section by section so one bad row is reported, not the whole file. */
  bundle: z.unknown(),
  dryRun: z.boolean(),
  commandId: uuid.optional(),
})
export type CatalogueImportRequest = z.infer<typeof CatalogueImportRequest>

const SectionCounts = z.object({ create: z.number().int(), update: z.number().int(), unchanged: z.number().int(), error: z.number().int() })

export const CatalogueImportResult = z.object({
  dryRun: z.boolean(),
  applied: z.boolean(),
  counts: z.object({ competencies: SectionCounts, tracks: SectionCounts, rubric: SectionCounts, policy: SectionCounts, skills: SectionCounts }),
  errors: z.array(z.object({ section: z.enum(CATALOGUE_SECTIONS), index: z.number().int(), code: z.string(), value: z.string().optional() })),
  /** A file-level problem (`not_an_object`, `empty`, `too_large`), else null. */
  fileError: z.string().nullable(),
})
export type CatalogueImportResult = z.infer<typeof CatalogueImportResult>

/** Most rows of one section one import takes. */
export const CATALOGUE_IMPORT_MAX_ROWS = 5000
