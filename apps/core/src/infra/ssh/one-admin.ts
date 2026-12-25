import type { Me, OneAdminApproval } from '@yoda/shared'
import { eq, sql } from 'drizzle-orm'
import { forbidden } from '../../auth/plugin.js'
import type { Db, Tx } from '../../db/client.js'
import { departmentSettings } from '../../db/schema.js'
import type { SettingActor, SettingsStore } from '../../settings/store.js'
import type { WorkCtx } from '../../work/context.js'
import { tellAdmins } from '../patient-mark.js'

/**
 * The "one admin" setting (1.126.0, owner's decision of 2026-12-25): an install with one admin could never run a server
 * plan that needs two approvers. While it is on, an admin may approve a plan they asked for, alone (`approvePlan` checks
 * every condition). Off by default.
 */

/** Since when it is on, or null. `lock` (an approval's transaction) makes a change of the setting wait until the approval is written. */
export async function oneAdminSince(db: Db | Tx, lock = false): Promise<Date | null> {
  const q = db.select({ since: departmentSettings.oneAdminSince }).from(departmentSettings).where(eq(departmentSettings.id, 1))
  const [row] = lock ? await q.for('share') : await q
  return row?.since ?? null
}
export const oneAdminApproval = async (db: Db | Tx, lock = false): Promise<boolean> => !!(await oneAdminSince(db, lock))

/** Turns it on or off: in the settings' audit log with the old and new value, and every admin is told. */
export async function setOneAdminApproval(ctx: WorkCtx, me: Me, on: boolean, store: Pick<SettingsStore, 'audit'>, actor: SettingActor): Promise<OneAdminApproval> {
  if (!me.isAdmin) throw forbidden()
  await ctx.tx.insert(departmentSettings).values({ id: 1 }).onConflictDoNothing()
  const [row] = await ctx.tx.select({ since: departmentSettings.oneAdminSince }).from(departmentSettings).where(eq(departmentSettings.id, 1)).for('update')
  const before = !!row!.since
  if (before === on) return { on }
  // The clock now, not the transaction's start: later than any approval given alone while the setting was on before.
  await ctx.tx.update(departmentSettings).set({ oneAdminSince: on ? sql`clock_timestamp()` : null, updatedBy: me.id, updatedAt: new Date() }).where(eq(departmentSettings.id, 1))
  await store.audit({ action: 'infra.one_admin_approval', actor, key: 'department', newValue: { from: before, to: on }, result: 'ok' }, ctx.tx)
  await tellAdmins(ctx, {
    title: on ? 'เปิดให้ผู้ดูแลระบบอนุมัติแผนงานบนเครื่องของตัวเองได้คนเดียว' : 'ปิดการอนุมัติแผนงานบนเครื่องคนเดียวแล้ว',
    body: on
      ? `${me.displayName} เป็นผู้เปิด จากนี้แผนที่ผู้ดูแลระบบขอเองอาจรันได้โดยไม่มีคนอื่นตรวจ หากไม่ได้ตกลงกันไว้ ให้ปิดทันที`
      : `${me.displayName} เป็นผู้ปิด แผนที่ผู้ดูแลระบบขอเองต้องให้คนอื่นอนุมัติเหมือนเดิม แผนที่อนุมัติคนเดียวไว้แล้วจะเริ่มหรือรันชุดต่อไปไม่ได้ แม้เปิดใหม่ภายหลัง`,
    link: '/admin/settings/security',
  })
  return { on }
}
