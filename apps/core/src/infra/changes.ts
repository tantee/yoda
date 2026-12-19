import { createHash } from 'node:crypto'
import type { z } from 'zod'
import {
  ACTIVE_TASK_STATES,
  changeWindowOpen,
  changeWindowsFor,
  codePathsFor,
  DEFAULT_INFRA_POLICY,
  findSecret,
  INFRA_CHANGE_LIVE_STATES,
  INFRA_CHANGE_RUNNER_VERSION,
  INFRA_PROD_APPROVERS,
  INFRA_PLAN_TIMEOUT_MINUTES,
  INFRA_PLAN_VALID_HOURS,
  INFRA_STEP_TIMEOUT_MINUTES,
  InfraChangeRequest,
  InfraEmergencyRecord,
  InfraPolicy,
  infraLevelAllowed,
  olderVersion,
  pathGlobMatches,
  PanelDryRun,
  ProposeInfraChangeInput,
  InfraChangeRevise,
  type InfraChangeApproval,
  type InfraChangeEnvironment,
  type InfraChangeLevel,
  type InfraChangeView,
  type InfraPlan,
  type InfraStepClaim,
  type InfraStepResult,
  type Me,
  type RecordInfraVerificationInput,
  type ReportInfraStepInput,
  type TestLikeEnvironment,
} from '@yoda/shared'
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { agentRuns, agentTasks, infraAssetProjects, infraAssets, infraChanges, infraSources, people, projectMembers, projectRepos, projects, runners, tasks, workItems } from '../db/schema.js'
import { acceptTaskAsSystem } from '../work/engine.js'
import { templateById } from '../workflow/seed.js'
import { hostForRepo, repoRef } from '../code-hosts/connections.js'
import { notify } from '../notifications/service.js'
import { lockProject } from '../projects/access.js'
import { nowOf, type RunnerCtx } from '../runners/claims.js'
import type { MrDeps } from '../runners/merge-requests.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { canSeeProject } from '../work/queries.js'
import { builtIn, rolesOf } from '../agent-tasks/presets.js'
import { lockLiveAgentRun } from '../agent-tasks/runs.js'
import { insertAgentTask, type AgentTaskRow } from '../agent-tasks/service.js'
import { canGrantWrite, writeAllowed } from '../agent-tasks/write.js'
import { prodReady } from './prod-readiness.js'
import { aiScope, masked } from './ai.js'
import { scrubText } from './secrets.js'
import { credentialCooling, credentialSetBy } from '../auth/credential-cooling.js'

/**
 * Infra changes (docs/design/infra-assets-proposal.md §6, phase C). A DEV or PM asks for a change to a test, preview
 * or dev environment, naming its assets (the scope). An `infra-change` agent task plans it: a change as code (level C)
 * on a `yoda/infra-*` branch of a repository the project lets agent tasks write, or a panel action (level T) on an
 * infra-control-panel instance whose host holds synthetic data only. The plan goes through a dry run (the agent's;
 * for level T also the panel's own, run by the infra runner), people approve the exact plan hash, and then:
 *
 * - level C: people merge the MR in the code host and its pipeline applies it (Yoda never merges); the pipeline's
 *   result (for the merge commit only) is the apply, the collectors re-read the affected sources, and a failed
 *   pipeline starts a rollback plan (revert the MR) that people approve again;
 * - level T: the infra runner (`infra-apply`) re-runs the dry run (apply refuses when it changed: the base moved),
 *   records the instance as it was, applies through the CI-scoped token, verifies through the panel's status and
 *   audit, and on failure a rollback change restores what was there.
 *
 * Production (phase D) is changed as code only (D5): a written reason, at least two approvers who neither asked nor
 * ran the plan (the project's PM, and an owner of each affected asset or an admin; a patient-data asset its own
 * owner), inside the environment's change window unless marked urgent (D7), never approved in the code host (the
 * production pipeline's own protected approval decides). Shared hosts are never changed here. Auto mode may plan,
 * never apply (D9): an `auto` change is never auto-approved and never production. Drift is never fixed automatically (D11): nothing here starts from drift. Patient
 * data (D14): no level T on such assets, and an owner of each one must approve. Limits (D15): 20 assets, one change in
 * flight per environment, plans valid 24 hours, 30-minute steps. Rows are never deleted.
 */

type Conn = Db | Tx
export type InfraChangeRow = typeof infraChanges.$inferSelect
type AssetRow = typeof infraAssets.$inferSelect
type SourceRow = typeof infraSources.$inferSelect

const unprocessable = (reason: string) => new HttpError(422, { error: 'bad_request', reason })
const LIVE = INFRA_CHANGE_LIVE_STATES as readonly string[]
const system = { id: null, kind: 'system' as const }

/** The project's infra policy (defaults filled in). */
export async function policyOf(db: Conn, projectId: string): Promise<InfraPolicy> {
  const [p] = await db.select({ policy: projects.infraPolicy }).from(projects).where(eq(projects.id, projectId))
  const parsed = InfraPolicy.safeParse(p?.policy ?? {})
  return parsed.success ? parsed.data : DEFAULT_INFRA_POLICY
}

/** The scope's assets, in the order asked: active and linked to the project; 422 `asset_not_in_project` otherwise. */
async function scopeAssets(db: Conn, projectId: string, ids: string[]): Promise<AssetRow[]> {
  const unique = [...new Set(ids)]
  const rows = await db
    .select({ a: infraAssets })
    .from(infraAssets)
    .innerJoin(infraAssetProjects, and(eq(infraAssetProjects.assetId, infraAssets.id), eq(infraAssetProjects.projectId, projectId)))
    .where(and(inArray(infraAssets.id, unique), eq(infraAssets.state, 'active')))
  if (rows.length !== unique.length) throw unprocessable('asset_not_in_project')
  const byId = new Map(rows.map((r) => [r.a.id, r.a]))
  return unique.map((id) => byId.get(id)!)
}

/** A panel instance a level T change may act on: its source's panel, base URL and the runner credentials (by name). */
type PanelTarget = { asset: AssetRow; source: SourceRow; instance: string; baseUrl: string; ciCredential: string; inventoryCredential: string }

const PANEL_REF = /^(appctl|infractl)\/instance\/([^/]+)$/

/**
 * The scope's panel instances a direct change may use: a stack an infra-panel source reports (appctl or infractl),
 * whose source is enabled, has an infra runner, a CI credential, and is marked synthetic-data-only by an admin.
 */
async function panelTargets(db: Conn, assets: AssetRow[]): Promise<PanelTarget[]> {
  const stacks = assets.filter((a) => a.kind === 'stack' && a.sourceKind === 'infra-panel' && a.sourceId && a.sourceRef && PANEL_REF.test(a.sourceRef))
  if (!stacks.length) return []
  const sources = await db.select().from(infraSources).where(inArray(infraSources.id, [...new Set(stacks.map((a) => a.sourceId!))]))
  const byId = new Map(sources.map((s) => [s.id, s]))
  const out: PanelTarget[] = []
  for (const a of stacks) {
    const s = byId.get(a.sourceId!)
    if (!s || s.kind !== 'infra-panel' || !s.enabled || !s.runnerId) continue
    const st = s.settings as { appctlUrl?: string | null; infractlUrl?: string | null; credential?: string; ciCredential?: string | null; syntheticDataOnly?: boolean }
    const [, panel, ref] = PANEL_REF.exec(a.sourceRef!)!
    const baseUrl = panel === 'appctl' ? st.appctlUrl : st.infractlUrl
    if (st.syntheticDataOnly !== true || !st.ciCredential || !st.credential || !baseUrl) continue
    const instance = typeof a.attributes.panelInstance === 'string' ? a.attributes.panelInstance : ref!
    out.push({ asset: a, source: s, instance, baseUrl: baseUrl.replace(/\/+$/, ''), ciCredential: st.ciCredential, inventoryCredential: st.credential })
  }
  return out
}

// ---------------------------------------------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------------------------------------------

type ChangeSpec = {
  projectId: string
  requestedBy: string
  origin: 'person' | 'auto' | 'rollback'
  environment: InfraChangeEnvironment
  level: InfraChangeLevel
  assets: AssetRow[]
  repoId: string | null
  goal: string
  timeoutMinutes?: number
  rollbackOf?: string | null
  /** Production: the written reason (D7); urgency lets approval and merge happen outside the change window. */
  requestReason?: string | null
  urgent?: boolean
  urgentReason?: string | null
  /** Who set urgency (a PM or an admin; null when the system did, for a rollback). */
  urgentBy?: string | null
  /** A revised plan: the people who revised it (the requester stays the original one) and who granted the write. */
  revisedBy?: string[]
  grantedBy?: string | null
  /** The work item whose `infra-change` gate this change completes (workflow library §5.2), and that gate task. */
  workItemId?: string | null
  gateTaskId?: string | null
}

/**
 * Checks a change against the project's policy and the scope (both levels), then inserts its plan task and the
 * change (`planning`). Call with the project locked.
 */
async function insertChange(ctx: WorkCtx, spec: ChangeSpec): Promise<string> {
  const { tx } = ctx
  const [project] = await tx.select({ noAi: projects.noAi }).from(projects).where(eq(projects.id, spec.projectId))
  if (!project) throw notFound()
  if (project.noAi) throw invalidState('no_ai')
  const policy = await policyOf(tx, spec.projectId)
  if (!infraLevelAllowed(policy, spec.environment, spec.level)) throw unprocessable('level_not_allowed')
  if (spec.environment === 'prod') {
    // D9: auto mode never reaches production; D7: a written reason and an admin's change window.
    if (spec.origin === 'auto') throw invalidState('auto_never_prod')
    if (!spec.requestReason || spec.requestReason.trim().length < 10) throw unprocessable('reason_required')
    if (!changeWindowsFor(policy, 'prod').length) throw invalidState('no_change_window')
  }
  if (spec.urgent && (!spec.urgentReason || spec.urgentReason.trim().length < 10)) throw unprocessable('urgent_reason_required')
  for (const a of spec.assets) {
    if (a.noAi) throw unprocessable('asset_no_ai')
    if (a.environment !== spec.environment) throw unprocessable('asset_environment')
  }
  if (spec.level === 'panel') {
    if (spec.assets.some((a) => a.holdsPatientData)) throw unprocessable('patient_data')
    if (!(await panelTargets(tx, spec.assets)).length) throw unprocessable('no_panel_target')
  } else if (!spec.repoId || !(await writeAllowed(tx, spec.projectId, spec.repoId))) {
    throw invalidState('repo_write_not_allowed')
  } else if (!codePathsFor(policy, spec.repoId, spec.environment).length) {
    // The files a change as code may touch are an admin's list per repository and environment (§6.5).
    throw invalidState('no_code_paths')
  } else if (spec.environment === 'prod' && !(await prodReady(tx, spec.repoId))) {
    // D7: the code host must protect production itself (Yoda never approves the production MR there).
    throw invalidState('prod_not_ready')
  }
  // One change in flight per asset, across projects (an asset several projects use): the assets are locked first.
  const ids = spec.assets.map((a) => a.id)
  await tx.select({ id: infraAssets.id }).from(infraAssets).where(inArray(infraAssets.id, ids)).for('update')
  const [overlap] = await tx
    .select({ id: infraChanges.id })
    .from(infraChanges)
    .where(and(inArray(infraChanges.state, [...LIVE]), sql`${infraChanges.assetIds} && array[${sql.join(ids.map((i) => sql`${i}::uuid`), sql`, `)}]`))
  if (overlap) throw invalidState('change_in_flight')
  // One change in flight per environment of a project (§6.8); the unique index settles a race.
  const [busy] = await tx
    .select({ id: infraChanges.id })
    .from(infraChanges)
    .where(and(eq(infraChanges.projectId, spec.projectId), eq(infraChanges.environment, spec.environment), inArray(infraChanges.state, [...LIVE])))
  if (busy) throw invalidState('change_in_flight')
  const base = builtIn('infra-change')
  // Level T writes no repository: the plan is the panel action (and the agent reads what it needs through Yoda).
  const preset = spec.level === 'code' ? base : { ...base, outputs: base.outputs.filter((o) => o !== 'merge_request'), repos: false }
  const agentTaskId = await insertAgentTask(ctx, {
    projectId: spec.projectId,
    workItemId: null,
    taskId: null,
    preset,
    goal: spec.goal,
    repoIds: spec.level === 'code' ? [spec.repoId!] : [],
    timeoutMinutes: spec.timeoutMinutes ?? INFRA_PLAN_TIMEOUT_MINUTES,
    createdBy: spec.grantedBy ?? spec.requestedBy,
    // D9: auto mode plans as the secretary does (never a write; a person approves before anything applies).
    origin: spec.origin === 'auto' ? 'secretary' : 'person',
    web: false,
    writeRepoId: spec.level === 'code' ? spec.repoId : null,
    writeGrantedBy: spec.level === 'code' ? (spec.grantedBy ?? spec.requestedBy) : null,
  })
  const [row] = await tx
    .insert(infraChanges)
    .values({
      projectId: spec.projectId,
      agentTaskId,
      environment: spec.environment,
      level: spec.level,
      state: 'planning',
      goal: spec.goal,
      origin: spec.origin,
      requestedBy: spec.requestedBy,
      assetIds: spec.assets.map((a) => a.id),
      repoId: spec.level === 'code' ? spec.repoId : null,
      rollbackOf: spec.rollbackOf ?? null,
      requestReason: spec.requestReason?.trim() || null,
      urgent: !!spec.urgent,
      urgentReason: spec.urgent ? spec.urgentReason!.trim() : null,
      urgentBy: spec.urgent ? (spec.urgentBy ?? null) : null,
      revisedBy: [...new Set(spec.revisedBy ?? [])],
      workItemId: spec.workItemId ?? null,
      gateTaskId: spec.gateTaskId ?? null,
    })
    .returning({ id: infraChanges.id })
  await changeEvent(ctx, { id: row!.id, projectId: spec.projectId }, 'infra.change.requested', {
    payload: {
      agentTaskId,
      environment: spec.environment,
      level: spec.level,
      assets: spec.assets.length,
      origin: spec.origin,
      ...(spec.rollbackOf ? { rollbackOf: spec.rollbackOf } : {}),
      ...(spec.urgent ? { urgent: true } : {}),
      ...(spec.revisedBy?.length ? { revisedBy: spec.revisedBy } : {}),
    },
  })
  if (spec.urgent) {
    // D7: urgency (outside the change window) is audited on its own: who set it and why.
    await changeEvent(ctx, { id: row!.id, projectId: spec.projectId }, 'infra.change.urgent', {
      payload: { by: spec.urgentBy ?? null, environment: spec.environment, origin: spec.origin, reason: spec.urgentReason!.trim().slice(0, 500) },
    })
  }
  return row!.id
}

