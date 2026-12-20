import { z } from 'zod'
import { KnowledgeShare } from './knowledge.js'
import { ContractKind, PackageEcosystem, RelationKind } from './relations.js'

const uuid = z.string().uuid()

/**
 * Work across projects, phase C (docs/design/2026-12-19-cross-project.md §7, §8.2–8.3, §14; 1.112.0): cross talk.
 * A's people and AI read B's published surface (packages, contract files at a release tag or the default branch,
 * release notes, knowledge B shared); when the surface does not answer, a person in A asks B's contacts a question
 * (คำถามจากโครงการอื่น). The AI reads only the surface and never sends to another project by itself: it drafts the
 * question as a card, and a person presses ส่งคำถาม (D8).
 */

/** `PUT /knowledge/:id/share` (a PM of the entry's project, or an admin). */
export const KnowledgeSharePut = z.object({ share: KnowledgeShare })
export type KnowledgeSharePut = z.infer<typeof KnowledgeSharePut>

/** D14: cross-project questions one person may ask a day. */
export const XP_QUESTIONS_PER_PERSON_DAY = 20
/** D13: an open question is shown to B's PMs once after this many business days. */
export const XP_QUESTION_REMIND_BUSINESS_DAYS = 3
/** At most this many unsent question cards (drafts from chat) per person, as send cards. */
export const XP_QUESTION_DRAFTS_MAX = 10
/** Contract files listed per repository, and read for a runner's pack (files, bytes per file, bytes in all). */
export const SURFACE_FILES_PER_REPO = 60
export const SURFACE_RUNNER_FILES = 40
export const SURFACE_RUNNER_FILE_BYTES = 256 * 1024
export const SURFACE_RUNNER_TOTAL_BYTES = 1024 * 1024
/** Contract files a person reads on the surface page (review L1): each is a call on the other project's code host. */
export const SURFACE_FILE_READS_PER_MINUTE = 30
export const SURFACE_FILE_READS_PER_DAY = 400

/** Released versions whose notes the surface shows. */
export const SURFACE_RELEASES = 10

/**
 * A Thai national ID (13 digits, with or without dashes or spaces, whose check digit is right): patient data that must
 * never cross to another project (§7.3, restricted content).
 */
export function hasThaiNationalId(text: string): boolean {
  // Thai (๐–๙) and full-width (０–９) digits count as digits (review L5). Spaces and dashes may sit anywhere, up to three
  // between digits; a dot or a slash only in the card's own grouping, the same one each time (1.2345.67890.12.3), so a
  // list of IP addresses or versions is not taken for an ID (re-review N2 of PR #222).
  const norm = text.replace(/[\u0E50-\u0E59]/g, (c) => String(c.charCodeAt(0) - 0x0e50)).replace(/[\uFF10-\uFF19]/g, (c) => String(c.charCodeAt(0) - 0xff10))
  const runs = [
    ...norm.matchAll(/(?<!\d)(?:\d[\s\-\u2013\u2014]{0,3}){12}\d(?!\d)/g),
    ...norm.matchAll(/(?<![\d.\/])\d(\s?[.\/]\s?)\d{4}\1\d{5}\1\d{2}\1\d(?![\d])/g),
  ]
  for (const m of runs) {
    const d = m[0].replace(/\D/g, '')
    if (d.length !== 13) continue
    let sum = 0
    for (let i = 0; i < 12; i++) sum += Number(d[i]) * (13 - i)
    if ((11 - (sum % 11)) % 10 === Number(d[12])) return true
  }
  return false
}

/** Why a text may not cross to another project, or null (§7.3): the sender is told to remove that part. */
export function restrictedReason(text: string): 'national_id' | null {
  return hasThaiNationalId(text) ? 'national_id' : null
}

/* ---------- the published surface (§7.2) ---------- */

/** A contract file of B (a GraphQL schema, OpenAPI, proto, type declarations, README), by the surface's globs. */
export const SurfaceContractFile = z.object({ path: z.string(), kind: z.enum(['graphql', 'openapi', 'proto', 'types', 'readme', 'other']) })
export type SurfaceContractFile = z.infer<typeof SurfaceContractFile>

/** One repository's contract files, at its latest release tag (else its default branch). */
export const SurfaceContractRepo = z.object({
  repoId: uuid,
  repoPath: z.string(),
  ref: z.string().nullable(),
  refKind: z.enum(['tag', 'branch']),
  files: z.array(SurfaceContractFile),
  /** The list comes from the last look at the repository and may be incomplete (a large repository). */
  partial: z.boolean(),
})
export type SurfaceContractRepo = z.infer<typeof SurfaceContractRepo>

export const SurfaceRelease = z.object({
  version: z.string(),
  releasedAt: z.string().nullable(),
  /** The release notes in the reader's language when there are both (Thai first). */
  notes: z.string(),
})
export type SurfaceRelease = z.infer<typeof SurfaceRelease>

export const SurfaceKnowledge = z.object({
  id: uuid,
  title: z.string(),
  type: z.string(),
  body: z.string(),
  share: KnowledgeShare,
  updatedAt: z.string(),
})
export type SurfaceKnowledge = z.infer<typeof SurfaceKnowledge>

