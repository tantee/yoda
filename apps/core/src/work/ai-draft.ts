import {
  aiDraftView,
  cleanViewData,
  isDesignApproval,
  LIVE_AGENT_TASK_STATES,
  machineNotes,
  NOTE_ESCAPE_RULE,
  suggestedViewData,
  TASK_AI_DRAFT_DAILY_RUNS,
  TaskAiDraftReason,
  TaskViewData,
  teamLanguageRule,
  workingLanguageRule,
  type AgentResult,
  type AiDraftView,
  type LanguageSettings,
  type Me,
  type TaskAiDraftResponse,
  type TaskWithContext,
} from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import { minutesUse, overBudget } from '../agent-tasks/budget.js'
import { builtIn } from '../agent-tasks/presets.js'
import { cancelAgentTaskBySystem, insertAgentTask, taskRepos } from '../agent-tasks/service.js'
import type { AppDeps } from '../app.js'
import { HttpError, invalidState } from '../auth/plugin.js'
import { DRAFT_MAX_OUTPUT_TOKENS, parseDraftMeta } from '../ai/drafter.js'
import { AiFailed, AiRefused, errorSummary } from '../ai/gateway.js'
import { projectLanguages } from '../ai/language.js'
import { viewPrompt } from '../ai/prompts.js'
import { agentRunnerOnline } from '../ai/steps.js'
import type { Db, Tx } from '../db/client.js'
import { agentTasks, projects, taskAiDrafts, tasks, workItems } from '../db/schema.js'
import { buildContextPack, renderContextPack } from '../knowledge/context-pack.js'
import { lockProject } from '../projects/access.js'
import { bangkokDay, briefingMaterial, DATA_RULES } from './briefing.js'
import { onRecordedEvent, runWork } from './context.js'
import { taskDefinition } from './engine.js'
import { tasksWithContext } from './queries.js'

/**
 * The AI's draft of a person's task (docs/design/task-ai-draft.md): once a human, review or approval task has an
 * assignee, Yoda drafts it in the background, so nobody starts from a blank form. The project's deep AI model writes
 * it; without one a read-only runner does; without either there is none. The draft is kept apart from what the person
 * typed, holds nothing that is theirs to say (`suggestedViewData`), and is never submitted by itself.
 */

export type TaskAiDraftDeps = Pick<AppDeps, 'db' | 'ai' | 'bus' | 'jobs' | 'config'>

type TaskRow = typeof tasks.$inferSelect
type Row = typeof taskAiDrafts.$inferSelect

const ACTIVE = ['open', 'in_progress']
/** Working states older than this lost their job (a crash, a queue outage): the assignee's next visit queues it again. */
const PENDING_STALE_MS = 30 * 60_000
const TEXT_MAX = 50_000
/** The `model` of a draft a runner wrote. */
const BY_RUNNER = 'agent:runner'
const MISSING_MAX = 10
/** An agent task's goal is at most 4000 characters. */
const GOAL_MAX = 4000

/**
 * May this task have an AI draft at all? Cheap (no AI, no search). Left out: AI tasks (drafted as such), gates Yoda
 * completes, tasks worked in a workspace that has its own AI draft, and what a requester does themselves (answers,
 * trying it out): only they know it. A requester's approval gets a summary to decide with.
 */
async function mayDraft(db: Db | Tx, task: TaskRow): Promise<boolean> {
  if (task.type === 'ai' || task.executor === 'ai' || !task.assigneeId || !ACTIVE.includes(task.state) || task.supersededAt) return false
  if (task.role === 'REQUESTER' && task.type === 'human') return false
  const [ctx] = await db
    .select({ noAi: projects.noAi, status: projects.status, item: workItems })
    .from(workItems)
    .innerJoin(projects, eq(projects.id, workItems.projectId))
    .where(eq(workItems.id, task.workItemId))
  if (!ctx || ctx.noAi || ctx.status !== 'active' || ctx.item.state !== 'active') return false
  const def = await taskDefinition(db, task, ctx.item)
  const tt = def?.steps.find((s) => s.key === task.stepKey)?.tasks.find((t) => t.key === task.templateTaskKey)
  // The approval of a design has the deep review with its questions instead (design-review.ts).
  return !!tt && !tt.gate && !(task.type === 'human' && tt.workspace) && !isDesignApproval({ ...tt, type: task.type })
}

