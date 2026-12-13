import { PIPELINE_GRACE_MS, repoReadyFor, type Me, type RepoProceedInput, type RepoReadiness, type RepoWaitOn } from '@yoda/shared'
import { and, desc, eq, inArray, ne, sql } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { events, mergeRequests, projectRepos, workItemPhases, workItemRepos, workItems } from '../db/schema.js'
import { notify, projectPms } from '../notifications/service.js'
import { recordEvent, type WorkCtx } from './context.js'
import { isPmOrLead, lockItem, type WorkItemRow } from './engine.js'
import { canSeeProject } from './queries.js'
import { acrossRepos, activeCodeTask, itemRepoLinks, nextRepos, pendingRepos, plannedRepos, type RepoLinkRow } from './repo-plan.js'

/**
 * 1.79.0: the order of work across repositories is enforced (docs/design/repo-order-and-mr-watch.md).
 *
 * Before 1.79 the plan put a GraphQL backend first and its web UI second, but "second" only meant "the next run":
 * the UI run started as soon as the backend's merge request opened, even with a merge conflict and a red pipeline.
 * Now a planned repository's work starts only when every repository it waits for (`scope_after`, by default every
 * planned repository before it) is ready: its merge request open, not a draft, without conflicts and with a green
 * pipeline, or merged. A PM may let the work go on anyway (`proceed`), with a reason. The same rule holds between
 * phases (`phaseUpstreamWaits`): a phase starts on a done dependency only when that phase's merge requests are ready.
 * Like Orca's task DAG, a dependency that merely finished does not unblock its dependants: the result must be good.
 */

type Conn = Db | Tx

export type MrFacts = {
  state: string
  draft: boolean
  hasConflicts: boolean
  pipeline: string
  createdAt: Date
  /** 1.79.2: the merge request's head, and the commit `pipeline` is the state of (null: never read). */
  headSha?: string | null
  pipelineSha?: string | null
  /** 1.79.2: when Yoda first read a pipeline state for `pipelineSha`, and when it last read one. */
  pipelineShaAt?: Date | null
  pipelineCheckedAt?: Date | null
}

/**
 * 1.79.2: does Yoda know the pipeline of the merge request's current head? Only a state read for that commit counts:
 * a merge request recorded before 1.79.2 (no webhook ever came, or it came before the upgrade) or one pushed to since
 * is "checking" until the host is asked (`code-mr-health`), never ready.
 */
export function pipelineKnown(mr: Pick<MrFacts, 'headSha' | 'pipelineSha'>): boolean {
  if (!mr.pipelineSha) return false
  return !mr.headSha || mr.headSha.toLowerCase() === mr.pipelineSha.toLowerCase()
}

/**
 * 1.79.2: the host said "no pipeline" for this head, and said it again at least the grace period after it first read a
 * state for it: the repository has no CI for this branch. One "none" read just after a push is not enough (the pipeline
 * may not be created yet); `code-mr-health` reads again once the grace period passed.
 */
export function noPipelineConfirmed(mr: Pick<MrFacts, 'pipeline' | 'pipelineShaAt' | 'pipelineCheckedAt' | 'createdAt'>): boolean {
  if (mr.pipeline !== 'none' || !mr.pipelineCheckedAt) return false
  const since = Math.max(mr.pipelineShaAt?.getTime() ?? 0, mr.createdAt.getTime())
  return mr.pipelineCheckedAt.getTime() - since >= PIPELINE_GRACE_MS
}

/** One merge request's readiness for the work that waits for it. */
export function mrReadiness(mr: MrFacts, _now?: Date): RepoReadiness {
  if (mr.state === 'merged') return 'merged'
  if (mr.state !== 'opened') return 'no_mr'
  if (mr.draft) return 'draft'
  if (mr.hasConflicts) return 'conflict'
  // 1.79.2: only the pipeline of the current head counts; one Yoda has not read is never ready.
  if (!pipelineKnown(mr)) return 'pipeline_checking'
  if (mr.pipeline === 'failed' || mr.pipeline === 'canceled') return 'pipeline_failed'
  if (mr.pipeline === 'pending' || mr.pipeline === 'running') return 'pipeline_running'
  if (mr.pipeline === 'success') return 'ready'
  // No pipeline: one may still start (its webhook comes a little later). Ready only once the host said "none" again
  // after the grace period: the repository has no CI for this branch.
  if (mr.pipeline === 'none' && noPipelineConfirmed(mr)) return 'ready'
  return 'pipeline_waiting'
}

