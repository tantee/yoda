import { requiredTags } from '../workflow/policy.js'
import { gapsOf, projectWorkflows, recordChoice } from '../workflow/select.js'
import { FILE_INPUT_AGENT_PRESETS, MEETING_AGENT_PRESETS, sourcesBlock, type WebSource, DiscussionCreate, DiscussionOption, isExtensionOnlyTemplate, KnowledgeCreate, Priority, WorkItemCreate, type ActionCard, type Me } from '@yoda/shared'
import { tool, type ToolSet } from 'ai'
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { errorSummary, type AiGateway } from '../ai/gateway.js'
import { HttpError, notFound } from '../auth/plugin.js'
import type { Db } from '../db/client.js'
import { knowledgeEntries, people, projects, workItems } from '../db/schema.js'
import { redactToolOutput } from '../defects/ai-view.js'
import { codeSummary, withoutGitLabLinks } from '../gitlab/repos.js'
import { createEntry, notGitLabDraft } from '../knowledge/service.js'
import { SHARED_FROM_NOTE, searchKnowledge } from '../knowledge/search.js'
import { createProposal, supersedePending } from '../proposals/service.js'
import type { WorkCtx } from '../work/context.js'
import { lockItem, memberRoles } from '../work/engine.js'
import { fileRequest, startsAtOnce } from '../requests/service.js'
import { canSeeProject, getMyAnswers, getMyRequests, getTodo, getWorkItemDetail, listTemplates, listWorkItems } from '../work/queries.js'
import { latestTemplate } from '../workflow/seed.js'
import { projectContextBlock } from '../ai/project-context.js'
import { lockProject } from '../projects/access.js'
import { presetByKey } from '../agent-tasks/presets.js'
import { secretaryMayStart } from '../agent-tasks/secretary.js'
import { insertAgentTask, taskRepos } from '../agent-tasks/service.js'
import { aiScope, renderOutline } from '../infra/ai.js'
import { repoTools, RepoRefusal, type RepoToolDeps } from './repo-tools.js'
import { relationTools } from './relation-tools.js'
import type { LookAi } from '../infra/ssh/look.js'
import { serverTools } from './server-tools.js'
import { myProjects } from '../relations/surface.js'

/**
 * A tool's write, applied only after the model's reply succeeded, in the same transaction that posts the reply
 * (so a failed or aborted chat leaves nothing half-done). `apply` re-checks permissions inside the transaction.
 */
export type PendingAction = (ctx: WorkCtx) => Promise<ActionCard | ActionCard[] | null>

/** A refusal whose message is safe to show the model and the person (no ids, SQL or stack). */
export class ToolRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ToolRefusal'
  }
}

export const NOT_AVAILABLE = 'This is not available to the assistant (the project is marked "do not send to AI").'
const NOT_MEMBER = 'You are not a member of that project, so I cannot do this there.'
const NOT_FOUND = 'Not found, or you do not have access to it.'
const OUT_OF_SCOPE = "In this thread I can only work on the thread's own project. Ask me in your personal chat for anything else."
const OWN_ITEM_ONLY =
  "This thread is visible to the requester, so I can only change or note things on the thread's own work item here. Ask me in your personal chat for anything else."

/** A requester-visible thread: writes only ever target the thread's own work item. */
function requireOwnItem(scope: ToolScope, workItemId: string | undefined): void {
  if (scope.requesterVisible && workItemId !== scope.workItemId) throw new ToolRefusal(OWN_ITEM_ONLY)
}

/**
 * Team threads (`projectId` set): everyone in the thread reads the reply, so tools work only on that project.
 * `hideStaffNames` (work_item threads): no staff names or internal notes in tool results.
 * `requesterVisible` (work_item threads whose item has a requester): no tools that return internal content
 * (knowledge search, project status, other work items); only this item (sanitized) and confirm-first writes.
 */
export type ToolScope = {
  projectId: string | null
  /** The thread's work item (work_item threads). */
  workItemId: string | null
  hideStaffNames: boolean
  requesterVisible: boolean
  /** The web sources this turn used so far (D6), recorded with a saved note. */
  webSources?: () => WebSource[]
  /** Called with the projects whose data a tool returned (D6: their web switch and site lists then apply). */
  touchProjects?: (projectIds: string[]) => Promise<void>
  /** The conversation the answer goes to: an agent task started from it posts its result there; repository reads are audited with it. */
  conversationId?: string | null
  /** The person's message this turn answers (a looking session's question is their own words, 1.127.0). */
  messageId?: string | null
  /** Another team's text reached the model this turn (review M3 of PR #222): the turn's web reads narrow. */
  foreignContent?: () => void
}
const PERSONAL: ToolScope = { projectId: null, workItemId: null, hideStaffNames: false, requesterVisible: false }

