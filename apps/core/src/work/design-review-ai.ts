import { createHash } from 'node:crypto'
import {
  DESIGN_REVIEW_AREAS,
  DESIGN_REVIEW_QUESTIONS_MAX,
  DESIGN_REVIEW_RESOLUTION_MAX,
  DESIGN_REVIEW_ROUNDS_MAX,
  DesignReviewArea,
  DesignReviewSeverity,
  findTemplateTask,
  taskInputKeys,
  taskOutput,
  teamLanguageRule,
  workingLanguageRule,
  WorkspaceModel,
  type DesignReviewBody,
  type DesignReviewGap,
  type LanguageSettings,
} from '@yoda/shared'
import { and, asc, eq, isNull } from 'drizzle-orm'
import { z } from 'zod'
import type { AppDeps } from '../app.js'
import type { Db, Tx } from '../db/client.js'
import { discussions, tasks, workItems, workspaces } from '../db/schema.js'
import { buildContextPack, fence, renderContextPack } from '../knowledge/context-pack.js'
import { hasDesignElements, openPins, requirementSource } from '../workspace/design.js'
import { versionOf } from '../workspace/service.js'
import { modelForPrompt } from '../workspace/turn.js'
import { DATA_RULES } from './briefing.js'
import { taskDefinition } from './engine.js'

/** What the deep design review reads, what it is told and how its answers are read (docs/design/design-review-qa.md). */

type TaskRow = typeof tasks.$inferSelect
type ItemRow = typeof workItems.$inferSelect

const PACK_CHARS = 60_000
const MODEL_CHARS = 60_000
const RESULT_CHARS = 6000
const RESULTS_MAX = 24_000
const DISCUSSIONS_MAX = 20
const PINS_SHOWN = 40
/** Answers shown of a question that is only context; the one being checked shows all of them. */
const OPEN_TURNS = 2

const clip = (s: string, max: number) => (s.length > max ? `${s.slice(0, max)}\n…[truncated]` : s)
const short = (s: string, max: number) => {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

// ---------------------------------------------------------------------------------------------------------------
// The material

/**
 * What the design stands on now: any saved design version, a newly agreed requirement, accepted work and the item's own
 * words. Another value than the one a review read means the review is out of date. Cheap: no model is loaded.
 */
export async function designBasis(db: Db | Tx, item: Pick<ItemRow, 'id' | 'title' | 'description'>): Promise<{ basis: string; designN: number | null }> {
  const rows = await db.select({ id: workspaces.id, kind: workspaces.kind, headN: workspaces.headN, agreedN: workspaces.agreedN }).from(workspaces).where(eq(workspaces.workItemId, item.id)).orderBy(asc(workspaces.id))
  const accepted = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.workItemId, item.id), eq(tasks.state, 'accepted'), isNull(tasks.supersededAt)))
    .orderBy(asc(tasks.id))
  const design = rows.find((w) => w.kind === 'design')
  const seen = rows.map((w) => [w.id, w.kind === 'design' ? w.headN : (w.agreedN ?? w.headN)])
  const basis = createHash('sha256').update(JSON.stringify([item.title, item.description, seen, accepted.map((a) => a.id)])).digest('hex')
  return { basis, designN: design?.headN ?? null }
}

export type DesignMaterial = { text: string; gaps: DesignReviewGap[] }

/** The design model with the requirement it carries, its open comments and the item's discussions, as prompt sections. */
export async function designParts(db: Db, item: Pick<ItemRow, 'id'>, modelChars: number): Promise<{ parts: string[]; designed: boolean; required: boolean }> {
  const parts: string[] = []
  const [ws] = await db.select().from(workspaces).where(and(eq(workspaces.workItemId, item.id), eq(workspaces.kind, 'design')))
  const model = ws ? WorkspaceModel.parse((await versionOf(db, ws.id, ws.headN)).model) : null
  const requirement = model ?? (await requirementSource(db, item.id)).model
  const designed = !!model && hasDesignElements(model)
  if (ws && designed) {
    const agreed = ws.agreedN === ws.headN ? 'the agreed version' : ws.agreedN ? `edited since version ${ws.agreedN} was agreed` : 'no version agreed yet'
    parts.push(`# Design model, version ${ws.headN} (${agreed}), with the requirement it is based on (JSON; cite its element ids)\n\n${fence(modelForPrompt(requirement, modelChars))}`)
    const pins = await openPins(db, ws.id)
    if (pins.length) parts.push(`# Open comments on the design\n\n${fence(pins.slice(0, PINS_SHOWN).map((p) => `${p.elementId}: ${short(p.text, 500)}`).join('\n'))}`)
  } else if (requirement.stories.length) {
    parts.push(`# Requirement model (JSON; cite its element ids)\n\n${fence(modelForPrompt(requirement, modelChars))}`)
  }

  const talks = await db.select().from(discussions).where(eq(discussions.workItemId, item.id)).orderBy(asc(discussions.createdAt)).limit(DISCUSSIONS_MAX)
  if (talks.length) {
    parts.push(`# Discussions of this work item\n\n${fence(talks.map((d) => `${short(d.question, 400)}${d.details ? `\n${clip(d.details, 800)}` : ''}\n${d.decision ? `Decided: ${clip(d.decision, 800)}` : `Not decided (${d.state})`}`).join('\n\n'))}`)
  }
  return { parts, designed, required: requirement.stories.length > 0 }
}

