import {
  AGENT_PRESETS,
  checkWorkflow,
  effectiveTypeFloors,
  isExtensionOnlyTemplate,
  PolicyTag,
  REQUEST_TYPE_FLOORS,
  STAFF_AGENT_PRESETS,
  starterWorkflow,
  WORKFLOW_EXPORT_FORMAT,
  WorkflowExport,
  WorkflowPolicy,
  WorkflowTemplateDef,
  type AgentPresetKey,
  type LocalizedText,
  type Me,
  type WorkflowCheckContext,
  type WorkflowClone,
  type WorkflowDetail,
  type WorkflowEntry,
  type WorkflowList,
  type WorkflowMoveCandidate,
  type WorkflowMovePlan,
  type WorkflowMoveResult,
  type WorkflowPolicyView,
  type WorkflowProblem,
  type WorkflowScope,
  floorApprovalKeys,
} from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import { forbidden, HttpError, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import {
  agentPresets,
  departmentSettings,
  fileTemplates,
  people,
  projectMembers,
  phasePlans,
  projects,
  settingsAudit,
  tasks,
  workflowDrafts,
  workflowRegistry,
  workflowTemplates,
  workItems,
} from '../db/schema.js'
import { canSeeProject } from '../work/queries.js'
import { recordEvent, type WorkCtx } from '../work/context.js'
import { lockItem, progressWorkItem } from '../work/engine.js'
import { liveWorkflows, workflowPolicy } from './catalog.js'
import { builtIn } from '../agent-tasks/presets.js'

/**
 * Workflow customization, phase B (docs/design/workflow-customization-proposal.md §6): department workflows (admins)
 * and project workflows (the project's PMs and admins, D6) cloned from a built-in or started blank, edited as a
 * draft, checked (§6.4), published as immutable versions; open items stay on their version and move on request when
 * safe (D8); import and export JSON (§6.7). Every change is written to `settings_audit` (source `workflows`).
 */

type Conn = Db | Tx
type RegistryRow = typeof workflowRegistry.$inferSelect

const bad = (reason: string, extra: Record<string, unknown> = {}) => new HttpError(422, { error: 'bad_request', reason, ...extra })

// --- Permissions ------------------------------------------------------------------------------------------------

async function isProjectPm(db: Conn, me: Me, projectId: string): Promise<boolean> {
  const [m] = await db
    .select({ roles: projectMembers.roles })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.personId, me.id)))
  return !!m?.roles.includes('PM')
}

/** D6: admins edit department workflows; a project's PMs and admins edit its own; nobody edits a built-in. */
export async function mayEdit(db: Conn, me: Me, scope: WorkflowScope, projectId: string | null): Promise<boolean> {
  if (!me.isStaff || scope === 'builtin') return false
  if (me.isAdmin) return true
  return scope === 'project' && !!projectId && (await isProjectPm(db, me, projectId))
}

async function requireEditor(db: Conn, me: Me, scope: WorkflowScope, projectId: string | null): Promise<void> {
  if (!me.isStaff) throw forbidden()
  if (scope === 'project') {
    if (!projectId) throw bad('project_required')
    const [p] = await db.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId))
    if (!p || !(await canSeeProject(db, me, projectId))) throw notFound()
  }
  if (!(await mayEdit(db, me, scope, projectId))) throw forbidden()
}

/** The registry row of `key` that `me` may see (staff; a project's workflow only for those who see the project). */
async function visibleRow(db: Conn, me: Me, key: string): Promise<RegistryRow> {
  if (!me.isStaff) throw forbidden()
  const [row] = await db.select().from(workflowRegistry).where(eq(workflowRegistry.key, key))
  if (row) {
    if (row.projectId && !(await canSeeProject(db, me, row.projectId))) throw notFound()
    return row
  }
  // A key with versions but no registry row is built-in.
  const [t] = await db.select({ key: workflowTemplates.key }).from(workflowTemplates).where(eq(workflowTemplates.key, key)).limit(1)
  if (!t) throw notFound()
  return { key, scope: 'builtin', projectId: null, basedOnKey: null, basedOnVersion: null, archivedAt: null, createdBy: null, createdAt: new Date(0), updatedAt: new Date(0) }
}

async function editableRow(db: Conn, me: Me, key: string): Promise<RegistryRow> {
  const row = await visibleRow(db, me, key)
  await requireEditor(db, me, row.scope as WorkflowScope, row.projectId)
  return row
}

// --- Audit ------------------------------------------------------------------------------------------------------

async function audit(db: Conn, me: Me, action: string, key: string | null, newValue: Record<string, unknown>, oldValue?: Record<string, unknown>): Promise<void> {
  await db.insert(settingsAudit).values({
    actorPerson: me.id,
    actorLabel: me.displayName,
    source: 'workflows',
    action,
    key: key ? `workflow:${key}` : 'workflow-policy',
    newValue,
    oldValue: oldValue ?? null,
  })
}

// --- Reading ----------------------------------------------------------------------------------------------------

