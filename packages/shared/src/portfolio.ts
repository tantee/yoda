import { z } from 'zod'
import { Level } from './competency.js'
import { IsoDate } from './work.js'

/**
 * บุคลากรและสมรรถนะ / Staff & competency, phase 4 (docs/design/staff-management-proposal.md §6.4, §7.1, §8, §9):
 * portfolios, evidence (an uploaded file or a link to the person's own work in Yoda), links to rubric criteria and
 * skills, the AI reading of a document (suggestions only: the person confirms; no AI scores, D12), the coverage
 * checklist computed in code from the rubric version's rules, stale evidence and the countdown to the cut-off. Who
 * may see and do what is decided on the server (§7.1); these are the shapes.
 */

const uuid = z.string().uuid()
const Title = z.string().trim().min(1).max(200)
const Explanation = z.string().trim().max(2000)
const Reason = z.string().trim().max(500)

/** `open` (collecting evidence); `submitted` and `withdrawn` arrive with phase 5; `closed` (another track opened). */
export const PortfolioState = z.enum(['open', 'submitted', 'withdrawn', 'closed'])
export type PortfolioState = z.infer<typeof PortfolioState>

/** The person's part in the work the evidence shows. */
export const EvidenceOwnerRole = z.enum(['lead', 'member', 'reviewer', 'other'])
export type EvidenceOwnerRole = z.infer<typeof EvidenceOwnerRole>

/** Yoda work that can be evidence (linked, never copied): a delivered work item, a merged MR, knowledge, a decision. */
export const YodaRefKind = z.enum(['work_item', 'merge_request', 'knowledge', 'decision'])
export type YodaRefKind = z.infer<typeof YodaRefKind>

export const AnalysisState = z.enum(['running', 'proposed', 'unreadable', 'failed'])
export type AnalysisState = z.infer<typeof AnalysisState>

export const Confidence = z.enum(['low', 'medium', 'high'])
export type Confidence = z.infer<typeof Confidence>

/** Why the AI does not read a piece of evidence (§7.3). */
export const EvidenceAiBlock = z.enum(['file_no_ai', 'portfolio_no_ai', 'project_no_ai', 'hr_ai_off', 'not_readable', 'removed'])
export type EvidenceAiBlock = z.infer<typeof EvidenceAiBlock>

// ---- inputs ----

/** Open (or retarget) my portfolio for a cycle. Another track closes the open one (kept) and opens a new one. */
export const PortfolioOpen = z.object({ cycleId: uuid, trackId: uuid, targetLevel: Level })
export type PortfolioOpen = z.infer<typeof PortfolioOpen>

/** "Do not use AI on my portfolio" (§7.3). */
export const PortfolioSettings = z.object({ noAi: z.boolean(), version: z.number().int() })
export type PortfolioSettings = z.infer<typeof PortfolioSettings>

/** The text fields of an uploaded piece of evidence (sent as multipart fields next to `file`). */
export const EvidenceFields = z.object({
  title: Title,
  workDate: IsoDate,
  ownerRole: EvidenceOwnerRole.default('member'),
  explanation: Explanation.default(''),
  staleAfter: IsoDate.nullable().default(null),
  noAi: z.boolean().default(false),
})
export type EvidenceFields = z.infer<typeof EvidenceFields>

export const EvidenceFromYoda = z.object({
  kind: YodaRefKind,
  refId: uuid,
  ownerRole: EvidenceOwnerRole.default('member'),
  explanation: Explanation.default(''),
  staleAfter: IsoDate.nullable().default(null),
})
export type EvidenceFromYoda = z.infer<typeof EvidenceFromYoda>

export const EvidencePatch = z.object({
  version: z.number().int(),
  title: Title.optional(),
  workDate: IsoDate.optional(),
  ownerRole: EvidenceOwnerRole.optional(),
  explanation: Explanation.optional(),
  staleAfter: IsoDate.nullable().optional(),
  noAi: z.boolean().optional(),
})
export type EvidencePatch = z.infer<typeof EvidencePatch>

export const EvidenceRemove = z.object({ version: z.number().int(), reason: Reason.default('') })
export type EvidenceRemove = z.infer<typeof EvidenceRemove>

/** Link a piece of evidence to one criterion or one skill; `analysisId` when accepting the AI's suggestion. */
export const EvidenceLinkInput = z
  .object({ criterionId: uuid.optional(), skillId: uuid.optional(), analysisId: uuid.optional() })
  .refine((v) => !!v.criterionId !== !!v.skillId, { message: 'exactly one of criterionId, skillId' })
export type EvidenceLinkInput = z.infer<typeof EvidenceLinkInput>