/** Worst first: the readiness a repository shows when its merge requests disagree. */
const SEVERITY: RepoReadiness[] = ['conflict', 'pipeline_failed', 'draft', 'pipeline_running', 'pipeline_checking', 'pipeline_waiting', 'no_mr', 'ready', 'merged']

/**
 * A repository's readiness from its merge requests (open and merged; closed ones never count): the worst open one,
 * else merged, else `no_mr`.
 */
export function combineReadiness(mrs: MrFacts[], now: Date): RepoReadiness {
  const open = mrs.filter((m) => m.state === 'opened')
  if (open.length) return open.map((m) => mrReadiness(m, now)).sort((a, b) => SEVERITY.indexOf(a) - SEVERITY.indexOf(b))[0]!
  return mrs.some((m) => m.state === 'merged') ? 'merged' : 'no_mr'
}

/** The planned repositories `link` waits for: its own list (only planned ones), else every planned one before it. */
export function dependenciesOf<T extends Pick<RepoLinkRow, 'repoId' | 'scopeAfter'>>(link: T, planned: T[]): T[] {
  if (link.scopeAfter) return planned.filter((p) => p.repoId !== link.repoId && link.scopeAfter!.includes(p.repoId))
  const at = planned.findIndex((p) => p.repoId === link.repoId)
  return at < 0 ? [] : planned.slice(0, at)
}

/**
 * Does the planned order wait in a circle (security review L5)? Then nothing could ever start, so it is refused. The
 * default (null: the planned repositories before it) only points back; an explicit `after` may point forward.
 */
export function dependencyCycle<T extends Pick<RepoLinkRow, 'repoId' | 'scopeAfter' | 'scope'>>(links: T[]): boolean {
  const planned = plannedRepos(links)
  const state = new Map<string, 'visiting' | 'done'>()
  const visit = (l: T): boolean => {
    const s = state.get(l.repoId)
    if (s === 'visiting') return true
    if (s === 'done') return false
    state.set(l.repoId, 'visiting')
    for (const d of dependenciesOf(l, planned)) if (visit(d)) return true
    state.set(l.repoId, 'done')
    return false
  }
  return planned.some((l) => visit(l))
}

/** The work items whose merge requests count for `workItemId`: itself and its live phase items. */
async function itemAndPhases(db: Conn, workItemId: string): Promise<string[]> {
  const rows = await db
    .select({ childId: workItemPhases.childItemId })
    .from(workItemPhases)
    .where(and(eq(workItemPhases.workItemId, workItemId), ne(workItemPhases.state, 'cancelled')))
  return [workItemId, ...rows.map((r) => r.childId).filter((x): x is string => !!x)]
}

/** An open merge request of a repository and its head commit. */
export type OpenHead = { mrId: string; headSha: string | null }

export type RepoReadinessRow = {
  readiness: RepoReadiness
  mrUrl: string | null
  mrId: string | null
  headSha: string | null
  /** 1.79.1: every open merge request of the repository on the item and its phases. */
  open: OpenHead[]
}

/** The open merge requests a PM saw are exactly the ones open now (same heads), and the one named is among them. */
export function sameOpen(seen: OpenHead[], now: OpenHead[], mrId: string | null, headSha: string | null): boolean {
  const heads = new Map(seen.map((o) => [o.mrId, o.headSha ?? null]))
  if (heads.size !== seen.length || heads.size !== now.length) return false
  if (!now.every((o) => heads.has(o.mrId) && heads.get(o.mrId) === (o.headSha ?? null))) return false
  return mrId === null ? now.length === 0 : heads.get(mrId) === headSha
}

/**
 * Does a PM's "go on" for a repository still hold? Only for the open merge requests and head commits it was given for
 * (security review L4): a push to any of them, another merge request, or a merge request where there was none needs a
 * new one. 1.79.1: all of the repository's open merge requests (a phased item may have one per phase), not only one.
 */
