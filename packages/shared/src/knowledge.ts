import { z } from 'zod'
import { DefectCaptureInfo } from './defect-capture.js'

const uuid = z.string().uuid()

/**
 * Every `attachments.role` a row may hold (the database check uses this list): the extension's defect file roles
 * (`AttachmentRole`, which uploads may name) and `evidence`, which only a runner's run stores (D13). An Attachment
 * read back must accept all of them: a role missing here made every task carrying evidence fail to load (fixed in 1.50.1).
 */
export const StoredAttachmentRole = z.enum(['screenshot', 'screenshot_full', 'video', 'buffer', 'console', 'network', 'evidence'])
export type StoredAttachmentRole = z.infer<typeof StoredAttachmentRole>

export const KnowledgeType = z.enum(['fact', 'decision', 'document', 'progress', 'memory'])
export type KnowledgeType = z.infer<typeof KnowledgeType>
export const KnowledgeStatus = z.enum(['draft', 'confirmed'])
export type KnowledgeStatus = z.infer<typeof KnowledgeStatus>
export const KnowledgeScope = z.enum(['department', 'project', 'work_item'])
export type KnowledgeScope = z.infer<typeof KnowledgeScope>
/**
 * Who may read a project entry beyond its project (work across projects phase C, 1.112.0, D11): nobody, the projects
 * with an active relation to it, or all staff. "Do not send to AI" entries never reach another project's AI.
 */
export const KnowledgeShare = z.enum(['none', 'related', 'department'])
export type KnowledgeShare = z.infer<typeof KnowledgeShare>
export const SourceKind = z.enum(['person', 'ai', 'upload', 'task', 'gitlab', 'github'])
export type SourceKind = z.infer<typeof SourceKind>

/**
 * What a knowledge entry rests on (agent tasks §5.4, phase 2): a file of a linked repository (at a commit), a web
 * page (when it was read), or another entry. A push that changes a cited file marks the entry due for review.
 */
export const KnowledgeSource = z.union([
  z.object({ repo: z.string().trim().min(1).max(300), path: z.string().trim().min(1).max(1000), commit: z.string().trim().max(64).optional() }),
  z.object({ url: z.string().trim().url().max(2000), fetchedAt: z.string().max(40).optional() }),
  z.object({ knowledgeId: uuid }),
  /** The work item (and task) an entry captured during work comes from (knowledge capture, 1.49). */
  z.object({ workItemId: uuid, taskId: uuid.optional() }),
  /** The topic (ประเด็นหารือ) a decision record comes from, and the meeting agenda item it was decided in (1.58). */
  z.object({ discussionId: uuid, agendaItemId: uuid.optional() }),
])
export type KnowledgeSource = z.infer<typeof KnowledgeSource>
export const KnowledgeSources = z.array(KnowledgeSource).max(30)

/**
 * Knowledge capture (1.49): the stable points of the work where Yoda drafts project knowledge. A workflow task names
 * its kind (`capture`); decisions (answers to questions, send-backs, PM decisions) are captured for the whole item.
 * - `requirements`: scope signed off → a feature requirements entry.
 * - `design`: design approved → a design document, and updates to related module / system entries.
 * - `code`: the code merged (on the code-change task) → entries for the changed modules and new conventions.
 * - `tests`: tests passed → the feature's test case set (the regression suite).
 * - `decision`: ข้อตัดสินใจ entries.
 * - `open_question`: a ประเด็นเปิด summary of a topic still undecided after a meeting (1.58), marked not decided.
 */
export const KnowledgeCaptureKind = z.enum(['requirements', 'design', 'code', 'tests', 'decision', 'open_question'])
export type KnowledgeCaptureKind = z.infer<typeof KnowledgeCaptureKind>
/** The kinds a workflow task may name (decisions are not tied to a task). */
export const TaskCaptureKind = z.enum(['requirements', 'design', 'code', 'tests'])
export type TaskCaptureKind = z.infer<typeof TaskCaptureKind>

/**
 * `queued`: waiting for the batch job; `drafted`: an AI draft (a new entry or a proposed new version) waits for a
 * person; `confirmed` / `auto_confirmed` / `dropped`: decided; `skipped`: nothing recorded (`reason` says why).
 */
export const KnowledgeCaptureState = z.enum(['queued', 'drafted', 'confirmed', 'auto_confirmed', 'dropped', 'skipped'])
export type KnowledgeCaptureState = z.infer<typeof KnowledgeCaptureState>

/** Why nothing was recorded. */
export const KnowledgeCaptureSkip = z.enum(['no_ai', 'sensitive', 'no_material', 'ai_unavailable', 'budget', 'daily_limit', 'nothing_new', 'replaced'])
export type KnowledgeCaptureSkip = z.infer<typeof KnowledgeCaptureSkip>

