import {
  DESIGN_REVIEW_DAILY_ANSWERS,
  DESIGN_REVIEW_DAILY_RUNNER_RUNS,
  DESIGN_REVIEW_DAILY_RUNS,
  DESIGN_REVIEW_ROUNDS_MAX,
  DesignReviewReason,
  isDesignApproval,
  LIVE_AGENT_TASK_STATES,
  mergeReviews,
  redactSecretsInProse,
  type AgentResult,
  type DesignAnswerFailure,
  type DesignReviewQuestion,
  type DesignReviewResponse,
  type DesignRunnerLook,
  type Me,
  type WorkflowTemplateDef,
} from '@yoda/shared'
import { and, asc, eq, inArray, max, ne, sql } from 'drizzle-orm'
import { cancelAgentTaskBySystem, insertAgentTask, viewsWithWaits } from '../agent-tasks/service.js'
import type { AppDeps } from '../app.js'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import { DRAFT_MAX_OUTPUT_TOKENS } from '../ai/drafter.js'
import { AiFailed, AiRefused, errorSummary } from '../ai/gateway.js'
import { projectLanguages } from '../ai/language.js'
import type { Db, Tx } from '../db/client.js'
import { agentTasks, designReviewAnswers, designReviewQuestions, designReviews, people, projects, tasks, workItems } from '../db/schema.js'
import { sensitiveDefectIds } from '../defects/ai-view.js'
import { restrictedRequest } from '../knowledge/capture.js'
import { lockProject } from '../projects/access.js'
import { bangkokDay } from './briefing.js'
import { onRecordedEvent, runWork } from './context.js'
import { checkSystem, CheckOutput, cleanChecks, cleanReview, designBasis, designMaterial, renderFindings, renderThreads, ReviewOutput, reviewSystem, type CleanReview, type Thread } from './design-review-ai.js'
import { readRunnerReview, runnerFor, runnerReviewGoal, runnerReviewPreset, runnerRunsToday } from './design-review-runner.js'
import { isPmOrLead, memberRoles, taskDefinition } from './engine.js'
import { isTaskTeammate } from './teammates.js'

/**
 * The deep AI review of a design under approval (docs/design/design-review-qa.md): the project's deep model reads the
 * design with everything it stands on, says what is clear and what is at risk, and asks numbered questions. The team
 * answers; the AI settles each answer or asks once more, until none is open. A person who wants more sends it to a runner,
 * which also reads the code; its findings and questions join the same review. A person always decides the approval.
 */

export type DesignReviewDeps = Pick<AppDeps, 'db' | 'ai' | 'bus' | 'jobs' | 'config'>

type Conn = Db | Tx
type TaskRow = typeof tasks.$inferSelect
type ItemRow = typeof workItems.$inferSelect
type Row = typeof designReviews.$inferSelect
type QuestionRow = typeof designReviewQuestions.$inferSelect
type AnswerRow = typeof designReviewAnswers.$inferSelect

const ACTIVE = ['open', 'in_progress']
/** Past its job's own time limit, work still marked running was lost (a crash, a queue outage): the next visit asks again. */
const LOST_MS = 40 * 60_000
/** How often a running call looks whether a person stopped it. */
const STOP_CHECK_MS = 3000

type Target = { task: TaskRow; item: ItemRow; def: WorkflowTemplateDef; noAi: boolean; open: boolean }

