import { z } from 'zod'
import { ChatStep } from './chat-agent.js'

/**
 * Task views phase B (docs/design/task-views-proposal.md §5): the AI briefing (บรีฟงาน) and the task's ถาม AI panel.
 * The AI answers with data in these shapes and the page draws it with its own components: never HTML, markdown
 * layout or images (D8). Every fact cites one of the sources it was given (S1, S2…); a fact citing anything else is
 * dropped, so the briefing only restates what Yoda already holds.
 */

/** Briefings made per task per Bangkok day: the first one and refreshes alike (D4). */
export const BRIEFING_DAILY_RUNS = 3
/** Questions to ถาม AI per task per Bangkok day. */
export const ASK_DAILY_LIMIT = 30
/** Questions to ถาม AI per person per Bangkok day, across all tasks. */
export const ASK_PERSON_DAILY_LIMIT = 100
/** Earlier turns sent with a question. */
export const ASK_HISTORY_TURNS = 4
/** Questions with their answers kept per person and task (1.117.22). */
export const ASK_KEPT_TURNS = 10

export const BRIEFING_SOURCE_KINDS = ['request', 'feedback', 'input', 'attachment', 'knowledge'] as const
export const BriefingSourceKind = z.enum(BRIEFING_SOURCE_KINDS)
export type BriefingSourceKind = z.infer<typeof BriefingSourceKind>

/** Something Yoda holds that the AI was given, by the id the AI cites (`S1`…). */
export const BriefingSource = z.object({
  id: z.string(),
  kind: BriefingSourceKind,
  title: z.string(),
  /** An input: its template task key (the input card's anchor on the page). */
  key: z.string().nullable().default(null),
  attachmentId: z.string().uuid().nullable().default(null),
  entryId: z.string().uuid().nullable().default(null),
  /** A knowledge entry of the whole department (no project): it opens in the shared space. */
  department: z.boolean().default(false),
})
export type BriefingSource = z.infer<typeof BriefingSource>

/**
 * What the model is asked for. Lenient on purpose (no length limits a provider might not enforce): `cleanBriefing`
 * trims it to the shape below, so a long answer is shortened instead of failing.
 */
export const BriefingModelOutput = z.object({
  what: z.string(),
  why: z.string(),
  doneWhen: z.string(),
  how: z.array(z.string()),
  facts: z.array(z.object({ text: z.string(), source: z.string() })),
  links: z.array(z.string()),
  next: z.string().nullable(),
  questions: z.array(z.string()),
  diagram: z
    .object({
      nodes: z.array(z.object({ id: z.string(), label: z.string() })),
      edges: z.array(z.object({ from: z.string(), to: z.string(), label: z.string().nullable() })),
    })
    .nullable(),
})
export type BriefingModelOutput = z.infer<typeof BriefingModelOutput>

export const BriefingDiagram = z.object({
  nodes: z.array(z.object({ id: z.string().max(24), label: z.string().max(60) })).min(2).max(8),
  edges: z.array(z.object({ from: z.string(), to: z.string(), label: z.string().max(40).nullable() })).max(10),
})
export type BriefingDiagram = z.infer<typeof BriefingDiagram>

/** The briefing as stored and drawn. */
export const TaskBriefing = z.object({
  what: z.string().max(600),
  why: z.string().max(600),
  doneWhen: z.string().max(400),
  how: z.array(z.string().max(300)).max(5),
  facts: z.array(z.object({ text: z.string().max(400), source: z.string() })).max(6),
  links: z.array(z.string()).max(8),
  next: z.string().max(200).nullable(),
  questions: z.array(z.string().max(160)).max(3),
  diagram: BriefingDiagram.nullable(),
})
export type TaskBriefing = z.infer<typeof TaskBriefing>

const clip = (s: string | null | undefined, max: number): string => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}
const texts = (list: readonly string[], max: number, count: number) => list.map((x) => clip(x, max)).filter(Boolean).slice(0, count)

/**
 * The model's answer trimmed to `TaskBriefing`: texts shortened, facts and links citing a source not in `sourceIds`
 * dropped (so nothing unsourced reaches the page), the diagram kept only when it is small and its edges join its
 * own nodes. Returns null when nothing usable is left (no "what").
 */
export function cleanBriefing(raw: BriefingModelOutput, sourceIds: ReadonlySet<string>): TaskBriefing | null {
  const what = clip(raw.what, 600)
  if (!what) return null
  const facts = raw.facts
    .map((f) => ({ text: clip(f.text, 400), source: f.source.trim() }))
    .filter((f) => f.text && sourceIds.has(f.source))
    .slice(0, 6)
  const links = [...new Set(raw.links.map((l) => l.trim()).filter((l) => sourceIds.has(l)))].slice(0, 8)
  return TaskBriefing.parse({
    what,
    why: clip(raw.why, 600),
    doneWhen: clip(raw.doneWhen, 400),
    how: texts(raw.how, 300, 5),
    facts,
    links,
    next: clip(raw.next, 200) || null,
    questions: texts(raw.questions, 160, 3),
    diagram: cleanDiagram(raw.diagram),
  })
}