function requireInScope(scope: ToolScope, projectId: string): void {
  if (scope.projectId && scope.projectId !== projectId) throw new ToolRefusal(OUT_OF_SCOPE)
}

/**
 * One loggable line for an error: `errorSummary`'s first line, so database errors log the statement but never
 * its parameters (project content).
 */
export function logLine(err: unknown): string {
  return errorSummary(err).split('\n')[0]!
}

/** Maps any failure to a user-safe message; unexpected errors are logged (message only) and generalised. */
function safeMessage(err: unknown): string {
  if (err instanceof ToolRefusal || err instanceof RepoRefusal) return err.message
  if (err instanceof HttpError) {
    switch (err.statusCode) {
      case 404:
        return NOT_FOUND
      case 403:
        return 'You do not have permission to do that.'
      case 409:
        return 'That cannot be done in its current state.'
      default:
        return 'That request is not valid.'
    }
  }
  console.warn(`secretary tool failed: ${logLine(err)}`)
  return 'Something went wrong while doing that.'
}

/**
 * Runs a tool body; any failure becomes a tool error with a user-safe message. Every result passes
 * `redactToolOutput`, so a sensitive defect's title never reaches the model (plan decision 11).
 */
const guardedWith =
  (db: Db, me: Me) =>
  <I, O>(fn: (input: I) => Promise<O>) =>
  async (input: I): Promise<O> => {
    try {
      return (await redactToolOutput(db, me, await fn(input))) as O
    } catch (err) {
      throw new ToolRefusal(safeMessage(err))
    }
  }

const EXTENSION_ONLY = 'Defect reports are filed with Yoda Tester only; choose another workflow template.'

/** `repos`: the code host connections for the read-only repository tools (absent: no repository tools). */
export type ToolDeps = { db: Db; ai: Pick<AiGateway, 'embed'> & Partial<LookAi>; repos?: RepoToolDeps }

async function noAiProjects(db: Db, ids: string[]): Promise<Set<string>> {
  const set = [...new Set(ids)]
  if (!set.length) return new Set()
  const rows = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(inArray(projects.id, set), eq(projects.noAi, true)))
  return new Set(rows.map((r) => r.id))
}

/** The project when it exists and `me` (staff) may see it; refuses noAi projects. */
async function aiVisibleProject(db: Db, me: Me, projectId: string): Promise<{ id: string; name: string; autonomy: string }> {
  const [p] = await db
    .select({ id: projects.id, name: projects.name, noAi: projects.noAi, autonomy: projects.autonomy })
    .from(projects)
    .where(eq(projects.id, projectId))
  if (!p || !me.isStaff || !(await canSeeProject(db, me, p.id))) throw new ToolRefusal(NOT_MEMBER)
  if (p.noAi) throw new ToolRefusal(NOT_AVAILABLE)
  return p
}

async function aiVisibleWorkItem(db: Db, me: Me, workItemId: string) {
  const [w] = await db.select().from(workItems).where(eq(workItems.id, workItemId))
  if (!w || !me.isStaff || !(await canSeeProject(db, me, w.projectId))) throw new ToolRefusal(NOT_FOUND)
  const project = await aiVisibleProject(db, me, w.projectId)
  return { item: w, project }
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s)

const uuid = z.string().uuid()

