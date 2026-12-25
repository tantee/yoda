import { ASIDE_REMIND_DAYS, OPS_FACTS_MAX_AGE_MINUTES, type Me, type SetAsideRow } from '@yoda/shared'
import { and, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm'
import { HttpError, forbidden, invalidState, notFound } from '../../auth/plugin.js'
import type { Db } from '../../db/client.js'
import { infraAssets, serverPlans, serverSetAside } from '../../db/schema.js'
import { notify } from '../../notifications/service.js'
import { runWork, type WorkCtx, type WorkDeps } from '../../work/context.js'
import { canOperate, canSeeHostOps } from './access.js'
import { requestFacts } from './jobs.js'
import { hostInfo, proposePlan } from './ops.js'

/**
 * Folders a plan moved aside instead of deleting (1.128.0, design §5.4). Nothing here goes by itself: a person puts one back
 * or deletes it with a plan of one step, written by this code, with its own dry run and approval.
 */

const OPEN = ['checking', 'awaiting_approval', 'approved', 'running']

export async function setAsideRows(db: Db, me: Me, assetId: string): Promise<SetAsideRow[]> {
  if (!(await canSeeHostOps(db, me, assetId))) throw notFound()
  const rows = await db.select().from(serverSetAside).where(and(eq(serverSetAside.assetId, assetId), eq(serverSetAside.state, 'aside'))).orderBy(desc(serverSetAside.movedAt))
  if (!rows.length) return []
  const open = await db.select({ id: serverPlans.id, plan: serverPlans.plan, expiresAt: serverPlans.expiresAt }).from(serverPlans).where(and(sql`${assetId}::uuid = any(${serverPlans.assetIds})`, inArray(serverPlans.status, OPEN)))
  const canAct = await canOperate(db, me, assetId)
  return rows.map((r) => ({
    id: r.id,
    path: r.fromPath,
    at: r.atPath,
    entries: r.entries,
    bytes: r.bytes,
    movedAt: r.movedAt.toISOString(),
    planId: r.planId,
    whole: r.whole,
    openPlanId: open.find((p) => p.plan.origin?.kind === 'aside' && p.plan.origin.asideId === r.id && !(p.expiresAt && p.expiresAt <= new Date()))?.id ?? null,
    canAct,
  }))
}

/** `reading`: the server's facts are too old for a plan, so they are read first; the page asks again in a moment. */
export async function finishAside(ctx: WorkCtx, me: Me, id: string, action: 'delete' | 'restore', now = new Date()): Promise<{ planId: string | null; reading: boolean }> {
  const [r] = await ctx.tx.select().from(serverSetAside).where(eq(serverSetAside.id, id)).for('update')
  if (!r || !(await canSeeHostOps(ctx.tx, me, r.assetId))) throw notFound()
  if (r.state !== 'aside') throw invalidState('already_finished')
  if (!(await canOperate(ctx.tx, me, r.assetId))) throw forbidden()
  const h = (await hostInfo(ctx.tx, me, [r.assetId])).get(r.assetId)
  if (!h) throw new HttpError(422, { error: 'plan_refused', reason: 'host_not_found' })
  if (!h.factsAt || now.getTime() - h.factsAt.getTime() > OPS_FACTS_MAX_AGE_MINUTES * 60_000) {
    await requestFacts(ctx, me, { assetIds: [r.assetId], sets: ['system'] })
    return { planId: null, reading: true }
  }
  const del = action === 'delete'
  const planId = await proposePlan(
    ctx,
    me,
    {
      goal: del ? `Delete ${r.whole ? '' : 'what is left of '}${r.fromPath}, which was moved aside` : `Put ${r.fromPath} back`,
      goalTh: del ? `ลบ${r.whole ? '' : 'ส่วนที่เหลือของ'} ${r.fromPath} ที่ย้ายพักไว้` : `ย้าย ${r.fromPath} กลับที่เดิม`,
      targets: [r.assetId],
      steps: [{ id: 's1', kind: 'aside.finish', params: { from: r.fromPath, at: r.atPath, hash: del && !r.whole ? null : r.hash, entries: r.entries, action }, title: del ? 'Delete the folder' : 'Move the folder back', titleTh: del ? 'ลบโฟลเดอร์' : 'ย้ายโฟลเดอร์กลับ', why: '', rollback: del ? 'manual' : 'none-needed' }],
    },
    { origin: { kind: 'aside', asideId: r.id }, now },
  )
  return { planId, reading: false }
}

/** Daily: whoever asked for the plan hears once that a folder still waits and still takes its space. */
export async function asideReminders(deps: WorkDeps, now = new Date()): Promise<number> {
  return runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const due = await ctx.tx
      .select({ r: serverSetAside, to: serverPlans.requestedBy, name: infraAssets.name })
      .from(serverSetAside)
      .innerJoin(serverPlans, eq(serverPlans.id, serverSetAside.planId))
      .innerJoin(infraAssets, eq(infraAssets.id, serverSetAside.assetId))
      .where(and(eq(serverSetAside.state, 'aside'), isNull(serverSetAside.remindedAt), lt(serverSetAside.movedAt, new Date(now.getTime() - ASIDE_REMIND_DAYS * 86_400_000))))
    for (const { r, to, name } of due) {
      if (to) {
        await notify(ctx, {
          personId: to,
          kind: 'infra_alert',
          title: 'มีโฟลเดอร์ที่ย้ายพักไว้รอคนตัดสินใจ',
          body: `${r.fromPath} บนเครื่อง ${name} ยังพักไว้และยังใช้พื้นที่ ${Math.round(r.bytes / 1e6)} MB เลือกย้ายกลับหรือลบได้ที่หน้าเครื่อง`,
          link: `/infra/assets/${r.assetId}?tab=server`,
          dedupeKey: `infra-aside:${r.id}`,
        })
      }
      await ctx.tx.update(serverSetAside).set({ remindedAt: now }).where(eq(serverSetAside.id, r.id))
    }
    return due.length
  })
}
