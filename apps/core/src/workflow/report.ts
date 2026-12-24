import {
  durations,
  isExtensionOnlyTemplate,
  libraryStep,
  type LocalizedText,
  type Me,
  type WorkflowReport,
  type WorkflowTemplateDef,
} from '@yoda/shared'
import { and, asc, eq, gte, inArray, ne, sql } from 'drizzle-orm'
import { forbidden } from '../auth/plugin.js'
import type { Db } from '../db/client.js'
import { events, projectMembers, projects, stepSuggestions, workflowChoices, workflowTemplates, workItems } from '../db/schema.js'
import { liveWorkflows } from './catalog.js'
import { calibrationOf } from './select.js'

/**
 * ภาพรวมขั้นตอนงาน (workflow customization §9.3): how each workflow runs in the projects `me` looks after. Admins see
 * every project; a PM sees the projects they are PM of; others are refused. Numbers only, no request text.
 *
 * - Cycle time: from an item's creation to `work_item.done`, per the workflow the item runs now.
 * - Time per step: from entering a step to leaving it (advance or skip), read from the item's events; an item's steps
 *   stop counting once it switched workflow (they belong to the old one).
 * - Picks: the AI's workflow suggestions decided in the period, and how many a person corrected (at creation or by a
 *   later switch).
 */
