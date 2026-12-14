import {
  HANDOFF_KNOWLEDGE_MAX,
  HANDOFF_PROGRESS_MAX,
  HANDOFF_QUESTIONS_MAX,
  HandoffAskInput,
  HandoffDraftInput,
  HandoffKnowledgeInput,
  HandoffProgressInput,
  HandoffSearchInput,
  type DiscussionOption,
} from '@yoda/shared'
import type { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { and, desc, eq, sql } from 'drizzle-orm'
import type { FastifyBaseLogger } from 'fastify'
import { z } from 'zod'
import type { AiGateway } from '../ai/gateway.js'
import { projectContextBlock } from '../ai/project-context.js'
import { invalidState, notFound } from '../auth/plugin.js'
import { discussions, events, taskHandoffs, tasks, workflowTemplates, workItems } from '../db/schema.js'
import { raiseFromRunnerTask } from '../discussions/service.js'
import { searchKnowledge } from '../knowledge/search.js'
import { createAiEntryOnce, createEntry } from '../knowledge/service.js'
import { lockRunTask } from '../runners/claims.js'
import { defineTool, serveTools } from '../mcp/tool-server.js'
import { recordEvent, runWork, type WorkCtx } from '../work/context.js'
import { lockItem } from '../work/engine.js'
import { handoffBundle } from './bundle.js'
import type { HandoffCtx, HandoffDeps } from './service.js'

const NOTE_EXCERPT = 300

/** Refuses a note or question past the handoff's limit (L5): the handoff row is locked, so two calls cannot both pass. */
async function underCap(ctx: WorkCtx, handoffId: string, type: 'handoff.progress' | 'handoff.asked', max: number): Promise<void> {
  await ctx.tx.select({ id: taskHandoffs.id }).from(taskHandoffs).where(eq(taskHandoffs.id, handoffId)).for('update')
  const [row] = await ctx.tx
    .select({ n: sql<number>`count(*)::int` })
    .from(events)
    .where(and(eq(events.type, type), sql`${events.payload}->>'handoffId' = ${handoffId}`))
  if ((row?.n ?? 0) >= max) throw invalidState(type === 'handoff.progress' ? 'progress_limit' : 'question_limit')
}

/** Runs `fn` as the developer's agent on the handoff's task, locked, while the handoff is still open. */
async function onTask<T>(deps: HandoffDeps, hc: HandoffCtx, fn: (ctx: WorkCtx, task: typeof tasks.$inferSelect) => Promise<T>): Promise<T> {
  return runWork(deps, { id: hc.me.id, kind: 'ai' }, async (ctx) => {
    const task = await lockRunTask(ctx.tx, hc.handoff.taskId)
    await lockItem(ctx.tx, task.workItemId)
    const [h] = await ctx.tx.select({ state: taskHandoffs.state }).from(taskHandoffs).where(eq(taskHandoffs.id, hc.handoff.id)).for('update')
    if (h?.state !== 'open') throw invalidState('handoff_closed')
    return fn(ctx, task)
  })
}

/** The questions raised on the task (the agent's and anyone's), newest first, with their decision when made. */
async function questionsOf(deps: HandoffDeps, taskId: string): Promise<{ question: string; state: string; decision: string | null }[]> {
  const rows = await deps.db
    .select({ question: discussions.question, state: discussions.state, decision: discussions.decision })
    .from(discussions)
    .where(eq(discussions.taskId, taskId))
    .orderBy(desc(discussions.createdAt))
    .limit(20)
  return rows
}

/**
 * The tools a handoff token reaches (code-agent-handoff §9.3): read the task and the project, post progress and
 * questions, write knowledge drafts, draft the hand-back. Nothing else: no claims, results, approvals, infra or web.
 */
export function handoffTools(deps: HandoffDeps & { ai?: Pick<AiGateway, 'embed'> | null }, hc: HandoffCtx) {
  const h = hc.handoff
  return {
    get_handoff: defineTool({
      description:
        'Read the task again: the context (task, work item, requirements, design, review feedback, knowledge), earlier rounds, the repositories, the expected result, and the questions raised on the task with their answers. Returns { files, questions }.',
      input: z.object({}),
      run: async () => {
        const b = await handoffBundle(deps, hc)
        return { files: b.files.filter((f) => f.path.startsWith('.yoda/')), questions: await questionsOf(deps, h.taskId) }
      },
    }),
    project_context: defineTool({
      description: "What Yoda knows about the task's project: repositories, members and roles, who approves, conventions. Returns { projectContext }.",
      input: z.object({}),
      run: async () => {
        const [row] = await deps.db
          .select({ projectId: tasks.projectId, templateKey: workflowTemplates.key })
          .from(tasks)
          .innerJoin(workItems, eq(workItems.id, tasks.workItemId))
          .innerJoin(workflowTemplates, eq(workflowTemplates.id, workItems.templateId))
          .where(eq(tasks.id, h.taskId))
        if (!row) throw notFound()
        const block = await projectContextBlock(deps.db, row.projectId, { templateKeys: [row.templateKey], withPeople: true })
        if (block === null) throw invalidState('no_ai')
        return { projectContext: block }
      },
    }),
    search_knowledge: defineTool({
      description: "Search the knowledge base (facts, documents, decisions) of the task's project and the department. Returns { hits }.",
      input: HandoffSearchInput,
      run: async (i) => ({ hits: await searchKnowledge(deps.db, hc.me, { query: i.query, limit: i.limit, projectId: h.projectId, forAi: true }, deps.ai ?? null) }),
    }),
    post_progress: defineTool({
      description: 'A progress note on the task page (what you finished, what you are on). Returns { entryId }.',
      input: HandoffProgressInput,
      run: async (i) =>
        onTask(deps, hc, async (ctx, task) => {
          await underCap(ctx, h.id, 'handoff.progress', HANDOFF_PROGRESS_MAX)
          const entryId = await createEntry(ctx, hc.me, {
            scope: 'work_item',
            projectId: task.projectId,
            workItemId: task.workItemId,
            type: 'progress',
            title: 'ความคืบหน้า / Progress',
            body: i.note,
            noAi: false,
            status: 'draft',
            sourceKind: 'ai',
            sourceRef: task.id,
          })
          await recordEvent(ctx, {
            type: 'handoff.progress',
            projectId: task.projectId,
            workItemId: task.workItemId,
            taskId: task.id,
            payload: { handoffId: h.id, agentKind: h.agentKind, note: [...i.note].slice(0, NOTE_EXCERPT).join('') },
          })
          return { entryId }
        }),
    }),
    ask_human: defineTool({
      description:
        "Ask the team a question only they can answer (requirements, a design choice): a discussion on the task. Ask the developer you work with directly for anything else. The answer comes back in get_handoff's questions. Returns { discussionId }.",
      input: HandoffAskInput,
      run: async (i) =>
        onTask(deps, hc, async (ctx, task) => {
          await underCap(ctx, h.id, 'handoff.asked', HANDOFF_QUESTIONS_MAX)
          const [item] = await ctx.tx.select({ priority: workItems.priority }).from(workItems).where(eq(workItems.id, task.workItemId))
          const options: DiscussionOption[] = (i.options ?? [])
            .map((o) => o.trim().slice(0, 200))
            .filter(Boolean)
            .map((title, n) => ({ key: String.fromCharCode(97 + n), title, pros: '', cons: '' }))
          const discussionId = await raiseFromRunnerTask(ctx, hc.me, task.id, {
            question: i.question,
            details: i.details,
            priority: (item?.priority ?? 'normal') as 'low' | 'normal' | 'high' | 'urgent',
            options,
            requestBrief: options.length === 0,
          })
          await recordEvent(ctx, { type: 'handoff.asked', projectId: task.projectId, workItemId: task.workItemId, taskId: task.id, payload: { handoffId: h.id, discussionId } })
          return { discussionId }
        }),
    }),
    write_knowledge: defineTool({
      description: `A fact or document the next person needs, as a draft on the work item that a member confirms (at most ${HANDOFF_KNOWLEDGE_MAX} per handoff; never secrets or patient data). Returns { entryId }.`,
      input: HandoffKnowledgeInput,
      run: async (i) =>
        onTask(deps, hc, async (ctx, task) => {
          const [row] = await ctx.tx
            .update(taskHandoffs)
            .set({ knowledgeWrites: sql`${taskHandoffs.knowledgeWrites} + 1` })
            .where(and(eq(taskHandoffs.id, h.id), sql`${taskHandoffs.knowledgeWrites} < ${HANDOFF_KNOWLEDGE_MAX}`))
            .returning({ n: taskHandoffs.knowledgeWrites })
          if (!row) throw invalidState('knowledge_limit')
          const entryId = await createAiEntryOnce(ctx, hc.me, {
            scope: 'work_item',
            projectId: task.projectId,
            workItemId: task.workItemId,
            type: i.type,
            title: i.title,
            body: i.body,
            noAi: false,
            sourceRef: task.id,
          })
          return { entryId }
        }),
    }),
    draft_hand_back: defineTool({
      description:
        'When you are done: your summary (what changed and why, how it was tested, what is left, YODA-NO-CHANGE lines) and what you decided, tried and left open. The developer hands back with yoda-runner hand-back; this does not submit. Returns { ok }.',
      input: HandoffDraftInput,
      run: async (i) =>
        onTask(deps, hc, async (ctx) => {
          await ctx.tx.update(taskHandoffs).set({ draft: { summary: i.summary, ...(i.digest ? { digest: i.digest } : {}) }, updatedAt: sql`now()` }).where(eq(taskHandoffs.id, h.id))
          return { ok: true }
        }),
    }),
  }
}

/** The MCP server for one request of one authenticated handoff. */
export function createHandoffMcpServer(deps: HandoffDeps & { ai?: Pick<AiGateway, 'embed'> | null }, hc: HandoffCtx, log: FastifyBaseLogger): Server {
  return serveTools(handoffTools(deps, hc), log, { handoffId: hc.handoff.id })
}
