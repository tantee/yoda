import { AGENT_WRITE_BRANCH, WRITE_GRANT_ROLES, olderVersion, type AgentTaskMergeRequest, type AgentTaskWrite, type Me, type OpenMrInput } from '@yoda/shared'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { forbidden, gitlabNotConnected, gitlabUnavailable, HttpError, invalidBranch, invalidState } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { agentTasks, people, projectMembers, projectRepos, projects } from '../db/schema.js'
import { hostForRepo, repoRef } from '../code-hosts/connections.js'
import { HostError } from '../code-hosts/host.js'
import { notify } from '../notifications/service.js'
import { asOwner, nowOf, type RunnerCtx } from '../runners/claims.js'
import type { MrDeps } from '../runners/merge-requests.js'
import { runnerMrText } from '../runners/merge-requests.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { rolesOf } from './presets.js'
import { lockLiveAgentRun, taskPreset } from './runs.js'
import { lockForPerson, recordAgentEvent, type AgentTaskRow } from './service.js'
import { linkInfraMergeRequest } from '../infra/changes.js'
import { linkResolutionMergeRequest, resolutionOfTask } from '../conflicts/service.js'

/**
 * Repo write for agent tasks (phase 5; proposal §6.1, D4). A write task changes one repository the project lets agent
 * tasks write (`projects.agent_write_repo_ids`, set by the PM), only on its own `yoda/agent-*` branch, and hands back
 * a merge request opened through core and reviewed in the code host. Only a DEV or PM of the project grants the write,
 * by starting the task or approving it; the secretary, workflow steps, schedules and presets never do. Core refuses a
 * merge request from any other run, and a run that reports a pushed branch it may not push fails; both are logged.
 */

type Conn = Db | Tx

/** The first runner version that works write tasks (makes the branch, pushes it, opens the MR). */
export const WRITE_RUNNER_VERSION = '1.27.0'

/** May `me` grant repo write in the project: a DEV or PM of it (admins count as PM, as for every PM check). */
export async function canGrantWrite(db: Conn, me: Me, projectId: string): Promise<boolean> {
  if (!me.isStaff) return false
  const roles = await rolesOf(db, me, projectId)
  return WRITE_GRANT_ROLES.some((r) => roles.includes(r))
}

/**
 * Is the repo linked to the project and among those its agent tasks may write? A conflict resolution (phase D,
 * `resolve-conflicts`) writes only its own resolve branch of an item's repo and reaches nothing without a person's
 * confirmation in Yoda: any repo linked to the project.
 */
export async function writeAllowed(db: Conn, projectId: string, repoId: string, presetKey?: string): Promise<boolean> {
  if (presetKey === 'resolve-conflicts') {
    const [linked] = await db.select({ one: sql<number>`1` }).from(projectRepos).where(and(eq(projectRepos.projectId, projectId), eq(projectRepos.id, repoId)))
    return !!linked
  }
  const [row] = await db
    .select({ one: sql<number>`1` })
    .from(projects)
    .innerJoin(projectRepos, and(eq(projectRepos.projectId, projects.id), eq(projectRepos.id, repoId)))
    .where(and(eq(projects.id, projectId), sql`${repoId}::uuid = any(${projects.agentWriteRepoIds})`))
  return !!row
}

/**
 * May this runner's owner have write tasks of the project run on their machine: a DEV or PM of it (admins count as
 * PM). The runner pushes with its owner's credentials, so only someone who may grant write may push them.
 */
export const ownerMayWrite = (db: Conn, owner: Me, projectId: string) => canGrantWrite(db, owner, projectId)

/** May this runner work write tasks: the `agent-write` capability and a runner new enough to push and open the MR. */
export function writeRunner(runner: { capabilities: string[]; version: string | null }): boolean {
  return runner.capabilities.includes('agent-write') && !!runner.version && !olderVersion(runner.version, WRITE_RUNNER_VERSION)
}