export function proceedHolds(
  link: { proceedAt: Date | null; proceedMrId: string | null; proceedHeadSha: string | null; proceedHeads?: Record<string, string | null> | null },
  open: OpenHead[],
): boolean {
  if (!link.proceedAt) return false
  // A "go on" given by 1.79.0 named one merge request.
  const heads = link.proceedHeads ?? (link.proceedMrId ? { [link.proceedMrId]: link.proceedHeadSha ?? null } : {})
  return open.length === Object.keys(heads).length && open.every((o) => o.mrId in heads && (heads[o.mrId] ?? null) === (o.headSha ?? null))
}

/** Each repository's readiness on the item (with its live phases), from its open and merged merge requests. */
export async function readinessByRepo(db: Conn, workItemId: string, now: Date): Promise<Map<string, RepoReadinessRow>> {
  const ids = await itemAndPhases(db, workItemId)
  const rows = await db
    .select()
    .from(mergeRequests)
    .where(and(inArray(mergeRequests.workItemId, ids), inArray(mergeRequests.state, ['opened', 'merged'])))
    .orderBy(desc(mergeRequests.createdAt))
  const byRepo = new Map<string, (typeof rows)[number][]>()
  for (const r of rows) byRepo.set(r.repoId, [...(byRepo.get(r.repoId) ?? []), r])
  const out = new Map<string, RepoReadinessRow>()
  for (const [repoId, mrs] of byRepo) {
    const readiness = combineReadiness(mrs, now)
    // The merge request the readiness is about: the worst open one, else the newest.
    const pick = mrs.filter((m) => m.state === 'opened').find((m) => mrReadiness(m, now) === readiness) ?? mrs[0]!
    const open = mrs.filter((m) => m.state === 'opened').map((m) => ({ mrId: m.id, headSha: m.headSha ?? null }))
    out.set(repoId, { readiness, mrUrl: pick.url, mrId: pick.id, headSha: pick.headSha ?? null, open })
  }
  return out
}

export type UpstreamWait = { repoId: string; path: string; on: RepoWaitOn[] }

/**
 * For an item across repositories (not a phase: phases wait at their start, `phaseUpstreamWaits`): the repository the
 * next run works, and the earlier repositories it waits for that are not ready (and no PM let it go on). Null when the
 * next run may start: nothing pending, nothing to wait for, or a fix of an earlier repository is what it does.
 */
export async function upstreamWait(db: Conn, item: Pick<WorkItemRow, 'id' | 'parentId'>, now: Date, opts: { codeTaskId?: string | null } = {}): Promise<UpstreamWait | null> {
  if (item.parentId) return null
  const links = await itemRepoLinks(db, item.id)
  if (!acrossRepos(links)) return null
  // A fix run works an earlier repository's merge request (its pipeline failed): that never waits.
  if (opts.codeTaskId && (await fixFocusOf(db, opts.codeTaskId))) return null
  // 1.80.0: a later round's repositories wait their turn too (the code task: given, else the item's active one).
  let taskId = opts.codeTaskId
  if (taskId === undefined) {
    const full = 'currentStepKey' in item ? (item as WorkItemRow) : (await db.select().from(workItems).where(eq(workItems.id, item.id)))[0]
    taskId = full ? (await activeCodeTask(db as Tx, full))?.id : null
  }
  const pending = await nextRepos(db, item, taskId)
  const next = pending.find((p) => p.defaultBranch) ?? pending[0]
  if (!next) return null
  const planned = plannedRepos(links)
  const deps = dependenciesOf(next, planned)
  if (!deps.length) return null
  const ready = await readinessByRepo(db, item.id, now)
  const on: RepoWaitOn[] = []
  for (const d of deps) {
    const r = ready.get(d.repoId) ?? { readiness: 'no_mr' as const, mrUrl: null, mrId: null, headSha: null, open: [] }
    if (proceedHolds(d, r.open)) continue
    if (!repoReadyFor(r.readiness)) on.push({ repoId: d.repoId, path: d.path, readiness: r.readiness, mrUrl: r.mrUrl, mrId: r.mrId, headSha: r.headSha, open: r.open })
  }
  return on.length ? { repoId: next.repoId, path: next.path, on } : null
}

/**
 * A phase that depends on `depChildId` (a done phase's item): the merge requests of that phase that are open and not
 * ready, unless a PM let the work go on for that repository on the work item (`parentId`). Empty: it may start.
 */
