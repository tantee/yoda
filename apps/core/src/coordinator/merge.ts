import { recordYodaBranchUpdate } from '../work/cleanup.js'
import { createHash } from 'node:crypto'
import type { CoordinatorMergeOrder, CoordinatorReleasePlan, MergeStep, ReleaseGroup } from '@yoda/shared'
import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import type { BranchUpdate } from '../code-hosts/host.js'
import { agentRuns, coordinatorLog, coordinatorReviews, coordinatorStates, mergeRequests, projectRepos, projects, releaseItems, releases, releaseTrains, tasks, workItems } from '../db/schema.js'
import { hostForRepo, repoRef, type CodeHostDeps } from '../code-hosts/connections.js'
import { sensitiveDefectIds } from '../defects/ai-view.js'
import { ownsBranch, withBranchUpdateLock } from '../streams/branch-update.js'
import { queueHealth } from '../streams/health.js'
import { recordEvent, runWork } from '../work/context.js'
import type { WorkItemRow } from '../work/engine.js'
import { codeReviewOf } from '../work/followups.js'
import { pastReleaseApprovals, phasesOf } from '../work/phases.js'
import { lockParent, log, mayAct, numbering, SYSTEM, type ActDeps } from './act.js'

/**
 * The phase coordinator, phase D: merge order and release (docs/design/phase-coordinator-proposal.md §4.5, §4.6, D2).
 * It works out a safe order for the phases' merge requests (dependencies, stacked branches, then fewer files), says
 * what each one waits for (an earlier phase, its code review, checks, conflicts, being behind its target, a migration
 * number another phase also uses), and keeps it on the panel. In an auto-assign project it updates a branch that is
 * behind from its target itself when nothing conflicts and nothing earlier is in the way (a merge commit on the host,
 * never a rebase or a force push); in a propose project it only says so. It proposes which phases go out in which
 * release and in what order, flags what blocks them, and drafts release notes. Merging, releasing and tagging stay
 * with people (D2): nothing here merges, adds to a release or tags.
 */

type Conn = Db | Tx
type PhaseRow = Awaited<ReturnType<typeof phasesOf>>[number]

export type MergeMr = {
  id: string
  iid: number
  url: string
  state: 'opened' | 'merged'
  pipeline: string
  sourceBranch: string
  targetBranch: string | null
  headSha: string | null
  behindBy: number | null
  hasConflicts: boolean
  changedFiles: string[]
  repoId: string
}
export type MergeInput = { phaseId: string; number: number; title: string; dependsOn: string[]; done: boolean; reviewOpen: boolean; mr: MergeMr | null }

/** A migration's number in a changed file (`drizzle/0076_x.sql`, `migrations/12_x.sql`). */
const MIGRATION = /(?:^|\/)(?:drizzle|migrations?)\/(\d{2,6})_[^/]+\.(?:sql|ts|js)$/
const migrationsOf = (files: string[]) => [...new Set(files.flatMap((f) => MIGRATION.exec(f)?.[1] ?? []))]

/**
 * The order (pure): merge requests that wait for no other first (a phase after the phases it depends on, a stacked
 * branch after the branch it is on), then fewer changed files, then the phase's number. Merged ones are not listed but
 * count as done. For each, what it still waits for; `ready` when nothing.
 */
