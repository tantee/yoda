import { WorkflowPolicy, type WorkflowScope, type WorkflowTemplateDef } from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNull, or, type SQL } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { departmentSettings, workflowRegistry, workflowTemplates } from '../db/schema.js'

type Conn = Db | Tx

/**
 * Which workflows exist where (workflow customization §6.1): built-in ones for everyone unless the department hides
 * them, department ones for every project, a project's own only for that project; archived ones for nobody new.
 * Every list of "the latest version of each workflow" goes through here.
 */

export type LiveWorkflow = { id: string; key: string; version: number; def: WorkflowTemplateDef; scope: WorkflowScope; projectId: string | null }

/** The department's workflow policy (D5); the defaults when the row is missing. */
export async function workflowPolicy(db: Conn): Promise<WorkflowPolicy> {
  const [row] = await db.select({ p: departmentSettings.workflowPolicy }).from(departmentSettings).where(eq(departmentSettings.id, 1))
  return WorkflowPolicy.parse(row?.p ?? {})
}

/**
 * The latest published version of every workflow visible in `projectId` (null: department-wide, no project's own),
 * sorted by key. `includeHidden` keeps built-ins the department hides (settings screens list them).
 */
export async function liveWorkflows(
  db: Conn,
  projectId: string | null,
  opts: { includeHidden?: boolean; policy?: WorkflowPolicy; keys?: string[] } = {},
): Promise<LiveWorkflow[]> {
  const visible: SQL = projectId
    ? (or(isNull(workflowRegistry.projectId), eq(workflowRegistry.projectId, projectId)) as SQL)
    : isNull(workflowRegistry.projectId)
  const rows = await db
    .select({
      id: workflowTemplates.id,
      key: workflowTemplates.key,
      version: workflowTemplates.version,
      definition: workflowTemplates.definition,
      scope: workflowRegistry.scope,
      projectId: workflowRegistry.projectId,
    })
    .from(workflowTemplates)
    .leftJoin(workflowRegistry, eq(workflowRegistry.key, workflowTemplates.key))
    .where(
      and(
        isNull(workflowRegistry.archivedAt),
        visible,
        opts.keys ? inArray(workflowTemplates.key, opts.keys.length ? opts.keys : ['']) : undefined,
      ),
    )
    .orderBy(asc(workflowTemplates.key), desc(workflowTemplates.version))
  const hidden = opts.includeHidden ? new Set<string>() : new Set((opts.policy ?? (await workflowPolicy(db))).hidden)
  const out: LiveWorkflow[] = []
  const seen = new Set<string>()
  for (const r of rows) {
    if (seen.has(r.key)) continue
    seen.add(r.key)
    const scope = (r.scope ?? 'builtin') as WorkflowScope
    if (scope === 'builtin' && hidden.has(r.key)) continue
    out.push({ id: r.id, key: r.key, version: r.version, def: r.definition as WorkflowTemplateDef, scope, projectId: r.projectId ?? null })
  }
  return out
}