export async function phaseUpstreamWaits(db: Conn, parentId: string, depChildId: string, now: Date): Promise<RepoWaitOn[]> {
  const mrs = await db
    .select()
    .from(mergeRequests)
    .where(and(eq(mergeRequests.workItemId, depChildId), eq(mergeRequests.state, 'opened')))
  if (!mrs.length) return []
  const links = new Map((await itemRepoLinks(db, parentId)).map((l) => [l.repoId, l]))
  const ready = await readinessByRepo(db, parentId, now)
  const out: RepoWaitOn[] = []
  for (const m of mrs) {
    const readiness = mrReadiness(m, now)
    // A pipeline that is running, not read for the current head (`pipeline_checking`) or not there yet
    // (`pipeline_waiting`) holds the next phase. 1.79.2 (security review L3): before, a pipeline not reported yet did
    // not hold it, because nothing looked again once the grace period ended; now the pipeline sweep reads it again, and
    // a change in readiness re-checks the phases (afterMrChange).
    const link = links.get(m.repoId)
    if (repoReadyFor(readiness) || (link && proceedHolds(link, ready.get(m.repoId)?.open ?? []))) continue
    out.push({ repoId: m.repoId, path: links.get(m.repoId)?.path ?? '', readiness, mrUrl: m.url, mrId: m.id, headSha: m.headSha ?? null, open: ready.get(m.repoId)?.open ?? [] })
  }
  return out
}

/**
 * The repository a held code task's next run fixes (1.79.0): the latest word on the task is an automatic fix of an
 * earlier repository's merge request (`code.auto_fix` with `held`), not yet answered by a run (`code.repos_pending`).
 */
export async function fixFocusOf(db: Conn, taskId: string): Promise<{ repoId: string; mergeRequestId: string } | null> {
  const [last] = await db
    .select({ type: events.type, payload: events.payload })
    .from(events)
    .where(and(eq(events.taskId, taskId), inArray(events.type, ['code.repos_pending', 'code.auto_fix', 'ai.failed', 'task.accepted'])))
    .orderBy(desc(events.seq))
    .limit(1)
  const p = (last?.payload ?? {}) as { held?: unknown; repoId?: unknown; mergeRequestId?: unknown }
  if (last?.type !== 'code.auto_fix' || p.held !== true || typeof p.repoId !== 'string' || typeof p.mergeRequestId !== 'string') return null
  return { repoId: p.repoId, mergeRequestId: p.mergeRequestId }
}

/**
 * Records that the next repository waits (once per repository and set of reasons) and, when it waits for something a
 * person must look at (a conflict, a red pipeline after the fixes ran out), tells the PMs once. The item is locked.
 */
export async function noteUpstreamWait(ctx: WorkCtx, item: WorkItemRow, wait: UpstreamWait): Promise<void> {
  const key = wait.on.map((o) => `${o.repoId}:${o.readiness}`).sort().join(',')
  const [last] = await ctx.tx
    .select({ payload: events.payload })
    .from(events)
    .where(and(eq(events.workItemId, item.id), eq(events.type, 'work_item.repos_waiting')))
    .orderBy(desc(events.seq))
    .limit(1)
  if ((last?.payload as { key?: unknown } | undefined)?.key === key) return
  await recordEvent(ctx, {
    type: 'work_item.repos_waiting',
    projectId: item.projectId,
    workItemId: item.id,
    taskId: null,
    payload: { key, repoId: wait.repoId, path: wait.path, on: wait.on.map((o) => ({ repoId: o.repoId, path: o.path, readiness: o.readiness })) },
  })
}

/** Thai-first words for a readiness, for notifications and the task's text. */
export const READINESS_TEXT: Record<RepoReadiness, string> = {
  ready: 'พร้อม / ready',
  merged: 'merge แล้ว / merged',
  no_mr: 'ยังไม่มี merge request / no merge request yet',
  draft: 'ยังเป็น draft (การตรวจของ runner ไม่ผ่าน) / still a draft (the runner\'s checks failed)',
  conflict: 'มี conflict กับ branch ปลายทาง / conflicts with its target branch',
  pipeline_failed: 'pipeline ไม่ผ่าน / pipeline failed',
  pipeline_running: 'pipeline กำลังรัน / pipeline running',
  pipeline_waiting: 'รอ pipeline เริ่ม / waiting for a pipeline to start',
  pipeline_checking: 'กำลังตรวจสอบสถานะ pipeline / checking the pipeline',
}

