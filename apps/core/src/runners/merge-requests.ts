import type { CheckPushInput, OpenMrInput, RecordAgentPushInput } from '@yoda/shared'
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm'
import { gitlabNotConnected, gitlabUnavailable, invalidBranch, invalidState, repoNotFound } from '../auth/plugin.js'
import type { Tx } from '../db/client.js'
import { agentRuns, events, mergeRequests, projectRepos, tasks, workItemPhases, workItemRepos } from '../db/schema.js'
import type { GitLabClient } from '../gitlab/client.js'
import { stripCommentMarkers } from '../gitlab/issue-section.js'
import { upsertMergeRequest, workItemShortId } from '../gitlab/webhook.js'
import { recordEvent, runWork } from '../work/context.js'
import { hostForRepo, repoRef, repoScope } from '../code-hosts/connections.js'
import { HostError } from '../code-hosts/host.js'
import type { SettingsStore } from '../settings/store.js'
import type { OutboundPolicy } from '../settings/outbound.js'
import { definitionOf } from '../work/engine.js'
import { asOwner, lockRunTask, nowOf, type RunnerCtx, type RunnerDeps } from './claims.js'
import { lockLiveRun, workable } from './work.js'
import { isAgentRun } from '../agent-tasks/runs.js'
import { agentOpenMergeRequest } from '../agent-tasks/write.js'
import { baseBranchFor } from '../streams/service.js'
import { writableRepo } from '../imports/service.js'
import { recordYodaPush, requeueIfCancelled } from '../work/cleanup.js'

export type MrDeps = RunnerDeps & { gitlab: GitLabClient | null; settings?: SettingsStore; outbound?: OutboundPolicy }

/**
 * A closing keyword (any form of close / fix / resolve / implement, any case), an optional `:` and `issue(s)`,
 * then an issue reference: `#3`, `group/proj#9` or a URL. GitLab scans MR titles and descriptions with a pattern
 * like this one (instances can widen it), so this errs on the side of rewriting: the runner's text must not close
 * (or link the MR to) anything but its own item. Only the keyword is rewritten, so a list after it (`#5 and #6`)
 * is left without one.
 */