async function latestVersions(db: Conn, keys: string[]): Promise<Map<string, { version: number; def: WorkflowTemplateDef; createdAt: Date }>> {
  const out = new Map<string, { version: number; def: WorkflowTemplateDef; createdAt: Date }>()
  if (!keys.length) return out
  const rows = await db
    .select({ key: workflowTemplates.key, version: workflowTemplates.version, definition: workflowTemplates.definition, createdAt: workflowTemplates.createdAt })
    .from(workflowTemplates)
    .where(inArray(workflowTemplates.key, keys))
    .orderBy(asc(workflowTemplates.key), desc(workflowTemplates.version))
  for (const r of rows) if (!out.has(r.key)) out.set(r.key, { version: r.version, def: r.definition as WorkflowTemplateDef, createdAt: r.createdAt })
  return out
}

async function openItemCounts(db: Conn, keys: string[]): Promise<Map<string, number>> {
  if (!keys.length) return new Map()
  const rows = await db
    .select({ key: workflowTemplates.key, n: sql<number>`count(*)::int` })
    .from(workItems)
    .innerJoin(workflowTemplates, eq(workflowTemplates.id, workItems.templateId))
    .where(and(eq(workItems.state, 'active'), inArray(workflowTemplates.key, keys)))
    .groupBy(workflowTemplates.key)
  return new Map(rows.map((r) => [r.key, r.n]))
}

async function toEntries(db: Conn, me: Me, rows: RegistryRow[], policy: WorkflowPolicy): Promise<WorkflowEntry[]> {
  const keys = rows.map((r) => r.key)
  const baseKeys = [...new Set(rows.map((r) => r.basedOnKey).filter((k): k is string => !!k))]
  const [latest, bases, drafts, counts, projectNames] = await Promise.all([
    latestVersions(db, keys),
    latestVersions(db, baseKeys),
    keys.length ? db.select().from(workflowDrafts).where(inArray(workflowDrafts.key, keys)) : Promise.resolve([]),
    openItemCounts(db, keys),
    (async () => {
      const ids = [...new Set(rows.map((r) => r.projectId).filter((x): x is string => !!x))]
      if (!ids.length) return new Map<string, string>()
      const ps = await db.select({ id: projects.id, name: projects.name }).from(projects).where(inArray(projects.id, ids))
      return new Map(ps.map((p) => [p.id, p.name]))
    })(),
  ])
  const draftOf = new Map(drafts.map((d) => [d.key, d]))
  const hidden = new Set(policy.hidden)
  const editable = new Map<string, boolean>()
  const out: WorkflowEntry[] = []
  for (const r of rows) {
    const pub = latest.get(r.key)
    const draft = draftOf.get(r.key)
    const def = pub?.def ?? (draft?.definition as WorkflowTemplateDef | undefined)
    if (!def) continue
    const scope = r.scope as WorkflowScope
    const ek = `${scope}:${r.projectId ?? ''}`
    if (!editable.has(ek)) editable.set(ek, await mayEdit(db, me, scope, r.projectId))
    const base = r.basedOnKey ? bases.get(r.basedOnKey) : undefined
    const updated = [r.updatedAt, draft?.updatedAt, pub?.createdAt].filter((d): d is Date => !!d).sort((a, b) => b.getTime() - a.getTime())[0]!
    out.push({
      key: r.key,
      scope,
      projectId: r.projectId,
      projectName: r.projectId ? (projectNames.get(r.projectId) ?? null) : null,
      name: def.name,
      description: def.description ?? null,
      version: pub?.version ?? null,
      policyTags: def.policyTags ?? [],
      requestTypes: def.intake?.types.map((t) => t.type) ?? [],
      stepCount: def.steps.length,
      hasDraft: !!draft,
      archived: !!r.archivedAt,
      hidden: scope === 'builtin' && hidden.has(r.key),
      basedOn: r.basedOnKey && r.basedOnVersion ? { key: r.basedOnKey, version: r.basedOnVersion } : null,
      baseUpdate: base && r.basedOnVersion && base.version > r.basedOnVersion ? base.version : null,
      openItems: counts.get(r.key) ?? 0,
      canEdit: editable.get(ek)!,
      updatedAt: updated.toISOString(),
    })
  }
  return out
}

/**
 * `GET /workflows?projectId=`: built-in and department workflows, and with a project (one `me` sees) its own; staff
 * only. Archived workflows are listed (marked) so their open items stay reachable.
 */
export async function listWorkflows(db: Conn, me: Me, projectId: string | null): Promise<WorkflowList> {
  if (!me.isStaff) throw forbidden()
  if (projectId && !(await canSeeProject(db, me, projectId))) throw notFound()
  const rows = await db
    .select()
    .from(workflowRegistry)
    .where(projectId ? or(isNull(workflowRegistry.projectId), eq(workflowRegistry.projectId, projectId)) : isNull(workflowRegistry.projectId))
    .orderBy(asc(workflowRegistry.key))
  const policy = await workflowPolicy(db)
  const workflows = (await toEntries(db, me, rows.filter((r) => !isExtensionOnlyTemplate(r.key)), policy)).sort(
    (a, b) => ['project', 'department', 'builtin'].indexOf(a.scope) - ['project', 'department', 'builtin'].indexOf(b.scope) || a.name.th.localeCompare(b.name.th, 'th'),
  )
  return {
    workflows,
    canEditDepartment: await mayEdit(db, me, 'department', null),
    canEditProject: projectId ? await mayEdit(db, me, 'project', projectId) : false,
  }
}

