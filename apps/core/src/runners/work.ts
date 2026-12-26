import { clipVisibly } from '../ai/language.js'
import type {
  AskHumanInput,
  AwaitApprovalInput,
  ContextPack,
  DiscussionOption,
  KnowledgeSearchHit,
  ProgressInput,
  ProjectContextInput,
  SearchInput,
  SubmitInput,
  TemplateTask,
  WorkflowTemplateDef,
  WriteKnowledgeInput,
  KnowledgeSource,
  StepFile,
  StepFileLeftOut,
  PackSession,
  RecordConventionInput,
} from '@yoda/shared'
import { codegenConvention, runnableDevProfile } from '@yoda/shared'
import { RUNNER_REPOS_VERSION, runnerReaches } from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { AiRefused, type AiGateway } from '../ai/gateway.js'
import { projectContextBlock } from '../ai/project-context.js'
import { invalidState, notFound } from '../auth/plugin.js'
import type { Tx } from '../db/client.js'
import {
  mergeRequests,
  agentRuns,
  aiCalls,
  codeHostConnections,
  events,
  knowledgeEntries,
  projectRepos,
  projects,
  runnerSettings,
  tasks,
  toolApprovals,
  workflowTemplates,
  workItemRepos,
  workItems,
  workSessions,
} from '../db/schema.js'
import { raiseFromRunnerTask } from '../discussions/service.js'
import { workItemShortId } from '../gitlab/webhook.js'
import { buildContextPack, PACK_MAX_CHARS, renderCode, renderContextPack, type RunCode } from '../knowledge/context-pack.js'
import { searchKnowledge } from '../knowledge/search.js'
import { createAiEntryOnce, createEntry, proposeVersion } from '../knowledge/service.js'
import { screenMemory } from '../knowledge/memory-gate.js'
import { notify } from '../notifications/service.js'
import { runWork, recordEvent, type WorkCtx } from '../work/context.js'
import { lockItem, submitRunnerResult, submitTask, type WorkItemRow } from '../work/engine.js'
import { canSeeProject } from '../work/queries.js'
import { templateById } from '../workflow/seed.js'
import { getTestEnvironment } from '../test-env/service.js'
import { asOwner, lockRunTask, nowOf, requireLiveRun, workable, type RunnerCtx, type RunnerDeps } from './claims.js'

export { workable }
import { endRun } from './records.js'
import { runnerBranchPattern } from './merge-requests.js'
import { contactAt, liveAt } from './hold.js'
import { previousAttempts } from './handover.js'
import { aiTitleOf, sensitiveDefectIds } from '../defects/ai-view.js'
import { packFiles } from './run-files.js'
import { keepsSessions, packSession, recordSession } from './sessions.js'
import { askPeople, recordDecided, redactCommand } from './tool-approvals.js'

import { baseBranchFor } from '../streams/service.js'
import { importedBranchOf } from '../imports/service.js'
import { phaseBaseBranch } from '../work/phases.js'
import { contractsForRunner, type SurfaceDeps } from '../relations/surface.js'
import { acrossRepos, holdForRepos, itemRepoLinks, mrListText, nextRepos, pendingRepos, runnerUpgradeNeeded, upstreamFor } from '../work/repo-plan.js'
import { fixFocusOf } from '../work/repo-order.js'
export type { RunCode }

/** Runner calls that read knowledge may embed the query. */
export type RunnerWorkDeps = RunnerDeps & { ai?: Pick<AiGateway, 'embed'> | null }

type TaskRow = typeof tasks.$inferSelect

const SLUG_MAX = 40
const NOTE_EXCERPT = 300

/**
 * The branch a runner pushes for a work item: `yoda/<first 8 hex of its id>-<slug>`, the slug being the title
 * in ASCII `a-z0-9-` (accents dropped, at most 40 characters), or `work` when nothing ASCII is left (Thai).
 */
export function branchFor(workItemId: string, title: string): string {
  const slug = title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+/, '')
    .slice(0, SLUG_MAX)
    .replace(/-+$/, '')
  return `yoda/${workItemShortId(workItemId)}-${slug || 'work'}`
}

/** The template task's capability (null without one). */
async function capabilityOf(tx: Tx, item: WorkItemRow, task: { stepKey: string; templateTaskKey: string }): Promise<TemplateTask['capability'] | null> {
  const def = (await templateById(tx, item.templateId)) as WorkflowTemplateDef | null
  return def?.steps.find((s) => s.key === task.stepKey)?.tasks.find((t) => t.key === task.templateTaskKey)?.capability ?? null
}

