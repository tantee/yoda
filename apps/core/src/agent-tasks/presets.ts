import {
  AGENT_PRESETS,
  AgentPresetInput,
  AgentPresetView,
  STAFF_AGENT_PRESETS,
  type AgentOutput,
  type ArtifactFormat,
  type AgentPresetKey,
  type AgentPresetStarter,
  type Me,
} from '@yoda/shared'
import { and, asc, eq, isNull, or, sql } from 'drizzle-orm'
import { forbidden, HttpError, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { agentPresets, projectMembers, projects } from '../db/schema.js'
import { lockProject } from '../projects/access.js'
import { recordEvent, runWork, type WorkDeps } from '../work/context.js'
import { canSeeProject } from '../work/queries.js'
import { departmentTemplate, templateByKey } from '../runners/step-files.js'

type Conn = Db | Tx
type PresetRow = typeof agentPresets.$inferSelect

/** A preset as a task uses it: built-in (`id` null) or a department / project preset at its current version. */
export type ResolvedPreset = {
  id: string | null
  /** The `preset_key` the task stores: the built-in key, or `custom` for a department or project preset. */
  presetKey: AgentPresetKey
  key: string
  version: number | null
  title: { th: string; en: string }
  /** Null: the built-in preset's instructions (read when the run starts). */
  instructions: string | null
  goalTemplate: string
  outputs: AgentOutput[]
  repos: boolean
  exec: boolean
  web: boolean
  timeoutMinutes: number
  maxCostUsd: number
  startableBy: AgentPresetStarter[]
  /** File formats it hands back (first = default); runner tool tags it always needs. */
  formats: ArtifactFormat[]
  needs: string[]
  /** A library template (key) the agent fills; null: none. */
  fileTemplateKey: string | null
}

const unprocessable = (reason: string) => new HttpError(422, { error: 'bad_request', reason })

export function builtIn(key: AgentPresetKey): ResolvedPreset {
  const p = AGENT_PRESETS[key]
  return {
    id: null,
    presetKey: key,
    key,
    version: null,
    title: p.title,
    instructions: null,
    goalTemplate: '',
    outputs: p.outputs,
    repos: p.repos,
    exec: p.exec,
    web: p.web ?? true,
    timeoutMinutes: p.timeoutMinutes,
    maxCostUsd: p.maxCostUsd,
    // `refresh` and `codebase-onboarding` are automatic; a write preset only a person starts (phase 5: the secretary and workflow steps never
    // write); the other staff presets are open to everyone.
    // A preset may name its own starters (UI mockup: DEV, SA, PM and workflow steps).
    startableBy: p.startableBy ?? (key === 'refresh' ? [] : p.write ? ['staff'] : ['staff', 'secretary', 'workflow']),
    formats: p.formats ?? [],
    needs: p.needs ?? [],
    fileTemplateKey: null,
  }
}

function fromRow(r: PresetRow): ResolvedPreset {
  return {
    id: r.id,
    presetKey: 'custom',
    key: r.key,
    version: r.version,
    title: r.title,
    instructions: r.instructions,
    goalTemplate: r.goalTemplate,
    outputs: r.outputs as AgentOutput[],
    repos: r.repos,
    exec: r.exec,
    web: r.web,
    timeoutMinutes: r.timeoutMinutes,
    maxCostUsd: Number(r.maxCostUsd),
    startableBy: r.startableBy as AgentPresetStarter[],
    formats: r.formats as ArtifactFormat[],
    needs: [],
    fileTemplateKey: r.fileTemplateKey,
  }
}

function view(r: PresetRow): AgentPresetView {
  return AgentPresetView.parse({
    id: r.id,
    key: r.key,
    scope: r.projectId ? 'project' : 'department',
    projectId: r.projectId,
    version: r.version,
    title: r.title,
    description: r.description,
    goalTemplate: r.goalTemplate,
    instructions: r.instructions,
    fields: r.fields,
    outputs: r.outputs,
    repos: r.repos,
    exec: r.exec,
    web: r.web,
    timeoutMinutes: r.timeoutMinutes,
    maxCostUsd: Number(r.maxCostUsd),
    startableBy: r.startableBy,
    formats: r.formats,
    fileTemplate: r.fileTemplateKey,
    updatedAt: r.updatedAt.toISOString(),
  })
}

function builtInView(key: AgentPresetKey): AgentPresetView {
  const { title, description, outputs, exec, repos, timeoutMinutes, maxCostUsd, formats, needs, web } = AGENT_PRESETS[key]
  const { startableBy } = builtIn(key)
  return AgentPresetView.parse({ key, title, description, outputs, exec, repos, web: web ?? true, timeoutMinutes, maxCostUsd, formats: formats ?? [], needs: needs ?? [], startableBy })
}

/** The project's roles for `me` (admins count as PM). */
async function rolesOf(db: Conn, me: Me, projectId: string): Promise<string[]> {
  const [row] = await db
    .select({ roles: projectMembers.roles })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), eq(projectMembers.personId, me.id)))
  const roles = row?.roles ?? []
  return me.isAdmin ? [...roles, 'PM'] : roles
}