/** The task when it approves a design, else null. `open`: it still takes a review and answers. */
async function targetOf(db: Conn, taskId: string): Promise<Target | null> {
  const [r] = await db
    .select({ task: tasks, item: workItems, noAi: projects.noAi, status: projects.status })
    .from(tasks)
    .innerJoin(workItems, eq(workItems.id, tasks.workItemId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(eq(tasks.id, taskId))
  if (!r || r.task.type !== 'approval' || r.task.executor === 'ai') return null
  const def = await taskDefinition(db, r.task, r.item)
  const tt = def?.steps.find((s) => s.key === r.task.stepKey)?.tasks.find((t) => t.key === r.task.templateTaskKey)
  if (!def || !tt || !isDesignApproval({ ...tt, type: r.task.type })) return null
  return { task: r.task, item: r.item, def, noAi: r.noAi, open: ACTIVE.includes(r.task.state) && !r.task.supersededAt && r.item.state === 'active' && r.status === 'active' }
}

/** Rules that keep the item's text from every AI. */
async function withheld(db: Conn, t: Target): Promise<'no_ai' | 'sensitive' | 'restricted' | null> {
  if (t.noAi) return 'no_ai'
  if ((await sensitiveDefectIds(db, [t.item.id])).has(t.item.id)) return 'sensitive'
  return restrictedRequest(t.item, t.def) ? 'restricted' : null
}

/** The approver, the project's SA (who designed it), a PM, stream lead or admin, and teammates added to the task. */
async function mayAnswer(db: Conn, me: Me, t: Target): Promise<boolean> {
  if (!t.open || !me.isStaff) return false
  if (await isPmOrLead(db, me, t.item)) return true
  const roles = await memberRoles(db, t.task.projectId, me.id)
  if (roles && (t.task.assigneeId === me.id || roles.includes('SA'))) return true
  return isTaskTeammate(db, me, t.task)
}

const load = async (db: Conn, taskId: string): Promise<Row | null> => (await db.select().from(designReviews).where(eq(designReviews.taskId, taskId)))[0] ?? null
const lock = async (tx: Tx, taskId: string): Promise<Row | null> => (await tx.select().from(designReviews).where(eq(designReviews.taskId, taskId)).for('update'))[0] ?? null
/** The task still open, held open until the transaction ends. */
async function requireOpenTask(tx: Tx, taskId: string): Promise<void> {
  const [t] = await tx.select({ state: tasks.state }).from(tasks).where(eq(tasks.id, taskId)).for('share')
  if (!t || !ACTIVE.includes(t.state)) throw invalidState()
}

/** The first review of an attempt; false when it already has one. */
async function askFirst(db: Conn, taskId: string, by: string | null): Promise<boolean> {
  const rows = await db.insert(designReviews).values({ taskId, state: 'pending', day: bangkokDay(), requestedAt: new Date(), requestedBy: by }).onConflictDoNothing().returning({ id: designReviews.taskId })
  return rows.length > 0
}

/** An answer the AI has not judged. */
const unchecked = sql`${designReviewAnswers.verdict} is null and ${designReviewAnswers.failed} is null`

/** Ends whatever the AI is doing on the task; what it writes afterwards is not kept. */
async function haltLocked(tx: Tx, row: Row): Promise<void> {
  if (row.state === 'pending') await tx.update(designReviews).set({ state: row.body ? 'ready' : 'stopped', reason: null }).where(eq(designReviews.taskId, row.taskId))
  await failChecks(tx, row.taskId, 'stopped')
}

/** The runner a person asked for still works on it, as far as the review knows. */
const withRunner = (row: Row): row is Row & { runner: NonNullable<Row['runner']> } => row.runner?.state === 'running'

/** Lets go of the runner: what it hands back afterwards is not taken. Returns the agent task to cancel once committed. */
async function dropRunner(tx: Tx, row: Row): Promise<string | null> {
  if (!withRunner(row)) return null
  await tx.update(designReviews).set({ runner: { ...row.runner, state: 'stopped' } }).where(eq(designReviews.taskId, row.taskId))
  return row.agentTaskId
}

/** Answers waiting for the AI (only `answerIds`, when given) go back to the team, with why; their questions open again. */
async function failChecks(tx: Tx, taskId: string, why: DesignAnswerFailure, answerIds?: string[]): Promise<void> {
  const rows = await tx
    .update(designReviewAnswers)
    .set({ failed: why })
    .where(
      and(
        answerIds ? inArray(designReviewAnswers.id, answerIds) : sql`${designReviewAnswers.questionId} in (select id from design_review_questions where task_id = ${taskId} and state = 'checking')`,
        eq(designReviewAnswers.kind, 'answer'),
        unchecked,
      ),
    )
    .returning({ questionId: designReviewAnswers.questionId })
  if (!rows.length) return
  await tx
    .update(designReviewQuestions)
    .set({ state: 'open' })
    .where(and(inArray(designReviewQuestions.id, rows.map((r) => r.questionId)), eq(designReviewQuestions.state, 'checking')))
}

// The first review starts when the approval gets its assignee; nothing runs on after the decision.
onRecordedEvent(['task.assigned', 'task.accepted', 'task.rejected'], async (ctx, e) => {
  if (!e.taskId) return
  if (e.type === 'task.assigned') {
    const t = await targetOf(ctx.tx, e.taskId)
    if (t?.open && t.task.assigneeId && !(await withheld(ctx.tx, t)) && (await askFirst(ctx.tx, e.taskId, null))) ctx.jobs.push({ name: 'design-review', id: e.taskId })
    return
  }
  const row = await lock(ctx.tx, e.taskId)
  if (!row) return
  await haltLocked(ctx.tx, row)
  // The job stops the runner: an agent task is cancelled in a transaction of its own.
  if (withRunner(row)) ctx.jobs.push({ name: 'design-review', id: e.taskId })
})

// ---------------------------------------------------------------------------------------------------------------
// The page

const NO_RUNNER: DesignRunnerLook = { state: 'none', reason: null, note: '', byName: null, at: null, designN: null, summary: null, progress: null, waitReasons: [], blocked: null, runsLeft: 0 }
const NONE: DesignReviewResponse = { state: 'none', reason: null, review: null, gaps: [], questions: [], openCount: 0, stale: false, designN: null, updatedAt: null, canAnswer: false, runsLeft: 0, answersLeft: 0, checks: false, runner: NO_RUNNER }

async function threadsOf(db: Conn, taskId: string): Promise<{ q: QuestionRow; answers: (AnswerRow & { byName: string | null })[] }[]> {
  const questions = await db.select().from(designReviewQuestions).where(and(eq(designReviewQuestions.taskId, taskId), ne(designReviewQuestions.state, 'dropped'))).orderBy(asc(designReviewQuestions.n))
  if (!questions.length) return []
  const rows = await db
    .select({ a: designReviewAnswers, byName: people.displayName })
    .from(designReviewAnswers)
    .leftJoin(people, eq(people.id, designReviewAnswers.personId))
    .where(inArray(designReviewAnswers.questionId, questions.map((q) => q.id)))
    .orderBy(asc(designReviewAnswers.seq))
  return questions.map((q) => ({ q, answers: rows.filter((r) => r.a.questionId === q.id).map((r) => ({ ...r.a, byName: r.byName })) }))
}

/** Answers that count towards the rounds: the ones the AI checked, or is checking. */
const rounds = (answers: readonly Pick<AnswerRow, 'kind' | 'failed'>[]) => answers.filter((a) => a.kind === 'answer' && !a.failed).length
const usedToday = (row: Pick<Row, 'day' | 'runs'>) => (row.day === bangkokDay() ? row.runs : 0)

/** The runner's part of the page: how its run goes, and whether another can be asked for. */
async function runnerLook(db: Db, me: Me, t: Target, row: Row | null, canAnswer: boolean): Promise<DesignRunnerLook> {
  const used = canAnswer ? await runnerRunsToday(db, t.task.id) : 0
  const look: DesignRunnerLook = {
    ...NO_RUNNER,
    blocked: canAnswer && !(row && withRunner(row)) ? (await runnerFor(db, { projectId: t.task.projectId, workItemId: t.item.id, taskId: t.task.id }, used)).blocked : null,
    runsLeft: canAnswer ? Math.max(0, DESIGN_REVIEW_DAILY_RUNNER_RUNS - used) : 0,
  }
  if (!row?.runner) return look
  const r = row.runner
  const [by] = row.runnerBy ? await db.select({ name: people.displayName }).from(people).where(eq(people.id, row.runnerBy)) : []
  look.reason = r.reason
  look.note = r.note
  look.byName = by?.name ?? null
  look.at = r.at
  look.designN = r.designN
  look.summary = (r.state === 'outdated' ? r.late?.body : r.found?.body)?.summary ?? null
  if (r.state !== 'running') return { ...look, state: r.state }
  const [a] = row.agentTaskId ? await db.select().from(agentTasks).where(eq(agentTasks.id, row.agentTaskId)) : []
  const [view] = a ? await viewsWithWaits(db, me, [a]) : []
  return { ...look, state: a?.state === 'queued' ? 'queued' : 'running', progress: view?.run?.progress ?? null, waitReasons: view?.waitReasons ?? [] }
}

async function answersToday(db: Conn, taskId: string): Promise<number> {
  const [today] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(designReviewAnswers)
    .innerJoin(designReviewQuestions, eq(designReviewQuestions.id, designReviewAnswers.questionId))
    .where(and(eq(designReviewQuestions.taskId, taskId), eq(designReviewAnswers.kind, 'answer'), eq(designReviewAnswers.day, bangkokDay())))
  return today?.n ?? 0
}

async function respond(deps: DesignReviewDeps, me: Me, t: Target): Promise<DesignReviewResponse> {
  const { db } = deps
  const canAnswer = await mayAnswer(db, me, t)
  const kept = await withheld(db, t)
  if (kept) return t.open ? { ...NONE, state: 'skipped', reason: kept } : NONE
  const row = await load(db, t.task.id)
  const checks = canAnswer && (await deps.ai.hasDeepModel(t.task.projectId))
  const runner = await runnerLook(db, me, t, row, canAnswer)
  if (!row) return { ...NONE, state: t.open ? 'stopped' : 'none', canAnswer, checks, runner, runsLeft: canAnswer ? DESIGN_REVIEW_DAILY_RUNS : 0, answersLeft: canAnswer ? DESIGN_REVIEW_DAILY_ANSWERS : 0 }
  const questions = (await threadsOf(db, t.task.id)).map(({ q, answers }): DesignReviewQuestion => {
    const last = answers.at(-1)
    return {
      id: q.id,
      n: q.n,
      question: q.question,
      ask: q.ask,
      why: q.why,
      area: q.area as DesignReviewQuestion['area'],
      severity: q.severity as DesignReviewQuestion['severity'],
      options: q.options,
      source: q.source,
      state: q.state as DesignReviewQuestion['state'],
      resolution: q.resolution,
      settledByPerson: q.state === 'resolved' && last?.kind === 'settle',
      roundsLeft: Math.max(0, DESIGN_REVIEW_ROUNDS_MAX - rounds(answers)),
      byRunner: q.byRunner,
      turns: answers.map((a) => ({
        id: a.id,
        kind: a.kind as 'answer' | 'settle',
        ask: a.ask,
        text: a.text,
        byName: a.byName,
        at: a.createdAt.toISOString(),
        verdict: a.verdict as 'resolved' | 'follow_up' | null,
        failed: a.failed as DesignAnswerFailure | null,
      })),
    }
  })
  const byRunner = row.runner?.found ?? null
  // Only a runner reviewed it: that the deep model could not is no longer news.
  const alone = !row.body && !!byRunner && row.state !== 'pending'
  // Each part is judged on what it was made from; one still up to date does not hide that the other is not.
  const read = [row.body && row.state !== 'pending' ? row.basis : null, byRunner?.basis ?? null].filter((b) => b !== null)
  const basisNow = t.open && read.length ? (await designBasis(db, t.item)).basis : null
  return {
    state: alone ? 'ready' : (row.state as DesignReviewResponse['state']),
    reason: alone ? null : (DesignReviewReason.safeParse(row.reason).data ?? null),
    review: mergeReviews(row.body ?? null, byRunner?.body ?? null),
    gaps: row.gaps,
    questions,
    openCount: questions.filter((q) => q.state !== 'resolved').length,
    stale: basisNow !== null && read.some((b) => b !== basisNow),
    designN: alone ? byRunner!.designN : row.designN,
    updatedAt: row.updatedAt?.toISOString() ?? null,
    canAnswer,
    checks,
    answersLeft: canAnswer ? Math.max(0, DESIGN_REVIEW_DAILY_ANSWERS - (await answersToday(db, t.task.id))) : 0,
    runner,
    runsLeft: canAnswer ? Math.max(0, DESIGN_REVIEW_DAILY_RUNS - usedToday(row)) : 0,
  }
}

async function runnerWorks(db: Conn, row: Row): Promise<boolean> {
  const [a] = row.agentTaskId ? await db.select({ state: agentTasks.state }).from(agentTasks).where(eq(agentTasks.id, row.agentTaskId)) : []
  return !!a && (LIVE_AGENT_TASK_STATES as readonly string[]).includes(a.state)
}

const lostSince = (at: Date) => Date.now() - at.getTime() > LOST_MS

/** Work whose job was lost: a review still pending, or an answer still waiting, long past the job's own limit. */
async function lost(db: Db, row: Row): Promise<boolean> {
  // A runner that ended without its outcome being taken.
  if (withRunner(row) && !(await runnerWorks(db, row))) return true
  if (row.state === 'pending') return lostSince(row.requestedAt)
  const [a] = await db
    .select({ at: max(designReviewAnswers.createdAt) })
    .from(designReviewAnswers)
    .innerJoin(designReviewQuestions, eq(designReviewQuestions.id, designReviewAnswers.questionId))
    .where(and(eq(designReviewQuestions.taskId, row.taskId), eq(designReviewQuestions.state, 'checking')))
  return !!a?.at && lostSince(a.at)
}

/**
 * GET /tasks/:id/design-review. The approver's visit also asks for the first review of a task assigned before this
 * existed, and picks up a run whose job was lost. Never waits on the AI.
 */
export async function designReview(deps: DesignReviewDeps, me: Me, taskId: string): Promise<DesignReviewResponse> {
  const { db } = deps
  const t = await targetOf(db, taskId)
  if (!t) return NONE
  if (t.open && !(await withheld(db, t)) && (await mayAnswer(db, me, t))) {
    const row = await load(db, taskId)
    if (row ? await lost(db, row) : t.task.assigneeId === me.id && (await askFirst(db, taskId, null))) await deps.jobs.send('design-review', { id: taskId })
  }
  return respond(deps, me, t)
}

/** The review as it stands, for a reader that must not start anything (the presentation export). */
export async function readDesignReview(deps: DesignReviewDeps, me: Me, taskId: string): Promise<DesignReviewResponse> {
  const t = await targetOf(deps.db, taskId)
  return t ? respond(deps, me, t) : NONE
}

/** The task, when `me` may work on its review now: 403 for others who see it, 409 once it is decided or withheld. */
async function requireAnswerer(db: Db, me: Me, taskId: string): Promise<Target> {
  const t = await targetOf(db, taskId)
  if (!t?.open) throw invalidState()
  if (!(await mayAnswer(db, me, t))) throw forbidden()
  if (await withheld(db, t)) throw invalidState('design_review_unavailable')
  return t
}

/** "ตรวจใหม่": another review of the design as it is now, within the day's limit. The last one stays until it is ready. */
export async function redoDesignReview(deps: DesignReviewDeps, me: Me, taskId: string): Promise<DesignReviewResponse> {
  const { db } = deps
  const t = await requireAnswerer(db, me, taskId)
  const send = await db.transaction(async (tx) => {
    await requireOpenTask(tx, taskId)
    if (await askFirst(tx, taskId, me.id)) return true
    const row = await lock(tx, taskId)
    if (!row) throw invalidState()
    if (row.state === 'pending') return false
    if (withRunner(row)) throw invalidState('design_runner_running')
    const [busy] = await tx.select({ id: designReviewQuestions.id }).from(designReviewQuestions).where(and(eq(designReviewQuestions.taskId, taskId), eq(designReviewQuestions.state, 'checking'))).limit(1)
    if (busy) throw invalidState('answers_being_checked')
    const used = usedToday(row)
    if (used >= DESIGN_REVIEW_DAILY_RUNS) throw new HttpError(429, { error: 'rate_limited', reason: 'design_review_limit' })
    await tx.update(designReviews).set({ state: 'pending', reason: null, day: bangkokDay(), runs: used + 1, requestedAt: new Date(), requestedBy: me.id }).where(eq(designReviews.taskId, taskId))
    return true
  })
  if (send) await deps.jobs.send('design-review', { id: taskId })
  return respond(deps, me, t)
}

/** "หยุด": the running review or check ends; the last review, the questions and the answers stay. */
export async function stopDesignReview(deps: DesignReviewDeps, me: Me, taskId: string): Promise<DesignReviewResponse> {
  const { db } = deps
  const t = await requireAnswerer(db, me, taskId)
  await db.transaction(async (tx) => {
    const row = await lock(tx, taskId)
    if (row) await haltLocked(tx, row)
  })
  return respond(deps, me, t)
}

/**
 * "ส่งให้ runner ตรวจ": a read-only runner reviews the design again with the code at hand, told what the person is not
 * satisfied with. Also the way to a review without a deep model. One at a time, and never beside a running AI review.
 */
export async function sendDesignReviewToRunner(deps: DesignReviewDeps, me: Me, taskId: string, note: string): Promise<DesignReviewResponse> {
  const { db } = deps
  const t = await requireAnswerer(db, me, taskId)
  const { gaps } = await designMaterial(deps, t.task, t.item)
  if (gaps.length === 2) throw invalidState('no_material')
  const langs = await projectLanguages(db, deps.config, t.task.projectId)
  const words = redactSecretsInProse(note)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    await lockProject(tx, t.task.projectId, 'share')
    await requireOpenTask(tx, taskId)
    await tx.insert(designReviews).values({ taskId, state: 'stopped', day: bangkokDay(), runs: 0, requestedAt: new Date(), requestedBy: me.id }).onConflictDoNothing()
    const row = (await lock(tx, taskId))!
    if (withRunner(row)) return
    if (row.state === 'pending') throw invalidState('design_review_running')
    const to = await runnerFor(tx, { projectId: t.task.projectId, workItemId: t.item.id, taskId })
    if (to.blocked) throw to.blocked === 'design_runner_limit' ? new HttpError(429, { error: 'rate_limited', reason: to.blocked }) : invalidState(to.blocked)
    const { basis, designN } = await designBasis(tx, t.item)
    const agentTaskId = await insertAgentTask(ctx, {
      projectId: t.task.projectId,
      workItemId: t.item.id,
      taskId,
      preset: runnerReviewPreset(langs),
      goal: runnerReviewGoal(words),
      repoIds: to.repoIds,
      exec: false,
      web: false,
      createdBy: me.id,
      origin: 'step',
    })
    await tx
      .update(designReviews)
      .set({ runner: { state: 'running', reason: null, note: words, at: new Date().toISOString(), basis, designN, found: row.runner?.found ?? null, late: null }, runnerBy: me.id, agentTaskId })
      .where(eq(designReviews.taskId, taskId))
  })
  return respond(deps, me, t)
}