export async function runCode(
  db: RunnerDeps['db'] | Tx,
  item: Pick<WorkItemRow, 'id' | 'title' | 'projectId' | 'streamId' | 'featureFlag' | 'parentId'>,
  opts: { /** 1.79.0: the run's task: a fix of an earlier repository's merge request works that repository first. */ taskId?: string } = {},
): Promise<RunCode> {
  const rows = await db
    .select({
      repoId: projectRepos.id,
      path: projectRepos.pathWithNamespace,
      webUrl: projectRepos.webUrl,
      defaultBranch: projectRepos.defaultBranch,
      devProfile: projectRepos.devProfile,
      role: projectRepos.role,
      scope: workItemRepos.scope,
      scopeReason: workItemRepos.scopeReason,
      scopeOrder: workItemRepos.scopeOrder,
      issueIid: workItemRepos.issueIid,
      issueUrl: workItemRepos.issueUrl,
      connection: codeHostConnections.slug,
    })
    .from(workItemRepos)
    .innerJoin(projectRepos, eq(projectRepos.id, workItemRepos.repoId))
    .leftJoin(codeHostConnections, eq(codeHostConnections.id, projectRepos.connectionId))
    .where(eq(workItemRepos.workItemId, item.id))
    .orderBy(sql`${workItemRepos.scopeOrder} asc nulls last`, asc(projectRepos.pathWithNamespace), asc(projectRepos.id))
  const hostOf = (url: string) => {
    try {
      return new URL(url).host.toLowerCase()
    } catch {
      return null
    }
  }
  // The branch name reaches GitLab and the agent: a sensitive defect's is made from the neutral title.
  const [settings] = await db.select({ allow: runnerSettings.allowUnsandboxedChecks }).from(runnerSettings).where(eq(runnerSettings.id, 1))
  const testEnv = await getTestEnvironment(db, item.projectId)
  const [project] = await db.select({ runnerAutoMode: projects.runnerAutoMode }).from(projects).where(eq(projects.id, item.projectId))
  const previewHost = testEnv ? hostnameOf(testEnv.url) : null
  // D3: a stream-mode item starts from and merges into its stream branch.
  const baseBranch = await baseBranchFor(db, item)
  // 1.47.0: an imported branch is the item's branch; its repo comes first (a runner works one repo per run).
  const imported = await importedBranchOf(db, item.id)
  // 1.67.0: the repositories still waiting for this item's change come first, in the plan's order.
  // 1.80.0: and in a later round, the ones with a merge request this task has not visited yet (roundRepos).
  const waiting = new Set((await nextRepos(db, item, opts.taskId)).map((r) => r.repoId))
  // 1.79.0: an automatic fix of an earlier repository's merge request (its pipeline failed while the next repository
  // waited for it): that repository is the one this run works, so it alone is marked waiting and comes first.
  const fix = opts.taskId ? await fixFocusOf(db, opts.taskId) : null
  if (fix && rows.some((r) => r.repoId === fix.repoId)) {
    waiting.clear()
    waiting.add(fix.repoId)
  }
  const across = waiting.size > 0 || rows.length > 1
  const repos = []
  for (const { scopeOrder: _order, ...r } of rows) {
    // Development phases: a stacked phase starts from the branch of the phase it follows, until that merges.
    const base = (await phaseBaseBranch(db, item, r.repoId)) ?? baseBranch
    repos.push({
      ...r,
      // Security re-review 3 (F1): a command stored before 1.85.0 that the rule refuses is left out, never failing the run.
      devProfile: runnableDevProfile(r.devProfile),
      scope: r.scope as 'change' | 'no_change' | null,
      host: hostOf(r.webUrl),
      ...(base ? { baseBranch: base } : {}),
      ...(across ? { pending: waiting.has(r.repoId) } : {}),
    })
  }
  const order = new Map(rows.map((r, i) => [r.repoId, r.scopeOrder ?? 1000 + i]))
  repos.sort((a, b) => Number(!!b.pending) - Number(!!a.pending) || order.get(a.repoId)! - order.get(b.repoId)!)
  // The imported branch's repository comes first only while it still waits (or nothing is planned): once it has its
  // merge request, the run works the next waiting repository on the item's own branch (security review B1).
  const useImport = imported && (!waiting.size || waiting.has(imported.repoId)) ? imported : null
  if (useImport) repos.sort((a, b) => Number(b.repoId === useImport.repoId) - Number(a.repoId === useImport.repoId))
  const working = repos.find((r) => r.defaultBranch)?.repoId ?? null
  const upstream = await upstreamFor(db, item, working)
  return {
    repos,
    ...(upstream.length ? { upstream } : {}),
    branch: useImport?.branch ?? (await openBranch(db, item.id, working)) ?? branchFor(item.id, await aiTitleOf(db, item, 'en')),
    ...(useImport ? { imported: { repoId: useImport.repoId, branch: useImport.branch } } : {}),
    ...(item.featureFlag ? { featureFlag: item.featureFlag } : {}),
    checks: { allowUnsandboxed: settings?.allow ?? false, previewHosts: previewHost ? [previewHost] : [] },
    autoMode: project?.runnerAutoMode ?? true,
  }
}