/**
 * Tells the PMs (once per merge request and reason) that a merge request the next repository waits for needs a person:
 * a conflict (resolving one writes to the branch, which a person grants: "แก้ conflict ด้วย AI" on the merge request), or
 * a red pipeline whose automatic fixes ran out. Recorded as `code.mr_needs_person`.
 */
export async function askPersonAboutMr(
  ctx: WorkCtx,
  item: Pick<WorkItemRow, 'id' | 'projectId' | 'title'>,
  mr: { id: string; mrIid: number; url: string; path: string },
  reason: 'conflict' | 'fixes_exhausted',
  attempts?: number,
): Promise<void> {
  // Once per merge request and reason.
  const prior = await ctx.tx
    .select({ payload: events.payload, reason: events.reason })
    .from(events)
    .where(and(eq(events.workItemId, item.id), eq(events.type, 'code.mr_needs_person')))
  if (prior.some((p) => p.reason === reason && (p.payload as { mergeRequestId?: unknown }).mergeRequestId === mr.id)) return
  await recordEvent(ctx, {
    type: 'code.mr_needs_person',
    projectId: item.projectId,
    workItemId: item.id,
    taskId: null,
    reason,
    payload: { mergeRequestId: mr.id, path: mr.path, mrIid: mr.mrIid, ...(attempts !== undefined ? { attempts } : {}) },
  })
  const title =
    reason === 'conflict'
      ? `merge request ${mr.path}!${mr.mrIid} มี conflict · ${item.title}`
      : `pipeline ของ ${mr.path}!${mr.mrIid} ยังไม่ผ่านหลังให้ AI แก้ ${attempts ?? ''} ครั้ง · ${item.title}`
  const body =
    reason === 'conflict'
      ? `งานใน repository ถัดไปรอ merge request นี้อยู่ แก้ conflict (กด "แก้ conflict ด้วย AI" ที่ merge request ในหน้างาน หรือแก้เอง) หรือให้ทำต่อโดยไม่รอ (PM) / The next repository's work waits for this merge request: resolve its conflict ("Resolve with AI" on the work item, or by hand), or let the work go on (PM).`
      : `AI แก้ pipeline นี้ครบ ${attempts ?? ''} ครั้งแล้วยังไม่ผ่าน ต้องให้คนดู (แก้เอง ส่งให้ AI แก้อีกครั้ง หรือให้ทำต่อโดยไม่รอ) / The AI tried ${attempts ?? ''} times and the pipeline still fails: a person decides (fix it, send it to the AI again, or let the work go on).`
  for (const personId of (await projectPms(ctx, item.projectId, item.id)).sort()) {
    await notify(ctx, {
      personId,
      kind: 'work_item_stuck',
      title: title.slice(0, 200),
      body,
      link: `/work-items/${item.id}#repos`,
      dedupeKey: `mr-needs-person:${mr.id}:${reason}`,
    })
  }
}

/**
 * POST /work-items/:id/repos/:repoId/proceed (PM, stream lead or admin): the work that waits for this planned
 * repository goes on although it is not ready. The reason is kept and shown; DELETE takes it back.
 */