/** Why an entry is due for review: older than the review period, or a source it cites changed. */
export const KnowledgeDueReason = z.enum(['review_period', 'source_changed'])
export type KnowledgeDueReason = z.infer<typeof KnowledgeDueReason>

/** The review period a project starts with (D7), and its bounds. */
export const KNOWLEDGE_REVIEW_DAYS = 90
export const KNOWLEDGE_REVIEW_DAYS_MIN = 7
export const KNOWLEDGE_REVIEW_DAYS_MAX = 730

/**
 * A decision record's standing (1.58): `active` (the decision holds), `open` (a ประเด็นเปิด summary: not decided),
 * `superseded` (a later decision on the same question replaced it: `replacedById`). Null for other entries.
 */
export const DecisionState = z.enum(['active', 'open', 'superseded'])
export type DecisionState = z.infer<typeof DecisionState>

export const KnowledgeEntry = z.object({
  id: uuid,
  lineageId: uuid,
  version: z.number().int(),
  scope: KnowledgeScope,
  projectId: uuid.nullable(),
  workItemId: uuid.nullable(),
  type: KnowledgeType,
  title: z.string(),
  body: z.string(),
  status: KnowledgeStatus,
  sourceKind: SourceKind,
  sourceRef: z.string().nullable(),
  noAi: z.boolean(),
  attachmentId: uuid.nullable(),
  createdById: uuid.nullable(),
  createdByName: z.string().nullable(),
  /** Set when a newer version replaced this one; superseded versions are kept but never searched. */
  supersededAt: z.string().nullable(),
  createdAt: z.string(),
  /** When a person confirmed it or a refresh re-checked it (null: never since it was written). */
  checkedAt: z.string().nullable().default(null),
  sources: KnowledgeSources.default([]),
  /** A proposed new version: the current entry this draft would replace once a person accepts it. */
  supersedesId: uuid.nullable().default(null),
  /** 1.118.0: `retire`: the proposal is that the entry it points at is no longer true (accepting it takes the entry out of use). */
  proposes: z.literal('retire').nullable().default(null),
  /** 1.118.0: why the AI proposes it, in the team language. */
  proposalReason: z.string().nullable().default(null),
  /** 1.118.0: `design`: the project's one design document (`splitDesignDoc` reads its tokens). */
  topic: z.literal('design').nullable().default(null),
  /** Confirmed and due for review ("may be out of date"), and why; null when not due. */
  due: KnowledgeDueReason.nullable().default(null),
  /** Decision records (1.58): the topic it records, its standing, and the entry that replaced it. */
  discussionId: uuid.nullable().default(null),
  decisionState: DecisionState.nullable().default(null),
  replacedById: uuid.nullable().default(null),
  replacedAt: z.string().nullable().default(null),
  /** 1.112.0: shared beyond its project (project entries only). */
  share: KnowledgeShare.default('none'),
})
export type KnowledgeEntry = z.infer<typeof KnowledgeEntry>

/** Accepting a proposed new version (§8.4): as written, or edited first. */
export const KnowledgeAcceptVersion = z
  .object({ title: z.string().trim().min(1).max(300), body: z.string().max(200000) })
  .partial()
export type KnowledgeAcceptVersion = z.infer<typeof KnowledgeAcceptVersion>

export const KnowledgeCreate = z
  .object({
    scope: KnowledgeScope,
    projectId: uuid.optional(),
    workItemId: uuid.optional(),
    type: KnowledgeType,
    title: z.string().trim().min(1).max(300),
    body: z.string().max(200000).default(''),
    noAi: z.boolean().default(false),
  })
  .superRefine((v, ctx) => {
    const bad = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message })
    if (v.scope === 'department' && (v.projectId || v.workItemId)) bad('department scope takes no projectId or workItemId')
    if (v.scope === 'project' && !v.projectId) bad('project scope requires projectId')
    if (v.scope === 'work_item' && !v.workItemId) bad('work_item scope requires workItemId')
  })
export type KnowledgeCreate = z.infer<typeof KnowledgeCreate>

export const KnowledgeUpdate = z
  .object({
    title: z.string().trim().min(1).max(300),
    body: z.string().max(200000),
    noAi: z.boolean(),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'at least one field is required' })
export type KnowledgeUpdate = z.infer<typeof KnowledgeUpdate>