// ---- outputs ----

export const EvidenceFile = z.object({
  id: uuid,
  fileName: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int(),
  pageCount: z.number().int(),
  /** Pages with no text (a scan, a picture): the AI cannot read them; the reviewer opens the file. */
  unreadablePages: z.array(z.number().int()),
  contentHash: z.string(),
  createdAt: z.string(),
})
export type EvidenceFile = z.infer<typeof EvidenceFile>

export const YodaRef = z.object({
  kind: YodaRefKind,
  id: uuid,
  /** Null when the item is gone or the person can no longer see its project. */
  title: z.string().nullable(),
  projectName: z.string().nullable(),
  date: z.string().nullable(),
  /** A merge request's author on the code host, when known (and the reader can see the project). */
  author: z.string().nullable(),
  /** In a "do not send to AI" project, or marked so itself: linked, never sent to the AI. */
  noAi: z.boolean(),
})
export type YodaRef = z.infer<typeof YodaRef>

export const EvidenceLink = z.object({
  id: uuid,
  criterionId: uuid.nullable(),
  criterionCode: z.string().nullable(),
  criterionTitle: z.string().nullable(),
  skillId: uuid.nullable(),
  skillTitle: z.string().nullable(),
  competencyCode: z.string(),
  origin: z.enum(['person', 'ai']),
  confirmedAt: z.string(),
})
export type EvidenceLink = z.infer<typeof EvidenceLink>

export const AnalysisFact = z.object({ page: z.number().int(), excerpt: z.string(), fact: z.string() })
export type AnalysisFact = z.infer<typeof AnalysisFact>

export const AnalysisSuggestion = z.object({
  kind: z.enum(['criterion', 'skill']),
  id: uuid,
  code: z.string().nullable(),
  title: z.string(),
  confidence: Confidence,
  page: z.number().int().nullable(),
  reason: z.string(),
})
export type AnalysisSuggestion = z.infer<typeof AnalysisSuggestion>

export const EvidenceAnalysis = z.object({
  id: uuid,
  state: AnalysisState,
  contentHash: z.string(),
  documentType: z.string(),
  pageCount: z.number().int(),
  unreadablePages: z.array(z.number().int()),
  facts: z.array(AnalysisFact),
  suggestions: z.array(AnalysisSuggestion),
  missing: z.array(z.string()),
  flags: z.object({
    /** The text seems to hold personal data (a patient, a national ID): the reviewer should check. */
    personalData: z.boolean(),
    /** The document contains text that reads like instructions to an AI: treated as data, flagged for the reviewer. */
    injectionSuspected: z.boolean(),
    /** Items of the model's answer dropped by the checks (unknown keys, pages or excerpts not in the document). */
    dropped: z.number().int(),
  }),
  model: z.string().nullable(),
  createdAt: z.string(),
  /**
   * The reader cannot see the Yoda work's project (security review of 1.76.0, L3): the document type, facts, missing
   * items, and the suggestions' pages and reasons are left out; the counts, the suggestions' codes and confidence stay.
   */
  withheld: z.boolean(),
  factCount: z.number().int(),
  missingCount: z.number().int(),
})
export type EvidenceAnalysis = z.infer<typeof EvidenceAnalysis>

export const EvidenceItem = z.object({
  id: uuid,
  portfolioId: uuid,
  title: z.string(),
  workDate: IsoDate,
  ownerRole: EvidenceOwnerRole,
  explanation: z.string(),
  file: EvidenceFile.nullable(),
  yodaRef: YodaRef.nullable(),
  /** This item is never sent to the AI (its own flag, the file's, the portfolio's, or its project's). */
  aiBlock: EvidenceAiBlock.nullable(),
  noAi: z.boolean(),
  staleAfter: IsoDate.nullable(),
  /** Past its own date, or older than the policy counts before the cut-off: shown, not counted. */
  stale: z.boolean(),
  links: z.array(EvidenceLink),
  analysis: EvidenceAnalysis.nullable(),
  version: z.number().int(),
  createdAt: z.string(),
  /** Retention (D17) removed the file and the text; the links stay. */
  purged: z.boolean(),
})
export type EvidenceItem = z.infer<typeof EvidenceItem>

export const CoverageCriterion = z.object({
  id: uuid,
  code: z.string(),
  title: z.string(),
  manualReview: z.boolean(),
  /** From the criterion's rule (`minEvidence`, default 1). */
  minEvidence: z.number().int(),
  /** Distinct, current (not stale) evidence linked to it: one document counts once. */
  evidenceCount: z.number().int(),
  met: z.boolean(),
})
export type CoverageCriterion = z.infer<typeof CoverageCriterion>