/** Agent presets and file templates usable in the scope (the editor's pickers and the runner-fit check). */
async function scopeLibrary(
  db: Conn,
  projectId: string | null,
): Promise<{ presets: { key: string; name: LocalizedText }[]; notStartable: string[]; fileTemplates: { key: string; name: string }[] }> {
  const live = projectId ? or(isNull(agentPresets.projectId), eq(agentPresets.projectId, projectId)) : isNull(agentPresets.projectId)
  const custom = await db
    .select({ key: agentPresets.key, title: agentPresets.title, startableBy: agentPresets.startableBy })
    .from(agentPresets)
    .where(and(isNull(agentPresets.archivedAt), live))
    .orderBy(asc(agentPresets.key))
  const presets = new Map<string, LocalizedText>()
  // Presets a workflow step may not start (a write preset, the schedule's refresh, a custom one not open to workflows):
  // refused when publishing, never offered, so a step never silently completes with "unknown preset".
  const notStartable = new Set<string>()
  for (const k of STAFF_AGENT_PRESETS) {
    presets.set(k, AGENT_PRESETS[k as AgentPresetKey].title)
    if (!builtIn(k as AgentPresetKey).startableBy.includes('workflow')) notStartable.add(k)
  }
  for (const c of custom) {
    if (!presets.has(c.key)) presets.set(c.key, c.title)
    if (!c.startableBy.includes('workflow')) notStartable.add(c.key)
  }
  const liveFiles = projectId ? or(isNull(fileTemplates.projectId), eq(fileTemplates.projectId, projectId)) : isNull(fileTemplates.projectId)
  const files = await db.select({ key: fileTemplates.key, name: fileTemplates.name }).from(fileTemplates).where(and(isNull(fileTemplates.archivedAt), liveFiles)).orderBy(asc(fileTemplates.key))
  const seen = new Set<string>()
  return {
    presets: [...presets.entries()].filter(([key]) => !notStartable.has(key)).map(([key, name]) => ({ key, name })),
    notStartable: [...notStartable].sort(),
    fileTemplates: files.filter((f) => (seen.has(f.key) ? false : (seen.add(f.key), true))),
  }
}

/** Tags the workflow may never drop: its original's (the version it was cloned from) and its own published ones. */
async function lockedTagsOf(db: Conn, row: RegistryRow): Promise<PolicyTag[]> {
  const tags = new Set<PolicyTag>()
  if (row.basedOnKey && row.basedOnVersion) {
    const [b] = await db
      .select({ d: workflowTemplates.definition })
      .from(workflowTemplates)
      .where(and(eq(workflowTemplates.key, row.basedOnKey), eq(workflowTemplates.version, row.basedOnVersion)))
    for (const t of (b?.d as WorkflowTemplateDef | undefined)?.policyTags ?? []) tags.add(t)
  }
  const pub = (await latestVersions(db, [row.key])).get(row.key)
  for (const t of pub?.def.policyTags ?? []) tags.add(t)
  return [...tags].sort()
}

async function checkContext(db: Conn, row: RegistryRow, policy?: WorkflowPolicy): Promise<WorkflowCheckContext> {
  const lib = await scopeLibrary(db, row.projectId)
  let staffedRoles: string[] | null = null
  if (row.projectId) {
    const ms = await db.select({ roles: projectMembers.roles }).from(projectMembers).where(eq(projectMembers.projectId, row.projectId))
    staffedRoles = [...new Set(ms.flatMap((m) => m.roles))]
  }
  return {
    lockedTags: await lockedTagsOf(db, row),
    requestTypeFloors: effectiveTypeFloors(policy ?? (await workflowPolicy(db))),
    presets: lib.presets.map((p) => p.key),
    notStartablePresets: lib.notStartable,
    fileTemplates: lib.fileTemplates.map((f) => f.key),
    staffedRoles,
  }
}

const view = (p: WorkflowProblem) => ({ code: p.code, severity: p.severity, step: p.step, task: p.task, params: p.params, message: p.message })

/** `GET /workflows/:key`. */
export async function workflowDetail(db: Conn, me: Me, key: string): Promise<WorkflowDetail> {
  const row = await visibleRow(db, me, key)
  const policy = await workflowPolicy(db)
  const [entry] = await toEntries(db, me, [row], policy)
  if (!entry) throw notFound()
  const pub = (await latestVersions(db, [key])).get(key)
  const [draftRow] = await db
    .select({ d: workflowDrafts, by: people.displayName })
    .from(workflowDrafts)
    .leftJoin(people, eq(people.id, workflowDrafts.updatedBy))
    .where(eq(workflowDrafts.key, key))
  const versions = await db
    .select({
      version: workflowTemplates.version,
      createdAt: workflowTemplates.createdAt,
      by: people.displayName,
      openItems: sql<number>`(select count(*)::int from ${workItems} w where w.template_id = ${workflowTemplates.id} and w.state = 'active')`,
    })
    .from(workflowTemplates)
    .leftJoin(people, eq(people.id, workflowTemplates.createdBy))
    .where(eq(workflowTemplates.key, key))
    .orderBy(desc(workflowTemplates.version))
  const ctx = await checkContext(db, row, policy)
  const draftDef = draftRow ? WorkflowTemplateDef.safeParse(draftRow.d.definition) : null
  const problems = row.scope === 'builtin' ? [] : draftDef?.success ? checkWorkflow(draftDef.data, ctx) : pub ? checkWorkflow(pub.def, ctx) : []
  const lib = await scopeLibrary(db, row.projectId)
  return {
    entry,
    published: pub?.def ?? null,
    draft:
      draftRow && draftDef?.success
        ? { definition: draftDef.data, baseVersion: draftRow.d.baseVersion, updatedAt: draftRow.d.updatedAt.toISOString(), updatedByName: draftRow.by ?? null }
        : null,
    problems: problems.map(view),
    lockedTags: ctx.lockedTags as PolicyTag[],
    versions: versions.map((v) => ({ version: v.version, createdAt: v.createdAt.toISOString(), createdByName: v.by ?? null, openItems: v.openItems })),
    presets: lib.presets,
    fileTemplates: lib.fileTemplates,
  }
}

