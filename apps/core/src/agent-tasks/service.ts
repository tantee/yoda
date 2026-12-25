import {
  FILE_INPUT_AGENT_PRESETS,
  MEETING_AGENT_PRESETS,
  artifactNeeds,
  type ArtifactFormat,
  AgentTask,
  AgentTaskConfirm,
  AgentTaskCreate,
  agentWriteBranch,
  lightRunnable,
  presetWrites,
  ProjectAgentTaskCreate,
  type AgentOrigin,
  type AgentResult,
  type AgentTaskList,
  type WaitReason,
  type Me,
  type StepFilesState,
  RUNNER_AGENT_FILES_VERSION,
  RUNNER_STEP_FILES_VERSION,
} from '@yoda/shared'
import { and, desc, eq, gt, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { withoutWithheldFiles } from '../defects/ai-view.js'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { agendaItems, agendas, agentRuns, agentTasks, designReviews, attachments, conversations, events, fileTemplates, people, projectMembers, projectRepos, projects, runners, tasks, workItemRepos, workItems } from '../db/schema.js'
import type { Storage } from '../storage/s3.js'
import { createProposal } from '../proposals/service.js'
import { requestItems, sharesOf } from './shares.js'
import { artifactsOf, dropArtifacts, keepArtifacts, removeObjects, undecidedOfMeeting } from './artifacts.js'
import { lockProject } from '../projects/access.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { monthMinutes, runMinutes } from './budget.js'
import { canSeeProject } from '../work/queries.js'
import { postMessage } from '../chat/service.js'
import { keepsItself, workflowAgentDropped, workflowAgentKept } from './workflow.js'
import { commentCounts, liveRevisions, requireNoLiveRevision, revisionEnded, settleEarlierRounds } from './mockups.js'
import { builtIn, personMayStart, presetById, rolesOf, type ResolvedPreset } from './presets.js'
import { agentTaskFiles, filesState, templateByKey } from '../runners/step-files.js'
import { canGrantWrite, notifyWriteApprovers, writeAllowed, writeViews } from './write.js'
import { randomUUID } from 'node:crypto'
import { canSeeMeeting, requireMeetingVisible } from '../meetings/service.js'

type Conn = Db | Tx
export type AgentTaskRow = typeof agentTasks.$inferSelect

/**
 * Runners seen within this long count as online for the panel's "no runner online" hint (1.62: was 10 minutes, the
 * runner list's window, so a runner stopped a few minutes ago still hid the hint). An idle runner polls every 30 s
 * by default; a runner set to poll less often than this may show the hint while it sleeps, which is only a hint.
 */
export const AGENT_ONLINE_MS = 3 * 60_000

async function isPm(db: Conn, me: Me, projectId: string): Promise<boolean> {
  if (me.isAdmin) return true
  const [row] = await db
    .select({ one: sql<number>`1` })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.personId, me.id), sql`'PM' = any(${projectMembers.roles})`))
  return !!row
}

const unprocessable = (reason: string) => new HttpError(422, { error: 'bad_request', reason })

/** What a new agent task is: the preset (its ceiling), the request, and who or what started it. */
export type AgentTaskSpec = {
  projectId: string
  workItemId: string | null
  /** A workflow task the result belongs to (or, for a person, the task to show it on). */
  taskId: string | null
  conversationId?: string | null
  preset: ResolvedPreset
  goal: string
  repoIds: string[]
  exec?: boolean
  web?: boolean
  createdBy: string | null
  origin: AgentOrigin
  /** `proposed`: a card a person confirms first (the secretary, D12). */
  state?: 'queued' | 'proposed'
  why?: string | null
  /** The secretary started it without a click (D12 caps). */
  autoStarted?: boolean
  /** The file format to hand back (default: the preset's first); its input files; the meeting it is about. */
  artifactFormat?: ArtifactFormat
  attachmentIds?: string[]
  agendaId?: string | null
  /**
   * Repo write (phase 5): the repository a write preset changes, and the DEV or PM who granted it by starting the task
   * (null: the task waits in `approval` for one). Only a person's task may write.
   */
  writeRepoId?: string | null
  writeGrantedBy?: string | null
  /** The branch it pushes, when the caller names it (a conflict resolution's `yoda/<id8>-resolve-<n>`). */
  writeBranch?: string
  /** A library template the workflow step names (wins over the preset's). */
  fileTemplateKey?: string | null
}

/**
 * Inserts an agent task with its effective permissions (§6.1): what was asked, within the preset's ceiling and the
 * project policy (commands only where the project allows them, D3, D5; the web switches apply when the run reads
 * them). Routes it (§5.1): no repositories, commands or patch → a light run on the gateway, queued as a job once
 * the task is queued. Records `agent_task.created` (or `.proposed`). Call with the project locked.
 */