/**
 * 1.128.1: the runner branch of the item's open merge request in the repository a run works (the newest), so the next
 * round goes on there. The name is made from the title, which may have changed since; null before the first merge request.
 */
async function openBranch(db: RunnerDeps['db'] | Tx, workItemId: string, repoId: string | null): Promise<string | null> {
  if (!repoId) return null
  const rows = await db
    .select({ branch: mergeRequests.sourceBranch })
    .from(mergeRequests)
    .where(and(eq(mergeRequests.workItemId, workItemId), eq(mergeRequests.repoId, repoId), eq(mergeRequests.state, 'opened')))
    .orderBy(desc(mergeRequests.createdAt))
  const pattern = runnerBranchPattern(workItemId)
  return rows.find((r) => pattern.test(r.branch))?.branch ?? null
}

function hostnameOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return null
  }
}

/**
 * The context pack of a live run's task, as the owner sees it (404 when the owner no longer sees the project;
 * 409 `no_ai` for a no-AI project), with the work item's repos, issues and branch, also rendered as `# Code`,
 * and the template task's capability.
 */
export async function getContextPack(
  deps: RunnerWorkDeps,
  rc: RunnerCtx,
  runId: string,
): Promise<{
  text: string
  pack: ContextPack
  code: RunCode
  capability: TemplateTask['capability'] | null
  files: StepFile[]
  filesLeftOut: StepFileLeftOut[]
  session?: PackSession
}> {
  const run = await requireLiveRun(deps.db, rc, runId, nowOf(deps))
  const [row] = await deps.db
    .select({ projectId: tasks.projectId, workItemId: tasks.workItemId, stepKey: tasks.stepKey, templateTaskKey: tasks.templateTaskKey, item: workItems })
    .from(tasks)
    .innerJoin(workItems, eq(workItems.id, tasks.workItemId))
    .where(eq(tasks.id, run.taskId))
  if (!row || !(await canSeeProject(deps.db, rc.owner, row.projectId))) throw notFound()
  const code = await runCode(deps.db, row.item, { taskId: run.taskId })
  // The template task's capability (null for a task without one, e.g. an ad hoc task), so the runner knows
  // whether its result is a merge request.
  const def = (await templateById(deps.db, row.item.templateId)) as WorkflowTemplateDef | null
  const capability =
    def?.steps.find((s) => s.key === row.stepKey)?.tasks.find((t) => t.key === row.templateTaskKey)?.capability ?? null
  // What earlier runs of this task did (they failed, expired after the hold, or were released), so this one
  // continues and does not repeat side effects.
  // D8: a code run continues the agent session this runner holds, or starts one (with the last session's digest).
  const sess = capability === 'code-change' ? await packSession(deps.db, rc, run, row) : null
  const handover = await previousAttempts(deps.db, {
    kind: 'task',
    taskId: run.taskId,
    currentRunId: run.id,
    code: capability === 'code-change',
    digest: sess?.digest ?? null,
  })
  // The code and handover sections count toward the prompt budget.
  const maxChars = PACK_MAX_CHARS - renderCode(code).length - 1 - (handover ? handover.length + 1 : 0)
  try {
    const { pack } = await buildContextPack(deps, run.taskId, { me: rc.owner, maxChars })
    const text = renderContextPack(pack, code)
    // The step's real files (runner-step-files §2): the runner copies them into in/ and lists them in the prompt.
    const { files, filesLeftOut } = await packFiles(deps, rc, runId)
    // 1.112.0 (§7.1, D7): a code change gets the contract files of the projects this project uses (active relations).
    if (capability === 'code-change' && 'gitlab' in deps) {
      const contracts = await contractsForRunner({ ...(deps as RunnerWorkDeps & SurfaceDeps), gitlab: (deps as Partial<SurfaceDeps>).gitlab ?? null }, row.projectId).catch((err: unknown) => {
        console.warn(`run ${runId}: other projects' contract files left out (${(err as Error).name})`)
        return []
      })
      if (contracts.length) code.contracts = contracts
    }
    return { text: handover ? `${text}\n${handover}` : text, pack, code, capability, files, filesLeftOut, ...(sess ? { session: sess.session } : {}) }
  } catch (err) {
    if (err instanceof AiRefused && err.reason === 'no_ai') throw invalidState('no_ai')
    throw err
  }
}

/**
 * What Yoda knows about a project, for a live run (the same block as the context pack's "What Yoda knows about
 * this project"): the run's own project, with the approvers of its work item's template, unless `projectId` names
 * another project, which the run's owner must see (404 otherwise, as for an unknown project), with every
 * template's approvers. 409 `no_ai` for a project marked "do not send to AI"; entries and files so marked are
 * never listed.
 */
