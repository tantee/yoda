import {
  aiDraftView,
  cleanViewData,
  codeUnreadOf,
  inferTaskView,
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
  type CodeUnread,
  type LanguageSettings,
  type RunnerOffer,
  type RunnerOfferBlock,
  type Me,
  type TaskAiDraftCode,
  type TaskAiDraftResponse,
  type TaskWithContext,
} from '@yoda/shared'
import { and, eq, inArray } from 'drizzle-orm'
import { minutesUse, overBudget } from '../agent-tasks/budget.js'
import { builtIn } from '../agent-tasks/presets.js'
import { mergeMaterial, mergeRunner, openMergeRows, readMerges, type MergeRef } from '../agent-tasks/mr-code.js'
import { reaches } from '../agent-tasks/runs.js'
import { cancelAgentTaskBySystem, insertAgentTask, taskRepos } from '../agent-tasks/service.js'
import type { AppDeps } from '../app.js'
import { forbidden, HttpError, invalidState } from '../auth/plugin.js'
import { DRAFT_MAX_OUTPUT_TOKENS, parseDraftMeta } from '../ai/drafter.js'
import { AiFailed, AiRefused, errorSummary } from '../ai/gateway.js'
import { projectLanguages } from '../ai/language.js'
import { viewPrompt } from '../ai/prompts.js'
import { agentRunnersOnline } from '../ai/steps.js'
import type { Db, Tx } from '../db/client.js'
import { agentTasks, mergeRequests, projectRepos, projects, taskAiDrafts, tasks, workItems, type TaskDraftCode } from '../db/schema.js'
import { buildContextPack, renderContextPack } from '../knowledge/context-pack.js'
import { lockProject } from '../projects/access.js'
import { bangkokDay, briefingMaterial, DATA_RULES } from './briefing.js'
import { onRecordedEvent, runWork } from './context.js'
import { isPmOrLead, taskDefinition } from './engine.js'
import { tasksWithContext } from './queries.js'

/**
 * The AI's draft of a person's task (docs/design/task-ai-draft.md): once a human, review or approval task has an
 * assignee, Yoda drafts it in the background, so nobody starts from a blank form. The project's deep AI model writes
 * it; without one a read-only runner does; without either there is none. The draft is kept apart from what the person
 * typed, holds nothing that is theirs to say (`suggestedViewData`), and is never submitted by itself.
 */

export type TaskAiDraftDeps = Pick<AppDeps, 'db' | 'ai' | 'bus' | 'jobs' | 'config'> & Partial<Pick<AppDeps, 'gitlab' | 'settings' | 'outbound' | 'githubApiUrl'>>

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

/** Tasks about code: only a draft that read the open merge requests' code will do. */
const readsCode = (t: Pick<TaskWithContext, 'view' | 'stepKey' | 'role'>): boolean => t.role !== 'REQUESTER' && (t.view === 'code-review' || t.stepKey === 'added-security-review')

async function taskReadsCode(db: Db | Tx, task: TaskRow): Promise<boolean> {
  const [item] = await db.select().from(workItems).where(eq(workItems.id, task.workItemId))
  const tt = item && (await taskDefinition(db, task, item))?.steps.find((s) => s.key === task.stepKey)?.tasks.find((t) => t.key === task.templateTaskKey)
  return !!tt && readsCode({ view: inferTaskView(tt), stepKey: task.stepKey, role: task.role as TaskWithContext['role'] })
}

/**
 * What the draft of a review read, and whether the merge requests have changed since: one has another commit now (than
 * the one read, and than Yoda's record had then: the record may lag the host), one was closed, or one was opened.
 */
async function draftCode(db: Db | Tx, row: Row, task: TaskRow): Promise<TaskAiDraftCode | null> {
  if (!(await taskReadsCode(db, task))) return null
  const read = row.code?.merges ?? []
  const open = await openMergeRows(db, task.workItemId)
  const merged = read.some((m) => !open.some((o) => o.mr.id === m.id)) ? await mergedNow(db, read) : new Set<string>()
  const moved = (m: MergeRef) => {
    const now = open.find((o) => o.mr.id === m.id)
    if (!now) return !merged.has(m.id)
    const sha = now.mr.headSha?.toLowerCase()
    return !!sha && sha !== m.headSha && sha !== m.knownSha
  }
  return {
    merges: read.map((m) => ({ iid: m.iid, url: m.url, repo: m.path, commit: m.headSha })),
    diffOnly: row.code?.by === 'diff',
    outdated: !read.length || read.some(moved) || open.some((o) => !read.some((m) => m.id === o.mr.id)),
  }
}