async function taskRow(db: Db | Tx, taskId: string): Promise<TaskRow | null> {
  const [t] = await db.select().from(tasks).where(eq(tasks.id, taskId))
  return t ?? null
}

/** The task's first draft asked for; false when the task has had one (one automatic draft per attempt). */
async function askFirst(db: Db | Tx, taskId: string): Promise<boolean> {
  const rows = await db.insert(taskAiDrafts).values({ taskId, state: 'pending', day: bangkokDay(), requestedAt: new Date() }).onConflictDoNothing().returning({ id: taskAiDrafts.taskId })
  return rows.length > 0
}

// The draft follows the task's own events, whichever path assigned or ended it.
onRecordedEvent(['task.assigned', 'task.accepted', 'task.rejected'], async (ctx, e) => {
  if (!e.taskId) return
  if (e.type === 'task.assigned') {
    const task = await taskRow(ctx.tx, e.taskId)
    if (task && (await mayDraft(ctx.tx, task)) && (await askFirst(ctx.tx, task.id))) ctx.jobs.push({ name: 'task-ai-draft', id: task.id })
    return
  }
  // The task ended: its draft goes. One a runner still writes is dropped by the job, which stops the runner.
  const [row] = await ctx.tx.select({ state: taskAiDrafts.state }).from(taskAiDrafts).where(eq(taskAiDrafts.taskId, e.taskId))
  if (row?.state === 'runner') ctx.jobs.push({ name: 'task-ai-draft', id: e.taskId })
  else if (row) await ctx.tx.delete(taskAiDrafts).where(eq(taskAiDrafts.taskId, e.taskId))
})

// ---------------------------------------------------------------------------------------------------------------
// The page

const NONE: TaskAiDraftResponse = { state: 'none', reason: null, draft: null, runsLeft: 0, mine: false }

function respond(row: Row | null, task: TaskRow, me: Me): TaskAiDraftResponse {
  if (!row) return NONE
  const mine = task.assigneeId === me.id
  const requester = task.role === 'REQUESTER' || !me.isStaff
  const reason = TaskAiDraftReason.safeParse(row.reason).data ?? null
  const draft =
    row.data || row.text
      ? {
          data: row.data ?? null,
          text: row.text,
          confidence: requester ? null : ((row.confidence as 'high' | 'low' | null) ?? null),
          missing: requester ? [] : row.missing,
          byRunner: !requester && row.model === BY_RUNNER,
          updatedAt: (row.updatedAt ?? row.requestedAt).toISOString(),
        }
      : null
  let state = row.state as TaskAiDraftResponse['state'] | 'discarded'
  if (state === 'discarded') state = 'none'
  // A rule kept the task from the AI, or a requester would read why Yoda's AI did not work: nothing shows.
  else if ((state === 'skipped' || state === 'failed') && (!reason || requester)) state = draft ? 'ready' : 'none'
  const used = row.day === bangkokDay() ? row.runs : 0
  const silent = row.state === 'skipped' && !reason
  return { state, reason: requester ? null : reason, draft, runsLeft: mine && !requester && !silent ? Math.max(0, TASK_AI_DRAFT_DAILY_RUNS - used) : 0, mine }
}

const load = async (db: Db | Tx, taskId: string): Promise<Row | null> => (await db.select().from(taskAiDrafts).where(eq(taskAiDrafts.taskId, taskId)))[0] ?? null