/** Tools for staff: read what they can see (never noAi content) and prepare confirm-first changes. */
function staffTools(deps: ToolDeps, me: Me, pending: PendingAction[], scope: ToolScope): ToolSet {
  const { db } = deps
  const guarded = guardedWith(db, me)
  // Each project whose data a tool hands the model is reported (D6): the web policy then takes on that project's
  // switch and site lists for the rest of the answer, so a personal chat cannot read a web-off project and then search.
  const touch = async (ids: (string | null)[]) => {
    if (scope.touchProjects) await scope.touchProjects(ids.filter((x): x is string => !!x))
  }
  const seeProject = async (projectId: string) => {
    const p = await aiVisibleProject(db, me, projectId)
    await touch([p.id])
    return p
  }
  const seeWorkItem = async (workItemId: string) => {
    const r = await aiVisibleWorkItem(db, me, workItemId)
    await touch([r.item.projectId])
    return r
  }
  const tools: ToolSet = {
    search_knowledge: tool({
      description:
        'Search the knowledge base (documents, facts, decisions, progress notes) of the projects the person can see, plus department knowledge. Optionally limit to one project.',
      inputSchema: z.object({ query: z.string().trim().min(1).max(500), projectId: uuid.optional() }),
      execute: guarded(async ({ query, projectId: asked }) => {
        if (asked) requireInScope(scope, asked)
        const projectId = scope.projectId ?? asked
        if (projectId) await seeProject(projectId)
        const hits = await searchKnowledge(db, me, { query, projectId, forAi: true, limit: 8 }, deps.ai)
        await touch(hits.map((h) => h.projectId))
        const names = await projectNames(db, hits.map((h) => h.projectId))
        // Knowledge another project shared (1.112.0) is another team's text (review M3 of PR #222): marked, and the
        // turn's web reads narrow.
        const mine = new Set((await myProjects(db, me)).map((p) => p.id))
        const foreign = (h: (typeof hits)[number]) => !!h.sharedFrom && !mine.has(h.sharedFrom)
        if (hits.some(foreign)) scope.foreignContent?.()
        return hits.map((h) => ({
          entryId: h.id,
          title: h.title,
          type: h.type,
          project: h.projectId ? (names.get(h.projectId) ?? null) : 'department',
          verified: h.status === 'confirmed',
          ...(foreign(h) ? { sharedByAnotherProject: SHARED_FROM_NOTE } : {}),
          text: h.snippet,
        }))
      }),
    }),

    project_context: tool({
      description:
        "What Yoda knows about a project: its linked repositories (address, host, default branch, connection), members and roles, who approves / reviews / verifies in each workflow, how knowledge is stored and verified, existing knowledge titles, the runners that can read the code, and setup warnings. Look here before asking the person about any of these.",
      inputSchema: z.object({ projectId: uuid }),
      execute: guarded(async ({ projectId }) => {
        requireInScope(scope, projectId)
        // Team internals (names, repositories, runners): never in a thread a requester reads.
        if (scope.requesterVisible || scope.hideStaffNames) throw new ToolRefusal(OUT_OF_SCOPE)
        await seeProject(projectId)
        return { projectContext: await projectContextBlock(db, projectId, { withPeople: true }) }
      }),
    }),

    infra_status: tool({
      description:
        "The infrastructure Yoda records for a project: where it runs (hosts, VMs, stacks), its databases, DNS, certificates (with expiry) and environments, with drift and out-of-date markers. Use it for questions such as which server a system runs on, which certificates expire soon, or what is affected if a server goes down. Read only; it never changes anything. Optionally one environment (prod, test, preview, dev, shared).",
      inputSchema: z.object({ projectId: uuid, environment: z.enum(['prod', 'test', 'preview', 'dev', 'shared']).optional() }),
      execute: guarded(async ({ projectId, environment }) => {
        requireInScope(scope, projectId)
        if (scope.requesterVisible || scope.hideStaffNames) throw new ToolRefusal(OUT_OF_SCOPE)
        await seeProject(projectId)
        return { infra: renderOutline(await aiScope(db, projectId), { environment }) }
      }),
    }),

    my_todo: tool({
      description: "The person's to-do: their open tasks, tasks waiting for their confirmation, and proposals they may decide.",
      inputSchema: z.object({}),
      execute: guarded(async () => {
        const todo = await getTodo(db, me)
        const hidden = await noAiProjects(db, [
          ...todo.tasks.map((t) => t.projectId),
          ...todo.confirmations.map((t) => t.projectId),
          ...todo.proposals.flatMap((p) => (p.projectId ? [p.projectId] : [])),
          ...todo.awaitingAdvance.map((w) => w.projectId),
        ])
        const task = (t: (typeof todo.tasks)[number]) => ({
          taskId: t.id,
          title: t.title.th,
          workItemId: t.workItemId,
          workItem: t.workItemTitle,
          project: t.projectName,
          priority: t.workItemPriority,
          state: t.state,
        })
        const visible = <T extends { projectId: string | null }>(xs: T[]) => xs.filter((x) => !x.projectId || !hidden.has(x.projectId))
        await touch([...todo.tasks, ...todo.confirmations, ...todo.proposals, ...todo.awaitingAdvance].map((x) => x.projectId))
        const all = todo.tasks.length + todo.confirmations.length + todo.proposals.length + todo.awaitingAdvance.length
        const shown = visible(todo.tasks).length + visible(todo.confirmations).length + visible(todo.proposals).length + visible(todo.awaitingAdvance).length
        return {
          myTasks: visible(todo.tasks).map(task),
          toConfirm: visible(todo.confirmations).map(task),
          proposalsToDecide: visible(todo.proposals).map((p) => ({ proposalId: p.id, kind: p.kind, summary: p.summary })),
          stepsAwaitingAdvance: visible(todo.awaitingAdvance).map((w) => ({ workItemId: w.id, title: w.title })),
          notAvailableToAssistant: all - shown,
        }
      }),
    }),

    project_status: tool({
      description: 'Status of a project: its active work items with priority and current step.',
      inputSchema: z.object({ projectId: uuid }),
      execute: guarded(async ({ projectId }) => {
        requireInScope(scope, projectId)
        const p = await seeProject(projectId)
        const items = await listWorkItems(db, me, projectId)
        const count = (state: string) => items.filter((w) => w.state === state).length
        return {
          project: p.name,
          autonomy: p.autonomy,
          counts: { active: count('active'), done: count('done'), cancelled: count('cancelled') },
          activeWorkItems: items
            .filter((w) => w.state === 'active')
            .slice(0, 30)
            .map((w) => ({
              workItemId: w.id,
              title: w.title,
              priority: w.priority,
              currentStep: w.currentStepKey,
              awaitingAdvance: w.awaitingAdvance,
            })),
        }
      }),
    }),

    work_item: tool({
      description: 'Details of one work item: description, steps, open tasks, recent progress notes and (where shown) its code status in GitLab.',
      inputSchema: z.object({ workItemId: uuid }),
      execute: guarded(async ({ workItemId }) => {
        const { item } = await seeWorkItem(workItemId)
        requireInScope(scope, item.projectId)
        // A requester-visible thread only ever shows its own work item.
        if (scope.requesterVisible && workItemId !== scope.workItemId) throw new ToolRefusal(OUT_OF_SCOPE)
        const d = await getWorkItemDetail(db, me, workItemId)
        // A requester reads (or may later read) work_item threads: no GitLab links, issues or merge requests there.
        const readable = scope.hideStaffNames || scope.requesterVisible
        const code = readable ? null : await codeSummary(db, workItemId)
        return {
          workItemId,
          title: d.title,
          description: clip(readable ? await withoutGitLabLinks(db, d.projectId, d.description) : d.description, 2000),
          priority: d.priority,
          state: d.state,
          steps: d.steps.map((s) => ({ name: s.name.th, status: s.status })),
          openTasks: d.tasks
            .filter((t) => ['proposed', 'open', 'in_progress', 'submitted'].includes(t.state))
            .map((t) => ({
              taskId: t.id,
              title: t.title.th,
              role: t.role,
              state: t.state,
              ...(scope.hideStaffNames ? {} : { assignee: t.assigneeName }),
            })),
          ...(scope.hideStaffNames ? {} : { recentProgress: await progressNotes(db, workItemId, 5) }),
          ...(code ? { code } : {}),
        }
      }),
    }),

    propose_work_item: tool({
      description:
        'Propose a new work item in a project with the workflow (templateKey) that fits it: the smallest that fits the work, never a lighter one to skip approvals. An unknown or unsuitable workflow is refused with the ones to use. Creates a confirmation card; nothing is created until the person (or a PM) confirms it.',
      inputSchema: z.object({
        projectId: uuid,
        title: z.string().trim().min(1).max(200),
        description: z.string().max(10000),
        templateKey: z.string().min(1),
        priority: Priority,
        requesterId: uuid.optional(),
      }),
      execute: guarded(async (input) => {
        requireInScope(scope, input.projectId)
        // Naming someone else as the requester is for staff in threads the requester cannot read.
        if (input.requesterId && (!me.isStaff || scope.requesterVisible)) {
          throw new ToolRefusal('I cannot set a requester from this thread. Ask me in your personal chat.')
        }
        await seeProject(input.projectId)
        if (isExtensionOnlyTemplate(input.templateKey)) throw new ToolRefusal(EXTENSION_ONLY)
        // Only the project's workflows, and only one that keeps the floors the request needs (workflow library D5).
        const pw = await projectWorkflows(db, input.projectId)
        const offered = () =>
          [...pw.templates.entries()].map(([k, w]) => `${k} (${w.def.name.en}: ${w.def.description?.en ?? ''})`).join('; ')
        if (!(await latestTemplate(db, input.templateKey)) || !pw.templates.has(input.templateKey)) {
          throw new ToolRefusal(`That workflow is not used in this project. Use one of: ${offered()}.`)
        }
        const required = requiredTags({ text: `${input.title}\n${input.description}` }, pw.typeFloors)
        const gaps = gapsOf(pw, input.templateKey, required) ?? []
        if (gaps.length) {
          const ok = [...pw.templates.keys()].filter((k) => (gapsOf(pw, k, required) ?? ['x']).length === 0)
          throw new ToolRefusal(`That workflow lacks approvals this request needs (${gaps.join(', ')}). Use one of: ${ok.join(', ')}.`)
        }
        if (input.requesterId) await requirePerson(db, input.requesterId)
        const payload = WorkItemCreate.parse({ ...input, projectId: undefined })
        // Request triage (1.90.0): a request into the project's inbox instead, a PM's too (1.117.2).
        if (!(await startsAtOnce(db, me, input.projectId))) {
          pending.push(async (ctx) => {
            if (!me.isAdmin && !(await memberRoles(ctx.tx, input.projectId, me.id))) throw notFound()
            const filed = await fileRequest(ctx, {
              projectId: input.projectId,
              title: payload.title,
              summary: payload.description,
              priority: payload.priority,
              templateKey: payload.templateKey,
              source: 'chat',
              requesterId: input.requesterId ?? me.id,
              filedBy: me.id,
            })
            return { type: 'request_filed', requestId: filed.id, number: filed.number, title: payload.title }
          })
          return { status: 'prepared', note: "The request is filed into the project's request inbox with your reply; the project's PM triages it before any work item is created." }
        }
        pending.push(async (ctx) => {
          if (!me.isAdmin && !(await memberRoles(ctx.tx, input.projectId, me.id))) throw notFound()
          const choiceId = await recordChoice(ctx.tx, {
            projectId: input.projectId,
            source: 'propose',
            suggestedKey: input.templateKey,
            requiredTags: required,
            createdBy: me.id,
          })
          const proposalId = await createProposal(ctx, {
            projectId: input.projectId,
            workItemId: null,
            kind: 'create_work_item',
            summary: input.title,
            reason: '',
            payload: { ...payload, projectId: input.projectId, choiceId },
            onBehalfOf: me.id,
          })
          return { type: 'proposal', proposalId }
        })
        return { status: 'prepared', note: 'A confirmation card will be attached to your reply. The work item is created only once someone confirms it.' }
      }),
    }),

    propose_priority: tool({
      description: "Suggest a work item's priority. This always becomes a proposal a PM confirms; it is never applied directly.",
      inputSchema: z.object({ workItemId: uuid, priority: Priority, reason: z.string().trim().min(1).max(2000) }),
      execute: guarded(async ({ workItemId, priority, reason }) => {
        requireOwnItem(scope, workItemId)
        const { item } = await seeWorkItem(workItemId)
        requireInScope(scope, item.projectId)
        if (item.state !== 'active') throw new ToolRefusal('That work item is no longer active.')
        if (item.priority === priority) throw new ToolRefusal(`The priority is already ${priority}.`)
        pending.push(async (ctx) => {
          const locked = await lockItem(ctx.tx, workItemId)
          if (!me.isAdmin && !(await memberRoles(ctx.tx, locked.projectId, me.id))) throw notFound()
          if (locked.state !== 'active') throw new ToolRefusal('That work item is no longer active.')
          // The secretary never changes priority itself, whatever the project's autonomy: a PM decides.
          await supersedePending(ctx, workItemId, 'priority_change')
          const proposalId = await createProposal(ctx, {
            projectId: locked.projectId,
            workItemId,
            kind: 'priority_change',
            summary: `${locked.title}: ${locked.priority} → ${priority}`,
            reason,
            payload: { priority },
            onBehalfOf: me.id,
          })
          return { type: 'proposal', proposalId }
        })
        return { status: 'prepared', note: 'A priority change proposal will be attached to your reply; a PM must confirm it.' }
      }),
    }),

    raise_discussion: tool({
      description:
        'Propose raising a discussion for the team about a decision with real trade-offs or conflicting requirements, linked to a project or one of its work items. Creates a confirmation card; the discussion is raised only once the person (or a PM) confirms it, and an AI brief is then prepared.',
      inputSchema: z.object({
        question: z.string().trim().min(1).max(500),
        details: z.string().max(20000).default(''),
        workItemId: uuid.optional(),
        projectId: uuid.optional(),
        options: z.array(DiscussionOption).max(8).default([]),
      }),
      execute: guarded(async (input) => {
        if (input.projectId) requireInScope(scope, input.projectId)
        // In a work item's thread the discussion belongs to that work item.
        if (scope.workItemId && input.workItemId && input.workItemId !== scope.workItemId) throw new ToolRefusal(OUT_OF_SCOPE)
        const workItemId = input.workItemId ?? scope.workItemId ?? undefined
        let projectId = input.projectId ?? scope.projectId ?? undefined
        if (workItemId) {
          const { item } = await seeWorkItem(workItemId)
          requireInScope(scope, item.projectId)
          if (projectId && projectId !== item.projectId) throw new ToolRefusal('That work item is not in that project.')
          if (item.state !== 'active') throw new ToolRefusal('That work item is no longer active.')
          projectId = item.projectId
        } else if (projectId) {
          await seeProject(projectId)
        } else {
          throw new ToolRefusal('A discussion needs a project or a work item.')
        }
        const parsed = DiscussionCreate.parse({ ...input, projectId, workItemId })
        const keys = parsed.options.map((o) => o.key)
        if (new Set(keys).size !== keys.length) throw new ToolRefusal('Option keys must be unique.')
        const payload = { question: parsed.question, details: parsed.details, priority: parsed.priority, options: parsed.options }
        const targetProject = projectId!
        pending.push(async (ctx) => {
          if (!me.isAdmin && !(await memberRoles(ctx.tx, targetProject, me.id))) throw notFound()
          if (workItemId) {
            const locked = await lockItem(ctx.tx, workItemId)
            if (locked.state !== 'active') throw new ToolRefusal('That work item is no longer active.')
          }
          const proposalId = await createProposal(ctx, {
            projectId: targetProject,
            workItemId: workItemId ?? null,
            kind: 'raise_discussion',
            summary: parsed.question,
            reason: '',
            payload,
            onBehalfOf: me.id,
          })
          return { type: 'proposal', proposalId }
        })
        return { status: 'prepared', note: 'A confirmation card will be attached to your reply. The discussion is raised only once someone confirms it.' }
      }),
    }),

    propose_agent_task: tool({
      description:
        "Hand a task to a runner agent when the answer needs the current code, a long read, running the tests, or fresher facts than Yoda's knowledge holds, or when the person asks for a runner. Write the goal as the person would. presetKey: explore (how the code works, impact), investigate (root cause of a bug, with a proposed patch), deck (a slide deck), report (a report or diagram), analysis (data analysis), research (a question that needs outside facts, answered with sources), custom (anything else), or a department or project preset's key. needsCode false: no repository is read (it may then run on Yoda's own AI). In a propose project, or when it needs the web or the day's cap is reached, this becomes a card the person confirms; in an auto-assign project a task without the web may start at once. Say why in one line (shown on the card).",
      inputSchema: z.object({
        projectId: uuid,
        workItemId: uuid.optional(),
        goal: z.string().trim().min(3).max(4000),
        presetKey: z.string().trim().max(40).optional(),
        needsCode: z.boolean().default(true),
        web: z.boolean().default(false),
        why: z.string().trim().min(1).max(300),
      }),
      execute: guarded(async (input) => {
        requireInScope(scope, input.projectId)
        requireOwnItem(scope, input.workItemId)
        await seeProject(input.projectId)
        if (input.workItemId) {
          const { item } = await seeWorkItem(input.workItemId)
          if (item.projectId !== input.projectId) throw new ToolRefusal('That work item is not in that project.')
          if (item.state !== 'active') throw new ToolRefusal('That work item is no longer active.')
        }
        const key = input.presetKey ?? (input.needsCode ? 'explore' : 'custom')
        const preset = await presetByKey(db, input.projectId, key)
        if (!preset || !preset.startableBy.includes('secretary')) {
          throw new ToolRefusal('Unknown agent preset. Use explore, investigate or custom, or a preset the team has added.')
        }
        // Meeting and file presets need an agenda or files a person picks: started from the agenda page or the dialog.
        if ((MEETING_AGENT_PRESETS as readonly string[]).includes(key) || (FILE_INPUT_AGENT_PRESETS as readonly string[]).includes(key)) {
          throw new ToolRefusal('That preset needs a meeting or files a person picks: tell them to use "Ask a runner" on the agenda or work item page.')
        }
        const first = await secretaryMayStart(db, { projectId: input.projectId, personId: me.id, web: input.web, preset })
        pending.push(async (ctx) => {
          if (!me.isAdmin && !(await memberRoles(ctx.tx, input.projectId, me.id))) throw notFound()
          // The daily caps are counted under the project lock, so two answers never both pass the last slot.
          await lockProject(ctx.tx, input.projectId, 'exclusive')
          if (input.workItemId) {
            const locked = await lockItem(ctx.tx, input.workItemId)
            if (locked.state !== 'active') throw new ToolRefusal('That work item is no longer active.')
          }
          const decision = await secretaryMayStart(ctx.tx, { projectId: input.projectId, personId: me.id, web: input.web, preset })
          const repoIds = input.needsCode ? await taskRepos(ctx.tx, input.projectId, input.workItemId ?? null) : []
          const agentTaskId = await insertAgentTask(ctx, {
            projectId: input.projectId,
            workItemId: input.workItemId ?? null,
            taskId: null,
            preset: input.needsCode ? preset : { ...preset, repos: false },
            goal: input.goal,
            repoIds,
            web: input.web,
            createdBy: me.id,
            origin: 'secretary',
            // Its result is posted back into the conversation it was asked from (own chat or project thread).
            conversationId: scope.conversationId ?? null,
            state: decision.start ? 'queued' : 'proposed',
            why: input.why,
            autoStarted: decision.start,
          })
          return { type: 'agent_task', agentTaskId }
        })
        return first.start
          ? { status: 'prepared', note: 'The task starts when your reply is sent; its card (progress and result) is attached to your reply, and its result is posted in this conversation when it finishes.' }
          : { status: 'prepared', note: 'A card is attached to your reply; nothing runs until the person confirms it.', why: first.why }
      }),
    }),

    save_note: tool({
      description: 'Save a note (a fact or a memory) to a project, or to one of its work items, as an unverified draft for the team to confirm.',
      inputSchema: z.object({
        projectId: uuid,
        workItemId: uuid.optional(),
        type: z.enum(['fact', 'memory']),
        title: z.string().trim().min(1).max(300),
        body: z.string().max(20000),
      }),
      execute: guarded(async (input) => {
        requireInScope(scope, input.projectId)
        requireOwnItem(scope, input.workItemId)
        await seeProject(input.projectId)
        if (input.workItemId) {
          const { item } = await seeWorkItem(input.workItemId)
          if (item.projectId !== input.projectId) throw new ToolRefusal(NOT_FOUND)
        }
        const create = KnowledgeCreate.parse({
          scope: input.workItemId ? 'work_item' : 'project',
          projectId: input.projectId,
          workItemId: input.workItemId,
          type: input.type,
          title: input.title,
          body: input.body,
        })
        pending.push(async (ctx) => {
          // Read when the reply is sent: every web source of the turn is recorded with the draft.
          const sources = sourcesBlock(scope.webSources?.() ?? [], /[\u0E00-\u0E7F]/.test(create.body))
          const body = sources ? `${create.body.trimEnd()}\n\n${sources}` : create.body
          const entryId = await createEntry(ctx, me, { ...create, body, status: 'draft', sourceKind: 'ai' })
          return { type: 'knowledge_saved', entryId, title: input.title }
        })
        return { status: 'prepared', note: 'The note will be saved as an unverified draft when your reply is sent.' }
      }),
    }),
  }
  // Read-only repository access (staff, never in a thread a requester reads): the project_context rules.
  if (deps.repos && !scope.requesterVisible && !scope.hideStaffNames) {
    const repo = repoTools(deps.repos, me, {
      seeProject,
      requireInScope: (projectId) => requireInScope(scope, projectId),
      conversationId: scope.conversationId ?? null,
    })
    for (const [name, t] of Object.entries(repo)) tools[name] = { ...t, execute: guarded(t.execute as (input: unknown) => Promise<unknown>) } as typeof t
  }
  // Server operations (1.101.0, phase 1: read only): staff, never in a thread a requester or outsider reads.
  if (!scope.requesterVisible && !scope.hideStaffNames) {
    Object.assign(tools, serverTools(db, me, pending, { projectId: scope.projectId, conversationId: scope.conversationId, messageId: scope.messageId, ai: deps.ai }, guarded, (m) => new ToolRefusal(m)))
  }
  // Work across projects (1.104.0): the project directory, by name, package or API type (directory cards only).
  // 1.109.0: and the send card of a request to another project (the person sends it, D8).
  if (!scope.requesterVisible && !scope.hideStaffNames) {
    Object.assign(
      tools,
      relationTools(db, me, {
        threadProjectId: scope.projectId,
        pending,
        guarded,
        refuse: (m) => new ToolRefusal(m),
        requireInScope: (projectId) => requireInScope(scope, projectId),
        // 1.112.0: another project's published surface and the question card (D9: in a thread, linked projects only).
        conversationId: scope.projectId ? null : (scope.conversationId ?? null),
        ...(deps.repos ? { hostDeps: deps.repos } : {}),
        ...(scope.foreignContent ? { onForeignContent: scope.foreignContent } : {}),
      }),
    )
  }
  // The person's to-do spans all their projects: personal chat only.
  if (scope.projectId) delete tools.my_todo
  // In the person's own chat a new request goes through the intake (summary, then their confirm button).
  else delete tools.propose_work_item
  // Team internals (names, repositories, runners) never reach a thread a non-staff person reads.
  if (scope.requesterVisible || scope.hideStaffNames) {
    delete tools.project_context
    // Infrastructure is staff-only (infra assets §5.2).
    delete tools.infra_status
  }
  // Agent tasks are staff-only (D9): never proposed in a work item's thread, which a requester may read.
  if (scope.requesterVisible || scope.hideStaffNames) delete tools.propose_agent_task
  if (scope.requesterVisible) {
    delete tools.search_knowledge
    delete tools.project_status
    // Staff-only deliberation never belongs in a thread the requester reads.
    delete tools.raise_discussion
  }
  return tools
}

