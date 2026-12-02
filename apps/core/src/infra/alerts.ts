import { CERT_WARN_DAYS } from '@yoda/shared'
import { and, eq, inArray } from 'drizzle-orm'
import { infraAssets } from '../db/schema.js'
import { notify } from '../notifications/service.js'
import { runWork, type WorkDeps } from '../work/context.js'
import { recipientsOf } from './collect.js'

const DAY = 86_400_000

/** A date attribute (`2027-01-31`, an ISO time) as a Date, or null. */
export function dateAttr(v: unknown): Date | null {
  if (typeof v !== 'string' || !v) return null
  const d = new Date(v)
  return Number.isNaN(d.getTime()) ? null : d
}

/**
 * Daily reminders (§3.6): certificates expiring within 30 and 7 days (and expired ones), and databases whose last good
 * backup is older than their schedule allows (`backupMaxAgeHours`, default 26). Each reminder is sent once per
 * threshold to the asset's owners (else its projects' PMs, else the admins). Returns how many assets were flagged.
 */
export async function infraReminders(deps: WorkDeps, now = new Date()): Promise<number> {
  const rows = await deps.db
    .select()
    .from(infraAssets)
    .where(and(eq(infraAssets.state, 'active'), inArray(infraAssets.kind, ['certificate', 'database'])))
  let flagged = 0
  await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    for (const a of rows) {
      if (a.kind === 'certificate') {
        const notAfter = dateAttr(a.attributes.notAfter)
        if (!notAfter) continue
        const days = Math.floor((notAfter.getTime() - now.getTime()) / DAY)
        const threshold = days < 0 ? 0 : CERT_WARN_DAYS.filter((t) => days <= t).sort((x, y) => x - y)[0]
        if (threshold === undefined) continue
        flagged++
        const date = notAfter.toISOString().slice(0, 10)
        for (const personId of await recipientsOf(ctx.tx, a)) {
          await notify(ctx, {
            personId,
            kind: 'infra_alert',
            title: days < 0 ? 'ใบรับรองหมดอายุแล้ว' : `ใบรับรองจะหมดอายุใน ${days} วัน`,
            body: `${a.name}: หมดอายุ ${date} ต่ออายุแล้วอัปเดตที่ต้นทาง`,
            link: `/infra/assets/${a.id}`,
            dedupeKey: `infra-cert:${a.id}:${date}:${threshold}`,
          })
        }
      } else {
        const last = dateAttr(a.attributes.lastBackupAt)
        if (!last) continue
        const maxHours = typeof a.attributes.backupMaxAgeHours === 'number' ? a.attributes.backupMaxAgeHours : Number(a.attributes.backupMaxAgeHours) || 26
        if (now.getTime() - last.getTime() <= maxHours * 3_600_000) continue
        flagged++
        for (const personId of await recipientsOf(ctx.tx, a)) {
          await notify(ctx, {
            personId,
            kind: 'infra_alert',
            title: 'สำรองข้อมูลเก่าเกินกำหนด',
            body: `${a.name}: สำรองข้อมูลล่าสุด ${last.toISOString().slice(0, 16).replace('T', ' ')} เกิน ${maxHours} ชั่วโมง`,
            link: `/infra/assets/${a.id}`,
            dedupeKey: `infra-backup:${a.id}:${now.toISOString().slice(0, 10)}`,
          })
        }
      }
    }
  })
  return flagged
}
