import { PATIENT_MARK_WAIT_DAYS, type NeverAlone } from '@yoda/shared'
import { and, desc, eq, gt, inArray, notInArray, or, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { infraAssets, infraLinks, infraPatientMarksLifted, infraSshHosts, people } from '../db/schema.js'
import { notify } from '../notifications/service.js'
import type { WorkCtx } from '../work/context.js'

/**
 * What the patient-data mark means for approving a server plan alone (1.126.0; security review of #294, M1 and S1): the
 * mark of a server, of what runs on it, and a mark taken off in the last days, so the person the rule holds back cannot
 * lift it and go on at once.
 */

type Conn = Db | Tx
/** The links that lead from what holds the data to the server under it. */
const UNDER = ['runs_on', 'part_of'] as const
export const isUnderLink = (kind: string): boolean => (UNDER as readonly string[]).includes(kind)
const DAY = 86_400_000

/** Every admin hears of it, the one who did it too (their own copy shows a stolen account at work). */
export async function tellAdmins(ctx: WorkCtx, m: { title: string; body: string; link: string }): Promise<void> {
  const admins = await ctx.tx.select({ id: people.id }).from(people).where(eq(people.isAdmin, true))
  for (const { id } of admins) await notify(ctx, { personId: id, kind: 'security_alert', ...m, dedupeKey: null })
}

/** Assets one step along `runs_on` and `part_of`, for as long as there are more: each with the one it was reached from. */
async function along(db: Conn, ids: string[], way: 'on_them' | 'under_them'): Promise<Map<string, string | null>> {
  const from = new Map<string, string | null>(ids.map((id) => [id, null]))
  const [near, far] = way === 'on_them' ? [infraLinks.toId, infraLinks.fromId] : [infraLinks.fromId, infraLinks.toId]
  let next = ids
  while (next.length) {
    const rows = await db.select({ near, far }).from(infraLinks).where(and(inArray(near, next), inArray(infraLinks.kind, [...UNDER])))
    next = []
    for (const r of rows) {
      if (from.has(r.far)) continue
      from.set(r.far, r.near)
      next.push(r.far)
    }
  }
  return from
}

const sameAddress = (site: typeof infraSshHosts.siteId | typeof infraPatientMarksLifted.siteId, address: typeof infraSshHosts.address | typeof infraPatientMarksLifted.address, hosts: { siteId: string; address: string }[]) =>
  or(...hosts.map((h) => and(eq(site, h.siteId), sql`lower(${address}) = ${h.address.toLowerCase()}`)))

/** The latest date a mark was taken off any of these assets or addresses; `since` for only the recent ones. */
async function latestLift(db: Conn, ids: string[], hosts: { siteId: string; address: string }[], since?: Date) {
  const l = infraPatientMarksLifted
  const [lift] = await db
    .select()
    .from(l)
    .where(and(since && gt(l.at, since), or(inArray(l.assetId, ids), ...(hosts.length ? [sameAddress(l.siteId, l.address, hosts)] : []))))
    .orderBy(desc(l.at))
    .limit(1)
  return lift ?? null
}
const addressesOf = (db: Conn, ids: string[]) => db.select({ siteId: infraSshHosts.siteId, address: infraSshHosts.address }).from(infraSshHosts).where(inArray(infraSshHosts.assetId, ids))

/**
 * When a mark near this server (its own, of what runs on it, of its address) was last taken off, however long ago: the data it
 * stood for does not go after `PATIENT_MARK_WAIT_DAYS`, so a "no patient data" from before that date says nothing (1.127.0).
 */
export async function lastPatientMarkLift(db: Conn, assetId: string): Promise<{ at: Date; assetName: string } | null> {
  return latestLift(db, [...(await along(db, [assetId], 'on_them')).keys()], await addressesOf(db, [assetId]))
}

/**
 * Why patient data keeps a plan on these servers with two people, or null: one is marked, a marked asset runs on or is
 * part of one (retired ones count: their data may still be there), another record of the same address is marked, or a mark
 * was taken off in the last `PATIENT_MARK_WAIT_DAYS` days. `path` names the links from the marked asset to the server.
 */
export async function patientDataBlock(db: Conn, targets: string[], now = new Date()): Promise<(NeverAlone & { liftedAt?: Date }) | null> {
  if (!targets.length) return null
  const from = await along(db, targets, 'on_them')
  const ids = [...from.keys()]
  const assets = new Map((await db.select({ id: infraAssets.id, name: infraAssets.name, marked: infraAssets.holdsPatientData }).from(infraAssets).where(inArray(infraAssets.id, ids))).map((a) => [a.id, a]))
  const ref = (id: string) => ({ id, name: assets.get(id)?.name ?? id })
  const own = targets.find((id) => assets.get(id)?.marked)
  if (own) return { reason: 'patient_data', asset: ref(own), path: [], until: null }
  const linked = ids.find((id) => assets.get(id)?.marked)
  if (linked) {
    const path: string[] = []
    for (let id: string | null | undefined = linked; id; id = from.get(id)) path.push(ref(id).name)
    return { reason: 'patient_data_linked', asset: ref(linked), path, until: null }
  }
  const hosts = await addressesOf(db, targets)
  if (hosts.length) {
    const [twin] = await db
      .select({ id: infraAssets.id, name: infraAssets.name })
      .from(infraSshHosts)
      .innerJoin(infraAssets, eq(infraAssets.id, infraSshHosts.assetId))
      .where(and(eq(infraAssets.holdsPatientData, true), notInArray(infraAssets.id, targets), sameAddress(infraSshHosts.siteId, infraSshHosts.address, hosts)))
      .limit(1)
    if (twin) return { reason: 'patient_data_address', asset: twin, path: [], until: null }
  }
  const lift = await latestLift(db, ids, hosts, new Date(now.getTime() - PATIENT_MARK_WAIT_DAYS * DAY))
  if (!lift) return null
  // Its page, if it is still there. (A row kept for a server carries the name of the asset that ran on it.)
  const [still] = await db.select({ id: infraAssets.id }).from(infraAssets).where(and(eq(infraAssets.id, lift.assetId), eq(infraAssets.name, lift.assetName)))
  return { reason: lift.how === 'unlinked' ? 'patient_data_unlinked' : 'patient_data_lifted', asset: { id: still?.id ?? null, name: lift.assetName }, path: [], until: new Date(lift.at.getTime() + PATIENT_MARK_WAIT_DAYS * DAY).toISOString(), liftedAt: lift.at }
}

/** Which date to keep: for the asset itself, for it and what it runs on or is part of, for the latter only, or for what a link leads to. */
type Leaving = { how: 'cleared'; reason: string } | { how: 'moved' | 'deleted' | 'replaced' } | { how: 'unlinked'; toIds: string[] }

/**
 * Before the mark is taken off, or the record that carries it or a link from it goes, or its server moves to another
 * address: keeps the date by asset, and by site and address, so a server deleted and added again is still held back. The
 * servers a marked asset no longer leads to keep it too (`unlinked`). Held back only by an earlier date: that date stays, also
 * when its days are over (it holds nothing back then, but still makes an older "no patient data" answer void).
 * Returns the marked asset's name when a mark that was still there goes, for the admins' notice; null otherwise.
 */
export async function keepPatientMarkDate(ctx: WorkCtx, assetId: string, l: Leaving): Promise<{ marked: string; servers: string[] } | null> {
  const block = await patientDataBlock(ctx.tx, [assetId])
  const earlier = block ? null : await lastPatientMarkLift(ctx.tx, assetId)
  if (!block && !earlier) return null
  const under = l.how === 'cleared' || l.how === 'moved' ? [] : [...(await along(ctx.tx, l.how === 'unlinked' ? l.toIds : [assetId], 'under_them')).keys()].filter((id) => id !== assetId)
  const ids = l.how === 'unlinked' || l.how === 'replaced' ? under : [assetId, ...under]
  if (!ids.length) return null
  const hosts = new Map((await ctx.tx.select({ id: infraSshHosts.assetId, siteId: infraSshHosts.siteId, address: infraSshHosts.address }).from(infraSshHosts).where(inArray(infraSshHosts.assetId, ids))).map((h) => [h.id, h]))
  const at = block ? (block.liftedAt ?? new Date()) : earlier!.at
  await ctx.tx.insert(infraPatientMarksLifted).values(
    ids.map((id) => ({
      assetId: id,
      assetName: block ? block.asset!.name : earlier!.assetName,
      siteId: hosts.get(id)?.siteId ?? null,
      address: hosts.get(id)?.address ?? null,
      how: id !== assetId || l.how === 'replaced' ? 'unlinked' : l.how,
      reason: l.how === 'cleared' ? l.reason : null,
      by: ctx.actorId,
      at,
    })),
  )
  if (!block || block.liftedAt) return null
  const names = under.length ? await ctx.tx.select({ name: infraAssets.name }).from(infraAssets).where(inArray(infraAssets.id, under)).orderBy(infraAssets.name) : []
  return { marked: block.asset!.name, servers: names.map((n) => n.name) }
}

/** A person cut a marked asset off from what it ran on: every admin hears of it (security re-check of #294, R1). */
export async function tellUnlinked(ctx: WorkCtx, by: string, gone: { marked: string; servers: string[] }, link: string): Promise<void> {
  await tellAdmins(ctx, {
    title: 'ความเชื่อมโยงของรายการที่มีข้อมูลผู้ป่วยถูกเอาออก',
    body: `${by} ทำให้ ${gone.marked} ซึ่งมีเครื่องหมายข้อมูลผู้ป่วย ไม่เชื่อมโยงกับ ${gone.servers.join(', ').slice(0, 300)} แล้ว จะอนุมัติแผนบนเครื่องเหล่านี้คนเดียวไม่ได้ ${PATIENT_MARK_WAIT_DAYS} วัน หากไม่ถูกต้อง ให้เชื่อมโยงกลับทันที`,
    link,
  })
}