const mergedNow = async (db: Db | Tx, merges: MergeRef[]) =>
  new Set((await db.select({ id: mergeRequests.id }).from(mergeRequests).where(and(inArray(mergeRequests.id, merges.map((m) => m.id)), eq(mergeRequests.state, 'merged')))).map((x) => x.id))

async function respond(db: Db | Tx, row: Row | null, task: TaskRow, me: Me): Promise<TaskAiDraftResponse> {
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
          code: requester ? null : await draftCode(db, row, task),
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
  return respond(db, row, task, me)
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

// ---------------------------------------------------------------------------------------------------------------
// 1.128.1: a runner for a code review, on request and in any round (handoffs/to-runner.ts)

type RunnerFit = { why: 'minutes_budget' | 'no_runner_online' | 'no_repo' | 'runner_old' | 'runner_repo' } | { repoIds: string[] }

/**
 * Can a runner make the draft now? `merges`: a review of code, for a runner that checks out merge requests and has every
 * one of their repositories.
 */
async function runnerFit(db: Db | Tx, projectId: string, workItemId: string, merges: readonly { repoId: string }[] | null): Promise<RunnerFit> {
  if (overBudget(await minutesUse(db, projectId))) return { why: 'minutes_budget' }
  const online = await agentRunnersOnline(db, projectId)
  if (!online.length) return { why: 'no_runner_online' }
  const own = await taskRepos(db as Tx, projectId, workItemId)
  // Every repository with an open merge request, whichever the item lists.
  const repoIds = merges ? [...new Set([...merges.map((m) => m.repoId), ...own])] : own
  if (!repoIds.length) return { why: 'no_repo' }
  if (merges) {
    const fit = online.filter((r) => mergeRunner(r))
    if (!fit.length) return { why: 'runner_old' }
    const repos = await db.select({ path: projectRepos.pathWithNamespace, webUrl: projectRepos.webUrl }).from(projectRepos).where(inArray(projectRepos.id, repoIds))
    const has = (r: (typeof fit)[number]) => {
      const keys = new Set((r.lastPoll?.repos ?? []).map((k) => k.toLowerCase()))
      return repos.every((repo) => reaches(keys, repo))
    }
    if (!fit.some(has)) return { why: 'runner_repo' }
  }
  return { repoIds }
}

const usedToday = (row: Row | null) => (row && row.day === bangkokDay() ? row.runs : 0)
const onIt = (row: Row | null) => row?.state === 'pending' || row?.state === 'runner'

/** Why a runner cannot read the code for this review now, or null. */
async function reviewBlock(db: Db, me: Me, task: TaskRow, planner: boolean, row: Row | null): Promise<RunnerOfferBlock | null> {
  const [p] = await db.select({ noAi: projects.noAi, status: projects.status }).from(projects).where(eq(projects.id, task.projectId))
  if (!p || p.status !== 'active') return 'project_archived'
  if (p.noAi) return 'no_ai'
  if (task.state === 'proposed') return 'needs_pm'
  if (!task.assigneeId) return 'needs_assignee'
  if (!planner && task.assigneeId !== me.id) return 'not_yours'
  if (await withheld(db, task.id)) return 'withheld'
  if (usedToday(row) >= TASK_AI_DRAFT_DAILY_RUNS) return 'review_limit'
  const open = await openMergeRows(db, task.workItemId)
  if (!open.length) return 'no_mr'
  const fit = await runnerFit(db, task.projectId, task.workItemId, open.map((o) => ({ repoId: o.repo.id })))
  return 'why' in fit ? fit.why : null
}

/** A review of code still to be decided: may a runner read the merge requests for it? Null for any other task. */
export async function reviewOffer(db: Db, me: Me, task: TaskRow, planner: boolean): Promise<RunnerOffer | null> {
  if (task.type !== 'review' || task.supersededAt || !['proposed', ...ACTIVE].includes(task.state) || !(await taskReadsCode(db, task))) return null
  const row = await load(db, task.id)
  const running = onIt(row)
  const blocked = running ? null : await reviewBlock(db, me, task, planner, row)
  return { kind: 'review', round: task.attempt, last: null, can: !running && !blocked, blocked, waits: [], running }
}

/** Has a runner read the review's merge requests as they are now: the review's AI draft, asked for again. */
export async function askReviewRunner(deps: TaskAiDraftDeps, me: Me, task: TaskRow): Promise<void> {
  const { db } = deps
  const [item] = await db.select().from(workItems).where(eq(workItems.id, task.workItemId))
  const offer = item ? await reviewOffer(db, me, task, await isPmOrLead(db, me, item)) : null
  if (!offer) throw invalidState('not_for_runner')
  if (offer.running) return
  if (offer.blocked === 'not_yours') throw forbidden()
  if (offer.blocked) throw invalidState(offer.blocked)
  if (!(await mayDraft(db, task))) throw invalidState('not_for_runner')
  if (await askAgain(db, task.id)) await deps.jobs.send('task-ai-draft', { id: task.id })
}

async function requireMine(db: Db | Tx, me: Me, taskId: string): Promise<TaskRow> {
  const task = await taskRow(db, taskId)
  if (!task || task.assigneeId !== me.id || !(await mayDraft(db, task))) throw invalidState()
  return task
}

/** Asks for the (next) draft, within the day's limit; false when one is being made. */
async function askAgain(db: Db, taskId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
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
}

/** "ร่างใหม่": the assignee asks for another draft, within the day's limit. The last one stays until it is ready. */
export async function redraftTask(deps: TaskAiDraftDeps, me: Me, taskId: string): Promise<TaskAiDraftResponse> {
  const { db } = deps
  const task = await requireMine(db, me, taskId)
  if (task.role === 'REQUESTER' || (await withheld(db, taskId))) throw invalidState('ai_draft_unavailable')
  const send = await askAgain(db, taskId)
  if (send) await deps.jobs.send('task-ai-draft', { id: taskId })
  return respond(db, await load(db, taskId), task, me)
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
      .set({ state: 'discarded', reason: null, data: null, text: '', confidence: null, missing: [], code: null, updatedAt: null })
      .where(eq(taskAiDrafts.taskId, taskId))
    return row.state === 'runner' ? row.agentTaskId : null
  })
  if (stopped) await cancelAgentTaskBySystem(deps, stopped, 'ai_draft_discarded')
  return respond(db, await load(db, taskId), task, me)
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

