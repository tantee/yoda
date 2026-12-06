import { z } from 'zod'
import { DefectCaptureInfo } from './defect-capture.js'

const uuid = z.string().uuid()

export const KnowledgeType = z.enum(['fact', 'decision', 'document', 'progress', 'memory'])
export type KnowledgeType = z.infer<typeof KnowledgeType>
export const KnowledgeStatus = z.enum(['draft', 'confirmed'])
export type KnowledgeStatus = z.infer<typeof KnowledgeStatus>
export const KnowledgeScope = z.enum(['department', 'project', 'work_item'])
export type KnowledgeScope = z.infer<typeof KnowledgeScope>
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
])
export type KnowledgeSource = z.infer<typeof KnowledgeSource>
export const KnowledgeSources = z.array(KnowledgeSource).max(30)

/** Why an entry is due for review: older than the review period, or a source it cites changed. */
export const KnowledgeDueReason = z.enum(['review_period', 'source_changed'])
export type KnowledgeDueReason = z.infer<typeof KnowledgeDueReason>

/** The review period a project starts with (D7), and its bounds. */
export const KNOWLEDGE_REVIEW_DAYS = 90
export const KNOWLEDGE_REVIEW_DAYS_MIN = 7
export const KNOWLEDGE_REVIEW_DAYS_MAX = 730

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
  /** Confirmed and due for review ("may be out of date"), and why; null when not due. */
  due: KnowledgeDueReason.nullable().default(null),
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

export const KnowledgeSearchHit = KnowledgeEntry.extend({ score: z.number(), snippet: z.string() })
export type KnowledgeSearchHit = z.infer<typeof KnowledgeSearchHit>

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
  /** Set on defect report files (the extension's roles); only these are removable and purged by retention. */
  role: z.enum(['screenshot', 'screenshot_full', 'video', 'buffer', 'console', 'network']).nullable().default(null),
  /** When retention removed the file's bytes; the row stays as a placeholder. */
  purgedAt: z.string().nullable().default(null),
  /** A defect screenshot or video (1.38): its place in the report's gallery, caption and page; null otherwise. */
  capture: DefectCaptureInfo.nullable().default(null),
})
export type Attachment = z.infer<typeof Attachment>

export const AiUsage = z.object({
  month: z.string(),
  costUsd: z.number(),
  budgetUsd: z.number().nullable(),
  calls: z.number().int(),
})
export type AiUsage = z.infer<typeof AiUsage>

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