/** The DEVs and PMs of the project, who may approve a write (never the person who asked for it). */
async function approvers(tx: Tx, projectId: string): Promise<string[]> {
  const rows = await tx
    .select({ personId: projectMembers.personId })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), sql`${projectMembers.roles} && array['DEV', 'PM']::text[]`))
  return rows.map((r) => r.personId)
}

/** Tells the project's DEVs and PMs that a write task waits for their approval. */
export async function notifyWriteApprovers(ctx: WorkCtx, row: Pick<AgentTaskRow, 'id' | 'projectId' | 'workItemId' | 'goal' | 'createdBy'>): Promise<void> {
  for (const personId of await approvers(ctx.tx, row.projectId)) {
    if (personId === row.createdBy) continue
    await notify(ctx, {
      personId,
      kind: 'proposal_pending',
      title: 'รออนุมัติให้ runner แก้โค้ด',
      body: [...row.goal.replace(/\s+/g, ' ')].slice(0, 200).join(''),
      link: row.workItemId ? `/work-items/${row.workItemId}` : `/projects/${row.projectId}`,
      dedupeKey: `agent-write:${row.id}`,
    })
  }
}

/**
 * A DEV or PM of the project approves a write task waiting in `approval`: it queues for a runner with `agent-write`.
 * The write repo must still be one the project lets agent tasks write. Records `agent_task.write_approved`.
 */
export async function approveWrite(deps: WorkDeps, me: Me, id: string): Promise<void> {
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const row = await lockForPerson(ctx.tx, me, id)
    if (!(await canGrantWrite(ctx.tx, me, row.projectId))) throw forbidden()
    if (row.state !== 'approval') throw invalidState('not_awaiting_approval')
    if (!row.writeRepoId || !(await writeAllowed(ctx.tx, row.projectId, row.writeRepoId, row.presetKey))) throw invalidState('repo_write_not_allowed')
    const [project] = await ctx.tx.select({ noAi: projects.noAi }).from(projects).where(eq(projects.id, row.projectId))
    if (!project || project.noAi) throw invalidState('no_ai')
    await ctx.tx
      .update(agentTasks)
      .set({ state: 'queued', writeApprovedBy: me.id, writeApprovedAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(agentTasks.id, id))
    await recordAgentEvent(ctx, row, 'agent_task.write_approved', { payload: { repoId: row.writeRepoId, branch: row.writeBranch } })
  })
}

/** A DEV or PM of the project declines a write task waiting in `approval` (or the person who asked withdraws it): nothing runs. */
export async function declineWrite(deps: WorkDeps, me: Me, id: string): Promise<void> {
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const row = await lockForPerson(ctx.tx, me, id)
    if (row.createdBy !== me.id && !(await canGrantWrite(ctx.tx, me, row.projectId))) throw forbidden()
    if (row.state !== 'approval') throw invalidState('not_awaiting_approval')
    await ctx.tx
      .update(agentTasks)
      .set({ state: 'declined', reason: 'write_declined', decidedBy: me.id, decidedAt: sql`now()`, updatedAt: sql`now()` })
      .where(eq(agentTasks.id, id))
    await recordAgentEvent(ctx, row, 'agent_task.write_declined', { reason: 'write_declined', payload: { repoId: row.writeRepoId } })
  })
}

/** The write part of agent task views: the repo, the branch and who granted it, and the merge request it opened. */
export async function writeViews(
  db: Conn,
  rows: Pick<AgentTaskRow, 'id' | 'writeRepoId' | 'writeBranch' | 'writeApprovedBy' | 'writeApprovedAt'>[],
): Promise<Map<string, AgentTaskWrite>> {
  const out = new Map<string, AgentTaskWrite>()
  const writes = rows.filter((r) => r.writeRepoId && r.writeBranch)
  if (!writes.length) return out
  const repoIds = [...new Set(writes.map((r) => r.writeRepoId!))]
  const personIds = [...new Set(writes.flatMap((r) => (r.writeApprovedBy ? [r.writeApprovedBy] : [])))]
  const [repos, names] = await Promise.all([
    db.select({ id: projectRepos.id, path: projectRepos.pathWithNamespace }).from(projectRepos).where(inArray(projectRepos.id, repoIds)),
    personIds.length ? db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, personIds)) : Promise.resolve([]),
  ])
  const pathOf = new Map(repos.map((r) => [r.id, r.path]))
  const nameOf = new Map(names.map((n) => [n.id, n.name]))
  for (const r of writes) {
    out.set(r.id, {
      repoId: r.writeRepoId!,
      path: pathOf.get(r.writeRepoId!) ?? '',
      branch: r.writeBranch!,
      approvedByName: r.writeApprovedBy ? (nameOf.get(r.writeApprovedBy) ?? '') : null,
      approvedAt: r.writeApprovedAt?.toISOString() ?? null,
    })
  }
  return out
}