/** `GET /projects/:id/surface`: what project B publishes, as the reader may see it (§7.2). */
export const PublishedSurface = z.object({
  project: z.object({ id: uuid, name: z.string(), description: z.string() }),
  /** B is "do not send to AI": shown to people, never to A's AI or runners (§7.3). */
  noAi: z.boolean(),
  member: z.boolean(),
  /** Active relations between B and the reader's projects (they open contracts to A's AI and related knowledge). */
  relations: z.array(z.object({ id: uuid, kind: RelationKind, project: z.object({ id: uuid, name: z.string() }), direction: z.enum(['uses', 'usedBy', 'related']) })),
  packages: z.array(z.object({ ecosystem: PackageEcosystem, name: z.string(), version: z.string().nullable() })),
  apiKinds: z.array(ContractKind),
  contracts: z.array(SurfaceContractRepo),
  releases: z.array(SurfaceRelease),
  knowledge: z.array(SurfaceKnowledge),
  contacts: z.array(z.object({ id: uuid, name: z.string() })),
  /** The reader's projects they may ask B from (members, not B itself). */
  askFrom: z.array(z.object({ id: uuid, name: z.string() })),
})
export type PublishedSurface = z.infer<typeof PublishedSurface>

/** `GET /projects/:id/surface/file`: one contract file at the surface's ref, secrets masked. */
export const SurfaceFileQuery = z.object({ repoId: uuid, path: z.string().trim().min(1).max(400) })
export type SurfaceFileQuery = z.infer<typeof SurfaceFileQuery>
export const SurfaceFile = z.object({
  repoPath: z.string(),
  path: z.string(),
  ref: z.string(),
  content: z.string(),
  /** Cut at the size limit. */
  truncated: z.boolean(),
  masked: z.number().int(),
})
export type SurfaceFile = z.infer<typeof SurfaceFile>

/* ---------- questions to another project (§7.1, D13) ---------- */

export const XpQuestionState = z.enum(['open', 'answered', 'converted', 'withdrawn'])
export type XpQuestionState = z.infer<typeof XpQuestionState>

/** `POST /projects/:id/xp-questions`: ask project `:id` from `fromProjectId`. */
export const XpQuestionAsk = z.object({
  fromProjectId: uuid,
  /** The work item of A it is about (its title is shown to B). */
  workItemId: uuid.optional(),
  question: z.string().trim().min(1).max(4000),
  /** English working text the AI drafted (never kept for a "do not send to AI" project). */
  workingText: z.string().max(8000).default(''),
  /** The sender says it holds patient or other sensitive data: it is refused (§7.3). */
  restricted: z.boolean().default(false),
  /** The chat card it was drafted as (settled as sent). */
  proposalId: uuid.optional(),
  /** The conversation the answer goes back to (the chat it was asked from). */
  conversationId: uuid.optional(),
})
export type XpQuestionAsk = z.infer<typeof XpQuestionAsk>

/** The chat's question card (`ask_project`, proposal kind `xp_question`): sent only when the person presses ส่งคำถาม. */
export const XpQuestionCard = z.object({
  toProjectId: uuid,
  toProjectName: z.string(),
  workItemId: uuid.optional(),
  workItemTitle: z.string().nullable().default(null),
  question: z.string().trim().min(1).max(4000),
  workingText: z.string().max(8000).default(''),
  conversationId: uuid.optional(),
  /** Set once sent. */
  questionId: uuid.optional(),
})
export type XpQuestionCard = z.infer<typeof XpQuestionCard>

export const XpQuestionAnswer = z.object({
  answer: z.string().trim().min(1).max(8000),
  /** บันทึกเป็นความรู้ที่แชร์: B's knowledge entry shared with related projects. */
  saveAsKnowledge: z.boolean().default(false),
  knowledgeTitle: z.string().trim().min(1).max(300).optional(),
})
export type XpQuestionAnswer = z.infer<typeof XpQuestionAnswer>

/** เปลี่ยนเป็นคำขอ: B's person turns the question into a request in B's inbox, with the asker as requester. */
export const XpQuestionConvert = z.object({ title: z.string().trim().min(1).max(200), note: z.string().trim().max(2000).default('') })
export type XpQuestionConvert = z.infer<typeof XpQuestionConvert>

export const XpQuestionView = z.object({
  id: uuid,
  fromProject: z.object({ id: uuid, name: z.string() }),
  toProject: z.object({ id: uuid, name: z.string() }),
  workItem: z.object({ id: uuid, title: z.string() }).nullable(),
  askedBy: z.object({ id: uuid, name: z.string() }).nullable(),
  question: z.string(),
  state: XpQuestionState,
  answer: z.string().nullable(),
  answeredBy: z.object({ id: uuid, name: z.string() }).nullable(),
  answeredAt: z.string().nullable(),
  savedEntryId: uuid.nullable(),
  convertedRequest: z.object({ id: uuid, number: z.number().int() }).nullable(),
  /** The asking project is "do not send to AI": B's AI never reads it. */
  noAi: z.boolean(),
  createdAt: z.string(),
  /** What the reader may do on it. */
  canAnswer: z.boolean(),
  canWithdraw: z.boolean(),
  /** Saving an answer as knowledge shares it with related projects only for B's PM or an admin (D11). */
  canShareAnswer: z.boolean(),
})
export type XpQuestionView = z.infer<typeof XpQuestionView>

/** `GET /projects/:id/xp-questions`: questions to this project (incoming) and from it (outgoing). */
export const XpQuestionPanels = z.object({ incoming: z.array(XpQuestionView), outgoing: z.array(XpQuestionView) })
export type XpQuestionPanels = z.infer<typeof XpQuestionPanels>

/** The answer card posted back in the asker's chat. */
export const XpAnswerCard = z.object({
  questionId: uuid,
  toProjectId: uuid,
  toProjectName: z.string(),
  question: z.string(),
  answer: z.string(),
  answeredBy: z.string(),
  savedEntryId: uuid.nullable(),
})
export type XpAnswerCard = z.infer<typeof XpAnswerCard>