export async function insertAgentTask(ctx: WorkCtx, spec: AgentTaskSpec): Promise<string> {
  const { tx } = ctx
  const [project] = await tx.select({ noAi: projects.noAi, agentExec: projects.agentExec, status: projects.status }).from(projects).where(eq(projects.id, spec.projectId))
  if (!project) throw notFound()
  if (project.status !== 'active') throw invalidState('project_archived')
  if (project.noAi) throw invalidState('no_ai')
  const p = spec.preset
  // Repo write (§6.1): a person's task only, on one repo the project lets agent tasks write; the secretary, workflow
  // steps and schedules never get it, whatever the preset says.
  const writes = presetWrites(p.outputs)
  const writeRepoId = writes ? (spec.writeRepoId ?? null) : null
  if (writes && (spec.origin !== 'person' || !spec.createdBy)) throw invalidState('write_needs_person')
  if (writes && !writeRepoId) throw unprocessable('write_repo_required')
  if (!writes && spec.writeRepoId) throw unprocessable('write_not_offered')
  if (writeRepoId && !(await writeAllowed(tx, spec.projectId, writeRepoId, p.presetKey))) throw invalidState('repo_write_not_allowed')
  const repoIds = p.repos ? (writeRepoId ? [writeRepoId, ...spec.repoIds.filter((r) => r !== writeRepoId)].slice(0, 10) : spec.repoIds) : []
  const exec = (spec.exec ?? p.exec) && p.exec && project.agentExec
  const web = (spec.web ?? p.web) && p.web
  let outputs = repoIds.length ? p.outputs : p.outputs.filter((o) => o !== 'patch')
  // A library template (the step's, else the preset's; runner-step-files §3): the agent fills it and hands it back as
  // the file, in the template's format. A key with no live template is ignored.
  const templateKey = spec.fileTemplateKey ?? p.fileTemplateKey
  const template = templateKey ? await templateByKey(tx, spec.projectId, templateKey) : null
  if (template && !outputs.includes('artifact')) outputs = [...outputs, 'artifact']
  // A file out (§9): one of the preset's formats; office formats need a runner with the `office` tool (§5.2).
  const artifactFormat = template
    ? (template.format as ArtifactFormat)
    : outputs.includes('artifact')
      ? (spec.artifactFormat ?? p.formats[0] ?? null)
      : null
  if (!template && outputs.includes('artifact') && (!artifactFormat || !p.formats.includes(artifactFormat))) throw unprocessable('format_not_offered')
  if (!outputs.includes('artifact') && spec.artifactFormat) throw unprocessable('format_not_offered')
  const needs = artifactNeeds(artifactFormat, p.needs)
  // An infra change's plan (infra assets §6.1) always runs on a runner: it proposes the plan through the runner's MCP tools.
  const route = p.presetKey !== 'infra-change' && lightRunnable({ repoIds, exec, outputs, needs, artifactFormat, fileTemplate: !!template }) ? 'gateway' : 'runner'
  const granted = writeRepoId ? (spec.writeGrantedBy ?? null) : null
  const state = writeRepoId && !granted ? 'approval' : (spec.state ?? 'queued')
  const id = randomUUID()
  const writeBranch = writeRepoId ? (spec.writeBranch ?? agentWriteBranch(id, spec.goal, p.presetKey)) : null
  const [row] = await tx
    .insert(agentTasks)
    .values({
      id,
      projectId: spec.projectId,
      workItemId: spec.workItemId,
      taskId: spec.taskId,
      conversationId: spec.conversationId ?? null,
      presetKey: p.presetKey,
      presetId: p.id,
      presetVersion: p.version,
      presetTitle: p.id ? p.title : null,
      instructions: p.instructions,
      goal: spec.goal,
      repoIds,
      outputs,
      exec,
      web,
      maxCostUsd: p.maxCostUsd.toFixed(2),
      createdBy: spec.createdBy,
      origin: spec.origin,
      route,
      state,
      why: spec.why ?? null,
      autoStarted: spec.autoStarted ?? false,
      artifactFormat,
      needs,
      attachmentIds: spec.attachmentIds ?? [],
      fileTemplateId: template?.id ?? null,
      agendaId: spec.agendaId ?? null,
      writeRepoId,
      writeBranch,
      writeApprovedBy: granted,
      writeApprovedAt: granted ? sql`now()` : null,
    })
    .returning({ id: agentTasks.id })
  if (row?.id !== id) throw new Error('agent task insert returned another id')
  await recordEvent(ctx, {
    type: state === 'proposed' ? 'agent_task.proposed' : 'agent_task.created',
    projectId: spec.projectId,
    workItemId: spec.workItemId,
    taskId: null,
    payload: {
      agentTaskId: id,
      presetKey: p.presetKey,
      ...(p.id && { presetId: p.id, presetVersion: p.version }),
      origin: spec.origin,
      route,
      anchorTaskId: spec.taskId,
      repos: repoIds.length,
      exec,
      web,
      ...(artifactFormat && { artifactFormat }),
      ...(needs.length && { needs }),
      ...(spec.attachmentIds?.length && { inputs: spec.attachmentIds.length }),
      ...(spec.agendaId && { agendaId: spec.agendaId }),
      ...(spec.why && { why: spec.why }),
      ...(spec.autoStarted && { autoStarted: true }),
    },
  })
  if (writeRepoId) {
    const write = { projectId: spec.projectId, workItemId: spec.workItemId, taskId: null }
    await recordEvent(ctx, { type: 'agent_task.write_requested', ...write, payload: { agentTaskId: id, repoId: writeRepoId, branch: writeBranch, needsApproval: !granted } })
    if (granted) {
      // The starter is a DEV or PM of the project: starting it is the approval.
      await recordEvent(ctx, { type: 'agent_task.write_approved', ...write, payload: { agentTaskId: id, repoId: writeRepoId, branch: writeBranch, byStarter: true } })
    } else {
      await notifyWriteApprovers(ctx, { id, projectId: spec.projectId, workItemId: spec.workItemId, goal: spec.goal, createdBy: spec.createdBy })
    }
  }
  if (state === 'queued' && route === 'gateway') ctx.jobs.push({ name: 'agent-light-run', id })
  return id
}

/** The repositories a task reads: those asked for (all linked to the project), else the work item's, else every repo of the project. */
export async function taskRepos(tx: Conn, projectId: string, workItemId: string | null, requested?: string[]): Promise<string[]> {
  const linked = await tx.select({ id: projectRepos.id }).from(projectRepos).where(eq(projectRepos.projectId, projectId)).orderBy(projectRepos.pathWithNamespace)
  const linkedIds = new Set(linked.map((r) => r.id))
  if (requested) {
    const ids = [...new Set(requested)]
    if (ids.some((id) => !linkedIds.has(id))) throw unprocessable('repo_not_linked')
    return ids
  }
  const own = workItemId ? await tx.select({ id: workItemRepos.repoId }).from(workItemRepos).where(eq(workItemRepos.workItemId, workItemId)) : []
  return (own.length ? own.map((r) => r.id) : [...linkedIds]).filter((id) => linkedIds.has(id)).slice(0, 10)
}

/** The preset a person asked for: a built-in staff preset, or a department / project preset they may start (D3). */
async function personPreset(tx: Tx, me: Me, projectId: string, body: { presetKey: AgentTaskCreate['presetKey']; presetId?: string }): Promise<ResolvedPreset> {
  if (!body.presetId) {
    const b = builtIn(body.presetKey ?? 'custom')
    if (!personMayStart(b, await rolesOf(tx, me, projectId))) throw forbidden()
    return b
  }
  const p = await presetById(tx, projectId, body.presetId)
  if (!personMayStart(p, await rolesOf(tx, me, projectId))) throw forbidden()
  return p
}

/**
 * A person's inputs (§2.2): files of the project they may read (not "do not send to AI", not removed, not another
 * task's draft) and the meeting a meeting preset is about. Meeting presets need a meeting; translate and review
 * need a file.
 */