/** Rules that keep the item's text from the AI (as the briefing: noAi project, sensitive defect, restricted request). */
const withheld = async (db: Db, taskId: string): Promise<boolean> => 'withheld' in (await briefingMaterial(db, taskId))

/**
 * GET /tasks/:id/ai-draft. The assignee's visit also asks for the first draft of a task assigned before this existed,
 * and picks up a run whose job was lost. Never waits on the AI.
 */
export async function taskAiDraft(deps: TaskAiDraftDeps, me: Me, taskId: string): Promise<TaskAiDraftResponse> {
  const { db } = deps
  const task = await taskRow(db, taskId)
  if (!task || !(await mayDraft(db, task))) return NONE
  let row = await load(db, taskId)
  if (!row && task.assigneeId !== me.id) return NONE
  if (await withheld(db, taskId)) {
    // Made before the item became sensitive or restricted: not kept.
    if (row) await db.delete(taskAiDrafts).where(eq(taskAiDrafts.taskId, taskId))
    return NONE
  }
  if (!row) {
    if (await askFirst(db, taskId)) await deps.jobs.send('task-ai-draft', { id: taskId })
    row = await load(db, taskId)
  } else if (task.assigneeId === me.id && (await lost(db, row))) {
    await deps.jobs.send('task-ai-draft', { id: taskId })
  }
  return respond(row, task, me)
}

async function lost(db: Db, row: Row): Promise<boolean> {
  if (row.state === 'pending') return Date.now() - row.requestedAt.getTime() > PENDING_STALE_MS
  return row.state === 'runner' && !(await runnerWorks(db, row))
}

async function runnerWorks(db: Db | Tx, row: Row): Promise<boolean> {
  if (!row.agentTaskId) return false
  const [a] = await db.select({ state: agentTasks.state }).from(agentTasks).where(eq(agentTasks.id, row.agentTaskId))
  return !!a && (LIVE_AGENT_TASK_STATES as readonly string[]).includes(a.state)
}

async function requireMine(db: Db | Tx, me: Me, taskId: string): Promise<TaskRow> {
  const task = await taskRow(db, taskId)
  if (!task || task.assigneeId !== me.id || !(await mayDraft(db, task))) throw invalidState()
  return task
}

/** "ร่างใหม่": the assignee asks for another draft, within the day's limit. The last one stays until it is ready. */
export async function redraftTask(deps: TaskAiDraftDeps, me: Me, taskId: string): Promise<TaskAiDraftResponse> {
  const { db } = deps
  const task = await requireMine(db, me, taskId)
  if (task.role === 'REQUESTER' || (await withheld(db, taskId))) throw invalidState('ai_draft_unavailable')
  const send = await db.transaction(async (tx) => {
    if (await askFirst(tx, taskId)) return true
    const [row] = await tx.select().from(taskAiDrafts).where(eq(taskAiDrafts.taskId, taskId)).for('update')
    if (!row) throw invalidState()
    if (row.state === 'pending' || row.state === 'runner') return false
    const day = bangkokDay()
    const used = row.day === day ? row.runs : 0
    if (used >= TASK_AI_DRAFT_DAILY_RUNS) throw new HttpError(429, { error: 'rate_limited', reason: 'ai_draft_limit' })
    await tx.update(taskAiDrafts).set({ state: 'pending', reason: null, agentTaskId: null, day, runs: used + 1, requestedAt: new Date() }).where(eq(taskAiDrafts.taskId, taskId))
    return true
  })
  if (send) await deps.jobs.send('task-ai-draft', { id: taskId })
  return respond(await load(db, taskId), task, me)
}

