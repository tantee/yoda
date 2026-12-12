import { z } from 'zod'
import { Hundredths, Level, LevelOrNone, ThresholdOperator } from './competency.js'
import { IsoDate } from './work.js'

/**
 * บุคลากรและสมรรถนะ / Staff & competency, phase 5 (docs/design/staff-management-proposal.md §6.4, §7.1, §11 row 5):
 * the annual assessment (submission snapshot, supervisor and committee review, manual scoring), exams (groups,
 * sessions, components, scores: entry only, no online exam taking, D13), the publication of results citing the
 * approving meeting, certifications and rollover, the compensation eligibility list (no amounts, D14) and the skill
 * dashboard. Every rule (scoring bands, exam weights, pass levels, policy dates, step-down, mandatory sitting) is data
 * (D10); scores come from rules and people, never from the AI (D12). Who may see and do what is decided on the
 * server (§7.1); these are the shapes.
 */

const uuid = z.string().uuid()
const CommandId = uuid
const Name = z.string().trim().min(1).max(200)
const Reason = z.string().trim().max(500)
const RequiredReason = z.string().trim().min(1).max(500)

/**
 * What an application asks for, derived on the server: `maintain` (the level already held), `upgrade` (a higher
 * level), `track_change` (a track the person holds no certification in while holding one in another), `mandatory`
 * (the rollover said this person must sit this cycle).
 */
export const ApplicationKind = z.enum(['maintain', 'upgrade', 'track_change', 'mandatory'])
export type ApplicationKind = z.infer<typeof ApplicationKind>

/**
 * submitted → returned (to the person, who submits again) or supervisor_approved → document_passed or document_failed
 * → exam (assigned to an exam group) → published; withdrawn (by the person, before the supervisor decides).
 */
export const ApplicationState = z.enum(['submitted', 'returned', 'supervisor_approved', 'document_passed', 'document_failed', 'exam', 'published', 'withdrawn'])
export type ApplicationState = z.infer<typeof ApplicationState>
/**
 * A state as shown: the person and their supervisor see `in_review` for the committee's steps (approved by the
 * supervisor, documents passed or failed, in the exam before a session is set) until a result is published (§7.1).
 */
export const ShownApplicationState = z.enum([...ApplicationState.options, 'in_review'])
export type ShownApplicationState = z.infer<typeof ShownApplicationState>

export const DecisionStage = z.enum(['submit', 'supervisor', 'committee', 'manual_score', 'exam', 'publication'])
export type DecisionStage = z.infer<typeof DecisionStage>

/** The role a decision was taken in (kept as it was, with the name). */
export const AssessmentActorRole = z.enum(['self', 'supervisor', 'committee', 'hr_admin', 'system'])
export type AssessmentActorRole = z.infer<typeof AssessmentActorRole>

export const ExamMode = z.enum(['computer', 'oral', 'pitching'])
export type ExamMode = z.infer<typeof ExamMode>

/**
 * A published outcome: `passed` (an upgrade or track change passed: the level is certified), `maintained` (a maintain
 * or mandatory sitting passed), `failed` (the exam), `document_failed` (the committee's document review), `absent`
 * (assigned to an exam and did not sit).
 */
export const ResultOutcome = z.enum(['passed', 'maintained', 'failed', 'document_failed', 'absent'])
export type ResultOutcome = z.infer<typeof ResultOutcome>

// ---- the scorer (code, not AI: D12) ----

/** A criterion's points by its evidence: the highest band whose `minEvidence` the distinct evidence count reaches. */
export const ScoreBand = z.object({ minEvidence: z.number().int().min(0).max(50), points: z.number().int().min(0).max(100) })
export type ScoreBand = z.infer<typeof ScoreBand>