function cleanDiagram(d: BriefingModelOutput['diagram']): BriefingDiagram | null {
  if (!d) return null
  const seen = new Set<string>()
  const nodes = d.nodes
    .map((n) => ({ id: clip(n.id, 24), label: clip(n.label, 60) }))
    .filter((n) => n.id && n.label && !seen.has(n.id) && seen.add(n.id))
    .slice(0, 8)
  if (nodes.length < 2) return null
  const ids = new Set(nodes.map((n) => n.id))
  const edges = d.edges
    .filter((e) => ids.has(e.from.trim()) && ids.has(e.to.trim()) && e.from.trim() !== e.to.trim())
    .map((e) => ({ from: e.from.trim(), to: e.to.trim(), label: clip(e.label, 40) || null }))
    .slice(0, 10)
  return { nodes, edges }
}

/** A requester's briefing: the four tiles only; no sources, facts, links or suggestions (no AI internals). */
export const requesterBriefing = (b: TaskBriefing): TaskBriefing => ({ ...b, facts: [], links: [], questions: [], diagram: null })

/**
 * Why the page shows the plain briefing: the project does not use AI, the item is a sensitive defect or a
 * restricted request (patient data, access; D6), the AI budget is spent, AI is not set up, the day's briefings are
 * used up, the call failed, or the template turned the AI briefing off for this task (`off`).
 */
export const BRIEFING_PLAIN_REASONS = ['no_ai', 'sensitive', 'restricted', 'budget', 'unavailable', 'limit', 'failed', 'off'] as const
export const BriefingPlainReason = z.enum(BRIEFING_PLAIN_REASONS)
export type BriefingPlainReason = z.infer<typeof BriefingPlainReason>

/** Whether a reason means the item never gets AI (no ถาม AI either, the grey "ไม่ใช้ AI" briefing). */
export const briefingWithheld = (r: BriefingPlainReason | null | undefined) => r === 'no_ai' || r === 'sensitive' || r === 'restricted'

export const TaskBriefingResponse = z.object({
  /** `ready`: `briefing` is current. `pending`: one is being made (show `briefing` if any, else the plain one). */
  state: z.enum(['ready', 'pending', 'plain']),
  reason: BriefingPlainReason.nullable(),
  briefing: TaskBriefing.nullable(),
  /** The briefing shown was made from older inputs (a newer one is coming, or the day's briefings are used up). */
  stale: z.boolean(),
  /** What it was made from (staff only; empty for a requester). */
  sources: z.array(BriefingSource),
  updatedAt: z.string().nullable(),
  refreshesLeft: z.number().int(),
  canAsk: z.boolean(),
})
export type TaskBriefingResponse = z.infer<typeof TaskBriefingResponse>

/** ถาม AI: one question, with the last few turns. */
export const TaskAskInput = z.object({
  question: z.string().trim().min(1).max(500),
  history: z
    .array(z.object({ question: z.string().max(500), answer: z.string().max(2000) }))
    .max(ASK_HISTORY_TURNS)
    .default([]),
})
export type TaskAskInput = z.infer<typeof TaskAskInput>

export const AskModelOutput = z.object({
  answer: z.array(z.string()),
  sources: z.array(z.string()),
  /** The question needs the code, the systems or a long look: hand it to the agent task panel. */
  handoff: z.boolean(),
})
export type AskModelOutput = z.infer<typeof AskModelOutput>

export const TaskAskResponse = z.object({
  /** Paragraphs of plain text (drawn as text, never as HTML or markdown). */
  answer: z.array(z.string().max(1200)).max(6),
  sources: z.array(BriefingSource),
  handoff: z.boolean(),
  left: z.number().int(),
  /** 1.64.0: the AI looked things up step by step (the run in the work log; its steps, labels only). */
  runId: z.string().uuid().nullable().default(null),
  steps: z.array(ChatStep).default([]),
  /** The kept question (1.117.22): the same id in `TaskAskHistory`. */
  id: z.string().uuid().nullable().default(null),
})
export type TaskAskResponse = z.infer<typeof TaskAskResponse>

/** 1.117.22: a question to ถาม AI kept with its answer, so it is there when the person comes back to the task. */
export const TaskAskTurn = TaskAskResponse.omit({ left: true, runId: true }).extend({ question: z.string() })
export type TaskAskTurn = z.infer<typeof TaskAskTurn>

/** `GET /tasks/:id/ask`: the caller's own recent questions on the task, oldest first. */
export const TaskAskHistory = z.object({
  turns: z.array(TaskAskTurn),
  /** The question still being answered (the page may have been closed meanwhile). */
  running: z.object({ question: z.string() }).nullable(),
  /** The newest question, when it failed a short while ago, and why. */
  failed: z.object({ question: z.string(), reason: z.string() }).nullable(),
  left: z.number().int(),
})
export type TaskAskHistory = z.infer<typeof TaskAskHistory>

/** The model's answer trimmed for the page: paragraphs shortened, sources limited to those it was given. */
export function cleanAnswer(raw: AskModelOutput, sources: readonly BriefingSource[]): Omit<TaskAskResponse, 'left' | 'runId' | 'steps' | 'id'> {
  const byId = new Map(sources.map((s) => [s.id, s]))
  const cited = [...new Set(raw.sources.map((s) => s.trim()))].map((id) => byId.get(id)).filter((s): s is BriefingSource => !!s)
  return { answer: texts(raw.answer, 1200, 6), sources: cited.slice(0, 6), handoff: raw.handoff }
}