type DraftTask = Pick<TaskWithContext, 'type' | 'role' | 'view' | 'stepKey' | 'title' | 'instructions' | 'checklist'>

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
    'The report is the draft itself, not a description of it. Read the code the task is about: the brief names the open merge requests and the commits checked out.',
    readsCode(t) ? 'Review what the merge requests change, with the code around it. If you could not read a part, say which; never write about code you did not read as if you had.' : '',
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

async function keep(db: Db, row: Row, v: AiDraftValue, model: string, code: TaskDraftCode | null = null): Promise<void> {
  await db.transaction(async (tx) => {
    // The task may have ended while the AI wrote: its draft is not kept.
    const [t] = await tx.select({ state: tasks.state }).from(tasks).where(eq(tasks.id, row.taskId)).for('share')
    if (!t || !ACTIVE.includes(t.state)) return void (await tx.delete(taskAiDrafts).where(thisRun(row)))
    await tx
      .update(taskAiDrafts)
      .set({ state: 'ready', reason: null, data: v.data, text: v.text, confidence: v.confidence, missing: v.missing.slice(0, MISSING_MAX), model, code, updatedAt: new Date() })
      .where(thisRun(row))
  })
}

/** Room for the diff in the draft of a staff task that is not a review of code: testing the change, releasing it. */
const NEAR_CODE_CHARS = 20_000