/** May a person with these project roles start the preset by hand? */
export function personMayStart(p: Pick<ResolvedPreset, 'startableBy'>, roles: string[]): boolean {
  return (
    p.startableBy.includes('staff') ||
    (p.startableBy.includes('PM') && roles.includes('PM')) ||
    (p.startableBy.includes('DEV') && roles.includes('DEV')) ||
    (p.startableBy.includes('SA') && roles.includes('SA'))
  )
}

const live = (projectId: string | null) =>
  and(isNull(agentPresets.archivedAt), projectId ? or(isNull(agentPresets.projectId), eq(agentPresets.projectId, projectId)) : isNull(agentPresets.projectId))

/**
 * `GET /agent-presets?projectId=`: the presets a staff member may start: the built-in ones, then the department's,
 * then the project's (with `projectId`, a project they see), those they may start by hand only.
 */
export async function listPresets(db: Conn, me: Me, projectId?: string): Promise<AgentPresetView[]> {
  if (!me.isStaff) throw forbidden()
  if (projectId && !(await canSeeProject(db, me, projectId))) throw notFound()
  const roles = projectId ? await rolesOf(db, me, projectId) : me.isAdmin ? ['PM'] : []
  // In a project, a built-in preset with its own starters (UI mockup: DEV, SA, PM) is offered to those roles only;
  // without one every built-in is listed (starting one checks the roles in the item's project).
  const out = STAFF_AGENT_PRESETS.filter((k) => !projectId || personMayStart(builtIn(k), roles)).map(builtInView)
  const rows = await db
    .select()
    .from(agentPresets)
    .where(live(projectId ?? null))
    .orderBy(sql`${agentPresets.projectId} is not null`, asc(agentPresets.key))
  for (const r of rows) if (personMayStart(fromRow(r), roles)) out.push(view(r))
  return out
}

/** `GET /admin/agent-presets` and `GET /projects/:id/agent-presets`: the department's or the project's presets to edit. */
export async function listEditablePresets(db: Conn, me: Me, projectId: string | null): Promise<AgentPresetView[]> {
  await requireEditor(db, me, projectId)
  const rows = await db
    .select()
    .from(agentPresets)
    .where(and(isNull(agentPresets.archivedAt), projectId ? eq(agentPresets.projectId, projectId) : isNull(agentPresets.projectId)))
    .orderBy(asc(agentPresets.key))
  return rows.map(view)
}

/** Department presets: admins (D3). Project presets: the project's PMs and admins. */
async function requireEditor(db: Conn, me: Me, projectId: string | null): Promise<void> {
  if (!me.isStaff) throw forbidden()
  if (!projectId) {
    if (!me.isAdmin) throw forbidden()
    return
  }
  if (!(await canSeeProject(db, me, projectId))) throw notFound()
  if (!(await rolesOf(db, me, projectId)).includes('PM')) throw forbidden()
}

/**
 * D3: a project preset never asks for more than the project allows (commands, the web); refused with 422
 * `above_project_policy`. Department presets are narrowed per project when a task starts from them.
 */
async function checkProjectPolicy(tx: Tx, projectId: string, input: { exec: boolean; web: boolean }): Promise<void> {
  const [p] = await tx.select({ exec: projects.agentExec, web: projects.webEnabled }).from(projects).where(eq(projects.id, projectId))
  if (!p) throw notFound()
  if ((input.exec && !p.exec) || (input.web && !p.web)) throw unprocessable('above_project_policy')
}

/**
 * Creates (`id` null) or edits a department (`projectId` null) or project preset. An edit bumps the version; tasks
 * keep the version they started with. A live preset's key is unique in its scope (409 `duplicate_key`).
 */