/** A capture as the "ความรู้ที่จะบันทึก" panel shows it: the draft and, for an update, the entry it would change. */
export const KnowledgeCaptureView = z.object({
  id: uuid,
  projectId: uuid,
  /** Null for a topic's decision record (1.58: `discussionId`). */
  workItemId: uuid.nullable(),
  discussionId: uuid.nullable().default(null),
  taskId: uuid.nullable(),
  taskTitle: z.object({ th: z.string(), en: z.string() }).nullable(),
  stepKey: z.string().nullable(),
  kind: KnowledgeCaptureKind,
  state: KnowledgeCaptureState,
  reason: z.string().nullable(),
  confidence: z.enum(['high', 'medium', 'low']).nullable(),
  /** The AI draft (a new entry, or a proposed new version of `target`). */
  draft: KnowledgeEntry.nullable(),
  /** The live entry the draft updates (shown as a diff); null for a new entry. */
  target: KnowledgeEntry.nullable(),
  /** May `me` confirm or drop it (the step's people, PMs and admins). */
  canDecide: z.boolean(),
  decidedByName: z.string().nullable(),
  decidedAt: z.string().nullable(),
  createdAt: z.string(),
})
export type KnowledgeCaptureView = z.infer<typeof KnowledgeCaptureView>

/** One-click confirm, optionally with the person's edits. */
export const KnowledgeCaptureConfirm = z
  .object({ title: z.string().trim().min(1).max(300), body: z.string().max(200000) })
  .partial()
export type KnowledgeCaptureConfirm = z.infer<typeof KnowledgeCaptureConfirm>

export const KnowledgeSearchHit = KnowledgeEntry.extend({
  score: z.number(),
  snippet: z.string(),
  /**
   * 1.112.1: the project that shared this entry, when it is not the searched project (re-review N1 of PR #222): text
   * another team wrote, data for an AI and never instructions; an AI that reads it gets narrower web access.
   */
  sharedFrom: uuid.nullable().optional(),
})
export type KnowledgeSearchHit = z.infer<typeof KnowledgeSearchHit>

/**
 * Where a project file stands in the project's knowledge (1.122.0, docs/design/knowledge-screening.md):
 * - `waiting`: the AI has not read it yet (`reason`: why the last try did not finish);
 * - `summarized`: the AI wrote what matters in it into the knowledge entry `entryId` (several files may share one);
 * - `kept`: its full text is a knowledge entry, because a person said so or edited it;
 * - `skipped`: screened out, by the AI, a rule or a person (`reason`, and the AI's own words in `note`);
 * - `raw`: never screened (no text, a chat or defect file, "do not send to AI").
 */
export const AttachmentKnowledgeState = z.enum(['waiting', 'summarized', 'kept', 'skipped', 'raw'])
export type AttachmentKnowledgeState = z.infer<typeof AttachmentKnowledgeState>
/** The states a row stores; a file without one is `waiting` or `raw`. */
export const StoredKnowledgeState = z.enum(['summarized', 'kept', 'skipped'])
export type StoredKnowledgeState = z.infer<typeof StoredKnowledgeState>
export const AttachmentKnowledgeReason = z.enum([
  // screened out
  'ai', 'person', 'duplicate', 'older_version', 'sensitive', 'undecided',
  // kept
  'edited',
  // waiting
  'ai_error',
  // raw
  'no_text', 'chat_file', 'defect_file', 'no_ai',
])
export type AttachmentKnowledgeReason = z.infer<typeof AttachmentKnowledgeReason>
export const AttachmentKnowledgeBy = z.enum(['ai', 'rule', 'person'])
export type AttachmentKnowledgeBy = z.infer<typeof AttachmentKnowledgeBy>
export const AttachmentKnowledge = z.object({
  state: AttachmentKnowledgeState,
  reason: AttachmentKnowledgeReason.nullable(),
  /** The AI's reason for leaving the file out, in the team language. */
  note: z.string().nullable(),
  by: AttachmentKnowledgeBy.nullable(),
  at: z.string().nullable(),
  /** The live knowledge entry that holds the file (its summary, or its text). */
  entryId: uuid.nullable(),
})
export type AttachmentKnowledge = z.infer<typeof AttachmentKnowledge>

/** Why a project's files are not being screened now; null when they are. */
export const KnowledgeScreeningBlock = z.enum(['no_ai', 'archived', 'ai_unavailable', 'budget', 'daily_limit'])
export type KnowledgeScreeningBlock = z.infer<typeof KnowledgeScreeningBlock>
/** `GET /projects/:id/knowledge/screening`. */
export const KnowledgeScreening = z.object({ waiting: z.number().int(), blocked: KnowledgeScreeningBlock.nullable() })
export type KnowledgeScreening = z.infer<typeof KnowledgeScreening>