async function personInputs(
  tx: Tx,
  me: Me,
  projectId: string,
  preset: ResolvedPreset,
  body: { attachmentIds?: string[]; agendaId?: string },
): Promise<{ attachmentIds: string[]; agendaId: string | null }> {
  const ids = [...new Set(body.attachmentIds ?? [])]
  if (ids.length) {
    const rows = await tx
      .select({ id: attachments.id, workItemId: attachments.workItemId, role: attachments.role })
      .from(attachments)
      .where(
        and(
          inArray(attachments.id, ids),
          eq(attachments.projectId, projectId),
          eq(attachments.noAi, false),
          isNull(attachments.purgedAt),
          eq(attachments.draft, false),
        ),
      )
    // A sensitive defect's files (and a production one's Tester files) stay out, by each file's own work item.
    if ((await withoutWithheldFiles(tx, rows)).length !== ids.length) throw unprocessable('attachment_not_usable')
  }
  if (body.agendaId) {
    const [a] = await tx.select().from(agendas).where(eq(agendas.id, body.agendaId))
    // A private meeting is read only for someone who is in it (1.68.0).
    if (!a || !(await canSeeMeeting(tx, me, a))) throw unprocessable('unknown_agenda')
  }
  if ((MEETING_AGENT_PRESETS as readonly string[]).includes(preset.presetKey) && !body.agendaId) throw unprocessable('agenda_required')
  if ((FILE_INPUT_AGENT_PRESETS as readonly string[]).includes(preset.presetKey) && !ids.length) throw unprocessable('input_required')
  return { attachmentIds: ids, agendaId: body.agendaId ?? null }
}

/**
 * Creates an agent task on a work item (and optionally one of its tasks): staff who see the project, an active
 * work item, a project not marked "do not send to AI". Repos must be linked to the project; by default the work
 * item's, else every repo of the project. Queues at once (D12 applies to the secretary only). Returns the new id.
 */
export async function createAgentTask(deps: WorkDeps, me: Me, workItemId: string, input: AgentTaskCreate): Promise<string> {
  if (!me.isStaff) throw forbidden()
  const body = AgentTaskCreate.parse(input)
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    const [ref] = await tx.select({ projectId: workItems.projectId }).from(workItems).where(eq(workItems.id, workItemId))
    if (!ref || !(await canSeeProject(tx, me, ref.projectId))) throw notFound()
    await lockProject(tx, ref.projectId, 'share')
    const [project] = await tx.select({ noAi: projects.noAi, status: projects.status }).from(projects).where(eq(projects.id, ref.projectId))
    if (!project) throw notFound()
    if (project.noAi) throw invalidState('no_ai')
    if (project.status !== 'active') throw invalidState('project_archived')
    const [item] = await tx.select({ state: workItems.state }).from(workItems).where(eq(workItems.id, workItemId))
    if (item?.state !== 'active') throw invalidState('work_item_not_active')
    if (body.taskId) {
      const [t] = await tx.select({ workItemId: tasks.workItemId }).from(tasks).where(eq(tasks.id, body.taskId))
      if (t?.workItemId !== workItemId) throw unprocessable('task_not_on_work_item')
    }
    const preset = await personPreset(tx, me, ref.projectId, body)
    return insertAgentTask(ctx, {
      ...(await personInputs(tx, me, ref.projectId, preset, body)),
      artifactFormat: body.artifactFormat,
      projectId: ref.projectId,
      workItemId,
      taskId: body.taskId ?? null,
      preset,
      goal: body.goal,
      repoIds: await taskRepos(tx, ref.projectId, workItemId, body.repoIds),
      exec: body.exec,
      web: body.web ?? true,
      createdBy: me.id,
      origin: 'person',
      writeRepoId: body.writeRepoId ?? null,
      writeGrantedBy: body.writeRepoId && (await canGrantWrite(tx, me, ref.projectId)) ? me.id : null,
    })
  })
}

/**
 * Creates an agent task on a project, not a work item (§4 "in chat"): staff who see the project. From a chat
 * (`conversationId`): the person's own conversation or a project thread of this project (never a work item's thread,
 * which a requester may read, D9); a message with the task's card is posted there.
 */
export async function createProjectAgentTask(deps: WorkDeps, me: Me, projectId: string, input: ProjectAgentTaskCreate): Promise<string> {
  if (!me.isStaff) throw forbidden()
  const body = ProjectAgentTaskCreate.parse(input)
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    if (!(await canSeeProject(tx, me, projectId))) throw notFound()
    await lockProject(tx, projectId, 'share')
    const [project] = await tx.select({ noAi: projects.noAi, status: projects.status }).from(projects).where(eq(projects.id, projectId))
    if (!project) throw notFound()
    if (project.noAi) throw invalidState('no_ai')
    if (project.status !== 'active') throw invalidState('project_archived')
    if (body.conversationId) {
      const [c] = await tx.select().from(conversations).where(eq(conversations.id, body.conversationId))
      const own = c && c.ownerId === me.id && (c.kind === 'personal' || c.kind === 'intake')
      const thread = c && c.kind === 'project' && c.projectId === projectId
      if (!own && !thread) throw notFound()
    }
    const preset = await personPreset(tx, me, projectId, body)
    const id = await insertAgentTask(ctx, {
      ...(await personInputs(tx, me, projectId, preset, body)),
      artifactFormat: body.artifactFormat,
      projectId,
      workItemId: null,
      taskId: null,
      conversationId: body.conversationId ?? null,
      preset,
      goal: body.goal,
      repoIds: await taskRepos(tx, projectId, null, body.repoIds),
      exec: body.exec,
      web: body.web ?? true,
      createdBy: me.id,
      origin: 'person',
      writeRepoId: body.writeRepoId ?? null,
      writeGrantedBy: await projectWriteGrant(tx, me, projectId, body.writeRepoId),
    })
    if (body.conversationId) {
      await postMessage(ctx, {
        conversationId: body.conversationId,
        authorKind: 'person',
        authorId: me.id,
        text: `ให้ runner ช่วย: ${body.goal}`,
        actions: [{ type: 'agent_task', agentTaskId: id }],
        answer: false,
      })
    }
    return id
  })
}

/**
 * A write task on a project (not a work item) only from a DEV or PM, who grant it by starting it: an approval needs a
 * page approvers share (the work item's), and a chat is the starter's own.
 */
async function projectWriteGrant(tx: Tx, me: Me, projectId: string, writeRepoId: string | undefined): Promise<string | null> {
  if (!writeRepoId) return null
  if (!(await canGrantWrite(tx, me, projectId))) throw unprocessable('approval_needs_work_item')
  return me.id
}