/**
 * Why a run may not write `repoId` (null: it may): the task has no write, it was never granted, the repo is another,
 * or the project no longer lets agent tasks write it.
 */
export async function writeRefusal(db: Conn, task: AgentTaskRow, repoId: string): Promise<string | null> {
  if (!task.outputs.includes('merge_request') || !task.writeRepoId || !task.writeBranch) return 'read_only_task'
  if (!task.writeApprovedBy) return 'read_only_task'
  if (task.writeRepoId !== repoId) return 'read_only_task'
  if (!(await writeAllowed(db, task.projectId, repoId, task.presetKey))) return 'repo_write_not_allowed'
  return null
}

/**
 * Records a write core refused (`agent_task.write_refused`): a merge request from a run without write on that repo,
 * or a run that reported a branch it pushed. Its own transaction, so the record stays when the call is refused.
 */
export async function recordWriteRefused(
  deps: WorkDeps,
  rc: RunnerCtx,
  task: Pick<AgentTaskRow, 'id' | 'projectId' | 'workItemId'>,
  detail: { runId: string; what: 'merge_request' | 'pushed_branch'; reason: string; repoId?: string; branch?: string },
): Promise<void> {
  await runWork(deps, asOwner(rc), async (ctx) => {
    await recordEvent(ctx, {
      type: 'agent_task.write_refused',
      projectId: task.projectId,
      workItemId: task.workItemId,
      taskId: null,
      reason: detail.reason,
      payload: {
        agentTaskId: task.id,
        runId: detail.runId,
        runnerId: rc.runner.id,
        what: detail.what,
        ...(detail.repoId ? { repoId: detail.repoId } : {}),
        ...(detail.branch ? { branch: detail.branch.slice(0, 200) } : {}),
      },
    })
  })
}

/**
 * `open_merge_request` for an agent run (phase 5): only a write task's live run, for its own repo and its own
 * `yoda/agent-*` branch, into the repo's default branch. Anything else is refused 409 `read_only_task` (or
 * `repo_write_not_allowed` when the PM took the repo off the list meanwhile) and logged. The MR is recorded on the
 * task (`agent_task.merge_request`), not as a work item's MR: it is reviewed and merged in the code host, and nothing
 * in Yoda follows from its merge. The same call again returns the same MR.
 */