export const CriterionScore = z.object({
  criterionId: uuid,
  code: z.string(),
  title: z.string(),
  manualReview: z.boolean(),
  evidenceCount: z.number().int(),
  points: z.number().int(),
  maxPoints: z.number().int(),
  /** A manual-review criterion the committee has not scored yet: 0 points, still in the denominator. */
  pendingManual: z.boolean(),
})
export type CriterionScore = z.infer<typeof CriterionScore>

export const CompetencyScore = z.object({
  competencyId: uuid,
  code: z.string(),
  title: z.string(),
  requiredLevel: z.number().int(),
  criteria: z.array(CriterionScore),
  points: z.number().int(),
  maxPoints: z.number().int(),
  /** points / maxPoints × 100, cut (never rounded up) to two decimals, for showing only: the verdict uses exact numbers. */
  percent: z.number(),
  threshold: z.object({ minPercent: z.number(), operator: ThresholdOperator }).nullable(),
  /** Null when the rubric has no criteria or no threshold for it. */
  reaches: z.boolean().nullable(),
})
export type CompetencyScore = z.infer<typeof CompetencyScore>

export const DocumentScore = z.object({
  competencies: z.array(CompetencyScore),
  /** Every competency reaches its threshold (and none is unknown). */
  passes: z.boolean(),
  pendingManual: z.number().int(),
})
export type DocumentScore = z.infer<typeof DocumentScore>

// ---- applications ----

export const ApplicationSubmit = z.object({
  portfolioId: uuid,
  commandId: CommandId,
  /** An HR admin submitting for someone (§7.1: e.g. away at the cut-off): required then. */
  reason: Reason.default(''),
})
export type ApplicationSubmit = z.infer<typeof ApplicationSubmit>

export const ApplicationWithdraw = z.object({ reason: Reason.default('') })

export const SupervisorDecide = z.object({ decision: z.enum(['approve', 'return']), reason: Reason.default(''), commandId: CommandId })
export type SupervisorDecide = z.infer<typeof SupervisorDecide>

export const ManualScoreInput = z.object({ criterionId: uuid, points: z.number().int().min(0).max(100), reason: RequiredReason, commandId: CommandId })
export type ManualScoreInput = z.infer<typeof ManualScoreInput>

export const CommitteeDecide = z.object({ decision: z.enum(['document_pass', 'document_fail']), reason: RequiredReason, commandId: CommandId })
export type CommitteeDecide = z.infer<typeof CommitteeDecide>

export const AssessmentDecision = z.object({
  id: uuid,
  stage: DecisionStage,
  decision: z.string(),
  reason: z.string(),
  actorName: z.string().nullable(),
  actorRole: AssessmentActorRole,
  createdAt: z.string(),
  /** A committee step taken by the person's supervisor of record (a dual role, §7.1): flagged for the reader. */
  alsoSupervisor: z.boolean().default(false),
})
export type AssessmentDecision = z.infer<typeof AssessmentDecision>

/** What was submitted, frozen (the snapshot's hash proves it unchanged). */
export const ApplicationEvidence = z.object({
  id: uuid,
  version: z.number().int(),
  title: z.string(),
  workDate: IsoDate,
  contentHash: z.string(),
  source: z.enum(['file', 'work_item', 'merge_request', 'knowledge', 'decision']),
  stale: z.boolean(),
  /** The AI flagged it (personal data, instructions in the text) or pages are unreadable: reviewed first. */
  flagged: z.boolean(),
  criterionIds: z.array(uuid),
})
export type ApplicationEvidence = z.infer<typeof ApplicationEvidence>

export const ApplicationSummary = z.object({
  id: uuid,
  cycleId: uuid,
  cycleLabel: z.string(),
  staffId: uuid,
  name: z.string(),
  employeeId: z.string(),
  trackId: uuid,
  trackCode: z.string(),
  trackGroup: z.string(),
  targetLevel: Level,
  kind: ApplicationKind,
  state: ShownApplicationState,
  autoSubmitted: z.boolean(),
  submittedAt: z.string(),
  /** Flagged or unreadable evidence: the committee's queue shows these first. */
  flaggedCount: z.number().int(),
  examGroupId: uuid.nullable(),
})
export type ApplicationSummary = z.infer<typeof ApplicationSummary>

