import { findTemplateTask, inferTaskView, taskOutput, type TemplateTask, type WorkflowTemplateDef, type WorkspaceKind } from '@yoda/shared'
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

/**
 * The workspace a task is worked in: its template's switch, else the one turned on for its template task (null: none).
 * 1.95.1: a design workspace turned on in a step (an item on a version from before 1.92.0) also opens from the step's
 * other design tasks that are a person's, a review or an approval (its DEV review and SA approval), to read and pin.
 */
export function workspaceKindOf(def: WorkflowTemplateDef | null | undefined, stepKey: string, templateTaskKey: string, bound: readonly BoundWorkspace[] = []): WorkspaceKind | null {
  const tt = findTemplateTask(def ?? undefined, stepKey, templateTaskKey)
  if (tt?.workspace) return tt.workspace
  const own = bound.find((b) => b.stepKey === stepKey && b.templateTaskKey === templateTaskKey)?.kind
  if (own) return own
  if (def && tt && tt.type !== 'ai' && enableKindOf(def, tt) === 'design' && bound.some((b) => b.kind === 'design' && b.stepKey === stepKey)) return 'design'
  return null
}

/**
 * Which workspace turning it on (`POST /tasks/:id/workspace/enable`) opens for a template task whose template has none
 * (null: none). 1.90.3, `requirements`: a team member's task with the requirements view. 1.95.1, `design`: a step of a
 * workflow version from before 1.92.0 (no task of the step has the design workspace) and a task of it that reads or
 * makes the design: a team member's task, a review or an approval with the design view or producing the design, or
 * the AI task that drafts the design (ร่างการออกแบบ).
 */
export function enableKindOf(def: WorkflowTemplateDef, tt: TemplateTask, stepKey?: string): WorkspaceKind | null {
  if (tt.workspace || tt.role === 'REQUESTER') return null
  const view = inferTaskView(tt)
  if (tt.type === 'human' && view === 'requirements') return 'requirements'
  const designs = view === 'design' || taskOutput(def, tt) === 'design'
  if (!designs) return null
  const step = def.steps.find((s) => (stepKey ? s.key === stepKey : s.tasks.includes(tt)))
  if (step?.tasks.some((t) => t.workspace === 'design')) return null
  return 'design'
}

/**
 * Where an item's workflow has the design workspace (1.95.1), for the work item page: `workspace` (a task of the step
 * has it: items started on 1.92.0 or later of New feature and Software change), `enable` (a design step from before
 * 1.92.0: turned on from that step's tasks) or `none` (no design step at all). With the step that holds it.
 */
export function designSupportOf(def: WorkflowTemplateDef | null | undefined): { mode: 'workspace' | 'enable' | 'none'; stepKey: string | null } {
  for (const s of def?.steps ?? []) if (s.tasks.some((t) => t.workspace === 'design')) return { mode: 'workspace', stepKey: s.key }
  for (const s of def?.steps ?? []) if (s.tasks.some((t) => enableKindOf(def!, t, s.key) === 'design')) return { mode: 'enable', stepKey: s.key }
  return { mode: 'none', stepKey: null }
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
  if (!def || !step || !tt || tt.type !== 'ai') return null
  for (const t of step.tasks) {
    if (t.type === 'ai' || !t.dependsOn.includes(templateTaskKey)) continue
    const kind = workspaceKindOf(def, stepKey, t.key, bound)
    if (kind) return { kind, templateTaskKey: t.key }
  }
  // 1.95.1: the design draft of a step whose design workspace was turned on (a version from before 1.92.0).
  const on = enableKindOf(def, tt, stepKey) === 'design' ? bound.find((b) => b.kind === 'design' && b.stepKey === stepKey) : undefined
  return on ? { kind: 'design', templateTaskKey: on.templateTaskKey } : null
}
