import { LEGACY_KEYS, LEGACY_PROVIDER_IDS, providerSpec, type Me, type SettingKey, type SettingWarning } from '@yoda/shared'
import { AppUrlsPut, MemberRolesPut, MoveWorkItems, REASONING_LEVELS, Project, ProjectCreate, ProjectDetail, ProjectListItem, ProjectPatch, ProjectStepAgent, ProjectTriage, projectStepAgentIssue, OrgUnitInput, UnitFilterQuery } from '@yoda/shared'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { forbidden, HttpError, invalidState, lastPm, notStaff, notFound, requireAdmin, requireStaff } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { people, projectMembers, projectRepos, projects } from '../db/schema.js'
import { forgetProjectAi } from '../requests/similar.js'
import { createOrgUnit, staffModuleOn } from '../staff/service.js'
import { canManageProject, lockProject } from '../projects/access.js'
import { listAppUrls, replaceAppUrls } from '../projects/app-urls.js'
import { backfillOwnerUnits, listOrgUnits, mayAddUnits, toUnitRef, openStaffUnitOf, requireOpenUnit, unitRefs, unitScope } from '../projects/owner-unit.js'
import { moveWorkItems } from '../projects/move.js'
import { normaliseMemberRoles } from '../projects/shared-space.js'
import { nameTaken } from '../secretary/project-tools.js'
import { chatAgentLimits } from '../secretary/agentic.js'
import { departmentStepAgent } from '../ai/steps.js'
import { configProviders, parseModelId, providerProblem } from '../ai/models.js'
import { isPriced } from '../ai/gateway.js'
import { canSeeProject, listTemplates } from '../work/queries.js'
import { projectMinutesDefault, projectMinutesLimit } from '../agent-tasks/budget.js'
import { recordEvent, runWork } from '../work/context.js'
import { actorOf, lockProviderOverrides } from './admin-settings.js'
import { resumeProjectAi, unassignMemberTasks } from '../work/engine.js'

type ProjectRow = typeof projects.$inferSelect

/**
 * A project's own deep model (1.91.0) names a usable provider of System settings → AI: 422 `unknown_provider` or
 * `provider_unusable` (switched off, no URL or no key) otherwise; a later switch-off or removal is refused while
 * the project names the provider, and a call meanwhile fails (never another provider). Whether the model exists is
 * the provider test's job. A model without a price on a cloud provider is saved with an `unpriced_model` warning:
 * its calls cost nothing in the usage totals and a budgeted project refuses them.
 */
function checkProjectModel(app: FastifyInstance, spec: string): SettingWarning[] {
  const { provider, model } = parseModelId(spec)
  const p = configProviders(app.deps.config).find((x) => x.id === provider)
  if (!p) throw new HttpError(422, { error: 'bad_request', reason: 'unknown_provider' })
  if (providerProblem(p)) throw new HttpError(422, { error: 'bad_request', reason: 'provider_unusable' })
  return !providerSpec(p.type).selfHosted && !isPriced(model) ? [{ key: 'aiModelDeep', code: 'unpriced_model' }] : []
}

/**
 * Who sees a project's own deep model (its provider and model name): admins and the project's PMs, the people who
 * manage its AI settings; everyone else gets null (L5 of the 1.91.0 review).
 */
const seesAiModel = (me: Me, members: { personId: string; roles: readonly string[] }[]): boolean =>
  me.isAdmin || members.some((m) => m.personId === me.id && m.roles.includes('PM'))

/** The settings the providers in effect come from: the list, the key map and the pre-1.8.0 slots. */
const PROVIDER_SETTING_KEYS: SettingKey[] = ['ai.providers', 'ai.providerKeys', ...LEGACY_PROVIDER_IDS.flatMap((id) => Object.values(LEGACY_KEYS[id]) as SettingKey[])]