export async function workflowReport(db: Db, me: Me, q: { projectId?: string | null; days: number }): Promise<WorkflowReport> {
  const scope = await reportProjects(db, me, q.projectId ?? null)
  const since = sql`now() - make_interval(days => ${q.days})`
  const empty: WorkflowReport = { days: q.days, projectId: q.projectId ?? null, workflows: [], projects: [], stepSuggestions: { skip: {}, add: {} }, unused: [], alwaysSkipped: [] }
  if (!scope.length) return empty
  const ids = scope.map((p) => p.id)

  const items = await db
    .select({ id: workItems.id, state: workItems.state, createdAt: workItems.createdAt, key: workflowTemplates.key, def: workflowTemplates.definition })
    .from(workItems)
    .innerJoin(workflowTemplates, eq(workflowTemplates.id, workItems.templateId))
    .where(and(inArray(workItems.projectId, ids), gte(workItems.createdAt, since)))
    .orderBy(asc(workItems.createdAt))
    .limit(5000)
  const itemIds = items.map((i) => i.id)
  const evs = itemIds.length
    ? await db
        .select({ workItemId: events.workItemId, type: events.type, payload: events.payload, createdAt: events.createdAt })
        .from(events)
        .where(
          and(
            inArray(events.workItemId, itemIds),
            inArray(events.type, ['work_item.step_advanced', 'work_item.step_skipped', 'work_item.steps_reordered', 'work_item.done', 'work_item.workflow_switched', 'task.sla_breached']),
          ),
        )
        .orderBy(asc(events.seq))
    : []
  const byItem = new Map<string, typeof evs>()
  for (const e of evs) byItem.set(e.workItemId!, [...(byItem.get(e.workItemId!) ?? []), e])

  type Acc = {
    name: LocalizedText
    def: WorkflowTemplateDef
    started: number
    done: number
    cycle: number[]
    steps: Map<string, { hours: number[]; skipped: number; passed: number }>
    picks: { suggested: number; decided: number; corrected: number }
    switchedAway: number
    slaBreaches: number
  }
  const acc = new Map<string, Acc>()
  const of = (key: string, def: WorkflowTemplateDef): Acc => {
    let a = acc.get(key)
    if (!a) {
      a = { name: def.name, def, started: 0, done: 0, cycle: [], steps: new Map(), picks: { suggested: 0, decided: 0, corrected: 0 }, switchedAway: 0, slaBreaches: 0 }
      acc.set(key, a)
    }
    return a
  }
  const switchedFrom = new Map<string, number>()
  const hours = (from: Date, to: Date) => Math.max(0, (to.getTime() - from.getTime()) / 3_600_000)

  for (const it of items) {
    const a = of(it.key, it.def as WorkflowTemplateDef)
    a.started++
    const list = byItem.get(it.id) ?? []
    let enteredAt = it.createdAt
    let switched = false
    const step = (key: string) => {
      let s = a.steps.get(key)
      if (!s) a.steps.set(key, (s = { hours: [], skipped: 0, passed: 0 }))
      return s
    }
    for (const e of list) {
      const p = (e.payload ?? {}) as Record<string, unknown>
      if (e.type === 'work_item.workflow_switched') {
        switched = true
        if (typeof p.from === 'string') switchedFrom.set(p.from, (switchedFrom.get(p.from) ?? 0) + 1)
        enteredAt = e.createdAt
        continue
      }
      if (e.type === 'task.sla_breached') {
        a.slaBreaches++
        continue
      }
      if (e.type === 'work_item.done') {
        a.done++
        a.cycle.push(hours(it.createdAt, e.createdAt))
        continue
      }
      if (switched) continue
      if (e.type === 'work_item.step_advanced' && typeof p.from === 'string') {
        const s = step(p.from)
        s.passed++
        s.hours.push(hours(enteredAt, e.createdAt))
        enteredAt = e.createdAt
      } else if (e.type === 'work_item.step_skipped' && typeof p.step === 'string') {
        step(p.step).skipped++
        enteredAt = e.createdAt
      } else if (e.type === 'work_item.steps_reordered' && p.to !== p.from) {
        enteredAt = e.createdAt
      }
    }
  }

  const choices = await db
    .select({
      key: workflowChoices.suggestedKey,
      decided: sql<number>`count(*) filter (where ${workflowChoices.chosenKey} is not null)::int`,
      corrected: sql<number>`count(*) filter (where ${workflowChoices.corrected})::int`,
      suggested: sql<number>`count(*)::int`,
    })
    .from(workflowChoices)
    .where(and(inArray(workflowChoices.projectId, ids), ne(workflowChoices.source, 'switch'), gte(workflowChoices.createdAt, since), sql`${workflowChoices.suggestedKey} is not null`))
    .groupBy(workflowChoices.suggestedKey)
  const live = new Map<string, WorkflowTemplateDef>()
  for (const p of q.projectId ? [q.projectId] : [null, ...ids]) {
    for (const w of await liveWorkflows(db, p)) if (!isExtensionOnlyTemplate(w.key) && !live.has(w.key)) live.set(w.key, w.def)
  }
  for (const c of choices) {
    const def = live.get(c.key!) ?? acc.get(c.key!)?.def
    if (!def) continue
    const a = of(c.key!, def)
    a.picks = { suggested: c.suggested, decided: c.decided, corrected: c.corrected }
  }
  for (const [key, n] of switchedFrom) {
    const def = live.get(key) ?? acc.get(key)?.def
    if (def) of(key, def).switchedAway += n
  }

  const stepName = (def: WorkflowTemplateDef, key: string): LocalizedText =>
    def.steps.find((s) => s.key === key)?.name ?? (key.startsWith('added-') ? libraryStep(key.slice('added-'.length))?.name : undefined) ?? { th: key, en: key }
  const stepOrder = (def: WorkflowTemplateDef, key: string) => {
    const i = def.steps.findIndex((s) => s.key === key)
    return i < 0 ? 999 : i
  }
  const workflows = [...acc.entries()]
    .map(([key, a]) => ({
      key,
      name: a.name,
      started: a.started,
      done: a.done,
      cycle: durations(a.cycle),
      steps: [...a.steps.entries()]
        .sort((x, y) => stepOrder(a.def, x[0]) - stepOrder(a.def, y[0]))
        .map(([k, s]) => ({ key: k, name: stepName(a.def, k), durations: durations(s.hours), skipped: s.skipped, passed: s.passed })),
      picks: a.picks,
      switchedAway: a.switchedAway,
      slaBreaches: a.slaBreaches,
    }))
    .sort((x, y) => y.started - x.started || x.key.localeCompare(y.key))

  const perProject = await db
    .select({
      projectId: workflowChoices.projectId,
      decided: sql<number>`count(*) filter (where ${workflowChoices.chosenKey} is not null)::int`,
      corrected: sql<number>`count(*) filter (where ${workflowChoices.corrected})::int`,
    })
    .from(workflowChoices)
    .where(and(inArray(workflowChoices.projectId, ids), ne(workflowChoices.source, 'switch'), gte(workflowChoices.createdAt, since), sql`${workflowChoices.suggestedKey} is not null`))
    .groupBy(workflowChoices.projectId)
  const counts = new Map(perProject.map((r) => [r.projectId!, r]))
  const projectRows = []
  for (const p of scope) {
    projectRows.push({ projectId: p.id, name: p.name, decided: counts.get(p.id)?.decided ?? 0, corrected: counts.get(p.id)?.corrected ?? 0, calibration: await calibrationOf(db, p.id) })
  }

  const sugg = await db
    .select({ action: stepSuggestions.action, outcome: stepSuggestions.outcome, n: sql<number>`count(*)::int` })
    .from(stepSuggestions)
    .where(and(inArray(stepSuggestions.projectId, ids), gte(stepSuggestions.createdAt, since)))
    .groupBy(stepSuggestions.action, stepSuggestions.outcome)
  const stepSugg: WorkflowReport['stepSuggestions'] = { skip: {}, add: {} }
  for (const r of sugg) if (r.action === 'skip' || r.action === 'add') stepSugg[r.action][r.outcome] = r.n

  const used = new Set(items.map((i) => i.key))
  const unused = [...live.entries()].filter(([k]) => !used.has(k)).map(([key, def]) => ({ key, name: def.name })).sort((x, y) => x.key.localeCompare(y.key))
  const alwaysSkipped = workflows.flatMap((w) => w.steps.filter((s) => s.skipped >= 3 && s.passed === 0).map((s) => ({ key: w.key, step: s.key, name: s.name, count: s.skipped })))

  return { days: q.days, projectId: q.projectId ?? null, workflows, projects: projectRows, stepSuggestions: stepSugg, unused, alwaysSkipped }
}

/** The projects the report covers: one (its PMs and admins), or every one `me` is PM of (admins: all). */
async function reportProjects(db: Db, me: Me, projectId: string | null): Promise<{ id: string; name: string }[]> {
  if (!me.isStaff) throw forbidden()
  if (me.isAdmin) {
    return db
      .select({ id: projects.id, name: projects.name })
      .from(projects)
      .where(projectId ? eq(projects.id, projectId) : undefined)
      .orderBy(asc(projects.name))
  }
  const rows = await db
    .select({ id: projects.id, name: projects.name, roles: projectMembers.roles })
    .from(projectMembers)
    .innerJoin(projects, eq(projects.id, projectMembers.projectId))
    .where(and(eq(projectMembers.personId, me.id), projectId ? eq(projects.id, projectId) : undefined))
    .orderBy(asc(projects.name))
  const mine = rows.filter((r) => r.roles.includes('PM')).map(({ id, name }) => ({ id, name }))
  if (!mine.length) throw forbidden()
  return mine
}