export const ApplicationDetail = ApplicationSummary.extend({
  portfolioId: uuid,
  snapshotHash: z.string(),
  rubricVersionId: uuid.nullable(),
  evidence: z.array(ApplicationEvidence),
  /** The scorer over the snapshot and the committee's manual scores (reviewers only; null for the person). */
  score: DocumentScore.nullable(),
  decisions: z.array(AssessmentDecision),
  /** The reader's next step on it, as the server allows it. */
  can: z.object({ withdraw: z.boolean(), supervisor: z.boolean(), committee: z.boolean(), score: z.boolean() }),
  /** The current published result, when there is one. */
  result: z.lazy(() => PublishedResult).nullable(),
})
export type ApplicationDetail = z.infer<typeof ApplicationDetail>

// ---- exams ----

export const PassRule = z.object({ minTotal: Hundredths.pipe(z.number().min(0).max(100)), operator: ThresholdOperator })
export type PassRule = z.infer<typeof PassRule>

export const ExamComponentInput = z.object({
  name: Name,
  maxScore: Hundredths.pipe(z.number().min(0.01).max(10000)),
  /** Weights of a configuration total exactly 100. */
  weight: Hundredths.pipe(z.number().min(0.01).max(100)),
  /** Below this share of its maximum the component fails the exam whatever the total; null: no minimum. */
  minPercent: Hundredths.pipe(z.number().min(0).max(100)).nullable().default(null),
})
export type ExamComponentInput = z.infer<typeof ExamComponentInput>

export const ExamConfigInput = z.object({
  components: z.array(ExamComponentInput).min(1).max(20),
  /** The total (weighted percent) that passes, per target level: data per cycle (D10). */
  passRules: z.object({ '1': PassRule.optional(), '2': PassRule.optional(), '3': PassRule.optional(), '4': PassRule.optional() }),
  reason: Reason.default(''),
})
export type ExamConfigInput = z.infer<typeof ExamConfigInput>

export const ExamGroupInput = z.object({
  cycleId: uuid,
  trackGroup: z.string().trim().min(1).max(64),
  mode: ExamMode,
  title: Name,
})
export type ExamGroupInput = z.infer<typeof ExamGroupInput>

export const ExamSessionInput = z.object({
  startsAt: z.string().datetime({ offset: true }),
  endsAt: z.string().datetime({ offset: true }),
  place: z.string().trim().max(200).default(''),
  /** The calendar meeting of the session (invites, .ics): optional. */
  agendaId: uuid.nullable().default(null),
})
export type ExamSessionInput = z.infer<typeof ExamSessionInput>

export const ExamComponent = z.object({ id: uuid, ordinal: z.number().int(), name: z.string(), maxScore: z.number(), weight: z.number(), minPercent: z.number().nullable() })
export type ExamComponent = z.infer<typeof ExamComponent>

export const ExamConfig = z.object({
  id: uuid,
  version: z.number().int(),
  components: z.array(ExamComponent),
  passRules: ExamConfigInput.shape.passRules,
  publishedAt: z.string().nullable(),
  reason: z.string(),
})
export type ExamConfig = z.infer<typeof ExamConfig>

export const ExamSession = z.object({ id: uuid, startsAt: z.string(), endsAt: z.string(), place: z.string(), agendaId: uuid.nullable() })
export type ExamSession = z.infer<typeof ExamSession>

/** A score as entered: drafts never leave the committee's and HR admins' endpoints. */
export const ExamScoreEntry = z.object({ componentId: uuid, score: z.number().nullable(), state: z.enum(['draft', 'final']).nullable() })
export type ExamScoreEntry = z.infer<typeof ExamScoreEntry>

