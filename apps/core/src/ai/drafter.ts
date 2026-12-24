import { machineNotes, NOTE_ESCAPE_RULE, stripMachineNotes, TaskViewData, viewChecks, type TemplateTask, type WorkflowTemplateDef } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import type { AppDeps } from '../app.js'
import { agentTasks, aiStepRuns, tasks, workItems } from '../db/schema.js'
import { buildContextPack, renderContextPack } from '../knowledge/context-pack.js'
import { runWork } from '../work/context.js'
import { autoCheckOf, checkBlocked, checkWithoutDeepAi, liveCheckRun } from '../work/auto-check.js'
import { draftView, draftViewData, failAiTask, submitAiResult, taskDefinition } from '../work/engine.js'
import { AiFailed, AiRefused, errorSummary } from './gateway.js'
import type { ChatJob } from './models.js'
import { draftSystemPrompt, viewPrompt } from './prompts.js'
import { projectLanguages } from './language.js'
import { isDesignDraft, runDesignDraft } from '../workspace/design-turn.js'
import { decideStep, recordFallback, resumeStep, runnerOutcome, runStep, stepLimits, type StepEnd, type StepProfile } from './steps.js'

/** Upper bound for one draft: long documents fit, a runaway generation does not run up the bill. */
export const DRAFT_MAX_OUTPUT_TOKENS = 16_000

export type DrafterDeps = Pick<AppDeps, 'db' | 'ai' | 'bus' | 'jobs' | 'config'> & Partial<Pick<AppDeps, 'gitlab' | 'settings' | 'outbound' | 'githubApiUrl'>>

export type DraftMeta = { confidence: 'high' | 'low'; missing: string[] }

const MAX_MISSING = 10
const MAX_MISSING_LENGTH = 200

/**
 * Splits the drafter's `<!--meta {...}-->` note (see SYSTEM_PROMPT) from the draft. Every note is stripped wherever
 * the model put it (1.47.1: also inside a code fence, before more text, twice, or cut off), and the last one is read;
 * a missing or unreadable one counts as high confidence with nothing missing.
 */
export function parseDraftMeta(raw: string): { text: string; meta: DraftMeta } {
  const fallback: DraftMeta = { confidence: 'high', missing: [] }
  const text = stripMachineNotes(raw)
  const v = machineNotes(raw, 'meta').at(-1)
  if (!v) return { text, meta: fallback }
  const missing = Array.isArray(v.missing)
    ? v.missing
        .filter((x): x is string => typeof x === 'string')
        .map((x) => x.trim().slice(0, MAX_MISSING_LENGTH))
        .filter(Boolean)
        .slice(0, MAX_MISSING)
    : []
  return { text, meta: { confidence: v.confidence === 'low' ? 'low' : 'high', missing } }
}

/** Failures that retrying cannot fix: the task goes back to people at once with this reason. */
function permanentReason(err: unknown): string | null {
  // An unpriced model on a budgeted project is a configuration problem, not a budget one.
  if (err instanceof AiRefused) return err.reason === 'unpriced_model' ? 'ai_unavailable' : err.reason
  if (err instanceof AiFailed && err.reason === 'not_configured') return 'ai_unavailable'
  // The model answered but with nothing usable; asking again is unlikely to help and costs money.
  if (err instanceof AiFailed && err.reason === 'empty_output') return 'ai_failed'
  return null
}

const fail = (deps: DrafterDeps, taskId: string, reason: string) =>
  runWork(deps, { id: null, kind: 'system' }, (ctx) => failAiTask(ctx, taskId, reason))

type TaskRow = typeof tasks.$inferSelect

/**
 * `draft-task` job handler: drafts a `draft-text` AI task and submits the draft. Since 1.63.0 the draft is an
 * agentic step (ai/steps.ts): it plans, gathers with tools, drafts, is checked against the task's done criteria and
 * revised, and may ask a runner for a heavy part (then it waits, and `step-resume` continues it). The one-call path
 * below is the fallback. Skips silently unless the task still awaits the AI (a person may have taken it over).
 * Transient failures are rethrown for the queue to retry; on the final attempt the task is marked `ai_failed` instead.
 */