/** Stops the runner: nothing it hands back is taken, and the review stays as it is. */
export async function stopDesignRunner(deps: DesignReviewDeps, me: Me, taskId: string): Promise<DesignReviewResponse> {
  const { db } = deps
  const t = await requireAnswerer(db, me, taskId)
  const agentTaskId = await db.transaction(async (tx) => {
    const row = await lock(tx, taskId)
    return row && dropRunner(tx, row)
  })
  if (agentTaskId) await cancelAgentTaskBySystem(deps, agentTaskId, 'cancelled')
  return respond(deps, me, t)
}

/** A person wants the findings of a runner that read an older design after all: they join the review, marked out of date. */
export async function addOutdatedRunnerReview(deps: DesignReviewDeps, me: Me, taskId: string): Promise<DesignReviewResponse> {
  const { db } = deps
  const t = await requireAnswerer(db, me, taskId)
  await db.transaction(async (tx) => {
    await requireOpenTask(tx, taskId)
    const row = await lock(tx, taskId)
    if (row?.runner?.state !== 'outdated' || !row.runner.late) throw invalidState()
    await addRunnerFindings(tx, row, row.runner, row.runner.late)
  })
  return respond(deps, me, t)
}

/** The review locked with one of its questions, ready for a person's words. */
async function lockQuestion(tx: Tx, taskId: string, questionId: string): Promise<{ q: QuestionRow; answers: AnswerRow[] }> {
  await requireOpenTask(tx, taskId)
  const row = await lock(tx, taskId)
  const [q] = await tx.select().from(designReviewQuestions).where(and(eq(designReviewQuestions.id, questionId), eq(designReviewQuestions.taskId, taskId)))
  if (!row || !q || q.state === 'dropped') throw notFound()
  if (row.state === 'pending') throw invalidState('design_review_running')
  if (q.state === 'checking') throw invalidState('answers_being_checked')
  return { q, answers: await tx.select().from(designReviewAnswers).where(eq(designReviewAnswers.questionId, q.id)).orderBy(asc(designReviewAnswers.seq)) }
}