export function planMergeOrder(input: MergeInput[]): MergeStep[] {
  const byId = new Map(input.map((p) => [p.phaseId, p]))
  const open = input.filter((p) => p.mr?.state === 'opened')
  const merged = input.filter((p) => p.mr?.state === 'merged')
  const bySource = new Map(open.map((p) => [p.mr!.sourceBranch, p]))
  const before = new Map<string, Set<string>>(open.map((p) => [p.phaseId, new Set<string>()]))
  for (const p of open) {
    for (const d of p.dependsOn) if (byId.get(d)?.mr?.state === 'opened') before.get(p.phaseId)!.add(d)
    const base = p.mr!.targetBranch ? bySource.get(p.mr!.targetBranch) : undefined
    if (base && base.phaseId !== p.phaseId) before.get(p.phaseId)!.add(base.phaseId)
  }
  const order: { p: MergeInput; tie: boolean }[] = []
  const left = new Set(open.map((p) => p.phaseId))
  while (left.size) {
    const free = open.filter((p) => left.has(p.phaseId) && [...before.get(p.phaseId)!].every((d) => !left.has(d)))
    // A cycle (should not happen): the rest by number.
    const pool = free.length ? free : open.filter((p) => left.has(p.phaseId))
    pool.sort((a, b) => a.mr!.changedFiles.length - b.mr!.changedFiles.length || a.number - b.number)
    const pick = pool[0]!
    order.push({ p: pick, tie: pool.length > 1 && pool[1]!.mr!.changedFiles.length !== pick.mr!.changedFiles.length })
    left.delete(pick.phaseId)
  }
  const taken = new Map<string, number>()
  for (const m of merged) for (const n of migrationsOf(m.mr!.changedFiles)) taken.set(n, m.number)
  return order.map(({ p, tie }, i) => {
    const mr = p.mr!
    const needs: MergeStep['needs'] = []
    const why = new Set<MergeStep['why'][number]>()
    for (const d of p.dependsOn) {
      const dep = byId.get(d)
      if (!dep || dep.mr?.state === 'merged' || (dep.done && !dep.mr)) continue
      needs.push({ code: 'after_phase', params: { phase: dep.number } })
      why.add('depends')
    }
    const base = mr.targetBranch ? bySource.get(mr.targetBranch) : undefined
    if (base && base.phaseId !== p.phaseId) {
      needs.push({ code: 'stacked_on', params: { phase: base.number } })
      why.add('stacked')
    }
    if (p.reviewOpen) needs.push({ code: 'review_open', params: {} })
    if (mr.pipeline === 'failed' || mr.pipeline === 'canceled') needs.push({ code: 'checks_failing', params: {} })
    else if (mr.pipeline === 'pending' || mr.pipeline === 'running') needs.push({ code: 'checks_running', params: {} })
    if (mr.hasConflicts) needs.push({ code: 'conflicts', params: {} })
    else if ((mr.behindBy ?? 0) > 0) needs.push({ code: 'behind', params: { by: mr.behindBy ?? 0 } })
    for (const n of migrationsOf(mr.changedFiles)) {
      const other = taken.get(n)
      if (other !== undefined) {
        needs.push({ code: 'migration_collision', params: { number: n, phase: other } })
        why.add('migration')
      } else taken.set(n, p.number)
    }
    if (tie) why.add('fewer_files')
    if (!needs.length) why.add('ready')
    return {
      phaseId: p.phaseId,
      phaseNumber: p.number,
      title: p.title,
      position: i + 1,
      mr: { id: mr.id, iid: mr.iid, url: mr.url, pipeline: (['none', 'pending', 'running', 'success', 'failed', 'canceled'].includes(mr.pipeline) ? mr.pipeline : 'none') as MergeStep['mr']['pipeline'], state: 'opened' },
      ready: !needs.length,
      needs,
      why: [...why],
    }
  })
}

// --- Facts ---------------------------------------------------------------------------------------------------

type Facts = { live: PhaseRow[]; numbers: Map<string, number>; inputs: MergeInput[]; children: Map<string, WorkItemRow> }