/** `GET /workflows/:key/versions/:version`: a published version's definition (compare, read old items). */
export async function workflowVersion(db: Conn, me: Me, key: string, version: number): Promise<WorkflowTemplateDef> {
  await visibleRow(db, me, key)
  const [r] = await db
    .select({ d: workflowTemplates.definition })
    .from(workflowTemplates)
    .where(and(eq(workflowTemplates.key, key), eq(workflowTemplates.version, version)))
  if (!r) throw notFound()
  return r.d as WorkflowTemplateDef
}

// --- Creating -----------------------------------------------------------------------------------------------------

async function requireFreeKey(db: Conn, key: string): Promise<void> {
  const [r] = await db.select({ key: workflowRegistry.key }).from(workflowRegistry).where(eq(workflowRegistry.key, key))
  const [t] = await db.select({ key: workflowTemplates.key }).from(workflowTemplates).where(eq(workflowTemplates.key, key)).limit(1)
  if (r || t) throw new HttpError(409, { error: 'invalid_state', reason: 'duplicate_key' })
}

function renamed(def: WorkflowTemplateDef, key: string, name: LocalizedText): WorkflowTemplateDef {
  return { ...structuredClone(def), key, name }
}

async function createDraftWorkflow(
  tx: Tx,
  me: Me,
  input: WorkflowClone,
  def: WorkflowTemplateDef,
  basedOn: { key: string; version: number } | null,
  action: string,
): Promise<string> {
  const projectId = input.scope === 'project' ? (input.projectId ?? null) : null
  await requireEditor(tx, me, input.scope, projectId)
  await requireFreeKey(tx, input.key)
  await tx.insert(workflowRegistry).values({
    key: input.key,
    scope: input.scope,
    projectId,
    basedOnKey: basedOn?.key ?? null,
    basedOnVersion: basedOn?.version ?? null,
    createdBy: me.id,
  })
  await tx.insert(workflowDrafts).values({ key: input.key, definition: def, baseVersion: null, updatedBy: me.id })
  await audit(tx, me, action, input.key, { scope: input.scope, projectId, basedOn })
  return input.key
}

/** `POST /workflows/:key/clone` (§6.2): a copy of the latest version, as a draft in the department or a project. */
export async function cloneWorkflow(db: Db, me: Me, sourceKey: string, input: WorkflowClone): Promise<string> {
  return db.transaction(async (tx) => {
    const src = await visibleRow(tx, me, sourceKey)
    if (isExtensionOnlyTemplate(sourceKey)) throw bad('extension_only_template')
    // A project workflow is copied only within its project (another project's process is not offered elsewhere).
    if (src.scope === 'project' && (input.scope !== 'project' || input.projectId !== src.projectId)) throw bad('clone_scope')
    const pub = (await latestVersions(tx, [sourceKey])).get(sourceKey)
    if (!pub) throw bad('not_published')
    return createDraftWorkflow(tx, me, input, renamed(pub.def, input.key, input.name), { key: sourceKey, version: pub.version }, 'workflow.cloned')
  })
}

/** `POST /workflows`: a new workflow from the starter (intake, work, close). */
export async function createWorkflow(db: Db, me: Me, input: WorkflowClone): Promise<string> {
  return db.transaction((tx) => createDraftWorkflow(tx, me, input, starterWorkflow(input.key, input.name), null, 'workflow.created'))
}

// --- Drafts and publishing ------------------------------------------------------------------------------------------

/** The definition as sent, as a workflow of `key` (422 `invalid_definition` with the first issues otherwise). */
function parseDefinition(key: string, raw: unknown): WorkflowTemplateDef {
  const parsed = WorkflowTemplateDef.safeParse(raw)
  if (!parsed.success) {
    throw bad('invalid_definition', { issues: parsed.error.issues.slice(0, 10).map((i) => ({ path: i.path.join('.'), message: i.message })) })
  }
  if (parsed.data.key !== key) throw bad('key_mismatch')
  return parsed.data
}