/** An answer to an open question: kept with who and when, then checked by the AI. */
export async function answerDesignQuestion(deps: DesignReviewDeps, me: Me, taskId: string, questionId: string, answer: string): Promise<DesignReviewResponse> {
  const { db } = deps
  const t = await requireAnswerer(db, me, taskId)
  await db.transaction(async (tx) => {
    const { q, answers } = await lockQuestion(tx, taskId, questionId)
    if (q.state !== 'open') throw invalidState('question_settled')
    if (rounds(answers) >= DESIGN_REVIEW_ROUNDS_MAX) throw invalidState('question_rounds_used')
    const day = bangkokDay()
    if ((await answersToday(tx, taskId)) >= DESIGN_REVIEW_DAILY_ANSWERS) throw new HttpError(429, { error: 'rate_limited', reason: 'design_answer_limit' })
    await tx.insert(designReviewAnswers).values({ questionId: q.id, seq: answers.length + 1, kind: 'answer', ask: q.ask, text: redactSecretsInProse(answer), personId: me.id, day })
    await tx.update(designReviewQuestions).set({ state: 'checking' }).where(eq(designReviewQuestions.id, q.id))
  })
  await deps.jobs.send('design-review', { id: taskId })
  return respond(deps, me, t)
}

/** A person writes the conclusion themselves: closes an open question, or corrects a settled one. No AI call. */
export async function settleDesignQuestion(deps: DesignReviewDeps, me: Me, taskId: string, questionId: string, resolution: string): Promise<DesignReviewResponse> {
  const { db } = deps
  const t = await requireAnswerer(db, me, taskId)
  await db.transaction(async (tx) => {
    const { q, answers } = await lockQuestion(tx, taskId, questionId)
    const text = redactSecretsInProse(resolution)
    await tx.insert(designReviewAnswers).values({ questionId: q.id, seq: answers.length + 1, kind: 'settle', ask: q.ask, text, personId: me.id, day: bangkokDay() })
    await tx.update(designReviewQuestions).set({ state: 'resolved', resolution: text }).where(eq(designReviewQuestions.id, q.id))
  })
  return respond(deps, me, t)
}