export async function runDraft(
  deps: DrafterDeps,
  taskId: string,
  run: { isFinalAttempt: boolean; signal?: AbortSignal } = { isFinalAttempt: true },
): Promise<void> {
  const [task] = await deps.db.select().from(tasks).where(eq(tasks.id, taskId))
  if (!awaitsAi(task)) return
  // A run waiting for a runner owns the draft: a second job (a retry button) does not start another.
  const [waiting] = await deps.db.select({ id: aiStepRuns.id }).from(aiStepRuns).where(and(eq(aiStepRuns.taskId, taskId), eq(aiStepRuns.state, 'waiting_runner'))).limit(1)
  if (waiting) return
  // 1.92.0: the design's first draft is made in the design workspace (an AI turn there), not as text.
  if (await isDesignDraft(deps, task)) return runDesignDraft(deps, task, run)
  const check = await autoCheckOf(deps.db, task)
  if (check) {
    // 1.117.24: the deep model does the check, else a runner, else a person (work/auto-check.ts).
    if ((await liveCheckRun(deps.db, [taskId])).size) return
    const blocked = await checkBlocked(deps.db, task)
    const why = blocked ?? ((await deps.ai.hasDeepModel(task.projectId)) ? null : 'no_deep_ai')
    if (why) return checkWithoutDeepAi(deps, taskId, why)
  }
  try {
    const billing = { projectId: task.projectId }
    const start = await decideStep(deps, 'draft', task.projectId, billing, await draftJob(deps, task))
    if (start.kind === 'loop') {
      const p = await draftProfile(deps, task)
      if (await settle(deps, task.id, await runStep(deps, p.profile, start.limits, run), p.overBudget)) return
    } else {
      await recordFallback(deps.db, 'draft', { taskId }, task.projectId, start.reason)
    }
    await oneCallDraft(deps, task, run)
  } catch (err) {
    await failed(deps, task, err, run)
  }
}

async function failed(deps: DrafterDeps, task: TaskRow, err: unknown, run: { isFinalAttempt: boolean }): Promise<void> {
  const taskId = task.id
  const reason = permanentReason(err)
  // A check the deep model could not do goes to a runner when one can (1.117.24).
  const giveUp = async (why: string) => ((await autoCheckOf(deps.db, task)) ? checkWithoutDeepAi(deps, taskId, why) : fail(deps, taskId, why))
  if (reason) return giveUp(reason)
  if (!run.isFinalAttempt) throw err
  console.warn(`draft-task ${taskId}: giving up after the final attempt: ${errorSummary(err)}`)
  await giveUp('ai_failed')
}

/** A template task that produces (or is shown as) a system design: drafted on the deep model (1.91.0). */
const producesDesign = (own: Pick<TemplateTask, 'produces' | 'view'> | undefined): boolean => own?.produces === 'design' || own?.view === 'design'

/**
 * The model tier a task's draft runs on (1.91.0): deep for a system design (the heavy one-shot document of the SA
 * step, `draft-design`) and for a check that runs by itself (`runBy`, 1.117.24), draft for every other draft.
 */
export async function draftJob(deps: Pick<DrafterDeps, 'db'>, task: TaskRow): Promise<ChatJob> {
  const [item] = await deps.db.select().from(workItems).where(eq(workItems.id, task.workItemId))
  const def = item ? await taskDefinition(deps.db, task, item) : null
  const own = def?.steps.find((s) => s.key === task.stepKey)?.tasks.find((t) => t.key === task.templateTaskKey)
  return producesDesign(own) || own?.runBy ? 'deep' : 'draft'
}

const awaitsAi = (task: TaskRow | undefined): task is TaskRow => !!task && task.state === 'open' && task.executor === 'ai' && task.assigneeId === null