/** The first line of a review's draft: what was read, at which commit. It stays when the person uses the text. */
export function readLine(code: TaskDraftCode, team: LanguageSettings['team']): string {
  const list = code.merges.map((m) => `[!${m.iid}](${m.url}) (${m.path}) commit \`${m.headSha.slice(0, 12)}\``).join(', ')
  if (team === 'en') return code.by === 'diff' ? `Read: ${list}, the diff only (not the code around it).` : `Read: ${list}.`
  return code.by === 'diff' ? `อ่านจาก ${list} เฉพาะส่วนที่แก้ (diff) ไม่ได้อ่านโค้ดรอบข้าง` : `อ่านจาก ${list}`
}
const withCode = (v: AiDraftValue, code: TaskDraftCode, team: LanguageSettings['team']): AiDraftValue => ({ ...v, text: `${readLine(code, team)}\n\n${v.text}`.trim().slice(0, TEXT_MAX) })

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
  const code = readsCode(t)
  const langs = await projectLanguages(db, deps.config, task.projectId)
  // Why a runner could not read the code to review, when it said so.
  let unread: CodeUnread | null = null
  if (row.state === 'runner') {
    if (await runnerWorks(db, row)) return
    if (await takeReport(db, row, t, langs)) return
    if (code) unread = await runnerUnread(db, row)
  } else if (t.inputs.some((i) => i.executor === 'ai' && (t.view === 'requirements' || t.view === 'test-cases') && i.result.data?.view === t.view)) {
    // An AI step before it already fills this form (draft-requirements → clarify-requirements).
    return void (await end(db, row, 'skipped', 'already_drafted'))
  }
  const deep = await deps.ai.hasDeepModel(task.projectId)
  // A review of code (1.122.2) reads the open merge requests, or there is no draft: one written without their code would
  // look like a review of it.
  const open = t.role !== 'REQUESTER' ? await readMerges(deps, task.workItemId) : { merges: [], missing: [] }
  if (code && !open.merges.length && !open.missing.length) return void (await end(db, row, 'skipped', 'no_mr'))
  if (code && open.missing.length) return void (await end(db, row, 'failed', open.missing[0]!.why))
  if (row.state === 'pending' && (!deep || code)) {
    const asked = await askRunner(deps, row, t, langs, code ? open.merges : null)
    if (asked === 'asked') return
    if (!deep && asked === 'old') return void (await end(db, row, 'skipped', 'runner_old'))
    if (!deep && asked === 'minutes') return void (await end(db, row, 'skipped', 'runner_minutes'))
  }
  if (!deep && unread) return void (await end(db, row, 'failed', unread))
  if (!deep) return void (await end(db, row, row.state === 'runner' ? 'failed' : 'skipped', row.state === 'runner' ? 'runner_failed' : 'no_helper'))
  try {
    const change = open.merges.length ? await mergeMaterial(deps, open.merges, code ? {} : { chars: NEAR_CODE_CHARS }) : null
    if (code && change!.unread.length) return void (await end(db, row, 'failed', change!.unread[0]!.why))
    // A requester's task is drafted only from what its requester may see.
    const material = m.requester ? m.material : [renderContextPack((await buildContextPack(deps, taskId)).pack), change?.text, code ? DIFF_ONLY : '', doneWhen(t)].filter(Boolean).join('\n\n')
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
    if (!code) return await keep(db, row, value, model)
    const read: TaskDraftCode = { merges: open.merges, by: 'diff' }
    // Files with no room in the diff: named, and the draft is not a sure one.
    const cut = change!.cut ? [...(change!.left.length ? change!.left : [langs.team === 'en' ? 'the rest of the diff (too large)' : 'ส่วนที่เหลือของ diff (ใหญ่เกินไป)'])] : []
    await keep(db, row, withCode({ ...value, confidence: cut.length ? 'low' : value.confidence, missing: [...cut.map((f) => (langs.team === 'en' ? `Not read: ${f}` : `ยังไม่ได้อ่าน: ${f}`)).slice(0, 5), ...value.missing] }, read, langs.team), model, read)
  } catch (err) {
    if (err instanceof AiRefused) return void (await end(db, row, 'skipped', err.reason === 'budget_exceeded' ? 'budget' : err.reason === 'no_ai' ? 'no_ai' : 'unavailable'))
    if (err instanceof AiFailed && err.reason === 'not_configured') return void (await end(db, row, 'skipped', 'unavailable'))
    // Asked again, a model that wrote nothing usable is unlikely to do better, and each try costs as much.
    if (!run.isFinalAttempt && !(err instanceof AiFailed && err.reason === 'empty_output')) throw err
    console.warn(`task-ai-draft ${taskId}: ${errorSummary(err)}`)
    await end(db, row, 'failed', 'failed')
  }
}

