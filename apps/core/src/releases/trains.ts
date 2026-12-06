import { type Me, type ReleaseTrain, type ReleaseTrainInput, type ReleaseTrainPatch, bumpVersion, compareSemver, nextDeparture } from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNotNull, lt, ne, sql } from 'drizzle-orm'
import { shipsWithParent } from '../work/phases.js'
import { HttpError, forbidden, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { mergeRequests, releaseItems, releaseTrains, releases, streams, workItems } from '../db/schema.js'
import { notify, projectPms } from '../notifications/service.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { isPmOrAdmin, isPmOrLead } from '../work/engine.js'
import { canSeeProject } from '../work/queries.js'
import { itemFacts, itemStatus } from './view.js'

/**
 * Large projects phase D: release trains. A project (or one of its streams) departs on a schedule. `leadDays` before
 * each departure the tick (job `release-train-tick`, every 15 minutes) opens the train's release for it: the items of
 * the train's scope that are ready (ready to merge, or merged and waiting for the release), plus what the train's
 * earlier releases held or did not merge (carried over, `release.item_carried_over`). The PM and the stream lead are
 * told when it opens and when it departs. People still confirm every merge and the tag (D6): the train only plans.
 */

type Conn = Db | Tx
type TrainRow = typeof releaseTrains.$inferSelect

const SYSTEM = { id: null, kind: 'system' as const }
const DAY_MS = 86400_000

async function mayManage(db: Conn, me: Me, projectId: string, streamId: string | null): Promise<boolean> {
  if (!me.isStaff) return false
  if (await isPmOrAdmin(db, me, projectId)) return true
  // A stream lead manages their stream's train.
  return !!streamId && (await isPmOrLead(db, me, { projectId, streamId }))
}

function toTrain(t: TrainRow, streamName: string | null, open: { id: string; version: string; itemCount: number } | null): ReleaseTrain {
  return {
    id: t.id,
    projectId: t.projectId,
    streamId: t.streamId,
    streamName,
    name: t.name,
    cadence: t.cadence as ReleaseTrain['cadence'],
    day: t.day,
    time: t.time,
    leadDays: t.leadDays,
    active: t.active,
    nextDeparture: t.active ? (t.nextDeparture?.toISOString() ?? null) : null,
    openRelease: open,
    createdAt: t.createdAt.toISOString(),
  }
}

export async function listTrains(db: Conn, me: Me, projectId: string): Promise<ReleaseTrain[]> {
  if (!me.isStaff || !(await canSeeProject(db, me, projectId))) throw notFound()
  const rows = await db
    .select({ t: releaseTrains, streamName: streams.nameTh })
    .from(releaseTrains)
    .leftJoin(streams, eq(streams.id, releaseTrains.streamId))
    .where(eq(releaseTrains.projectId, projectId))
    .orderBy(asc(releaseTrains.createdAt))
  if (!rows.length) return []
  const open = await db
    .select({ id: releases.id, trainId: releases.trainId, version: releases.version, n: sql<number>`(select count(*)::int from ${releaseItems} ri where ri.release_id = ${releases.id})` })
    .from(releases)
    .where(and(inArray(releases.trainId, rows.map((r) => r.t.id)), ne(releases.state, 'released')))
    .orderBy(sql`${releases.departure} desc nulls last`)
  return rows.map(({ t, streamName }) => {
    const o = open.find((x) => x.trainId === t.id)
    return toTrain(t, streamName, o ? { id: o.id, version: o.version, itemCount: o.n } : null)
  })
}

export async function getTrain(db: Conn, me: Me, id: string): Promise<ReleaseTrain> {
  const [t] = await db.select({ projectId: releaseTrains.projectId }).from(releaseTrains).where(eq(releaseTrains.id, id))
  if (!t) throw notFound()
  const found = (await listTrains(db, me, t.projectId)).find((x) => x.id === id)
  if (!found) throw notFound()
  return found
}

export async function createTrain(ctx: WorkCtx, me: Me, projectId: string, input: ReleaseTrainInput, now = new Date()): Promise<string> {
  const { tx } = ctx
  if (!me.isStaff || !(await canSeeProject(tx, me, projectId))) throw notFound()
  if (input.streamId) {
    const [s] = await tx.select({ projectId: streams.projectId }).from(streams).where(eq(streams.id, input.streamId))
    if (!s || s.projectId !== projectId) throw new HttpError(422, { error: 'bad_request', reason: 'not_in_project' })
  }
  if (!(await mayManage(tx, me, projectId, input.streamId))) throw forbidden()
  const next = input.active ? nextDeparture(input, now, now) : null
  const [row] = await tx
    .insert(releaseTrains)
    .values({ projectId, streamId: input.streamId, name: input.name, cadence: input.cadence, day: input.day, time: input.time, leadDays: input.leadDays, active: input.active, nextDeparture: next, createdBy: me.id, createdAt: now })
    .returning()
  await recordEvent(ctx, { type: 'release.train_created', projectId, workItemId: null, taskId: null, payload: { trainId: row!.id, name: input.name, cadence: input.cadence, day: input.day, time: input.time, leadDays: input.leadDays, streamId: input.streamId } })
  return row!.id
}

export async function patchTrain(ctx: WorkCtx, me: Me, id: string, patch: ReleaseTrainPatch, now = new Date()): Promise<void> {
  const { tx } = ctx
  const [t] = await tx.select().from(releaseTrains).where(eq(releaseTrains.id, id)).for('update')
  if (!t || !me.isStaff || !(await canSeeProject(tx, me, t.projectId))) throw notFound()
  if (!(await mayManage(tx, me, t.projectId, t.streamId))) throw forbidden()
  const merged = { cadence: patch.cadence ?? (t.cadence as ReleaseTrain['cadence']), day: patch.day ?? t.day, time: patch.time ?? t.time }
  if (merged.cadence !== 'monthly' && merged.day > 7) throw new HttpError(422, { error: 'bad_request', reason: 'weekday' })
  const active = patch.active ?? t.active
  const schedule = patch.cadence !== undefined || patch.day !== undefined || patch.time !== undefined || (patch.active === true && !t.active)
  const next = !active ? null : schedule || !t.nextDeparture ? nextDeparture(merged, now, t.createdAt) : t.nextDeparture
  await tx
    .update(releaseTrains)
    .set({ ...patch, nextDeparture: next, updatedAt: sql`now()` })
    .where(eq(releaseTrains.id, id))
  await recordEvent(ctx, { type: 'release.train_updated', projectId: t.projectId, workItemId: null, taskId: null, payload: { trainId: id, changes: Object.keys(patch), ...patch, nextDeparture: next?.toISOString() ?? null } })
}

/* ------------------------------------------------------------------ the tick */

/**
 * Job `release-train-tick` (every 15 minutes): for each active train, opens the release of its next departure once
 * inside the lead time, and on departure tells people and moves to the next departure. Each train in its own
 * transaction, so one failing train never stops the others. Returns what it did, for the log and the tests.
 */
export async function runTrainTick(deps: WorkDeps, now = new Date()): Promise<{ opened: string[]; departed: string[] }> {
  const due = await deps.db
    .select()
    .from(releaseTrains)
    .where(and(eq(releaseTrains.active, true), isNotNull(releaseTrains.nextDeparture), lt(sql`${releaseTrains.nextDeparture} - make_interval(days => ${releaseTrains.leadDays})`, sql`${now.toISOString()}::timestamptz`)))
  const opened: string[] = []
  const departed: string[] = []
  for (const t0 of due) {
    try {
      await runWork(deps, SYSTEM, async (ctx) => {
        const [t] = await ctx.tx.select().from(releaseTrains).where(eq(releaseTrains.id, t0.id)).for('update')
        if (!t?.active || !t.nextDeparture) return
        const departure = t.nextDeparture
        if (t.openedFor?.getTime() !== departure.getTime() && now.getTime() >= departure.getTime() - t.leadDays * DAY_MS) {
          opened.push(await openTrainRelease(ctx, t, departure))
          await ctx.tx.update(releaseTrains).set({ openedFor: departure, updatedAt: sql`now()` }).where(eq(releaseTrains.id, t.id))
        } else if (t.openedFor?.getTime() === departure.getTime()) {
          // An earlier release of the train went out meanwhile: what it held joins the open one.
          const [open] = await ctx.tx.select().from(releases).where(and(eq(releases.trainId, t.id), eq(releases.departure, departure), ne(releases.state, 'released')))
          if (open) await carryOver(ctx, t, open, true)
        }
        if (now.getTime() >= departure.getTime()) {
          const next = nextDeparture({ cadence: t.cadence as ReleaseTrain['cadence'], day: t.day, time: t.time }, now, t.createdAt)
          await ctx.tx.update(releaseTrains).set({ nextDeparture: next, updatedAt: sql`now()` }).where(eq(releaseTrains.id, t.id))
          const [r] = await ctx.tx.select().from(releases).where(and(eq(releases.trainId, t.id), eq(releases.departure, departure)))
          await recordEvent(ctx, { type: 'release.train_departing', projectId: t.projectId, workItemId: null, taskId: null, payload: { trainId: t.id, releaseId: r?.id ?? null, version: r?.version ?? null, departure: departure.toISOString(), next: next.toISOString() } })
          await tell(ctx, t, r ?? null, 'departing', departure)
          departed.push(t.id)
        }
      })
    } catch (err) {
      console.error(`release-train-tick: train ${t0.id}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return { opened, departed }
}

/** The next version of the project: a minor bump past every version it has used (released or planned). */
async function nextVersion(db: Conn, projectId: string): Promise<string> {
  const rows = await db.select({ version: releases.version }).from(releases).where(eq(releases.projectId, projectId))
  const latest = rows.map((r) => r.version).sort(compareSemver).at(-1) ?? null
  return bumpVersion(latest, 'minor')
}

const bkkDate = (d: Date) => new Date(d.getTime() + 7 * 3600_000).toISOString().slice(0, 10)

/** Opens (or finds) the train's release for `departure`, fills it, and tells the PM and the lead. */
async function openTrainRelease(ctx: WorkCtx, t: TrainRow, departure: Date): Promise<string> {
  const { tx } = ctx
  const [existing] = await tx.select().from(releases).where(and(eq(releases.trainId, t.id), eq(releases.departure, departure)))
  let r = existing
  if (!r) {
    const version = await nextVersion(tx, t.projectId)
    ;[r] = await tx
      .insert(releases)
      .values({ projectId: t.projectId, version, name: `${t.name} ${bkkDate(departure)}`, targetDate: bkkDate(departure), trainId: t.id, departure, createdBy: null })
      .returning()
    await recordEvent(ctx, { type: 'release.created', projectId: t.projectId, workItemId: null, taskId: null, payload: { releaseId: r!.id, version, name: r!.name, trainId: t.id } })
  }
  const release = r!
  const carried = await carryOver(ctx, t, release)
  const added = await addReadyItems(ctx, t, release)
  await recordEvent(ctx, {
    type: 'release.train_opened',
    projectId: t.projectId,
    workItemId: null,
    taskId: null,
    payload: { releaseId: release.id, trainId: t.id, version: release.version, departure: departure.toISOString(), added: added.length, carried: carried.length },
  })
  await tell(ctx, t, release, 'opened', departure, { added: added.length, carried: carried.length })
  return release.id
}

/**
 * Carry-over: the items the train's earlier releases held, or did not merge before they departed, go to this one.
 * From a release still open (not released, no merge run going) an unmerged item moves here; a held item of a release
 * already out joins this one. Each is recorded with where it came from; its hold is lifted (the new release decides).
 */
async function carryOver(ctx: WorkCtx, t: TrainRow, into: typeof releases.$inferSelect, releasedOnly = false): Promise<string[]> {
  const { tx } = ctx
  const earlier = await tx
    .select()
    .from(releases)
    .where(and(eq(releases.trainId, t.id), ne(releases.id, into.id), lt(releases.departure, into.departure!)))
    // The latest earlier release first: an item comes from where it was last planned.
    .orderBy(desc(releases.departure))
  const moved: string[] = []
  for (const old of earlier) {
    if (old.merge.state === 'running' || old.merge.state === 'waiting') continue
    if (releasedOnly && old.state !== 'released') continue
    const facts = await itemFacts(tx, old.id)
    for (const f of facts) {
      const st = itemStatus(f).status
      const unmerged = st === 'pending' || st === 'blocked' || st === 'ready_to_merge'
      const take = st === 'held' || (old.state !== 'released' && unmerged)
      if (!take || f.item.state === 'cancelled' || moved.includes(f.item.id)) continue
      // Already in this release (carried on an earlier tick, held or not): nothing to do.
      const [here] = await tx
        .select({ one: sql<number>`1` })
        .from(releaseItems)
        .where(and(eq(releaseItems.releaseId, into.id), eq(releaseItems.workItemId, f.item.id)))
      if (here) continue
      // Already planned in another open release (not the one it leaves): it stays there.
      const elsewhere = await tx
        .select({ id: releaseItems.releaseId })
        .from(releaseItems)
        .innerJoin(releases, eq(releases.id, releaseItems.releaseId))
        .where(and(eq(releaseItems.workItemId, f.item.id), ne(releases.id, old.id), ne(releases.state, 'released'), sql`${releaseItems.heldReason} is null`))
      if (elsewhere.length) continue
      if (old.state !== 'released') await tx.delete(releaseItems).where(and(eq(releaseItems.releaseId, old.id), eq(releaseItems.workItemId, f.item.id)))
      // A person's hold goes with the item: it stays out of the merge plan until someone lifts it.
      await tx
        .insert(releaseItems)
        .values({ releaseId: into.id, workItemId: f.item.id, addedBy: null, carriedFrom: old.id, heldReason: f.link.heldReason, heldBy: f.link.heldBy })
        .onConflictDoNothing()
      await recordEvent(ctx, {
        type: 'release.item_carried_over',
        projectId: t.projectId,
        workItemId: f.item.id,
        taskId: null,
        reason: f.link.heldReason,
        payload: { releaseId: into.id, version: into.version, fromReleaseId: old.id, fromVersion: old.version, status: st },
      })
      moved.push(f.item.id)
    }
  }
  return moved
}

/**
 * The candidates: the train's scope (the project, or the stream) items still active that have a merge request open
 * or merged and are in no release yet (an item goes out once). They are added, then the ones whose release status
 * is not ready (ready to merge, or merged) come out again: the same status the release view shows.
 */
async function addReadyItems(ctx: WorkCtx, t: TrainRow, into: typeof releases.$inferSelect): Promise<string[]> {
  const { tx } = ctx
  const rows = await tx
    .selectDistinct({ id: workItems.id })
    .from(workItems)
    .innerJoin(mergeRequests, eq(mergeRequests.workItemId, workItems.id))
    .where(
      and(
        eq(workItems.projectId, t.projectId),
        t.streamId ? eq(workItems.streamId, t.streamId) : undefined,
        sql`${workItems.state} in ('active', 'done')`,
        sql`${mergeRequests.state} in ('opened', 'merged')`,
        // Not shipped (in a released release, not held) and not planned in another open release.
        sql`not exists (select 1 from ${releaseItems} ri join ${releases} r on r.id = ri.release_id where ri.work_item_id = ${workItems.id} and ri.held_reason is null)`,
        // A done item ships with a release only when its change merged after the train's earlier releases.
        sql`(${workItems.state} = 'active' or ${workItems.updatedAt} > coalesce((select max(r2.released_at) from ${releases} r2 where r2.train_id = ${t.id}), ${t.createdAt.toISOString()}::timestamptz))`,
      ),
    )
  // Development phases: a phase that ships with its work item waits until that item is past its release approvals.
  const withParent = await shipsWithParent(tx, rows.map((r) => r.id))
  const candidates = rows.filter((r) => withParent.get(r.id)?.parentApproved ?? true)
  if (!candidates.length) return []
  const ids = (
    await tx
      .insert(releaseItems)
      .values(candidates.map((r) => ({ releaseId: into.id, workItemId: r.id, addedBy: null })))
      .onConflictDoNothing()
      .returning({ id: releaseItems.workItemId })
  ).map((r) => r.id)
  if (!ids.length) return []
  const facts = await itemFacts(tx, into.id)
  const notReady = facts.filter((f) => ids.includes(f.item.id) && !['ready_to_merge', 'merged', 'released_ready'].includes(itemStatus(f).status)).map((f) => f.item.id)
  if (notReady.length) await tx.delete(releaseItems).where(and(eq(releaseItems.releaseId, into.id), inArray(releaseItems.workItemId, notReady)))
  const added = ids.filter((id) => !notReady.includes(id))
  for (const id of added) await recordEvent(ctx, { type: 'release.item_added', projectId: t.projectId, workItemId: id, taskId: null, payload: { releaseId: into.id, version: into.version, trainId: t.id } })
  return added
}

async function tell(ctx: WorkCtx, t: TrainRow, r: typeof releases.$inferSelect | null, what: 'opened' | 'departing', departure: Date, n?: { added: number; carried: number }): Promise<void> {
  const who = new Set(await projectPms(ctx, t.projectId))
  if (t.streamId) {
    const [s] = await ctx.tx.select({ leadId: streams.leadId }).from(streams).where(eq(streams.id, t.streamId))
    if (s?.leadId) who.add(s.leadId)
  }
  const when = bkkDate(departure)
  const title =
    what === 'opened'
      ? `รถไฟ ${t.name} เปิดรุ่น ${r?.version ?? ''} แล้ว (ออก ${when})`
      : `รถไฟ ${t.name} ถึงเวลาออก: รุ่น ${r?.version ?? '—'}`
  const body =
    what === 'opened'
      ? `งานพร้อม ${n?.added ?? 0} รายการ, ยกมาจากรุ่นก่อน ${n?.carried ?? 0} รายการ — ตรวจรายการและยืนยันลำดับ merge`
      : 'ยืนยันแผน merge และติดแท็กในหน้ารุ่น; งานที่ยังไม่ merge จะยกไปรุ่นถัดไป'
  for (const personId of who) {
    await notify(ctx, {
      personId,
      kind: 'release_update',
      title,
      body,
      link: r ? `/releases/${r.id}` : `/projects/${t.projectId}`,
      dedupeKey: `train:${t.id}:${departure.toISOString()}:${what}`,
    })
  }
}

/** The train a release belongs to (its name), for the release view. */
export async function trainOf(db: Conn, trainId: string | null): Promise<{ id: string; name: string } | null> {
  if (!trainId) return null
  const [t] = await db.select({ id: releaseTrains.id, name: releaseTrains.name }).from(releaseTrains).where(eq(releaseTrains.id, trainId))
  return t ?? null
}

/** Is `me` allowed to manage trains of the project (the PM; a lead their stream's)? For the portal's buttons. */
export function canManageTrains(db: Conn, me: Me, projectId: string): Promise<boolean> {
  return mayManage(db, me, projectId, null)
}