/** The draft as one call (the path before 1.63.0, and the fallback of the loop). */
async function oneCallDraft(deps: DrafterDeps, task: TaskRow, run: { signal?: AbortSignal }): Promise<void> {
  const view = await producedView(deps, task)
  const check = await autoCheckOf(deps.db, task)
  const { pack, overBudget } = await buildContextPack(deps, task.id)
  const langs = await projectLanguages(deps.db, deps.config, task.projectId)
  const { text: raw, model } = await deps.ai.generateText({
    feature: 'drafter',
    job: await draftJob(deps, task),
    projectId: task.projectId,
    taskId: task.id,
    system: draftSystemPrompt(langs) + (view ? viewPrompt(view, langs) : '') + (check ? checkRules(check) : ''),
    prompt: renderContextPack(pack),
    maxOutputTokens: DRAFT_MAX_OUTPUT_TOKENS,
    signal: run.signal,
  })
  const { text, meta } = parseDraftMeta(raw)
  // Only the note came back: nothing usable to show (same as an empty answer).
  if (!text.trim()) throw new AiFailed('empty_output', 'draft was empty after its meta note')
  // §7.3: the view's fields when asked for (validated again on the server; missing or invalid means text only).
  const fields = view ? (machineNotes(raw, 'yoda-view').at(-1) ?? null) : undefined
  await runWork(deps, { id: null, kind: 'ai' }, (ctx) => submitAiResult(ctx, task.id, text, { model, overBudget, ...meta, ...(fields !== undefined ? { view: fields } : {}) }))
}

/** The view whose fields the drafter is asked for: the requirements or test cases the task produces (§7.3). */
async function producedView(deps: DrafterDeps, task: TaskRow) {
  const [item] = await deps.db.select().from(workItems).where(eq(workItems.id, task.workItemId))
  if (!item) return null
  // A missing template means no form: the draft stays text only.
  return draftView(await taskDefinition(deps.db, task, item), task.stepKey, task.templateTaskKey)
}

// ---------------------------------------------------------------------------------------------------------------
// The draft as an agentic step (1.63.0)

/** What a draft round hands in. */
export type DraftValue = { text: string; meta: DraftMeta; fields: unknown }

/** Views a requester works on: a draft feeding them is requester-facing (knowledge only, no runner). */
const REQUESTER_VIEWS = new Set(['questions', 'acceptance'])

/**
 * Is the draft's output read by a requester? The AI task's own role or view, or a requester's task in any step that
 * reads it: one that depends on it, or names it among its `inputs` (a later step's acceptance reading the test cases,
 * review #8). Errs on the side of requester-facing: such a step gets the knowledge search only.
 */
export function requesterFacing(def: WorkflowTemplateDef | null, task: Pick<TaskRow, 'role' | 'stepKey' | 'templateTaskKey'>): boolean {
  if (task.role === 'REQUESTER') return true
  const own = def?.steps.find((s) => s.key === task.stepKey)?.tasks.find((t) => t.key === task.templateTaskKey)
  if (own?.view && REQUESTER_VIEWS.has(own.view)) return true
  const key = task.templateTaskKey
  return !!def?.steps.some((s) =>
    s.tasks.some(
      (t: TemplateTask) =>
        (t.role === 'REQUESTER' || (!!t.view && REQUESTER_VIEWS.has(t.view))) &&
        ((s.key === task.stepKey && t.dependsOn.includes(key)) || (t.inputs ?? []).includes(key)),
    ),
  )
}

/** The rules a draft adds in loop mode (the done note, and that tool results count as context). */
const LOOP_DRAFT_RULES = [
  '',
  'In this step you also have tools: what they return counts as context too (cite it). Never invent what neither the context nor a tool gave you.',
]

function doneRules(items: string[]): string {
  if (!items.length) return ''
  return [
    '',
    "This task's done criteria (a person ticks them; make the draft meet every one):",
    ...items.map((x, i) => `${i + 1}. ${x}`),
    'Before the meta note, add one more machine-readable line saying where the draft covers each criterion (a heading or a short quote), by number:',
    `<!--yoda-done {${items.map((_, i) => `"${i + 1}":"…"`).join(',')}}-->`,
    NOTE_ESCAPE_RULE,
  ].join('\n')
}

const ASSUMPTIONS = /^#{1,6}\s*.*(assumption|สมมติ)/im