const toProject = (row: ProjectRow, minutesDefault: number): Project => {
  const minutes = projectMinutesLimit(row, minutesDefault)
  return Project.parse({
    id: row.id,
    name: row.name,
    description: row.description,
    kind: row.kind,
    status: row.status,
    archivedAt: row.archivedAt ? row.archivedAt.toISOString() : null,
    noAi: row.noAi,
    autonomy: row.autonomy,
    aiBudgetUsd: row.aiBudgetUsd === null ? null : Number(row.aiBudgetUsd),
    aiModelDeep: row.aiModelDeep,
    aiIntake: row.aiIntake,
    triage: ProjectTriage.parse(row.triage ?? {}),
    webEnabled: row.webEnabled,
    language: row.language ?? {},
    webBlockedDomains: row.webBlockedDomains,
    webAllowedDomains: row.webAllowedDomains,
    knowledgeReviewDays: row.knowledgeReviewDays,
    knowledgeRefresh: row.knowledgeRefresh,
    releaseBranches: row.releaseBranches,
    runnerMinutesBudget: minutes.limit,
    runnerMinutesSource: minutes.source,
    runnerMinutesDefault: minutesDefault,
    agentExec: row.agentExec,
    runnerAutoMode: row.runnerAutoMode,
    agentWriteRepoIds: row.agentWriteRepoIds,
    infraAiDetail: row.infraAiDetail as 'full' | 'summary',
    aliases: row.aliases,
    clinical: row.clinical,
    workflowSettings: row.workflowSettings,
    chatAgent: row.chatAgent,
    stepAgent: ProjectStepAgent.parse(row.stepAgent ?? {}),
    ownerUnitId: row.ownerUnitId,
    createdAt: row.createdAt.toISOString(),
  })
}

async function loadDetail(db: Db | Tx, id: string): Promise<ProjectDetail | null> {
  const [row] = await db.select().from(projects).where(eq(projects.id, id))
  if (!row) return null
  const members = await db
    .select({
      personId: projectMembers.personId,
      displayName: people.displayName,
      roles: projectMembers.roles,
    })
    .from(projectMembers)
    .innerJoin(people, eq(people.id, projectMembers.personId))
    .where(eq(projectMembers.projectId, id))
    .orderBy(asc(people.displayName), asc(people.id))
  const ownerUnit = (await unitRefs(db, [row.ownerUnitId])).get(row.ownerUnitId ?? '') ?? null
  return ProjectDetail.parse({ ...toProject(row, await projectMinutesDefault(db)), members, ownerUnit })
}

/**
 * Outstanding staff tasks per person across all projects, in one grouped query: assigned and open or in
 * progress, plus proposed to them. People without any are absent.
 */
async function openTaskCounts(db: Db, personIds: string[]): Promise<Map<string, number>> {
  if (!personIds.length) return new Map()
  const ids = sql.join(personIds.map((id) => sql`${id}::uuid`), sql`, `)
  const rows = await db.execute<{ person_id: string; n: number }>(sql`
    SELECT person_id, count(*)::int AS n FROM (
      SELECT t.assignee_id AS person_id FROM tasks t
        WHERE t.role <> 'REQUESTER' AND t.superseded_at IS NULL AND t.state IN ('open', 'in_progress')
          AND t.assignee_id IN (${ids})
      UNION ALL
      SELECT t.proposed_assignee_id FROM tasks t
        WHERE t.role <> 'REQUESTER' AND t.superseded_at IS NULL AND t.state = 'proposed'
          AND t.proposed_assignee_id IN (${ids})
    ) x GROUP BY person_id
  `)
  return new Map(rows.map((r) => [r.person_id, r.n]))
}

/**
 * PM names, member counts and newest event time of `rows`, for the projects list: one query for the members, one
 * for the last activity (a max per project, answered from `events_project_created_idx`).
 */
async function listExtras(db: Db, me: Me, rows: ProjectRow[]): Promise<ProjectListItem[]> {
  const ids = rows.map((r) => r.id)
  if (!ids.length) return []
  const inIds = sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)
  const [minutesDefault, members, last, units] = await Promise.all([
    projectMinutesDefault(db),
    db
      .select({ projectId: projectMembers.projectId, personId: projectMembers.personId, name: people.displayName, roles: projectMembers.roles })
      .from(projectMembers)
      .innerJoin(people, eq(people.id, projectMembers.personId))
      .where(sql`${projectMembers.projectId} in (${inIds})`)
      .orderBy(asc(people.displayName), asc(people.id)),
    db.execute<{ project_id: string; at: string | Date | null }>(sql`
      SELECT p.id AS project_id, (SELECT max(e.created_at) FROM events e WHERE e.project_id = p.id) AS at
      FROM unnest(ARRAY[${inIds}]) AS p(id)
    `),
    unitRefs(db, rows.map((r) => r.ownerUnitId)),
  ])
  const byProject = new Map<string, { pms: string[]; count: number; myPm: boolean }>()
  for (const m of members) {
    const g = byProject.get(m.projectId) ?? { pms: [], count: 0, myPm: false }
    g.count++
    if (m.roles.includes('PM')) g.pms.push(m.name)
    if (m.roles.includes('PM') && m.personId === me.id) g.myPm = true
    byProject.set(m.projectId, g)
  }
  const lastAt = new Map(last.map((r) => [r.project_id, r.at === null ? null : new Date(r.at).toISOString()]))
  return rows.map((row) =>
    ProjectListItem.parse({
      ...toProject(row, minutesDefault),
      ...(me.isAdmin || byProject.get(row.id)?.myPm ? {} : { aiModelDeep: null }),
      pmNames: byProject.get(row.id)?.pms ?? [],
      memberCount: byProject.get(row.id)?.count ?? 0,
      lastActivityAt: lastAt.get(row.id) ?? null,
      ownerUnit: units.get(row.ownerUnitId ?? '') ?? null,
      canManage: me.isAdmin || !!byProject.get(row.id)?.myPm,
    }),
  )
}

