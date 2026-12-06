import { findTemplateTask, TaskKudos, type KudosInput, type Me, type WorkflowTemplateDef } from '@yoda/shared'
import { and, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { people, projectMembers, taskKudos, tasks, workflowTemplates, workItems } from '../db/schema.js'
import { notify } from '../notifications/service.js'
import type { WorkCtx } from '../work/context.js'

type Conn = Db | Tx
type TaskRow = typeof tasks.$inferSelect

/**
 * ทำได้ดี / ขอบคุณทีม (task views phase D, D9). Given with an approval, it goes to the people whose work the approval
 * covers: a reviewer's or approver's kudos to the latest accepted attempt of each task the approving task depends on
 * (done by a person, not the giver); a requester's thanks to each staff member who did a task of the item (their
 * latest one). Nobody else learns of it except the project's PMs; it is never counted for anyone but its receiver.
 */
export async function recordKudos(ctx: WorkCtx, me: Me, from: TaskRow, def: WorkflowTemplateDef | null, input: KudosInput): Promise<number> {
  const { tx } = ctx
  const thanks = from.role === 'REQUESTER'
  const praised: TaskRow[] = []
  if (thanks) {
    const rows = await tx
      .select()
      .from(tasks)
      .where(
        and(
          eq(tasks.workItemId, from.workItemId),
          eq(tasks.state, 'accepted'),
          eq(tasks.executor, 'human'),
          ne(tasks.role, 'REQUESTER'),
          isNull(tasks.supersededAt),
        ),
      )
      .orderBy(desc(tasks.updatedAt))
    const seen = new Set<string>()
    for (const r of rows) {
      if (!r.assigneeId || r.assigneeId === me.id || seen.has(r.assigneeId)) continue
      seen.add(r.assigneeId)
      praised.push(r)
    }
  } else {
    const deps = findTemplateTask(def ?? undefined, from.stepKey, from.templateTaskKey)?.dependsOn ?? []
    for (const key of deps) {
      const [prev] = await tx
        .select()
        .from(tasks)
        .where(and(eq(tasks.workItemId, from.workItemId), eq(tasks.templateTaskKey, key)))
        .orderBy(desc(tasks.attempt))
        .limit(1)
      if (prev && prev.state === 'accepted' && prev.executor === 'human' && prev.assigneeId && prev.assigneeId !== me.id) praised.push(prev)
    }
  }
  if (!praised.length) return 0
  const rows = await tx
    .insert(taskKudos)
    .values(
      praised.slice(0, 20).map((t) => ({
        kind: thanks ? 'thanks' : 'kudos',
        projectId: from.projectId,
        workItemId: from.workItemId,
        taskId: t.id,
        fromTaskId: from.id,
        giverId: me.id,
        receiverId: t.assigneeId!,
        tags: [...new Set(input.tags)],
        note: input.note,
      })),
    )
    .onConflictDoNothing()
    .returning({ id: taskKudos.id, taskId: taskKudos.taskId, receiverId: taskKudos.receiverId })
  const [item] = await tx.select({ title: workItems.title }).from(workItems).where(eq(workItems.id, from.workItemId))
  for (const r of rows) {
    await notify(ctx, {
      personId: r.receiverId,
      kind: 'kudos',
      title: thanks ? `ขอบคุณทีม จาก ${me.displayName}` : `ทำได้ดี จาก ${me.displayName}`,
      body: item?.title ?? '',
      link: `/todo/${r.taskId}`,
      dedupeKey: `kudos:${r.id}`,
    })
  }
  return rows.length
}

/** Task titles from their workflow (the attempt's own version, else the item's), for kudos lists. */
async function taskTitles(db: Conn, ids: string[]): Promise<Map<string, { title: { th: string; en: string }; item: string }>> {
  if (!ids.length) return new Map()
  const rows = await db
    .select({ id: tasks.id, stepKey: tasks.stepKey, key: tasks.templateTaskKey, own: tasks.templateId, itemTemplate: workItems.templateId, item: workItems.title })
    .from(tasks)
    .innerJoin(workItems, eq(workItems.id, tasks.workItemId))
    .where(inArray(tasks.id, ids))
  const tids = [...new Set(rows.flatMap((r) => [r.own, r.itemTemplate]).filter((x): x is string => !!x))]
  const defs = tids.length ? await db.select().from(workflowTemplates).where(inArray(workflowTemplates.id, tids)) : []
  const byId = new Map(defs.map((d) => [d.id, d.definition as WorkflowTemplateDef]))
  return new Map(
    rows.map((r) => {
      const def = byId.get(r.own ?? r.itemTemplate ?? '')
      const tt = findTemplateTask(def, r.stepKey, r.key)
      return [r.id, { title: tt?.title ?? { th: r.key, en: r.key }, item: r.item }]
    }),
  )
}

/**
 * Kudos rows as their readers see them (names, task and item titles). A requester (`staff: false`) reading the thanks
 * they gave sees no internal task: the title is left empty and the task is their own acceptance task.
 */
export async function kudosView(db: Conn, rows: (typeof taskKudos.$inferSelect)[], viewer: { staff: boolean } = { staff: true }): Promise<TaskKudos[]> {
  if (!rows.length) return []
  const ids = [...new Set(rows.flatMap((r) => [r.giverId, r.receiverId]))]
  const names = new Map((await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, ids))).map((p) => [p.id, p.name]))
  const titles = viewer.staff ? await taskTitles(db, [...new Set(rows.map((r) => r.taskId))]) : new Map()
  return rows.map((r) =>
    TaskKudos.parse({
      id: r.id,
      kind: r.kind,
      taskId: viewer.staff ? r.taskId : r.fromTaskId,
      taskTitle: (viewer.staff && titles.get(r.taskId)?.title) || { th: '', en: '' },
      workItemTitle: titles.get(r.taskId)?.item ?? '',
      giver: { id: r.giverId, displayName: names.get(r.giverId) ?? '' },
      receiver: { id: r.receiverId, displayName: names.get(r.receiverId) ?? '' },
      tags: r.tags,
      note: r.note,
      createdAt: r.createdAt.toISOString(),
    }),
  )
}

/**
 * The kudos on a task (received on it, or given with it) that `me` may read: their own as receiver or giver, and
 * all of them in projects where `me` is a PM. Admins get no more than anyone else (D9: not for reporting).
 */
export async function taskKudosFor(db: Conn, me: Me, taskId: string): Promise<TaskKudos[]> {
  const pmOf = db
    .select({ id: projectMembers.projectId })
    .from(projectMembers)
    .where(and(eq(projectMembers.personId, me.id), sqlHasPm()))
  const rows = await db
    .select()
    .from(taskKudos)
    .where(
      and(
        or(eq(taskKudos.taskId, taskId), eq(taskKudos.fromTaskId, taskId)),
        or(eq(taskKudos.receiverId, me.id), eq(taskKudos.giverId, me.id), inArray(taskKudos.projectId, pmOf)),
      ),
    )
    .orderBy(desc(taskKudos.createdAt))
    .limit(50)
  return kudosView(db, rows, { staff: me.isStaff })
}

/** `project_members.roles` holds PM. */
function sqlHasPm() {
  return sql`'PM' = any(${projectMembers.roles})`
}