const DIFF_ONLY =
  'You have the change of each merge request as a diff, and nothing else of the code. Review that change. Where a point depends on code outside the diff, say that you did not read it and what to check.'

/** Why the runner the draft waited for could not read the code, or null when it ended for another reason. */
async function runnerUnread(db: Db, row: Row): Promise<CodeUnread | null> {
  const [a] = row.agentTaskId ? await db.select({ state: agentTasks.state, reason: agentTasks.reason }).from(agentTasks).where(eq(agentTasks.id, row.agentTaskId)) : []
  return a?.state === 'failed' ? codeUnreadOf(a.reason) : null
}

/** The report of the runner the draft waited for becomes the draft; false when it handed back nothing usable. */
async function takeReport(db: Db, row: Row, t: TaskWithContext, l: LanguageSettings): Promise<boolean> {
  const [a] = row.agentTaskId ? await db.select({ state: agentTasks.state, result: agentTasks.result, merges: agentTasks.merges }).from(agentTasks).where(eq(agentTasks.id, row.agentTaskId)) : []
  const result = a && (a.state === 'submitted' || a.state === 'accepted') ? (a.result as AgentResult | null) : null
  if (!result) return false
  const raw = result.report.trim() || result.summary
  const value = readAiDraft(raw, t.view, raw)
  if (!value) return false
  const v: AiDraftValue = { ...value, confidence: result.confidence === 'low' || result.partial ? 'low' : 'high', missing: result.missing ?? value.missing }
  if (!readsCode(t)) {
    await keep(db, row, v, BY_RUNNER)
    return true
  }
  // A report of a run that had no merge request checked out (one asked for before 1.122.2) is not a review.
  if (!a!.merges?.required || !a!.merges.merges.length) return false
  const code: TaskDraftCode = { merges: a!.merges.merges, by: 'checkout' }
  await keep(db, row, withCode(v, code, l.team), BY_RUNNER, code)
  return true
}

/**
 * Hands the draft to a read-only runner (`explore`): staff tasks only, with a repository to read, a runner online and
 * runner minutes left. `merges`: a review of code, for a runner that checks out merge requests and has every one of
 * their repositories; `old` when the runners online are all too old for that, `minutes` when this month's are used up,
 * `none` when none can take it.
 */
async function askRunner(deps: TaskAiDraftDeps, row: Row, t: TaskWithContext, langs: LanguageSettings, merges: MergeRef[] | null): Promise<'asked' | 'none' | 'old' | 'minutes'> {
  if (t.role === 'REQUESTER') return 'none'
  return runWork(deps, { id: null, kind: 'ai' }, async (ctx) => {
    const { tx } = ctx
    await lockProject(tx, t.projectId, 'share')
    const [now] = await tx.select({ state: taskAiDrafts.state }).from(taskAiDrafts).where(thisRun(row)).for('update')
    // Discarded or asked again meanwhile: whoever did it goes on from there.
    if (!now) return 'asked'
    const fit = await runnerFit(tx, t.projectId, t.workItemId, merges)
    if ('why' in fit) return fit.why === 'runner_old' ? 'old' : fit.why === 'minutes_budget' ? 'minutes' : 'none'
    const id = await insertAgentTask(ctx, {
      projectId: t.projectId,
      workItemId: t.workItemId,
      taskId: t.id,
      preset: builtIn('explore'),
      goal: aiDraftGoal(t, langs),
      repoIds: fit.repoIds,
      web: false,
      createdBy: null,
      origin: 'step',
    })
    // The commits are read when the run starts (mr-code.ts): the merge requests may move while it waits.
    if (merges) await tx.update(agentTasks).set({ merges: { required: true, merges: [], missing: [] } }).where(eq(agentTasks.id, id))
    await tx.update(taskAiDrafts).set({ state: 'runner', agentTaskId: id }).where(thisRun(row))
    return 'asked'
  })
}