export async function proceedRepo(ctx: WorkCtx, me: Me, itemId: string, repoId: string, input: RepoProceedInput | null): Promise<void> {
  const item = await lockItem(ctx.tx, itemId)
  if (!(await canSeeProject(ctx.tx, me, item.projectId))) throw notFound()
  if (!(await isPmOrLead(ctx.tx, me, item))) throw forbidden()
  if (item.state !== 'active') throw invalidState()
  const links = await itemRepoLinks(ctx.tx, item.id)
  const link = links.find((l) => l.repoId === repoId)
  if (!link) throw notFound()
  if (input && link.scope !== 'change') throw invalidState('repo_not_planned')
  // Given for what the PM saw (security re-review L3; 1.79.1): the open merge requests the waiting entry showed, each at
  // the head it showed, must be exactly the repository's open ones now (the item's and its phases'), and the one it named
  // among them. Otherwise a push, another merge request or a merged one came since, and the PM decides again.
  const open = input ? ((await readinessByRepo(ctx.tx, item.id, new Date())).get(repoId)?.open ?? []) : []
  const mrId = input?.mrId ?? null
  const headSha = input?.headSha ?? null
  if (input && !sameOpen(input.open, open, mrId, headSha)) throw new HttpError(409, { error: 'invalid_state', reason: 'repo_changed' })
  await ctx.tx
    .update(workItemRepos)
    .set(
      input
        ? { proceedAt: new Date(), proceedBy: me.id, proceedReason: input.reason, proceedMrId: mrId, proceedHeadSha: headSha, proceedHeads: Object.fromEntries(open.map((o) => [o.mrId, o.headSha])) }
        : { proceedAt: null, proceedBy: null, proceedReason: null, proceedMrId: null, proceedHeadSha: null, proceedHeads: null },
    )
    .where(and(eq(workItemRepos.workItemId, item.id), eq(workItemRepos.repoId, repoId)))
  await recordEvent(ctx, {
    type: input ? 'work_item.repo_proceed' : 'work_item.repo_proceed_cleared',
    projectId: item.projectId,
    workItemId: item.id,
    taskId: null,
    reason: input?.reason ?? null,
    payload: { repoId, path: link.path, ...(input ? { mergeRequestId: mrId, headSha } : {}) },
  })
  // A phased item: a phase that waited for this repository may start now.
  ctx.jobs.push({ name: 'phase-sync', id: item.id })
}

/**
 * 1.79.0, the coordinator's merge request watch (Orca's PR watch: CI finished, a conflict, a merge): a merge request's
 * pipeline or health changed. A phase item's parent re-checks which phases may start (`phase-sync`). When other work
 * waits for this merge request and it conflicts, a person is asked (resolving writes to the branch, which only a person
 * grants). The red-pipeline side is `code-auto-fix` (followups.ts), which sends it back to the AI a bounded number of
 * times first.
 */
export async function afterMrChange(ctx: WorkCtx, mergeRequestId: string): Promise<void> {
  const [row] = await ctx.tx
    .select({ mr: mergeRequests, path: projectRepos.pathWithNamespace })
    .from(mergeRequests)
    .innerJoin(projectRepos, eq(projectRepos.id, mergeRequests.repoId))
    .where(eq(mergeRequests.id, mergeRequestId))
  if (!row?.mr.workItemId) return
  const [item] = await ctx.tx.select().from(workItems).where(eq(workItems.id, row.mr.workItemId))
  if (!item) return
  const mr = { id: row.mr.id, mrIid: row.mr.mrIid, url: row.mr.url, path: row.path }
  // A phase's item is done once its phase is (its merge request still open): the parent decides what starts next.
  if (item.parentId) {
    if (!ctx.jobs.some((j) => j.name === 'phase-sync' && j.id === item.parentId)) ctx.jobs.push({ name: 'phase-sync', id: item.parentId })
    if (row.mr.state !== 'opened' || !row.mr.hasConflicts) return
    // Does a planned phase wait for this phase's merge requests?
    const [mine] = await ctx.tx.select().from(workItemPhases).where(eq(workItemPhases.childItemId, item.id))
    if (!mine) return
    const [dependant] = await ctx.tx
      .select({ id: workItemPhases.id })
      .from(workItemPhases)
      .where(and(eq(workItemPhases.workItemId, item.parentId), eq(workItemPhases.state, 'planned'), sql`${mine.id} = any(${workItemPhases.dependsOn})`))
      .limit(1)
    const [parent] = await ctx.tx.select().from(workItems).where(eq(workItems.id, item.parentId))
    if (dependant && parent?.state === 'active') await askPersonAboutMr(ctx, parent, mr, 'conflict')
    return
  }
  if (item.state !== 'active') return
  const wait = await upstreamWait(ctx.tx, item, new Date())
  if (!wait) return
  await noteUpstreamWait(ctx, item, wait)
  if (wait.on.some((o) => o.repoId === row.mr.repoId && o.readiness === 'conflict')) await askPersonAboutMr(ctx, item, mr, 'conflict')
}