export const ExamCandidate = z.object({
  applicationId: uuid,
  name: z.string(),
  employeeId: z.string(),
  trackCode: z.string(),
  targetLevel: Level,
  kind: ApplicationKind,
  sessionId: uuid.nullable(),
  scores: z.array(ExamScoreEntry),
  finalized: z.boolean(),
  absent: z.boolean(),
  /** From the entered scores and the published configuration (rules, not people: D12). */
  total: z.string().nullable(),
  passes: z.boolean().nullable(),
})
export type ExamCandidate = z.infer<typeof ExamCandidate>

export const ExamGroup = z.object({
  id: uuid,
  cycleId: uuid,
  trackGroup: z.string(),
  mode: ExamMode,
  title: z.string(),
  /** The published configuration (what staff see before the exam), then a draft if one is being prepared. */
  config: ExamConfig.nullable(),
  draft: ExamConfig.nullable(),
  sessions: z.array(ExamSession),
  candidates: z.array(ExamCandidate),
  /** Applications that passed the document review in this group's tracks and wait for a group. */
  eligible: z.array(z.object({ applicationId: uuid, name: z.string(), trackCode: z.string(), targetLevel: Level })),
  canManage: z.boolean(),
})
export type ExamGroup = z.infer<typeof ExamGroup>

export const ExamScoresInput = z.object({ scores: z.array(z.object({ componentId: uuid, score: Hundredths.pipe(z.number().min(0)) })).min(1), commandId: CommandId })
export type ExamScoresInput = z.infer<typeof ExamScoresInput>

export const ExamFinalize = z.object({ absent: z.boolean().default(false), reason: Reason.default(''), commandId: CommandId })
export type ExamFinalize = z.infer<typeof ExamFinalize>

export const ExamAssign = z.object({ applicationId: uuid, sessionId: uuid.nullable().default(null) })
export type ExamAssign = z.infer<typeof ExamAssign>

// ---- publication, results, certifications ----

export const PublicationInput = z.object({
  cycleId: uuid,
  /** The committee meeting that approved the results (an agenda that has taken place). */
  agendaId: uuid,
  applicationIds: z.array(uuid).min(1).max(500),
  reason: Reason.default(''),
  commandId: CommandId,
})
export type PublicationInput = z.infer<typeof PublicationInput>

/** A correction: a new publication with a reason; corrected scores or document outcome, the outcome recomputed. */
export const CorrectionInput = z.object({
  agendaId: uuid,
  applicationId: uuid,
  reason: RequiredReason,
  /** Corrected exam scores (every component of the configuration used). */
  scores: z.array(z.object({ componentId: uuid, score: Hundredths.pipe(z.number().min(0)) })).optional(),
  /** A corrected document review outcome. */
  documentPassed: z.boolean().optional(),
  absent: z.boolean().optional(),
  commandId: CommandId,
})
export type CorrectionInput = z.infer<typeof CorrectionInput>

export const PublishedResult = z.object({
  id: uuid,
  publicationId: uuid,
  applicationId: uuid,
  outcome: ResultOutcome,
  levelAwarded: LevelOrNone.nullable(),
  examTotal: z.string().nullable(),
  meetingTitle: z.string(),
  meetingAt: z.string(),
  publishedAt: z.string(),
  /** This result corrects an earlier one (the reason is the publication's). */
  correction: z.boolean(),
  reason: z.string(),
})
export type PublishedResult = z.infer<typeof PublishedResult>

export const Publication = z.object({
  id: uuid,
  cycleId: uuid,
  agendaId: uuid,
  meetingTitle: z.string(),
  meetingAt: z.string(),
  publishedBy: z.string().nullable(),
  publishedAt: z.string(),
  reason: z.string(),
  correctsId: uuid.nullable(),
  results: z.array(PublishedResult.extend({ name: z.string(), employeeId: z.string(), trackCode: z.string() })),
})
export type Publication = z.infer<typeof Publication>