export async function projectContextForRunner(deps: RunnerDeps, rc: RunnerCtx, input: ProjectContextInput): Promise<string> {
  const run = await requireLiveRun(deps.db, rc, input.runId, nowOf(deps))
  const [row] = await deps.db
    .select({ projectId: tasks.projectId, templateKey: workflowTemplates.key })
    .from(tasks)
    .innerJoin(workItems, eq(workItems.id, tasks.workItemId))
    .innerJoin(workflowTemplates, eq(workflowTemplates.id, workItems.templateId))
    .where(eq(tasks.id, run.taskId))
  if (!row) throw notFound()
  const projectId = input.projectId ?? row.projectId
  if (!(await canSeeProject(deps.db, rc.owner, projectId))) throw notFound()
  const [project] = await deps.db.select({ noAi: projects.noAi }).from(projects).where(eq(projects.id, projectId))
  if (!project) throw notFound()
  if (project.noAi) throw invalidState('no_ai')
  const own = projectId === row.projectId
  const block = await projectContextBlock(deps.db, projectId, { templateKeys: own ? [row.templateKey] : undefined, withPeople: true })
  // Marked "do not send to AI" between the check and the load.
  if (block === null) throw invalidState('no_ai')
  return `${block}\n${RUNNER_KNOWLEDGE_POSTING}`
}

/** How a run posts knowledge, after the shared knowledge model. */
const RUNNER_KNOWLEDGE_POSTING =
  'From a run, post knowledge with write_knowledge (type fact, document, memory or progress; a title and a Markdown body, one topic per entry): it is saved on the run\'s work item as an unverified draft that a project member verifies.'

/**
 * Knowledge search for a live run, as the owner, without anything flagged "do not send to AI": the run's project
 * and department-wide knowledge only (a `workItemId` outside that project finds nothing).
 */
export async function searchForRunner(deps: RunnerWorkDeps, rc: RunnerCtx, input: SearchInput): Promise<KnowledgeSearchHit[]> {
  const run = await requireLiveRun(deps.db, rc, input.runId, nowOf(deps))
  const [task] = await deps.db.select({ projectId: tasks.projectId }).from(tasks).where(eq(tasks.id, run.taskId))
  if (!task) throw notFound()
  const { query, workItemId, limit } = input
  return searchKnowledge(deps.db, rc.owner, { query, workItemId, limit, projectId: task.projectId, forAi: true }, deps.ai)
}

/** A draft entry on the run's work item, written by `{ owner, ai }` (so attributed to the owner, on their behalf). */
async function writeDraft(
  ctx: WorkCtx,
  rc: RunnerCtx,
  task: Pick<TaskRow, 'id' | 'projectId' | 'workItemId'>,
  e: { type: WriteKnowledgeInput['type']; title: string; body: string; sources?: KnowledgeSource[] },
): Promise<string> {
  return createEntry(ctx, rc.owner, {
    scope: 'work_item',
    projectId: task.projectId,
    workItemId: task.workItemId,
    ...e,
    noAi: false,
    status: 'draft',
    sourceKind: 'ai',
    sourceRef: task.id,
  })
}

/** Security review of PR #164 (L2): shared memory drafts a run, and a runner in a day, may write. */
export const MEMORY_PER_RUN = 10
export const MEMORY_PER_RUNNER_DAY = 20

async function assertMemoryQuota(tx: Tx, rc: RunnerCtx, taskId: string, now: Date): Promise<void> {
  const k = knowledgeEntries
  const since = new Date(now.getTime() - 24 * 3600_000).toISOString()
  const [row] = await tx
    .select({
      task: sql<number>`count(*) filter (where ${k.sourceRef} = ${taskId})::int`,
      day: sql<number>`count(*)::int`,
    })
    .from(k)
    .where(
      and(
        eq(k.type, 'memory'),
        eq(k.sourceKind, 'ai'),
        isNull(k.workItemId),
        sql`${k.createdAt} > ${since}`,
        sql`${k.sourceRef} in (select r.task_id::text from agent_runs r where r.runner_id = ${rc.runner.id} and r.started_at > ${since} and r.task_id is not null)`,
      ),
    )
  if ((row?.task ?? 0) >= MEMORY_PER_RUN) throw invalidState(`memory_refused: at most ${MEMORY_PER_RUN} memory entries per run`)
  if ((row?.day ?? 0) >= MEMORY_PER_RUNNER_DAY) throw invalidState(`memory_refused: at most ${MEMORY_PER_RUNNER_DAY} memory entries per runner a day`)
}

