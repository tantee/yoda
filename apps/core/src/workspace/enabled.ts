import { findTemplateTask, type WorkflowTemplateDef, type WorkspaceKind } from '@yoda/shared'
import { eq, inArray } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { tasks, workspaces } from '../db/schema.js'

type Conn = Db | Tx

/**
 * Which template task of a work item its workspace is worked on (1.90.3): the template task of the task the workspace
 * is bound to. A work item on a workflow version from before 1.89.0 has no `workspace` on its tasks; a PM or the BA
 * turns the workspace on for the BA's task (`POST /tasks/:id/workspace/enable`), which opens the workspace bound to that
 * task. That binding then counts as the switch for that template task, as `TemplateTask.workspace` does.
 */
export type BoundWorkspace = { kind: WorkspaceKind; stepKey: string; templateTaskKey: string }

export async function boundWorkspaces(db: Conn, workItemIds: readonly string[]): Promise<Map<string, BoundWorkspace[]>> {
  const out = new Map<string, BoundWorkspace[]>()
  const ids = [...new Set(workItemIds)]
  if (!ids.length) return out
  const rows = await db
    .select({ workItemId: workspaces.workItemId, kind: workspaces.kind, stepKey: tasks.stepKey, templateTaskKey: tasks.templateTaskKey })
    .from(workspaces)
    .innerJoin(tasks, eq(tasks.id, workspaces.taskId))
    .where(inArray(workspaces.workItemId, ids))
  for (const r of rows) {
    const list = out.get(r.workItemId) ?? []
    list.push({ kind: r.kind as WorkspaceKind, stepKey: r.stepKey, templateTaskKey: r.templateTaskKey })
    out.set(r.workItemId, list)
  }
  return out
}

/** The workspace a task is worked in: its template's switch, else the one turned on for its template task (null: none). */
export function workspaceKindOf(def: WorkflowTemplateDef | null | undefined, stepKey: string, templateTaskKey: string, bound: readonly BoundWorkspace[] = []): WorkspaceKind | null {
  const tt = findTemplateTask(def ?? undefined, stepKey, templateTaskKey)
  if (tt?.workspace) return tt.workspace
  return bound.find((b) => b.stepKey === stepKey && b.templateTaskKey === templateTaskKey)?.kind ?? null
}

/**
 * The workspace an AI draft task seeds (1.90.3): a person's task of the same step that depends on the draft and is
 * worked in a workspace (*ร่างข้อกำหนด* → *ทำข้อกำหนดให้ชัดเจน*). Its page links to that workspace; null: none.
 */
export function draftWorkspaceOf(
  def: WorkflowTemplateDef | null | undefined,
  stepKey: string,
  templateTaskKey: string,
  bound: readonly BoundWorkspace[] = [],
): { kind: WorkspaceKind; templateTaskKey: string } | null {
  const step = def?.steps.find((s) => s.key === stepKey)
  const tt = step?.tasks.find((t) => t.key === templateTaskKey)
  if (!step || !tt || tt.type !== 'ai') return null
  for (const t of step.tasks) {
    if (t.type === 'ai' || !t.dependsOn.includes(templateTaskKey)) continue
    const kind = workspaceKindOf(def, stepKey, t.key, bound)
    if (kind) return { kind, templateTaskKey: t.key }
  }
  return null
}