/** What can be published now: finalized exam results and failed document reviews not yet published. */
export const Publishable = z.object({
  applicationId: uuid,
  name: z.string(),
  employeeId: z.string(),
  trackCode: z.string(),
  targetLevel: Level,
  kind: ApplicationKind,
  outcome: ResultOutcome,
  levelAwarded: LevelOrNone.nullable(),
  examTotal: z.string().nullable(),
})
export type Publishable = z.infer<typeof Publishable>

// ---- rollover ----

/**
 * What the rollover does for one person, by the cycle's policy: `certified` (a result this cycle), `carried_forward`
 * (did not sit, keeps the level), `stepped_down` (failed: one level down the next year, when the policy says so),
 * `failed_kept` (failed, the policy keeps the level), `not_certified` (nothing to carry). `mandatory`: must sit next cycle.
 */
export const RolloverOutcome = z.enum(['certified', 'carried_forward', 'stepped_down', 'failed_kept', 'not_certified'])
export type RolloverOutcome = z.infer<typeof RolloverOutcome>

export const RolloverRow = z.object({
  staffId: uuid,
  name: z.string(),
  employeeId: z.string(),
  trackCode: z.string().nullable(),
  outcome: RolloverOutcome,
  fromLevel: LevelOrNone.nullable(),
  toLevel: LevelOrNone.nullable(),
  mandatory: z.boolean(),
})
export type RolloverRow = z.infer<typeof RolloverRow>

export const RolloverInput = z.object({ toCycleId: uuid, reason: RequiredReason, commandId: CommandId })
export type RolloverInput = z.infer<typeof RolloverInput>

export const Rollover = z.object({
  id: uuid.nullable(),
  fromCycleId: uuid,
  toCycleId: uuid.nullable(),
  runAt: z.string().nullable(),
  runBy: z.string().nullable(),
  reason: z.string(),
  effectiveFrom: IsoDate.nullable(),
  rows: z.array(RolloverRow),
})
export type Rollover = z.infer<typeof Rollover>

// ---- reports ----

/** Compensation eligibility (D14): who qualifies and why, and the level; never an amount. */
export const EligibilityRow = z.object({
  staffId: uuid,
  name: z.string(),
  employeeId: z.string(),
  unit: z.string().nullable(),
  trackCode: z.string(),
  level: Level,
  reason: z.enum(['passed', 'maintained']),
  publishedAt: z.string(),
  /** The certification behind the row: verified by a second HR admin, or still waiting for it (L1). */
  verification: z.enum(['verified', 'pending']),
})
export type EligibilityRow = z.infer<typeof EligibilityRow>

/** A dashboard cell: counts below five are hidden ("< 5") from everyone but HR admins (§7.4). */
export const DashboardCell = z.object({
  trackCode: z.string(),
  trackName: z.string(),
  expectedLevel: Level,
  /** Null: fewer than five (hidden). */
  people: z.number().int().nullable(),
  atExpected: z.number().int().nullable(),
  /** Counted certification statuses (current, continuing, …): null each when hidden. */
  statuses: z.record(z.string(), z.number().int().nullable()),
  hidden: z.boolean(),
})
export type DashboardCell = z.infer<typeof DashboardCell>

export const Dashboard = z.object({ cycleId: uuid, scope: z.enum(['all', 'team', 'committee']), cells: z.array(DashboardCell) })
export type Dashboard = z.infer<typeof Dashboard>

// ---- the person's own view ----

export const MyAssessment = z.object({
  cycleId: uuid.nullable(),
  /** The last day to submit (the submission phase's end, else the portfolio's). */
  submitBy: IsoDate.nullable(),
  canSubmit: z.boolean(),
  mandatory: z.boolean(),
  application: ApplicationDetail.nullable(),
  exam: z.object({ group: z.string(), mode: ExamMode, config: ExamConfig.nullable(), session: ExamSession.nullable() }).nullable(),
  results: z.array(PublishedResult),
})
export type MyAssessment = z.infer<typeof MyAssessment>
