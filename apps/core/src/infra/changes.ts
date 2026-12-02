import { createHash } from 'node:crypto'
import {
  DEFAULT_INFRA_POLICY,
  findSecret,
  INFRA_CHANGE_LIVE_STATES,
  INFRA_CHANGE_RUNNER_VERSION,
  INFRA_PLAN_TIMEOUT_MINUTES,
  INFRA_PLAN_VALID_HOURS,
  INFRA_STEP_TIMEOUT_MINUTES,
  InfraChangeRequest,
  InfraEmergencyRecord,
  InfraPolicy,
  infraLevelAllowed,
  olderVersion,
  PanelDryRun,
  ProposeInfraChangeInput,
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
} from '@yoda/shared'
import { and, asc, desc, eq, inArray, isNotNull, lt, or, sql } from 'drizzle-orm'
import { forbidden, HttpError, invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { agentRuns, agentTasks, infraAssetProjects, infraAssets, infraChanges, infraSources, people, projectMembers, projectRepos, projects } from '../db/schema.js'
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
import { aiScope, masked } from './ai.js'
import { scrubText } from './secrets.js'

/**
 * Infra changes (docs/design/infra-assets-proposal.md §6, phase C). A DEV or PM asks for a change to a test, preview
 * or dev environment, naming its assets (the scope). An `infra-change` agent task plans it: a change as code (level C)
 * on a `yoda/infra-*` branch of a repository the project lets agent tasks write, or a panel action (level T) on an
 * infra-control-panel instance whose host holds synthetic data only. The plan goes through a dry run (the agent's;
 * for level T also the panel's own, run by the infra runner), people approve the exact plan hash, and then:
 *
 * - level C: people merge the MR in the code host and its pipeline applies it (Yoda never merges); the pipeline's
 *   result is the apply, the collectors re-read the affected sources, and a failed pipeline starts a rollback plan
 *   (revert the MR) whose approval is pre-filled (§6.1);
 * - level T: the infra runner (`infra-apply`) re-runs the dry run (apply refuses when it changed: the base moved),
 *   records the instance as it was, applies through the CI-scoped token, verifies through the panel's status and
 *   audit, and on failure a rollback change restores what was there.
 *
 * Production and shared hosts are never changed here (D5, phase D). Auto mode may plan, never apply (D9): an `auto`
 * change is never auto-approved. Drift is never fixed automatically (D11): nothing here starts from drift. Patient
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
  for (const a of spec.assets) {
    if (a.noAi) throw unprocessable('asset_no_ai')
    if (a.environment !== spec.environment) throw unprocessable('asset_environment')
  }
  if (spec.level === 'panel') {
    if (spec.assets.some((a) => a.holdsPatientData)) throw unprocessable('patient_data')
    if (!(await panelTargets(tx, spec.assets)).length) throw unprocessable('no_panel_target')
  } else if (!spec.repoId || !(await writeAllowed(tx, spec.projectId, spec.repoId))) {
    throw invalidState('repo_write_not_allowed')
  }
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
    createdBy: spec.requestedBy,
    // D9: auto mode plans as the secretary does (never a write; a person approves before anything applies).
    origin: spec.origin === 'auto' ? 'secretary' : 'person',
    web: false,
    writeRepoId: spec.level === 'code' ? spec.repoId : null,
    writeGrantedBy: spec.level === 'code' ? spec.requestedBy : null,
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
    })
    .returning({ id: infraChanges.id })
  await changeEvent(ctx, { id: row!.id, projectId: spec.projectId }, 'infra.change.requested', {
    payload: { agentTaskId, environment: spec.environment, level: spec.level, assets: spec.assets.length, origin: spec.origin, ...(spec.rollbackOf ? { rollbackOf: spec.rollbackOf } : {}) },
  })
  return row!.id
}

/**
 * `POST /projects/:id/infra-changes`: a DEV or PM of the project (D8; they grant the plan's branch write by asking)
 * asks for a change to a test, preview or dev environment. 409 `change_in_flight` while another change of that
 * environment is open.
 */
export async function requestInfraChange(deps: WorkDeps, me: Me, projectId: string, raw: InfraChangeRequest): Promise<string> {
  const input = InfraChangeRequest.parse(raw)
  if (!me.isStaff) throw forbidden()
  if (!(await canSeeProject(deps.db, me, projectId))) throw notFound()
  if (!(await canGrantWrite(deps.db, me, projectId))) throw forbidden()
  try {
    return await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
      await lockProject(ctx.tx, projectId, 'share')
      const assets = await scopeAssets(ctx.tx, projectId, input.assetIds)
      return insertChange(ctx, {
        projectId,
        requestedBy: me.id,
        origin: 'person',
        environment: input.environment,
        level: input.level,
        assets,
        repoId: input.repoId ?? null,
        goal: input.goal,
        timeoutMinutes: input.timeoutMinutes,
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
  input: { goal: string; environment: InfraChangeEnvironment; assetIds: string[]; onBehalfOf: string; drift?: boolean },
): Promise<string> {
  if (input.drift) throw invalidState('drift_not_auto_fixed')
  return runWork(deps, system, async (ctx) => {
    await lockProject(ctx.tx, projectId, 'share')
    const [p] = await ctx.tx.select({ autonomy: projects.autonomy }).from(projects).where(eq(projects.id, projectId))
    if (p?.autonomy !== 'auto-assign') throw invalidState('not_auto_assign')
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
    return row!.id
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
    `- Environment: **${c.environment}** (never production).`,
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

/** Is the routine the plan names really what its panel action does (else it is not routine)? */
function routineMatches(p: ProposeInfraChangeInput): boolean {
  if (!p.routine) return false
  const a = p.panel
  if (p.routine === 'reseed') return !!a && a.reseed && !Object.keys(a.images).length
  if (p.routine === 'update-image') return !!a && !a.reseed && !a.seed && Object.keys(a.images).length > 0
  return true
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

/** The hash approvers sign (§6.9): the plan, the MR and commit, the level, environment and scope. */
export function planHashOf(c: Pick<InfraChangeRow, 'plan' | 'mergeRequest' | 'level' | 'environment' | 'assetIds'>): string {
  return createHash('sha256')
    .update(stable({ plan: c.plan, mergeRequest: c.mergeRequest, level: c.level, environment: c.environment, assets: [...c.assetIds].sort() }))
    .digest('hex')
}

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
  const planHash = planHashOf(c)
  const [row] = await ctx.tx
    .update(infraChanges)
    .set({ state: 'awaiting_approval', step: null, stepRunnerId: null, stepClaimedAt: null, planHash, plannedAt: sql`now()`, updatedAt: sql`now()` })
    .where(eq(infraChanges.id, c.id))
    .returning()
  await changeEvent(ctx, c, 'infra.change.planned', { payload: { planHash, level: c.level, environment: c.environment, dryRunOk: c.plan?.dryRun.ok ?? false } })
  const assets = await ctx.tx.select().from(infraAssets).where(inArray(infraAssets.id, c.assetIds))
  const auto = await autoApproval(ctx.tx, row!, assets)
  if (auto) return approveRow(ctx, row!, auto)
  await notifyApprovers(ctx, row!, assets)
}

/**
 * The approval a plan gets without a person: a rollback's, pre-filled from the change it rolls back (§6.1), or a
 * routine action the admin listed, on dev or preview, asked for by a person (never auto mode, D9), with a passing dry
 * run and no patient-data asset (D8, D14).
 */
async function autoApproval(db: Conn, c: InfraChangeRow, assets: AssetRow[]): Promise<InfraChangeApproval | null> {
  const plan = c.plan
  if (!plan || !plan.dryRun.ok || (c.level === 'panel' && !plan.panelDryRun)) return null
  if (assets.some((a) => a.holdsPatientData)) return null
  const at = new Date().toISOString()
  if (c.origin === 'rollback' && c.rollbackOf) {
    const [orig] = await db.select({ approvals: infraChanges.approvals }).from(infraChanges).where(eq(infraChanges.id, c.rollbackOf))
    const by = orig?.approvals.find((a) => !a.auto && a.personId)
    if (by) return { personId: by.personId, name: by.name, at, planHash: c.planHash!, auto: false, prefilled: true, codeHost: null }
    return null
  }
  if (c.origin !== 'person' || (c.environment !== 'dev' && c.environment !== 'preview') || !plan.routine) return null
  const policy = await policyOf(db, c.projectId)
  if (!policy.autoApprove.includes(plan.routine)) return null
  return { personId: null, name: 'auto', at, planHash: c.planHash!, auto: true, prefilled: false, codeHost: null }
}

// ---------------------------------------------------------------------------------------------------------------
// Approval
// ---------------------------------------------------------------------------------------------------------------

/**
 * May `me` approve (§6.3, D8, D14): on `dev` and `preview` a DEV or PM of the project; on `test` also an owner of an
 * affected asset. Every patient-data asset also needs its owner (or an admin). The secretary, schedules and presets
 * never approve: only a person reaches this.
 */
async function approvalRight(db: Conn, me: Me, c: InfraChangeRow, assets: AssetRow[]): Promise<'ok' | 'not_approver' | 'owner_approval_needed'> {
  if (!me.isStaff) return 'not_approver'
  const roles = await rolesOf(db, me, c.projectId)
  const devPm = roles.includes('DEV') || roles.includes('PM')
  const owner = assets.some((a) => a.owners.some((o) => o.personId === me.id))
  if (!(devPm || (c.environment === 'test' && owner))) return 'not_approver'
  const patient = assets.filter((a) => a.holdsPatientData)
  if (patient.length && !me.isAdmin && !patient.every((a) => a.owners.some((o) => o.personId === me.id))) return 'owner_approval_needed'
  return 'ok'
}

/** The DEVs and PMs of the project, and on test the owners of the affected assets, told a plan waits for them. */
async function notifyApprovers(ctx: WorkCtx, c: InfraChangeRow, assets: AssetRow[]): Promise<void> {
  const members = await ctx.tx
    .select({ personId: projectMembers.personId })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, c.projectId), sql`${projectMembers.roles} && array['DEV', 'PM']::text[]`))
  const ids = new Set(members.map((m) => m.personId))
  if (c.environment === 'test' || assets.some((a) => a.holdsPatientData)) for (const a of assets) for (const o of a.owners) if (o.personId) ids.add(o.personId)
  for (const personId of ids) {
    await notify(ctx, {
      personId,
      kind: 'proposal_pending',
      title: 'รออนุมัติการเปลี่ยนแปลงโครงสร้างพื้นฐาน',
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

/** Locks a change for a person who sees its project. */
async function lockForPerson(tx: Tx, me: Me, id: string): Promise<InfraChangeRow> {
  const [ref] = await tx.select({ projectId: infraChanges.projectId }).from(infraChanges).where(eq(infraChanges.id, id))
  if (!ref || !me.isStaff || !(await canSeeProject(tx, me, ref.projectId))) throw notFound()
  await lockProject(tx, ref.projectId, 'share')
  const [row] = await tx.select().from(infraChanges).where(eq(infraChanges.id, id)).for('update')
  return row!
}

const planExpired = (c: Pick<InfraChangeRow, 'plannedAt'>, now: Date) => !!c.plannedAt && c.plannedAt.getTime() + INFRA_PLAN_VALID_HOURS * 3600_000 < now.getTime()

/**
 * `POST /infra-changes/:id/approve`: approves the plan the person saw (409 `plan_changed` when its hash differs, or
 * the MR's head moved off the planned commit; `plan_expired` after 24 hours). A change as code is also approved in
 * the code host (best effort: the host's own rules stay on top, §6.3).
 */
export async function approveInfraChange(deps: MrDeps, me: Me, id: string, planHash: string): Promise<void> {
  const now = nowOf(deps)
  // The MR's head, read before the transaction (a host call): it must still be the planned commit.
  const head = await mrHead(deps, id)
  const out = await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const c = await lockForPerson(ctx.tx, me, id)
    if (c.state !== 'awaiting_approval') throw invalidState('not_awaiting_approval')
    if (planExpired(c, now)) {
      await expireRow(ctx, c, 'plan_expired')
      return 'plan_expired' as const
    }
    if (c.planHash !== planHash) throw invalidState('plan_changed')
    if (head && c.mergeRequest?.commit && !head.startsWith(c.mergeRequest.commit) && !c.mergeRequest.commit.startsWith(head)) throw invalidState('plan_changed')
    const assets = await ctx.tx.select().from(infraAssets).where(inArray(infraAssets.id, c.assetIds))
    const right = await approvalRight(ctx.tx, me, c, assets)
    if (right === 'owner_approval_needed') throw new HttpError(403, { error: 'forbidden', reason: 'owner_approval_needed' })
    if (right !== 'ok') throw forbidden()
    const [person] = await ctx.tx.select({ name: people.displayName }).from(people).where(eq(people.id, me.id))
    await approveRow(ctx, c, { personId: me.id, name: person?.name ?? '', at: now.toISOString(), planHash, auto: false, prefilled: false, codeHost: null })
    return c
  })
  if (out === 'plan_expired') throw invalidState('plan_expired')
  if (out.level === 'code' && out.mergeRequest && out.repoId) await approveInHost(deps, out)
}

/** The MR's current head commit, when the host tells it (GitHub); null otherwise. */
async function mrHead(deps: MrDeps, id: string): Promise<string | null> {
  const [c] = await deps.db.select().from(infraChanges).where(eq(infraChanges.id, id))
  if (!c?.mergeRequest || !c.repoId) return null
  const [repo] = await deps.db.select().from(projectRepos).where(eq(projectRepos.id, c.repoId))
  if (!repo) return null
  try {
    const host = await hostForRepo(deps, repo)
    if (!host?.getChangeRequest) return null
    return (await host.getChangeRequest(repoRef(repo), c.mergeRequest.iid)).headSha
  } catch {
    return null
  }
}

/** Approves the MR in the code host and records whether it took (the last approval's `codeHost`). */
async function approveInHost(deps: MrDeps, c: InfraChangeRow): Promise<void> {
  let result: 'approved' | 'failed' = 'failed'
  try {
    const [repo] = await deps.db.select().from(projectRepos).where(eq(projectRepos.id, c.repoId!))
    const host = repo ? await hostForRepo(deps, repo) : null
    if (repo && host?.approveChangeRequest) {
      await host.approveChangeRequest(repoRef(repo), c.mergeRequest!.iid, c.mergeRequest!.commit)
      result = 'approved'
    }
  } catch {
    result = 'failed'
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
    if ((await approvalRight(ctx.tx, me, c, assets)) === 'not_approver' && c.requestedBy !== me.id) throw forbidden()
    await ctx.tx.update(infraChanges).set({ state: 'rejected', reason: why, updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id))
    await changeEvent(ctx, c, 'infra.change.rejected', { reason: why, payload: { by: me.id, note: reason.slice(0, 500) } })
    return c
  })
}

/** `POST /infra-changes/:id/revise` (ขอแก้ไข): rejects this plan and asks for a new one with the note. */
export async function reviseInfraChange(deps: WorkDeps, me: Me, id: string, note: string): Promise<string> {
  if (findSecret(note)) throw unprocessable('secret_value')
  const c = await rejectInfraChange(deps, me, id, note, 'revision_requested')
  if (!(await canGrantWrite(deps.db, me, c.projectId))) throw forbidden()
  return requestInfraChange(deps, me, c.projectId, {
    goal: `${c.goal}\n\nแก้ไขจากแผนก่อนหน้า: ${note}`.slice(0, 4000),
    environment: c.environment as InfraChangeEnvironment,
    level: c.level as InfraChangeLevel,
    assetIds: c.assetIds,
    ...(c.repoId ? { repoId: c.repoId } : {}),
  })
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
    if (c.agentTaskId) {
      await ctx.tx.update(agentRuns).set({ state: 'released', endedAt: sql`now()` }).where(and(eq(agentRuns.agentTaskId, c.agentTaskId), eq(agentRuns.state, 'running')))
      await ctx.tx
        .update(agentTasks)
        .set({ state: 'cancelled', reason: 'cancelled', updatedAt: sql`now()` })
        .where(and(eq(agentTasks.id, c.agentTaskId), inArray(agentTasks.state, ['queued', 'running', 'approval', 'proposed'])))
    }
    await changeEvent(ctx, c, 'infra.change.cancelled', { payload: { by: me.id } })
  })
}

// ---------------------------------------------------------------------------------------------------------------
// Level C: the pipeline applies after the merge
// ---------------------------------------------------------------------------------------------------------------

/** A code-host MR was merged: the approved change as code is now applying (its pipeline runs). */
export async function infraMrMerged(ctx: WorkCtx, repoId: string, iid: number): Promise<void> {
  const rows = await ctx.tx
    .select()
    .from(infraChanges)
    .where(and(eq(infraChanges.repoId, repoId), eq(infraChanges.level, 'code'), inArray(infraChanges.state, ['awaiting_approval', 'approved']), sql`(${infraChanges.mergeRequest}->>'iid')::int = ${iid}`))
    .for('update')
  for (const c of rows) {
    // Merged in the code host before anyone approved it in Yoda: the host's rules let it through; recorded.
    const reason = c.state === 'awaiting_approval' ? 'merged_without_yoda_approval' : null
    await ctx.tx.update(infraChanges).set({ state: 'applying', reason, updatedAt: sql`now()` }).where(eq(infraChanges.id, c.id))
  }
}

/**
 * The pipeline of a repo's default branch finished (webhook), or a person recorded it (`POST …/pipeline`): success
 * applies and verifies the change (collectors re-read its sources; drift alerts follow as usual); failure fails it
 * and starts the rollback plan (revert the MR) with the approval pre-filled.
 */
export async function infraPipelineResult(ctx: WorkCtx, repoId: string, ref: string | null, ok: boolean, note = ''): Promise<void> {
  const [repo] = await ctx.tx.select().from(projectRepos).where(eq(projectRepos.id, repoId))
  if (!repo || (ref !== null && repo.defaultBranch && ref !== repo.defaultBranch)) return
  const rows = await ctx.tx
    .select()
    .from(infraChanges)
    .where(and(eq(infraChanges.repoId, repoId), eq(infraChanges.level, 'code'), eq(infraChanges.state, 'applying')))
    .for('update')
  for (const c of rows) await pipelineDone(ctx, c, ok, note)
}

async function pipelineDone(ctx: WorkCtx, c: InfraChangeRow, ok: boolean, note: string): Promise<void> {
  const at = new Date().toISOString()
  const applyResult: InfraStepResult = { ok, at, detail: note || (ok ? 'pipeline succeeded' : 'pipeline failed'), checks: [] }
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

/** A failed change as code: a new change (origin `rollback`) whose plan run reverts the MR; its approval is pre-filled. */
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
    })
  } catch (err) {
    // The rollback cannot be planned (the repo is off the write list, the project went no-AI): people do it.
    if (!(err instanceof HttpError)) throw err
    await changeEvent(ctx, c, 'infra.change.failed', { reason: 'rollback_not_planned', payload: { why: err.body.reason ?? err.body.error } })
  }
}