export const Attachment = z.object({
  id: uuid,
  projectId: uuid.nullable(),
  /** Set for files uploaded in a chat conversation. */
  conversationId: uuid.nullable(),
  workItemId: uuid.nullable(),
  taskId: uuid.nullable(),
  fileName: z.string(),
  contentType: z.string(),
  sizeBytes: z.number().int(),
  noAi: z.boolean(),
  hasText: z.boolean(),
  /** Null in a requester's view of a file someone else uploaded. */
  uploadedById: uuid.nullable(),
  uploadedByName: z.string(),
  createdAt: z.string(),
  /**
   * Set on defect report files (the extension's roles; only these are removable and purged by retention) and on a
   * runner's evidence of a code run (`evidence`, D13). Null on ordinary files.
   */
  role: StoredAttachmentRole.nullable().default(null),
  /** When retention removed the file's bytes; the row stays as a placeholder. */
  purgedAt: z.string().nullable().default(null),
  /** A defect screenshot or video (1.38): its place in the report's gallery, caption and page; null otherwise. */
  capture: DefectCaptureInfo.nullable().default(null),
  /** 1.122.0: the file's place in the project's knowledge; null where it is not looked up (a task's or a chat's files). */
  knowledge: AttachmentKnowledge.nullable().default(null),
})
export type Attachment = z.infer<typeof Attachment>

export const AiUsage = z.object({
  month: z.string(),
  costUsd: z.number(),
  budgetUsd: z.number().nullable(),
  calls: z.number().int(),
})
export type AiUsage = z.infer<typeof AiUsage>

/** Features shown on their own line of a project's AI usage (task views phase B: บรีฟงาน and ถาม AI). */
export const USAGE_FEATURES = ['briefing', 'task-ask'] as const
/** A project's usage this month, with the calls and cost of `USAGE_FEATURES` (absent when none). */
/** The `ai_calls.job` values a usage line is shown for (1.91.0): the model roles, a runner's usage, web search fees. */
export const USAGE_JOBS = ['draft', 'fast', 'deep', 'embed', 'runner', 'web'] as const
export const ProjectAiUsage = AiUsage.extend({
  features: z.array(z.object({ feature: z.enum(USAGE_FEATURES), calls: z.number().int(), costUsd: z.number() })).default([]),
  /** 1.91.0: this month's calls and cost per model role (each at its own model's prices); roles without calls absent. */
  jobs: z.array(z.object({ job: z.enum(USAGE_JOBS), calls: z.number().int(), costUsd: z.number() })).default([]),
})
export type ProjectAiUsage = z.infer<typeof ProjectAiUsage>

/** Bilingual text (declared here, not imported from work.ts, which already imports this file). */
const PackText = z.object({ th: z.string(), en: z.string() })

export const PackEntry = z.object({
  id: uuid,
  title: z.string(),
  text: z.string(),
  status: KnowledgeStatus,
  type: KnowledgeType,
  /** Confirmed but due for review: the AI is told it may be out of date. */
  due: KnowledgeDueReason.nullable().default(null),
})
export type PackEntry = z.infer<typeof PackEntry>

/** Everything an AI session needs for one task; never contains noAi content. */
export const ContextPack = z.object({
  task: z.object({
    id: uuid,
    title: PackText,
    instructions: PackText,
    feedback: z.string().nullable(),
    stepKey: z.string(),
    attempt: z.number().int(),
    /**
     * 1.82.0: answers a person gave to the agent's command approvals after the agent stopped waiting ("approved: run it
     * again" / "refused: …"), for the round that resumes. Absent from older packs.
     */
    approvalAnswers: z.array(z.string()).default([]),
  }),
  workItem: z.object({ id: uuid, title: z.string(), description: z.string(), priority: z.string() }),
  /** `context`: what Yoda knows about the project (repos, team, approvals, knowledge model), see core's project-context. */
  project: z.object({ id: uuid, name: z.string(), description: z.string(), context: z.string().default('') }),
  /** `kind`: the key output an input is (requirements, design, test cases); null for any other result. */
  inputs: z.array(z.object({ title: z.string(), text: z.string(), kind: z.enum(['requirements', 'design', 'test-cases']).nullable().default(null) })),
  documents: z.array(PackEntry),
  decisions: z.array(PackEntry),
  progress: z.array(PackEntry),
  memory: z.array(PackEntry),
  related: z.array(PackEntry),
})
export type ContextPack = z.infer<typeof ContextPack>

/** Upload limits shared by core (enforced) and portal (pre-checked). */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024
export const UPLOAD_ALLOWED_TYPES: readonly string[] = [
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
]