/** May `me` mark a change urgent (approve and merge outside the change window)? A PM of the project, or an admin. */
async function mayMarkUrgent(db: Conn, me: Me, projectId: string): Promise<boolean> {
  return me.isAdmin || (await rolesOf(db, me, projectId)).includes('PM')
}

/**
 * `POST /projects/:id/infra-changes`: a DEV or PM of the project (D8; they grant the plan's branch write by asking)
 * asks for a change to a test, preview or dev environment, or to production as code with a written reason (D5, D7).
 * 409 `change_in_flight` while another change of that environment (or of one of its assets) is open.
 */
export async function requestInfraChange(
  deps: WorkDeps,
  me: Me,
  projectId: string,
  raw: InfraChangeRequest,
  revision: { requestedBy: string; revisedBy: string[] } | null = null,
): Promise<string> {
  const input = InfraChangeRequest.parse(raw)
  if (!me.isStaff) throw forbidden()
  if (!(await canSeeProject(deps.db, me, projectId))) throw notFound()
  if (!(await canGrantWrite(deps.db, me, projectId))) throw forbidden()
  // Urgency skips the change window: only a PM of the project or an admin sets it (and it is audited).
  if (input.urgent && !(await mayMarkUrgent(deps.db, me, projectId))) throw new HttpError(403, { error: 'forbidden', reason: 'urgent_pm_only' })
  try {
    return await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
      await lockProject(ctx.tx, projectId, 'share')
      let gateTaskId: string | null = null
      if (input.workItemId) {
        const [w] = await ctx.tx.select({ projectId: workItems.projectId, state: workItems.state }).from(workItems).where(eq(workItems.id, input.workItemId))
        if (!w || w.projectId !== projectId) throw notFound()
        if (w.state !== 'active') throw invalidState('work_item_not_active')
        // A change is requested for the item's open infra-change gate, and completes only that task.
        gateTaskId = await openInfraGate(ctx.tx, input.workItemId)
        if (!gateTaskId) throw invalidState('no_infra_gate')
      }
      const assets = await scopeAssets(ctx.tx, projectId, input.assetIds)
      return insertChange(ctx, {
        workItemId: input.workItemId ?? null,
        gateTaskId,
        projectId,
        requestedBy: revision?.requestedBy ?? me.id,
        revisedBy: revision?.revisedBy ?? [],
        grantedBy: me.id,
        urgentBy: input.urgent ? me.id : null,
        origin: 'person',
        environment: input.environment,
        level: input.level,
        assets,
        repoId: input.repoId ?? null,
        goal: input.goal,
        timeoutMinutes: input.timeoutMinutes,
        requestReason: input.reason ?? null,
        urgent: input.urgent,
        urgentReason: input.urgentReason ?? null,
      })
    })
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw invalidState('change_in_flight')
    throw err
  }
}

/**
 * Auto mode (D9): a change the system starts for a routine item may only be planned (level T, never a repository
 * write); it is never auto-approved, so a person always approves before it applies. Never started from drift (D11).
 */
export async function requestAutoInfraChange(
  deps: WorkDeps,
  projectId: string,
  input: { goal: string; environment: TestLikeEnvironment; assetIds: string[]; onBehalfOf: string; drift?: boolean },
): Promise<string> {
  if (input.drift) throw invalidState('drift_not_auto_fixed')
  return runWork(deps, system, async (ctx) => {
    await lockProject(ctx.tx, projectId, 'share')
    const [p] = await ctx.tx.select({ autonomy: projects.autonomy }).from(projects).where(eq(projects.id, projectId))
    if (p?.autonomy !== 'auto-assign') throw invalidState('not_auto_assign')
    if ((input.environment as string) === 'prod') throw invalidState('auto_never_prod')
    const assets = await scopeAssets(ctx.tx, projectId, input.assetIds)
    return insertChange(ctx, { projectId, requestedBy: input.onBehalfOf, origin: 'auto', environment: input.environment, level: 'panel', assets, repoId: null, goal: input.goal })
  })
}

/** `POST /projects/:id/infra-changes/emergency` (D12): staff of the project record a change made outside Yoda. */
export async function recordEmergencyChange(deps: WorkDeps, me: Me, projectId: string, raw: InfraEmergencyRecord): Promise<string> {
  const input = InfraEmergencyRecord.parse(raw)
  if (!me.isStaff) throw forbidden()
  if (!(await canSeeProject(deps.db, me, projectId))) throw notFound()
  if ((await rolesOf(deps.db, me, projectId)).length === 0) throw forbidden()
  for (const t of [input.summary, input.reason]) if (findSecret(t)) throw unprocessable('secret_value')
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    await lockProject(ctx.tx, projectId, 'share')
    const assets = await scopeAssets(ctx.tx, projectId, input.assetIds)
    const [row] = await ctx.tx
      .insert(infraChanges)
      .values({
        projectId,
        environment: input.environment,
        level: null,
        state: 'recorded',
        reason: input.reason,
        goal: input.summary,
        origin: 'emergency',
        requestedBy: me.id,
        assetIds: assets.map((a) => a.id),
        applyResult: { ok: true, at: new Date(input.happenedAt).toISOString(), detail: input.reason, checks: [] },
        appliedAt: new Date(input.happenedAt),
      })
      .returning({ id: infraChanges.id })
    await changeEvent(ctx, { id: row!.id, projectId }, 'infra.emergency.recorded', { payload: { environment: input.environment, assets: assets.length, happenedAt: input.happenedAt } })
    // D12: people review a break-glass change after the fact: the project's PMs and the assets' owners are told.
    for (const personId of await reviewersOf(ctx.tx, { projectId, requestedBy: me.id, revisedBy: [] }, assets, false)) {
      await notify(ctx, {
        personId,
        kind: 'infra_alert',
        title: 'มีการแก้ไขโครงสร้างพื้นฐานฉุกเฉิน รอการตรวจทาน',
        body: [...input.summary.replace(/\s+/g, ' ')].slice(0, 200).join(''),
        link: `/infra/changes/${row!.id}`,
        dedupeKey: `infra-emergency:${row!.id}`,
      })
    }
    return row!.id
  })
}

/** The people with one of `roles` in the project. */
async function membersWithRole(db: Conn, projectId: string, roles: string[]): Promise<string[]> {
  const rows = await db
    .select({ personId: projectMembers.personId })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, projectId), sql`${projectMembers.roles} && array[${sql.join(roles.map((r) => sql`${r}`), sql`, `)}]::text[]`))
  return rows.map((r) => r.personId)
}

/**
 * Who reviews a change after the fact: the project's PMs and the affected assets' owners (and, for an unapproved merge
 * or a review overdue, every admin), never the person who recorded or asked for it, nor who revised it.
 */
async function reviewersOf(
  db: Conn,
  c: Pick<InfraChangeRow, 'projectId' | 'requestedBy' | 'revisedBy'>,
  assets: Pick<AssetRow, 'owners'>[],
  admins: boolean,
): Promise<string[]> {
  const ids = new Set(await membersWithRole(db, c.projectId, ['PM']))
  for (const a of assets) for (const o of a.owners) if (o.personId) ids.add(o.personId)
  if (admins) for (const r of await db.select({ id: people.id }).from(people).where(eq(people.isAdmin, true))) ids.add(r.id)
  if (c.requestedBy) ids.delete(c.requestedBy)
  for (const r of c.revisedBy) ids.delete(r)
  return [...ids]
}

/** Is this change waiting for a review after the fact (an emergency record, or a merge Yoda did not approve)? */
const reviewable = (c: Pick<InfraChangeRow, 'origin' | 'state' | 'reviewedAt'>) =>
  !c.reviewedAt && ((c.origin === 'emergency' && c.state === 'recorded') || c.state === 'merged_unapproved')

/**
 * `POST /infra-changes/:id/review` (D12): a PM of the project, or an admin, other than the person who recorded (or
 * asked for, or revised) it, reviews after the fact an emergency change, or a change merged in the code host without
 * Yoda's approval (`merged_unapproved`): what was done and why. Once.
 */
/** Did `me` set the sign-in of who recorded or revised the change, within the cooling (re-review 3, F1)? */
async function setRecorderSignIn(db: Conn, meId: string, c: Pick<InfraChangeRow, 'requestedBy' | 'revisedBy'>): Promise<boolean> {
  for (const who of new Set([c.requestedBy, ...c.revisedBy].filter((x): x is string => !!x))) if (await credentialSetBy(db, who, meId)) return true
  return false
}

export async function reviewInfraChange(deps: WorkDeps, me: Me, id: string, note: string): Promise<void> {
  if (findSecret(note)) throw unprocessable('secret_value')
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const c = await lockForPerson(ctx.tx, me, id)
    if (!reviewable(c)) throw invalidState('not_reviewable')
    if (!me.isAdmin && !(await rolesOf(ctx.tx, me, c.projectId)).includes('PM')) throw forbidden()
    if (c.requestedBy === me.id || c.revisedBy.includes(me.id)) throw new HttpError(403, { error: 'forbidden', reason: 'self_review' })
    // The only second look an emergency or unapproved change gets: not by someone whose sign-in an administrator set
    // within 7 days (1.104.0 re-review 2, N3).
    if (await credentialCooling(ctx.tx, me.id)) throw new HttpError(403, { error: 'forbidden', reason: 'credential_cooling' })
    // Nor by whoever set the recorder's (or a reviser's) sign-in within 7 days (re-review 3, F1): the two could be one.
    if (await setRecorderSignIn(ctx.tx, me.id, c)) throw new HttpError(403, { error: 'forbidden', reason: 'credential_set_by_you' })
    await ctx.tx.update(infraChanges).set({ reviewedBy: me.id, reviewedAt: sql`now()`, reviewNote: note.trim(), updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id))
    if (c.origin === 'emergency') await changeEvent(ctx, c, 'infra.emergency.reviewed', { payload: { by: me.id, environment: c.environment } })
    else await changeEvent(ctx, c, 'infra.change.reviewed', { reason: c.reason, payload: { by: me.id, environment: c.environment } })
  })
}

// ---------------------------------------------------------------------------------------------------------------
// Plan (the agent run)
// ---------------------------------------------------------------------------------------------------------------

/** The brief block of a plan run: the environment, the level, the scope (as the AI names the assets) and the panel targets. */
export async function infraChangeBrief(db: Conn, agentTaskId: string): Promise<string> {
  const [c] = await db.select().from(infraChanges).where(eq(infraChanges.agentTaskId, agentTaskId))
  if (!c) return ''
  const scope = await aiScope(db, c.projectId)
  const assets = await db.select().from(infraAssets).where(inArray(infraAssets.id, c.assetIds))
  const lines = [
    '# Infrastructure change to plan',
    '',
    c.environment === 'prod'
      ? '- Environment: **production**. As code only: two people approve the MR in Yoda, and the production pipeline has its own protected approval. Keep the change minimal and say exactly how to revert it.'
      : `- Environment: **${c.environment}** (a test-like environment, not production).`,
    c.level === 'code'
      ? '- Level: **as code**. Change the files of the repository you may write; the pipeline applies after people approve and merge. No panel action.'
      : '- Level: **direct on a test-like environment**, through infra-control-panel. Give the panel action in the plan; leave repositories alone.',
    '- Scope (the only assets the plan may name, as kind and name):',
  ]
  for (const a of assets) {
    const label = scope.label.get(a.id)
    if (label) lines.push(`  - ${a.kind} \`${label}\`${a.holdsPatientData ? ' (holds patient data: its owner must approve)' : ''}`)
  }
  if (c.level === 'panel') {
    const targets = await panelTargets(db, assets)
    lines.push('- Panel instances you may act on (the `instance` of the panel action):')
    for (const t of targets) lines.push(`  - \`${t.instance}\`${masked(t.asset, scope.mode) ? '' : ` (${t.asset.name})`}`)
  }
  if (c.level === 'code' && c.repoId) {
    const globs = codePathsFor(await policyOf(db, c.projectId), c.repoId, c.environment)
    lines.push('- Files you may change (an MR touching any other file is refused):')
    for (const g of globs) lines.push(`  - \`${g}\``)
  }
  if (c.requestReason) lines.push(`- Why it is needed (from the person who asked): ${c.requestReason.replace(/\s+/g, ' ').slice(0, 500)}`)
  if (c.rollbackOf) lines.push('- This change rolls back an earlier one that failed: plan exactly the revert, nothing else.')
  lines.push('', 'Call propose_infra_change with the plan before you finish. Nothing is applied until people approve it.', '')
  return lines.join('\n')
}