/** The assignee does not want the draft: it goes, and a runner still writing it stops. The day's count stays. */
export async function discardTaskAiDraft(deps: TaskAiDraftDeps, me: Me, taskId: string): Promise<TaskAiDraftResponse> {
  const { db } = deps
  const task = await requireMine(db, me, taskId)
  const stopped = await db.transaction(async (tx) => {
    const [row] = await tx.select().from(taskAiDrafts).where(eq(taskAiDrafts.taskId, taskId)).for('update')
    if (!row) return null
    await tx
      .update(taskAiDrafts)
      .set({ state: 'discarded', reason: null, data: null, text: '', confidence: null, missing: [], updatedAt: null })
      .where(eq(taskAiDrafts.taskId, taskId))
    return row.state === 'runner' ? row.agentTaskId : null
  })
  if (stopped) await cancelAgentTaskBySystem(deps, stopped, 'ai_draft_discarded')
  return respond(await load(db, taskId), task, me)
}

// ---------------------------------------------------------------------------------------------------------------
// The prompt

const VIEW_NOTES: Record<Exclude<AiDraftView, 'requirements' | 'test-cases'>, { example: string; rule: string }> = {
  intake: {
    example: '{"view":"intake","version":1,"fields":[{"key":"system","label":"…","value":"…"}],"gaps":[{"text":"…","ask":true}]}',
    rule: 'Field keys are type, system, requester, urgency, users and wantedBy, with a value only when the material states it; "gaps" are the questions the requester still has to answer.',
  },
  design: {
    example: '{"view":"design","version":1,"sections":[{"key":"overview","verdict":null,"comment":"…"}],"diagram":null}',
    rule: 'Sections are overview, screens, data, api and risks: put the findings on each part in its "comment"; "verdict" stays null, the person gives it.',
  },
  'code-review': {
    example: '{"view":"code-review","version":1,"checks":[],"comments":[{"file":"src/a.ts","line":12,"text":"…"}]}',
    rule: '"comments" are the points worth raising with the developer, with file and line only when you have seen them (else file "" and line null); "checks" stays empty, the reviewer ticks them.',
  },
  verify: {
    example: '{"view":"verify","version":1,"cases":[{"id":"TC-1","title":"…","status":"not-run","note":"…"}]}',
    rule: 'One entry for each test case in the inputs, with its own id; "note" says how to run it and what to watch for; "status" is always not-run, since nobody has tested it yet.',
  },
  deploy: {
    example: '{"view":"deploy","version":1,"steps":[{"text":"…","doneAt":null}],"links":[],"rollback":null}',
    rule: '"steps" is the runbook in order for this change, with the checks and the way back; no step is done yet; "links" only holds addresses the material gives.',
  },
}

function fieldsRule(view: AiDraftView, l: LanguageSettings): string {
  if (view === 'requirements' || view === 'test-cases') return viewPrompt(view, l)
  const { example, rule } = VIEW_NOTES[view]
  return [
    '',
    'The page has a form for this task. Before the meta note, add exactly one more machine-readable line that fills it, as compact JSON on one line:',
    `<!--yoda-view ${example}-->`,
    rule,
    NOTE_ESCAPE_RULE,
  ].join('\n')
}

type DraftTask = Pick<TaskWithContext, 'type' | 'role' | 'view' | 'title' | 'instructions' | 'checklist'>

/** What to write, by the kind of task: findings for a decision, the work itself otherwise. */
function kindRules(t: DraftTask): string[] {
  return t.type === 'human'
    ? [
        'Write the result the task asks for, as complete as the material allows, ready for the person to edit.',
        'You have only read the material: never write that something was tested, deployed, run, agreed or seen. Where only the person can know (a result, a date, a choice), leave a clearly marked blank.',
      ]
    : [
        'The task is a review or an approval, and the decision is the person\'s: never decide, and never recommend to approve or to reject.',
        'Write what helps them decide: a two-sentence summary of what is up for decision; the findings, most important first, each with where it comes from; what does not match the request, requirements or design; what the material does not show and they should check themselves.',
      ]
}