/** `PUT /workflows/:key/draft`: saves the whole draft (problems are reported, not refused: publishing refuses them). */
export async function saveDraft(db: Db, me: Me, key: string, raw: unknown): Promise<WorkflowProblem[]> {
  return db.transaction(async (tx) => {
    const row = await editableRow(tx, me, key)
    const def = parseDefinition(key, raw)
    const pub = (await latestVersions(tx, [key])).get(key)
    const [existing] = await tx.select({ base: workflowDrafts.baseVersion }).from(workflowDrafts).where(eq(workflowDrafts.key, key))
    await tx
      .insert(workflowDrafts)
      .values({ key, definition: def, baseVersion: existing ? existing.base : (pub?.version ?? null), updatedBy: me.id })
      .onConflictDoUpdate({ target: workflowDrafts.key, set: { definition: def, updatedBy: me.id, updatedAt: sql`now()` } })
    await tx.update(workflowRegistry).set({ updatedAt: sql`now()` }).where(eq(workflowRegistry.key, key))
    await audit(tx, me, 'workflow.draft_saved', key, { steps: def.steps.length, tasks: def.steps.reduce((n, s) => n + s.tasks.length, 0) })
    return checkWorkflow(def, await checkContext(tx, row))
  })
}

/** `DELETE /workflows/:key/draft`: drops the draft (a workflow never published goes with it). */
export async function discardDraft(db: Db, me: Me, key: string): Promise<void> {
  await db.transaction(async (tx) => {
    await editableRow(tx, me, key)
    const pub = (await latestVersions(tx, [key])).get(key)
    const gone = await tx.delete(workflowDrafts).where(eq(workflowDrafts.key, key)).returning({ key: workflowDrafts.key })
    if (!gone.length) throw notFound()
    if (!pub) await tx.delete(workflowRegistry).where(eq(workflowRegistry.key, key))
    await audit(tx, me, pub ? 'workflow.draft_discarded' : 'workflow.deleted', key, {})
  })
}

/**
 * `POST /workflows/:key/publish`: the draft becomes the next version (422 `workflow_problems` with the errors while
 * any remain; 409 `draft_stale` when someone published since the draft started). New work items use it; open items
 * stay on their version (D8).
 */
export async function publishDraft(db: Db, me: Me, key: string): Promise<number> {
  return db.transaction(async (tx) => {
    const row = await editableRow(tx, me, key)
    await tx.execute(sql`select 1 from ${workflowRegistry} where ${workflowRegistry.key} = ${key} for update`)
    const [draft] = await tx.select().from(workflowDrafts).where(eq(workflowDrafts.key, key))
    if (!draft) throw notFound()
    const def = parseDefinition(key, draft.definition)
    const errors = checkWorkflow(def, await checkContext(tx, row)).filter((p) => p.severity === 'error')
    if (errors.length) throw bad('workflow_problems', { problems: errors.map(view) })
    const pub = (await latestVersions(tx, [key])).get(key)
    if ((pub?.version ?? null) !== draft.baseVersion) throw new HttpError(409, { error: 'invalid_state', reason: 'draft_stale' })
    const version = (pub?.version ?? 0) + 1
    await tx.insert(workflowTemplates).values({ key, version, definition: def, createdBy: me.id })
    await tx.delete(workflowDrafts).where(eq(workflowDrafts.key, key))
    await tx.update(workflowRegistry).set({ updatedAt: sql`now()` }).where(eq(workflowRegistry.key, key))
    await audit(tx, me, 'workflow.published', key, { version, policyTags: def.policyTags, steps: def.steps.map((s) => s.key) }, pub ? { version: pub.version } : undefined)
    return version
  })
}

/** `POST /workflows/:key/archive` / `restore`: hidden from new work (open items finish on it), or offered again. */
export async function setArchived(db: Db, me: Me, key: string, archived: boolean): Promise<void> {
  await db.transaction(async (tx) => {
    const row = await editableRow(tx, me, key)
    if (!!row.archivedAt === archived) return
    if (archived) {
      // A project default or a department floor must not point at nothing: projects defaulting to it fall back.
      const ps = await tx.select({ id: projects.id, s: projects.workflowSettings }).from(projects)
      for (const p of ps) {
        const defaults = Object.fromEntries(Object.entries(p.s.defaults ?? {}).filter(([, k]) => k !== key))
        if (Object.keys(defaults).length !== Object.keys(p.s.defaults ?? {}).length) {
          await tx.update(projects).set({ workflowSettings: { ...p.s, defaults } }).where(eq(projects.id, p.id))
        }
      }
    }
    await tx.update(workflowRegistry).set({ archivedAt: archived ? sql`now()` : null, updatedAt: sql`now()` }).where(eq(workflowRegistry.key, key))
    await audit(tx, me, archived ? 'workflow.archived' : 'workflow.restored', key, {})
  })
}

/**
 * `POST /workflows/:key/base`: the original has a newer version (§6.2). `adopt` starts a draft from it (keeping this
 * workflow's key, name and description, recording the new base); `dismiss` keeps this workflow as it is.
 */