/** `POST /infra-changes/:id/pipeline`: a DEV or PM records the pipeline's result (a host without webhooks). */
export async function recordInfraPipeline(deps: WorkDeps, me: Me, id: string, ok: boolean, note: string): Promise<void> {
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const c = await lockForPerson(ctx.tx, me, id)
    if (!(await canGrantWrite(ctx.tx, me, c.projectId))) throw forbidden()
    if (c.level !== 'code' || (c.state !== 'approved' && c.state !== 'applying')) throw invalidState('not_applying')
    if (findSecret(note)) throw unprocessable('secret_value')
    await pipelineDone(ctx, c, ok, note)
  })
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
      .where(and(isNotNull(infraChanges.step), eq(infraChanges.level, 'panel'), or(sql`${infraChanges.stepClaimedAt} is null`, eq(infraChanges.stepRunnerId, rc.runner.id))))
      .orderBy(asc(infraChanges.updatedAt))
      .limit(20)
    for (const r of rows) {
      const [c] = await ctx.tx.select().from(infraChanges).where(eq(infraChanges.id, r.id)).for('update', { skipLocked: true })
      if (!c?.step || !c.plan?.panel) continue
      if (c.stepClaimedAt && c.stepRunnerId !== rc.runner.id) continue
      // D9: nothing an auto-mode change plans applies without a person's approval.
      if (c.step !== 'dry_run' && c.origin === 'auto' && !c.approvals.some((a) => !a.auto && a.personId)) continue
      const assets = await ctx.tx.select().from(infraAssets).where(inArray(infraAssets.id, c.assetIds))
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
  const planHash = planHashOf(row!)
  const approvals: InfraChangeApproval[] = by ? [{ ...by, at: new Date().toISOString(), planHash, prefilled: true, codeHost: null }] : []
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
 * minutes fails (`step_timed_out`: the change's state is unknown, people check it).
 */
export async function sweepInfraChanges(deps: WorkDeps, now: Date = new Date()): Promise<void> {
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
  const personIds = [...new Set(rows.flatMap((r) => (r.requestedBy ? [r.requestedBy] : [])))]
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
  const now = new Date()
  const out: InfraChangeView[] = []
  for (const r of rows) {
    if (!grant.has(r.projectId)) grant.set(r.projectId, await canGrantWrite(db, me, r.projectId))
    const own = r.assetIds.map((id) => assetOf.get(id)).filter((a): a is AssetRow => !!a)
    const right = r.state === 'awaiting_approval' ? await approvalRight(db, me, r, own) : 'not_approver'
    const needs: string[] = []
    if (own.some((a) => a.holdsPatientData)) needs.push('patient_data_owner')
    if (r.level === 'code' && r.state === 'approved') needs.push('merge_in_code_host')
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
      apply: r.applyResult ?? null,
      verify: r.verifyResult ?? null,
      rollback: r.rollbackResult ?? null,
      rollbackOf: r.rollbackOf,
      rolledBackBy: childOf.get(r.id) ?? null,
      step: (r.step as InfraChangeView['step']) ?? null,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
      can: {
        approve: right === 'ok' && !planExpired(r, now),
        reject: r.state === 'awaiting_approval' && (right !== 'not_approver' || r.requestedBy === me.id),
        cancel: (['planning', 'dry_run', 'awaiting_approval'].includes(r.state) || (r.state === 'approved' && !r.stepClaimedAt)) && (r.requestedBy === me.id || grant.get(r.projectId)!),
        pipeline: r.level === 'code' && (r.state === 'approved' || r.state === 'applying') && grant.get(r.projectId)!,
      },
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