export function aiDraftSystem(t: DraftTask, l: LanguageSettings): string {
  const view = aiDraftView(t.view)
  return [
    t.role === 'REQUESTER'
      ? 'You prepare a short summary for the person who requested a piece of work from a hospital IT department, before they decide on it. They are not IT staff: use everyday words, and never mention internal team steps, code or systems they do not use.'
      : 'You prepare the first draft of one task for a member of a hospital IT department. They check it, edit it and hand it in themselves.',
    workingLanguageRule(l),
    teamLanguageRule(l, 'The draft'),
    ...kindRules(t),
    ...DATA_RULES,
    'Content marked [UNVERIFIED DRAFT] has not been confirmed by the team: say so where you rely on it.',
    'Output Markdown only, with no preamble or closing remarks.',
    view ? fieldsRule(view, l) : '',
    'End with exactly one final line, a machine-readable note that is removed before anyone reads the draft:',
    '<!--meta {"confidence":"high","missing":[]}-->',
    'Use "low" when you are unsure; list in "missing", as short phrases in the language of the draft, what you needed and did not have.',
    NOTE_ESCAPE_RULE,
  ]
    .filter(Boolean)
    .join('\n')
}

const doneWhen = (t: DraftTask) => (t.checklist.length ? `Done when:\n${t.checklist.map((c) => `- ${c.en.replace(/\s+/g, ' ')}`).join('\n')}` : '')

/** The runner's goal: the same rules in short. Its brief already holds the work item and the earlier steps' results. */
export function aiDraftGoal(t: DraftTask, l: LanguageSettings): string {
  const view = aiDraftView(t.view)
  const fields =
    view && view !== 'requirements' && view !== 'test-cases'
      ? `End the report with one fenced block that fills the task's form, in this shape:\n\`\`\`yoda-view\n${VIEW_NOTES[view].example}\n\`\`\`\n${VIEW_NOTES[view].rule}`
      : ''
  const head = `Prepare the first draft of a task a person will check, edit and hand in themselves: ${t.title.en}`
  const rest = [
    doneWhen(t),
    ...kindRules(t),
    'The report is the draft itself, not a description of it. Read the code the task is about; when the inputs name a branch or merge request, read that branch (git log, git diff against the default branch).',
    'Read only: never change a repository, run a migration or write data. Never copy personal or patient data.',
    teamLanguageRule(l, 'The report'),
    fields,
  ]
    .filter(Boolean)
    .join('\n\n')
  const room = GOAL_MAX - head.length - rest.length - 4
  return [head, t.instructions.en.slice(0, Math.max(0, room)), rest].filter(Boolean).join('\n\n').slice(0, GOAL_MAX)
}

// ---------------------------------------------------------------------------------------------------------------
// The answer

const FENCED_VIEW = /\n?```yoda-view[ \t]*\n([\s\S]*?)\n```[ \t]*/

function fencedFields(raw: string): { text: string; fields: unknown } {
  const m = FENCED_VIEW.exec(raw)
  if (!m) return { text: raw, fields: null }
  let fields: unknown = null
  try {
    fields = JSON.parse(m[1]!)
  } catch {
    // Not JSON: the draft is its text.
  }
  return { text: raw.replace(m[0], '\n').trim(), fields }
}

export type AiDraftValue = { data: TaskViewData | null; text: string; confidence: 'high' | 'low'; missing: string[] }

/**
 * An answer as the draft to keep, or null when there is nothing usable. The fields count only when they are the task's
 * own view and pass the checks a person's submit passes; a link stays only when `material` holds its address.
 */
export function readAiDraft(raw: string, view: TaskWithContext['view'], material: string): AiDraftValue | null {
  const { text: prose, meta } = parseDraftMeta(raw)
  const fenced = fencedFields(prose)
  const parsed = aiDraftView(view) ? TaskViewData.safeParse(machineNotes(raw, 'yoda-view').at(-1) ?? fenced.fields) : null
  let data = parsed?.success && parsed.data.view === view ? cleanViewData(suggestedViewData(parsed.data), { attachmentIds: [], defectIds: [] }) : null
  if (data?.view === 'deploy') data = { ...data, links: data.links.filter((l) => material.includes(l.url)) }
  const text = fenced.text.trim().slice(0, TEXT_MAX)
  return data || text ? { data, text, confidence: meta.confidence, missing: meta.missing } : null
}

