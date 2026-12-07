import { z } from 'zod'
import { DecisionState, KnowledgeCaptureState, KnowledgeEntry } from './knowledge.js'

const uuid = z.string().uuid()

/**
 * Decision records (1.58): a decided topic, or a meeting's minutes on it, become a ข้อตัดสินใจ knowledge entry in the
 * style of an ADR (question, context, options with pros and cons, the decision and why, who decided and when, the
 * actions that follow, links to the topic, meeting, minutes and deck). Built on knowledge capture (1.49): the AI draft
 * is a capture of the topic waiting for review (รอตรวจ); the topic's owner, a meeting chair or a PM confirms it. A
 * later decision on the same question replaces the earlier record (แทนที่ข้อตัดสินใจเดิม), which stays readable as
 * `superseded`. A topic still undecided after a meeting may get a ประเด็นเปิด summary (`open`).
 */

export const DecisionRecordKind = z.enum(['decision', 'open_question'])
export type DecisionRecordKind = z.infer<typeof DecisionRecordKind>

/** Withheld from the AI: the record stays the plain one written when the topic was decided. */
export const DecisionRecordWithheld = z.enum(['no_ai', 'sensitive', 'restricted', 'department'])
export type DecisionRecordWithheld = z.infer<typeof DecisionRecordWithheld>

export const TopicDecisionDraft = z.object({
  captureId: uuid,
  kind: DecisionRecordKind,
  state: KnowledgeCaptureState,
  reason: z.string().nullable(),
  confidence: z.enum(['high', 'medium', 'low']).nullable(),
  /** The AI draft: a proposed new version of `target` (the topic's record), or a new entry. */
  draft: KnowledgeEntry.nullable(),
  target: KnowledgeEntry.nullable(),
  /** The earlier decision (of another topic) this one would replace once confirmed. */
  replaces: KnowledgeEntry.nullable(),
  decidedByName: z.string().nullable(),
  createdAt: z.string(),
})
export type TopicDecisionDraft = z.infer<typeof TopicDecisionDraft>

/** `GET /discussions/:id/decision-records`. */
export const TopicKnowledge = z.object({
  /** The topic's records, current versions (active, open or superseded). */
  entries: z.array(KnowledgeEntry),
  /** Drafts waiting (and the latest decided or skipped, for the history line). */
  drafts: z.array(TopicDecisionDraft),
  /** A draft is being written. */
  pending: z.boolean(),
  withheld: DecisionRecordWithheld.nullable(),
  /** May `me` confirm, drop, or ask for a draft (the topic's owner, a chair of its meetings, a PM, an admin). */
  canDecide: z.boolean(),
})
export type TopicKnowledge = z.infer<typeof TopicKnowledge>

/** A past decision on a similar question ("เคยตัดสินใจเรื่องนี้แล้ว"). */
export const RelatedDecision = z.object({
  id: uuid,
  title: z.string(),
  snippet: z.string(),
  decisionState: DecisionState,
  projectId: uuid.nullable(),
  discussionId: uuid.nullable(),
  replacedById: uuid.nullable(),
  createdAt: z.string(),
})
export type RelatedDecision = z.infer<typeof RelatedDecision>

/** `GET /decisions/related?projectId=&q=&exclude=` (a topic being written) — the question typed so far. */
export const RelatedDecisionsQuery = z.object({
  projectId: uuid.optional(),
  q: z.string().trim().min(3).max(500),
  exclude: uuid.optional(),
})
export type RelatedDecisionsQuery = z.infer<typeof RelatedDecisionsQuery>

/** Confirm with the person's edits (optional). */
export const DecisionRecordConfirm = z.object({ title: z.string().trim().min(1).max(300), body: z.string().max(200000) }).partial()
export type DecisionRecordConfirm = z.infer<typeof DecisionRecordConfirm>

/** A person says this decided topic replaces an earlier decision (when the AI did not see it). */
export const DecisionReplace = z.object({ entryId: uuid })
export type DecisionReplace = z.infer<typeof DecisionReplace>

/** Confidence (0–1) the AI gives a record, as capture confidence. */
export const recordConfidence = (c: number): 'high' | 'medium' | 'low' => (c >= 0.85 ? 'high' : c >= 0.6 ? 'medium' : 'low')

/** The model's ADR draft (lenient; cleaned by the server). */
export const DecisionRecordModelOutput = z.object({
  title: z.string().default(''),
  context: z.string().default(''),
  options: z
    .array(z.object({ title: z.string().default(''), pros: z.string().default(''), cons: z.string().default('') }))
    .default([]),
  decision: z.string().default(''),
  rationale: z.string().default(''),
  /** Open questions: what is still undecided and what the meeting needs next. */
  openPoints: z.string().default(''),
  /** K1… of the past decision this one replaces (the same question decided again), else null. */
  replaces: z.string().nullable().default(null),
  confidence: z.number().min(0).max(1).catch(0.5).default(0.5),
  /** Source ids (S1…) the text rests on. */
  cites: z.array(z.string()).default([]),
})
export type DecisionRecordModelOutput = z.infer<typeof DecisionRecordModelOutput>