/** Writes a draft knowledge entry on a live run's work item. */
export async function writeKnowledge(deps: RunnerDeps, rc: RunnerCtx, input: WriteKnowledgeInput): Promise<string> {
  const now = nowOf(deps)
  return runWork(deps, asOwner(rc), async (ctx) => {
    const { item, task } = await lockLiveRun(ctx.tx, rc, input.runId, now)
    if (!workable(rc, item, task)) throw invalidState('task_unavailable')
    const shared = input.type === 'memory' && (input.scope === 'project' || input.scope === 'org')
    // 1.83.0: shared memory is screened before anyone sees it (secrets and personal data are refused).
    if (input.type === 'memory') screenMemory(input.title, input.body)
    if (shared && (await sensitiveDefectIds(ctx.tx, [item.id])).has(item.id)) throw invalidState('memory_refused: a sensitive work item shares no memory')
    if (shared) await assertMemoryQuota(ctx.tx, rc, task.id, now)
    if (input.supersedes) {
      // Security review of PR #164 (M3): a proposal is of its entry's type, and shared memory is changed by people
      // (the review page), never by a run's proposal: a run writes a new memory draft instead.
      const [target] = await ctx.tx.select({ type: knowledgeEntries.type }).from(knowledgeEntries).where(eq(knowledgeEntries.id, input.supersedes))
      if (target && target.type !== input.type) throw invalidState('type_mismatch')
      if (target?.type === 'memory') throw invalidState('memory_refused: shared memory is changed by people; write a new memory entry')
      return proposeVersion(ctx, rc.owner, { targetId: input.supersedes, projectId: task.projectId, title: input.title, body: input.body, sources: input.sources, sourceRef: task.id })
    }
    if (shared) {
      // A draft a person confirms before other runners get it (D8). An org entry is a department draft: the runner's
      // owner need not be an admin to propose it (core writes it as the system), an admin confirms it.
      const org = input.scope === 'org'
      return createAiEntryOnce(ctx, org ? null : rc.owner, {
        scope: org ? 'department' : 'project',
        ...(org ? {} : { projectId: task.projectId }),
        type: 'memory',
        title: input.title,
        body: input.body,
        sources: input.sources,
        noAi: false,
        sourceRef: task.id,
      })
    }
    // Once per task and title: a retried run does not post the same entry twice (see `createAiEntryOnce`).
    return createAiEntryOnce(ctx, rc.owner, {
      scope: 'work_item',
      projectId: task.projectId,
      workItemId: task.workItemId,
      type: input.type,
      title: input.title,
      body: input.body,
      sources: input.sources,
      noAi: false,
      sourceRef: task.id,
    })
  })
}

/**
 * 1.67.0 `record_convention` (the runner's own tool, never its agent's): the codegen command the runner detected in the
 * run's repository, as a `fact` on the project's Knowledge page, once per project and repository, whichever run learnt
 * it first. Core writes the text from checked fields (security re-review N1): the repository must be linked to the
 * run's work item; the command and file names are checked by the input schema and `codegenByMatches`.
 */
export async function recordConvention(deps: RunnerDeps, rc: RunnerCtx, input: RecordConventionInput): Promise<string> {
  const now = nowOf(deps)
  return runWork(deps, asOwner(rc), async (ctx) => {
    const { item, task } = await lockLiveRun(ctx.tx, rc, input.runId, now)
    if (!workable(rc, item, task)) throw invalidState('task_unavailable')
    const repo = (await itemRepoLinks(ctx.tx, item.id)).find((l) => l.repoId === input.repoId)
    if (!repo) throw invalidState('repo_not_linked')
    const { title, body } = codegenConvention(repo.path, input)
    const [known] = await ctx.tx
      .select({ id: knowledgeEntries.id })
      .from(knowledgeEntries)
      .where(and(eq(knowledgeEntries.projectId, task.projectId), isNull(knowledgeEntries.workItemId), eq(knowledgeEntries.title, title), isNull(knowledgeEntries.supersededAt)))
      .limit(1)
    if (known) return known.id
    return createAiEntryOnce(ctx, rc.owner, { scope: 'project', projectId: task.projectId, type: 'fact', title, body, noAi: false, sourceRef: task.id })
  })
}

/**
 * Locks the run's task (global order), then the run row itself, which must still be live: one of this runner's,
 * `running`, its lease not passed. 409 `run_not_active` otherwise.
 */
export async function lockLiveRun(tx: Tx, rc: RunnerCtx, runId: string, now: Date): Promise<{ run: typeof agentRuns.$inferSelect; task: TaskRow; item: WorkItemRow }> {
  const ref = await requireLiveRun(tx, rc, runId, now)
  const task = await lockRunTask(tx, ref.taskId)
  const item = await lockItem(tx, task.workItemId)
  const [run] = await tx
    .select()
    .from(agentRuns)
    .where(and(eq(agentRuns.id, runId), eq(agentRuns.runnerId, rc.runner.id), eq(agentRuns.state, 'running'), liveAt(now)))
    .for('update')
  if (!run) throw invalidState('run_not_active')
  return { run, task, item }
}

