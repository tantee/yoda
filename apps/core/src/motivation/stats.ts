import { MyStats, type Badge, type Me, type MonthStats, type TaskViewData } from '@yoda/shared'
import { and, desc, eq, sql } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { departmentSettings, taskKudos, tasks } from '../db/schema.js'
import { kudosView } from './kudos.js'

// The subqueries name the outer row as "tasks" explicitly: drizzle leaves columns unqualified in a one-table select.

/**
 * The caller's own progress (task views phase D, D9): tasks done, accepted the first time and kudos received, this
 * month and the five before it, with the latest kudos. Badges and a weekly streak (D10) only while the admin switch is
 * on. There is no parameter for whose stats: they are always `me`'s, so nobody can read another person's.
 */

const BKK = 7 * 60 * 60 * 1000
const bkk = (d: Date) => new Date(d.getTime() + BKK)
export const monthKey = (d: Date): string => {
  const b = bkk(d)
  return `${b.getUTCFullYear()}-${String(b.getUTCMonth() + 1).padStart(2, '0')}`
}
/** The Monday (Bangkok) that starts `d`'s week, as a day number. */
const weekKey = (d: Date): number => {
  const day = Math.floor(bkk(d).getTime() / 86_400_000)
  // 1970-01-01 was a Thursday: day 0 → Thursday, so Monday-based weekday = (day + 3) % 7.
  return day - ((day + 3) % 7)
}

/** The six months up to `now`, oldest first. */
function lastMonths(now: Date): string[] {
  const b = bkk(now)
  const out: string[] = []
  for (let i = 5; i >= 0; i--) {
    const d = new Date(Date.UTC(b.getUTCFullYear(), b.getUTCMonth() - i, 1))
    out.push(`${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`)
  }
  return out
}

export async function badgesOn(db: Db): Promise<boolean> {
  const [row] = await db.select({ badges: departmentSettings.badges }).from(departmentSettings).where(eq(departmentSettings.id, 1))
  return row?.badges ?? false
}

type Done = { acceptedAt: Date; firstTime: boolean; data: TaskViewData | null }

/** Weeks in a row with a task done, counting this week, or the last one when nothing is done yet this week. */
export function streakWeeks(done: readonly Date[], now: Date): number {
  const weeks = new Set(done.map(weekKey))
  let w = weekKey(now)
  if (!weeks.has(w)) w -= 7
  let n = 0
  while (weeks.has(w)) {
    n++
    w -= 7
  }
  return n
}

/** Badges for craft (D10), from the person's accepted tasks (oldest first) and the kudos they received. */
export function badgesOf(done: readonly Done[], kudosAt: readonly Date[]): Badge[] {
  const iso = (d: Date | undefined) => (d ? d.toISOString() : null)
  const criteria = done.find(
    (t) => t.data?.view === 'requirements' && t.data.stories.length > 0 && t.data.stories.every((s) => s.ac.some((a) => a.text.trim())),
  )
  const first = done.filter((t) => t.firstTime)
  const evidence = done.find((t) => {
    if (t.data?.view !== 'verify') return false
    const failed = t.data.cases.filter((c) => c.status === 'fail')
    return failed.length > 0 && failed.every((c) => (c.evidence?.length ?? 0) + (c.defects?.length ?? 0) > 0)
  })
  const kudos = [...kudosAt].sort((a, b) => a.getTime() - b.getTime())
  return [
    { key: 'first-criteria', earnedAt: iso(criteria?.acceptedAt), progress: null },
    { key: 'first-pass-10', earnedAt: iso(first[9]?.acceptedAt), progress: { n: Math.min(first.length, 10), of: 10 } },
    { key: 'first-kudos', earnedAt: iso(kudos[0]), progress: null },
    { key: 'evidence', earnedAt: iso(evidence?.acceptedAt), progress: null },
  ]
}

export async function myStats(db: Db, me: Me, now = new Date()): Promise<MyStats> {
  const rows = await db
    .select({
      acceptedAt: sql<Date>`coalesce((select max(e.created_at) from events e where e.task_id = "tasks"."id" and e.type = 'task.accepted'), "tasks"."updated_at")`.mapWith(
        (v: string | Date) => new Date(v),
      ),
      redone: sql<boolean>`exists (select 1 from tasks t2 where t2.work_item_id = "tasks"."work_item_id" and t2.template_task_key = "tasks"."template_task_key" and t2.attempt > "tasks"."attempt")`,
      data: sql<TaskViewData | null>`${tasks.result}->'data'`,
    })
    .from(tasks)
    .where(and(eq(tasks.assigneeId, me.id), eq(tasks.state, 'accepted'), eq(tasks.executor, 'human')))
    .orderBy(desc(tasks.updatedAt))
    .limit(2000)
  const done: Done[] = rows
    .map((r) => ({ acceptedAt: r.acceptedAt, firstTime: !r.redone, data: r.data ?? null }))
    .sort((a, b) => a.acceptedAt.getTime() - b.acceptedAt.getTime())

  const kudosRows = await db.select().from(taskKudos).where(eq(taskKudos.receiverId, me.id)).orderBy(desc(taskKudos.createdAt)).limit(1000)

  const keys = lastMonths(now)
  const months: MonthStats[] = keys.map((month) => {
    const inMonth = done.filter((t) => monthKey(t.acceptedAt) === month)
    return {
      month,
      done: inMonth.length,
      firstTime: inMonth.filter((t) => t.firstTime).length,
      kudos: kudosRows.filter((k) => monthKey(k.createdAt) === month).length,
    }
  })
  const on = await badgesOn(db)
  return MyStats.parse({
    month: months.at(-1),
    months,
    recent: await kudosView(db, kudosRows.slice(0, 5)),
    badges: on
      ? {
          streakWeeks: streakWeeks(
            done.map((t) => t.acceptedAt),
            now,
          ),
          items: badgesOf(
            done,
            kudosRows.map((k) => k.createdAt),
          ),
        }
      : null,
  })
}