// ---------------------------------------------------------------------------------------------------------------
// The job

/** The run `row` is still the one on record: every write of a run is conditional on it. */
const thisRun = (row: Row) => and(eq(taskAiDrafts.taskId, row.taskId), eq(taskAiDrafts.state, row.state), eq(taskAiDrafts.requestedAt, row.requestedAt))

const end = (db: Db, row: Row, state: 'failed' | 'skipped', reason: string) => db.update(taskAiDrafts).set({ state, reason }).where(thisRun(row))

async function keep(db: Db, row: Row, v: AiDraftValue, model: string): Promise<void> {
  await db.transaction(async (tx) => {
    // The task may have ended while the AI wrote: its draft is not kept.
    const [t] = await tx.select({ state: tasks.state }).from(tasks).where(eq(tasks.id, row.taskId)).for('share')
    if (!t || !ACTIVE.includes(t.state)) return void (await tx.delete(taskAiDrafts).where(thisRun(row)))
    await tx
      .update(taskAiDrafts)
      .set({ state: 'ready', reason: null, data: v.data, text: v.text, confidence: v.confidence, missing: v.missing.slice(0, MISSING_MAX), model, updatedAt: new Date() })
      .where(thisRun(row))
  })
}

/** Tasks about code: a runner that can read it goes first, the deep model second. */
const readsCode = (t: Pick<TaskWithContext, 'view' | 'stepKey' | 'role'>): boolean => t.role !== 'REQUESTER' && (t.view === 'code-review' || t.stepKey === 'added-security-review')

/**
 * `task-ai-draft` (id = task id): writes the draft asked for (`pending`), or takes the report of the runner it waited
 * for (`runner`). A person's task never waits for it: every outcome is on the draft's own row. Transient failures are
 * rethrown for the queue to retry; the last one is recorded as `failed`.
 */
export async function runTaskAiDraft(deps: TaskAiDraftDeps, taskId: string, run: { isFinalAttempt: boolean; signal?: AbortSignal } = { isFinalAttempt: true }): Promise<void> {
  const { db } = deps
  const row = await load(db, taskId)
  if (!row || (row.state !== 'pending' && row.state !== 'runner')) return
  const task = await taskRow(db, taskId)
  if (!task || !(await mayDraft(db, task))) {
    await db.delete(taskAiDrafts).where(thisRun(row))
    if (row.state === 'runner' && row.agentTaskId) await cancelAgentTaskBySystem(deps, row.agentTaskId, 'ai_draft_not_needed')
    return
  }
  const m = await briefingMaterial(db, taskId)
  if ('withheld' in m) {
    await end(db, row, 'skipped', m.withheld)
    if (row.state === 'runner' && row.agentTaskId) await cancelAgentTaskBySystem(deps, row.agentTaskId, 'ai_draft_not_needed')
    return
  }
  const [t] = await tasksWithContext(db, eq(tasks.id, taskId), [])
  if (!t) return
  if (row.state === 'runner') {
    if (await runnerWorks(db, row)) return
    if (await takeReport(db, row, t)) return
  } else if (t.inputs.some((i) => i.executor === 'ai' && (t.view === 'requirements' || t.view === 'test-cases') && i.result.data?.view === t.view)) {
    // An AI step before it already fills this form (draft-requirements → clarify-requirements).
    return void (await end(db, row, 'skipped', 'already_drafted'))
  }
  const deep = await deps.ai.hasDeepModel(task.projectId)
  if (row.state === 'pending' && (!deep || readsCode(t)) && (await askRunner(deps, row, t))) return
  if (!deep) return void (await end(db, row, row.state === 'runner' ? 'failed' : 'skipped', row.state === 'runner' ? 'runner_failed' : 'no_helper'))
  try {
    const langs = await projectLanguages(db, deps.config, task.projectId)
    // A requester's task is drafted only from what its requester may see.
    const material = m.requester ? m.material : [renderContextPack((await buildContextPack(deps, taskId)).pack), doneWhen(t)].filter(Boolean).join('\n\n')
    const { text, model } = await deps.ai.generateText({
      feature: 'task-ai-draft',
      job: 'deep',
      projectId: task.projectId,
      taskId,
      system: aiDraftSystem(t, langs),
      prompt: `${material}\n\nPrepare the draft of this task.`,
      maxOutputTokens: DRAFT_MAX_OUTPUT_TOKENS,
      signal: run.signal,
    })
    const value = readAiDraft(text, t.view, material)
    if (!value) throw new AiFailed('empty_output')
    await keep(db, row, value, model)
  } catch (err) {
    if (err instanceof AiRefused) return void (await end(db, row, 'skipped', err.reason === 'budget_exceeded' ? 'budget' : err.reason === 'no_ai' ? 'no_ai' : 'unavailable'))
    if (err instanceof AiFailed && err.reason === 'not_configured') return void (await end(db, row, 'skipped', 'unavailable'))
    // Asked again, a model that wrote nothing usable is unlikely to do better, and each try costs as much.
    if (!run.isFinalAttempt && !(err instanceof AiFailed && err.reason === 'empty_output')) throw err
    console.warn(`task-ai-draft ${taskId}: ${errorSummary(err)}`)
    await end(db, row, 'failed', 'failed')
  }
}