// ---------------------------------------------------------------------------------------------------------------
// The job

/** The run `row` is still the one on record: every write of a run is conditional on it. */
const thisRun = (row: Row) => and(eq(designReviews.taskId, row.taskId), eq(designReviews.state, 'pending'), eq(designReviews.requestedAt, row.requestedAt))

/** The run ends without a review. One that never reached the model does not use up one of the day's. */
async function end(db: Db, row: Row, state: 'failed' | 'skipped', reason: DesignReviewReason, gaps: Row['gaps'] = row.gaps): Promise<void> {
  await db
    .update(designReviews)
    .set({ state, reason, gaps, ...(state === 'skipped' ? { runs: sql`greatest(${designReviews.runs} - 1, 0)` } : {}) })
    .where(thisRun(row))
}

/** Why the AI refused, for good; null for a failure that may pass. */
function refusal(err: unknown): 'budget' | 'no_ai' | 'unavailable' | null {
  if (err instanceof AiRefused) return err.reason === 'budget_exceeded' ? 'budget' : err.reason === 'no_ai' ? 'no_ai' : 'unavailable'
  return err instanceof AiFailed && err.reason === 'not_configured' ? 'unavailable' : null
}

/** Runs `call`, and aborts it once `current` says its result is no longer wanted (a person stopped it). */
async function whileWanted<T>(current: () => Promise<boolean>, signal: AbortSignal | undefined, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const stop = new AbortController()
  const timer = setInterval(() => void current().then((yes) => yes || stop.abort(), () => {}), STOP_CHECK_MS)
  try {
    return await call(signal ? AbortSignal.any([signal, stop.signal]) : stop.signal)
  } finally {
    clearInterval(timer)
  }
}