/** A progress note: a draft `progress` entry, the `run.progress` event (with an excerpt), and a longer lease. */
export async function postProgress(deps: RunnerDeps, rc: RunnerCtx, input: ProgressInput): Promise<string> {
  const now = nowOf(deps)
  return runWork(deps, asOwner(rc), async (ctx) => {
    const { run, task, item } = await lockLiveRun(ctx.tx, rc, input.runId, now)
    if (!workable(rc, item, task)) throw invalidState('task_unavailable')
    await ctx.tx.update(agentRuns).set(contactAt(deps, now)).where(eq(agentRuns.id, run.id))
    const entryId = await writeDraft(ctx, rc, task, { type: 'progress', title: 'ความคืบหน้า / Progress', body: input.note })
    await recordEvent(ctx, {
      type: 'run.progress',
      projectId: task.projectId,
      workItemId: task.workItemId,
      taskId: task.id,
      payload: { runId: run.id, runnerId: run.runnerId, note: [...input.note].slice(0, NOTE_EXCERPT).join('') },
    })
    return entryId
  })
}


export type SubmitOutcome = 'accepted' | 'needs_person' | 'already_done' | 'task_unavailable' | 'repos_pending'

/**
 * A live run's result. An unassigned AI task is accepted through the engine as `{ owner, ai }` (reason
 * `runner_result`); the owner's own task is submitted as the owner. The run becomes `succeeded`. When the task
 * was already accepted meanwhile (e.g. by an MR effect) the run also succeeds and the task is left alone; when it
 * was taken over, cancelled or superseded the run is `released`. Reported cost is logged to `ai_calls` (job
 * `runner`), so it counts toward the project's monthly budget, whatever the outcome.
 */
export async function submitResult(
  deps: RunnerDeps,
  rc: RunnerCtx,
  input: SubmitInput,
  /**
   * 1.84.0: the text people read (the result in the team language). Markers such as `YODA-NO-CHANGE:` are parsed from
   * the runner's own `input.text`, never from a translation (security review of PR #166, finding 4).
   */
  opts: { display?: string } = {},
): Promise<{ outcome: SubmitOutcome }> {
  const display = opts.display ?? input.text
  const now = nowOf(deps)
  return runWork(deps, asOwner(rc), async (ctx) => {
    const { tx } = ctx
    const [prior] = await tx.select().from(agentRuns).where(eq(agentRuns.id, input.runId))
    if (prior?.taskId && prior.runnerId === rc.runner.id && prior.state === 'succeeded') return alreadySucceeded(ctx, rc, { ...prior, taskId: prior.taskId }, input)
    let live: Awaited<ReturnType<typeof lockLiveRun>>
    try {
      live = await lockLiveRun(tx, rc, input.runId, now)
    } catch (err) {
      // Read again after the locks: an MR effect may have ended the run while this submit waited for them.
      const [ended] = await tx.select().from(agentRuns).where(eq(agentRuns.id, input.runId))
      if (ended?.taskId && ended.runnerId === rc.runner.id && ended.state === 'succeeded') return alreadySucceeded(ctx, rc, { ...ended, taskId: ended.taskId }, input)
      throw err
    }
    const { run, task, item } = live
    const how = workable(rc, item, task)
    // D8/D9: the session the run used, and whether this runner keeps it for a follow-up.
    if (input.session && keepsSessions(rc.runner) && (await capabilityOf(tx, item, task)) === 'code-change') {
      await recordSession(tx, rc, task, (await runCode(tx, item)).branch, input.session)
    }
    let outcome: SubmitOutcome
    // 1.67.0: a code run on an item across repositories: the task stays open while other repositories wait.
    const code = !!how && input.tests?.status !== 'failing' && (await capabilityOf(tx, item, task)) === 'code-change'
    const hold = code ? await holdForRepos(ctx, item, task, run, { text: input.text, repoId: input.repoId ?? null }) : 'go'
    if (hold === 'held') {
      if (runnerReaches(rc.runner.version, RUNNER_REPOS_VERSION)) outcome = 'repos_pending'
      else {
        // An older runner always works the first repository: tell the PM it must be upgraded, not just wait.
        await runnerUpgradeNeeded(ctx, item, task, run, { id: rc.runner.id, name: rc.runner.name, version: rc.runner.version ?? null })
        outcome = 'needs_person'
      }
    } else if (hold === 'needs_person') {
      outcome = 'needs_person'
    } else if (how?.ai) {
      const across = code && acrossRepos(await itemRepoLinks(tx, item.id))
      const text = across ? `${display}\n\n${await mrListText(tx, item.id)}`.slice(0, 50000) : display
      const done = await submitRunnerResult(ctx, task.id, text, { model: input.usage?.model ?? null, runId: run.id, ...(input.tests ? { tests: input.tests } : {}) })
      outcome = done || 'task_unavailable'
    } else if (how) {
      await submitTask(ctx, rc.owner, task.id, { text: display, attachmentIds: [] })
      outcome = 'accepted'
    } else {
      outcome = task.state === 'accepted' ? 'already_done' : 'task_unavailable'
    }
    const usage = input.usage ?? null
    if (outcome === 'task_unavailable') {
      await endRun(ctx, run.id, { state: 'released', event: 'run.released', reason: 'task_unavailable', set: { usage } })
    } else {
      await endRun(ctx, run.id, {
        state: 'succeeded',
        event: 'run.succeeded',
        reason: outcome === 'already_done' ? 'already_done' : null,
        set: { usage },
        reopen: false,
      })
    }
    await logRunnerCost(tx, task, usage)
    return { outcome }
  })
}