const CLOSING =
  /\b(?:clos(?:e|es|ed|ing)|fix(?:es|ed|ing)?|resolv(?:e|es|ed|ing)|implement(?:s|ed|ing)?)\b\s*:?\s*(?:issues?\b\s*:?\s*)?(?=(?:[\w.-]+(?:\/[\w.-]+)+)?#\d|https?:\/\/)/giu

/** The runner's text, safe for an MR title or description: no HTML comment markers, closing keywords turned into `Refs`. */
export function runnerMrText(text: string): string {
  return stripCommentMarkers(text).replace(CLOSING, 'Refs ').trim()
}

/** A runner branch for the work item: `yoda/<its first 8 hex>-<a-z0-9- slug, 1–60 chars>`. */
export const runnerBranchPattern = (workItemId: string) => new RegExp(`^yoda/${workItemShortId(workItemId)}-[a-z0-9-]{1,60}$`)

/**
 * A retried call after the run already ended `succeeded` (the MR effect accepted its task): the MR this run
 * opened from that branch, without calling GitLab again. Null otherwise.
 */
async function alreadyOpened(tx: Tx, rc: RunnerCtx, input: OpenMrInput): Promise<{ mrIid: number; url: string } | null> {
  const [run] = await tx.select().from(agentRuns).where(eq(agentRuns.id, input.runId))
  if (!run?.taskId || run.runnerId !== rc.runner.id || run.state !== 'succeeded' || run.branch !== input.sourceBranch) return null
  const [mr] = await tx
    .select({ mrIid: mergeRequests.mrIid, url: mergeRequests.url })
    .from(mergeRequests)
    .innerJoin(tasks, eq(tasks.workItemId, mergeRequests.workItemId))
    .where(and(eq(tasks.id, run.taskId), eq(mergeRequests.repoId, input.repoId), eq(mergeRequests.sourceBranch, input.sourceBranch)))
    .orderBy(desc(mergeRequests.createdAt))
    .limit(1)
  return mr ?? null
}

/**
 * 1.47.0 (`check_push`): may the run push `branch` to the repo now? Asked by the runner right before every push to an
 * imported branch (and harmless for its own branch): the run must be live and its task workable, the item must still
 * have that branch imported in that repo (an unlink meanwhile: `branch_unlinked`), and the project must still let the
 * AI write the repo (`import_not_writable`). Reads only.
 */
export async function checkPush(deps: RunnerDeps, rc: RunnerCtx, input: CheckPushInput): Promise<{ ok: true }> {
  const now = nowOf(deps)
  return runWork(deps, asOwner(rc), async (ctx) => {
    const { task, item } = await lockLiveRun(ctx.tx, rc, input.runId, now)
    if (!workable(rc, item, task)) throw invalidState('task_unavailable')
    const [link] = await ctx.tx
      .select({ importedBranch: workItemRepos.importedBranch })
      .from(workItemRepos)
      .where(and(eq(workItemRepos.workItemId, item.id), eq(workItemRepos.repoId, input.repoId)))
    if (!link) throw repoNotFound()
    if (link.importedBranch === null) {
      // The item's own branch: fine while the run is live. A branch that is neither was imported and is gone.
      if (runnerBranchPattern(item.id).test(input.branch)) return { ok: true as const }
      throw invalidState('branch_unlinked')
    }
    if (link.importedBranch !== input.branch) throw invalidState('branch_unlinked')
    if (!(await writableRepo(ctx.tx, item.projectId, input.repoId))) throw invalidState('import_not_writable')
    return { ok: true as const }
  })
}

/**
 * 1.82.0: the agent of a live run pushed its own task branch through the runner (the runner checked the refspec and
 * pushed with its own credentials). Recorded on the timeline as `code.agent_pushed`; the branch must be the item's
 * own (or its imported one), as for `check_push`.
 */
export async function recordAgentPush(deps: RunnerDeps, rc: RunnerCtx, input: RecordAgentPushInput): Promise<{ ok: true }> {
  const now = nowOf(deps)
  const out = await runWork(deps, asOwner(rc), async (ctx) => {
    const { task, item } = await lockLiveRun(ctx.tx, rc, input.runId, now)
    const [link] = await ctx.tx
      .select({ importedBranch: workItemRepos.importedBranch })
      .from(workItemRepos)
      .where(and(eq(workItemRepos.workItemId, item.id), eq(workItemRepos.repoId, input.repoId)))
    if (!link) throw repoNotFound()
    if (link.importedBranch === null ? !runnerBranchPattern(item.id).test(input.branch) : link.importedBranch !== input.branch) throw invalidState('branch_unlinked')
    // 1.110.0: Yoda's own branch (never an imported one): created by this push (nothing there before), or its last commit.
    if (link.importedBranch === null) await recordYodaPush(ctx.tx, { workItemId: item.id, repoId: input.repoId, branch: input.branch, sha: input.sha, runId: input.runId, created: input.before === null })
    await recordEvent(ctx, {
      type: 'code.agent_pushed',
      projectId: task.projectId,
      workItemId: task.workItemId,
      taskId: task.id,
      payload: { runId: input.runId, runnerId: rc.runner.id, repoId: input.repoId, branch: input.branch, sha: input.sha, before: input.before, forced: input.forced },
    })
    return { ok: true as const, workItemId: item.id }
  })
  // 1.110.0: a cancel that committed right after (its cleanup ran before this push was recorded) cleans up again.
  await requeueIfCancelled(deps, out.workItemId)
  return { ok: true as const }
}

/**
 * Opens the run's MR in GitLab (409 `not_code_change` unless the run's template task is a `code-change`), from the branch the runner pushed to the repo's default branch, with
 * `Closes #<issue>` added when the work item has an issue in that repo. Reads in one transaction, calls GitLab
 * outside any, then records the MR in a short one: the `merge_requests` row is upserted the way the MR webhook
 * does it (linked to the run's work item), `code.mr_requested` is recorded once per run and MR, and the branch
 * is stored on the run. `gitlab-mr-effect` is queued after commit even when the row did not change (it is
 * idempotent, and the webhook that would queue it may be lost). The same call again returns the same MR (via
 * GitLab's 409 while the run is live; from the stored row once the MR effect has ended the run).
 */
export async function openMergeRequest(deps: MrDeps, rc: RunnerCtx, input: OpenMrInput): Promise<{ mrIid: number; url: string }> {
  // An agent task's run (phase 5): only a write task's, for its own repo and branch; refused and logged otherwise.
  if (await isAgentRun(deps, input.runId)) return agentOpenMergeRequest(deps, rc, input)
  const now = nowOf(deps)
  const read = await runWork(deps, asOwner(rc), async (ctx) => {
    let live: Awaited<ReturnType<typeof lockLiveRun>>
    try {
      live = await lockLiveRun(ctx.tx, rc, input.runId, now)
    } catch (err) {
      // Read after the locks, so an MR effect that ended the run meanwhile is seen.
      const replay = await alreadyOpened(ctx.tx, rc, input)
      if (replay) return replay
      throw err
    }
    const { run, task, item } = live
    if (!workable(rc, item, task)) throw invalidState('task_unavailable')
    // Only a code change's result is a merge request.
    const def = await definitionOf(ctx.tx, item)
    const tt = def.steps.find((s) => s.key === task.stepKey)?.tasks.find((t) => t.key === task.templateTaskKey)
    if (tt?.capability !== 'code-change') throw invalidState('not_code_change')
    return { ...(await readMrTarget(ctx.tx, item, task.id, input.repoId)), by: { runId: run.id, runnerId: rc.runner.id } }
  })
  if ('mrIid' in read) return read
  return openMrFromRead(deps, asOwner(rc), read, input)
}

/** What opening a merge request needs to know about the task, its work item and the repository. */
export type MrTarget = {
  taskId: string
  workItemId: string
  repo: typeof projectRepos.$inferSelect
  issueIid: number | null
  baseBranch: string | null
  imported: string | null
  related: RelatedMr[]
  topId: string
  across: boolean
}

/** Who opens it: a runner's run, or a handoff (code-agent-handoff §4.4). Recorded on `code.mr_requested`. */
export type MrOpener = { runId: string; runnerId: string; handoffId?: never } | { handoffId: string; runId?: never; runnerId?: never }

/** Reads the merge request's target for a task of `item` in `repoId` (404 when the repository is not linked to it). */
export async function readMrTarget(
  tx: Tx,
  item: { id: string; parentId: string | null; streamId: string | null },
  taskId: string,
  repoId: string,
): Promise<MrTarget> {
  const [link] = await tx
    .select({ repo: projectRepos, issueIid: workItemRepos.issueIid, importedBranch: workItemRepos.importedBranch })
    .from(workItemRepos)
    .innerJoin(projectRepos, eq(projectRepos.id, workItemRepos.repoId))
    .where(and(eq(workItemRepos.workItemId, item.id), eq(workItemRepos.repoId, repoId)))
  if (!link) throw repoNotFound()
  return {
    taskId,
    workItemId: item.id,
    repo: link.repo,
    issueIid: link.issueIid,
    baseBranch: await baseBranchFor(tx, item),
    // 1.47.0: the branch imported into the item, in this repo (the only other branch a run may open a merge request from).
    imported: link.importedBranch,
    // 1.67.0: the work item's merge requests in its other repositories (its phases' too), linked both ways.
    related: await relatedMrs(tx, item, link.repo.id),
    topId: item.parentId ?? item.id,
    across: (await tx.select({ repoId: workItemRepos.repoId }).from(workItemRepos).where(eq(workItemRepos.workItemId, item.parentId ?? item.id))).length > 1,
  }
}

/**
 * Opens the merge request in the code host from what `readMrTarget` read (outside any transaction), then records it
 * in a short one, as `actor` (see `openMergeRequest`).
 */
export async function openMrFromRead(
  deps: MrDeps,
  actor: { id: string; kind: 'ai' | 'person' },
  read: MrTarget & { by: MrOpener },
  input: { sourceBranch: string; title: string; description: string; draft?: boolean; commit?: string; created?: boolean },
): Promise<{ mrIid: number; url: string }> {
  const { repo } = read
  // The repo's own connection (its GitLab and token).
  const host = await hostForRepo(deps, repo)
  if (!host) throw gitlabNotConnected()
  const ref = repoRef(repo)
  const scope = await repoScope(deps, repo.connectionId)
  if (read.imported ? input.sourceBranch !== read.imported : !runnerBranchPattern(read.workItemId).test(input.sourceBranch)) throw invalidBranch()

  const title = runnerMrText(input.title) || input.sourceBranch
  let created: { number: number; url: string; state: string; headSha: string | null }
  let target: string | null
  try {
    // D3: a stream-mode item merges into its stream branch.
    target = read.baseBranch ?? repo.defaultBranch ?? (await host.getRepo(repo.externalId)).defaultBranch
    if (!target) throw invalidBranch('no_default_branch')
    if (input.sourceBranch === target) throw invalidBranch()
    const text = runnerMrText(input.description)
    const closes = read.issueIid === null ? '' : `Closes #${read.issueIid}`
    created = await host.openChangeRequest(ref, {
      sourceBranch: input.sourceBranch,
      targetBranch: target,
      title,
      // 1.67.0: across repositories, each merge request links the work item and its merge requests in the others.
      body: [text, read.across || read.related.length ? linksSection(deps.config.portalUrl, read.topId, read.related) : '', closes].filter(Boolean).join('\n\n'),
      ...(input.draft ? { draft: true } : {}),
    })
  } catch (err) {
    if (!(err instanceof HostError)) throw err
    // e.g. the branch was never pushed; GitLab's message is not passed on.
    if (err.code === 'bad_request') throw invalidBranch('gitlab_rejected')
    throw gitlabUnavailable()
  }

  let first = false
  const out = await runWork(deps, actor, async (ctx) => {
    const { tx } = ctx
    const task = await lockRunTask(tx, read.taskId)
    await upsertMergeRequest(ctx, {
      scope,
      externalId: repo.externalId,
      iid: created.number,
      title,
      url: created.url,
      state: created.state,
      headSha: created.headSha,
      sourceBranch: input.sourceBranch,
      description: '',
      // Core opened it from a branch the runner pushed to this repo.
      sourceProjectId: repo.externalId,
      linkTo: { repoId: repo.id, workItemId: read.workItemId },
      // A draft (the runner's tests failed, D12): opening it does not accept the code task (gitlab/effects.ts).
      ...(input.draft ? { draft: true } : {}),
    })
    const [mr] = await tx
      .select()
      .from(mergeRequests)
      .where(and(eq(mergeRequests.repoId, repo.id), eq(mergeRequests.mrIid, created.number)))
    // The repo was unlinked from the project meanwhile: GitLab has the MR, the portal has nowhere to keep it.
    if (!mr) throw repoNotFound()
    // §4.3: the branch it merges into, for the health chips until the host is asked.
    if (!mr.targetBranch && target) await tx.update(mergeRequests).set({ targetBranch: target }).where(eq(mergeRequests.id, mr.id))
    // The run's branch is a record; it is kept even when the run ended while GitLab answered.
    if (read.by.runId) await tx.update(agentRuns).set({ branch: input.sourceBranch }).where(eq(agentRuns.id, read.by.runId))
    // 1.110.0: a runner's push to the item's own branch: recorded as Yoda's when the push created it, with the commit it
    // pushed. Only the runner's word counts: the head the host answers with may be a person's commit pushed since (an
    // older runner, a retry), so without `commit` nothing is recorded or moved, and the branch is kept as `moved`.
    // 1.113.1: what became of it is kept on `code.mr_requested` (a cancel then says why the branch stays).
    const branchRecord =
      read.by.runId && !read.imported
        ? await recordYodaPush(tx, { workItemId: read.workItemId, repoId: repo.id, branch: input.sourceBranch, sha: input.commit, runId: read.by.runId, created: input.created === true })
        : null
    const byKey = read.by.runId ? sql`${events.payload}->>'runId' = ${read.by.runId}` : sql`${events.payload}->>'handoffId' = ${read.by.handoffId!}`
    const [seen] = await tx
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.type, 'code.mr_requested'),
          eq(events.taskId, task.id),
          byKey,
          sql`${events.payload}->>'mergeRequestId' = ${mr.id}`,
        ),
      )
      .limit(1)
    if (!seen) {
      first = true
      await recordEvent(ctx, {
        type: 'code.mr_requested',
        projectId: task.projectId,
        workItemId: task.workItemId,
        taskId: task.id,
        payload: {
          ...(read.by.runId ? { runId: read.by.runId, runnerId: read.by.runnerId } : { handoffId: read.by.handoffId }),
          mergeRequestId: mr.id,
          repoId: repo.id,
          path: repo.pathWithNamespace,
          mrIid: mr.mrIid,
          url: mr.url,
          branch: input.sourceBranch,
          ...(branchRecord ? { branchRecord } : {}),
        },
      })
    }
    if (!ctx.jobs.some((j) => j.name === 'gitlab-mr-effect' && j.id === mr.id)) ctx.jobs.push({ name: 'gitlab-mr-effect', id: mr.id })
    return { mrIid: mr.mrIid, url: mr.url }
  })
  // 1.110.0: the item (or its parent) was cancelled while the host was asked: its cleanup may have run already.
  await requeueIfCancelled(deps, read.workItemId)
  // 1.67.0: the earlier merge requests of the work item in its other repositories point to this one (once, best effort).
  if (first) {
    for (const r of read.related.filter((m) => m.state === 'opened')) {
      const other = await hostForRepo(deps, r.repo).catch(() => null)
      await other
        ?.commentOnChangeRequest?.(repoRef(r.repo), r.mrIid, `Related merge request of the same Yoda work item: ${out.url} (${repo.pathWithNamespace})\n\n${deps.config.portalUrl.replace(/\/+$/, '')}/work-items/${read.topId}`)
        .catch(() => undefined)
    }
  }
  return out
}

