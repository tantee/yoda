import { RUNNER_MINUTES_PROJECT_DEFAULT, RUNNER_MINUTES_WARN_RATIO, type RunnerMinutesLevel, type RunnerMinutesSource, type RunnerMinutesUse } from '@yoda/shared'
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

/** The department's limit for a project without its own (1.122.3). */
export async function projectMinutesDefault(db: Conn): Promise<number> {
  const [row] = await db.select({ d: departmentSettings.projectRunnerMinutes }).from(departmentSettings).where(eq(departmentSettings.id, 1))
  return row?.d ?? RUNNER_MINUTES_PROJECT_DEFAULT
}

/** A project's limit as it applies now, and where it comes from. The only reader of the two columns. */
export function projectMinutesLimit(
  p: { runnerMinutesBudget: number | null; runnerMinutesFollowDefault: boolean },
  departmentDefault: number,
): { limit: number | null; source: RunnerMinutesSource } {
  if (p.runnerMinutesFollowDefault) return { limit: departmentDefault, source: 'default' }
  return { limit: p.runnerMinutesBudget, source: p.runnerMinutesBudget === null ? 'none' : 'own' }
}

export type MinutesUse = {
  project: { used: number; budget: number | null; source: RunnerMinutesSource }
  department: { used: number; budget: number | null }
}

/** The project's and the department's runner minutes this month against their budgets (D10). */
export async function minutesUse(db: Conn, projectId: string): Promise<MinutesUse> {
  const [[p], projectDefault, projectUsed, deptUsed, deptBudget] = await Promise.all([
    db
      .select({ runnerMinutesBudget: projects.runnerMinutesBudget, runnerMinutesFollowDefault: projects.runnerMinutesFollowDefault })
      .from(projects)
      .where(eq(projects.id, projectId)),
    projectMinutesDefault(db),
    monthMinutes(db, projectId),
    monthMinutes(db, null),
    departmentMinutesBudget(db),
  ])
  const own = projectMinutesLimit(p ?? { runnerMinutesBudget: null, runnerMinutesFollowDefault: true }, projectDefault)
  return { project: { used: projectUsed, budget: own.limit, source: own.source }, department: { used: deptUsed, budget: deptBudget } }
}

const spent = (u: { used: number; budget: number | null }) => u.budget !== null && u.used >= u.budget

/** Is the project's or the department's budget spent? (100%: no new run starts, a running one is stopped.) */
export const overBudget = (u: MinutesUse): boolean => spent(u.project) || spent(u.department)

/** The limit that is spent: the project's own first. Only when `overBudget`. */
export const spentLimit = (u: MinutesUse): { used: number; budget: number | null } => (spent(u.project) ? u.project : u.department)

export const minutesLevel = (u: { used: number; budget: number | null }): RunnerMinutesLevel =>
  spent(u) ? 'used_up' : u.budget !== null && u.used >= u.budget * RUNNER_MINUTES_WARN_RATIO ? 'near' : 'ok'

/** What people see of `minutesUse`: the department's total only to admins, or when it is (nearly) what stops the work. */
export async function minutesUseView(db: Conn, me: { isAdmin: boolean }, projectId: string): Promise<RunnerMinutesUse> {
  const u = await minutesUse(db, projectId)
  const dept = minutesLevel(u.department)
  return {
    projectId,
    used: u.project.used,
    limit: u.project.budget,
    source: u.project.source,
    level: minutesLevel(u.project),
    department: me.isAdmin || dept !== 'ok' ? { used: u.department.used, limit: u.department.budget, level: dept } : null,
    canChange: me.isAdmin,
  }
}

/**
 * Tells the project's PMs (and admins, for the department budget) once a month per level and limit when runner minutes
 * pass 80% or run out: after a limit was raised, the new one warns again. Call inside the transaction that recorded the minutes.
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
      .select({ id: projectMembers.personId, isAdmin: people.isAdmin })
      .from(projectMembers)
      .innerJoin(people, eq(people.id, projectMembers.personId))
      .where(and(eq(projectMembers.projectId, projectId), sql`'PM' = any(${projectMembers.roles})`))
    for (const { id, isAdmin } of pms) {
      await notify(ctx, {
        personId: id,
        kind: 'budget_alert',
        title:
          pl === 'warning'
            ? `นาทีของ runner โครงการ ${project?.name ?? ''} ใช้ไปแล้วเกิน 80%`
            : `นาทีของ runner โครงการ ${project?.name ?? ''} หมดแล้ว: งานของ agent จะหยุดจนถึงเดือนหน้า`,
        body: `ใช้ไป ${u.project.used} จาก ${u.project.budget} นาที (${month}) ${isAdmin ? 'เพิ่มได้ในหน้านี้' : 'ผู้ดูแลระบบเป็นผู้เพิ่มได้'}`,
        link: `/projects/${projectId}?tab=ai`,
        dedupeKey: `runner-minutes:${projectId}:${month}:${pl}:${u.project.budget}`,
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
        body: `ใช้ไป ${u.department.used} จาก ${u.department.budget} นาที (${month}) เพิ่มได้ในหน้านี้`,
        link: '/admin/settings/ai',
        dedupeKey: `dept-runner-minutes:${month}:${dl}:${u.department.budget}`,
      })
    }
  }
}
