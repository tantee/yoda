import type { ClaimLinksHeld, DirectorySyncResult } from '@yoda/shared'
import { eq, isNotNull, or, sql } from 'drizzle-orm'
import { departmentSettings, staffProfiles } from '../db/schema.js'
import type { SettingActor } from '../settings/store.js'
import { audit, notifyHrAdmins } from '../staff/service.js'
import { runWork, type WorkDeps } from '../work/context.js'

/**
 * What the directory keeps in Yoda's database (department_settings, one row), not in Keycloak's realm attributes,
 * so it never races core's other realm updates (security review of 1.88.0, L7):
 *
 * - the last manual sync's counts;
 * - the hold on automatic `employee_id` links (M2): after an admin changes where the claim comes from, every claim
 *   link waits for an HR admin (staff/service.ts linkByClaim) until an HR admin resumes them.
 */
export type DirectoryState = {
  lastSync(): Promise<DirectorySyncResult | null>
  setLastSync(v: DirectorySyncResult | null): Promise<void>
  /** Staff records linked by the claim, or waiting for an HR admin on one. */
  employeeIdLinks(): Promise<number>
  claimLinksHeld(): Promise<ClaimLinksHeld | null>
  /**
   * Holds automatic links, audits it in the HR log and tells the HR admins. With `source`, records it as the
   * employee-ID source in the same transaction: a hold that fails records nothing (re-review 2, N2).
   */
  holdClaimLinks(change: { from: string; to: string; host: string; links: number }, actor: SettingActor, why?: string, source?: EmployeeIdSource | null): Promise<void>
  /** The employee-ID attribute and server Yoda saved last (the drift check), or null when it is off. */
  employeeIdSource(): Promise<EmployeeIdSource | null>
  setEmployeeIdSource(v: EmployeeIdSource | null): Promise<void>
}

/** `pending`: written by a Yoda save before it changes Keycloak, cleared when the save completes (N4). */
export type EmployeeIdSource = { attribute: string; target: string; pending?: boolean }

const row = async (deps: WorkDeps) => {
  const [r] = await deps.db
    .select({ claimLinksHeld: departmentSettings.claimLinksHeld, directoryLastSync: departmentSettings.directoryLastSync, employeeIdSource: departmentSettings.directoryEmployeeSource })
    .from(departmentSettings)
    .where(eq(departmentSettings.id, 1))
  return r
}

/** Sets columns of the one department_settings row (created when missing). */
const put = (deps: WorkDeps, values: Partial<typeof departmentSettings.$inferInsert>) =>
  deps.db
    .insert(departmentSettings)
    .values({ id: 1, ...values })
    .onConflictDoUpdate({ target: departmentSettings.id, set: values })

export function dbDirectoryState(deps: WorkDeps): DirectoryState {
  return {
    async lastSync() {
      return (await row(deps))?.directoryLastSync ?? null
    },
    async setLastSync(v) {
      await put(deps, { directoryLastSync: v })
    },
    async employeeIdLinks() {
      const [r] = await deps.db
        .select({ n: sql<number>`count(*)::int` })
        .from(staffProfiles)
        .where(or(eq(staffProfiles.linkSource, 'claim'), isNotNull(staffProfiles.pendingPersonId)))
      return r?.n ?? 0
    },
    async claimLinksHeld() {
      return (await row(deps))?.claimLinksHeld ?? null
    },
    async employeeIdSource() {
      return (await row(deps))?.employeeIdSource ?? null
    },
    async setEmployeeIdSource(v) {
      await put(deps, { directoryEmployeeSource: v })
    },
    async holdClaimLinks(change, actor, why, source) {
      const actorId = actor.personId ?? null
      await runWork(deps, { id: actorId, kind: actorId ? 'person' : 'system' }, async (ctx) => {
        const held: ClaimLinksHeld = { since: new Date().toISOString(), from: change.from, to: change.to, host: change.host, byName: actor.label || null }
        await ctx.tx
          .insert(departmentSettings)
          .values({ id: 1, claimLinksHeld: held, ...(source !== undefined ? { directoryEmployeeSource: source } : {}) })
          .onConflictDoUpdate({ target: departmentSettings.id, set: { claimLinksHeld: held, ...(source !== undefined ? { directoryEmployeeSource: source } : {}) } })
        await audit(ctx.tx, {
          actorId,
          action: 'claim_links_hold',
          objectKind: 'module',
          reason: `the directory employee_id source ${why ?? 'changed (System settings → Sign-in → Directory)'}`,
          before: { attribute: change.from || null, links: change.links },
          after: { attribute: change.to || null, host: change.host },
        })
        const what = change.to ? `แอตทริบิวต์ ${change.to} บน ${change.host}` : 'ไม่ใช้แอตทริบิวต์'
        await notifyHrAdmins(ctx, {
          kind: 'security_alert',
          title: 'แหล่งรหัสพนักงานจากไดเรกทอรีเปลี่ยน: พักการผูกบัญชีอัตโนมัติ',
          body: `${actor.label || 'ผู้ดูแลระบบ'} เปลี่ยนแหล่งของรหัสพนักงาน (employee_id) เป็น${what} ระเบียนที่ผูกจากรหัสพนักงานอยู่แล้ว ${change.links} รายการ ตั้งแต่นี้การผูกจากรหัสพนักงานรอผู้ดูแลฝ่ายบุคคลอนุมัติทุกครั้ง ตรวจสอบแล้วเปิดการผูกอัตโนมัติอีกครั้งในทะเบียนบุคลากร`,
          link: '/admin/people?tab=directory',
          dedupeKey: `hr-claim-links-held:${held.since}`,
        })
      })
    },
  }
}

/** An HR admin resumes automatic links (audited); false when they were not held. */
export async function resumeClaimLinks(deps: WorkDeps, actorId: string, reason: string): Promise<boolean> {
  return deps.db.transaction(async (tx) => {
    const [r] = await tx.select({ held: departmentSettings.claimLinksHeld }).from(departmentSettings).where(eq(departmentSettings.id, 1)).for('update')
    if (!r?.held) return false
    await tx.update(departmentSettings).set({ claimLinksHeld: null }).where(eq(departmentSettings.id, 1))
    await audit(tx, { actorId, action: 'claim_links_resume', objectKind: 'module', reason, before: { ...r.held }, after: null })
    return true
  })
}

/** Whether automatic claim links are held (linkByClaim). */
export async function claimLinksHeld(deps: Pick<WorkDeps, 'db'>): Promise<ClaimLinksHeld | null> {
  const [r] = await deps.db.select({ held: departmentSettings.claimLinksHeld }).from(departmentSettings).where(eq(departmentSettings.id, 1))
  return r?.held ?? null
}