/** Refuses a secret in any plan text (the dry run output is scrubbed instead). */
function planSecret(p: ProposeInfraChangeInput): boolean {
  const texts = [p.summary, p.expectedDowntime, p.rollback, ...p.checks, ...p.changes.flatMap((c) => [c.asset, c.field, c.from ?? '', c.to ?? ''])]
  if (p.panel) texts.push(JSON.stringify(p.panel))
  return texts.some((t) => !!t && !!findSecret(t))
}

/**
 * `propose_infra_change` (MCP, the live run of an `infra-change` task): records the plan (the last call counts). A
 * plan naming an asset outside the change's scope (by the name the AI sees) is refused 422 `out_of_scope` and
 * logged (`infra.change.refused`); so is a panel action on another instance (`panel_target`), a panel action on a
 * change as code, none on a direct change, and a secret in the plan (`secret_value`).
 */
export async function proposeInfraChange(deps: WorkDeps & { now?: () => Date }, rc: RunnerCtx, raw: ProposeInfraChangeInput): Promise<{ changeId: string; affectedAssets: number }> {
  const input = ProposeInfraChangeInput.parse(raw)
  const now = nowOf(deps)
  const out = await runWork(deps, system, async (ctx) => {
    const { task } = await lockLiveAgentRun(ctx.tx, rc, input.runId, now)
    if (task.presetKey !== 'infra-change') throw invalidState('not_an_infra_change')
    const [c] = await ctx.tx.select().from(infraChanges).where(eq(infraChanges.agentTaskId, task.id)).for('update')
    if (!c || c.state !== 'planning') throw invalidState('change_unavailable')
    const refuse = (reason: string, extra: Record<string, unknown> = {}) => ({ refused: reason, change: c, extra })
    if (c.level === 'code' && input.panel) return refuse('panel_on_code_change')
    if (c.level === 'panel' && !input.panel) return refuse('panel_action_required')
    if (planSecret(input)) return refuse('secret_value')
    const scope = await aiScope(ctx.tx, c.projectId)
    const inScope = scope.assets.filter((a) => c.assetIds.includes(a.id))
    const byLabel = new Map(inScope.map((a) => [`${a.kind}:${scope.label.get(a.id)!.toLowerCase()}`, a]))
    const outside = input.affectedAssets.filter((r) => !byLabel.has(`${r.kind}:${r.name.trim().toLowerCase()}`))
    if (outside.length) return refuse('out_of_scope', { outside: outside.length })
    if (input.panel) {
      const targets = await panelTargets(ctx.tx, inScope)
      if (!targets.some((t) => t.instance === input.panel!.instance)) return refuse('panel_target')
    }
    const plan: InfraPlan = {
      ...input,
      // Only the plan's own text: the run id is the run's.
      dryRun: { ...input.dryRun, output: scrubText(input.dryRun.output) ?? '(the dry run output was withheld: it looked like it held a secret)' },
      routine: routineMatches(input) ? input.routine : null,
      panelDryRun: null,
    }
    delete (plan as Partial<ProposeInfraChangeInput>).runId
    await ctx.tx.update(infraChanges).set({ plan, updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id))
    return { changeId: c.id, affectedAssets: input.affectedAssets.length }
  })
  if ('refused' in out) {
    await runWork(deps, system, (ctx) =>
      changeEvent(ctx, out.change, 'infra.change.refused', { reason: out.refused, payload: { runId: input.runId, runnerId: rc.runner.id, ...out.extra } }),
    )
    throw out.refused === 'secret_value' || out.refused === 'out_of_scope' || out.refused === 'panel_target' ? unprocessable(out.refused) : invalidState(out.refused)
  }
  return out
}

/** A routine label only on a panel action (a label: whether it is auto-approved is `routineAllowed`'s, on the panel's dry run). */
function routineMatches(p: ProposeInfraChangeInput): boolean {
  return !!p.routine && !!p.panel
}

/** The MR the plan run opened (core's `open_merge_request`), with the commit it planned. */
export async function linkInfraMergeRequest(ctx: WorkCtx, agentTaskId: string, mr: { url: string; iid: number; path: string }, commit: string | null): Promise<void> {
  await ctx.tx
    .update(infraChanges)
    .set({ mergeRequest: { url: mr.url, iid: mr.iid, path: mr.path, commit: commit ? commit.slice(0, 64) : null }, updatedAt: sql`now()` })
    .where(and(eq(infraChanges.agentTaskId, agentTaskId), eq(infraChanges.state, 'planning')))
}

/**
 * The plan run ended with a result (`agent_task.submitted`): a change as code with its MR is ready for approval; a
 * direct change goes to the infra runner for the panel's dry run. No plan (or no MR) fails the change.
 */
export async function infraPlanSubmitted(ctx: WorkCtx, task: Pick<AgentTaskRow, 'id' | 'presetKey'>): Promise<void> {
  if (task.presetKey !== 'infra-change') return
  const [c] = await ctx.tx.select().from(infraChanges).where(eq(infraChanges.agentTaskId, task.id)).for('update')
  if (!c || c.state !== 'planning') return
  if (!c.plan) return failChange(ctx, c, 'no_plan')
  if (c.level === 'code') {
    if (!c.mergeRequest) return failChange(ctx, c, 'no_merge_request')
    return finalizePlan(ctx, c)
  }
  await ctx.tx.update(infraChanges).set({ state: 'dry_run', step: 'dry_run', stepRunnerId: null, stepClaimedAt: null, updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id))
}

type Guarded = Pick<AssetRow, 'id' | 'environment' | 'holdsPatientData' | 'noAi' | 'owners'>

/**
 * The hash approvers sign (§6.9): the plan, the MR and planned commit, the level, environment and scope, and what
 * protects each asset (environment, patient data, AI flag, owners, D14). An asset edited after planning changes the
 * hash: approval and the infra runner's steps then refuse the plan (`plan_changed`).
 */
export function planHashOf(
  c: Pick<InfraChangeRow, 'plan' | 'mergeRequest' | 'level' | 'environment' | 'assetIds'> & Partial<Pick<InfraChangeRow, 'requestReason' | 'urgent' | 'urgentReason'>>,
  assets: Guarded[],
): string {
  const guard = [...assets]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((a) => ({ id: a.id, environment: a.environment, patient: a.holdsPatientData, noAi: a.noAi, owners: a.owners.map((o) => o.personId ?? `team:${o.team ?? ''}`).sort() }))
  const mergeRequest = c.mergeRequest ? { url: c.mergeRequest.url, iid: c.mergeRequest.iid, path: c.mergeRequest.path, commit: c.mergeRequest.commit } : null
  // Production (and urgent changes): approvers also sign the written reason and the urgency.
  const request = c.environment === 'prod' || c.urgent ? { reason: c.requestReason ?? null, urgent: !!c.urgent, urgentReason: c.urgentReason ?? null } : undefined
  return createHash('sha256')
    .update(stable({ plan: c.plan, mergeRequest, level: c.level, environment: c.environment, assets: [...c.assetIds].sort(), guard, request }))
    .digest('hex')
}