/** Everything the project's AI may read about the design: the task's context pack, then what the pack leaves out. */
export async function designMaterial(deps: Pick<AppDeps, 'db' | 'ai'>, task: TaskRow, item: ItemRow): Promise<DesignMaterial> {
  const { db } = deps
  const { pack } = await buildContextPack(deps, task.id, { maxChars: PACK_CHARS })
  const parts = [renderContextPack(pack)]

  // Accepted work the task does not take as an input: the requirements, the scope sign-off, the look at the old system.
  const def = (await taskDefinition(db, task, item)) ?? undefined
  const rows = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.workItemId, item.id), eq(tasks.state, 'accepted'), isNull(tasks.supersededAt)))
    .orderBy(asc(tasks.createdAt))
  const shown = new Set(taskInputKeys(def, task.stepKey, task.templateTaskKey))
  const outputs = new Set<string>()
  const others: string[] = []
  let room = RESULTS_MAX
  for (const r of rows) {
    const tt = findTemplateTask(def, r.stepKey, r.templateTaskKey)
    const text = r.result?.text?.trim()
    if (!text || !tt) continue
    const kind = def && taskOutput(def, tt)
    if (kind) outputs.add(kind)
    if (room <= 0 || shown.has(r.templateTaskKey)) continue
    const cut = clip(text, Math.min(RESULT_CHARS, room))
    room -= cut.length
    others.push(`### ${short(tt.title.en, 200)} (step ${r.stepKey}${r.role === 'REQUESTER' ? ', by the requester' : ''})\n\n${fence(cut)}`)
  }
  if (others.length) parts.push(`# Other accepted results of this work item\n\n${others.join('\n\n')}`)

  const design = await designParts(db, item, MODEL_CHARS)
  parts.push(...design.parts)
  const gaps: DesignReviewGap[] = []
  if (!design.designed && !outputs.has('design')) gaps.push('design')
  if (!design.required && !outputs.has('requirements')) gaps.push('requirements')
  if (gaps.length) parts.push(`# Not available\n\nThe work item has no ${gaps.map((g) => (g === 'design' ? 'design document or design model' : 'written requirements')).join(' and no ')}.`)
  return { text: parts.join('\n\n'), gaps }
}

// ---------------------------------------------------------------------------------------------------------------
// The review

/** Lenient: `cleanReview` trims it, so a long or oddly labelled answer is kept instead of failing. */
export const ReviewOutput = z.object({
  summary: z.string(),
  clear: z.array(z.string()),
  risks: z.array(z.object({ title: z.string(), detail: z.string(), area: z.string(), severity: z.string(), source: z.string() })),
  decisions: z.array(z.string()),
  missing: z.array(z.string()),
  confidence: z.string(),
  keep: z.array(z.number()).describe('Numbers of the open questions that still matter as they are'),
  obsolete: z.array(z.number()).describe('Numbers of settled questions the material now contradicts'),
  questions: z.array(
    z.object({ question: z.string(), why: z.string(), area: z.string(), severity: z.string(), options: z.array(z.string()), source: z.string() }),
  ),
})
export type ReviewOutput = z.infer<typeof ReviewOutput>

