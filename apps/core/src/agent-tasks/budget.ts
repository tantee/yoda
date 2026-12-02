import { RUNNER_MINUTES_WARN_RATIO } from '@yoda/shared'
import { and, eq, gt, isNotNull, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { agentRuns, agentTasks, departmentSettings, people, projectMembers, projects } from '../db/schema.js'
import { notify } from '../notifications/service.js'
import type { WorkCtx } from '../work/context.js'

type Conn = Db | Tx

export const MONTH_START = sql`date_trunc('month', now() at time zone 'Asia/Bangkok') at time zone 'Asia/Bangkok'`

/**
 * Minutes a run took (to its end, or its last heartbeat while running), rounded up, less the time it was held
 * waiting for its silent runner (`held_seconds`, see runners/hold.ts).
 */
export const runMinutes = sql<number>`greatest(0, ceil((extract(epoch from (coalesce(${agentRuns.endedAt}, ${agentRuns.heartbeatAt}) - ${agentRuns.startedAt})) - ${agentRuns.heldSeconds}) / 60.0))`

/** Runner minutes of agent tasks this Asia/Bangkok month: one project's, or the department's (`projectId` null). */
export async function monthMinutes(db: Conn, projectId: string | null): Promise<number> {
  const [row] = await db
    .select({ minutes: sql<number>`coalesce(sum(${runMinutes}), 0)::int` })
    .from(agentRuns)
    .innerJoin(agentTasks, eq(agentTasks.id, agentRuns.agentTaskId))
    .where(and(projectId ? eq(agentTasks.projectId, projectId) : isNotNull(agentRuns.agentTaskId), gt(agentRuns.startedAt, MONTH_START)))
  return Number(row?.minutes ?? 0)
}

export async function departmentMinutesBudget(db: Conn): Promise<number | null> {
  const [row] = await db.select({ b: departmentSettings.runnerMinutesBudget }).from(departmentSettings).where(eq(departmentSettings.id, 1))
  return row?.b ?? null
}

export type MinutesUse = {
  project: { used: number; budget: number | null }
  department: { used: number; budget: number | null }
}

/** The project's and the department's runner minutes this month against their budgets (D10). */
export async function minutesUse(db: Conn, projectId: string): Promise<MinutesUse> {
  const [[p], projectUsed, deptUsed, deptBudget] = await Promise.all([
    db.select({ b: projects.runnerMinutesBudget }).from(projects).where(eq(projects.id, projectId)),
    monthMinutes(db, projectId),
    monthMinutes(db, null),
    departmentMinutesBudget(db),
  ])
  return { project: { used: projectUsed, budget: p?.b ?? null }, department: { used: deptUsed, budget: deptBudget } }
}

const spent = (u: { used: number; budget: number | null }) => u.budget !== null && u.used >= u.budget

/** Is the project's or the department's budget spent? (100%: no new run starts, a running one is stopped.) */
export const overBudget = (u: MinutesUse): boolean => spent(u.project) || spent(u.department)

/**
 * Tells the project's PMs (and admins, for the department budget) once a month per level when runner minutes
 * pass 80% or run out. Call inside the transaction that recorded the minutes.
 */
export async function warnMinutes(ctx: WorkCtx, projectId: string, use?: MinutesUse): Promise<void> {
  const u = use ?? (await minutesUse(ctx.tx, projectId))
  const [m] = await ctx.tx.execute<{ month: string }>(sql`select to_char(now() at time zone 'Asia/Bangkok', 'YYYY-MM') as month`)
  const month = m?.month ?? ''
  const level = (x: { used: number; budget: number | null }) =>
    x.budget === null || x.budget <= 0 ? null : x.used >= x.budget ? 'exceeded' : x.used >= x.budget * RUNNER_MINUTES_WARN_RATIO ? 'warning' : null
  const pl = level(u.project)
  if (pl) {
    const [project] = await ctx.tx.select({ name: projects.name }).from(projects).where(eq(projects.id, projectId))
    const pms = await ctx.tx
      .select({ id: projectMembers.personId })
      .from(projectMembers)
      .where(and(eq(projectMembers.projectId, projectId), sql`'PM' = any(${projectMembers.roles})`))
    for (const { id } of pms) {
      await notify(ctx, {
        personId: id,
        kind: 'budget_alert',
        title:
          pl === 'warning'
            ? `นาทีของ runner โครงการ ${project?.name ?? ''} ใช้ไปแล้วเกิน 80%`
            : `นาทีของ runner โครงการ ${project?.name ?? ''} หมดแล้ว: งานของ agent จะหยุดจนถึงเดือนหน้า`,
        body: `ใช้ไป ${u.project.used} จาก ${u.project.budget} นาที (${month})`,
        link: `/projects/${projectId}/settings`,
        dedupeKey: `runner-minutes:${projectId}:${month}:${pl}`,
      })
    }
  }
  const dl = level(u.department)
  if (dl) {
    const admins = await ctx.tx.select({ id: people.id }).from(people).where(eq(people.isAdmin, true))
    for (const { id } of admins) {
      await notify(ctx, {
        personId: id,
        kind: 'budget_alert',
        title: dl === 'warning' ? 'นาทีของ runner ทั้งแผนกใช้ไปแล้วเกิน 80%' : 'นาทีของ runner ทั้งแผนกหมดแล้ว: งานของ agent จะหยุดจนถึงเดือนหน้า',
        body: `ใช้ไป ${u.department.used} จาก ${u.department.budget} นาที (${month})`,
        link: '/admin/settings/ai',
        dedupeKey: `dept-runner-minutes:${month}:${dl}`,
      })
    }
  }
}