/** Agent task rows → the API view, with their latest run, progress, minutes and cost. */
export async function toViews(db: Conn, rows: AgentTaskRow[]): Promise<AgentTask[]> {
  if (!rows.length) return []
  const ids = rows.map((r) => r.id)
  const personIds = [...new Set(rows.flatMap((r) => [r.createdBy, r.decidedBy, r.apply?.appliedById ?? null]).filter((x): x is string => !!x))]
  const repoIds = [...new Set(rows.flatMap((r) => r.repoIds))]
  const inputIds = [...new Set(rows.flatMap((r) => r.attachmentIds))]
  const [names, repos, latest, totals, progress, files, inputs, shares, requests, writes, comments, revising] = await Promise.all([
    db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, personIds)),
    repoIds.length
      ? db.select({ id: projectRepos.id, path: projectRepos.pathWithNamespace }).from(projectRepos).where(inArray(projectRepos.id, repoIds))
      : Promise.resolve([]),
    db
      .selectDistinctOn([agentRuns.agentTaskId], {
        agentTaskId: agentRuns.agentTaskId,
        runId: agentRuns.id,
        state: agentRuns.state,
        runnerName: runners.name,
        startedAt: agentRuns.startedAt,
        heartbeatAt: agentRuns.heartbeatAt,
        endedAt: agentRuns.endedAt,
        error: agentRuns.error,
        leaseExpiresAt: agentRuns.leaseExpiresAt,
        holdUntil: agentRuns.holdUntil,
      })
      .from(agentRuns)
      .innerJoin(runners, eq(runners.id, agentRuns.runnerId))
      .where(inArray(agentRuns.agentTaskId, ids))
      .orderBy(agentRuns.agentTaskId, desc(agentRuns.startedAt), desc(agentRuns.id)),
    db
      .select({
        agentTaskId: agentRuns.agentTaskId,
        minutes: sql<number>`coalesce(sum(${runMinutes}), 0)::int`,
        cost: sql<string | null>`sum((${agentRuns.usage}->>'costUsd')::numeric)`,
      })
      .from(agentRuns)
      .where(inArray(agentRuns.agentTaskId, ids))
      .groupBy(agentRuns.agentTaskId),
    db
      .selectDistinctOn([sql`${events.payload}->>'agentTaskId'`], {
        agentTaskId: sql<string>`${events.payload}->>'agentTaskId'`,
        runId: sql<string>`${events.payload}->>'runId'`,
        note: sql<string>`${events.payload}->>'note'`,
      })
      .from(events)
      .where(and(eq(events.type, 'run.progress'), inArray(sql`${events.payload}->>'agentTaskId'`, ids)))
      .orderBy(sql`${events.payload}->>'agentTaskId'`, desc(events.seq)),
    artifactsOf(db, ids),
    inputIds.length
      ? db.select({ id: attachments.id, fileName: attachments.fileName }).from(attachments).where(inArray(attachments.id, inputIds))
      : Promise.resolve([]),
    sharesOf(db, ids),
    requestItems(db, [...new Set(rows.flatMap((r) => (r.workItemId ? [r.workItemId] : [])))]),
    writeViews(db, rows),
    commentCounts(db, ids),
    liveRevisions(db, ids),
  ])
  const inputName = new Map(inputs.map((i) => [i.id, i.fileName]))
  const templateIds = [...new Set(rows.flatMap((r) => (r.fileTemplateId ? [r.fileTemplateId] : [])))]
  const templates = templateIds.length
    ? await db.select({ id: fileTemplates.id, key: fileTemplates.key, name: fileTemplates.name, fileName: fileTemplates.fileName }).from(fileTemplates).where(inArray(fileTemplates.id, templateIds))
    : []
  const templateOf = new Map(templates.map((t) => [t.id, t]))
  // The files a waiting runner task copies into in/, and whether any runner of the project can take them (runner-step-files §4).
  const filesOf = new Map<string, StepFilesState>()
  for (const r of rows) {
    if (r.route !== 'runner' || !['queued', 'running'].includes(r.state)) continue
    const { files: stepFiles } = await agentTaskFiles(db, r, { ignoreTextOnly: true })
    if (!stepFiles.length) continue
    const min = r.fileTemplateId ? RUNNER_STEP_FILES_VERSION : RUNNER_AGENT_FILES_VERSION
    filesOf.set(r.id, await filesState(db, { projectId: r.projectId, count: stepFiles.length, textOnly: r.textOnly, capability: 'agent', min }))
  }
  const nameOf = new Map(names.map((n) => [n.id, n.name]))
  const pathOf = new Map(repos.map((r) => [r.id, r.path]))
  const runOf = new Map(latest.map((r) => [r.agentTaskId!, r]))
  const totalOf = new Map(totals.map((r) => [r.agentTaskId!, r]))
  const progressOf = new Map(progress.map((p) => [p.agentTaskId, p]))
  return rows.map((r) => {
    const run = runOf.get(r.id)
    const total = totalOf.get(r.id)
    const note = progressOf.get(r.id)
    return AgentTask.parse({
      id: r.id,
      projectId: r.projectId,
      workItemId: r.workItemId,
      taskId: r.taskId,
      presetKey: r.presetKey,
      presetId: r.presetId,
      presetTitle: r.presetTitle ?? null,
      origin: r.origin,
      route: r.route,
      why: r.why,
      conversationId: r.conversationId,
      goal: r.goal,
      repos: r.repoIds.flatMap((id) => (pathOf.has(id) ? [{ id, path: pathOf.get(id)! }] : [])),
      outputs: r.outputs,
      exec: r.exec,
      web: r.web,
      maxCostUsd: Number(r.maxCostUsd),
      state: r.state,
      createdById: r.createdBy,
      createdByName: r.createdBy ? (nameOf.get(r.createdBy) ?? '') : '',
      knowledgeIds: r.knowledgeIds,
      knowledgeLeft: r.knowledgeLeft,
      artifactFormat: r.artifactFormat,
      needs: r.needs,
      attachments: r.attachmentIds.flatMap((id) => (inputName.has(id) ? [{ id, fileName: inputName.get(id)! }] : [])),
      agendaId: r.agendaId,
      fileTemplate: r.fileTemplateId ? (templateOf.get(r.fileTemplateId) ?? null) : null,
      stepFiles: filesOf.get(r.id) ?? null,
      artifacts: files.get(r.id) ?? [],
      toRequest: !!r.workItemId && requests.has(r.workItemId),
      shares: shares.get(r.id) ?? [],
      write: writes.get(r.id) ?? null,
      mergeRequest: r.mergeRequest ?? null,
      apply: r.apply
        ? {
            state: r.apply.state,
            actions: r.apply.actions.length,
            applyAt: r.apply.applyAt ?? null,
            appliedByName: r.apply.appliedById ? (nameOf.get(r.apply.appliedById) ?? null) : null,
            appliedAt: r.apply.appliedAt ?? null,
            auto: r.apply.auto ?? false,
            hold: r.apply.hold ?? null,
            error: r.apply.error ?? null,
          }
        : null,
      revisionOf: r.revisionOf,
      round: r.round,
      commentCount: comments.get(r.id) ?? 0,
      revisionInProgress: revising.has(r.id),
      decidedByName: r.decidedBy ? (nameOf.get(r.decidedBy) ?? null) : null,
      decidedAt: r.decidedAt?.toISOString() ?? null,
      reason: r.reason,
      result: (r.result as AgentResult | null) ?? null,
      run: run
        ? {
            state: run.state,
            runnerName: run.runnerName,
            startedAt: run.startedAt.toISOString(),
            heartbeatAt: run.heartbeatAt.toISOString(),
            endedAt: run.endedAt?.toISOString() ?? null,
            progress: note && note.runId === run.runId ? note.note : null,
            error: run.error,
            runId: run.runId,
            leaseExpiresAt: run.leaseExpiresAt.toISOString(),
            holdUntil: run.holdUntil?.toISOString() ?? null,
          }
        : null,
      minutes: Number(total?.minutes ?? 0),
      costUsd: total?.cost == null ? null : Number(total.cost),
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    })
  })
}