const toThread = ({ q, answers }: Awaited<ReturnType<typeof threadsOf>>[number]): Thread => ({
  n: q.n,
  question: q.question,
  ask: q.ask,
  state: q.state,
  resolution: q.resolution,
  turns: answers.filter((a) => a.kind === 'answer' && !a.failed).map((a) => ({ ask: a.ask, text: a.text })),
})

type Run = { isFinalAttempt: boolean; signal?: AbortSignal }

/**
 * `design-review` (id = task id): makes the review asked for, or checks the answers waiting. The approval never waits
 * for it: every outcome is on the review's own rows. Passing failures are rethrown for the queue to retry.
 */
export async function runDesignReview(deps: DesignReviewDeps, taskId: string, run: Run = { isFinalAttempt: true }): Promise<void> {
  const { db } = deps
  const row = await load(db, taskId)
  const t = row && (await targetOf(db, taskId))
  if (!row || !t) return
  if (!t.open) {
    await db.transaction(async (tx) => {
      const now = (await lock(tx, taskId)) ?? row
      await haltLocked(tx, now)
      await dropRunner(tx, now)
    })
    // Whether this run let go of the runner or the decision already did.
    if (row.agentTaskId && (await runnerWorks(db, row))) await cancelAgentTaskBySystem(deps, row.agentTaskId, 'design_review_ended')
    return
  }
  // Never beside a pending review: neither is asked for while the other works.
  if (withRunner(row)) await takeRunner(deps, t, row)
  if (row.state === 'pending') await review(deps, t, row, run)
  else await checkAnswers(deps, t, run)
}