const assetsOf = (db: Conn, ids: string[]) => db.select().from(infraAssets).where(inArray(infraAssets.id, ids))

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(',')}}`
  }
  return JSON.stringify(v ?? null)
}

/** The plan is complete: hash it, wait for approval (24 hours), tell who may approve; auto-approve a listed routine action. */
async function finalizePlan(ctx: WorkCtx, c: InfraChangeRow): Promise<void> {
  const assets = await assetsOf(ctx.tx, c.assetIds)
  const planHash = planHashOf(c, assets)
  const [row] = await ctx.tx
    .update(infraChanges)
    .set({ state: 'awaiting_approval', step: null, stepRunnerId: null, stepClaimedAt: null, planHash, plannedAt: sql`now()`, updatedAt: sql`now()` })
    .where(eq(infraChanges.id, c.id))
    .returning()
  await changeEvent(ctx, c, 'infra.change.planned', { payload: { planHash, level: c.level, environment: c.environment, dryRunOk: c.plan?.dryRun.ok ?? false } })
  const auto = await autoApproval(ctx.tx, row!, assets)
  if (auto) return approveRow(ctx, row!, auto)
  await notifyApprovers(ctx, row!, assets)
}

/**
 * The approval a plan gets without a person: only a routine action the admin listed, made directly through the panel
 * on dev or preview, asked for by a person (never auto mode, D9, never a rollback the AI planned), with a passing dry
 * run, no patient-data asset (D8, D14), and a panel dry run that changes exactly what the routine allows
 * (`routineAllowed`). Everything else waits for a person.
 */
async function autoApproval(db: Conn, c: InfraChangeRow, assets: AssetRow[]): Promise<InfraChangeApproval | null> {
  const plan = c.plan
  if (!plan || !plan.dryRun.ok || c.level !== 'panel' || !plan.panelDryRun || !plan.panel || c.environment === 'prod') return null
  if (assets.some((a) => a.holdsPatientData)) return null
  if (c.origin !== 'person' || (c.environment !== 'dev' && c.environment !== 'preview') || !plan.routine) return null
  const policy = await policyOf(db, c.projectId)
  if (!policy.autoApprove.includes(plan.routine)) return null
  if (!(await routineAllowed(db, c))) return null
  return { personId: null, name: 'auto', at: new Date().toISOString(), planHash: c.planHash!, auto: true, prefilled: false, codeHost: null, commit: null, as: null, blastRadiusAck: false }
}

/** An image reference without its tag or digest (`registry/app/api:2` → `registry/app/api`). */
export function imageRepo(ref: unknown): string | null {
  if (typeof ref !== 'string' || !ref.trim()) return null
  const noDigest = ref.trim().split('@')[0]!
  const slash = noDigest.lastIndexOf('/')
  const colon = noDigest.lastIndexOf(':')
  return colon > slash ? noDigest.slice(0, colon) : noDigest
}

/**
 * Is the planned panel action exactly the routine it claims, by the panel's own dry run (an allow-list per routine)?
 * Never a new instance, template, revision, domain or infra instance:
 * - `restart`: no image, seed or reseed; the dry run changes nothing but (at most) the status.
 * - `update-image`: images only, each the same image repository with another tag or digest; no seed.
 * - `reseed`: no image; the seed people approved before for this instance (a done change with a person's approval),
 *   exactly; the dry run changes only the seed (and the status).
 * - `extend-preview`, `renew-certificate`: the panel cannot express them, so never auto-approved.
 */
export async function routineAllowed(db: Conn, c: Pick<InfraChangeRow, 'plan' | 'projectId'>): Promise<boolean> {
  const plan = c.plan
  const a = plan?.panel
  const dry = plan?.panelDryRun
  if (!plan || !a || !dry || dry.action === 'create') return false
  const fields = dry.changes.map((x) => x.field)
  const only = (allowed: string[]) => fields.every((f) => allowed.includes(f))
  const images = Object.keys(a.images)
  switch (plan.routine) {
    case 'restart':
      return !images.length && !a.seed && !a.reseed && only(['status'])
    case 'update-image':
      return (
        images.length > 0 &&
        !a.seed &&
        !a.reseed &&
        only(['image']) &&
        dry.changes.length > 0 &&
        dry.changes.every((x) => !!x.service && imageRepo(x.from) !== null && imageRepo(x.from) === imageRepo(x.to))
      )
    case 'reseed': {
      if (images.length || !a.seed || !a.reseed || !only(['seed', 'status']) || !fields.includes('seed')) return false
      const done = await db
        .select({ plan: infraChanges.plan, approvals: infraChanges.approvals })
        .from(infraChanges)
        .where(and(eq(infraChanges.projectId, c.projectId), eq(infraChanges.level, 'panel'), eq(infraChanges.state, 'done'), sql`${infraChanges.plan}->'panel'->>'instance' = ${a.instance}`))
      return done.some((d) => d.approvals.some((x) => !x.auto && !!x.personId) && stable(d.plan?.panel?.seed ?? null) === stable(a.seed))
    }
    default:
      return false
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Approval
// ---------------------------------------------------------------------------------------------------------------

type Right = 'ok' | 'not_approver' | 'owner_approval_needed' | 'self_approval' | 'already_approved' | 'credential_cooling'
type ApprovalAs = NonNullable<InfraChangeApproval['as']>

/**
 * May `me` approve (§6.3, D7, D8, D14)? On `dev` and `preview` a DEV or PM of the project; on `test` also an owner of
 * an affected asset. Every patient-data asset also needs its owner (or an admin). Production: the project's PM, an
 * owner of an affected asset, or an admin; never the person who asked or whose runner ran the plan, and once per
 * person (`prodProgress` says what is still missing). The secretary, schedules and presets never approve: only a
 * person reaches this.
 */
async function approvalRight(db: Conn, me: Me, c: InfraChangeRow, assets: AssetRow[]): Promise<{ right: Right; as: ApprovalAs | null }> {
  if (!me.isStaff) return { right: 'not_approver', as: null }
  const roles = await rolesOf(db, me, c.projectId)
  const owned = assets.filter((a) => a.owners.some((o) => o.personId === me.id)).map((a) => a.id)
  if (c.environment === 'prod') {
    // D7: the PM is a real member with the PM role (an admin counts as PM elsewhere, here only as an admin).
    const [member] = await db.select({ roles: projectMembers.roles }).from(projectMembers).where(and(eq(projectMembers.projectId, c.projectId), eq(projectMembers.personId, me.id)))
    const as: ApprovalAs = { pm: (member?.roles ?? []).includes('PM'), owner: owned, admin: me.isAdmin }
    if (!as.pm && !as.owner.length && !as.admin) return { right: 'not_approver', as: null }
    // Never the requester, anyone who revised the plan, or the person whose runner ran it.
    if (me.id === c.requestedBy || c.revisedBy.includes(me.id) || me.id === (await planRunOwner(db, c.agentTaskId))) return { right: 'self_approval', as }
    if (c.approvals.some((x) => x.personId === me.id && x.planHash === c.planHash)) return { right: 'already_approved', as }
    if (await credentialCooling(db, me.id)) return { right: 'credential_cooling', as }
    return { right: 'ok', as }
  }
  const devPm = roles.includes('DEV') || roles.includes('PM')
  if (!(devPm || (c.environment === 'test' && owned.length))) return { right: 'not_approver', as: null }
  const patient = assets.filter((a) => a.holdsPatientData)
  if (patient.length && !me.isAdmin && !patient.every((a) => a.owners.some((o) => o.personId === me.id))) return { right: 'owner_approval_needed', as: null }
  return { right: 'ok', as: null }
}

/**
 * Production approvals so far (D7, D14): complete when at least two different people approved this plan hash, one of
 * them the project's PM, and every affected asset is covered by someone else than that PM: an owner of it, or an admin
 * (a patient-data asset only by its own owner). `needs` names what is missing.
 */
export function prodProgress(
  c: Pick<InfraChangeRow, 'approvals' | 'planHash'>,
  assets: Pick<AssetRow, 'id' | 'name' | 'holdsPatientData'>[],
): { complete: boolean; needs: string[] } {
  const signed = c.approvals.filter((a) => !a.auto && !!a.personId && !!a.as && a.planHash === c.planHash)
  const people = new Set(signed.map((a) => a.personId))
  const covers = (x: InfraChangeApproval, asset: (typeof assets)[number]) => x.as!.owner.includes(asset.id) || (x.as!.admin && !asset.holdsPatientData)
  const pms = signed.filter((a) => a.as!.pm)
  const uncovered = (without: string | null) => assets.filter((asset) => !signed.some((x) => x.personId !== without && covers(x, asset)))
  const complete = people.size >= INFRA_PROD_APPROVERS && pms.some((p) => uncovered(p.personId).length === 0)
  if (complete) return { complete, needs: [] }
  const needs: string[] = []
  if (!pms.length) needs.push('prod_pm')
  // With one PM approval, the owners must be other people; with several, any of them may stand as the PM.
  const missing = pms.length === 1 ? uncovered(pms[0]!.personId) : uncovered(null)
  for (const a of missing) needs.push(`prod_owner:${a.name}`)
  if (people.size < INFRA_PROD_APPROVERS || (!needs.length && pms.length)) needs.push('prod_second_person')
  return { complete, needs }
}

/**
 * Who is told a plan waits for them: the DEVs and PMs of the project, and on test (or with patient data) the owners
 * of the affected assets. Production: its PMs and the assets' owners (never the person who asked).
 */
async function notifyApprovers(ctx: WorkCtx, c: InfraChangeRow, assets: AssetRow[]): Promise<void> {
  const prod = c.environment === 'prod'
  const ids = new Set(await membersWithRole(ctx.tx, c.projectId, prod ? ['PM'] : ['DEV', 'PM']))
  if (prod || c.environment === 'test' || assets.some((a) => a.holdsPatientData)) for (const a of assets) for (const o of a.owners) if (o.personId) ids.add(o.personId)
  if (prod && c.requestedBy) ids.delete(c.requestedBy)
  for (const personId of ids) {
    await notify(ctx, {
      personId,
      kind: 'proposal_pending',
      title: prod ? 'รออนุมัติการเปลี่ยนแปลงระบบใช้งานจริง (ต้องอนุมัติ 2 คน)' : 'รออนุมัติการเปลี่ยนแปลงโครงสร้างพื้นฐาน',
      body: [...(c.plan?.summary ?? c.goal).replace(/\s+/g, ' ')].slice(0, 200).join(''),
      link: `/infra/changes/${c.id}`,
      dedupeKey: `infra-change:${c.id}:${c.planHash ?? ''}`,
    })
  }
}

/** Records an approval and moves the change on: a change as code waits for the merge; a direct one for the infra runner. */
async function approveRow(ctx: WorkCtx, c: InfraChangeRow, approval: InfraChangeApproval): Promise<void> {
  const direct = c.level === 'panel'
  await ctx.tx
    .update(infraChanges)
    .set({
      approvals: [...c.approvals, approval],
      state: 'approved',
      step: direct ? (c.origin === 'rollback' ? 'rollback' : 'apply') : null,
      stepRunnerId: null,
      stepClaimedAt: null,
      updatedAt: sql`now()`,
    })
    .where(eq(infraChanges.id, c.id))
  await changeEvent(ctx, c, 'infra.change.approved', {
    payload: { planHash: approval.planHash, by: approval.personId, auto: approval.auto, prefilled: approval.prefilled },
  })
}

/** Production: one of the approvals it needs (D7); the change waits for the rest. */
async function signRow(ctx: WorkCtx, c: InfraChangeRow, approval: InfraChangeApproval, needs: string[]): Promise<void> {
  await ctx.tx.update(infraChanges).set({ approvals: [...c.approvals, approval], updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id))
  await changeEvent(ctx, c, 'infra.change.signed', { payload: { planHash: approval.planHash, by: approval.personId, as: approval.as, needs } })
}

/** Locks a change for a person who sees its project. */
async function lockForPerson(tx: Tx, me: Me, id: string): Promise<InfraChangeRow> {
  const [ref] = await tx.select({ projectId: infraChanges.projectId }).from(infraChanges).where(eq(infraChanges.id, id))
  if (!ref || !me.isStaff || !(await canSeeProject(tx, me, ref.projectId))) throw notFound()
  await lockProject(tx, ref.projectId, 'share')
  const [row] = await tx.select().from(infraChanges).where(eq(infraChanges.id, id)).for('update')
  return row!
}

const planExpired = (c: Pick<InfraChangeRow, 'plannedAt'>, now: Date) => !!c.plannedAt && c.plannedAt.getTime() + INFRA_PLAN_VALID_HOURS * 3600_000 < now.getTime()

/** Level C: the MR's head and changed files, read from the code host before the approval's transaction. */
type MrCheck = { headSha: string; files: string[] } | { error: string }

async function mrCheck(deps: MrDeps, id: string): Promise<MrCheck | null> {
  const [c] = await deps.db.select().from(infraChanges).where(eq(infraChanges.id, id))
  if (!c || c.level !== 'code') return null
  if (!c.mergeRequest || !c.repoId) return { error: 'no_merge_request' }
  const [repo] = await deps.db.select().from(projectRepos).where(eq(projectRepos.id, c.repoId))
  if (!repo) return { error: 'repo_write_not_allowed' }
  try {
    const host = await hostForRepo(deps, repo)
    if (!host?.changeRequestFiles) return { error: 'head_unknown' }
    return await host.changeRequestFiles(repoRef(repo), c.mergeRequest.iid)
  } catch {
    return { error: 'head_unknown' }
  }
}

/**
 * `POST /infra-changes/:id/approve`: approves the plan the person saw. Refused (409) when its hash differs from the
 * one stored, or from the one the plan and its assets give now (`plan_changed`: an owner or the patient-data flag
 * changed), after 24 hours (`plan_expired`); as code also when the code host cannot tell the MR's head and files
 * (`head_unknown`), the head moved off the planned commit (`plan_changed`), or the MR touches a file outside the
 * policy's paths for the environment (`paths_out_of_scope`, logged). The approval is bound to that head commit; it is
 * also given in the code host, unless the approver asked for the change or ran its plan (no self-approval, §6.3).
 */
export async function approveInfraChange(deps: MrDeps, me: Me, id: string, planHash: string, opts: { blastRadiusAck?: boolean } = {}): Promise<void> {
  const now = nowOf(deps)
  const check = await mrCheck(deps, id)
  type Out = { kind: 'expired' } | { kind: 'signed' } | { kind: 'refused'; c: InfraChangeRow; why: 'paths_out_of_scope' | 'paths_touch_prod'; files: string[] } | { kind: 'approved'; c: InfraChangeRow }
  const out = await runWork(deps, { id: me.id, kind: 'person' }, async (ctx): Promise<Out> => {
    const c = await lockForPerson(ctx.tx, me, id)
    if (c.state !== 'awaiting_approval') throw invalidState('not_awaiting_approval')
    if (planExpired(c, now)) {
      await expireRow(ctx, c, 'plan_expired')
      return { kind: 'expired' }
    }
    const assets = await assetsOf(ctx.tx, c.assetIds)
    if (c.planHash !== planHash || planHashOf(c, assets) !== c.planHash) throw invalidState('plan_changed')
    const policy = await policyOf(ctx.tx, c.projectId)
    // D7: inside the environment's change window, unless the change was marked urgent with a reason.
    if (!c.urgent && !changeWindowOpen(policy, c.environment, now)) throw invalidState('outside_change_window')
    if (c.environment === 'prod' && !opts.blastRadiusAck) throw unprocessable('blast_radius_ack_required')
    if (c.environment === 'prod' && (!c.repoId || !(await prodReady(ctx.tx, c.repoId)))) throw invalidState('prod_not_ready')
    let commit: string | null = null
    if (c.level === 'code') {
      if (!check || 'error' in check) throw invalidState(check && 'error' in check ? check.error : 'head_unknown')
      const planned = c.mergeRequest?.commit
      if (planned && !check.headSha.startsWith(planned) && !planned.startsWith(check.headSha)) throw invalidState('plan_changed')
      const globs = codePathsFor(policy, c.repoId!, c.environment)
      const outside = check.files.filter((f) => !globs.some((g) => pathGlobMatches(g, f)))
      if (outside.length) return { kind: 'refused', c, why: 'paths_out_of_scope', files: outside }
      // A test-like change never touches a production file, even when the policy's globs overlap.
      if (c.environment !== 'prod') {
        const prodGlobs = codePathsFor(policy, c.repoId!, 'prod')
        const touching = check.files.filter((f) => prodGlobs.some((g) => pathGlobMatches(g, f)))
        if (touching.length) return { kind: 'refused', c, why: 'paths_touch_prod', files: touching }
      }
      commit = check.headSha
    }
    const { right, as } = await approvalRight(ctx.tx, me, c, assets)
    if (right === 'owner_approval_needed' || right === 'self_approval' || right === 'credential_cooling') throw new HttpError(403, { error: 'forbidden', reason: right })
    if (right === 'already_approved') throw invalidState('already_approved')
    if (right !== 'ok') throw forbidden()
    const [person] = await ctx.tx.select({ name: people.displayName }).from(people).where(eq(people.id, me.id))
    const approval: InfraChangeApproval = {
      personId: me.id,
      name: person?.name ?? '',
      at: now.toISOString(),
      planHash,
      auto: false,
      prefilled: false,
      // Production is never approved in the code host: its pipeline's own protected approval decides (D7).
      codeHost: c.environment === 'prod' ? 'production' : null,
      commit,
      as,
      blastRadiusAck: c.environment === 'prod',
    }
    if (c.environment === 'prod') {
      const progress = prodProgress({ approvals: [...c.approvals, approval], planHash: c.planHash }, assets)
      if (!progress.complete) {
        await signRow(ctx, c, approval, progress.needs)
        return { kind: 'signed' }
      }
    }
    await approveRow(ctx, c, approval)
    return { kind: 'approved', c }
  })
  if (out.kind === 'expired') throw invalidState('plan_expired')
  if (out.kind === 'signed') return
  if (out.kind === 'refused') {
    await runWork(deps, { id: me.id, kind: 'person' }, (ctx) =>
      changeEvent(ctx, out.c, 'infra.change.refused', { reason: out.why, payload: { files: out.files.slice(0, 20).map((f) => f.slice(0, 200)), count: out.files.length } }),
    )
    throw invalidState(out.why)
  }
  const c = out.c
  if (c.level === 'code' && c.mergeRequest && c.repoId && c.environment !== 'prod') await approveInHost(deps, c, me.id)
}

/** The person whose runner ran the plan (pushed the MR's commits with their credentials). */
async function planRunOwner(db: Conn, agentTaskId: string | null): Promise<string | null> {
  if (!agentTaskId) return null
  const [r] = await db
    .select({ ownerId: runners.ownerId })
    .from(agentRuns)
    .innerJoin(runners, eq(runners.id, agentRuns.runnerId))
    .where(eq(agentRuns.agentTaskId, agentTaskId))
    .orderBy(desc(agentRuns.startedAt))
    .limit(1)
  return r?.ownerId ?? null
}

/**
 * Approves the MR in the code host at the approved head and records whether it took (the last approval's
 * `codeHost`). Never when the approver asked for the change or ran its plan: one person must not satisfy the host's
 * approval rule alone (`skipped`; the host's own approvers decide).
 */
async function approveInHost(deps: MrDeps, c: InfraChangeRow, approverId: string): Promise<void> {
  let result: 'approved' | 'failed' | 'skipped' = 'failed'
  const self = approverId === c.requestedBy || c.revisedBy.includes(approverId) || approverId === (await planRunOwner(deps.db, c.agentTaskId))
  if (self) result = 'skipped'
  else {
    try {
      const [repo] = await deps.db.select().from(projectRepos).where(eq(projectRepos.id, c.repoId!))
      const host = repo ? await hostForRepo(deps, repo) : null
      const [row] = await deps.db.select({ approvals: infraChanges.approvals }).from(infraChanges).where(eq(infraChanges.id, c.id))
      const commit = row?.approvals.at(-1)?.commit ?? c.mergeRequest!.commit
      if (repo && host?.approveChangeRequest) {
        await host.approveChangeRequest(repoRef(repo), c.mergeRequest!.iid, commit)
        result = 'approved'
      }
    } catch {
      result = 'failed'
    }
  }
  await runWork(deps, system, async (ctx) => {
    const [row] = await ctx.tx.select().from(infraChanges).where(eq(infraChanges.id, c.id)).for('update')
    if (!row?.approvals.length) return
    const approvals = row.approvals.map((a, i) => (i === row.approvals.length - 1 ? { ...a, codeHost: result } : a))
    await ctx.tx.update(infraChanges).set({ approvals }).where(eq(infraChanges.id, c.id))
  })
}

/** `POST /infra-changes/:id/reject` (ไม่อนุมัติ): someone who may approve declines the plan. */
export async function rejectInfraChange(deps: WorkDeps, me: Me, id: string, reason: string, why = 'rejected'): Promise<InfraChangeRow> {
  return runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const c = await lockForPerson(ctx.tx, me, id)
    if (c.state !== 'awaiting_approval') throw invalidState('not_awaiting_approval')
    const assets = await ctx.tx.select().from(infraAssets).where(inArray(infraAssets.id, c.assetIds))
    if ((await approvalRight(ctx.tx, me, c, assets)).right === 'not_approver' && c.requestedBy !== me.id) throw forbidden()
    await ctx.tx.update(infraChanges).set({ state: 'rejected', reason: why, updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id))
    await changeEvent(ctx, c, 'infra.change.rejected', { reason: why, payload: { by: me.id, note: reason.slice(0, 500) } })
    return c
  })
}

/**
 * `POST /infra-changes/:id/revise` (ขอแก้ไข): rejects this plan and asks for a new one with the note. The requester
 * stays the original one; the reviser is recorded (`revisedBy`) and, like the requester, may not approve the new plan
 * in production. Urgency is never carried over: the reviser sets it again with a reason (a PM or an admin).
 */
export async function reviseInfraChange(deps: WorkDeps, me: Me, id: string, raw: z.input<typeof InfraChangeRevise>): Promise<string> {
  const input = InfraChangeRevise.parse(raw)
  if (findSecret(input.note) || (input.urgentReason && findSecret(input.urgentReason))) throw unprocessable('secret_value')
  const [ref] = await deps.db.select({ projectId: infraChanges.projectId }).from(infraChanges).where(eq(infraChanges.id, id))
  if (ref && input.urgent && !(await mayMarkUrgent(deps.db, me, ref.projectId))) throw new HttpError(403, { error: 'forbidden', reason: 'urgent_pm_only' })
  const c = await rejectInfraChange(deps, me, id, input.note, 'revision_requested')
  if (!(await canGrantWrite(deps.db, me, c.projectId))) throw forbidden()
  return requestInfraChange(
    deps,
    me,
    c.projectId,
    {
      goal: `${c.goal}\n\nแก้ไขจากแผนก่อนหน้า: ${input.note}`.slice(0, 4000),
      environment: c.environment as InfraChangeEnvironment,
      level: c.level as InfraChangeLevel,
      assetIds: c.assetIds,
      ...(c.repoId ? { repoId: c.repoId } : {}),
      ...(c.requestReason ? { reason: c.requestReason } : {}),
      urgent: input.urgent,
      ...(input.urgent ? { urgentReason: input.urgentReason } : {}),
    },
    { requestedBy: c.requestedBy ?? me.id, revisedBy: [...c.revisedBy, ...(c.requestedBy === me.id ? [] : [me.id])] },
  )
}

/**
 * `POST /infra-changes/:id/cancel`: the person who asked, or a DEV or PM, withdraws a change before anything is
 * applied (its plan run is cancelled too). Not once the infra runner took the apply step, nor after a merge.
 */
export async function cancelInfraChange(deps: WorkDeps, me: Me, id: string): Promise<void> {
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const c = await lockForPerson(ctx.tx, me, id)
    if (c.requestedBy !== me.id && !(await canGrantWrite(ctx.tx, me, c.projectId))) throw forbidden()
    const before = ['planning', 'dry_run', 'awaiting_approval'].includes(c.state) || (c.state === 'approved' && !c.stepClaimedAt)
    if (!before) throw invalidState('not_cancellable')
    await ctx.tx.update(infraChanges).set({ state: 'cancelled', reason: 'cancelled', step: null, updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id))
    await stopPlanRun(ctx, c)
    await changeEvent(ctx, c, 'infra.change.cancelled', { payload: { by: me.id } })
  })
}

/** Ends a change's plan run (cancelled, or the MR was merged before the plan finished). */
async function stopPlanRun(ctx: WorkCtx, c: Pick<InfraChangeRow, 'agentTaskId'>): Promise<void> {
  if (!c.agentTaskId) return
  await ctx.tx.update(agentRuns).set({ state: 'released', endedAt: sql`now()` }).where(and(eq(agentRuns.agentTaskId, c.agentTaskId), eq(agentRuns.state, 'running')))
  await ctx.tx
    .update(agentTasks)
    .set({ state: 'cancelled', reason: 'cancelled', updatedAt: sql`now()` })
    .where(and(eq(agentTasks.id, c.agentTaskId), inArray(agentTasks.state, ['queued', 'running', 'approval', 'proposed'])))
}

// ---------------------------------------------------------------------------------------------------------------
// Level C: the pipeline applies after the merge
// ---------------------------------------------------------------------------------------------------------------

/**
 * A code-host MR was merged: the change as code is now applying (its pipeline runs). The merge must land the head
 * commit people approved in Yoda. A merge before Yoda's (full) approval, while planning included
 * (`merged_without_yoda_approval`), of another head (`merged_commit_differs`), or outside the environment's change
 * window when the change is not urgent (`merged_outside_window`) is never `done`: the change becomes
 * `merged_unapproved` (an audit event `infra.change.merged_unapproved`), its PMs, owners and every admin are alerted,
 * and a PM or an admin reviews it after the fact like break-glass. `shas.merge` is the commit that reached the
 * default branch (the pipeline's).
 */
export async function infraMrMerged(ctx: WorkCtx, repoId: string, iid: number, shas: { head: string | null; merge: string | null }, now: Date = new Date()): Promise<void> {
  const rows = await ctx.tx
    .select()
    .from(infraChanges)
    .where(
      and(
        eq(infraChanges.repoId, repoId),
        eq(infraChanges.level, 'code'),
        inArray(infraChanges.state, ['planning', 'dry_run', 'awaiting_approval', 'approved']),
        sql`(${infraChanges.mergeRequest}->>'iid')::int = ${iid}`,
      ),
    )
    .for('update')
  for (const c of rows) {
    const signed = c.approvals.filter((a) => !a.auto && a.personId)
    const approved = signed.at(-1)?.commit ?? null
    const same = (x: string | null) => !!x && !!shas.head && (shas.head.startsWith(x) || x.startsWith(shas.head))
    const why =
      c.state !== 'approved' || !approved
        ? 'merged_without_yoda_approval'
        : !signed.every((a) => same(a.commit))
          ? 'merged_commit_differs'
          : !c.urgent && !changeWindowOpen(await policyOf(ctx.tx, c.projectId), c.environment, now)
            ? 'merged_outside_window'
            : null
    const mergeRequest = { ...c.mergeRequest!, mergeCommit: (shas.merge ?? shas.head)?.slice(0, 64) ?? null }
    if (!why) {
      await ctx.tx.update(infraChanges).set({ state: 'applying', reason: null, mergeRequest, updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id))
      continue
    }
    await ctx.tx.update(infraChanges).set({ state: 'merged_unapproved', reason: why, step: null, mergeRequest, updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id))
    if (c.state === 'planning' || c.state === 'dry_run') await stopPlanRun(ctx, c)
    await changeEvent(ctx, c, 'infra.change.merged_unapproved', { reason: why, payload: { iid, head: shas.head?.slice(0, 64) ?? null, approved, environment: c.environment, was: c.state } })
    await notifyPeople(ctx, c, 'MR ของการเปลี่ยนแปลงโครงสร้างพื้นฐานถูก merge โดยไม่ตรงกับที่อนุมัติใน Yoda')
    const assets = await assetsOf(ctx.tx, c.assetIds)
    for (const personId of await reviewersOf(ctx.tx, c, assets, true)) {
      await notify(ctx, {
        personId,
        kind: 'infra_alert',
        title: c.environment === 'prod' ? 'ระบบใช้งานจริงถูก merge โดยไม่ผ่านการอนุมัติใน Yoda รอการตรวจทาน' : 'MR โครงสร้างพื้นฐานถูก merge โดยไม่ผ่านการอนุมัติใน Yoda รอการตรวจทาน',
        body: [...(c.plan?.summary ?? c.goal).replace(/\s+/g, ' ')].slice(0, 200).join(''),
        link: `/infra/changes/${c.id}`,
        dedupeKey: `infra-unapproved:${c.id}`,
      })
    }
  }
}

/**
 * The pipeline of a repo's default branch finished (webhook), or a person recorded it (`POST …/pipeline`): success
 * applies and verifies the change (collectors re-read its sources; drift alerts follow as usual); failure fails it
 * and starts the rollback plan (revert the MR) with the approval pre-filled.
 */
export async function infraPipelineResult(ctx: WorkCtx, repoId: string, ref: string | null, sha: string, ok: boolean, note = ''): Promise<void> {
  const [repo] = await ctx.tx.select().from(projectRepos).where(eq(projectRepos.id, repoId))
  if (!repo || (ref !== null && repo.defaultBranch && ref !== repo.defaultBranch)) return
  // Only the pipeline of the merge commit (a later commit's pipeline proves nothing about this change).
  const rows = await ctx.tx
    .select()
    .from(infraChanges)
    .where(
      and(
        eq(infraChanges.repoId, repoId),
        eq(infraChanges.level, 'code'),
        inArray(infraChanges.state, ['applying', 'merged_unapproved']),
        isNull(infraChanges.applyResult),
        sql`${infraChanges.mergeRequest}->>'mergeCommit' = ${sha}`,
      ),
    )
    .for('update')
  for (const c of rows) await pipelineDone(ctx, c, ok, note)
}

async function pipelineDone(ctx: WorkCtx, c: InfraChangeRow, ok: boolean, note: string): Promise<void> {
  const at = new Date().toISOString()
  const applyResult: InfraStepResult = { ok, at, detail: note || (ok ? 'pipeline succeeded' : 'pipeline failed'), checks: [] }
  if (c.state === 'merged_unapproved') {
    // Merged without Yoda's approval: the result is recorded, the state stays (people review it); a failure still
    // starts a revert plan that people approve.
    await ctx.tx.update(infraChanges).set({ applyResult, ...(ok ? { appliedAt: sql`now()` } : {}), updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id))
    await changeEvent(ctx, c, ok ? 'infra.change.applied' : 'infra.change.failed', { reason: ok ? null : 'pipeline_failed', payload: { by: 'pipeline', unapproved: true } })
    if (!ok) {
      await notifyPeople(ctx, c, 'การเปลี่ยนแปลงโครงสร้างพื้นฐานล้มเหลว กำลังเตรียมแผนย้อนกลับ')
      await startCodeRollback(ctx, c)
    }
    return
  }
  if (!ok) {
    await ctx.tx.update(infraChanges).set({ state: 'failed', reason: 'pipeline_failed', applyResult, updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id))
    await changeEvent(ctx, c, 'infra.change.failed', { reason: 'pipeline_failed' })
    await notifyPeople(ctx, c, 'การเปลี่ยนแปลงโครงสร้างพื้นฐานล้มเหลว กำลังเตรียมแผนย้อนกลับ')
    await startCodeRollback(ctx, c)
    return
  }
  const sources = await requestSourcesOf(ctx, c.assetIds)
  const verifyResult: InfraStepResult = {
    ok: true,
    at,
    detail: `pipeline succeeded; ${sources} source(s) asked to collect again (drift alerts follow if the facts differ)`,
    checks: (c.plan?.checks ?? []).map((name) => ({ name, ok: true, detail: 'pipeline' })),
  }
  await ctx.tx.update(infraChanges).set({ state: 'done', applyResult, appliedAt: sql`now()`, verifyResult, updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id))
  await changeEvent(ctx, c, 'infra.change.applied', { payload: { by: 'pipeline' } })
  await changeEvent(ctx, c, 'infra.change.verified', { payload: { sources } })
  await completeInfraGate(ctx, c)
}

/** Gate task keys of the item's current workflow. */
async function gateKeys(tx: Tx, templateId: string): Promise<string[]> {
  const def = await templateById(tx, templateId)
  return def?.steps.flatMap((s) => s.tasks).filter((t) => t.gate === 'infra-change').map((t) => t.key) ?? []
}

/** The item's open `infra-change` gate task in its current step, or null. */
async function openInfraGate(tx: Tx, workItemId: string): Promise<string | null> {
  const [item] = await tx.select({ templateId: workItems.templateId, step: workItems.currentStepKey }).from(workItems).where(eq(workItems.id, workItemId))
  if (!item) return null
  const keys = await gateKeys(tx, item.templateId)
  if (!keys.length) return null
  const [t] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(
      and(
        eq(tasks.workItemId, workItemId),
        inArray(tasks.templateTaskKey, keys),
        eq(tasks.stepKey, item.step ?? ''),
        inArray(tasks.state, [...ACTIVE_TASK_STATES]),
        isNull(tasks.supersededAt),
      ),
    )
    .limit(1)
  return t?.id ?? null
}

type GateChange = {
  id: string
  workItemId: string | null
  gateTaskId: string | null
  origin: string
  environment: string
  requestedBy: string | null
  approvals: { personId: string | null; auto: boolean }[]
  rollbackOf?: string | null
}

/**
 * A change done (applied and verified) completes the `infra-change` gate it was requested for, and nothing else
 * (workflow library §5.2): the change names that task (`gate_task_id`), was asked by a person (not auto mode, a
 * rollback or an emergency record), and the task is still the item's open gate. When the item's workflow carries the
 * `production` floor (D5), the change must also be on a test or preview environment (dev changes may be routine
 * auto-approvals) and approved by a person other than the one who asked; otherwise the gate stays for a person.
 */
export async function completeInfraGate(ctx: WorkCtx, c: GateChange): Promise<boolean> {
  if (!c.workItemId || !c.gateTaskId || c.rollbackOf || c.origin !== 'person') return false
  const [item] = await ctx.tx.select({ templateId: workItems.templateId }).from(workItems).where(eq(workItems.id, c.workItemId))
  if (!item) return false
  const def = await templateById(ctx.tx, item.templateId)
  if (def?.policyTags?.includes('production')) {
    if (c.environment === 'dev') return false
    if (!c.approvals.some((a) => !a.auto && a.personId && a.personId !== c.requestedBy)) return false
  }
  const [t] = await ctx.tx
    .select({ id: tasks.id, key: tasks.templateTaskKey, workItemId: tasks.workItemId })
    .from(tasks)
    .where(and(eq(tasks.id, c.gateTaskId), inArray(tasks.state, [...ACTIVE_TASK_STATES]), isNull(tasks.supersededAt)))
  if (!t || t.workItemId !== c.workItemId || !(await gateKeys(ctx.tx, item.templateId)).includes(t.key)) return false
  return acceptTaskAsSystem(
    ctx,
    t.id,
    { text: `การเปลี่ยนแปลงโครงสร้างพื้นฐานเสร็จและตรวจแล้ว / The infrastructure change is applied and verified (${c.id})`, attachmentIds: [] },
    { reason: 'infra_change_done', payload: { infraChangeId: c.id } },
  )
}

/** Asks the collectors of the assets' sources to read again; how many were asked. */
async function requestSourcesOf(ctx: WorkCtx, assetIds: string[]): Promise<number> {
  const rows = await ctx.tx
    .selectDistinct({ id: infraSources.id, kind: infraSources.kind })
    .from(infraSources)
    .innerJoin(infraAssets, or(eq(infraAssets.sourceId, infraSources.id), eq(infraAssets.observedBy, infraSources.id)))
    .where(and(inArray(infraAssets.id, assetIds), eq(infraSources.enabled, true)))
  for (const s of rows) {
    await ctx.tx.update(infraSources).set({ requestedAt: new Date() }).where(eq(infraSources.id, s.id))
    if (s.kind === 'compose' || s.kind === 'code-host-env') ctx.jobs.push({ name: 'infra-import', id: s.id })
  }
  return rows.length
}

/** A failed change as code: a new change (origin `rollback`) whose plan run reverts the MR; people approve it again (its plan is the AI's). */
async function startCodeRollback(ctx: WorkCtx, c: InfraChangeRow): Promise<void> {
  if (!c.requestedBy || !c.repoId || c.origin === 'rollback') return
  const assets = await ctx.tx.select().from(infraAssets).where(inArray(infraAssets.id, c.assetIds))
  try {
    await insertChange(ctx, {
      projectId: c.projectId,
      requestedBy: c.requestedBy,
      origin: 'rollback',
      environment: c.environment as InfraChangeEnvironment,
      level: 'code',
      assets,
      repoId: c.repoId,
      goal: `ย้อนกลับการเปลี่ยนแปลงที่ล้มเหลว: revert merge request !${c.mergeRequest?.iid ?? '?'} (${c.plan?.summary ?? c.goal})`.slice(0, 4000),
      rollbackOf: c.id,
      // Production: the revert is approved again by two people (D7); it may be approved outside the change window.
      ...(c.environment === 'prod'
        ? {
            requestReason: `ย้อนกลับการเปลี่ยนแปลงระบบใช้งานจริงที่ pipeline ล้มเหลว (MR !${c.mergeRequest?.iid ?? '?'})`,
            urgent: true,
            urgentReason: 'ย้อนกลับการเปลี่ยนแปลงที่ล้มเหลวบนระบบใช้งานจริง (อนุมัตินอกช่วงเวลาที่กำหนดได้)',
          }
        : {}),
    })
  } catch (err) {
    // The rollback cannot be planned (the repo is off the write list, the project went no-AI): people do it.
    if (!(err instanceof HttpError)) throw err
    await changeEvent(ctx, c, 'infra.change.failed', { reason: 'rollback_not_planned', payload: { why: err.body.reason ?? err.body.error } })
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Level T: the infra runner's steps
// ---------------------------------------------------------------------------------------------------------------

/** May this runner run change steps: kind `infra`, `infra-apply`, new enough. */
export function applyRunner(runner: { kind: string; capabilities: string[]; version: string | null }): boolean {
  return runner.kind === 'infra' && runner.capabilities.includes('infra-apply') && !!runner.version && !olderVersion(runner.version, INFRA_CHANGE_RUNNER_VERSION)
}

/**
 * `infra_claim_step` (infra runners with `infra-apply`): the next dry run, apply, verify or rollback of a direct change
 * whose panel source this runner collects; null when none. A step another runner holds is skipped; a step held over
 * 30 minutes is failed by the sweep, never handed out again.
 */
export async function claimInfraStep(deps: WorkDeps & { now?: () => Date }, rc: RunnerCtx): Promise<InfraStepClaim | null> {
  if (!applyRunner(rc.runner)) return null
  const now = nowOf(deps)
  return runWork(deps, system, async (ctx) => {
    const rows = await ctx.tx
      .select()
      .from(infraChanges)
      .where(
        and(
          isNotNull(infraChanges.step),
          eq(infraChanges.level, 'panel'),
          // D5: the infra runner never acts on production or a shared host (the database refuses such a row too).
          inArray(infraChanges.environment, ['test', 'preview', 'dev']),
          or(sql`${infraChanges.stepClaimedAt} is null`, eq(infraChanges.stepRunnerId, rc.runner.id)),
        ),
      )
      .orderBy(asc(infraChanges.updatedAt))
      .limit(20)
    for (const r of rows) {
      const [c] = await ctx.tx.select().from(infraChanges).where(eq(infraChanges.id, r.id)).for('update', { skipLocked: true })
      if (!c?.step || !c.plan?.panel) continue
      if (c.stepClaimedAt && c.stepRunnerId !== rc.runner.id) continue
      // D9: nothing an auto-mode change plans applies without a person's approval.
      if (c.step !== 'dry_run' && c.origin === 'auto' && !c.approvals.some((a) => !a.auto && a.personId)) continue
      const assets = await assetsOf(ctx.tx, c.assetIds)
      // D14 again at the moment of acting: an asset now marked as holding patient data, or whose owners, flags or
      // environment changed since people approved the plan, stops the change (`plan_changed`).
      const changed = c.step !== 'dry_run' && (!c.planHash || planHashOf(c, assets) !== c.planHash)
      if (assets.some((a) => a.holdsPatientData || a.noAi || a.state !== 'active') || changed) {
        await failChange(ctx, c, assets.some((a) => a.holdsPatientData) ? 'patient_data' : 'plan_changed')
        continue
      }
      const target = (await panelTargets(ctx.tx, assets)).find((t) => t.instance === c.plan!.panel!.instance)
      if (!target || target.source.runnerId !== rc.runner.id) continue
      await ctx.tx.update(infraChanges).set({ stepRunnerId: rc.runner.id, stepClaimedAt: now, ...(c.step === 'apply' || c.step === 'rollback' ? { state: 'applying' } : {}) }).where(eq(infraChanges.id, c.id))
      return {
        changeId: c.id,
        step: c.step as InfraStepClaim['step'],
        panel: { baseUrl: target.baseUrl, ciCredential: target.ciCredential, inventoryCredential: target.inventoryCredential },
        action: c.plan.panel,
        approvedDryRun: c.plan.panelDryRun,
        before: c.before ?? null,
        appliedAt: c.appliedAt?.toISOString() ?? null,
      }
    }
    return null
  })
}

/** Locks the change whose step this runner holds; 409 `step_unavailable` otherwise. */
async function lockHeldStep(tx: Tx, rc: RunnerCtx, id: string, step: string): Promise<InfraChangeRow> {
  const [c] = await tx.select().from(infraChanges).where(eq(infraChanges.id, id)).for('update')
  if (!c || c.step !== step || c.stepRunnerId !== rc.runner.id || !c.stepClaimedAt) throw invalidState('step_unavailable')
  return c
}

const scrubbed = (s: string | null | undefined): string => (s ? (scrubText(s) ?? '(withheld: looked like a secret)') : '')

/** Scrubs a panel dry run (its values may name images, never a secret; anything that looks like one is withheld). */
function scrubDryRun(d: PanelDryRun): PanelDryRun {
  const v = (x: unknown) => (typeof x === 'string' ? scrubbed(x).slice(0, 300) : x === null || typeof x === 'number' || typeof x === 'boolean' ? x : undefined)
  return PanelDryRun.parse({
    action: d.action,
    changes: d.changes.map((c) => ({ field: c.field, ...(c.service ? { service: c.service } : {}), from: v(c.from), to: v(c.to) })),
    warnings: d.warnings.map((w) => scrubbed(w).slice(0, 300)),
  })
}

/**
 * `report_infra_step` (the runner that holds the step): the panel's dry run (the plan becomes ready for approval),
 * the apply (then verify; `base_changed` when the fresh dry run differs from the approved one: nothing applied), or
 * the rollback. A failed apply after the panel was called is rolled back.
 */
export async function reportInfraStep(deps: WorkDeps, rc: RunnerCtx, input: ReportInfraStepInput): Promise<{ state: string }> {
  return runWork(deps, system, async (ctx) => {
    const c = await lockHeldStep(ctx.tx, rc, input.changeId, input.step)
    const at = new Date().toISOString()
    const detail = scrubbed(input.error).slice(0, 1000)
    if (input.step === 'dry_run') {
      if (!input.ok || !input.dryRun) {
        await ctx.tx.update(infraChanges).set({ state: 'failed', reason: 'dry_run_failed', step: null, applyResult: { ok: false, at, detail, checks: [] }, updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id))
        await changeEvent(ctx, c, 'infra.change.failed', { reason: 'dry_run_failed' })
        await notifyPeople(ctx, c, 'การทดลองรัน (dry run) ของแผนเปลี่ยนแปลงไม่ผ่าน')
        return { state: 'failed' }
      }
      const plan: InfraPlan = { ...c.plan!, panelDryRun: scrubDryRun(input.dryRun) }
      const [row] = await ctx.tx.update(infraChanges).set({ plan, updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id)).returning()
      await changeEvent(ctx, c, 'infra.change.dry_run', {
        payload: { ok: true, runnerId: rc.runner.id, action: plan.panelDryRun!.action, changes: plan.panelDryRun!.changes.map((x) => (x.service ? `${x.field}:${x.service}` : x.field)).slice(0, 50) },
      })
      await finalizePlan(ctx, row!)
      return { state: 'awaiting_approval' }
    }
    if (input.step === 'apply') {
      const applyResult: InfraStepResult = { ok: input.ok, at, detail: detail || [input.status, input.jobStatus].filter(Boolean).join(' / '), checks: [] }
      if (input.ok) {
        await ctx.tx
          .update(infraChanges)
          .set({ state: 'verifying', step: 'verify', stepClaimedAt: null, before: input.before, applyResult, appliedAt: new Date(at), updatedAt: sql`now()` })
          .where(eq(infraChanges.id, c.id))
        await changeEvent(ctx, c, 'infra.change.applied', { payload: { by: 'infra-runner', runnerId: rc.runner.id } })
        return { state: 'verifying' }
      }
      // Refused before anything changed (the base moved, the token's scope, busy): nothing to roll back.
      const untouched = input.error === 'base_changed' || !input.called
      const reason = input.error === 'base_changed' ? 'base_changed' : 'apply_failed'
      await ctx.tx.update(infraChanges).set({ state: 'failed', reason, step: null, before: input.before, applyResult, updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id))
      await changeEvent(ctx, c, 'infra.change.failed', { reason })
      if (untouched) {
        await notifyPeople(ctx, c, reason === 'base_changed' ? 'แผนเปลี่ยนแปลงล้าสมัย (สภาพปัจจุบันเปลี่ยนไป) ต้องวางแผนใหม่' : 'การเปลี่ยนแปลงโครงสร้างพื้นฐานไม่สำเร็จ')
        return { state: 'failed' }
      }
      await startPanelRollback(ctx, { ...c, before: input.before ?? c.before })
      return { state: 'failed' }
    }
    // rollback
    const result: InfraStepResult = { ok: input.ok, at, detail: detail || [input.status, input.jobStatus].filter(Boolean).join(' / '), checks: [] }
    await ctx.tx
      .update(infraChanges)
      .set({ state: input.ok ? 'done' : 'failed', reason: input.ok ? null : 'rollback_failed', step: null, rollbackResult: result, applyResult: result, appliedAt: new Date(at), updatedAt: sql`now()` })
      .where(eq(infraChanges.id, c.id))
    if (c.rollbackOf) {
      const [orig] = await ctx.tx.select().from(infraChanges).where(eq(infraChanges.id, c.rollbackOf)).for('update')
      if (orig) {
        await ctx.tx
          .update(infraChanges)
          .set({ ...(input.ok ? { state: 'rolled_back' } : {}), rollbackResult: result, updatedAt: sql`now()` })
          .where(eq(infraChanges.id, orig.id))
        if (input.ok) await changeEvent(ctx, orig, 'infra.change.rolled_back', { payload: { rollbackId: c.id } })
      }
    }
    if (!input.ok) {
      await changeEvent(ctx, c, 'infra.change.failed', { reason: 'rollback_failed' })
      await notifyPeople(ctx, c, 'ย้อนกลับการเปลี่ยนแปลงไม่สำเร็จ ต้องให้คนตรวจสอบทันที')
    } else {
      await changeEvent(ctx, c, 'infra.change.applied', { payload: { by: 'infra-runner', rollbackOf: c.rollbackOf } })
    }
    return { state: input.ok ? 'done' : 'failed' }
  })
}

/**
 * `record_infra_verification` (the runner that holds the verify step): the checks after apply (the instance runs,
 * its deployment job succeeded, the panel's audit shows the call). Passed: done. Failed: the change fails and a
 * rollback change restores what was there.
 */
export async function recordInfraVerification(deps: WorkDeps, rc: RunnerCtx, input: RecordInfraVerificationInput): Promise<{ state: string }> {
  return runWork(deps, system, async (ctx) => {
    const c = await lockHeldStep(ctx.tx, rc, input.changeId, 'verify')
    const verifyResult: InfraStepResult = {
      ok: input.ok,
      at: new Date().toISOString(),
      detail: scrubbed(input.detail).slice(0, 2000),
      checks: input.checks.map((k) => ({ name: scrubbed(k.name).slice(0, 200), ok: k.ok, detail: scrubbed(k.detail).slice(0, 500) })),
    }
    if (input.ok) {
      await ctx.tx.update(infraChanges).set({ state: 'done', step: null, verifyResult, updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id))
      await changeEvent(ctx, c, 'infra.change.verified', { payload: { checks: verifyResult.checks.length } })
      await requestSourcesOf(ctx, c.assetIds)
      await completeInfraGate(ctx, c)
      return { state: 'done' }
    }
    await ctx.tx.update(infraChanges).set({ state: 'failed', reason: 'verify_failed', step: null, verifyResult, updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id))
    await changeEvent(ctx, c, 'infra.change.failed', { reason: 'verify_failed' })
    await startPanelRollback(ctx, c)
    return { state: 'failed' }
  })
}

/**
 * A failed direct change: a rollback change (origin `rollback`, the same scope) whose plan restores the instance as it
 * was before apply (or removes it when apply created it), pre-approved by the change's approver (§6.1: pre-filled on
 * test-like environments), for the same runner to run at once.
 */
async function startPanelRollback(ctx: WorkCtx, c: InfraChangeRow): Promise<void> {
  if (c.origin === 'rollback' || !c.plan?.panel) return
  await notifyPeople(ctx, c, 'การเปลี่ยนแปลงโครงสร้างพื้นฐานล้มเหลว ระบบกำลังย้อนกลับ')
  const created = c.plan.panelDryRun?.action === 'create'
  if (!c.before && !created) {
    await changeEvent(ctx, c, 'infra.change.failed', { reason: 'rollback_not_possible' })
    return
  }
  const reverse = (c.plan.panelDryRun?.changes ?? []).map((x) => ({
    asset: c.plan!.panel!.instance,
    field: x.service ? `${x.field} (${x.service})` : x.field,
    from: x.to === undefined || x.to === null ? null : String(x.to).slice(0, 300),
    to: x.from === undefined || x.from === null ? null : String(x.from).slice(0, 300),
  }))
  const plan: InfraPlan = {
    summary: `ย้อนกลับ: ${c.plan.summary}`.slice(0, 500),
    changes: reverse.length ? reverse : [{ asset: c.plan.panel.instance, field: created ? 'instance' : 'state', from: null, to: created ? 'removed' : 'as before' }],
    affectedAssets: c.plan.affectedAssets,
    dryRun: { ok: true, command: '', output: '' },
    expectedDowntime: c.plan.expectedDowntime,
    rollback: 'ไม่มี (เป็นการย้อนกลับ)',
    checks: [],
    routine: null,
    panel: c.plan.panel,
    panelDryRun: null,
  }
  const by = c.approvals.find((a) => !a.auto && a.personId) ?? c.approvals[0]
  const [row] = await ctx.tx
    .insert(infraChanges)
    .values({
      projectId: c.projectId,
      environment: c.environment,
      level: 'panel',
      state: 'approved',
      goal: `ย้อนกลับ: ${c.goal}`.slice(0, 4000),
      origin: 'rollback',
      requestedBy: c.requestedBy,
      assetIds: c.assetIds,
      plan,
      step: 'rollback',
      stepRunnerId: c.stepRunnerId,
      stepClaimedAt: null,
      before: c.before,
      rollbackOf: c.id,
    })
    .returning()
  const planHash = planHashOf(row!, await assetsOf(ctx.tx, c.assetIds))
  const approvals: InfraChangeApproval[] = by ? [{ ...by, at: new Date().toISOString(), planHash, prefilled: true, codeHost: null, commit: null }] : []
  await ctx.tx.update(infraChanges).set({ planHash, plannedAt: sql`now()`, approvals }).where(eq(infraChanges.id, row!.id))
  await changeEvent(ctx, row!, 'infra.change.requested', { payload: { origin: 'rollback', rollbackOf: c.id, environment: c.environment, level: 'panel', assets: c.assetIds.length } })
  await changeEvent(ctx, row!, 'infra.change.approved', { payload: { planHash, by: by?.personId ?? null, auto: false, prefilled: true } })
}

// ---------------------------------------------------------------------------------------------------------------
// Sweep, events, notifications
// ---------------------------------------------------------------------------------------------------------------

async function failChange(ctx: WorkCtx, c: InfraChangeRow, reason: string): Promise<void> {
  await ctx.tx.update(infraChanges).set({ state: 'failed', reason, step: null, updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id))
  await changeEvent(ctx, c, 'infra.change.failed', { reason })
  await notifyPeople(ctx, c, 'วางแผนเปลี่ยนแปลงโครงสร้างพื้นฐานไม่สำเร็จ')
}

async function expireRow(ctx: WorkCtx, c: InfraChangeRow, reason: string): Promise<void> {
  await ctx.tx.update(infraChanges).set({ state: 'expired', reason, step: null, updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id))
  await changeEvent(ctx, c, 'infra.change.failed', { reason })
}

/**
 * Part of `runner-lease-sweep`: a plan whose run ended without a result fails (`plan_failed`); a plan nobody approved
 * within 24 hours expires; a dry run no infra runner took in a day expires (`no_infra_runner`); a step held over 30
 * minutes fails (`step_timed_out`: the change's state is unknown, people check it). Reviews after the fact still
 * due are reminded (`remindReviews`).
 */
export async function sweepInfraChanges(deps: WorkDeps, now: Date = new Date()): Promise<void> {
  await remindReviews(deps, now)
  const stale = await deps.db
    .select({ id: infraChanges.id })
    .from(infraChanges)
    .leftJoin(agentTasks, eq(agentTasks.id, infraChanges.agentTaskId))
    .where(
      or(
        and(eq(infraChanges.state, 'planning'), inArray(agentTasks.state, ['failed', 'expired', 'cancelled', 'declined', 'discarded'])),
        and(eq(infraChanges.state, 'awaiting_approval'), lt(infraChanges.plannedAt, new Date(now.getTime() - INFRA_PLAN_VALID_HOURS * 3600_000))),
        and(eq(infraChanges.state, 'dry_run'), sql`${infraChanges.stepClaimedAt} is null`, lt(infraChanges.updatedAt, new Date(now.getTime() - 24 * 3600_000))),
        and(isNotNull(infraChanges.step), lt(infraChanges.stepClaimedAt, new Date(now.getTime() - INFRA_STEP_TIMEOUT_MINUTES * 60_000))),
        and(eq(infraChanges.state, 'approved'), sql`${infraChanges.stepClaimedAt} is null`, lt(infraChanges.updatedAt, new Date(now.getTime() - INFRA_PLAN_VALID_HOURS * 3600_000))),
        and(eq(infraChanges.state, 'applying'), eq(infraChanges.level, 'code'), lt(infraChanges.updatedAt, new Date(now.getTime() - INFRA_PLAN_VALID_HOURS * 3600_000))),
      ),
    )
    .limit(100)
  for (const { id } of stale) {
    try {
      await runWork(deps, system, async (ctx) => {
        const [c] = await ctx.tx.select().from(infraChanges).where(eq(infraChanges.id, id)).for('update')
        if (!c) return
        if (c.state === 'planning') return failChange(ctx, c, 'plan_failed')
        if (c.state === 'awaiting_approval' && planExpired(c, now)) return expireRow(ctx, c, 'plan_expired')
        if (c.state === 'dry_run' && !c.stepClaimedAt) return expireRow(ctx, c, 'no_infra_runner')
        const day = now.getTime() - INFRA_PLAN_VALID_HOURS * 3600_000
        // Approved but never applied within a day (not merged; no infra runner took it): the approval lapses.
        if (c.state === 'approved' && !c.stepClaimedAt && c.updatedAt.getTime() < day) return expireRow(ctx, c, c.level === 'code' ? 'not_merged' : 'no_infra_runner')
        // Merged, but no pipeline of the merge commit reported within a day: people check what ran.
        if (c.state === 'applying' && c.level === 'code' && c.updatedAt.getTime() < day) {
          await ctx.tx.update(infraChanges).set({ state: 'failed', reason: 'pipeline_unknown', updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id))
          await changeEvent(ctx, c, 'infra.change.failed', { reason: 'pipeline_unknown' })
          await notifyPeople(ctx, c, 'ไม่พบผล pipeline ของการเปลี่ยนแปลงโครงสร้างพื้นฐานภายใน 1 วัน ต้องให้คนตรวจสอบ')
          return
        }
        if (c.step && c.stepClaimedAt && c.stepClaimedAt.getTime() < now.getTime() - INFRA_STEP_TIMEOUT_MINUTES * 60_000) {
          await ctx.tx.update(infraChanges).set({ state: 'failed', reason: 'step_timed_out', step: null, updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id))
          await changeEvent(ctx, c, 'infra.change.failed', { reason: 'step_timed_out', payload: { step: c.step } })
          await notifyPeople(ctx, c, 'ขั้นตอนเปลี่ยนแปลงโครงสร้างพื้นฐานค้างเกิน 30 นาที ต้องให้คนตรวจสอบ')
        }
      })
    } catch (err) {
      console.error(`infra change sweep ${id}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