const area = (s: string): DesignReviewArea => DesignReviewArea.safeParse(s.trim().toLowerCase().replace(/[\s-]+/g, '_')).data ?? 'other'
const severity = (s: string): DesignReviewSeverity => DesignReviewSeverity.safeParse(s.trim().toLowerCase()).data ?? 'important'
const RANK: Record<DesignReviewSeverity, number> = { blocker: 0, important: 1, minor: 2 }
const list = (xs: readonly string[], max: number, chars = 600) => xs.map((x) => short(x, chars)).filter(Boolean).slice(0, max)

export type NewQuestion = { question: string; why: string; area: DesignReviewArea; severity: DesignReviewSeverity; options: string[]; source: string }
export type CleanReview = { body: DesignReviewBody; questions: NewQuestion[]; keep: Set<number>; obsolete: Set<number> }

/** The review as kept, or null when it says nothing. The most severe questions come first, at most the limit. */
export function cleanReview(out: ReviewOutput): CleanReview | null {
  const summary = clip(out.summary.trim(), 2000)
  if (!summary) return null
  const seen = new Set<string>()
  const questions = out.questions
    .map((q) => ({ question: short(q.question, 1000), why: short(q.why, 600), area: area(q.area), severity: severity(q.severity), options: list(q.options, 5, 300), source: short(q.source, 300) }))
    .filter((q) => q.question && !seen.has(q.question) && seen.add(q.question))
    .sort((a, b) => RANK[a.severity] - RANK[b.severity])
    .slice(0, DESIGN_REVIEW_QUESTIONS_MAX)
  const risks = out.risks
    .map((r) => ({ title: short(r.title, 200), detail: short(r.detail, 1000), area: area(r.area), severity: severity(r.severity), source: short(r.source, 300) }))
    .filter((r) => r.title)
    .sort((a, b) => RANK[a.severity] - RANK[b.severity])
    .slice(0, 15)
  return {
    body: { summary, clear: list(out.clear, 10), risks, decisions: list(out.decisions, 15), missing: list(out.missing, 10, 300), confidence: out.confidence.trim().toLowerCase() === 'low' ? 'low' : 'high' },
    questions,
    keep: new Set(out.keep),
    obsolete: new Set(out.obsolete),
  }
}

const ROLE = 'You are a senior software architect of a hospital IT department. You review a system design before it is approved, with the people who designed it, so that a developer (often an AI) can build it without guessing.'

export function reviewSystem(l: LanguageSettings): string {
  return [
    ROLE,
    workingLanguageRule(l),
    teamLanguageRule(l, 'Every text in your answer (summary, clear, risks, decisions, missing, questions, why, options)'),
    'Work as in a brainstorming and critical review session, and do this thinking before you answer:',
    '1. Say to yourself what the design is for: its goal, its users, its constraints, and how anyone will know it works.',
    '2. List the assumptions it makes without saying so, and test each against the requirements, the feasibility review, the existing system and the earlier decisions.',
    '3. Walk every story and flow through the design from start to end: what is read, written and shown, who may do it, what happens when it is empty, wrong, late, repeated, done twice at once, or half done.',
    '4. Look for what two parts say differently, and for what one part needs and no part provides.',
    '5. Consider at least one other way for each major choice. Raise it only when the difference matters here.',
    '6. Ask what will hurt later: data already in the system and its migration, security, access and patient data, other systems, load and failure, how each criterion will be tested, rollout and the way back.',
    'Do not rubber-stamp: praise is not a finding. Do not pad either: a sound design may leave few questions, or none.',
    'Then write:',
    '- summary: two or three sentences: what is up for approval and how ready it is to build.',
    '- clear: what is settled well enough to build as it stands, one short line each.',
    '- risks: gaps, contradictions and risks you found, each with what could go wrong.',
    '- decisions: choices the design already makes that development must follow, one line each.',
    `- questions: at most ${DESIGN_REVIEW_QUESTIONS_MAX}, one for each real gap whose answer changes what gets built. Each asks one thing, about a named part of this design, and can be answered in a sentence or two. "why" says what depends on it. "options" offers two to four concrete answers when there are natural ones, else []. Never ask what the material already answers, and never ask something that would fit any project.`,
    '- missing: material you needed and did not have.',
    `"area" is one of ${DESIGN_REVIEW_AREAS.join(', ')}. "severity" is blocker (development cannot start without it), important (rework is likely) or minor.`,
    '"source" names where it comes from: the section or file title, or the element ids (US-3, TB-2). Every risk and question has one.',
    'When earlier questions are given: put in "keep" the numbers of the open ones that still matter (do not write them again); an open one left out is closed. Settled ones stay settled: do not ask them again. When the material now contradicts a settled one, put its number in "obsolete" and ask a new question that says what changed. Otherwise both lists are [].',
    'You advise only: never approve or reject the design, and never say which the person should do.',
    ...DATA_RULES,
    'Content marked [UNVERIFIED DRAFT] has not been confirmed by the team: say so where you rely on it.',
    '"confidence" is "high", or "low" when the material was too thin for a real review.',
  ].join('\n')
}