const same = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase()

/** Adds the runner's findings and those of its questions nobody asked before. Call with the review locked. */
async function addRunnerFindings(tx: Tx, row: Row, r: NonNullable<Row['runner']>, got: NonNullable<NonNullable<Row['runner']>['late']>): Promise<void> {
  const before = await tx.select().from(designReviewQuestions).where(eq(designReviewQuestions.taskId, row.taskId))
  const asked = new Set(before.flatMap((q) => [same(q.question), same(q.ask)]))
  const from = Math.max(0, ...before.map((q) => q.n))
  const fresh = got.questions.filter((q) => !asked.has(same(q.question)))
  if (fresh.length) await tx.insert(designReviewQuestions).values(fresh.map((q, i) => ({ taskId: row.taskId, n: from + i + 1, ...q, ask: q.question, byRunner: true })))
  // The runner was told what earlier ones found and does not repeat it, so their findings stay beside its own.
  const body = mergeReviews(got.body, r.found?.body ?? null)!
  await tx.update(designReviews).set({ runner: { ...r, state: 'done', found: { body, basis: r.basis, designN: r.designN }, late: null }, updatedAt: new Date() }).where(eq(designReviews.taskId, row.taskId))
}

/** Takes the outcome of the runner once its agent task ended: into the review, or beside it when the design changed meanwhile. */
async function takeRunner(deps: DesignReviewDeps, t: Target, row: Row): Promise<void> {
  const { db } = deps
  if (await runnerWorks(db, row)) return
  const [a] = row.agentTaskId ? await db.select({ state: agentTasks.state, reason: agentTasks.reason, result: agentTasks.result }).from(agentTasks).where(eq(agentTasks.id, row.agentTaskId)) : []
  const result = a && (a.state === 'submitted' || a.state === 'accepted') ? (a.result as AgentResult | null) : null
  const value = result && !(await withheld(db, t)) ? readRunnerReview(result) : null
  await db.transaction(async (tx) => {
    const [task] = await tx.select({ state: tasks.state }).from(tasks).where(eq(tasks.id, row.taskId)).for('share')
    const now = await lock(tx, row.taskId)
    if (!task || !ACTIVE.includes(task.state) || !now || !withRunner(now) || now.agentTaskId !== row.agentTaskId) return
    if (!value) {
      const state = a?.state === 'cancelled' ? ('stopped' as const) : ('failed' as const)
      await tx.update(designReviews).set({ runner: { ...now.runner, state, reason: result ? 'unreadable_result' : (a?.reason ?? a?.state ?? null) } }).where(eq(designReviews.taskId, row.taskId))
      return
    }
    const got = { body: value.body, questions: value.questions }
    // The design changed while the runner worked: a person decides whether its findings still count.
    if ((await designBasis(tx, t.item)).basis === now.runner.basis) await addRunnerFindings(tx, now, now.runner, got)
    else await tx.update(designReviews).set({ runner: { ...now.runner, state: 'outdated', late: got } }).where(eq(designReviews.taskId, row.taskId))
  })
}

async function review(deps: DesignReviewDeps, t: Target, row: Row, run: Run): Promise<void> {
  const { db } = deps
  const kept = await withheld(db, t)
  if (kept) return end(db, row, 'skipped', kept)
  if (!(await deps.ai.hasDeepModel(t.task.projectId))) return end(db, row, 'skipped', 'no_deep_model')
  const current = async () => (await db.select({ id: designReviews.taskId }).from(designReviews).where(thisRun(row))).length > 0
  try {
    // Read before the material: a change while it is gathered makes the review stale, never silently current.
    const basis = await designBasis(db, t.item)
    const material = await designMaterial(deps, t.task, t.item)
    if (material.gaps.length === 2) return await end(db, row, 'skipped', 'no_material', material.gaps)
    const threads = (await threadsOf(db, t.task.id)).map(toThread)
    const langs = await projectLanguages(db, deps.config, t.task.projectId)
    const { object, model } = await whileWanted(current, run.signal, (signal) =>
      deps.ai.generateObject({
        job: 'deep',
        billing: { projectId: t.task.projectId },
        taskId: t.task.id,
        feature: 'design-review',
        system: reviewSystem(langs),
        prompt: [material.text, runnerFindings(row), threads.length ? `# Earlier questions of this review\n\n${renderThreads(threads)}` : '', 'Review this design.'].filter(Boolean).join('\n\n'),
        schema: ReviewOutput,
        maxOutputTokens: DRAFT_MAX_OUTPUT_TOKENS,
        signal,
      }),
    )
    const value = cleanReview(object)
    if (!value) throw new AiFailed('empty_output')
    await keepReview(db, row, value, { ...basis, model, gaps: material.gaps })
  } catch (err) {
    if (!(await current())) return
    const refused = refusal(err)
    if (refused) return end(db, row, 'skipped', refused)
    if (!run.isFinalAttempt && !(err instanceof AiFailed && err.reason === 'empty_output')) throw err
    console.warn(`design-review ${t.task.id}: ${errorSummary(err)}`)
    await end(db, row, 'failed', 'failed')
  }
}