export async function baseAction(db: Db, me: Me, key: string, action: 'adopt' | 'dismiss'): Promise<void> {
  await db.transaction(async (tx) => {
    const row = await editableRow(tx, me, key)
    if (!row.basedOnKey) throw bad('no_base')
    const base = (await latestVersions(tx, [row.basedOnKey])).get(row.basedOnKey)
    if (!base || !row.basedOnVersion || base.version <= row.basedOnVersion) throw bad('no_base_update')
    if (action === 'adopt') {
      const own = (await latestVersions(tx, [key])).get(key)
      const cur = own?.def
      const def = { ...renamed(base.def, key, cur?.name ?? base.def.name), description: cur?.description ?? base.def.description }
      await tx
        .insert(workflowDrafts)
        .values({ key, definition: def, baseVersion: own?.version ?? null, updatedBy: me.id })
        .onConflictDoUpdate({ target: workflowDrafts.key, set: { definition: def, updatedBy: me.id, updatedAt: sql`now()` } })
    }
    await tx.update(workflowRegistry).set({ basedOnVersion: base.version, updatedAt: sql`now()` }).where(eq(workflowRegistry.key, key))
    await audit(tx, me, action === 'adopt' ? 'workflow.base_adopted' : 'workflow.base_dismissed', key, { base: row.basedOnKey, version: base.version })
  })
}

// --- Import and export ----------------------------------------------------------------------------------------------

/** `GET /workflows/:key/export`: the published version (or the draft of a workflow never published). */
export async function exportWorkflow(db: Conn, me: Me, key: string): Promise<WorkflowExport> {
  const row = await visibleRow(db, me, key)
  if (row.scope !== 'builtin' && !(await mayEdit(db, me, row.scope as WorkflowScope, row.projectId))) throw forbidden()
  const pub = (await latestVersions(db, [key])).get(key)
  const [draft] = pub ? [] : await db.select().from(workflowDrafts).where(eq(workflowDrafts.key, key))
  const def = pub?.def ?? (draft?.definition as WorkflowTemplateDef | undefined)
  if (!def) throw notFound()
  await audit(db, me, 'workflow.exported', key, { version: pub?.version ?? null })
  return {
    format: WORKFLOW_EXPORT_FORMAT,
    formatVersion: 1,
    scope: row.scope as WorkflowScope,
    basedOn: row.basedOnKey && row.basedOnVersion ? { key: row.basedOnKey, version: row.basedOnVersion } : pub && row.scope === 'builtin' ? { key, version: pub.version } : null,
    policyTags: def.policyTags,
    definition: def,
  }
}

/**
 * `POST /workflows/import` (§6.7): always lands as a draft. Into a workflow of the scope `key` names (its draft is
 * replaced), else a new workflow with that key. The file's `basedOn` (a workflow `me` sees) locks its tags; unknown
 * presets or file templates, or a weaker floor, are refused with the problems.
 */
export async function importWorkflow(
  db: Db,
  me: Me,
  input: { scope: 'department' | 'project'; projectId?: string; key: string; file?: unknown },
): Promise<{ key: string; problems: WorkflowProblem[] }> {
  const file = WorkflowExport.safeParse(input.file)
  if (!file.success) throw bad('invalid_file')
  const projectId = input.scope === 'project' ? (input.projectId ?? null) : null
  return db.transaction(async (tx) => {
    await requireEditor(tx, me, input.scope, projectId)
    const raw = { ...(file.data.definition as Record<string, unknown>), key: input.key }
    const def = parseDefinition(input.key, raw)
    const [existing] = await tx.select().from(workflowRegistry).where(eq(workflowRegistry.key, input.key))
    let row: RegistryRow
    if (existing) {
      if (existing.scope !== input.scope || existing.projectId !== projectId) throw new HttpError(409, { error: 'invalid_state', reason: 'duplicate_key' })
      row = existing
    } else {
      await requireFreeKey(tx, input.key)
      // The original named in the file locks its tags, when it is a workflow this scope may build on.
      let basedOn: { key: string; version: number } | null = null
      const b = file.data.basedOn
      if (b) {
        const [br] = await tx.select().from(workflowRegistry).where(eq(workflowRegistry.key, b.key))
        const [bv] = await tx.select({ v: workflowTemplates.version }).from(workflowTemplates).where(and(eq(workflowTemplates.key, b.key), eq(workflowTemplates.version, b.version)))
        const usable = bv && (!br || br.scope !== 'project' || br.projectId === projectId)
        if (usable) basedOn = b
      }
      ;[row] = await tx
        .insert(workflowRegistry)
        .values({ key: input.key, scope: input.scope, projectId, basedOnKey: basedOn?.key ?? null, basedOnVersion: basedOn?.version ?? null, createdBy: me.id })
        .returning()
    }
    const problems = checkWorkflow(def, await checkContext(tx, row!))
    const refused = problems.filter((p) => ['unknown_preset', 'preset_not_workflow', 'unknown_file_template', 'locked_tag_removed', 'policy_floor', 'skip_drops_floor', 'request_type_floor'].includes(p.code))
    if (refused.length) throw bad('workflow_problems', { problems: refused.map(view) })
    const pub = (await latestVersions(tx, [input.key])).get(input.key)
    await tx
      .insert(workflowDrafts)
      .values({ key: input.key, definition: def, baseVersion: pub?.version ?? null, updatedBy: me.id })
      .onConflictDoUpdate({ target: workflowDrafts.key, set: { definition: def, baseVersion: pub?.version ?? null, updatedBy: me.id, updatedAt: sql`now()` } })
    await audit(tx, me, 'workflow.imported', input.key, { scope: input.scope, projectId, from: file.data.basedOn ?? null })
    return { key: input.key, problems }
  })
}

