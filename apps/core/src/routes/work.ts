import {
  UnitFilterQuery,
  ReviewCommentList,
  ReviewCommentQuery,
  SendReviewCommentsInput,
  TaskAssign,
  TaskDiscussionCreate,
  TaskSubmit,
  TaskDraftSave,
  TaskAskInput,
  TaskAskHistory,
  TaskAiDraftResponse,
  DesignReviewAnswerInput,
  DesignReviewResponse,
  DesignReviewRunnerInput,
  DesignReviewSettleInput,
  TaskAskResponse,
  TaskBriefingResponse,
  WorkflowSuggestion,
  WorkflowSuggestRequest,
  WorkflowSwitchResult,
  WorkItemCreate,
  WorkItemEventsQuery,
  WorkItemPatch,
  WorkItemReopen,
  WorkItemSendBack,
  TaskTestsOverride,
  WorkItemSwitchWorkflow,
  TaskTeammateInput,
  TaskTeammatePatch,
  type Me,
} from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { getAttachment } from '../attachments/service.js'
import { readUpload } from '../attachments/upload.js'
import { workItems } from '../db/schema.js'
import { projectsOfUnit, todoOfProjects } from '../projects/owner-unit.js'
import { requireActiveProject } from '../projects/access.js'
import { HttpError, invalidState, notFound, requireSignedIn, requireStaff } from '../auth/plugin.js'
import { requireDirectStart } from '../requests/service.js'
import { getDiscussion } from '../discussions/queries.js'
import { raiseFromTask } from '../discussions/service.js'
import { runWork, type WorkCtx } from '../work/context.js'
import { addTaskTeammate, changeTaskTeammate, getTaskTeam, markTeamSeen, removeTaskTeammate, taskTeamCandidates, teammateGone } from '../work/teammates.js'
import { RateLimiter, UPLOAD_LIMITS } from '../settings/rate-limit.js'
import { setTaskTextOnly } from '../runners/text-only.js'
import { sendReviewComments, sendState } from '../work/followups.js'
import { reviewCommentsOf } from '../work/review-comments.js'
import { getTaskDraft, removeDroppedFiles, removeTaskDraftFile, saveTaskDraft } from '../work/drafts.js'
import { checkDropBox, storeDropBoxFile } from '../handoffs/draft-files.js'
import { lockPlace } from '../handoffs/service.js'
import { discardTaskAiDraft, redraftTask, taskAiDraft } from '../work/ai-draft.js'
import { addOutdatedRunnerReview, answerDesignQuestion, designReview, redoDesignReview, sendDesignReviewToRunner, settleDesignQuestion, stopDesignReview, stopDesignRunner } from '../work/design-review.js'
import { askHistory, askTask, taskBriefing } from '../work/briefing.js'
import { projectWorkflows, recordChoice, suggestWorkflow } from '../workflow/select.js'
import { switchWorkflow } from '../workflow/switch.js'
import {
  advanceWorkItem,
  assignTask,
  cancelWorkItem,
  confirmTask,
  createWorkItem,
  patchWorkItem,
  reopenWorkItem,
  sendBackWorkItem,
  overrideFailingTests,
  retryAiTask,
  startTask,
  submitTask,
} from '../work/engine.js'
import {
  getTask,
  getTodo,
  canSeeProject,
  getWorkItemDetail,
  listTemplates,
  listWorkItemEvents,
  listWorkItems,
  requireTaskVisible,
  requireWorkItemVisible,
} from '../work/queries.js'

const IdParams = z.object({ id: z.string().uuid() })
const DesignQuestionParams = z.object({ id: z.string().uuid(), questionId: z.string().uuid() })
const PersonParams = z.object({ id: z.string().uuid(), personId: z.string().uuid() })
// 1.106.0, teammates on a task: adding, changing and removing (20 an hour, as in a workspace); reading the
// candidates and "seen" (30 a minute).
const teamLimit = new RateLimiter([{ max: 20, windowMs: 3_600_000 }])
const teamReadLimit = new RateLimiter([{ max: 30, windowMs: 60_000 }])
const draftFileParams = z.object({ id: z.string().uuid(), attachmentId: z.string().uuid() })