/** Tools for requesters: only their own requests, never staff names or internal content. */
function requesterTools(deps: ToolDeps, me: Me, pending: PendingAction[]): ToolSet {
  const { db } = deps
  const guarded = guardedWith(db, me)
  const ownRequests = async () => {
    const list = await getMyRequests(db, me)
    const rows = list.length
      ? await db
          .select({ id: workItems.id, noAi: projects.noAi })
          .from(workItems)
          .innerJoin(projects, eq(projects.id, workItems.projectId))
          .where(inArray(workItems.id, list.map((r) => r.workItemId)))
      : []
    const hidden = new Set(rows.filter((r) => r.noAi).map((r) => r.id))
    return list.map((r) => ({ ...r, hidden: hidden.has(r.workItemId) }))
  }
  return {
    my_requests: tool({
      description: "The person's own requests and their plain-language status.",
      inputSchema: z.object({}),
      execute: guarded(async () =>
        (await ownRequests()).map((r) =>
          r.hidden
            ? { workItemId: r.workItemId, details: NOT_AVAILABLE }
            : { workItemId: r.workItemId, title: r.title, status: r.status, currentStep: r.currentStepName?.th ?? null, updatedAt: r.updatedAt },
        ),
      ),
    }),

    request_status: tool({
      description: "Status of one of the person's own requests, including anything waiting for their answer.",
      inputSchema: z.object({ workItemId: uuid }),
      execute: guarded(async ({ workItemId }) => {
        const r = (await ownRequests()).find((x) => x.workItemId === workItemId)
        if (!r) throw new ToolRefusal('I cannot find that request among your requests.')
        if (r.hidden) throw new ToolRefusal(NOT_AVAILABLE)
        const answers = (await getMyAnswers(db, me)).filter((t) => t.workItemId === workItemId)
        return {
          workItemId,
          title: r.title,
          status: r.status,
          currentStep: r.currentStepName?.th ?? null,
          updatedAt: r.updatedAt,
          waitingForYou: answers.map((t) => ({ title: t.title.th, instructions: clip(t.instructions.th, 500) })),
        }
      }),
    }),
  }
}