/** Runner minutes spent on the project's agent tasks this Asia/Bangkok month. */
export const projectMonthMinutes = (db: Conn, projectId: string): Promise<number> => monthMinutes(db, projectId)

/** Runners that can take agent tasks of the project now: `agent` capability, live, seen lately, owner sees it. */
export async function runnersOnline(db: Conn, projectId: string): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(runners)
    .innerJoin(people, eq(people.id, runners.ownerId))
    .where(
      and(
        sql`'agent' = any(${runners.capabilities})`,
        isNull(runners.revokedAt),
        eq(runners.paused, false),
        isNotNull(runners.lastSeenAt),
        gt(runners.lastSeenAt, new Date(Date.now() - AGENT_ONLINE_MS)),
        sql`(${people.isAdmin} or exists (select 1 from ${projectMembers} pm where pm.project_id = ${projectId} and pm.person_id = ${runners.ownerId}))`,
      ),
    )
  return Number(row?.n ?? 0)
}

/** `GET /work-items/:id/agent-tasks`: staff who see the project. */
export async function listAgentTasks(db: Conn, me: Me, workItemId: string): Promise<AgentTaskList> {
  if (!me.isStaff) throw forbidden()
  const [item] = await db.select({ projectId: workItems.projectId }).from(workItems).where(eq(workItems.id, workItemId))
  if (!item || !(await canSeeProject(db, me, item.projectId))) throw notFound()
  const rows = await db
    .select()
    .from(agentTasks)
    .where(eq(agentTasks.workItemId, workItemId))
    .orderBy(desc(agentTasks.createdAt), desc(agentTasks.id))
    .limit(50)
  return listView(db, me, item.projectId, rows)
}

/**
 * Why each queued runner task of `rows` waits (1.99.0): the runner queue's reasons, as a claim would decide them, so
 * the task card says why no runner takes it (a missing tool tag, an old runner, a repo it does not have) instead of
 * only "รอคิว". Computed only when one waits (the queue reads every runner). `me` already sees the tasks' projects.
 */
async function waitReasonsFor(db: Conn, me: Me, rows: AgentTaskRow[]): Promise<Map<string, WaitReason[]>> {
  const ids = rows.filter((r) => r.state === 'queued' && r.route === 'runner').map((r) => r.id)
  if (!ids.length || !me.isStaff) return new Map()
  // Imported here: the queue imports this module.
  const { runnerQueue } = await import('../runners/queue.js')
  const queue = await runnerQueue(db as Db, me, new Date(), { agentTaskIds: ids })
  return new Map(queue.items.filter((i) => i.kind === 'agent' && i.state === 'queued').map((i) => [i.id, i.reasons]))
}

/** The views of `rows`, each queued runner task with why it waits. */
export async function viewsWithWaits(db: Conn, me: Me, rows: AgentTaskRow[]): Promise<AgentTask[]> {
  const [views, waits] = await Promise.all([toViews(db, rows), waitReasonsFor(db, me, rows)])
  return views.map((v) => (waits.has(v.id) ? { ...v, waitReasons: waits.get(v.id) } : v))
}

async function listView(db: Conn, me: Me, projectId: string, rows: AgentTaskRow[]): Promise<AgentTaskList> {
  const [tasksView, minutes, online, [p], grant] = await Promise.all([
    viewsWithWaits(db, me, rows),
    projectMonthMinutes(db, projectId),
    runnersOnline(db, projectId),
    db.select({ budget: projects.runnerMinutesBudget }).from(projects).where(eq(projects.id, projectId)),
    canGrantWrite(db, me, projectId),
  ])
  return { tasks: tasksView, monthMinutes: minutes, monthBudget: p?.budget ?? null, runnersOnline: online, canGrantWrite: grant }
}

/** `GET /projects/:id/agent-tasks?preset=refresh`: a project's agent tasks (all, or one preset's), newest first. */
export async function listProjectAgentTasks(db: Conn, me: Me, projectId: string, presetKey?: string): Promise<AgentTaskList> {
  if (!me.isStaff) throw forbidden()
  if (!(await canSeeProject(db, me, projectId))) throw notFound()
  const rows = await db
    .select()
    .from(agentTasks)
    .where(and(eq(agentTasks.projectId, projectId), presetKey ? eq(agentTasks.presetKey, presetKey) : undefined))
    .orderBy(desc(agentTasks.createdAt), desc(agentTasks.id))
    .limit(50)
  return listView(db, me, projectId, rows)
}

