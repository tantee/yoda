import type { CoordinatorAsk, CoordinatorPeriod, CoordinatorQuestion, CoordinatorWaiting } from '@yoda/shared'
import { and, eq, inArray, isNotNull, or, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import type { Db, Tx } from '../db/client.js'
import { agentRuns, agentTasks, discussions, events, people, tasks, toolApprovals, type workItems } from '../db/schema.js'
import { HOLDING_STATES, holdingDiscussions } from '../discussions/holding.js'
import { definitionOf } from '../work/engine.js'

/**
 * What a phase under way waits for people for, and how its time went (1.128.2). Read only: it decides nothing. The
 * discussion points come from the engine's own gate (`holdingDiscussions`).
 */

type Conn = Db | Tx
type Child = typeof workItems.$inferSelect
type TaskRow = typeof tasks.$inferSelect

const ACTIVE = ['proposed', 'open', 'in_progress', 'submitted']
const ENDED = ['task.accepted', 'task.rejected'] as const

/** An open AI task nobody holds: a runner or the AI takes it next, unless a question or a command approval parks it. */
const forMachine = (t: TaskRow) => t.executor === 'ai' && t.state === 'open' && !t.assigneeId
const parked = (t: TaskRow) => !!t.parkedDiscussionId || !!t.parkedApprovalId

export type Interval = { from: Date; to: Date; kind: 'work' | 'people' }

/**
 * The time from `from` to `to` in pieces that touch: `work` (AI or a runner ran) wins over `people` (someone had to do
 * or decide something); what neither covers is `idle` (in the queue, or nothing under way).
 */
export function periodsOf(from: Date, to: Date, intervals: Interval[]): CoordinatorPeriod[] {
  const start = from.getTime()
  const end = Math.max(start, to.getTime())
  const cut = intervals
    .map((i) => ({ kind: i.kind, from: Math.max(start, i.from.getTime()), to: Math.min(end, i.to.getTime()) }))
    .filter((i) => i.to > i.from)
  const marks = [...new Set([start, end, ...cut.flatMap((i) => [i.from, i.to])])].sort((a, b) => a - b)
  const out: { kind: CoordinatorPeriod['kind']; from: number; to: number }[] = []
  for (let n = 1; n < marks.length; n++) {
    const [a, b] = [marks[n - 1]!, marks[n]!]
    const here = cut.filter((i) => i.from <= a && i.to >= b)
    const kind = here.some((i) => i.kind === 'work') ? 'work' : here.length ? 'people' : 'idle'
    const last = out.at(-1)
    if (last?.kind === kind) last.to = b
    else out.push({ kind, from: a, to: b })
  }
  return out.map((p) => ({ kind: p.kind, from: new Date(p.from).toISOString(), to: new Date(p.to).toISOString() }))
}

export type PhaseTime = {
  /** Why people are needed now, in the order to show. */
  waiting: CoordinatorWaiting[]
  /** Nothing goes on until a person acts: no run under way and nothing in line for a runner or the AI. */
  waitsForPeople: boolean
  intervals: Interval[]
}

/** Per phase item (by its id). `asks` and `questions`: the coordinator's open ones, already read for the view. */
export async function phaseTimes(
  db: Conn,
  children: { child: Child; phaseId: string; running: boolean; held: boolean; gateHeld: boolean }[],
  asks: CoordinatorAsk[],
  questions: CoordinatorQuestion[],
  now: Date,
): Promise<Map<string, PhaseTime>> {
  const out = new Map<string, PhaseTime>()
  const ids = children.map((c) => c.child.id)
  if (!ids.length) return out
  const holding = await holdingDiscussions(db, ids)
  const proposed = alias(people, 'proposed')
  const rows = await db
    .select({ t: tasks, name: people.displayName, proposedName: proposed.displayName })
    .from(tasks)
    .leftJoin(people, eq(people.id, tasks.assigneeId))
    .leftJoin(proposed, eq(proposed.id, tasks.proposedAssigneeId))
    .where(inArray(tasks.workItemId, ids))
    .orderBy(tasks.createdAt, tasks.id)
  const taskItem = new Map(rows.map((r) => [r.t.id, r.t.workItemId]))
  const runs = await db
    .select({ taskId: agentRuns.taskId, itemId: agentTasks.workItemId, state: agentRuns.state, startedAt: agentRuns.startedAt, endedAt: agentRuns.endedAt })
    .from(agentRuns)
    .leftJoin(agentTasks, eq(agentTasks.id, agentRuns.agentTaskId))
    .where(or(inArray(agentRuns.taskId, db.select({ id: tasks.id }).from(tasks).where(inArray(tasks.workItemId, ids))), inArray(agentTasks.workItemId, ids)))
  const marks = await db
    .select({ taskId: events.taskId, type: events.type, at: sql<Date>`min(${events.createdAt})` })
    .from(events)
    .where(and(inArray(events.workItemId, ids), isNotNull(events.taskId), inArray(events.type, [...ENDED, 'task.assigned'])))
    .groupBy(events.taskId, events.type)
  const markOf = (taskId: string, types: readonly string[]) => {
    const at = marks.filter((m) => m.taskId === taskId && types.includes(m.type)).map((m) => new Date(m.at).getTime())
    return at.length ? new Date(Math.min(...at)) : null
  }
  const topics = await db
    .select({ itemId: discussions.workItemId, state: discussions.state, createdAt: discussions.createdAt, decidedAt: discussions.decidedAt, updatedAt: discussions.updatedAt })
    .from(discussions)
    .where(inArray(discussions.workItemId, ids))
  const approvals = await db
    .select({ taskId: toolApprovals.taskId })
    .from(toolApprovals)
    .where(and(inArray(toolApprovals.workItemId, ids), eq(toolApprovals.status, 'pending')))

  for (const { child, phaseId, running, held, gateHeld } of children) {
    const mine = rows.filter((r) => r.t.workItemId === child.id)
    const active = mine.filter((r) => !r.t.supersededAt && ACTIVE.includes(r.t.state))
    const myRuns = runs.filter((r) => (r.taskId ? taskItem.get(r.taskId) : r.itemId) === child.id)
    const liveTasks = new Set(myRuns.filter((r) => r.state === 'running').map((r) => r.taskId))
    const asking = new Set([...active.filter((r) => r.t.parkedApprovalId).map((r) => r.t.id), ...approvals.map((a) => a.taskId).filter((id) => active.some((r) => r.t.id === id))])

    const waiting: CoordinatorWaiting[] = []
    let waitsForPeople = false
    if (running && child.state === 'active') {
      const points = holding.get(child.id) ?? []
      if (points.length) waiting.push({ kind: 'discussions', discussions: points })
      for (const a of asks) if (a.phaseId === phaseId && a.state === 'open') waiting.push({ kind: 'question', person: a.askedToName })
      for (const q of questions) if (q.kind === 'proposal' && q.workItemId === child.id) waiting.push({ kind: 'proposal', proposalKind: q.proposalKind ?? 'other', workItemId: child.id })
      const people = active.filter((r) => !asking.has(r.t.id) && !liveTasks.has(r.t.id) && !forMachine(r.t))
      const def = people.length || asking.size ? await definitionOf(db as Tx, child) : null
      const titleOf = (t: TaskRow) => def?.steps.flatMap((s) => s.tasks).find((x) => x.key === t.templateTaskKey)?.title ?? { th: t.templateTaskKey, en: t.templateTaskKey }
      for (const r of active) if (asking.has(r.t.id)) waiting.push({ kind: 'approval', taskId: r.t.id, title: titleOf(r.t) })
      for (const r of people) waiting.push({ kind: 'task', taskId: r.t.id, title: titleOf(r.t), person: r.name ?? r.proposedName ?? null })
      // A run waiting for a person's answer to its command does not go on by itself.
      // Held (by a person, or while the coordinator asks) no runner takes its tasks, so what is in line does not count.
      const machine = [...liveTasks].some((id) => !id || !asking.has(id)) || gateHeld || (!held && active.some((r) => forMachine(r.t) && !parked(r.t) && !asking.has(r.t.id)))
      waitsForPeople = !machine && (held || waiting.length > 0)
    }

    const intervals: Interval[] = []
    for (const r of myRuns) intervals.push({ kind: 'work', from: r.startedAt, to: r.endedAt ?? now })
    for (const { t } of mine) {
      // A person's task counts from its opening; one the AI had, from when a person got it.
      const from = t.executor === 'human' ? t.createdAt : t.assigneeId ? markOf(t.id, ['task.assigned']) : null
      if (from) intervals.push({ kind: 'people', from, to: ACTIVE.includes(t.state) ? now : (markOf(t.id, ENDED) ?? t.updatedAt) })
    }
    for (const d of topics) {
      if (d.itemId !== child.id) continue
      const open = (HOLDING_STATES as readonly string[]).includes(d.state)
      intervals.push({ kind: 'people', from: d.createdAt, to: open ? now : (d.decidedAt ?? d.updatedAt) })
    }
    out.set(child.id, { waiting, waitsForPeople, intervals })
  }
  return out
}