async function requirePerson(db: Db, id: string): Promise<void> {
  const [p] = await db.select({ id: people.id }).from(people).where(eq(people.id, id))
  if (!p) throw new ToolRefusal('That requester is not a known person.')
}

async function projectNames(db: Db, ids: (string | null)[]): Promise<Map<string, string>> {
  const set = [...new Set(ids.filter((x): x is string => !!x))]
  if (!set.length) return new Map()
  const rows = await db.select({ id: projects.id, name: projects.name }).from(projects).where(inArray(projects.id, set))
  return new Map(rows.map((r) => [r.id, r.name]))
}

/** Latest progress notes of a work item that may go to the AI (no noAi entries, entries of noAi files or unreviewed GitLab notes). */
export async function progressNotes(db: Db, workItemId: string, limit: number): Promise<{ title: string; text: string }[]> {
  const rows = await db
    .select({ title: knowledgeEntries.title, body: knowledgeEntries.body })
    .from(knowledgeEntries)
    .where(
      and(
        eq(knowledgeEntries.workItemId, workItemId),
        eq(knowledgeEntries.type, 'progress'),
        isNull(knowledgeEntries.supersededAt),
        notGitLabDraft(),
        sql`not ${knowledgeEntries.noAi}`,
        sql`not exists (select 1 from attachments a where a.id = ${knowledgeEntries.attachmentId} and a.no_ai)`,
      ),
    )
    .orderBy(desc(knowledgeEntries.createdAt), desc(knowledgeEntries.id))
    .limit(limit)
  return rows.map((r) => ({ title: r.title, text: clip(r.body, 800) }))
}

/** The tool set for the person: staff tools for staff, requester tools otherwise; `scope` for team threads. */
export function secretaryTools(deps: ToolDeps, me: Me, pending: PendingAction[], scope: ToolScope = PERSONAL): ToolSet {
  return me.isStaff ? staffTools(deps, me, pending, scope) : requesterTools(deps, me, pending)
}