// ---------------------------------------------------------------------------------------------------------------
// Checking answers

export const CheckOutput = z.object({
  results: z.array(
    z.object({
      n: z.number().describe('The question number'),
      verdict: z.string().describe('"resolved" or "follow_up"'),
      resolution: z.string().describe('When resolved: the conclusion in one line; else ""'),
      followUp: z.string().describe('When follow_up: the one question still open; else ""'),
      options: z.array(z.string()),
    }),
  ),
})
export type CheckOutput = z.infer<typeof CheckOutput>

export type Checked = { verdict: 'resolved'; resolution: string } | { verdict: 'follow_up'; ask: string; options: string[] }

/** The AI's word on each question it was asked about; a question it left out, or answered with nothing, is absent. */
export function cleanChecks(out: CheckOutput): Map<number, Checked> {
  const map = new Map<number, Checked>()
  for (const r of out.results) {
    const resolution = short(r.resolution, DESIGN_REVIEW_RESOLUTION_MAX)
    const ask = short(r.followUp, 1000)
    if (r.verdict.trim().toLowerCase() === 'resolved') {
      if (resolution) map.set(r.n, { verdict: 'resolved', resolution })
    } else if (ask) map.set(r.n, { verdict: 'follow_up', ask, options: list(r.options, 5, 300) })
  }
  return map
}

export function checkSystem(l: LanguageSettings): string {
  return [
    ROLE,
    'You asked the team questions about the design. Judge only the new answers, each against the design, the requirements and what was already settled.',
    workingLanguageRule(l),
    teamLanguageRule(l, 'Every text in your answer'),
    'For each question marked CHECK THIS return one result with its number:',
    '- "resolved" when a developer could now build that part without guessing. "resolution" states the conclusion in one line, as a rule to follow (not "the team said…"), with the values and names the answer gives. Add nothing the team did not say.',
    '- "follow_up" when the answer is unclear, covers only part of the question, contradicts the design or something already settled, or opens a new gap. "followUp" asks the one thing still needed, and says in a few words what was not enough. Do not repeat the first question.',
    'A clear decision to leave something out, or to decide it later with who and when, resolves the question: write it as such.',
    'An answer you would have chosen differently is still an answer. Follow up only when it would break something the material states.',
    `A question gets at most ${DESIGN_REVIEW_ROUNDS_MAX} answers, and people answer each one: ask again only when it changes what gets built.`,
    'You advise only: never approve or reject the design.',
    ...DATA_RULES,
  ].join('\n')
}

export type Thread = { n: number; question: string; ask: string; state: string; resolution: string | null; turns: { ask: string; text: string }[] }

/** The findings of an earlier look, fenced. */
export function renderFindings(b: DesignReviewBody): string {
  const list = (title: string, rows: string[]) => (rows.length ? `${title}:\n${rows.map((r) => `- ${r}`).join('\n')}` : '')
  return fence([b.summary, list('Risks', b.risks.map((r) => `[${r.severity}] ${r.title}: ${r.detail} (${r.source})`)), list('Decisions to follow', b.decisions), list('Clear', b.clear)].filter(Boolean).join('\n\n'))
}

/** The questions so far, fenced: people wrote the answers. */
export function renderThreads(threads: readonly Thread[], checking = false): string {
  return threads
    .map((q) => {
      const mark = q.state === 'resolved' ? 'settled' : checking && q.state === 'checking' ? 'CHECK THIS' : 'open'
      const talk = q.state === 'resolved' ? [`Conclusion: ${q.resolution ?? ''}`] : (mark === 'open' ? q.turns.slice(-OPEN_TURNS) : q.turns).map((t) => `You asked: ${t.ask}\nThe team answered: ${t.text}`)
      if (q.state === 'open') talk.push(`Now asked: ${q.ask}`)
      return `## Question ${q.n} (${mark})\n\n${fence([q.question, ...talk].join('\n\n'))}`
    })
    .join('\n\n')
}