/** Reported cost goes to `ai_calls` (job `runner`), so it counts toward the project's monthly budget. */
async function logRunnerCost(tx: Tx, task: Pick<TaskRow, 'id' | 'projectId'>, usage: SubmitInput['usage'] | null): Promise<void> {
  if (usage?.costUsd === undefined) return
  await tx.insert(aiCalls).values({
    projectId: task.projectId,
    taskId: task.id,
    job: 'runner',
    provider: 'runner',
    model: usage.model,
    inputTokens: usage.inputTokens ?? null,
    outputTokens: usage.outputTokens ?? null,
    costUsd: usage.costUsd.toFixed(6),
    ok: true,
    error: null,
  })
}

const RESULT_TITLE = 'ผลงานของ AI / Runner result'

/**
 * A submit for a run that already succeeded (an MR effect accepted its task and ended it, or a retried submit):
 * `already_done`. Usage the runner reports is recorded once, when the run has none yet. When the MR effect ended
 * the run, the task took no result from it, so the submitted text is kept as a draft `progress` entry on the
 * work item (once per text), written as the owner.
 */
async function alreadySucceeded(
  ctx: WorkCtx,
  rc: RunnerCtx,
  prior: typeof agentRuns.$inferSelect & { taskId: string },
  input: SubmitInput,
): Promise<{ outcome: SubmitOutcome }> {
  const task = await lockRunTask(ctx.tx, prior.taskId)
  const [run] = await ctx.tx.select().from(agentRuns).where(eq(agentRuns.id, prior.id)).for('update')
  if (input.usage && run && run.usage === null) {
    await ctx.tx.update(agentRuns).set({ usage: input.usage }).where(eq(agentRuns.id, run.id))
    await logRunnerCost(ctx.tx, task, input.usage)
  }
  const [byEffect] = await ctx.tx
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.type, 'run.succeeded'), eq(events.taskId, task.id), eq(events.reason, 'mr_effect'), sql`${events.payload}->>'runId' = ${prior.id}`))
    .limit(1)
  if (byEffect) {
    const [kept] = await ctx.tx
      .select({ id: knowledgeEntries.id })
      .from(knowledgeEntries)
      .where(
        and(
          eq(knowledgeEntries.workItemId, task.workItemId),
          eq(knowledgeEntries.sourceKind, 'ai'),
          eq(knowledgeEntries.sourceRef, task.id),
          eq(knowledgeEntries.type, 'progress'),
          eq(knowledgeEntries.title, RESULT_TITLE),
          eq(knowledgeEntries.body, input.text),
        ),
      )
      .limit(1)
    if (!kept) await writeDraft(ctx, rc, task, { type: 'progress', title: RESULT_TITLE, body: input.text })
  }
  return { outcome: 'already_done' }
}

/**
 * The runner asks a person: a discussion on the task, raised as the owner (`raiseFromTask` rules, see
 * `raiseFromRunnerTask`). Options given become a ready brief (keys a, b, …); without options the AI writes the
 * brief. The task goes back to `open`, parked on the discussion (runners skip it until it is decided or
 * withdrawn), and the run ends `parked`. Returns the discussion id.
 */
