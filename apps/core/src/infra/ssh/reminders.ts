import { CREDENTIAL_REMIND_DAYS } from '@yoda/shared'
import { and, eq, isNotNull, lte, or } from 'drizzle-orm'
import { infraCredentials, infraSites, people } from '../../db/schema.js'
import { notify } from '../../notifications/service.js'
import { runWork, type WorkDeps } from '../../work/context.js'
import { opsAudit } from './access.js'

const DAY = 86_400_000

/**
 * Rotation reminders (§4.5, O14), from the daily infra job: once when a credential comes within
 * `CREDENTIAL_REMIND_DAYS` of its due date and once when it is overdue, to the admins and infra operators. Imported
 * passwords also say "move to a key". Returns how many credentials were flagged.
 */
export async function credentialReminders(deps: WorkDeps, now = new Date()): Promise<number> {
  const soon = new Date(now.getTime() + CREDENTIAL_REMIND_DAYS * DAY)
  const rows = await deps.db
    .select({ c: infraCredentials, siteName: infraSites.name })
    .from(infraCredentials)
    .innerJoin(infraSites, eq(infraSites.id, infraCredentials.siteId))
    .where(and(eq(infraCredentials.status, 'active'), isNotNull(infraCredentials.rotateDueAt), lte(infraCredentials.rotateDueAt, soon)))
  if (!rows.length) return 0
  let flagged = 0
  await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const to = (await ctx.tx.select({ id: people.id }).from(people).where(or(eq(people.isAdmin, true), eq(people.isInfraOperator, true)))).map((p) => p.id)
    for (const { c, siteName } of rows) {
      const overdue = c.rotateDueAt!.getTime() <= now.getTime()
      if (overdue ? c.overdueRemindedAt : c.remindedAt) continue
      flagged++
      const date = c.rotateDueAt!.toISOString().slice(0, 10)
      const how =
        c.origin === 'generated'
          ? 'สร้างกุญแจใหม่ ติดตั้งบนเครื่อง แล้วปิดใช้งานกุญแจเดิม'
          : c.kind === 'password'
            ? 'เปลี่ยนรหัสผ่านแล้วนำเข้าค่าใหม่ หรือย้ายไปใช้กุญแจ'
            : 'เปลี่ยนค่าแล้วนำเข้าค่าใหม่'
      for (const personId of to) {
        await notify(ctx, {
          personId,
          kind: 'infra_alert',
          title: overdue ? 'กุญแจหรือรหัสผ่านเลยกำหนดเปลี่ยนแล้ว' : 'กุญแจหรือรหัสผ่านใกล้ถึงกำหนดเปลี่ยน',
          body: `${c.name} (${siteName}): ครบกำหนด ${date} ${how}`,
          link: '/infra/vault',
          dedupeKey: `infra-rotate:${c.id}:${date}:${overdue ? 'overdue' : 'due'}`,
        })
      }
      await ctx.tx
        .update(infraCredentials)
        .set(overdue ? { overdueRemindedAt: now } : { remindedAt: now })
        .where(eq(infraCredentials.id, c.id))
      await opsAudit(ctx.tx, { actorId: null, actorKind: 'system', siteId: c.siteId, credentialId: c.id, action: 'infra.credential.rotation_reminder', summary: `${c.name}: ${overdue ? 'เลยกำหนดเปลี่ยน' : 'ใกล้ถึงกำหนดเปลี่ยน'} (${date})` })
    }
  })
  return flagged
}
