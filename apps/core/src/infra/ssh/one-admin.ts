import type { Me, OneAdminApproval } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import { forbidden } from '../../auth/plugin.js'
import type { Db, Tx } from '../../db/client.js'
import { departmentSettings, people } from '../../db/schema.js'
import { notify } from '../../notifications/service.js'
import type { SettingActor, SettingsStore } from '../../settings/store.js'
import type { WorkCtx } from '../../work/context.js'

/**
 * The "one admin" setting (1.126.0, owner's decision of 2026-12-25): an install with one admin could never run a server
 * plan that needs two approvers. While it is on, an admin may approve a plan they asked for, alone (`approvePlan` checks
 * every condition). Off by default.
 */

/** Is it on? `lock` (an approval's transaction) makes a change of the setting wait until the approval is written. */
export async function oneAdminApproval(db: Db | Tx, lock = false): Promise<boolean> {
  const q = db.select({ on: departmentSettings.oneAdminApproval }).from(departmentSettings).where(eq(departmentSettings.id, 1))
  const [row] = lock ? await q.for('share') : await q
  return row?.on ?? false
}

/** Turns it on or off: in the settings' audit log with the old and new value, and every admin is told. */
export async function setOneAdminApproval(ctx: WorkCtx, me: Me, on: boolean, store: Pick<SettingsStore, 'audit'>, actor: SettingActor): Promise<OneAdminApproval> {
  if (!me.isAdmin) throw forbidden()
  await ctx.tx.insert(departmentSettings).values({ id: 1 }).onConflictDoNothing()
  const [row] = await ctx.tx.select({ on: departmentSettings.oneAdminApproval }).from(departmentSettings).where(eq(departmentSettings.id, 1)).for('update')
  if (row!.on === on) return { on }
  await ctx.tx.update(departmentSettings).set({ oneAdminApproval: on, updatedBy: me.id, updatedAt: new Date() }).where(eq(departmentSettings.id, 1))
  await store.audit({ action: 'infra.one_admin_approval', actor, key: 'department', newValue: { from: row!.on, to: on }, result: 'ok' }, ctx.tx)
  const admins = await ctx.tx.select({ id: people.id }).from(people).where(eq(people.isAdmin, true))
  for (const { id } of admins) {
    await notify(ctx, {
      personId: id,
      kind: 'security_alert',
      title: on ? 'เปิดให้ผู้ดูแลระบบอนุมัติแผนงานบนเครื่องของตัวเองได้คนเดียว' : 'ปิดการอนุมัติแผนงานบนเครื่องคนเดียวแล้ว',
      body: on
        ? `${me.displayName} เป็นผู้เปิด จากนี้แผนที่ผู้ดูแลระบบขอเองอาจรันได้โดยไม่มีคนอื่นตรวจ หากไม่ได้ตกลงกันไว้ ให้ปิดทันที`
        : `${me.displayName} เป็นผู้ปิด แผนที่ต้องมีผู้อนุมัติ 2 คนกลับไปต้องใช้ 2 คน และแผนที่อนุมัติคนเดียวไว้แล้วจะเริ่มหรือรันต่อไม่ได้`,
      link: '/admin/settings/security',
      dedupeKey: null,
    })
  }
  return { on }
}