export async function agentOpenMergeRequest(deps: MrDeps, rc: RunnerCtx, input: OpenMrInput): Promise<{ mrIid: number; url: string }> {
  const now = nowOf(deps)
  const read = await runWork(deps, asOwner(rc), async (ctx) => {
    const { task } = await lockLiveAgentRun(ctx.tx, rc, input.runId, now)
    if (task.state !== 'running') throw invalidState('task_unavailable')
    const refused = await writeRefusal(ctx.tx, task, input.repoId)
    if (refused) return { refused, task }
    if (input.sourceBranch !== task.writeBranch || !AGENT_WRITE_BRANCH.test(input.sourceBranch)) return { badBranch: true as const, task }
    const mr = task.mergeRequest
    if (mr && mr.branch === input.sourceBranch) return { done: { mrIid: mr.iid, url: mr.url } }
    const [repo] = await ctx.tx.select().from(projectRepos).where(eq(projectRepos.id, input.repoId))
    if (!repo) return { refused: 'read_only_task', task }
    // The push itself, recorded before the merge request is asked for: a push whose MR then fails stays visible.
    await recordAgentEvent(ctx, task, 'agent_task.pushed', {
      payload: { runId: input.runId, runnerId: rc.runner.id, repoId: repo.id, path: repo.pathWithNamespace, branch: input.sourceBranch, commit: input.commit ?? null },
    })
    return { task, repo }
  })
  if ('done' in read) return read.done!
  if ('refused' in read) {
    const reason = read.refused ?? 'read_only_task'
    await recordWriteRefused(deps, rc, read.task, { runId: input.runId, what: 'merge_request', reason, repoId: input.repoId, branch: input.sourceBranch })
    throw invalidState(reason)
  }
  if ('badBranch' in read) {
    await recordWriteRefused(deps, rc, read.task, { runId: input.runId, what: 'merge_request', reason: 'invalid_branch', repoId: input.repoId, branch: input.sourceBranch })
    throw invalidBranch()
  }
  const { task, repo } = read
  const host = await hostForRepo(deps, repo)
  if (!host) throw gitlabNotConnected()
  const preset = taskPreset(task)
  let created: { number: number; url: string }
  try {
    // A conflict resolution (phase D) merges into the item branch it resolves, never the default branch.
    const resolving = task.presetKey === 'resolve-conflicts' ? await resolutionOfTask(deps.db, task.id) : null
    if (task.presetKey === 'resolve-conflicts' && !resolving) throw invalidState('task_unavailable')
    const target = resolving ? resolving.itemBranch : (repo.defaultBranch ?? (await host.getRepo(repo.externalId)).defaultBranch)
    if (!target) throw invalidBranch('no_default_branch')
    if (input.sourceBranch === target) throw invalidBranch()
    const footer = resolving
      ? `---\nA conflict resolution proposed by a Yoda agent (${preset.title.en} / ${preset.title.th}). Review the diff and its checks in Yoda: Yoda merges it into \`${target}\` only after a person confirms there, at the commit they saw.`
      : `---\nOpened by a Yoda agent task (${preset.title.en} / ${preset.title.th}). Review it here as any change; Yoda never merges it.${preset.key === 'infra-change' ? ' Approve the plan in Yoda; the pipeline applies it after the merge.' : ''}`
    created = await host.openChangeRequest(repoRef(repo), {
      sourceBranch: input.sourceBranch,
      targetBranch: target,
      title: runnerMrText(input.title) || input.sourceBranch,
      body: [runnerMrText(input.description), footer].filter(Boolean).join('\n\n'),
    })
  } catch (err) {
    if (err instanceof HttpError || !(err instanceof HostError)) throw err
    if (err.code === 'bad_request') throw invalidBranch('gitlab_rejected')
    throw gitlabUnavailable()
  }
  return runWork(deps, asOwner(rc), async (ctx) => {
    const { task: locked } = await lockLiveAgentRun(ctx.tx, rc, input.runId, now)
    const mr: AgentTaskMergeRequest = {
      repoId: repo.id,
      path: repo.pathWithNamespace,
      iid: created.number,
      url: created.url,
      branch: input.sourceBranch,
      openedAt: new Date().toISOString(),
    }
    await ctx.tx.update(agentTasks).set({ mergeRequest: mr, updatedAt: sql`now()` }).where(eq(agentTasks.id, locked.id))
    // An infra change's plan (infra assets §6.1): the MR and the commit it planned go on the change's plan card.
    if (locked.presetKey === 'infra-change') await linkInfraMergeRequest(ctx, locked.id, { url: mr.url, iid: mr.iid, path: mr.path }, input.commit ?? null)
    if (locked.presetKey === 'resolve-conflicts') await linkResolutionMergeRequest(ctx, locked.id, { iid: mr.iid, url: mr.url }, input.commit ?? null)
    if (locked.mergeRequest?.url !== mr.url) {
      await recordAgentEvent(ctx, locked, 'agent_task.merge_request', {
        payload: { runId: input.runId, runnerId: rc.runner.id, repoId: repo.id, path: repo.pathWithNamespace, mrIid: mr.iid, url: mr.url, branch: mr.branch },
      })
    }
    return { mrIid: mr.iid, url: mr.url }
  })
}