/** `GET /agendas/:id/agent-tasks`: the meeting's agent tasks (agenda, minutes) in projects `me` sees, newest first. */
export async function listAgendaAgentTasks(db: Conn, me: Me, agendaId: string): Promise<AgentTask[]> {
  if (!me.isStaff) throw forbidden()
  await requireMeetingVisible(db, me, agendaId)
  const rows = await db
    .select()
    .from(agentTasks)
    .where(eq(agentTasks.agendaId, agendaId))
    .orderBy(desc(agentTasks.createdAt), desc(agentTasks.id))
    .limit(30)
  const seen: AgentTaskRow[] = []
  const sees = new Map<string, boolean>()
  for (const r of rows) {
    if (!sees.has(r.projectId)) sees.set(r.projectId, await canSeeProject(db, me, r.projectId))
    if (sees.get(r.projectId)) seen.push(r)
  }
  return viewsWithWaits(db, me, seen)
}

/** One agent task for staff who see its project (a queued runner task with why it waits). */
export async function getAgentTask(db: Conn, me: Me, id: string): Promise<AgentTask> {
  if (!me.isStaff) throw forbidden()
  const [row] = await db.select().from(agentTasks).where(eq(agentTasks.id, id))
  if (!row || !(await canSeeProject(db, me, row.projectId))) throw notFound()
  return (await viewsWithWaits(db, me, [row]))[0]!
}

/** Locks the agent task's project (share), then the task row; 404 when gone or not visible to `me`. */
export async function lockForPerson(tx: Tx, me: Me, id: string): Promise<AgentTaskRow> {
  const [ref] = await tx.select({ projectId: agentTasks.projectId }).from(agentTasks).where(eq(agentTasks.id, id))
  if (!ref || !(await canSeeProject(tx, me, ref.projectId))) throw notFound()
  await lockProject(tx, ref.projectId, 'share')
  const [row] = await tx.select().from(agentTasks).where(eq(agentTasks.id, id)).for('update')
  if (!row) throw notFound()
  return row
}

/**
 * Who may confirm, cancel, keep or discard: the person who asked (or for whom the secretary proposed it), the
 * project's PMs, admins; for a workflow step's task also the project's members in that task's role.
 */
export async function requireDecider(tx: Tx, me: Me, row: AgentTaskRow): Promise<void> {
  if (!me.isStaff) throw forbidden()
  if (row.createdBy && row.createdBy === me.id) return
  if (await isPm(tx, me, row.projectId)) return
  if (row.origin === 'workflow' && row.taskId) {
    const [t] = await tx.select({ role: tasks.role }).from(tasks).where(eq(tasks.id, row.taskId))
    if (t && (await rolesOf(tx, me, row.projectId)).includes(t.role)) return
  }
  throw forbidden()
}

export type AgentEventType =
  | 'agent_task.cancelled'
  | 'agent_task.submitted'
  | 'agent_task.accepted'
  | 'agent_task.discarded'
  | 'agent_task.failed'
  | 'agent_task.expired'
  | 'agent_task.confirmed'
  | 'agent_task.declined'
  | 'agent_task.rerouted'
  | 'agent_task.shared'
  | 'agent_task.share_withdrawn'
  | 'agent_task.write_approved'
  | 'agent_task.write_declined'
  | 'agent_task.merge_request'
  | 'agent_task.pushed'
  | 'agent_task.apply_drafted'
  | 'agent_task.apply_scheduled'
  | 'agent_task.apply_cancelled'
  | 'agent_task.apply_discarded'
  | 'agent_task.applied'
  | 'agent_task.apply_failed'

/**
 * Records an agent task event. A workflow step's task that ends follows through to its step task: a kept result
 * completes it; discarded, cancelled, failed or expired hands it back to people (`ai.failed`).
 */
export async function recordAgentEvent(
  ctx: WorkCtx,
  row: AgentTaskRow,
  type: AgentEventType,
  extra: { reason?: string | null; payload?: Record<string, unknown> } = {},
): Promise<void> {
  await recordEvent(ctx, {
    type,
    projectId: row.projectId,
    workItemId: row.workItemId,
    taskId: null,
    reason: extra.reason ?? null,
    payload: { agentTaskId: row.id, ...extra.payload },
  })
  // Asked from a chat conversation: its result (or failure) is posted back there, and the person hears on their channel.
  if (row.conversationId && (type === 'agent_task.submitted' || type === 'agent_task.failed' || type === 'agent_task.expired')) {
    ctx.jobs.push({ name: 'chat-agent-result', id: row.id })
  }
  // 1.50.0: a result on a work item may be applied to it; `auto-assign` projects draft it at once (agent-apply-auto).
  // A preparing step's runner (1.63.0) feeds the step's draft: it is never applied to the item by itself.
  if (type === 'agent_task.submitted' && row.workItemId && row.origin !== 'workflow' && row.origin !== 'step') ctx.jobs.push({ name: 'agent-apply-auto', id: row.id })
  // A ui-mockup task polishing workspace screens (1.93.0): its pages are imported by a job, once (review of PR #181, M2).
  if (type === 'agent_task.submitted' && row.presetKey === 'ui-mockup') ctx.jobs.push({ name: 'workspace-runner-import', id: row.id })
  // 1.117.13: an onboarding run submitted: queue another look only if repositories were linked meanwhile that it
  // did not cover (the job checks coverage; nothing is re-queued when all are initialized).
  if (type === 'agent_task.submitted' && row.presetKey === 'codebase-onboarding') ctx.jobs.push({ name: 'knowledge-onboarding', id: row.projectId })
  // The step that asked for it continues with its outcome (agentic steps, 1.63.0).
  if (row.stepRunId && (type === 'agent_task.submitted' || type === 'agent_task.failed' || type === 'agent_task.expired' || type === 'agent_task.cancelled')) {
    ctx.jobs.push({ name: 'step-resume', id: row.stepRunId })
  }
  // The AI draft of a person's task (work/ai-draft.ts) a runner wrote: the draft takes its report, or goes on without.
  if (row.origin === 'step' && !row.stepRunId && row.taskId && (type === 'agent_task.submitted' || type === 'agent_task.failed' || type === 'agent_task.expired' || type === 'agent_task.cancelled')) {
    // The same way, a design review a person sent to a runner (work/design-review.ts).
    const [review] = await ctx.tx.select({ taskId: designReviews.taskId }).from(designReviews).where(eq(designReviews.agentTaskId, row.id))
    ctx.jobs.push({ name: review ? 'design-review' : 'task-ai-draft', id: row.taskId })
  }
  // A UI mockup revision round that ended (1.52): handed back, it replaces the earlier round; otherwise the earlier round
  // stays the step's result.
  let earlierStays = false
  if (row.revisionOf && (type === 'agent_task.submitted' || type === 'agent_task.failed' || type === 'agent_task.expired' || type === 'agent_task.cancelled')) {
    earlierStays = await revisionEnded(ctx, row, type.slice('agent_task.'.length) as 'submitted' | 'failed' | 'expired' | 'cancelled')
  }
  if (row.origin === 'workflow' && row.taskId) {
    if (type === 'agent_task.accepted') await workflowAgentKept(ctx, row)
    else if (type === 'agent_task.submitted') {
      // Re-read: the caller's row may be from before the result was stored.
      const [now] = await ctx.tx.select().from(agentTasks).where(eq(agentTasks.id, row.id))
      if (now?.state === 'submitted' && (await keepsItself(ctx.tx, now))) await keepAgentResult(ctx, null, now)
    }
    else if (earlierStays) {
      // The earlier round is still shown: the step keeps waiting for a person to keep, discard or revise it.
    } else if (type === 'agent_task.discarded' || type === 'agent_task.cancelled' || type === 'agent_task.failed' || type === 'agent_task.expired') {
      await workflowAgentDropped(ctx, row, type.slice('agent_task.'.length))
    }
  }
}