export function workRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db
  // Per person, across draft file uploads: every file may be parsed.
  const draftUploadLimit = new RateLimiter(UPLOAD_LIMITS)

  app.get('/workflow-templates', async (request) => {
    requireStaff(request)
    return listTemplates(db())
  })

  /** The workflows a project offers (its own list, workflow library §6.1), with what the create dialog shows. */
  app.get('/projects/:id/workflow-templates', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    if (!(await canSeeProject(db(), request.me, id))) throw notFound()
    // `all`: every workflow the project could offer (its settings screen), else only the ones it offers.
    const { all } = z.object({ all: z.string().optional() }).parse(request.query ?? {})
    if (all === 'true' || all === '1') return listTemplates(db(), id)
    const pw = await projectWorkflows(db(), id)
    return (await listTemplates(db(), id)).filter((t) => pw.templates.has(t.key))
  })

  /**
   * The create dialog's suggestion (§7.1, D14): the AI's workflow for what was typed, within the project's workflows
   * and the policy floors; the project default when no AI is available. Recorded, so the choice made on create
   * (`suggestionId`) feeds learning.
   */
  app.post('/projects/:id/workflow-suggestion', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = WorkflowSuggestRequest.parse(request.body ?? {})
    if (!(await canSeeProject(db(), request.me, id))) throw notFound()
    await requireActiveProject(db(), id)
    const pw = await projectWorkflows(db(), id)
    const s = await suggestWorkflow({ db: db(), ai: app.deps.ai }, pw, { title: body.title, description: body.description })
    const suggestionId = await recordChoice(db(), {
      projectId: id,
      source: 'create',
      suggestedKey: s.source === 'ai' ? s.key : null,
      confidence: s.confidence,
      reason: s.reason,
      alternatives: s.alternatives,
      requiredTags: s.requiredTags,
      heldReason: s.replaced,
      createdBy: request.me.id,
    })
    return WorkflowSuggestion.parse({ ...s, suggestionId })
  })

  app.get('/projects/:id/work-items', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return listWorkItems(db(), request.me, id)
  })

  app.post('/projects/:id/work-items', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = WorkItemCreate.parse(request.body)
    const me = request.me
    // createWorkItem answers 404 for non-members and unknown projects.
    const workItemId = await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      // Request triage (1.90.0, D2): another member files a request (POST /projects/:id/requests), which the PM triages.
      await requireDirectStart(ctx.tx, me, id)
      return createWorkItem(ctx, me, id, body, { requestSource: 'manual' })
    })
    return reply.status(201).send(await getWorkItemDetail(db(), me, workItemId))
  })

  app.get('/work-items/:id', async (request) => {
    // Requesters follow their requests through /me/requests; here they get the same 404 as an unknown id.
    if (!request.me.isStaff) throw notFound()
    const { id } = IdParams.parse(request.params)
    return getWorkItemDetail(db(), request.me, id)
  })

  /** The timeline, paged newest first. Staff who see the item; requesters get the same 404 as the detail. */
  app.get('/work-items/:id/events', async (request) => {
    if (!request.me.isStaff) throw notFound()
    const { id } = IdParams.parse(request.params)
    const query = WorkItemEventsQuery.parse(request.query ?? {})
    return listWorkItemEvents(db(), request.me, id, query)
  })

  /** The PM (or admin) or the owner: set or clear the target date. */
  app.patch('/work-items/:id', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = WorkItemPatch.parse(request.body ?? {})
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      await requireWorkItemVisible(ctx.tx, me, id)
      await patchWorkItem(ctx, me, id, body)
    })
    return getWorkItemDetail(db(), me, id)
  })

  app.post('/work-items/:id/cancel', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      await requireWorkItemVisible(ctx.tx, me, id)
      await cancelWorkItem(ctx, me, id)
    })
    return getWorkItemDetail(db(), me, id)
  })

  /** PM/admin: advance a finished step directly (e.g. after rejecting its step_advance proposal). */
  app.post('/work-items/:id/advance', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      await requireWorkItemVisible(ctx.tx, me, id)
      await advanceWorkItem(ctx, me, id)
    })
    return getWorkItemDetail(db(), me, id)
  })

  /**
   * Move the item to another workflow (D9): a PM or admin at once; another project member asks (a proposal for the
   * PMs). 422 `policy_floor` (with `missing`) when the workflow lacks a floor the request needs.
   */
  app.post('/work-items/:id/switch-workflow', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = WorkItemSwitchWorkflow.parse(request.body ?? {})
    const me = request.me
    const result = await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      await requireWorkItemVisible(ctx.tx, me, id)
      return switchWorkflow(ctx, me, id, body)
    })
    return WorkflowSwitchResult.parse(result)
  })

  /** PM/admin: send the item back to an earlier step (e.g. the requester asked for changes on the delivery). */
  app.post('/work-items/:id/reopen', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { stepKey } = WorkItemReopen.parse(request.body ?? {})
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      await requireWorkItemVisible(ctx.tx, me, id)
      await reopenWorkItem(ctx, me, id, stepKey)
    })
    return getWorkItemDetail(db(), me, id)
  })

  /**
   * Large projects D14: send the item from its current step back to one of the step's send-back steps, with a reason.
   * A PM or admin, or staff assigned to an active task of the step; past the edge's limit only a PM (403
   * `send_back_limit`).
   */
  app.post('/work-items/:id/send-back', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const input = WorkItemSendBack.parse(request.body ?? {})
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      await requireWorkItemVisible(ctx.tx, me, id)
      await sendBackWorkItem(ctx, me, id, input)
    })
    return getWorkItemDetail(db(), me, id)
  })

  /** D10: the merge request's code review comments on the item, and whether the viewer may send open ones to the AI. */
  app.get('/work-items/:id/review-comments', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await requireWorkItemVisible(db(), request.me, id)
    const q = ReviewCommentQuery.parse(request.query ?? {})
    const [item] = await db().select({ id: workItems.id, projectId: workItems.projectId }).from(workItems).where(eq(workItems.id, id))
    if (!item) throw notFound()
    const page = await reviewCommentsOf(db(), item, q)
    const { canSend, why } = await sendState(db(), request.me, id)
    return ReviewCommentList.parse({ ...page, canSend, why })
  })

  /**
   * D10 "ส่งให้ AI แก้": the selected open comments go to the code task's AI (its runner, D8) as a `changes` request.
   * A DEV, PM or admin, or the open review's assignee; 409 `invalid_state` when the code review is not open.
   */
  app.post('/work-items/:id/review-comments/send', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const input = SendReviewCommentsInput.parse(request.body ?? {})
    const me = request.me
    return runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      await requireWorkItemVisible(ctx.tx, me, id)
      return sendReviewComments(ctx, me, id, input)
    })
  })

  app.get('/me/todo', async (request) => {
    requireStaff(request)
    // 1.108.0: `?unit=` keeps the rows of projects owned by that unit or one of its sub-units.
    const { unit } = UnitFilterQuery.parse(request.query ?? {})
    const todo = await getTodo(db(), request.me)
    return unit ? todoOfProjects(todo, await projectsOfUnit(db(), unit)) : todo
  })

  // Staff, or anyone for a REQUESTER task assigned to them (getTask applies the same rule, 404 otherwise).
  app.get('/tasks/:id', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    return getTask(db(), request.me, id)
  })

  /**
   * Task mutations. The body is validated first; then, inside the transaction, non-members get 404
   * (not 403) so task ids are never confirmed to exist. Returns the fresh task.
   * `requesterTask` routes also accept a REQUESTER task assigned to the caller (requesters included);
   * the rest are staff-only and refuse requesters before any lookup.
   */
  const taskAction = <B>(
    path: string,
    access: 'staff' | 'requesterTask',
    parse: (body: unknown) => B,
    act: (ctx: WorkCtx, me: Me, id: string, body: B) => Promise<void>,
  ) =>
    app.post(`/tasks/:id/${path}`, async (request) => {
      if (access === 'staff') requireStaff(request)
      else requireSignedIn(request)
      const { id } = IdParams.parse(request.params)
      const body = parse(request.body)
      const me = request.me
      await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
        await requireTaskVisible(ctx.tx, me, id, { requesterTask: access === 'requesterTask' })
        await act(ctx, me, id, body)
      })
      return getTask(db(), me, id)
    })

  const none = () => undefined
  taskAction('start', 'requesterTask', none, (ctx, me, id) => startTask(ctx, me, id))
  taskAction('submit', 'requesterTask', (b) => TaskSubmit.parse(b ?? {}), (ctx, me, id, { lang, kudos, sendBackToStep, ...result }) =>
    submitTask(ctx, me, id, result, undefined, lang, kudos, 'page', sendBackToStep),
  )

  /** Task views D12: the caller's unsent work on a task (`{ draft }`, null when none). Requester tasks included. */
  app.get('/tasks/:id/draft', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    await requireTaskVisible(db(), request.me, id, { requesterTask: true })
    return getTaskDraft(db(), request.me, id)
  })
  /** Saves the draft: the assignee of an open task only (409 `invalid_state` otherwise). Deleted on submit. */
  app.put('/tasks/:id/draft', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    const { basis, ...input } = TaskDraftSave.parse(request.body ?? {})
    await requireTaskVisible(db(), request.me, id, { requesterTask: true })
    return db().transaction((tx) => saveTaskDraft(tx, request.me, id, input, { basis }))
  })

  /**
   * 1.117.11: a result file into the caller's task draft (the วางผลงาน drop box): the assignee of a current, non-code
   * task marked ทำนอก Yoda. Private to them, and never project knowledge, until they submit. Returns the Attachment.
   */
  app.post('/tasks/:id/draft/files', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await checkDropBox(db(), request.me, id)
    const { file, fields } = await readUpload(request, reply, draftUploadLimit, request.me.id)
    const keepFromAi = z.enum(['true', 'false']).optional().parse(fields.noAi || undefined) === 'true'
    const row = await storeDropBoxFile(app.deps, request.me, id, file, keepFromAi)
    return reply.status(201).send(await getAttachment(db(), row.id))
  })

  /**
   * 1.117.11: remove one of the caller's own files from their draft (its row and bytes), also after the task was given
   * back to Yoda: whatever is in the draft would otherwise go with the submit.
   */
  app.delete('/tasks/:id/draft/files/:attachmentId', async (request, reply) => {
    requireStaff(request)
    const { id, attachmentId } = draftFileParams.parse(request.params)
    const me = request.me
    await requireTaskVisible(db(), me, id, { requesterTask: false })
    await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      const p = await lockPlace(ctx.tx, id)
      if (!(await canSeeProject(ctx.tx, me, p.task.projectId))) throw notFound()
      if (p.archived) throw invalidState('project_archived')
      if (!['open', 'in_progress'].includes(p.task.state) || p.task.assigneeId !== me.id) throw invalidState()
      if (!(await removeTaskDraftFile(ctx.tx, id, me.id, attachmentId))) throw notFound()
    })
    await removeDroppedFiles(app.deps)
    return reply.code(204).send()
  })

  /**
   * The AI briefing (task views phase B, D4-D6): the current one, or `pending` while a new one is made (the page
   * shows the plain briefing meanwhile). A requester's task gets the four tiles only, without AI internals.
   */
  app.get('/tasks/:id/briefing', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    await requireTaskVisible(db(), request.me, id, { requesterTask: true })
    return TaskBriefingResponse.parse(await taskBriefing(app.deps, request.me, id))
  })
  /** The refresh button: a new briefing now, within the day's limit (staff). */
  app.post('/tasks/:id/briefing/refresh', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await requireTaskVisible(db(), request.me, id)
    return TaskBriefingResponse.parse(await taskBriefing(app.deps, request.me, id, { refresh: true }))
  })
  /**
   * The AI's draft of a person's task (docs/design/task-ai-draft.md): whoever may see the task reads it; its assignee
   * asks for a new one (at most TASK_AI_DRAFT_DAILY_RUNS a day) or discards it. Using it is a save of their own draft.
   */
  app.get('/tasks/:id/ai-draft', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    await requireTaskVisible(db(), request.me, id, { requesterTask: true })
    return TaskAiDraftResponse.parse(await taskAiDraft(app.deps, request.me, id))
  })
  app.post('/tasks/:id/ai-draft', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await requireTaskVisible(db(), request.me, id)
    return TaskAiDraftResponse.parse(await redraftTask(app.deps, request.me, id))
  })
  app.delete('/tasks/:id/ai-draft', async (request) => {
    requireSignedIn(request)
    const { id } = IdParams.parse(request.params)
    await requireTaskVisible(db(), request.me, id, { requesterTask: true })
    return TaskAiDraftResponse.parse(await discardTaskAiDraft(app.deps, request.me, id))
  })
  /**
   * The deep AI review of a design under approval (docs/design/design-review-qa.md): the project's staff read it; the
   * approver, an SA, a PM and the task's teammates ask for a new one, stop it, answer its questions or conclude them.
   */
  app.get('/tasks/:id/design-review', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await requireTaskVisible(db(), request.me, id)
    return DesignReviewResponse.parse(await designReview(app.deps, request.me, id))
  })
  app.post('/tasks/:id/design-review', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await requireTaskVisible(db(), request.me, id)
    return DesignReviewResponse.parse(await redoDesignReview(app.deps, request.me, id))
  })
  app.post('/tasks/:id/design-review/stop', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await requireTaskVisible(db(), request.me, id)
    return DesignReviewResponse.parse(await stopDesignReview(app.deps, request.me, id))
  })
  /** A runner reviews the design again with the code at hand; only when a person asks. */
  app.post('/tasks/:id/design-review/runner', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { note } = DesignReviewRunnerInput.parse(request.body ?? {})
    await requireTaskVisible(db(), request.me, id)
    return DesignReviewResponse.parse(await sendDesignReviewToRunner(app.deps, request.me, id, note))
  })
  app.post('/tasks/:id/design-review/runner/stop', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await requireTaskVisible(db(), request.me, id)
    return DesignReviewResponse.parse(await stopDesignRunner(app.deps, request.me, id))
  })
  /** Its findings were about an older design: a person adds them to the review anyway. */
  app.post('/tasks/:id/design-review/runner/add', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await requireTaskVisible(db(), request.me, id)
    return DesignReviewResponse.parse(await addOutdatedRunnerReview(app.deps, request.me, id))
  })
  app.post('/tasks/:id/design-review/questions/:questionId/answer', async (request) => {
    requireStaff(request)
    const { id, questionId } = DesignQuestionParams.parse(request.params)
    const { answer } = DesignReviewAnswerInput.parse(request.body ?? {})
    await requireTaskVisible(db(), request.me, id)
    return DesignReviewResponse.parse(await answerDesignQuestion(app.deps, request.me, id, questionId, answer))
  })
  app.post('/tasks/:id/design-review/questions/:questionId/settle', async (request) => {
    requireStaff(request)
    const { id, questionId } = DesignQuestionParams.parse(request.params)
    const { resolution } = DesignReviewSettleInput.parse(request.body ?? {})
    await requireTaskVisible(db(), request.me, id)
    return DesignReviewResponse.parse(await settleDesignQuestion(app.deps, request.me, id, questionId, resolution))
  })
  /** ถาม AI: one question about this task, answered from its sources (staff tasks; not for withheld items). */
  app.post('/tasks/:id/ask', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const input = TaskAskInput.parse(request.body ?? {})
    await requireTaskVisible(db(), request.me, id)
    // 1.117.22 (owner): not tied to this connection: the answer is kept for when the person comes back.
    return TaskAskResponse.parse(await askTask(app.deps, request.me, id, input))
  })
  /** 1.117.22: the caller's own recent questions on the task, and the one still being answered. */
  app.get('/tasks/:id/ask', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    await requireTaskVisible(db(), request.me, id)
    return TaskAskHistory.parse(await askHistory(app.deps, request.me, id))
  })
  taskAction('confirm', 'staff', none, (ctx, me, id) => confirmTask(ctx, me, id))
  taskAction('assign', 'staff', (b) => TaskAssign.parse(b), (ctx, me, id, { personId }) => assignTask(ctx, me, id, personId))
  taskAction('retry-ai', 'staff', none, (ctx, me, id) => retryAiTask(ctx, me, id))
  /** D12: a DEV or PM accepts a runner's code result although its tests fail, with a reason. */
  taskAction('override-failing-tests', 'staff', (b) => TaskTestsOverride.parse(b), (ctx, me, id, { reason }) => overrideFailingTests(ctx, me, id, reason))

  /** "Run without the files" (runner-step-files §4): `{ textOnly }`; the task as the caller sees it. */
  app.post('/tasks/:id/text-only', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const { textOnly } = z.object({ textOnly: z.boolean() }).parse(request.body ?? {})
    await setTaskTextOnly(app.deps, request.me, id, textOnly)
    return getTask(db(), request.me, id)
  })

  /** The task's assignee, or a PM / admin: raise a discussion on the task (it holds the step until it ends). */
  app.post('/tasks/:id/raise-discussion', async (request, reply) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    const body = TaskDiscussionCreate.parse(request.body)
    const me = request.me
    const discussionId = await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      await requireTaskVisible(ctx.tx, me, id, { requesterTask: false })
      return raiseFromTask(ctx, me, id, body)
    })
    return reply.status(201).send(await getDiscussion(db(), me, discussionId))
  })

  // ---- 1.106.0: teammates on any task (the task's workspace shares the list) ----

  function teamLimited(limiter: RateLimiter, me: Me, reply: { header(k: string, v: string): unknown }) {
    const r = limiter.take(me.id)
    if (!r.ok) {
      reply.header('retry-after', String(r.retryAfter))
      throw new HttpError(429, { error: 'rate_limited', retryAfter: r.retryAfter })
    }
  }

  app.get('/tasks/:id/team', async (request) => {
    requireStaff(request)
    const { id } = IdParams.parse(request.params)
    return getTaskTeam(db(), request.me, id)
  })

  app.get('/tasks/:id/team/candidates', async (request, reply) => {
    requireStaff(request)
    teamLimited(teamReadLimit, request.me, reply)
    const { id } = IdParams.parse(request.params)
    return taskTeamCandidates(db(), request.me, id)
  })

  app.post('/tasks/:id/team', async (request, reply) => {
    requireStaff(request)
    teamLimited(teamLimit, request.me, reply)
    const { id } = IdParams.parse(request.params)
    const input = TaskTeammateInput.parse(request.body)
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => addTaskTeammate(ctx, me, id, input))
    return getTaskTeam(db(), me, id)
  })

  /** `{ action: 'keep' }` keeps a previous owner; `{ note }` changes the part given to the teammate. */
  app.patch('/tasks/:id/team/:personId', async (request, reply) => {
    requireStaff(request)
    teamLimited(teamLimit, request.me, reply)
    const { id, personId } = PersonParams.parse(request.params)
    const input = TaskTeammatePatch.parse(request.body)
    const me = request.me
    await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => changeTaskTeammate(ctx, me, id, personId, input))
    return getTaskTeam(db(), me, id)
  })

  /** Removes a teammate (the owner, a PM, an admin), or leaves (the teammate themself). */
  app.delete('/tasks/:id/team/:personId', async (request, reply) => {
    requireStaff(request)
    teamLimited(teamLimit, request.me, reply)
    const { id, personId } = PersonParams.parse(request.params)
    const me = request.me
    const workspaceIds = await runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => removeTaskTeammate(ctx, me, id, personId))
    teammateGone(app.deps, workspaceIds, personId)
    return reply.code(204).send()
  })

  /** A teammate looked at the task (or its workspace): the to-do's "new since" starts again from now. */
  app.post('/tasks/:id/team/seen', async (request, reply) => {
    requireStaff(request)
    teamLimited(teamReadLimit, request.me, reply)
    const { id } = IdParams.parse(request.params)
    await requireTaskVisible(db(), request.me, id)
    await markTeamSeen(db(), request.me, id)
    return reply.code(204).send()
  })
}