export async function savePreset(deps: WorkDeps, me: Me, projectId: string | null, id: string | null, input: AgentPresetInput): Promise<AgentPresetView> {
  const body = AgentPresetInput.parse(input)
  await requireEditor(deps.db, me, projectId)
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    if (projectId) {
      await lockProject(tx, projectId, 'share')
      await checkProjectPolicy(tx, projectId, body)
    }
    const values = {
      key: body.key,
      title: body.title,
      description: body.description,
      goalTemplate: body.goalTemplate,
      instructions: body.instructions,
      fields: body.fields,
      outputs: body.outputs,
      repos: body.repos,
      exec: body.exec,
      web: body.web,
      timeoutMinutes: body.timeoutMinutes,
      maxCostUsd: body.maxCostUsd.toFixed(2),
      startableBy: [...new Set(body.startableBy)],
      formats: body.outputs.includes('artifact') ? body.formats : [],
      fileTemplateKey: body.fileTemplate,
      updatedBy: me.id,
    }
    // A template it names must be in the library: the project's or the department's (a department preset: the department's).
    if (body.fileTemplate) {
      const template = projectId ? await templateByKey(tx, projectId, body.fileTemplate) : await departmentTemplate(tx, body.fileTemplate)
      if (!template) throw unprocessable('unknown_template')
    }
    const [clash] = await tx
      .select({ id: agentPresets.id })
      .from(agentPresets)
      .where(
        and(
          isNull(agentPresets.archivedAt),
          eq(agentPresets.key, body.key),
          projectId ? eq(agentPresets.projectId, projectId) : isNull(agentPresets.projectId),
          id ? sql`${agentPresets.id} <> ${id}` : undefined,
        ),
      )
    if (clash) throw new HttpError(409, { error: 'invalid_state', reason: 'duplicate_key' })
    let row: PresetRow
    if (id) {
      const [cur] = await tx.select().from(agentPresets).where(eq(agentPresets.id, id)).for('update')
      if (!cur || cur.archivedAt || cur.projectId !== projectId) throw notFound()
      ;[row] = (await tx
        .update(agentPresets)
        .set({ ...values, version: cur.version + 1, updatedAt: sql`now()` })
        .where(eq(agentPresets.id, id))
        .returning()) as [PresetRow]
    } else {
      ;[row] = (await tx
        .insert(agentPresets)
        .values({ ...values, projectId, createdBy: me.id })
        .returning()) as [PresetRow]
    }
    if (projectId) {
      await recordEvent(ctx, {
        type: 'agent_preset.saved',
        projectId,
        workItemId: null,
        taskId: null,
        payload: { presetId: row.id, key: row.key, version: row.version },
      })
    }
    return view(row)
  })
}

/** Archives a preset: it is no longer offered; tasks started from it keep what they used. */
export async function archivePreset(deps: WorkDeps, me: Me, projectId: string | null, id: string): Promise<void> {
  await requireEditor(deps.db, me, projectId)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const [row] = await ctx.tx
      .update(agentPresets)
      .set({ archivedAt: sql`now()`, updatedBy: me.id, updatedAt: sql`now()` })
      .where(and(eq(agentPresets.id, id), isNull(agentPresets.archivedAt), projectId ? eq(agentPresets.projectId, projectId) : isNull(agentPresets.projectId)))
      .returning()
    if (!row) throw notFound()
    if (projectId) {
      await recordEvent(ctx, {
        type: 'agent_preset.archived',
        projectId,
        workItemId: null,
        taskId: null,
        payload: { presetId: row.id, key: row.key, version: row.version },
      })
    }
  })
}

/** A live department or project preset usable in `projectId`, by id; 422 `unknown_preset` otherwise. */
export async function presetById(db: Conn, projectId: string, id: string): Promise<ResolvedPreset> {
  const [row] = await db.select().from(agentPresets).where(and(eq(agentPresets.id, id), live(projectId)))
  if (!row) throw unprocessable('unknown_preset')
  return fromRow(row)
}

/**
 * A preset by key for the secretary or a workflow step: a built-in staff preset, else the project's preset, else the
 * department's. Null when none is live.
 */
export async function presetByKey(db: Conn, projectId: string, key: string): Promise<ResolvedPreset | null> {
  if ((STAFF_AGENT_PRESETS as readonly string[]).includes(key)) return builtIn(key as AgentPresetKey)
  const rows = await db
    .select()
    .from(agentPresets)
    .where(and(eq(agentPresets.key, key), live(projectId)))
    .orderBy(sql`${agentPresets.projectId} is null`)
    .limit(1)
  return rows[0] ? fromRow(rows[0]) : null
}

export { rolesOf }