/**
 * Cancels a queued or running agent task (the person who asked, a PM, an admin). A live run is ended `released`
 * (reason `cancelled`): its next heartbeat is refused, so the runner stops.
 */
export async function cancelAgentTask(deps: WorkDeps, me: Me, id: string): Promise<void> {
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const row = await lockForPerson(ctx.tx, me, id)
    await requireDecider(ctx.tx, me, row)
    if (row.state !== 'queued' && row.state !== 'running' && row.state !== 'approval') throw invalidState('not_cancellable')
    await cancelLocked(ctx, row, 'cancelled')
  })
}

/**
 * Cancels an agent task a step asked for (1.63.0), as the system: the step was stopped (the stop route has checked
 * who may), so nothing will read its result. No-op once the task has ended.
 */
export async function cancelAgentTaskBySystem(deps: WorkDeps, id: string, reason: string): Promise<void> {
  await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const [ref] = await ctx.tx.select({ projectId: agentTasks.projectId }).from(agentTasks).where(eq(agentTasks.id, id))
    if (!ref) return
    await lockProject(ctx.tx, ref.projectId, 'share')
    const [row] = await ctx.tx.select().from(agentTasks).where(eq(agentTasks.id, id)).for('update')
    if (!row || (row.state !== 'queued' && row.state !== 'running' && row.state !== 'approval')) return
    await cancelLocked(ctx, row, reason)
  })
}

/** Ends a live run `released` (its next heartbeat is refused) and marks the task cancelled. */
async function cancelLocked(ctx: WorkCtx, row: AgentTaskRow, reason: string): Promise<void> {
  const id = row.id
  const ended = await ctx.tx
    .update(agentRuns)
    .set({ state: 'released', endedAt: sql`now()`, error: null })
    .where(and(eq(agentRuns.agentTaskId, id), eq(agentRuns.state, 'running')))
    .returning({ id: agentRuns.id, runnerId: agentRuns.runnerId })
  for (const r of ended) {
    await recordEvent(ctx, {
      type: 'run.released',
      projectId: row.projectId,
      workItemId: row.workItemId,
      taskId: null,
      reason: 'cancelled',
      payload: { runId: r.id, runnerId: r.runnerId, agentTaskId: id },
    })
  }
  await ctx.tx.update(agentTasks).set({ state: 'cancelled', reason, updatedAt: sql`now()` }).where(eq(agentTasks.id, id))
  await recordAgentEvent(ctx, row, 'agent_task.cancelled')
}

/**
 * Keeps (`accept`) or discards a submitted result (the person who asked, a PM, an admin). Kept: its files are no
 * longer drafts, and each decision the minutes found for an undecided discussion of the meeting becomes a
 * `record_decision` proposal a PM records on its discussion (D14, never recorded directly). Discarded: its draft
 * files are removed (their objects once the transaction commits).
 */
export async function decideAgentTask(deps: WorkDeps & { storage?: Storage }, me: Me, id: string, decision: 'accept' | 'discard'): Promise<void> {
  const keys = await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const row = await lockForPerson(ctx.tx, me, id)
    await requireDecider(ctx.tx, me, row)
    if (row.state !== 'submitted') throw invalidState('not_submitted')
    await requireNoLiveRevision(ctx.tx, row)
    // A UI mockup's last round settles its chain: the earlier rounds' draft files go (1.52).
    const earlier = row.revisionOf ? await settleEarlierRounds(ctx, row) : []
    if (decision === 'accept') {
      await keepAgentResult(ctx, me.id, row)
      return earlier
    }
    await ctx.tx
      .update(agentTasks)
      .set({ state: 'discarded', decidedBy: me.id, decidedAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(agentTasks.id, id))
    // A draft nobody applied goes with the result (a scheduled automatic apply too).
    if (row.apply && (row.apply.state === 'draft' || row.apply.state === 'scheduled')) {
      await ctx.tx
        .update(agentTasks)
        .set({ apply: { ...row.apply, state: 'discarded', closedById: me.id, closedAt: new Date().toISOString() }, applyDueAt: null })
        .where(eq(agentTasks.id, id))
    }
    const dropped = await dropArtifacts(ctx.tx, id)
    await recordAgentEvent(ctx, row, 'agent_task.discarded', { payload: dropped.length ? { filesRemoved: dropped.length } : {} })
    return [...dropped, ...earlier]
  })
  if (deps.storage && keys.length) await removeObjects(deps.storage, keys)
}

/**
 * Keeps a submitted result (the row locked, `submitted`): its files are no longer drafts, and each decision the
 * minutes found for an undecided discussion of the meeting becomes a `record_decision` proposal a PM records on its
 * discussion (D14, never recorded directly). `by`: the person who keeps it (null: the system, an automatic apply).
 */