/** The report of the runner the draft waited for becomes the draft; false when it handed back nothing usable. */
async function takeReport(db: Db, row: Row, t: TaskWithContext): Promise<boolean> {
  const [a] = row.agentTaskId ? await db.select({ state: agentTasks.state, result: agentTasks.result }).from(agentTasks).where(eq(agentTasks.id, row.agentTaskId)) : []
  const result = a && (a.state === 'submitted' || a.state === 'accepted') ? (a.result as AgentResult | null) : null
  if (!result) return false
  const raw = result.report.trim() || result.summary
  const value = readAiDraft(raw, t.view, raw)
  if (!value) return false
  await keep(db, row, { ...value, confidence: result.confidence === 'low' || result.partial ? 'low' : 'high', missing: result.missing ?? value.missing }, BY_RUNNER)
  return true
}

/**
 * Hands the draft to a read-only runner (`explore`): staff tasks only, with a repository to read, a runner online and
 * runner minutes left. False when none can take it.
 */
async function askRunner(deps: TaskAiDraftDeps, row: Row, t: TaskWithContext): Promise<boolean> {
  if (t.role === 'REQUESTER') return false
  const langs = await projectLanguages(deps.db, deps.config, t.projectId)
  return runWork(deps, { id: null, kind: 'ai' }, async (ctx) => {
    const { tx } = ctx
    await lockProject(tx, t.projectId, 'share')
    const [now] = await tx.select({ state: taskAiDrafts.state }).from(taskAiDrafts).where(thisRun(row)).for('update')
    // Discarded or asked again meanwhile: whoever did it goes on from there.
    if (!now) return true
    if (overBudget(await minutesUse(tx, t.projectId)) || !(await agentRunnerOnline(tx, t.projectId))) return false
    const repoIds = await taskRepos(tx, t.projectId, t.workItemId)
    if (!repoIds.length) return false
    const id = await insertAgentTask(ctx, {
      projectId: t.projectId,
      workItemId: t.workItemId,
      taskId: t.id,
      preset: builtIn('explore'),
      goal: aiDraftGoal(t, langs),
      repoIds,
      web: false,
      createdBy: null,
      origin: 'step',
    })
    await tx.update(taskAiDrafts).set({ state: 'runner', agentTaskId: id }).where(thisRun(row))
    return true
  })
}