const ProjectParams = z.object({ id: z.string().uuid() })
const MemberParams = z.object({ id: z.string().uuid(), personId: z.string().uuid() })
const ProjectArchiveBody = z.object({ reason: z.string().trim().max(2000).optional() }).default({})

/** True if `personId` is a PM and no other PM exists while other members remain. */
async function isLastPm(tx: Tx, projectId: string, personId: string): Promise<boolean> {
  const members = await tx
    .select({ personId: projectMembers.personId, roles: projectMembers.roles })
    .from(projectMembers)
    .where(eq(projectMembers.projectId, projectId))
  const others = members.filter((m) => m.personId !== personId)
  return others.length > 0 && !others.some((m) => m.roles.includes('PM'))
}

export function projectRoutes(app: FastifyInstance): void {
  const db = () => app.deps.db

  /** 1.108.0: the unit tree for the owning-unit picker and the unit filters, and the reader's own staff unit. */
  app.get('/org-units', async (request) => {
    requireStaff(request)
    return listOrgUnits(db(), request.me)
  })

  /**
   * 1.113.6: add a unit from the owning-unit picker (admins and HR admins, the staff module on), with the rules and the
   * HR audit of the หน่วยงาน page (`createOrgUnit`); the picker then selects it.
   */
  app.post('/org-units', async (request, reply) => {
    requireStaff(request)
    if (!(await staffModuleOn(db()))) throw invalidState('staff_module_off')
    if (!(await mayAddUnits(db(), request.me))) throw forbidden()
    const input = OrgUnitInput.parse(request.body)
    const row = await db().transaction((tx) => createOrgUnit(tx, request.me.id, input))
    return reply.status(201).send({ ...toUnitRef(row), parentId: row.parentId })
  })

  /** 1.113.4: fill the owning unit of projects without one from their PMs' staff unit (admin; recorded per project). */
  app.post('/org-units/backfill', async (request) => {
    requireAdmin(request)
    return runWork(app.deps, { id: request.me.id, kind: 'person' }, (ctx) => backfillOwnerUnits(ctx))
  })

  app.get('/projects', async (request) => {
    requireStaff(request)
    const me = request.me
    // 1.108.0: `?unit=` keeps the projects owned by that unit or one of its sub-units.
    const { unit } = UnitFilterQuery.parse(request.query ?? {})
    const scope = unit ? await unitScope(db(), unit) : null
    // The shared space (งานส่วนกลาง) first, then by name.
    const sharedFirst = sql`${projects.kind} = 'shared' desc`
    const rows = me.isAdmin
      ? await db().select().from(projects).orderBy(sharedFirst, asc(projects.name))
      : await db()
          .select({ p: projects })
          .from(projects)
          .innerJoin(projectMembers, eq(projectMembers.projectId, projects.id))
          .where(eq(projectMembers.personId, me.id))
          .orderBy(sharedFirst, asc(projects.name))
          .then((r) => r.map((x) => x.p))
    return listExtras(db(), me, scope ? rows.filter((r) => r.ownerUnitId !== null && scope.has(r.ownerUnitId)) : rows)
  })

  app.post('/projects', async (request, reply) => {
    requireAdmin(request)
    const body = ProjectCreate.parse(request.body)
    // 1.108.0: the owning unit chosen, else the creator's own open staff unit (none without one).
    const row = await db().transaction(async (tx) => {
      if (body.ownerUnitId) await requireOpenUnit(tx, body.ownerUnitId)
      const ownerUnitId = body.ownerUnitId !== undefined ? body.ownerUnitId : await openStaffUnitOf(tx, request.me.id)
      const [r] = await tx.insert(projects).values({ name: body.name, description: body.description, createdBy: request.me.id, ownerUnitId }).returning()
      return r
    })
    if (!row) throw new Error('insert returned no row')
    return reply.status(201).send(toProject(row, await projectMinutesDefault(db())))
  })

  app.get('/projects/:id', async (request) => {
    requireStaff(request)
    const { id } = ProjectParams.parse(request.params)
    const detail = await loadDetail(db(), id)
    if (!detail) throw notFound()
    const me = request.me
    if (!me.isAdmin && !detail.members.some((m) => m.personId === me.id)) throw notFound()
    const load = await openTaskCounts(db(), detail.members.map((m) => m.personId))
    const aiModelDeep = seesAiModel(me, detail.members) ? detail.aiModelDeep : null
    return { ...detail, aiModelDeep, members: detail.members.map((m) => ({ ...m, openTasks: load.get(m.personId) ?? 0 })) }
  })

  app.put('/projects/:id/members/:personId', async (request) => {
    requireStaff(request)
    const { id, personId } = MemberParams.parse(request.params)
    const asked = MemberRolesPut.parse(request.body).roles
    await requireManage(request, id)
    // runWork so task.unassigned events (roles dropped) are published after commit.
    return runWork(app.deps, { id: request.me.id, kind: 'person' }, async (ctx) => {
      const { tx } = ctx
      await lockProject(tx, id)
      // Re-check under the lock: the caller may have been demoted or removed meanwhile.
      if (!(await canManageProject(tx, request.me, id))) throw forbidden()
      const [locked] = await tx.select({ status: projects.status }).from(projects).where(eq(projects.id, id))
      if (locked?.status === 'archived') throw invalidState('project_archived')
      const [person] = await tx
        .select({
          isAdmin: people.isAdmin,
          staffOverride: people.staffOverride,
          lastSeenStaff: people.lastSeenStaff,
        })
        .from(people)
        .where(eq(people.id, personId))
      if (!person) throw notFound()
      if (!(person.isAdmin || (person.staffOverride ?? person.lastSeenStaff))) throw notStaff()
      // MEMBER (no role) exists only in the shared space, where it replaces an empty set of roles.
      const [kind] = await tx.select({ kind: projects.kind }).from(projects).where(eq(projects.id, id))
      const normalised = normaliseMemberRoles(asked, kind?.kind === 'shared')
      if (!normalised) throw new HttpError(422, { error: 'bad_request', reason: 'member_role_shared_only' })
      const roles = normalised as typeof asked
      const [current] = await tx
        .select({ roles: projectMembers.roles })
        .from(projectMembers)
        .where(and(eq(projectMembers.projectId, id), eq(projectMembers.personId, personId)))
      if (!roles.includes('PM') && current?.roles.includes('PM') && (await isLastPm(tx, id, personId))) throw lastPm()
      // The OWNER role meets the access and patient-data floors (workflow library D5, D11): only an admin grants it,
      // and every grant or removal is in the settings audit.
      const hadOwner = !!current?.roles.includes('OWNER')
      const hasOwner = (roles as string[]).includes('OWNER')
      if (hasOwner && !hadOwner && !request.me.isAdmin) throw new HttpError(403, { error: 'forbidden', reason: 'owner_admin_only' })
      if (hasOwner !== hadOwner) {
        await app.deps.settings?.audit(
          { action: hasOwner ? 'project.owner_granted' : 'project.owner_removed', actor: actorOf(request), key: `project:${id}`, newValue: { personId }, result: 'ok' },
          tx,
        )
      }
      await tx
        .insert(projectMembers)
        // Set by hand: the shared space's sync leaves these roles alone (a coordinator made on purpose stays one).
        .values({ projectId: id, personId, roles, autoRoles: false })
        .onConflictDoUpdate({
          target: [projectMembers.projectId, projectMembers.personId],
          set: { roles, autoRoles: false },
        })
      // Roles taken away: their active tasks in those roles go back to the PM (after the update, like removal).
      const dropped = (current?.roles ?? []).filter((r) => !(roles as string[]).includes(r))
      if (dropped.length) await unassignMemberTasks(ctx, id, personId, dropped)
      const detail = await loadDetail(tx, id)
      if (!detail) throw notFound()
      return detail
    })
  })

  app.delete('/projects/:id/members/:personId', async (request, reply) => {
    requireStaff(request)
    const { id, personId } = MemberParams.parse(request.params)
    await requireManage(request, id)
    const me = request.me
    // runWork so the task.unassigned events are published after commit.
    await runWork(app.deps, { id: me.id, kind: 'person' }, async (ctx) => {
      const { tx } = ctx
      await lockProject(tx, id)
      if (!(await canManageProject(tx, me, id))) throw forbidden()
      const [locked] = await tx.select({ status: projects.status }).from(projects).where(eq(projects.id, id))
      if (locked?.status === 'archived') throw invalidState('project_archived')
      const [current] = await tx
        .select({ roles: projectMembers.roles })
        .from(projectMembers)
        .where(and(eq(projectMembers.projectId, id), eq(projectMembers.personId, personId)))
      if (!current) throw notFound()
      if (current.roles.includes('PM') && (await isLastPm(tx, id, personId))) throw lastPm()
      // Every staff member belongs to the shared space: only someone who is no longer staff can be removed from it.
      const [space] = await tx.select({ kind: projects.kind }).from(projects).where(eq(projects.id, id))
      if (space?.kind === 'shared') {
        const [p] = await tx
          .select({ isAdmin: people.isAdmin, staffOverride: people.staffOverride, lastSeenStaff: people.lastSeenStaff })
          .from(people)
          .where(eq(people.id, personId))
        if (p && (p.isAdmin || (p.staffOverride ?? p.lastSeenStaff))) throw invalidState('shared_space_member')
      }
      await tx
        .delete(projectMembers)
        .where(and(eq(projectMembers.projectId, id), eq(projectMembers.personId, personId)))
      if (current.roles.includes('OWNER')) {
        await app.deps.settings?.audit({ action: 'project.owner_removed', actor: actorOf(request), key: `project:${id}`, newValue: { personId }, result: 'ok' }, tx)
      }
      // After the delete: work in flight that still sees the member is waited for inside.
      await unassignMemberTasks(ctx, id, personId)
    })
    return reply.status(204).send()
  })

  app.post('/projects/:id/archive', async (request) => {
    requireStaff(request)
    const { id } = ProjectParams.parse(request.params)
    const body = ProjectArchiveBody.parse(request.body ?? {})
    await requireManage(request, id)
    return runWork(app.deps, { id: request.me.id, kind: 'person' }, async (ctx) => {
      const { tx } = ctx
      await lockProject(tx, id)
      if (!(await canManageProject(tx, request.me, id))) throw forbidden()
      const [row] = await tx.select({ kind: projects.kind, status: projects.status }).from(projects).where(eq(projects.id, id))
      if (!row) throw notFound()
      if (row.kind === 'shared') throw invalidState('shared_space_not_archivable')
      // Repeated calls are a no-op: no new event, and the original archivedAt stays.
      if (row.status !== 'archived') {
        await tx.update(projects).set({ status: 'archived', archivedAt: new Date() }).where(eq(projects.id, id))
        await recordEvent(ctx, { type: 'project.archived', projectId: id, workItemId: null, taskId: null, reason: body.reason || null })
      }
      const detail = await loadDetail(tx, id)
      if (!detail) throw notFound()
      return detail
    })
  })

  app.post('/projects/:id/restore', async (request) => {
    requireStaff(request)
    const { id } = ProjectParams.parse(request.params)
    const body = ProjectArchiveBody.parse(request.body ?? {})
    await requireManage(request, id)
    return runWork(app.deps, { id: request.me.id, kind: 'person' }, async (ctx) => {
      const { tx } = ctx
      await lockProject(tx, id)
      if (!(await canManageProject(tx, request.me, id))) throw forbidden()
      const [row] = await tx.select({ kind: projects.kind, status: projects.status }).from(projects).where(eq(projects.id, id))
      if (!row) throw notFound()
      if (row.kind === 'shared') throw invalidState('shared_space_not_archivable')
      // Repeated calls are a no-op: no new event.
      if (row.status === 'archived') {
        await tx.update(projects).set({ status: 'active', archivedAt: null }).where(eq(projects.id, id))
        await recordEvent(ctx, { type: 'project.restored', projectId: id, workItemId: null, taskId: null, reason: body.reason || null })
      }
      const detail = await loadDetail(tx, id)
      if (!detail) throw notFound()
      return detail
    })
  })

  app.patch('/projects/:id', async (request) => {
    requireStaff(request)
    const { id } = ProjectParams.parse(request.params)
    const patch = ProjectPatch.parse(request.body)
    // noAi and the AI and runner-minute budgets are admin-only; autonomy, AI intake, web and knowledge refresh stay
    // PM/admin. Checked before any write.
    // `clinical` sets a policy floor (workflow library D5): admins only, like the other department-wide limits.
    // 1.91.0: so is the project's own deep model (it decides what the project's heaviest AI work costs).
    if (patch.noAi !== undefined || patch.aiBudgetUsd !== undefined || patch.aiModelDeep !== undefined || patch.runnerMinutesBudget !== undefined || patch.clinical !== undefined) requireAdmin(request)
    const warnings = patch.aiModelDeep ? checkProjectModel(app, patch.aiModelDeep) : []
    // The change is audited: no audit store, no change (L3 of the 1.91.0 review).
    const settings = app.deps.settings
    if ((patch.aiModelDeep !== undefined || patch.runnerMinutesBudget !== undefined) && !settings) throw new HttpError(503, { error: 'settings_unavailable' })
    await requireManage(request, id)
    // runWork so jobs queued when AI is switched back on are sent after commit.
    return runWork(app.deps, { id: request.me.id, kind: 'person' }, async (ctx) => {
      const { tx } = ctx
      await lockProject(tx, id)
      if (!(await canManageProject(tx, request.me, id))) throw forbidden()
      const [before] = await tx.select({ noAi: projects.noAi, aiModelDeep: projects.aiModelDeep, runnerMinutesBudget: projects.runnerMinutesBudget, runnerMinutesFollowDefault: projects.runnerMinutesFollowDefault, triage: projects.triage, ownerUnitId: projects.ownerUnitId, status: projects.status }).from(projects).where(eq(projects.id, id))
      if (before?.status === 'archived') throw invalidState('project_archived')
      const set: Partial<typeof projects.$inferInsert> = {}
      if (patch.autonomy !== undefined) set.autonomy = patch.autonomy
      if (patch.aiIntake !== undefined) set.aiIntake = patch.aiIntake
      // Request triage (1.90.0, D1): the PM or an admin turns the request inbox off (or back on) for the project.
      // Phase B (1.111.0): the fields sent change, the rest stay (the members tab sends `enabled` alone).
      if (patch.triage !== undefined) set.triage = ProjectTriage.parse({ ...ProjectTriage.parse(before?.triage ?? {}), ...patch.triage })
      if (patch.noAi !== undefined) set.noAi = patch.noAi
      // Web lookup (D6): the PM or an admin.
      if (patch.webEnabled !== undefined) set.webEnabled = patch.webEnabled
      // 1.84.0 language settings: the PM or an admin; each field null = the department's (a field left out is kept).
      if (patch.language !== undefined) {
        const [cur] = await tx.select({ language: projects.language }).from(projects).where(eq(projects.id, id))
        set.language = Object.fromEntries(Object.entries({ ...(cur?.language ?? {}), ...patch.language }).filter(([, v]) => v !== null && v !== undefined))
      }
      // Aliases (chat project resolution): the PM or an admin. An alias that is (or closely matches) another
      // project's name or alias would send people's requests to the wrong project: refused (409 alias_taken,
      // naming only the alias given, not the other project).
      if (patch.aliases !== undefined) {
        for (const alias of patch.aliases) {
          if (await nameTaken(tx, alias, id)) throw new HttpError(409, { error: 'alias_taken', alias })
        }
        set.aliases = patch.aliases
      }
      if (patch.webBlockedDomains !== undefined) set.webBlockedDomains = patch.webBlockedDomains
      if (patch.webAllowedDomains !== undefined) set.webAllowedDomains = patch.webAllowedDomains
      // Knowledge review (D7): the PM or an admin; runner minutes (D10): admins.
      if (patch.knowledgeReviewDays !== undefined) set.knowledgeReviewDays = patch.knowledgeReviewDays
      if (patch.knowledgeRefresh !== undefined) set.knowledgeRefresh = patch.knowledgeRefresh
      // Large projects D3: release branches at freeze (opt-in): the PM or an admin.
      if (patch.releaseBranches !== undefined) set.releaseBranches = patch.releaseBranches
      if (patch.runnerMinutesBudget !== undefined && before) {
        const follow = patch.runnerMinutesBudget === 'default'
        // 600 while it follows the default: what a release before 1.122.3 would apply after a rollback (null is "no limit").
        const next = { runnerMinutesFollowDefault: follow, runnerMinutesBudget: patch.runnerMinutesBudget === 'default' ? 600 : patch.runnerMinutesBudget }
        const minutesDefault = await projectMinutesDefault(tx)
        const from = projectMinutesLimit(before, minutesDefault)
        const to = projectMinutesLimit(next, minutesDefault)
        if (from.source !== to.source || from.limit !== to.limit) {
          Object.assign(set, next)
          await settings!.audit({ action: 'project.runner_minutes', actor: actorOf(request), key: `project:${id}`, newValue: { from, to }, result: 'ok' }, tx)
        }
      }
      // Agent tasks may run commands (D5): the PM or an admin; the ceiling for every preset (D3).
      if (patch.agentExec !== undefined) set.agentExec = patch.agentExec
      // 1.82.0: Claude Code auto mode for the runner agents of code tasks: the PM or an admin.
      if (patch.runnerAutoMode !== undefined) set.runnerAutoMode = patch.runnerAutoMode
      // Repos agent tasks may write (phase 5, §6.1): the PM or an admin; linked repos only; recorded for the audit.
      if (patch.agentWriteRepoIds !== undefined) {
        const ids = [...new Set(patch.agentWriteRepoIds)]
        const linked = ids.length
          ? await tx.select({ id: projectRepos.id }).from(projectRepos).where(and(eq(projectRepos.projectId, id), inArray(projectRepos.id, ids)))
          : []
        if (linked.length !== ids.length) throw new HttpError(422, { error: 'bad_request', reason: 'repo_not_linked' })
        const [cur] = await tx.select({ ids: projects.agentWriteRepoIds }).from(projects).where(eq(projects.id, id))
        const before = [...(cur?.ids ?? [])].sort()
        const after = [...ids].sort()
        if (before.join() !== after.join()) {
          set.agentWriteRepoIds = ids
          await recordEvent(ctx, {
            type: 'project.agent_write_changed',
            projectId: id,
            workItemId: null,
            taskId: null,
            payload: { repoIds: after, added: after.filter((r) => !before.includes(r)), removed: before.filter((r) => !after.includes(r)) },
          })
        }
      }
      // Infrastructure detail for the AI (infra assets D6): the PM or an admin.
      if (patch.infraAiDetail !== undefined) set.infraAiDetail = patch.infraAiDetail
      if (patch.clinical !== undefined) set.clinical = patch.clinical
      // Workflows the project offers and its defaults (workflow library §6.1, D6): the PM or an admin.
      if (patch.workflowSettings !== undefined) {
        const known = new Set((await listTemplates(tx, id)).map((t) => t.key))
        const { disabled, defaults } = patch.workflowSettings
        const off = new Set(disabled)
        if (disabled.some((k) => !known.has(k))) throw new HttpError(422, { error: 'bad_request', reason: 'unknown_workflow' })
        if (off.size >= known.size) throw new HttpError(422, { error: 'bad_request', reason: 'no_workflow_left' })
        if (Object.values(defaults).some((k) => !known.has(k) || off.has(k))) throw new HttpError(422, { error: 'bad_request', reason: 'default_not_offered' })
        set.workflowSettings = { disabled: [...off].sort(), defaults }
      }
      // The secretary's limits (1.41.0): the PM or an admin, never above the department's.
      if (patch.chatAgent !== undefined) {
        const dept = await chatAgentLimits(tx, null)
        const c = patch.chatAgent
        const above =
          (c.maxSteps !== null && c.maxSteps > dept.maxSteps) ||
          (c.maxSeconds !== null && c.maxSeconds > dept.maxSeconds) ||
          (c.maxTokens !== null && c.maxTokens > dept.maxTokens) ||
          (c.reasoning !== null && REASONING_LEVELS.indexOf(c.reasoning) > REASONING_LEVELS.indexOf(dept.reasoning))
        if (above) throw new HttpError(422, { error: 'bad_request', reason: 'above_department_limit' })
        set.chatAgent = c
      }
      // Agentic steps (1.63.0): the PM or an admin may turn a step or runner delegation off, or lower a limit.
      if (patch.stepAgent !== undefined) {
        if (projectStepAgentIssue(await departmentStepAgent(tx), patch.stepAgent)) throw new HttpError(422, { error: 'bad_request', reason: 'above_department_limit' })
        set.stepAgent = patch.stepAgent
      }
      if (patch.aiModelDeep !== undefined && patch.aiModelDeep !== (before?.aiModelDeep ?? null)) {
        if (patch.aiModelDeep) {
          // Not at the same time as a save of System settings → AI that removes or changes the provider: under the
          // lock that save takes, check again on the providers as now saved (1.91.0 re-review R4).
          await lockProviderOverrides(tx)
          for (const key of PROVIDER_SETTING_KEYS) await settings!.reloadSetting(key)
          checkProjectModel(app, patch.aiModelDeep)
        }
        set.aiModelDeep = patch.aiModelDeep
        await settings!.audit(
          { action: 'project.ai_model_deep', actor: actorOf(request), key: `project:${id}`, newValue: { from: before?.aiModelDeep ?? null, to: patch.aiModelDeep }, result: 'ok' },
          tx,
        )
      }
      // 1.108.0, the owning unit: the PM or an admin; an open unit (a closed one stays only where it already was).
      if (patch.ownerUnitId !== undefined && patch.ownerUnitId !== (before?.ownerUnitId ?? null)) {
        if (patch.ownerUnitId) await requireOpenUnit(tx, patch.ownerUnitId)
        set.ownerUnitId = patch.ownerUnitId
        await recordEvent(ctx, {
          type: 'project.owner_unit_changed',
          projectId: id,
          workItemId: null,
          taskId: null,
          payload: { from: before?.ownerUnitId ?? null, to: patch.ownerUnitId },
        })
      }
      if (patch.aiBudgetUsd !== undefined) {
        set.aiBudgetUsd = patch.aiBudgetUsd === null ? null : patch.aiBudgetUsd.toFixed(2)
      }
      if (Object.keys(set).length > 0) await tx.update(projects).set(set).where(eq(projects.id, id))
      if (before?.noAi && patch.noAi === false) await resumeProjectAi(ctx, id)
      if (before && !before.noAi && patch.noAi === true) await forgetProjectAi(tx, id)
      const detail = await loadDetail(tx, id)
      if (!detail) throw notFound()
      // The caller manages the project (admin or PM), so the detail keeps the deep model; warnings only on a new one.
      return warnings.length ? { ...detail, warnings } : detail
    })
  })

  // Move work items of the shared space (งานส่วนกลาง) to a project, or to a new one an administrator creates (1.43.0).
  app.post('/projects/:id/move-items', async (request) => {
    requireStaff(request)
    const { id } = ProjectParams.parse(request.params)
    const body = MoveWorkItems.parse(request.body)
    if (!(await canSeeProject(db(), request.me, id))) throw notFound()
    return runWork(app.deps, { id: request.me.id, kind: 'person' }, (ctx) =>
      moveWorkItems(ctx, request.me, id, body, {
        audit: async (e) => {
          await app.deps.settings?.audit({ action: e.action, actor: actorOf(request), key: `project:${id}`, newValue: e.newValue, result: 'ok' }, ctx.tx)
        },
      }),
    )
  })

  // Application URLs (Yoda Reporter URL mapping, plan A7): members read, the PM or an admin replaces the list.
  const visibleProject = async (me: Me, id: string) => {
    const [p] = await db().select({ id: projects.id }).from(projects).where(eq(projects.id, id))
    if (!p || !(await canSeeProject(db(), me, id))) throw notFound()
  }

  app.get('/projects/:id/app-urls', async (request) => {
    requireStaff(request)
    const { id } = ProjectParams.parse(request.params)
    await visibleProject(request.me, id)
    return listAppUrls(db(), id)
  })

  app.put('/projects/:id/app-urls', async (request) => {
    requireStaff(request)
    const { id } = ProjectParams.parse(request.params)
    await visibleProject(request.me, id)
    const body = AppUrlsPut.parse(request.body)
    return runWork(app.deps, { id: request.me.id, kind: 'person' }, async ({ tx }) => {
      await lockProject(tx, id)
      if (!(await canManageProject(tx, request.me, id))) throw forbidden()
      const [locked] = await tx.select({ status: projects.status }).from(projects).where(eq(projects.id, id))
      if (locked?.status === 'archived') throw invalidState('project_archived')
      return replaceAppUrls(tx, id, body, request.me.id)
    })
  })

  /** Admin or project PM; otherwise 403. Admins on an unknown project get 404 from the lock. */
  async function requireManage(request: { me: Me }, id: string) {
    if (!(await canManageProject(db(), request.me, id))) throw forbidden()
  }
}