/** What a runner found in the code, for the deep model: it cannot read the code itself. */
const runnerFindings = (row: Row | null): string => (row?.runner?.found ? `# What a runner found with the code at hand\n\n${renderFindings(row.runner.found.body)}` : '')

async function keepReview(db: Db, row: Row, v: CleanReview, o: { basis: string; designN: number | null; model: string; gaps: Row['gaps'] }): Promise<void> {
  await db.transaction(async (tx) => {
    const [t] = await tx.select({ state: tasks.state }).from(tasks).where(eq(tasks.id, row.taskId)).for('share')
    if (!t || !ACTIVE.includes(t.state)) return
    const [mine] = await tx
      .update(designReviews)
      .set({ state: 'ready', reason: null, body: v.body, gaps: o.gaps, basis: o.basis, designN: o.designN, model: o.model, updatedAt: new Date() })
      .where(thisRun(row))
      .returning({ id: designReviews.taskId })
    if (!mine) return
    // Findings a runner made about another design go with it; the new review has read them.
    if (row.runner?.found && row.runner.found.basis !== o.basis) await tx.update(designReviews).set({ runner: { ...row.runner, found: null } }).where(eq(designReviews.taskId, row.taskId))
    const before = await tx.select().from(designReviewQuestions).where(eq(designReviewQuestions.taskId, row.taskId))
    const drop = before.filter((q) => (q.state === 'open' && !v.keep.has(q.n)) || (q.state === 'resolved' && v.obsolete.has(q.n))).map((q) => q.id)
    if (drop.length) await tx.update(designReviewQuestions).set({ state: 'dropped' }).where(inArray(designReviewQuestions.id, drop))
    const from = Math.max(0, ...before.map((q) => q.n))
    if (v.questions.length) await tx.insert(designReviewQuestions).values(v.questions.map((q, i) => ({ taskId: row.taskId, n: from + i + 1, ...q, ask: q.question })))
  })
}

async function checkAnswers(deps: DesignReviewDeps, t: Target, run: Run): Promise<void> {
  const { db } = deps
  const all = await threadsOf(db, t.task.id)
  const waiting = all.filter(({ q }) => q.state === 'checking')
  if (!waiting.length) return
  // The answers this run reads: one given after a stop belongs to the next run.
  const answers = new Map(waiting.map(({ q, answers: a }) => [q.id, a.at(-1)!.id]))
  const fail = (why: DesignAnswerFailure) => db.transaction((tx) => failChecks(tx, t.task.id, why, [...answers.values()]))
  if (await withheld(db, t)) return fail('unavailable')
  if (!(await deps.ai.hasDeepModel(t.task.projectId))) return fail('unavailable')
  const current = async () =>
    (await db.select({ id: designReviewAnswers.id }).from(designReviewAnswers).where(and(inArray(designReviewAnswers.id, [...answers.values()]), unchecked)).limit(1)).length > 0
  try {
    const material = await designMaterial(deps, t.task, t.item)
    const found = runnerFindings(await load(db, t.task.id))
    const langs = await projectLanguages(db, deps.config, t.task.projectId)
    const { object } = await whileWanted(current, run.signal, (signal) =>
      deps.ai.generateObject({
        job: 'deep',
        billing: { projectId: t.task.projectId },
        taskId: t.task.id,
        feature: 'design-review-answer',
        system: checkSystem(langs),
        prompt: [material.text, found, `# The questions of this review\n\n${renderThreads(all.map(toThread), true)}`, `Check the new answers to question ${waiting.map(({ q }) => q.n).join(', ')}.`].filter(Boolean).join('\n\n'),
        schema: CheckOutput,
        maxOutputTokens: DRAFT_MAX_OUTPUT_TOKENS,
        signal,
      }),
    )
    const checks = cleanChecks(object)
    await db.transaction(async (tx) => {
      await lock(tx, t.task.id)
      for (const { q } of waiting) {
        const c = checks.get(q.n)
        if (!c) {
          await failChecks(tx, t.task.id, 'failed', [answers.get(q.id)!])
          continue
        }
        const [mine] = await tx
          .update(designReviewAnswers)
          .set({ verdict: c.verdict })
          .where(and(eq(designReviewAnswers.id, answers.get(q.id)!), unchecked))
          .returning({ id: designReviewAnswers.id })
        if (!mine) continue
        await tx
          .update(designReviewQuestions)
          .set(c.verdict === 'resolved' ? { state: 'resolved', resolution: c.resolution } : { state: 'open', ask: c.ask, options: c.options })
          .where(and(eq(designReviewQuestions.id, q.id), eq(designReviewQuestions.state, 'checking')))
      }
    })
  } catch (err) {
    if (!(await current())) return
    const refused = refusal(err)
    if (refused) return fail(refused === 'budget' ? 'budget' : 'unavailable')
    if (!run.isFinalAttempt) throw err
    console.warn(`design-review ${t.task.id}: ${errorSummary(err)}`)
    await fail('failed')
  }
}