// --- Moving open items to a new version (D8) ---------------------------------------------------------------------------

type TaskRow = typeof tasks.$inferSelect

/**
 * Whether an open item may move from its version to `to` (§6.5, tightened by the security review of PR #101): its
 * current step exists there; every task it has done or has open maps by key (same step, type and role), so no
 * approval it was given is dropped; every task that is not optional and ends up in a step before its current one is
 * already done (by key) in the old version, so a reorder or a task moved back can never let it skip work or an
 * approval; and every approval a policy floor rests on that it has not given yet is still at or after its step.
 */
export function moveSafety(from: WorkflowTemplateDef, to: WorkflowTemplateDef, currentStep: string | null, rows: TaskRow[]): { unsafe: string | null; at: string | null } {
  void from
  if (!currentStep) return { unsafe: 'step_missing', at: null }
  const toIndex = to.steps.findIndex((s) => s.key === currentStep)
  if (toIndex < 0) return { unsafe: 'step_missing', at: currentStep }
  const toTask = new Map(to.steps.flatMap((s, i) => s.tasks.map((t) => [t.key, { t, step: s.key, i }] as const)))
  const live = rows.filter((r) => !r.supersededAt && r.state !== 'rejected' && !r.templateId)
  for (const r of live) {
    const m = toTask.get(r.templateTaskKey)
    if (!m) return { unsafe: r.type === 'approval' && r.state === 'accepted' ? 'approval_dropped' : 'task_missing', at: r.templateTaskKey }
    if (m.step !== r.stepKey || m.t.type !== r.type || m.t.role !== r.role) return { unsafe: 'task_changed', at: r.templateTaskKey }
  }
  const done = new Set(live.filter((r) => r.state === 'accepted').map((r) => r.templateTaskKey))
  const floors = floorApprovalKeys(to)
  for (const s of to.steps.slice(0, toIndex)) {
    for (const t of s.tasks) {
      if (done.has(t.key)) continue
      if (floors.has(t.key)) return { unsafe: 'floor_behind', at: t.key }
      if (!t.optional && !s.optional) return { unsafe: 'task_behind', at: t.key }
    }
  }
  return { unsafe: null, at: null }
}

async function candidates(db: Conn, key: string, ids?: string[]): Promise<{ plan: WorkflowMovePlan; latestId: string | null; latestDef: WorkflowTemplateDef | null }> {
  const [latest] = await db.select().from(workflowTemplates).where(eq(workflowTemplates.key, key)).orderBy(desc(workflowTemplates.version)).limit(1)
  if (!latest) return { plan: { toVersion: null, items: [] }, latestId: null, latestDef: null }
  const items = await db
    .select({ w: workItems, version: workflowTemplates.version, def: workflowTemplates.definition, projectName: projects.name })
    .from(workItems)
    .innerJoin(workflowTemplates, eq(workflowTemplates.id, workItems.templateId))
    .innerJoin(projects, eq(projects.id, workItems.projectId))
    .where(
      and(
        eq(workflowTemplates.key, key),
        eq(workItems.state, 'active'),
        sql`${workflowTemplates.version} < ${latest.version}`,
        ids ? inArray(workItems.id, ids.length ? ids : ['00000000-0000-0000-0000-000000000000']) : undefined,
      ),
    )
    .orderBy(asc(workItems.createdAt))
    .limit(500)
  const allTasks = items.length ? await db.select().from(tasks).where(inArray(tasks.workItemId, items.map((i) => i.w.id))) : []
  // Development phases: an item planned in phases (or a phase's item) runs its phases at the version's repeated step.
  const planned = items.length
    ? new Set((await db.select({ id: phasePlans.workItemId }).from(phasePlans).where(and(inArray(phasePlans.workItemId, items.map((i) => i.w.id)), ne(phasePlans.state, 'single')))).map((r) => r.id))
    : new Set<string>()
  const repeatKey = (d: WorkflowTemplateDef) => d.steps.find((s) => s.repeatPerPhase)?.key ?? null
  const out: WorkflowMoveCandidate[] = items.map((i) => {
    // An item with steps added to it (adaptive steps) stays on its version: the additions are anchored to its steps.
    // An item in phases stays too when the new version repeats another step, or none: its phases would be orphaned.
    const phased = (!!i.w.parentId || planned.has(i.w.id)) && repeatKey(i.def as WorkflowTemplateDef) !== repeatKey(latest.definition as WorkflowTemplateDef)
    const s = i.w.adaptations?.added?.length
      ? { unsafe: 'adapted', at: null }
      : phased
        ? { unsafe: 'phases', at: repeatKey(i.def as WorkflowTemplateDef) }
        : moveSafety(i.def as WorkflowTemplateDef, latest.definition as WorkflowTemplateDef, i.w.currentStepKey, allTasks.filter((t) => t.workItemId === i.w.id))
    return {
      workItemId: i.w.id,
      title: i.w.title,
      projectId: i.w.projectId,
      projectName: i.projectName,
      version: i.version,
      stepKey: i.w.currentStepKey,
      unsafe: s.unsafe,
      unsafeAt: s.at,
    }
  })
  return { plan: { toVersion: latest.version, items: out }, latestId: latest.id, latestDef: latest.definition as WorkflowTemplateDef }
}