type RelatedMr = { repo: typeof projectRepos.$inferSelect; mrIid: number; url: string; state: string }

/**
 * The work item's open and merged merge requests in repositories other than `repoId`: its own and, for a phase or a
 * phased item, those of every live phase of the same work item.
 */
async function relatedMrs(tx: Tx, item: { id: string; parentId: string | null }, repoId: string): Promise<RelatedMr[]> {
  const top = item.parentId ?? item.id
  const phases = await tx
    .select({ childId: workItemPhases.childItemId })
    .from(workItemPhases)
    .where(and(eq(workItemPhases.workItemId, top), ne(workItemPhases.state, 'cancelled')))
  const ids = [top, ...phases.map((p) => p.childId).filter((x): x is string => !!x)]
  const rows = await tx
    .select({ repo: projectRepos, mrIid: mergeRequests.mrIid, url: mergeRequests.url, state: mergeRequests.state })
    .from(mergeRequests)
    .innerJoin(projectRepos, eq(projectRepos.id, mergeRequests.repoId))
    .where(and(inArray(mergeRequests.workItemId, ids), inArray(mergeRequests.state, ['opened', 'merged']), ne(mergeRequests.repoId, repoId)))
    .orderBy(asc(mergeRequests.createdAt))
  return rows
}

/** The merge request's links to the work item and its merge requests in the other repositories. */
function linksSection(portalUrl: string, topId: string, related: RelatedMr[]): string {
  const lines = [`Yoda work item: ${portalUrl.replace(/\/+$/, '')}/work-items/${topId}`]
  if (related.length) {
    lines.push('', 'Related merge requests (the same work item, other repositories):')
    for (const r of related) lines.push(`- ${r.repo.pathWithNamespace}!${r.mrIid} (${r.state}): ${r.url}`)
  }
  return lines.join('\n')
}
