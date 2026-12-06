import { findTemplateTask, inferTaskView, TaskTips, tipTag, type Me } from '@yoda/shared'
import { and, desc, eq, ilike, isNull, or } from 'drizzle-orm'
import type { Db } from '../db/client.js'
import { knowledgeEntries, tasks, workItems } from '../db/schema.js'
import { visibleTo } from '../knowledge/service.js'
import { templateById } from '../workflow/seed.js'
import { definitionOf } from '../work/engine.js'

/** At most this many tips on a task. */
export const TIPS_MAX = 3

/** The tip's text without its `#tip-…` tags, on one line. */
const untag = (s: string) => s.replace(/#tip-[a-z-]+/gi, ' ').replace(/\s+/g, ' ').trim()

/**
 * Learning tips for a task (task views §6.4): confirmed knowledge entries of the department or of the task's project
 * that carry the view's tag (`#tip-requirements`, …) in their title or body, newest first, and only those `me` may
 * read. Departments write them once; nothing here goes to the AI.
 */
export async function taskTips(db: Db, me: Me, taskId: string): Promise<TaskTips> {
  const [row] = await db
    .select({ task: tasks, item: workItems })
    .from(tasks)
    .innerJoin(workItems, eq(workItems.id, tasks.workItemId))
    .where(eq(tasks.id, taskId))
  if (!row) return { tips: [] }
  const def = row.task.templateId ? await templateById(db, row.task.templateId) : await db.transaction((tx) => definitionOf(tx, row.item))
  const tt = findTemplateTask(def ?? undefined, row.task.stepKey, row.task.templateTaskKey)
  const view = tt ? (tt.view ?? inferTaskView(tt)) : 'text'
  const tag = `%${tipTag(view)}%`
  const rows = await db
    .select({ id: knowledgeEntries.id, title: knowledgeEntries.title, body: knowledgeEntries.body, projectId: knowledgeEntries.projectId })
    .from(knowledgeEntries)
    .where(
      and(
        isNull(knowledgeEntries.supersededAt),
        eq(knowledgeEntries.status, 'confirmed'),
        or(eq(knowledgeEntries.scope, 'department'), and(eq(knowledgeEntries.scope, 'project'), eq(knowledgeEntries.projectId, row.task.projectId))),
        or(ilike(knowledgeEntries.title, tag), ilike(knowledgeEntries.body, tag)),
        visibleTo(me),
      ),
    )
    .orderBy(desc(knowledgeEntries.createdAt))
    .limit(TIPS_MAX)
  return TaskTips.parse({
    tips: rows.map((r) => ({
      entryId: r.id,
      title: untag(r.title).slice(0, 200) || r.title.slice(0, 200),
      teaser: untag(r.body.split('\n').find((l) => untag(l)) ?? '').replace(/[#*_`>]/g, '').slice(0, 200),
      department: r.projectId === null,
      projectId: r.projectId,
    })),
  })
}