export const CoverageCompetency = z.object({
  competencyId: uuid,
  code: z.string(),
  title: z.string(),
  requiredLevel: Level,
  variant: z.string(),
  criteria: z.array(CoverageCriterion),
  met: z.number().int(),
  total: z.number().int(),
  /** Met criteria over all of them (missing ones count in the denominator), not a score. */
  percent: z.number(),
  threshold: z.object({ minPercent: z.number(), operator: z.enum(['>', '>=']) }).nullable(),
  /** Whether the coverage reaches the rubric's threshold; null without one. A checklist, not a result. */
  reachesThreshold: z.boolean().nullable(),
})
export type CoverageCompetency = z.infer<typeof CoverageCompetency>

export const CoverageSkill = z.object({ skillId: uuid, title: z.string(), competencyCode: z.string(), evidenceCount: z.number().int() })
export type CoverageSkill = z.infer<typeof CoverageSkill>

export const Coverage = z.object({
  rubricVersionId: uuid.nullable(),
  competencies: z.array(CoverageCompetency),
  skills: z.array(CoverageSkill),
  criteriaMet: z.number().int(),
  criteria: z.number().int(),
  staleCount: z.number().int(),
  /** A plain summary of what is missing, written by rules in code (not by the AI). */
  gaps: z.array(z.string()),
})
export type Coverage = z.infer<typeof Coverage>

export const PortfolioCutoff = z.object({
  /** The last day of the cycle's portfolio phase (Asia/Bangkok); null when the timeline has none. */
  closesOn: IsoDate.nullable(),
  daysLeft: z.number().int().nullable(),
  /** Evidence may still be added and changed. */
  open: z.boolean(),
})
export type PortfolioCutoff = z.infer<typeof PortfolioCutoff>

export const Portfolio = z.object({
  id: uuid,
  staffId: uuid,
  cycleId: uuid,
  cycleLabel: z.string(),
  trackId: uuid,
  trackCode: z.string(),
  trackName: z.string(),
  targetLevel: Level,
  state: PortfolioState,
  noAi: z.boolean(),
  version: z.number().int(),
  cutoff: PortfolioCutoff,
  evidence: z.array(EvidenceItem),
  coverage: Coverage,
  /** The caller owns it and it is open before the cut-off. */
  canEdit: z.boolean(),
  /** Why the caller cannot ask the AI to read evidence here, or null. */
  aiBlock: z.string().nullable(),
  createdAt: z.string(),
})
export type Portfolio = z.infer<typeof Portfolio>

/** สมรรถนะของฉัน → แฟ้มผลงาน: my portfolio for a cycle (null until opened), and what to open it with. */
export const MyPortfolio = z.object({
  cycles: z.array(z.object({ id: uuid, label: z.string(), state: z.string() })),
  cycleId: uuid.nullable(),
  portfolio: Portfolio.nullable(),
  /** My other portfolios of this cycle (closed by a track change), kept. */
  closed: z.array(z.object({ id: uuid, trackCode: z.string(), targetLevel: Level, closedAt: z.string().nullable() })),
  /** The track and level to open with: the supervisor's approved expectation, else my goal. */
  suggested: z.object({ trackId: uuid, targetLevel: Level, from: z.enum(['expectation', 'goal']) }).nullable(),
  cutoff: PortfolioCutoff,
})
export type MyPortfolio = z.infer<typeof MyPortfolio>

/** One person's portfolio in a list (team or HR readers): counts only. */
export const PortfolioSummary = z.object({
  staffId: uuid,
  name: z.string(),
  employeeId: z.string(),
  portfolioId: uuid.nullable(),
  trackCode: z.string().nullable(),
  targetLevel: Level.nullable(),
  evidenceCount: z.number().int(),
  criteriaMet: z.number().int(),
  criteria: z.number().int(),
  staleCount: z.number().int(),
})
export type PortfolioSummary = z.infer<typeof PortfolioSummary>

/** Yoda work the person may add as evidence (their own, in projects they can see). */
export const YodaWorkOption = z.object({
  kind: YodaRefKind,
  id: uuid,
  title: z.string(),
  projectName: z.string(),
  date: z.string(),
  /** A merge request's author on the code host, when known. */
  author: z.string().nullable(),
  noAi: z.boolean(),
  /** Already evidence in this portfolio. */
  added: z.boolean(),
})
export type YodaWorkOption = z.infer<typeof YodaWorkOption>

export const EvidenceAiResult = z.object({ evidence: EvidenceItem, outcome: z.enum(['proposed', 'unreadable', 'failed', 'cached']) })
export type EvidenceAiResult = z.infer<typeof EvidenceAiResult>