export async function keepAgentResult(ctx: WorkCtx, by: string | null, row: AgentTaskRow): Promise<void> {
  await ctx.tx
    .update(agentTasks)
    .set({ state: 'accepted', decidedBy: by, decidedAt: sql`now()`, updatedAt: sql`now()` })
    .where(eq(agentTasks.id, row.id))
  await keepArtifacts(ctx.tx, row.id)
  let proposed = 0
  const decisions = (row.result as AgentResult | null)?.decisions ?? []
  if (row.agendaId && decisions.length) {
    const open = await undecidedOfMeeting(ctx.tx, row.agendaId)
    for (const d of decisions) {
      // The minutes flow back to the topic's agenda item (1.58) when nobody wrote its notes yet.
      await ctx.tx
        .update(agendaItems)
        .set({ notes: [...d.text].slice(0, 20000).join(''), updatedAt: sql`now()` })
        .where(and(eq(agendaItems.agendaId, row.agendaId), eq(agendaItems.discussionId, d.discussionId), eq(agendaItems.notes, '')))
      const disc = open.get(d.discussionId)
      if (!disc?.projectId) continue
      open.delete(d.discussionId)
      await createProposal(ctx, {
        projectId: disc.projectId,
        workItemId: disc.workItemId,
        kind: 'record_decision',
        summary: [...disc.question].slice(0, 300).join(''),
        reason: 'มติจากบันทึกการประชุมที่ runner จัดทำ',
        payload: { discussionId: d.discussionId, decision: d.text, agentTaskId: row.id },
        onBehalfOf: by,
      })
      proposed++
    }
  }
  await recordAgentEvent(ctx, row, 'agent_task.accepted', { payload: proposed ? { decisionsProposed: proposed } : {} })
}

/**
 * Starts a task the secretary proposed (D12: the card's "ยืนยัน"): the person it was proposed for, a PM, an admin.
 * They may reword the goal and narrow it (fewer repositories, no commands, no web). Records `.confirmed`.
 */
export async function confirmAgentTask(deps: WorkDeps, me: Me, id: string, input: AgentTaskConfirm = {}): Promise<void> {
  const body = AgentTaskConfirm.parse(input)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const row = await lockForPerson(ctx.tx, me, id)
    await requireDecider(ctx.tx, me, row)
    if (row.state !== 'proposed') throw invalidState('not_proposed')
    const [project] = await ctx.tx.select({ noAi: projects.noAi, status: projects.status }).from(projects).where(eq(projects.id, row.projectId))
    if (!project || project.noAi) throw invalidState('no_ai')
    if (project.status !== 'active') throw invalidState('project_archived')
    if (row.workItemId) {
      const [item] = await ctx.tx.select({ state: workItems.state }).from(workItems).where(eq(workItems.id, row.workItemId))
      if (item?.state !== 'active') throw invalidState('work_item_not_active')
    }
    if (body.repoIds && body.repoIds.some((r) => !row.repoIds.includes(r))) throw unprocessable('repo_not_in_task')
    const repoIds = body.repoIds ? [...new Set(body.repoIds)] : row.repoIds
    const exec = body.exec === false ? false : row.exec
    const outputs = repoIds.length ? row.outputs : row.outputs.filter((o) => o !== 'patch')
    const route = lightRunnable({ repoIds, exec, outputs, needs: row.needs, artifactFormat: row.artifactFormat, fileTemplate: !!row.fileTemplateId }) ? 'gateway' : 'runner'
    await ctx.tx
      .update(agentTasks)
      .set({
        state: 'queued',
        goal: body.goal ?? row.goal,
        repoIds,
        exec,
        web: body.web === false ? false : row.web,
        outputs,
        route,
        // The person who confirms owns the task from here (visibility, D8; cancel and keep).
        createdBy: row.createdBy ?? me.id,
        updatedAt: sql`now()`,
      })
      .where(eq(agentTasks.id, id))
    await recordAgentEvent(ctx, row, 'agent_task.confirmed', { payload: { route, narrowed: Object.keys(body).length > 0 } })
    if (route === 'gateway') ctx.jobs.push({ name: 'agent-light-run', id })
  })
}

/** Declines a proposed task (the card's "ไม่ต้อง"): nothing runs. */
export async function declineAgentTask(deps: WorkDeps, me: Me, id: string): Promise<void> {
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const row = await lockForPerson(ctx.tx, me, id)
    await requireDecider(ctx.tx, me, row)
    if (row.state !== 'proposed') throw invalidState('not_proposed')
    await ctx.tx
      .update(agentTasks)
      .set({ state: 'declined', decidedBy: me.id, decidedAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(agentTasks.id, id))
    await recordAgentEvent(ctx, row, 'agent_task.declined')
  })
}

/**
 * D13 "ลองด้วย AI ในระบบ": a queued task no runner took runs on the gateway instead, without the code (no
 * repositories, commands or patch; the card says so). Not for knowledge refresh, which needs the code.
 */
export async function runOnGateway(deps: WorkDeps, me: Me, id: string): Promise<void> {
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const row = await lockForPerson(ctx.tx, me, id)
    await requireDecider(ctx.tx, me, row)
    // Knowledge refresh and write tasks need the code (a write task's result is its merge request). Onboarding too.
    if (row.state !== 'queued' || row.route !== 'runner' || row.presetKey === 'refresh' || row.presetKey === 'codebase-onboarding' || row.presetKey === 'ui-mockup' || row.writeRepoId || row.outputs.includes('merge_request')) {
      throw invalidState('not_reroutable')
    }
    // A review of the merge requests' code (mr-code.ts): the light model would have none of it.
    if (row.merges?.required) throw invalidState('not_reroutable')
    // A design review is for a runner that reads the code: never the light model instead.
    const [review] = await ctx.tx.select({ taskId: designReviews.taskId }).from(designReviews).where(eq(designReviews.agentTaskId, row.id))
    if (review) throw invalidState('not_reroutable')
    await ctx.tx
      .update(agentTasks)
      .set({
        route: 'gateway',
        repoIds: [],
        exec: false,
        outputs: row.outputs.filter((o) => o !== 'patch'),
        // Without a runner's tools: a file comes back as Markdown.
        needs: [],
        artifactFormat: row.artifactFormat ? 'md' : null,
        updatedAt: sql`now()`,
      })
      .where(eq(agentTasks.id, id))
    await recordAgentEvent(ctx, row, 'agent_task.rerouted', { payload: { route: 'gateway', repos: row.repoIds.length } })
    ctx.jobs.push({ name: 'agent-light-run', id })
  })
}

/** `GET /conversations/:id/agent-tasks`-like lookup for chat cards: the tasks by id that `me` may see. */
export async function agentTasksByIds(db: Conn, me: Me, ids: string[]): Promise<AgentTask[]> {
  if (!me.isStaff || !ids.length) return []
  const rows = await db.select().from(agentTasks).where(inArray(agentTasks.id, [...new Set(ids)].slice(0, 50)))
  const seen: AgentTaskRow[] = []
  for (const r of rows) if (await canSeeProject(db, me, r.projectId)) seen.push(r)
  return toViews(db, seen)
}