export async function askHuman(deps: RunnerDeps, rc: RunnerCtx, input: AskHumanInput): Promise<string> {
  const now = nowOf(deps)
  return runWork(deps, asOwner(rc), async (ctx) => {
    const { tx } = ctx
    const { run, task, item } = await lockLiveRun(tx, rc, input.runId, now)
    if (!workable(rc, item, task)) throw invalidState('task_unavailable')
    const options: DiscussionOption[] = (input.options ?? [])
      .map((o) => o.trim().slice(0, 200))
      .filter(Boolean)
      .map((title, i) => ({ key: String.fromCharCode(97 + i), title, pros: '', cons: '' }))
    const discussionId = await raiseFromRunnerTask(ctx, rc.owner, task.id, {
      question: input.question,
      details: input.details,
      priority: item.priority as 'low' | 'normal' | 'high' | 'urgent',
      options,
      requestBrief: options.length === 0,
    })
    // D8: a code run's runner keeps its worktree and session while the question is open; the answer goes back to it.
    const home = keepsSessions(rc.runner) && (await capabilityOf(tx, item, task)) === 'code-change'
    if (home) {
      const [ws] = await tx
        .select({ runnerId: workSessions.runnerId, sessionId: workSessions.sessionId })
        .from(workSessions)
        .where(and(eq(workSessions.workItemId, task.workItemId), eq(workSessions.templateTaskKey, task.templateTaskKey)))
      const id = ws && ws.runnerId === rc.runner.id ? ws.sessionId : run.id
      await recordSession(tx, rc, task, (await runCode(tx, item)).branch, { id, kept: true })
    }
    await tx
      .update(tasks)
      .set({ parkedDiscussionId: discussionId, state: 'open', updatedAt: sql`now()`, ...(home ? { homeRunnerId: rc.runner.id, homeUntil: null } : {}) })
      .where(eq(tasks.id, task.id))
    await endRun(ctx, run.id, { state: 'parked', event: 'run.parked', reason: 'asked_human', payload: { discussionId }, reopen: false })
    // 1.47.0: the runner held back its push (someone else pushed to the branch since it fetched): audited.
    if (input.pushHeld) {
      await recordEvent(ctx, {
        type: 'code.push_held',
        projectId: task.projectId,
        workItemId: task.workItemId,
        taskId: task.id,
        payload: { runId: run.id, runnerId: rc.runner.id, discussionId, ...input.pushHeld },
      })
    }
    // The PMs hear of a raise, never the raiser; the owner's own runner asked, so they are told too.
    await notify(ctx, {
      personId: rc.owner.id,
      kind: 'discussion',
      title: 'AI ของคุณมีคำถาม',
      body: input.question,
      link: `/discussions/${discussionId}`,
      dedupeKey: `runner-ask:${discussionId}`,
    })
    return discussionId
  })
}

/**
 * 1.82.0 (`await_approval`): the agent cannot finish without a call nobody approved in time. The run ends `parked` on
 * that approval (the run's latest one still unanswered, or `approvalId`); the runner keeps the worktree and session
 * (D8, as for a question); the task waits (`parkedApprovalId`, runners skip it) until a person answers it on the task
 * page: approve and go on, refuse and go on, or end the round (`decideToolApproval`). The people who may answer hear
 * of it. Refused (`no_unanswered_approval`) when the run has no such approval: the agent carries on or asks a question.
 */
export async function awaitApproval(deps: RunnerDeps, rc: RunnerCtx, input: AwaitApprovalInput): Promise<{ approvalId: string }> {
  const now = nowOf(deps)
  return runWork(deps, asOwner(rc), async (ctx) => {
    const { tx } = ctx
    const { run, task, item } = await lockLiveRun(tx, rc, input.runId, now)
    if (!workable(rc, item, task)) throw invalidState('task_unavailable')
    const [row] = await tx
      .select()
      .from(toolApprovals)
      .where(and(eq(toolApprovals.runId, run.id), input.approvalId ? eq(toolApprovals.id, input.approvalId) : inArray(toolApprovals.status, ['expired', 'pending'])))
      .orderBy(desc(toolApprovals.createdAt))
      .limit(1)
      .for('update')
    if (!row || (row.status !== 'expired' && row.status !== 'pending')) throw invalidState('no_unanswered_approval')
    const [updated] = await tx
      .update(toolApprovals)
      .set({
        // The agent stops waiting for it: a pending one is expired now (a person's answer is then a late one).
        ...(row.status === 'pending' ? { status: 'expired', decidedBy: 'timeout', decidedAt: now } : {}),
        awaitedAt: now,
        awaitWhy: input.why?.trim() ? clipVisibly(redactCommand(input.why.trim()), 500) : null,
      })
      .where(eq(toolApprovals.id, row.id))
      .returning()
    if (row.status === 'pending') await recordDecided(ctx, updated!, 'system')
    // 1.84.0: the agent's why, in the team language for the people who answer (off the runner's path).
    if (updated!.awaitWhy) ctx.jobs.push({ name: 'approval-translate', id: row.id })
    // D8: the runner keeps the worktree and the session; the answer goes back to it first.
    const home = keepsSessions(rc.runner) && (await capabilityOf(tx, item, task)) === 'code-change'
    if (home) {
      const [ws] = await tx
        .select({ runnerId: workSessions.runnerId, sessionId: workSessions.sessionId })
        .from(workSessions)
        .where(and(eq(workSessions.workItemId, task.workItemId), eq(workSessions.templateTaskKey, task.templateTaskKey)))
      const id = ws && ws.runnerId === rc.runner.id ? ws.sessionId : run.id
      await recordSession(tx, rc, task, (await runCode(tx, item)).branch, { id, kept: true })
    }
    await tx
      .update(tasks)
      .set({ parkedApprovalId: row.id, state: 'open', updatedAt: sql`now()`, ...(home ? { homeRunnerId: rc.runner.id, homeUntil: null } : {}) })
      .where(eq(tasks.id, task.id))
    await endRun(ctx, run.id, { state: 'parked', event: 'run.parked', reason: 'awaiting_approval', payload: { approvalId: row.id }, reopen: false })
    await askPeople(ctx, updated!, rc.owner.id, true)
    return { approvalId: row.id }
  })
}