async function factsOf(db: Conn, itemId: string): Promise<Facts> {
  const rows = await phasesOf(db, itemId)
  const numbers = numbering(rows)
  const live = rows.filter((p) => p.state !== 'cancelled').sort((a, b) => a.position - b.position)
  const ids = live.map((p) => p.childItemId).filter((x): x is string => !!x)
  const kids = ids.length ? await db.select().from(workItems).where(inArray(workItems.id, ids)) : []
  const children = new Map(kids.map((c) => [c.id, c]))
  const mrs = ids.length
    ? await db
        .select()
        .from(mergeRequests)
        .where(and(inArray(mergeRequests.workItemId, ids), inArray(mergeRequests.state, ['opened', 'merged'])))
        .orderBy(desc(mergeRequests.updatedAt))
    : []
  // An independent review round still queued or running counts as an open review too.
  const reviewing = new Set(
    live.length
      ? (await db.select({ phaseId: coordinatorReviews.phaseId }).from(coordinatorReviews).where(and(inArray(coordinatorReviews.phaseId, live.map((p) => p.id)), inArray(coordinatorReviews.state, ['queued', 'running'])))).map((r) => r.phaseId)
      : [],
  )
  const inputs: MergeInput[] = []
  for (const p of live) {
    const child = p.childItemId ? children.get(p.childItemId) : undefined
    const m = mrs.find((x) => x.workItemId === p.childItemId && x.state === 'opened') ?? mrs.find((x) => x.workItemId === p.childItemId)
    const cr = child?.state === 'active' ? await codeReviewOf(db, child, { allowNoReview: true }) : 'no_code_task'
    inputs.push({
      phaseId: p.id,
      number: numbers.get(p.id) ?? 0,
      title: p.title,
      dependsOn: p.dependsOn,
      done: p.state === 'done',
      reviewOpen: (child?.state === 'active' && cr !== 'no_code_task') || reviewing.has(p.id),
      mr: m
        ? { id: m.id, iid: m.mrIid, url: m.url, state: m.state === 'merged' ? 'merged' : 'opened', pipeline: m.pipeline, sourceBranch: m.sourceBranch, targetBranch: m.targetBranch, headSha: m.headSha, behindBy: m.behindBy, hasConflicts: m.hasConflicts, changedFiles: m.changedFiles, repoId: m.repoId }
        : null,
    })
  }
  return { live, numbers, inputs, children }
}

/** The panel's merge order (null: fewer than one open phase merge request). */
export async function mergeOrderOf(db: Conn, item: WorkItemRow): Promise<CoordinatorMergeOrder | null> {
  const f = await factsOf(db, item.id)
  const steps = planMergeOrder(f.inputs)
  if (!steps.length) return null
  const [project] = await db.select({ autonomy: projects.autonomy }).from(projects).where(eq(projects.id, item.projectId))
  return { steps, updatesBranches: project?.autonomy === 'auto-assign' }
}

// --- Release plan --------------------------------------------------------------------------------------------

/** The release the work item is in (not released yet), with its train. */
async function releaseOf(db: Conn, workItemId: string): Promise<ReleaseGroup['release']> {
  const [r] = await db
    .select({ id: releases.id, version: releases.version, state: releases.state, train: releaseTrains.name })
    .from(releaseItems)
    .innerJoin(releases, eq(releases.id, releaseItems.releaseId))
    .leftJoin(releaseTrains, eq(releaseTrains.id, releases.trainId))
    .where(and(eq(releaseItems.workItemId, workItemId), ne(releases.state, 'released')))
    .orderBy(asc(releases.createdAt))
    .limit(1)
  return r ? { ...r, proposed: false, train: r.train ?? null } : null
}

/** The project's next release still being planned (the soonest to depart, then the oldest): what it proposes. */
async function nextRelease(db: Conn, projectId: string): Promise<ReleaseGroup['release']> {
  const [r] = await db
    .select({ id: releases.id, version: releases.version, state: releases.state, train: releaseTrains.name })
    .from(releases)
    .leftJoin(releaseTrains, eq(releaseTrains.id, releases.trainId))
    .where(and(eq(releases.projectId, projectId), eq(releases.state, 'planning')))
    .orderBy(sql`${releases.departure} asc nulls last`, asc(releases.createdAt))
    .limit(1)
  return r ? { ...r, proposed: true, train: r.train ?? null } : null
}

const firstLine = (r: unknown) => {
  const o = r as { text?: unknown; summary?: unknown } | null
  const t = typeof o?.summary === 'string' ? o.summary : typeof o?.text === 'string' ? o.text : ''
  return [...(t.split('\n').find((l) => l.trim()) ?? '').trim()].slice(0, 200).join('')
}

/**
 * Which phases go out in which release and in what order: the phases that ship with the work item in its release (or
 * the next one being planned), each phase that ships on its own behind its flag in its own. What blocks each, and draft
 * notes from the phases' results (plain text a person edits in the release). Null when no phase has code yet.
 */