/** Days a review may wait before every admin is reminded too. */
export const INFRA_REVIEW_ESCALATE_DAYS = 3

/**
 * Emergency records and unapproved merges not reviewed yet (D12): from a day after, the project's PMs and the assets'
 * owners are reminded once a day; after `INFRA_REVIEW_ESCALATE_DAYS` days every admin too.
 */
async function remindReviews(deps: WorkDeps, now: Date): Promise<void> {
  const due = await deps.db
    .select()
    .from(infraChanges)
    .where(
      and(
        isNull(infraChanges.reviewedAt),
        or(and(eq(infraChanges.origin, 'emergency'), eq(infraChanges.state, 'recorded')), eq(infraChanges.state, 'merged_unapproved')),
        lt(infraChanges.updatedAt, new Date(now.getTime() - 24 * 3600_000)),
      ),
    )
    .limit(200)
  const day = now.toISOString().slice(0, 10)
  for (const c of due) {
    try {
      await runWork(deps, system, async (ctx) => {
        const days = Math.floor((now.getTime() - c.updatedAt.getTime()) / (24 * 3600_000))
        const escalate = days >= INFRA_REVIEW_ESCALATE_DAYS
        const assets = await assetsOf(ctx.tx, c.assetIds)
        const what = c.origin === 'emergency' ? 'การแก้ไขโครงสร้างพื้นฐานฉุกเฉิน' : 'MR โครงสร้างพื้นฐานที่ merge โดยไม่ผ่านการอนุมัติ'
        for (const personId of await reviewersOf(ctx.tx, c, assets, escalate)) {
          await notify(ctx, {
            personId,
            kind: 'infra_alert',
            title: `เตือน: ${what} ยังไม่ได้ตรวจทาน (${days} วัน)`,
            body: [...(c.plan?.summary ?? c.goal).replace(/\s+/g, ' ')].slice(0, 200).join(''),
            link: `/infra/changes/${c.id}`,
            dedupeKey: `infra-review:${c.id}:${day}`,
          })
        }
      })
    } catch (err) {
      console.error(`infra review reminder ${c.id}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

/**
 * `GET /infra/changes/summary` (an admin): per project over the last 30 days, production changes, urgent changes
 * (outside the change window), unapproved merges, and reviews after the fact still due (any age).
 */
export async function infraChangeSummary(db: Conn, me: Me, now: Date = new Date()): Promise<{ projectId: string; projectName: string; prodChanges: number; urgent: number; mergedUnapproved: number; reviewsDue: number }[]> {
  if (!me.isAdmin) throw forbidden()
  const sinceDate = new Date(now.getTime() - 30 * 24 * 3600_000)
  const since = sql`${sinceDate.toISOString()}::timestamptz`
  const n = (cond: ReturnType<typeof sql>) => sql<number>`count(*) filter (where ${cond})::int`
  const rows = await db
    .select({
      projectId: infraChanges.projectId,
      projectName: projects.name,
      prodChanges: n(sql`${infraChanges.environment} = 'prod' and ${infraChanges.origin} <> 'emergency' and ${infraChanges.createdAt} >= ${since}`),
      urgent: n(sql`${infraChanges.urgent} and ${infraChanges.createdAt} >= ${since}`),
      mergedUnapproved: n(sql`${infraChanges.state} = 'merged_unapproved' and ${infraChanges.updatedAt} >= ${since}`),
      reviewsDue: n(sql`${infraChanges.reviewedAt} is null and (${infraChanges.state} = 'merged_unapproved' or (${infraChanges.origin} = 'emergency' and ${infraChanges.state} = 'recorded'))`),
    })
    .from(infraChanges)
    .innerJoin(projects, eq(projects.id, infraChanges.projectId))
    .where(or(gte(infraChanges.updatedAt, sinceDate), isNull(infraChanges.reviewedAt)))
    .groupBy(infraChanges.projectId, projects.name)
    .orderBy(asc(projects.name))
  return rows.filter((r) => r.prodChanges + r.urgent + r.mergedUnapproved + r.reviewsDue > 0)
}

async function changeEvent(
  ctx: WorkCtx,
  c: Pick<InfraChangeRow, 'id' | 'projectId'>,
  type: Parameters<typeof recordEvent>[1]['type'],
  extra: { reason?: string | null; payload?: Record<string, unknown> } = {},
): Promise<void> {
  await recordEvent(ctx, { type, projectId: c.projectId, workItemId: null, taskId: null, reason: extra.reason ?? null, payload: { infraChangeId: c.id, ...extra.payload } })
}

/** Tells the person who asked and whoever approved (urgent failures and rollbacks). */
async function notifyPeople(ctx: WorkCtx, c: InfraChangeRow, title: string): Promise<void> {
  const ids = new Set<string>()
  if (c.requestedBy) ids.add(c.requestedBy)
  for (const a of c.approvals) if (a.personId) ids.add(a.personId)
  for (const personId of ids) {
    await notify(ctx, {
      personId,
      kind: 'infra_alert',
      title,
      body: [...(c.plan?.summary ?? c.goal).replace(/\s+/g, ' ')].slice(0, 200).join(''),
      link: `/infra/changes/${c.id}`,
      dedupeKey: `infra-change:${c.id}:${title}`,
    })
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------------------------

async function toViews(db: Conn, me: Me, rows: InfraChangeRow[]): Promise<InfraChangeView[]> {
  if (!rows.length) return []
  const assetIds = [...new Set(rows.flatMap((r) => r.assetIds))]
  const personIds = [...new Set(rows.flatMap((r) => [r.requestedBy, r.reviewedBy, r.urgentBy, ...r.revisedBy].filter((x): x is string => !!x)))]
  const projectIds = [...new Set(rows.map((r) => r.projectId))]
  const [assets, names, projs, children] = await Promise.all([
    db.select().from(infraAssets).where(inArray(infraAssets.id, assetIds)),
    personIds.length ? db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, personIds)) : Promise.resolve([]),
    db.select({ id: projects.id, name: projects.name }).from(projects).where(inArray(projects.id, projectIds)),
    db.select({ id: infraChanges.id, of: infraChanges.rollbackOf }).from(infraChanges).where(inArray(infraChanges.rollbackOf, rows.map((r) => r.id))),
  ])
  const assetOf = new Map(assets.map((a) => [a.id, a]))
  const nameOf = new Map(names.map((n) => [n.id, n.name]))
  const projectOf = new Map(projs.map((p) => [p.id, p.name]))
  const childOf = new Map(children.map((c) => [c.of!, c.id]))
  const grant = new Map<string, boolean>()
  const policies = new Map<string, InfraPolicy>()
  const now = new Date()
  const myRoles = new Map<string, string[]>()
  // Reviews after the fact are refused while an administrator set this person's sign-in within 7 days (N3).
  const meCooling = await credentialCooling(db, me.id)
  const out: InfraChangeView[] = []
  for (const r of rows) {
    if (!grant.has(r.projectId)) grant.set(r.projectId, await canGrantWrite(db, me, r.projectId))
    if (!policies.has(r.projectId)) policies.set(r.projectId, await policyOf(db, r.projectId))
    if (!myRoles.has(r.projectId)) myRoles.set(r.projectId, await rolesOf(db, me, r.projectId))
    const own = r.assetIds.map((id) => assetOf.get(id)).filter((a): a is AssetRow => !!a)
    const right = r.state === 'awaiting_approval' ? (await approvalRight(db, me, r, own)).right : 'not_approver'
    const windowOpen = changeWindowOpen(policies.get(r.projectId)!, r.environment, now)
    const needs: string[] = []
    if (own.some((a) => a.holdsPatientData)) needs.push('patient_data_owner')
    if (r.environment === 'prod' && r.state === 'awaiting_approval') needs.push(...prodProgress(r, own).needs)
    if (r.state === 'awaiting_approval' && !windowOpen && !r.urgent) needs.push('change_window')
    if (r.level === 'code' && r.state === 'approved') needs.push('merge_in_code_host')
    if (r.origin === 'emergency' && !r.reviewedAt) needs.push('emergency_review')
    if (r.state === 'merged_unapproved' && !r.reviewedAt) needs.push('merge_review')
    out.push({
      id: r.id,
      projectId: r.projectId,
      projectName: projectOf.get(r.projectId) ?? '',
      environment: r.environment as InfraChangeView['environment'],
      level: (r.level as InfraChangeLevel | null) ?? null,
      state: r.state as InfraChangeView['state'],
      reason: r.reason,
      goal: r.goal,
      origin: r.origin as InfraChangeView['origin'],
      requestedBy: r.requestedBy ? { id: r.requestedBy, name: nameOf.get(r.requestedBy) ?? '' } : null,
      agentTaskId: r.agentTaskId,
      assets: own.map((a) => ({ id: a.id, kind: a.kind as InfraChangeView['assets'][number]['kind'], name: a.name, holdsPatientData: a.holdsPatientData })),
      plan: r.plan ?? null,
      planHash: r.planHash,
      plannedAt: r.plannedAt?.toISOString() ?? null,
      planExpiresAt: r.plannedAt ? new Date(r.plannedAt.getTime() + INFRA_PLAN_VALID_HOURS * 3600_000).toISOString() : null,
      mergeRequest: r.mergeRequest ?? null,
      approvals: r.approvals,
      requestReason: r.requestReason,
      urgent: r.urgent,
      urgentReason: r.urgentReason,
      urgentBy: r.urgentBy ? { id: r.urgentBy, name: nameOf.get(r.urgentBy) ?? '' } : null,
      revisedBy: r.revisedBy.length ? { id: r.revisedBy.at(-1)!, name: nameOf.get(r.revisedBy.at(-1)!) ?? '' } : null,
      windowOpen,
      review: r.reviewedAt && r.reviewedBy ? { by: { id: r.reviewedBy, name: nameOf.get(r.reviewedBy) ?? '' }, at: r.reviewedAt.toISOString(), note: r.reviewNote ?? '' } : null,
      apply: r.applyResult ?? null,
      verify: r.verifyResult ?? null,
      rollback: r.rollbackResult ?? null,
      rollbackOf: r.rollbackOf,
      rolledBackBy: childOf.get(r.id) ?? null,
      step: (r.step as InfraChangeView['step']) ?? null,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
      can: {
        approve: right === 'ok' && !planExpired(r, now) && (windowOpen || r.urgent),
        reject: r.state === 'awaiting_approval' && (right !== 'not_approver' || r.requestedBy === me.id),
        cancel: (['planning', 'dry_run', 'awaiting_approval'].includes(r.state) || (r.state === 'approved' && !r.stepClaimedAt)) && (r.requestedBy === me.id || grant.get(r.projectId)!),
        review: reviewable(r) && !meCooling && !(await setRecorderSignIn(db, me.id, r)) && r.requestedBy !== me.id && !r.revisedBy.includes(me.id) && (me.isAdmin || myRoles.get(r.projectId)!.includes('PM')),
        urgent: me.isAdmin || myRoles.get(r.projectId)!.includes('PM'),
      },
      approveBlocked: right === 'credential_cooling' ? 'credential_cooling' : null,
      needs,
    })
  }
  return out
}

/** `GET /projects/:id/infra-changes` (ประวัติการเปลี่ยนแปลง): staff of the project, newest first. */
export async function listProjectChanges(db: Conn, me: Me, projectId: string, limit = 50): Promise<InfraChangeView[]> {
  if (!me.isStaff || !(await canSeeProject(db, me, projectId))) throw notFound()
  const rows = await db.select().from(infraChanges).where(eq(infraChanges.projectId, projectId)).orderBy(desc(infraChanges.createdAt)).limit(Math.min(limit, 200))
  return toViews(db, me, rows)
}

/** `GET /infra/assets/:id/changes`: the changes that touched an asset, in projects the person sees. */
export async function listAssetChanges(db: Conn, me: Me, assetId: string): Promise<InfraChangeView[]> {
  if (!me.isStaff) throw notFound()
  const visible = me.isAdmin
    ? undefined
    : sql`exists (select 1 from ${projectMembers} pm where pm.project_id = ${infraChanges.projectId} and pm.person_id = ${me.id})`
  const rows = await db
    .select()
    .from(infraChanges)
    .where(and(sql`${assetId}::uuid = any(${infraChanges.assetIds})`, visible))
    .orderBy(desc(infraChanges.createdAt))
    .limit(100)
  return toViews(db, me, rows)
}

/** `GET /infra-changes/:id`: the plan card. */
export async function getInfraChange(db: Conn, me: Me, id: string): Promise<InfraChangeView> {
  const [row] = await db.select().from(infraChanges).where(eq(infraChanges.id, id))
  if (!row || !me.isStaff || !(await canSeeProject(db, me, row.projectId))) throw notFound()
  return (await toViews(db, me, [row]))[0]!
}