/** The code checks of a draft round (the self-check): the problems left, in words the model can act on. */
export function checkDraft(raw: string, opts: { def: WorkflowTemplateDef | null; task: Pick<TaskRow, 'stepKey' | 'templateTaskKey'>; view: string | null; checklist: string[] }): { value: DraftValue | null; problems: string[] } {
  const problems: string[] = []
  const { text, meta } = parseDraftMeta(raw)
  if (!text.trim()) return { value: null, problems: ['The draft is empty: write the complete draft before its notes.'] }
  if (!machineNotes(raw, 'meta').length) problems.push('End the draft with the meta note line (<!--meta {"confidence":…,"missing":[…]}-->).')
  if (!ASSUMPTIONS.test(text)) problems.push('Add the section "Assumptions" (สมมติฐาน) listing the defaults you chose.')
  let fields: unknown
  if (opts.view) {
    fields = machineNotes(raw, 'yoda-view').at(-1) ?? null
    const data = fields ? draftViewData(opts.def, opts.task.stepKey, opts.task.templateTaskKey, fields) : undefined
    if (!fields) problems.push(`Add the <!--yoda-view …--> line with the ${opts.view} fields.`)
    else if (!data) {
      const parsed = TaskViewData.safeParse(fields)
      const issues = parsed.success ? [`the fields are not the ${opts.view} view`] : parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || 'fields'}: ${i.message}`)
      problems.push(`The <!--yoda-view …--> fields are not valid: ${issues.join('; ')}.`)
    } else {
      for (const c of viewChecks(data)) {
        // Open questions are allowed (they go to the team): only the form's other checks count.
        if (!c.done && c.key !== 'questions') problems.push(`The form check "${c.label.en}" is not met.`)
      }
    }
  }
  if (opts.checklist.length) {
    const done = machineNotes(raw, 'yoda-done').at(-1) ?? {}
    opts.checklist.forEach((item, i) => {
      const where = done[String(i + 1)]
      if (typeof where !== 'string' || where.trim().length < 3) problems.push(`Done criterion ${i + 1} is not covered (or not pointed to in the yoda-done line): ${item}`)
    })
  }
  return { value: { text, meta, fields }, problems }
}

/**
 * 1.67.0: a design across repositories names each repository the change touches and the order of the work, so the
 * phase plan (and every run after it) covers them all.
 */
const DESIGN_REPOS_RULE =
  'When the project links several repositories, say in the design which ones this change touches, what changes in each, and in what order: a repository that consumes another one\'s contract comes after it (for example a web UI that regenerates its GraphQL types with codegen from a backend\'s updated schema comes after the backend change, and says which codegen command it runs). Name a repository that needs no change and why.'

/** What a check that runs by itself must cover: the same goal a runner gets (`TemplateTask.agent`). */
const checkRules = (tt: Pick<TemplateTask, 'agent'>): string => (tt.agent ? `\n\nThis task is a read-only check. Do it as follows:\n${tt.agent.goal.en}` : '')

/** The draft step's profile: its prompt, tools, checks and runner offer. */
export async function draftProfile(deps: DrafterDeps, task: TaskRow): Promise<{ profile: StepProfile<DraftValue>; overBudget: boolean }> {
  const [item] = await deps.db.select().from(workItems).where(eq(workItems.id, task.workItemId))
  const def = item ? await taskDefinition(deps.db, task, item) : null
  const view = draftView(def, task.stepKey, task.templateTaskKey)
  const own = def?.steps.find((s) => s.key === task.stepKey)?.tasks.find((t) => t.key === task.templateTaskKey)
  const checklist = (own?.checklist ?? []).map((x) => (x.th === x.en ? x.en : `${x.th} / ${x.en}`)).filter(Boolean)
  const { pack, overBudget } = await buildContextPack(deps, task.id)
  const facing = requesterFacing(def, task)
  const design = producesDesign(own)
  const langs = await projectLanguages(deps.db, deps.config, task.projectId)
  return {
    overBudget,
    profile: {
      kind: 'draft',
      subject: { taskId: task.id },
      projectId: task.projectId,
      workItemId: task.workItemId,
      billing: { projectId: task.projectId },
      feature: 'drafter',
      system: [draftSystemPrompt(langs), view ? viewPrompt(view, langs) : '', ...LOOP_DRAFT_RULES, doneRules(checklist), design ? DESIGN_REPOS_RULE : '', own?.runBy ? checkRules(own) : ''].filter(Boolean).join('\n'),
      prompt: renderContextPack(pack),
      requesterFacing: facing,
      maxOutputTokens: DRAFT_MAX_OUTPUT_TOKENS,
      output: { mode: 'text', check: async (raw) => checkDraft(raw, { def, task, view, checklist }) },
      question: true,
      runner: facing ? null : { workItemId: task.workItemId, taskId: task.id, design },
      checkLabel: 'ตรวจกับเกณฑ์งานเสร็จ',
      job: design || own?.runBy ? 'deep' : 'draft',
    },
  }
}

const clipItem = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, MAX_MISSING_LENGTH)

/**
 * Hands a finished run's draft in (true), or says the caller should take the one-call path (false). A run waiting for a
 * runner hands in nothing yet; a stopped run sends the task back to people.
 */
async function settle(deps: DrafterDeps, taskId: string, end: StepEnd<DraftValue>, overBudget: boolean): Promise<boolean> {
  if (end.kind === 'fallback') return false
  // Waiting for a runner, or ended by someone else (a Stop that already sent the task back, a newer attempt).
  if (end.kind === 'suspended' || end.kind === 'ended') return true
  if (end.kind === 'cancelled') {
    await fail(deps, taskId, 'ai_stopped')
    return true
  }
  const { text, meta, fields } = end.value
  // The one question first, then what the self-check and the run could not finish, then the model's own list.
  const missing = [
    ...(end.question ? [`คำถาม: ${end.question.text}${end.question.choices.length ? ` (${end.question.choices.join(' / ')})` : ''}`] : []),
    ...end.problems.map((x) => `ยังไม่ผ่านการตรวจ: ${x}`),
    ...end.unfinished,
    ...meta.missing,
  ]
    .map(clipItem)
    .filter(Boolean)
  const low = meta.confidence === 'low' || !!end.question || end.problems.length > 0 || end.unfinished.length > 0
  await runWork(deps, { id: null, kind: 'ai' }, (ctx) =>
    submitAiResult(ctx, taskId, text, {
      model: end.model,
      overBudget,
      confidence: low ? 'low' : 'high',
      missing: [...new Set(missing)].slice(0, MAX_MISSING),
      ...(fields !== undefined ? { view: fields } : {}),
    }),
  )
  return true
}

/**
 * `step-resume` for a draft: the runner the draft asked has ended; the loop continues with its outcome and hands the
 * draft in. A task no longer waiting for the AI (a person took it over) ends the run as cancelled.
 */
export async function resumeDraft(deps: DrafterDeps, row: typeof aiStepRuns.$inferSelect, run: { isFinalAttempt: boolean; signal?: AbortSignal }): Promise<void> {
  const [task] = row.taskId ? await deps.db.select().from(tasks).where(eq(tasks.id, row.taskId)) : []
  const [agent] = row.waitingFor ? await deps.db.select().from(agentTasks).where(eq(agentTasks.id, row.waitingFor)) : []
  if (!awaitsAi(task)) {
    await deps.db.update(aiStepRuns).set({ state: 'cancelled', saved: null, waitingFor: null, endedAt: new Date() }).where(and(eq(aiStepRuns.id, row.id), eq(aiStepRuns.state, 'waiting_runner')))
    return
  }
  try {
    const { limits } = await stepLimits(deps.db, 'draft', task.projectId)
    const p = await draftProfile(deps, task)
    const outcome = agent ? runnerOutcome(agent) : { message: 'RUNNER RESULT: the runner task is gone. Go on with what you have.', unfinished: 'งานที่ขอให้ runner ช่วยหายไป' }
    if (outcome.unfinished) {
      const saved = (row.saved ?? {}) as { unfinished?: string[] }
      row = { ...row, saved: { ...saved, unfinished: [...(saved.unfinished ?? []), outcome.unfinished] } }
    }
    const end = await resumeStep(deps, p.profile, { ...limits, runners: limits.runners }, row, outcome.message, run)
    if (await settle(deps, task.id, end, p.overBudget)) return
    await oneCallDraft(deps, task, run)
  } catch (err) {
    await failed(deps, task, err, run)
  }
}