export async function releasePlanOf(db: Conn, item: WorkItemRow, order: CoordinatorMergeOrder | null): Promise<CoordinatorReleasePlan | null> {
  const f = await factsOf(db, item.id)
  if (!f.inputs.some((p) => p.mr || p.done)) return null
  const pos = new Map((order?.steps ?? []).map((s) => [s.phaseId, s.position]))
  const at = (p: PhaseRow) => pos.get(p.id) ?? 1000 + (f.numbers.get(p.id) ?? 0)
  const input = new Map(f.inputs.map((x) => [x.phaseId, x]))
  const health = (p: PhaseRow): ReleaseGroup['blockers'] => {
    const x = input.get(p.id)
    const n = f.numbers.get(p.id) ?? null
    const out: ReleaseGroup['blockers'] = []
    if (x?.reviewOpen) out.push({ code: 'review_open', phaseNumber: n, params: {} })
    if (!x?.mr && !x?.done) out.push({ code: 'not_merged', phaseNumber: n, params: {} })
    if (x?.mr?.state === 'opened') {
      if (x.mr.pipeline === 'failed' || x.mr.pipeline === 'canceled') out.push({ code: 'checks', phaseNumber: n, params: {} })
      if (x.mr.hasConflicts) out.push({ code: 'conflicts', phaseNumber: n, params: {} })
      else if ((x.mr.behindBy ?? 0) > 0) out.push({ code: 'behind', phaseNumber: n, params: { by: x.mr.behindBy ?? 0 } })
    }
    return out
  }
  const phaseOf = (p: PhaseRow) => ({ id: p.id, number: f.numbers.get(p.id) ?? 0, title: p.title, flag: p.shipsSeparately ? p.featureFlag : null })
  const groups: ReleaseGroup[] = []
  const shared = f.live.filter((p) => !p.shipsSeparately).sort((a, b) => at(a) - at(b))
  if (shared.length) {
    const release = (await releaseOf(db, item.id)) ?? (await nextRelease(db, item.projectId))
    const blockers = shared.flatMap(health)
    if (!(await pastReleaseApprovals(db, item))) blockers.unshift({ code: 'approvals', phaseNumber: null, params: {} })
    if (!release) blockers.push({ code: 'no_release', phaseNumber: null, params: {} })
    groups.push({ kind: 'with_item', phases: shared.map(phaseOf), release, blockers })
  }
  for (const p of f.live.filter((x) => x.shipsSeparately).sort((a, b) => at(a) - at(b))) {
    const child = p.childItemId ? f.children.get(p.childItemId) : undefined
    const release = (child ? await releaseOf(db, child.id) : null) ?? (await nextRelease(db, item.projectId))
    const blockers = health(p)
    if (child && !(await pastReleaseApprovals(db, child))) blockers.unshift({ code: 'approvals', phaseNumber: f.numbers.get(p.id) ?? null, params: {} })
    // Code it builds on must be out first (it would ship early, or the flag would switch on half a feature).
    for (const d of p.dependsOn) {
      const dep = f.live.find((x) => x.id === d)
      if (dep && dep.state !== 'done') blockers.push({ code: 'flag_depends', phaseNumber: f.numbers.get(p.id) ?? null, params: { phase: f.numbers.get(d) ?? 0 } })
    }
    if (!release) blockers.push({ code: 'no_release', phaseNumber: f.numbers.get(p.id) ?? null, params: {} })
    groups.push({ kind: 'alone', phases: [phaseOf(p)], release, blockers })
  }
  // Draft notes from what each phase delivered: its title and its code's own summary (text from a runner: plain text).
  const lines: { th: string; en: string }[] = []
  // A sensitive phase item's result stays off the parent's panel (it may say what the report is about).
  const hidden = await sensitiveDefectIds(db, f.live.flatMap((p) => (p.childItemId ? [p.childItemId] : [])))
  for (const g of groups) {
    for (const ph of g.phases) {
      const p = f.live.find((x) => x.id === ph.id)!
      const [last] = p.childItemId && !hidden.has(p.childItemId)
        ? await db.select({ result: tasks.result }).from(tasks).where(and(eq(tasks.workItemId, p.childItemId), eq(tasks.state, 'accepted'), eq(tasks.executor, 'ai'))).orderBy(desc(tasks.updatedAt)).limit(1)
        : []
      const said = last ? firstLine(last.result) : ''
      lines.push({
        th: `- เฟส ${ph.number}: ${ph.title}${ph.flag ? ` (เปิดด้วย flag \`${ph.flag}\`)` : ''}${said ? ` — ${said}` : ''}`,
        en: `- Phase ${ph.number}: ${ph.title}${ph.flag ? ` (behind flag \`${ph.flag}\`)` : ''}${said ? ` — ${said}` : ''}`,
      })
    }
  }
  const title = item.title.slice(0, 200)
  return {
    groups,
    notes: {
      th: [`${title}`, '', ...lines.map((l) => l.th)].join('\n'),
      en: [`${title}`, '', ...lines.map((l) => l.en)].join('\n'),
    },
  }
}

const keyOf = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 32)

/**
 * After the coordinator's look (when it may act): the merge order and the release plan are logged when they change,
 * and in an auto-assign project a branch that is only behind its target is updated (once per head). Returns how many
 * branches it updated.
 */
export async function mergeTick(deps: ActDeps, item: WorkItemRow, now: Date): Promise<number> {
  const order = await mergeOrderOf(deps.db, item)
  const plan = await releasePlanOf(deps.db, item, order)
  const orderKey = order ? keyOf(order.steps.map((s) => [s.phaseNumber, s.ready, s.needs.map((n) => n.code)])) : null
  const planKey = plan ? keyOf(plan.groups.map((g) => [g.kind, g.phases.map((p) => p.number), g.release?.id ?? null, g.blockers.map((b) => [b.code, b.phaseNumber])])) : null
  const acts = await runWork(deps, SYSTEM, async (ctx) => {
    const locked = await lockParent(ctx.tx, item.id)
    if (!(await mayAct(ctx.tx, locked))) return false
    const [state] = await ctx.tx.select().from(coordinatorStates).where(eq(coordinatorStates.workItemId, item.id)).for('update')
    if (!state) return false
    if (order && orderKey !== state.mergeOrderKey) {
      await log(ctx, item, { kind: 'watch', code: 'merge_order', phaseId: null, params: { order: order.steps.map((s) => s.phaseNumber).join(','), ready: order.steps.filter((s) => s.ready).length, waiting: order.steps.filter((s) => !s.ready).length, behind: order.steps.filter((s) => s.needs.some((n) => n.code === 'behind')).length } })
    }
    if (plan && planKey !== state.releasePlanKey) {
      await log(ctx, item, { kind: 'watch', code: 'release_plan', phaseId: null, params: { groups: plan.groups.length, blockers: plan.groups.reduce((n, g) => n + g.blockers.length, 0) } })
    }
    if (orderKey !== state.mergeOrderKey || planKey !== state.releasePlanKey) {
      await ctx.tx.update(coordinatorStates).set({ mergeOrderKey: orderKey, releasePlanKey: planKey, lastChangeAt: now }).where(eq(coordinatorStates.workItemId, item.id))
    }
    return true
  })
  if (!acts || !order?.updatesBranches) return 0
  // ทำเอง in an auto-assign project (proposal §7): update from the target only when being behind is all that stands in
  // the way (no open person or AI review, no checks running or failing, no conflict or migration clash, nothing
  // earlier), no run is working on the phase, and the branch is the one Yoda made for the phase.
  const stillActs = () => runWork(deps, SYSTEM, async (ctx) => mayAct(ctx.tx, await lockParent(ctx.tx, item.id)))
  const f = await factsOf(deps.db, item.id)
  let n = 0
  for (const s of order.steps) {
    if (s.needs.length !== 1 || s.needs[0]!.code !== 'behind') continue
    const childId = f.live.find((p) => p.id === s.phaseId)?.childItemId ?? null
    const mr = f.inputs.find((x) => x.phaseId === s.phaseId)?.mr
    if (!childId || !mr || mr.state !== 'opened' || !mr.targetBranch) continue
    if (await runningOn(deps.db, childId)) continue
    if (!(await ownsBranch(deps.db as Db, { id: mr.id, workItemId: childId, repoId: mr.repoId, sourceBranch: mr.sourceBranch }))) continue
    const [repo] = await deps.db.select().from(projectRepos).where(eq(projectRepos.id, mr.repoId))
    if (!repo) continue
    const host = await hostForRepo({ ...deps, gitlab: (deps as Partial<CodeHostDeps>).gitlab ?? null } as CodeHostDeps, repo).catch(() => null)
    if (!host?.updateChangeRequestBranch) continue
    const update = host.updateChangeRequestBranch.bind(host)
    const target = mr.targetBranch
    // One update of a merge request at a time, across instances: the "already done" check and the update together.
    const r = await withBranchUpdateLock(deps.db as Db, mr.id, async (): Promise<number | 'stop' | null> => {
      const [done] = await deps.db
        .select({ id: coordinatorLog.id })
        .from(coordinatorLog)
        .where(and(eq(coordinatorLog.workItemId, item.id), eq(coordinatorLog.code, 'acted'), sql`${coordinatorLog.params}->>'action' = 'update_branch'`, sql`${coordinatorLog.params}->>'mergeRequestId' = ${mr.id}`, sql`${coordinatorLog.params}->>'head' = ${mr.headSha ?? ''}`))
        .limit(1)
      if (done) return null
      // Paused or switched off since the look: nothing more, and nothing reaches the host.
      if (!(await stillActs())) return 'stop'
      let out: BranchUpdate = { updated: false, conflicts: false }
      let error: string | null = null
      try {
        out = await update(repoRef(repo), mr.iid, { sourceBranch: mr.sourceBranch, targetBranch: target, headSha: mr.headSha })
      } catch (err) {
        error = err instanceof Error ? err.message.slice(0, 100) : 'unavailable'
      }
      // 1.110.0: the merge commit is Yoda's: a recorded branch Yoda made follows it (work/cleanup.ts).
      if (out.updated) await recordYodaBranchUpdate(deps, repo, { workItemId: childId, branch: mr.sourceBranch, before: mr.headSha, after: out.sha })
      // The host was called: always recorded, even when a pause or the kill switch came meanwhile.
      return runWork(deps, SYSTEM, async (ctx) => {
        await lockParent(ctx.tx, item.id)
        if (out.conflicts) await ctx.tx.update(mergeRequests).set({ hasConflicts: true, healthCheckedAt: sql`now()` }).where(eq(mergeRequests.id, mr.id))
        await log(ctx, item, { kind: 'auto', code: 'acted', phaseId: s.phaseId, level: out.updated ? 'info' : 'warning', params: { action: 'update_branch', mergeRequestId: mr.id, head: mr.headSha ?? '', mr: mr.iid, updated: out.updated, conflicts: out.conflicts, moved: !!out.moved, phase: s.phaseNumber } })
        await recordEvent(ctx, {
          type: out.updated ? 'code.branch_updated' : 'code.branch_update_failed',
          projectId: item.projectId,
          workItemId: childId,
          taskId: null,
          payload: { mergeRequestId: mr.id, repoId: repo.id, path: repo.pathWithNamespace, mrIid: mr.iid, targetBranch: target, conflicts: out.conflicts, ...(out.moved ? { moved: true } : {}), by: 'coordinator', ...(error ? { error } : {}) },
        })
        queueHealth(ctx, [mr.id])
        return out.updated ? 1 : 0
      })
    })
    if (r === 'stop') break
    if (typeof r === 'number') n += r
  }
  return n
}

/** A run is working on the item now (its branch must not move under it). */
async function runningOn(db: Conn, itemId: string): Promise<boolean> {
  const [r] = await db
    .select({ id: agentRuns.id })
    .from(agentRuns)
    .innerJoin(tasks, eq(tasks.id, agentRuns.taskId))
    .where(and(eq(tasks.workItemId, itemId), inArray(agentRuns.state, ['running', 'parked'])))
    .limit(1)
  return !!r
}
