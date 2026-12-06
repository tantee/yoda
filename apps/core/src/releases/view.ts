import {
  type ChangeKind,
  type Me,
  type MrHealth,
  type Release,
  type ReleaseItem,
  type ReleaseItemStatus,
  type ReleaseView,
  bumpVersion,
  compareSemver,
  suggestBump,
} from '@yoda/shared'
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import { shipsWithParent } from '../work/phases.js'
import { notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { events, mergeRequests, people, projectRepos, projects, releaseItems, releaseTrains, releases, streams, workItems, workflowTemplates } from '../db/schema.js'
import { healthOf } from '../streams/health.js'
import { type GateFacts, mergeGate } from './gate.js'
import { blockingDefectCount } from '../test-env/defects.js'
import { definitionOf, isPmOrAdmin, memberRoles } from '../work/engine.js'
import { canSeeProject } from '../work/queries.js'

type Conn = Db | Tx
type ReleaseRow = typeof releases.$inferSelect
type ItemRow = typeof workItems.$inferSelect

/** D7: what a request type counts as for the version bump and the changelog. */
/** An item's kind for the version and the changelog: its request type, else what its workflow template is for. */
export function changeKind(requestType: string | null, templateKey: string | null = null): ChangeKind {
  if (requestType === 'feature' || requestType === 'change') return 'feature'
  if (requestType === 'bug' || requestType === 'incident' || requestType === 'small-change') return 'fix'
  if (requestType) return 'other'
  if (templateKey === 'new-feature' || templateKey === 'software-change') return 'feature'
  if (templateKey === 'bug-fix' || templateKey === 'defect' || templateKey === 'incident' || templateKey === 'quick-change') return 'fix'
  return 'other'
}

export function toRelease(r: ReleaseRow, itemCount: number): Release {
  return {
    id: r.id,
    projectId: r.projectId,
    version: r.version,
    name: r.name,
    targetDate: r.targetDate,
    state: r.state as Release['state'],
    branch: r.branch,
    changelogTh: r.changelogTh,
    changelogEn: r.changelogEn,
    tags: r.tags.map((t) => ({ repoId: t.repoId, repoPath: t.repoPath, tag: t.tag, url: t.url, byHand: t.byHand })),
    merge: {
      state: r.merge.state,
      order: r.merge.order,
      done: r.merge.done,
      stoppedAt: r.merge.stoppedAt,
      reason: r.merge.reason,
      by: r.merge.by,
      confirmedAt: r.merge.confirmedAt ?? null,
      expiresAt: r.merge.expiresAt ?? null,
    },
    itemCount,
    trainId: r.trainId,
    departure: r.departure?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    releasedAt: r.releasedAt?.toISOString() ?? null,
  }
}

export async function listReleases(db: Conn, me: Me, projectId: string): Promise<Release[]> {
  if (!me.isStaff || !(await canSeeProject(db, me, projectId))) throw notFound()
  const rows = await db
    .select({ r: releases, n: sql<number>`(select count(*)::int from ${releaseItems} ri where ri.release_id = ${releases.id})` })
    .from(releases)
    .where(eq(releases.projectId, projectId))
    .orderBy(desc(releases.createdAt))
  return rows.map((x) => toRelease(x.r, x.n)).sort((a, b) => (a.state === 'released') === (b.state === 'released') ? compareSemver(b.version, a.version) : a.state === 'released' ? 1 : -1)
}

/** The newest released version of the project (the base of the next one), or null. */
export async function previousVersion(db: Conn, projectId: string, except?: string): Promise<string | null> {
  const rows = await db.select({ id: releases.id, version: releases.version }).from(releases).where(and(eq(releases.projectId, projectId), eq(releases.state, 'released')))
  const vs = rows.filter((r) => r.id !== except).map((r) => r.version).sort(compareSemver)
  return vs.at(-1) ?? null
}

export type ItemFacts = {
  item: ItemRow
  streamName: string | null
  /** The item's workflow template key (`bug-fix`, `new-feature`…), for its kind when it has no request type. */
  templateKey: string | null
  link: typeof releaseItems.$inferSelect
  mrs: (typeof mergeRequests.$inferSelect & { repoPath: string; health: MrHealth })[]
  stepName: string | null
  /** The item is past its release approvals (or finished). */
  approved: boolean
  blockingDefects: number
  /** The merge gate (gate.ts): what is missing before Yoda may merge, who approved, who implemented. */
  gate: GateFacts
  /** The item's workflow policy tags (production, patient-data, access, clinical). */
  policyTags: string[]
}

/** Everything the statuses and the merge run read about a release's items. */
export async function itemFacts(db: Conn, releaseId: string): Promise<ItemFacts[]> {
  const rows = await db
    .select({ link: releaseItems, item: workItems, streamName: streams.nameTh, templateKey: workflowTemplates.key })
    .from(releaseItems)
    .innerJoin(workItems, eq(workItems.id, releaseItems.workItemId))
    .leftJoin(streams, eq(streams.id, workItems.streamId))
    .leftJoin(workflowTemplates, eq(workflowTemplates.id, workItems.templateId))
    .where(eq(releaseItems.releaseId, releaseId))
    .orderBy(asc(workItems.createdAt), asc(workItems.id))
  if (!rows.length) return []
  const ids = rows.map((r) => r.item.id)
  const mrs = await db
    .select({ mr: mergeRequests, repoPath: projectRepos.pathWithNamespace })
    .from(mergeRequests)
    .innerJoin(projectRepos, eq(projectRepos.id, mergeRequests.repoId))
    .where(inArray(mergeRequests.workItemId, ids))
    .orderBy(asc(projectRepos.pathWithNamespace), asc(mergeRequests.mrIid))
  const health = await healthOf(db, mrs.map((m) => m.mr))
  // Development phases: a phase that ships with its work item is approved only once that item is.
  const withParent = await shipsWithParent(db, ids)
  const out: ItemFacts[] = []
  for (const r of rows) {
    const def = await definitionOf(db as Tx, r.item)
    const idx = (key: string | null) => def.steps.findIndex((s) => s.key === key)
    const codeIdx = def.steps.findIndex((s) => s.tasks.some((t) => t.capability === 'code-change'))
    const last = def.steps.length - 1
    // Release approvals: approvals after the code step, before the closing step (QC's approve-release and the like).
    let lastApproval = -1
    def.steps.forEach((s, i) => {
      if (i > codeIdx && i < last && s.tasks.some((t) => t.type === 'approval' && t.role !== 'REQUESTER')) lastApproval = i
    })
    const cur = idx(r.item.currentStepKey)
    const ownApproved = r.item.state === 'done' || (cur >= 0 && cur > lastApproval && cur > codeIdx)
    const approved = ownApproved && (withParent.get(r.item.id)?.parentApproved ?? true)
    const step = cur >= 0 ? def.steps[cur] : null
    const itemMrs = mrs.filter((m) => m.mr.workItemId === r.item.id)
    const openMrs = itemMrs.filter((m) => m.mr.state === 'opened').map((m) => ({ id: m.mr.id, headSha: m.mr.headSha }))
    const gate: GateFacts = r.item.state === 'active' && openMrs.length ? await mergeGate(db, r.item, def, openMrs) : { gap: null, approvers: [], implementers: [] }
    out.push({
      item: r.item,
      streamName: r.streamName,
      templateKey: r.templateKey,
      link: r.link,
      mrs: itemMrs.map((m) => ({ ...m.mr, repoPath: m.repoPath, health: health.get(m.mr.id)! })),
      stepName: step ? step.name.th : null,
      approved,
      blockingDefects: r.item.state === 'active' ? await blockingDefectCount(db as Tx, r.item.id) : 0,
      gate,
      policyTags: [...def.policyTags],
    })
  }
  return out
}

/** §4.4: where an item stands for this release, and why (a code the portal words). */
export function itemStatus(f: ItemFacts): { status: ReleaseItemStatus; reason: string } {
  if (f.link.heldReason) return { status: 'held', reason: 'held' }
  if (f.item.state === 'cancelled') return { status: 'blocked', reason: 'cancelled' }
  const live = f.mrs.filter((m) => m.state !== 'closed')
  const open = live.filter((m) => m.state === 'opened')
  if (live.length && !open.length) return f.approved ? { status: 'released_ready', reason: 'approved' } : { status: 'merged', reason: 'awaiting_approval' }
  if (!live.length) return f.item.state === 'done' ? { status: 'released_ready', reason: 'approved' } : { status: 'pending', reason: 'no_mr' }
  if (f.blockingDefects > 0) return { status: 'blocked', reason: 'blocking_defects' }
  if (open.some((m) => m.health.conflicts)) return { status: 'blocked', reason: 'conflicts' }
  if (open.some((m) => m.pipeline === 'failed' || m.pipeline === 'canceled')) return { status: 'blocked', reason: 'pipeline_failed' }
  if (open.some((m) => m.draft)) return { status: 'blocked', reason: 'draft' }
  if (open.some((m) => m.pipeline === 'running' || m.pipeline === 'pending')) return { status: 'pending', reason: 'pipeline_running' }
  // Reviews and approvals up to the code, by independent people, of these commits (gate.ts).
  if (f.gate.gap) return { status: 'pending', reason: f.gate.gap }
  return { status: 'ready_to_merge', reason: 'ready' }
}

/**
 * D6: Yoda's suggested merge order, deterministic, each with why: fixes before features, changes that overlap no other
 * open change before overlapping ones, smaller changes (fewer files) first, breaking changes last, then the older item.
 */
export function suggestOrder(facts: ItemFacts[]): { workItemId: string; why: string[] }[] {
  const ready = facts.filter((f) => itemStatus(f).status === 'ready_to_merge')
  const ids = new Set(ready.map((f) => f.item.id))
  const rank = (f: ItemFacts) => {
    const open = f.mrs.filter((m) => m.state === 'opened')
    // Overlap with another item of this release that is also waiting to merge: merge the overlapping ones later.
    const overlap = open.some((m) => m.health.overlaps.some((o) => o.workItemId && ids.has(o.workItemId)))
    const files = open.reduce((n, m) => n + m.changedFiles.length, 0)
    const kind = changeKind(f.item.requestType, f.templateKey)
    const behind = open.some((m) => (m.health.behindBy ?? 0) > 0)
    return { breaking: f.item.breaking, overlap, files, kind, behind, flag: !!f.item.featureFlag }
  }
  const ranked = ready.map((f) => ({ f, k: rank(f) }))
  ranked.sort(
    (a, b) =>
      Number(a.k.breaking) - Number(b.k.breaking) ||
      Number(a.k.kind !== 'fix') - Number(b.k.kind !== 'fix') ||
      Number(a.k.overlap) - Number(b.k.overlap) ||
      a.k.files - b.k.files ||
      a.f.item.createdAt.getTime() - b.f.item.createdAt.getTime() ||
      a.f.item.id.localeCompare(b.f.item.id),
  )
  return ranked.map(({ f, k }) => ({
    workItemId: f.item.id,
    why: [
      k.breaking ? 'breaking_last' : null,
      k.kind === 'fix' ? 'fix_first' : null,
      k.overlap ? 'overlaps' : 'no_overlap',
      `files:${k.files}`,
      k.behind ? 'behind' : null,
      k.flag ? 'behind_flag' : null,
    ].filter((x): x is string => !!x),
  }))
}

/** The plan and tag rights: the PM or an admin plans and tags; a stream lead plans the release items of their streams. */
export async function releaseRights(db: Conn, me: Me, release: ReleaseRow, facts: ItemFacts[]): Promise<{ plan: boolean; tag: boolean; leadOf: Set<string> }> {
  const pm = await isPmOrAdmin(db, me, release.projectId)
  const leadOf = new Set<string>()
  if (!pm && (await memberRoles(db, release.projectId, me.id)) !== null) {
    const mine = await db.select({ id: streams.id }).from(streams).where(and(eq(streams.projectId, release.projectId), eq(streams.leadId, me.id)))
    for (const s of mine) leadOf.add(s.id)
  }
  const plan = pm || facts.some((f) => f.item.streamId && leadOf.has(f.item.streamId))
  return { plan, tag: pm, leadOf }
}

export async function releaseView(db: Conn, me: Me, id: string): Promise<ReleaseView> {
  const [r] = await db.select().from(releases).where(eq(releases.id, id))
  if (!r || !me.isStaff || !(await canSeeProject(db, me, r.projectId))) throw notFound()
  const [project] = await db.select({ releaseBranches: projects.releaseBranches }).from(projects).where(eq(projects.id, r.projectId))
  const facts = await itemFacts(db, id)
  const fromIds = [...new Set(facts.map((f) => f.link.carriedFrom).filter((x): x is string => !!x))]
  const carriedVersions = new Map(fromIds.length ? (await db.select({ id: releases.id, version: releases.version }).from(releases).where(inArray(releases.id, fromIds))).map((x) => [x.id, x.version]) : [])
  const items: ReleaseItem[] = facts.map((f) => {
    const s = itemStatus(f)
    return {
      workItemId: f.item.id,
      title: f.item.title,
      streamId: f.item.streamId,
      streamName: f.streamName,
      kind: changeKind(f.item.requestType, f.templateKey),
      breaking: f.item.breaking,
      featureFlag: f.item.featureFlag,
      state: f.item.state,
      stepName: f.stepName,
      status: s.status,
      gate: f.gate.gap,
      reason: s.reason,
      heldReason: f.link.heldReason,
      position: f.link.position,
      manual: f.link.manual,
      carriedFrom: f.link.carriedFrom ? { id: f.link.carriedFrom, version: carriedVersions.get(f.link.carriedFrom) ?? '' } : null,
      mrs: f.mrs.map((m) => ({
        id: m.id,
        repoId: m.repoId,
        repoPath: m.repoPath,
        mrIid: m.mrIid,
        url: m.url,
        state: m.state,
        pipeline: m.pipeline,
        draft: m.draft,
        headSha: m.headSha,
        health: m.health,
        files: m.changedFiles.length,
      })),
    }
  })
  const previous = await previousVersion(db, r.projectId, r.id)
  const bump = suggestBump(items.filter((i) => i.status !== 'held').map((i) => ({ kind: i.kind, breaking: i.breaking })))
  const rights = await releaseRights(db, me, r, facts)
  const audit = await db
    .select({ e: events, actorName: people.displayName })
    .from(events)
    .leftJoin(people, eq(people.id, events.actorId))
    .where(and(eq(events.projectId, r.projectId), sql`${events.type} like 'release.%'`, sql`${events.payload}->>'releaseId' = ${id}`))
    .orderBy(desc(events.seq))
    .limit(200)
  return {
    release: toRelease(r, items.length),
    items,
    suggestion: { order: suggestOrder(facts), version: bumpVersion(previous, bump), bump, previous },
    heldFlags: items.filter((i) => i.status === 'held' && i.featureFlag).map((i) => ({ workItemId: i.workItemId, flag: i.featureFlag! })),
    audit: audit.map(({ e, actorName }) => ({
      id: e.id,
      type: e.type,
      at: e.createdAt.toISOString(),
      actorName: actorName ?? null,
      workItemId: e.workItemId,
      payload: (e.payload ?? {}) as Record<string, unknown>,
    })),
    can: { plan: rights.plan && r.state !== 'released', tag: rights.tag && r.state !== 'released' },
    tagBlocked: tagBlocked(r, items),
    releaseBranches: project?.releaseBranches ?? false,
    train: r.trainId ? ((await db.select({ id: releaseTrains.id, name: releaseTrains.name }).from(releaseTrains).where(eq(releaseTrains.id, r.trainId)))[0] ?? null) : null,
  }
}

/** Why the release cannot be tagged yet, or null. */
export function tagBlocked(r: ReleaseRow, items: Pick<ReleaseItem, 'status'>[]): string | null {
  if (r.state === 'released') return 'released'
  if (r.merge.state === 'running' || r.merge.state === 'waiting') return 'merge_running'
  const live = items.filter((i) => i.status !== 'held')
  if (!live.length) return 'no_items'
  if (live.some((i) => i.status !== 'released_ready')) return 'items_not_ready'
  return null
}