/** Items of projects `me` may move (PMs of the item's project, admins). */
async function movableProjects(db: Conn, me: Me): Promise<Set<string> | null> {
  if (me.isAdmin) return null
  const rows = await db.select({ p: projectMembers.projectId, roles: projectMembers.roles }).from(projectMembers).where(eq(projectMembers.personId, me.id))
  return new Set(rows.filter((r) => r.roles.includes('PM')).map((r) => r.p))
}

/** `GET /workflows/:key/move`: open items on older versions that `me` may move, each safe or with why not. */
export async function movePlan(db: Conn, me: Me, key: string): Promise<WorkflowMovePlan> {
  await visibleRow(db, me, key)
  const { plan } = await candidates(db, key)
  const allowed = await movableProjects(db, me)
  return { ...plan, items: plan.items.filter((i) => !allowed || allowed.has(i.projectId)) }
}

/** `POST /workflows/:key/move`: moves the safe ones (each under its lock, checked again); the rest are returned. */
export async function moveItems(ctx: WorkCtx, me: Me, key: string, ids: string[]): Promise<WorkflowMoveResult> {
  const { tx } = ctx
  await visibleRow(tx, me, key)
  const allowed = await movableProjects(tx, me)
  const moved: string[] = []
  const refused: WorkflowMoveCandidate[] = []
  for (const id of [...new Set(ids)].sort()) {
    const item = await lockItem(tx, id)
    if (allowed && !allowed.has(item.projectId)) throw forbidden()
    const { plan, latestId } = await candidates(tx, key, [id])
    const c = plan.items[0]
    if (!c || !latestId) continue
    if (c.unsafe) {
      refused.push(c)
      continue
    }
    await tx.update(workItems).set({ templateId: latestId, updatedAt: sql`now()` }).where(eq(workItems.id, id))
    await recordEvent(ctx, {
      type: 'work_item.version_moved',
      projectId: item.projectId,
      workItemId: id,
      taskId: null,
      payload: { key, from: c.version, to: plan.toVersion },
    })
    await progressWorkItem(ctx, id)
    moved.push(id)
  }
  if (moved.length) {
    await tx.insert(settingsAudit).values({
      actorPerson: me.id,
      actorLabel: me.displayName,
      source: 'workflows',
      action: 'workflow.items_moved',
      key: `workflow:${key}`,
      newValue: { workItemIds: moved, refused: refused.map((r) => r.workItemId) },
    })
  }
  return { moved, refused }
}

// --- Department policy (D5) -------------------------------------------------------------------------------------------

export async function policyView(db: Conn, me: Me): Promise<WorkflowPolicyView> {
  if (!me.isStaff) throw forbidden()
  const policy = await workflowPolicy(db)
  const all = await liveWorkflows(db, null, { includeHidden: true, policy })
  const types = [...new Set([...Object.keys(REQUEST_TYPE_FLOORS), ...all.flatMap((w) => w.def.intake?.types.map((t) => t.type) ?? [])])].sort()
  const floors = effectiveTypeFloors(policy)
  const offered = all.filter((w) => !(w.scope === 'builtin' && policy.hidden.includes(w.key)) && !isExtensionOnlyTemplate(w.key))
  const unserved = types.filter((type) => {
    const need = floors[type] ?? []
    return !offered.some((w) => w.def.intake?.types.some((x) => x.type === type) && need.every((t) => w.def.policyTags.includes(t)))
  })
  return {
    policy,
    builtinFloors: REQUEST_TYPE_FLOORS,
    requestTypes: types,
    builtins: all.filter((w) => w.scope === 'builtin' && !isExtensionOnlyTemplate(w.key)).map((w) => ({ key: w.key, name: w.def.name })),
    unserved,
  }
}

/** `PUT /admin/workflow-policy` (admins): extra floors per request type and hidden built-ins. */
export async function setPolicy(db: Db, me: Me, raw: unknown): Promise<WorkflowPolicyView> {
  if (!me.isStaff || !me.isAdmin) throw forbidden()
  const next = WorkflowPolicy.parse(raw)
  await db.transaction(async (tx) => {
    const before = await workflowPolicy(tx)
    const builtins = new Set((await liveWorkflows(tx, null, { includeHidden: true, policy: before })).filter((w) => w.scope === 'builtin').map((w) => w.key))
    if (next.hidden.some((k) => !builtins.has(k))) throw bad('unknown_workflow')
    // Floors per type: only what the built-in floors do not already require is stored.
    const requestTypeFloors: Record<string, PolicyTag[]> = {}
    for (const [type, tags] of Object.entries(next.requestTypeFloors)) {
      const extra = [...new Set(tags)].filter((t) => !(REQUEST_TYPE_FLOORS[type] ?? []).includes(t)).sort()
      if (extra.length) requestTypeFloors[type] = extra
    }
    const policy = { requestTypeFloors, hidden: [...new Set(next.hidden)].sort() }
    await tx.update(departmentSettings).set({ workflowPolicy: policy, updatedBy: me.id, updatedAt: sql`now()` }).where(eq(departmentSettings.id, 1))
    await audit(tx, me, 'workflow.policy_set', null, policy, before)
  })
  return policyView(db, me)
}
