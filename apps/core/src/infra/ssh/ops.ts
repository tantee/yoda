import { createHash, randomUUID } from 'node:crypto'
import {
  INFRA_SSH_OPS_RUNNER_VERSION,
  opsRunnerVersionFor,
  OPS_FACTS_MAX_AGE_MINUTES,
  PATIENT_DATA_CHECKS,
  dataImage,
  patientDataCommandProblem,
  stepHosts,
  ufwRuleProblems,
  type ContainersFacts,
  type StartPlanInput,
  aloneChecks,
  type NeverAlone,
  OPS_OUTPUT_KEEP,
  OPS_PLAN_VALID_HOURS,
  OpsStepResult,
  ResolvedPlan,
  ServerPlanInput,
  canonicalJson,
  dryRunLogDigest,
  secretLine,
  olderVersion,
  planBatches,
  planProblems,
  planRisk,
  OPS_REASON_MIN,
  twoPeopleAlways,
  LOOK_PLAN_HOURS,
  REMOVE_KINDS,
  asidePath,
  parseSeen,
  withoutHidden,
  type SecondCheck,
  type ApprovePlanInput,
  type BundleHost,
  type DigestRow,
  type Me,
  type OpsHostContext,
  type OpsHostResult,
  type OpsJob,
  type OpsProgressInput,
  type PlanProblem,
  type ReportSshJobInput,
} from '@yoda/shared'
import { and, arrayOverlaps, eq, inArray, lte, ne, sql } from 'drizzle-orm'
import { HttpError, forbidden, invalidState, notFound } from '../../auth/plugin.js'
import type { Db, Tx } from '../../db/client.js'
import {
  infraAssetProjects,
  infraAssets,
  infraCredentials,
  infraHostFacts,
  infraSshHosts,
  infraSshJobs,
  people,
  projectMembers,
  serverPlanApprovals,
  serverPlans,
  serverRunHosts,
  serverRunSteps,
  serverRuns,
  serverSetAside,
} from '../../db/schema.js'
import type { RunnerCtx } from '../../runners/claims.js'
import { meFromPerson } from '../../runners/records.js'
import { runWork, type WorkCtx, type WorkDeps } from '../../work/context.js'
import { credentialCooling, credentialSetBy } from '../../auth/credential-cooling.js'
import { notify } from '../../notifications/service.js'
import { canManageCredentials, cannotOperate, isInfraOperator, normalizeTags, opsAudit, rolesOn } from './access.js'
import { markHostKeyChanged, sshHostViews } from './hosts.js'
import { patientDataBlock, tellAdmins } from '../patient-mark.js'
import { oneAdminApproval, oneAdminSince } from './one-admin.js'
import { batchStart, windowState } from './ops-windows.js'
import { productionWhy } from './production.js'
import { proposingOn } from './propose-switch.js'

/**
 * Server operations phase 2 (docs/design/2026-12-19-infra-ssh-operations.md §7–§9, O4–O11): a plan of typed steps,
 * its dry run on the infra runner, approvals bound to the plan hash and the dry-run hash, and a run in batches (a
 * canary, then 25% at most 5, stop on first failure) with a per-host log. Core never opens a credential: jobs go
 * through the phase 1 bundles (seals for the runner's own key, pinned host keys, scope and password targets checked);
 * the runner renders every step from the catalogue and masks every byte before it leaves.
 *
 * Phase 3 (1.107.0) adds production and shared hosts: two approvers (high risk), maintenance windows per environment
 * or group (a run waits for its window, a batch that would end past it does not start), and the urgent path (a PM of
 * the hosts' projects or an admin, with a reason, audited); compose, backup, storage, sshd and firewall steps; the
 * dcm4chee rules for patient-data hosts (O15); and `maxFailPercent`.
 */

type Conn = Db | Tx
type PlanRow = typeof serverPlans.$inferSelect
type RunRow = typeof serverRuns.$inferSelect
type JobRow = typeof infraSshJobs.$inferSelect

export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex')
export const planHashOf = (plan: ResolvedPlan) => sha256(canonicalJson(plan))

const refused = (reason: string, problems: PlanProblem[] = []) => new HttpError(422, { error: 'plan_refused', reason, problems })
/** Environments plans may change (phase 3 adds production and shared, under windows and two approvers). */
const OPS_ENVIRONMENTS = ['dev', 'test', 'preview', 'prod', 'shared']

// ---------------------------------------------------------------------------------------------------------------
// Hosts: what the rules need to know
// ---------------------------------------------------------------------------------------------------------------

type HostInfo = OpsHostContext & {
  name: string
  siteId: string | null
  tags: string[]
  state: string
  noAi: boolean
  ready: boolean
  blockers: string[]
  canRoot: boolean
  factsAt: Date | null
  /** The SSH port the runner logs in on (a firewall rule must never close it). */
  port: number
  /** The host's Proxmox VM, when the inventory knows it (`vm` asset with `vmid` and `node`). */
  vm: { node: string; vmid: number; type: 'qemu' | 'lxc' } | null
  /** The latest `containers` facts. */
  containers: ContainersFacts | null
}

/** The targets as the risk rules and the host checks see them. */
export async function hostInfo(db: Conn, me: Me, assetIds: string[]): Promise<Map<string, HostInfo>> {
  const out = new Map<string, HostInfo>()
  if (!assetIds.length) return out
  const assets = await db.select().from(infraAssets).where(inArray(infraAssets.id, assetIds))
  const ssh = await db.select().from(infraSshHosts).where(inArray(infraSshHosts.assetId, assetIds))
  const creds = ssh.some((h) => h.credentialId)
    ? await db.select().from(infraCredentials).where(inArray(infraCredentials.id, ssh.map((h) => h.credentialId).filter((x): x is string => !!x)))
    : []
  const roles = await rolesOn(db, me, assetIds)
  const views = await sshHostViews(db, me, assetIds)
  const ran = await db
    .select({ assetId: serverRunHosts.assetId })
    .from(serverRunHosts)
    .where(and(inArray(serverRunHosts.assetId, assetIds), eq(serverRunHosts.status, 'ok')))
  const facts = await db
    .select({ assetId: infraHostFacts.assetId, at: sql<Date>`max(${infraHostFacts.observedAt})`.mapWith((v) => new Date(v)) })
    .from(infraHostFacts)
    // Not the `disk` set (1.127.0): it says nothing about packages or stacks, so it never makes older facts fresh.
    .where(and(inArray(infraHostFacts.assetId, assetIds), ne(infraHostFacts.set, 'disk')))
    .groupBy(infraHostFacts.assetId)
  const production = await productionWhy(db, assetIds)
  const containers = await db
    .select({ assetId: infraHostFacts.assetId, facts: infraHostFacts.facts })
    .from(infraHostFacts)
    .where(and(inArray(infraHostFacts.assetId, assetIds), eq(infraHostFacts.set, 'containers')))
  for (const a of assets) {
    const h = ssh.find((x) => x.assetId === a.id)
    const c = h?.credentialId ? creds.find((x) => x.id === h.credentialId) : undefined
    const v = views.get(a.id)
    out.set(a.id, {
      assetId: a.id,
      name: a.name,
      environment: a.environment,
      shared: roles.get(a.id)?.shared ?? true,
      holdsPatientData: a.holdsPatientData,
      highCriticality: a.criticality === 'high',
      production: production.has(a.id),
      firstRun: !ran.some((r) => r.assetId === a.id),
      siteId: h?.siteId ?? null,
      tags: normalizeTags(h?.tags),
      state: a.state,
      noAi: a.noAi,
      ready: !!v?.ready,
      blockers: v ? v.blockers : ['no_access_settings'],
      canRoot: !!c && (c.loginUser === 'root' || c.sudoMode === 'root' || c.sudoMode === 'nopasswd' || c.sudoMode === 'password'),
      factsAt: facts.find((f) => f.assetId === a.id)?.at ?? null,
      port: h?.port ?? 22,
      vm: vmOf(a),
      containers: (containers.find((c) => c.assetId === a.id)?.facts as ContainersFacts | undefined) ?? null,
    })
  }
  return out
}

/** A host asset that is a Proxmox VM in the inventory (`vm` kind with `vmid` and `node`, from the collector). */
function vmOf(a: typeof infraAssets.$inferSelect): HostInfo['vm'] {
  const attrs = (a.attributes ?? {}) as Record<string, unknown>
  const vmid = typeof attrs.vmid === 'number' ? attrs.vmid : Number(attrs.vmid)
  const node = typeof attrs.node === 'string' ? attrs.node : null
  if (a.kind !== 'vm' || !Number.isInteger(vmid) || vmid < 100 || !node || !/^[A-Za-z0-9._-]{1,64}$/.test(node)) return null
  return { node, vmid, type: attrs.type === 'lxc' ? 'lxc' : 'qemu' }
}

const clusterTag = (tags: string[]) => tags.find((t) => t.startsWith('cluster:')) ?? null

/** Does a plan step need root (every phase 2 step does, except a free command run as the login)? */
const needsRoot = (plan: ServerPlanInput) => plan.steps.some((s) => s.kind !== 'command' || s.params.asRoot)

/**
 * Every reason a plan cannot be proposed for `me` (empty when it can): the catalogue's own rules, then the hosts
 * (allowed to operate, ready, one site, phase 2 environments, root, fresh facts, reboot tags).
 */
export async function planRefusals(db: Conn, me: Me, plan: ServerPlanInput & { origin?: ResolvedPlan['origin'] }, now = new Date()): Promise<{ problems: PlanProblem[]; hosts: Map<string, HostInfo> }> {
  const hosts = await hostInfo(db, me, plan.targets)
  const problems: (PlanProblem & { assetId?: string })[] = [...planProblems({ ...plan, production: countsAsProduction(plan.targets, hosts) })]
  // No plan rests on a look at a server that holds patient data, or did until lately: such a server is never looked at.
  if (plan.origin?.kind === 'look' && (await patientDataBlock(db, plan.targets))) problems.push({ reason: 'patient_data_server' })
  const notAllowed = new Set(await cannotOperate(db, me, plan.targets))
  const sites = new Set<string>()
  const reboots = plan.steps.filter((s) => s.kind === 'reboot')
  for (const id of plan.targets) {
    const h = hosts.get(id)
    if (!h || h.state !== 'active') {
      problems.push({ reason: 'host_not_found', detail: id })
      continue
    }
    if (notAllowed.has(id)) problems.push({ reason: 'not_allowed', detail: h.name })
    if (!OPS_ENVIRONMENTS.includes(h.environment)) problems.push({ reason: 'environment_not_allowed', detail: h.name })
    if (!h.siteId) problems.push({ reason: 'no_access_settings', detail: h.name })
    else sites.add(h.siteId)
    if (!h.ready) problems.push({ reason: 'host_not_ready', detail: `${h.name}: ${h.blockers.join(', ')}` })
    else if (needsRoot(plan) && !h.canRoot) problems.push({ reason: 'no_root', detail: h.name })
    if (!h.factsAt || now.getTime() - h.factsAt.getTime() > OPS_FACTS_MAX_AGE_MINUTES * 60_000) problems.push({ reason: 'facts_stale', detail: h.name })
    for (const r of reboots) if ((!r.hosts || r.hosts.includes(id)) && h.tags.includes('no-auto-reboot')) problems.push({ reason: 'no_auto_reboot', stepId: r.id, detail: h.name })
    problems.push(...hostStepProblems(plan, h))
  }
  if (sites.size > 1) problems.push({ reason: 'several_sites' })
  // Production and shared hosts (and hosts a window names) run inside a maintenance window: one must exist (§8.3).
  const ws = await windowState(db, plan.targets.filter((id) => hosts.has(id)), now)
  for (const name of ws.missing) problems.push({ reason: 'no_change_window', detail: name })
  return { problems, hosts }
}

/**
 * The phase 3 rules that need the host: patient-data hosts (O15), the SSH port a firewall rule must keep open, the VM a
 * snapshot needs, and a dump before a compose upgrade of a stack with data (O10).
 */
export function hostStepProblems(plan: ServerPlanInput, h: HostInfo): PlanProblem[] {
  const out: PlanProblem[] = []
  const mine = plan.steps.filter((s) => stepHosts(s, plan.targets).includes(h.assetId))
  if (h.holdsPatientData) {
    // O15: verify only with health, C-ECHO and the archive's version; no command that reads or moves imaging data.
    for (const c of plan.verify) if (!(PATIENT_DATA_CHECKS as readonly string[]).includes(c.kind)) out.push({ reason: 'check_not_allowed_on_patient_data', detail: `${h.name}: ${c.kind}` })
    // No free command at all (security review of #214, M3): a denylist of commands that read imaging data or patient
    // records is never complete (psql on the archive's tables, any folder of the archive), and the output would reach
    // core, the assistant and the runner's log. The catalogue's steps cover the changes such a host gets.
    for (const s of mine) {
      if (s.kind === 'command') out.push({ reason: 'command_refused', stepId: s.id, detail: `${h.name}: no free command on a patient-data host (${patientDataCommandProblem(s.params.command) ?? 'only the catalogue steps'})` })
    }
  }
  for (const s of mine) {
    if (s.kind === 'firewall.ufw') for (const why of ufwRuleProblems(s.params.rules, h.port).slice(0, 3)) out.push({ reason: 'firewall_rule_not_allowed', stepId: s.id, detail: `${h.name}: ${why}` })
    if (s.kind === 'vm.snapshot' && !h.vm) out.push({ reason: 'no_vm_for_snapshot', stepId: s.id, detail: h.name })
    // O10 for pinned images, and for images an earlier compose.pull of the same file brought (re-review N3).
    if (s.kind === 'compose.up' && (Object.keys(s.params.images ?? {}).length || mine.slice(0, mine.indexOf(s)).some((e) => e.kind === 'compose.pull' && e.params.file === s.params.file))) out.push(...composeDataProblems(plan, s, h))
  }
  return out
}

/**
 * O10: before a compose upgrade of a stack with data, a `db.dump` of every data service of the stack (from the host's
 * containers facts) earlier in the plan, and a `vm.snapshot` when the host is a Proxmox VM.
 */
function composeDataProblems(plan: ServerPlanInput, s: Extract<ServerPlanInput['steps'][number], { kind: 'compose.up' }>, h: HostInfo): PlanProblem[] {
  const out: PlanProblem[] = []
  const earlier = plan.steps.slice(0, plan.steps.indexOf(s)).filter((e) => stepHosts(e, plan.targets).includes(h.assetId))
  const project = h.containers?.compose.find((c) => c.configFiles.split(',').map((f) => f.trim()).includes(s.params.file))
  if (!project) {
    out.push({ reason: 'compose_stack_not_in_facts', stepId: s.id, detail: `${h.name}: gather the containers facts of ${s.params.file} first` })
    return out
  }
  for (const svc of project.services.filter((x) => dataImage(x.image))) {
    if (!earlier.some((e) => e.kind === 'db.dump' && e.params.file === s.params.file && e.params.service === svc.service)) out.push({ reason: 'dump_before_upgrade', stepId: s.id, detail: `${h.name}: db.dump of ${svc.service} first` })
  }
  if (h.vm && !earlier.some((e) => e.kind === 'vm.snapshot')) out.push({ reason: 'snapshot_before_upgrade', stepId: s.id, detail: h.name })
  return out
}

const countsAsProduction = (targets: string[], hosts: Map<string, HostInfo>) => targets.filter((id) => hosts.get(id)?.production)

/** The plan as it is hashed, approved and sent: the input plus the batches, the risks and the approval rule. */
export function resolvePlan(planId: string, siteId: string, plan: ServerPlanInput, hosts: Map<string, HostInfo>, origin?: ResolvedPlan['origin']): ResolvedPlan {
  const ctx = plan.targets.map((id) => hosts.get(id)!).filter(Boolean)
  const risk = planRisk(plan, ctx)
  return ResolvedPlan.parse({
    planId,
    goal: plan.goal,
    goalTh: plan.goalTh,
    siteId,
    targets: plan.targets,
    batches: planBatches(plan.targets, plan.canary, (id) => clusterTag(hosts.get(id)?.tags ?? [])),
    pauseBetween: plan.pauseBetween,
    steps: plan.steps,
    verify: plan.verify,
    expectedDowntime: plan.expectedDowntime,
    notes: plan.notes,
    unsure: plan.unsure,
    risk: risk.risk,
    stepRisks: risk.steps,
    rule: risk.rule,
    requesterMayApprove: risk.requesterMayApprove,
    ownerNeededFor: risk.ownerNeededFor,
    ownerOrAdminNeededFor: risk.ownerOrAdminNeededFor,
    blastRadiusAck: risk.blastRadiusAck,
    ...(plan.stopOn ? { stopOn: plan.stopOn } : {}),
    ...(plan.batchMinutes ? { batchMinutes: plan.batchMinutes } : {}),
    ...(origin ? { origin, production: countsAsProduction(plan.targets, hosts) } : {}),
    ...(plan.steps.some((s) => s.kind === 'vm.snapshot')
      ? { vms: Object.fromEntries(plan.targets.flatMap((id) => (hosts.get(id)?.vm ? [[id, hosts.get(id)!.vm!]] : []))) }
      : {}),
  })
}

const RULE_RANK = { confirm: 0, one: 1, two: 2 } as const

/** The plan's own input again (for a recheck, and to recompute its risk against the hosts as they are now). */
const inputOf = (plan: ResolvedPlan): ServerPlanInput => ({
  goal: plan.goal,
  goalTh: plan.goalTh,
  targets: plan.targets,
  canary: plan.batches[0]?.[0],
  pauseBetween: plan.pauseBetween,
  steps: plan.steps,
  verify: plan.verify,
  expectedDowntime: plan.expectedDowntime,
  notes: plan.notes,
  unsure: plan.unsure,
  ...(plan.stopOn ? { stopOn: plan.stopOn } : {}),
  ...(plan.batchMinutes ? { batchMinutes: plan.batchMinutes } : {}),
})

/**
 * Why an approved plan may no longer run on its hosts as they are now (security review of #210, M2), or null: a host
 * moved to production or became shared, retired, a reboot host tagged `no-auto-reboot`, or the rule the plan would
 * need now is stricter than the one it was approved under (patient data, high criticality, a first run…). Checked
 * when the run starts, when it continues, and when each batch is handed to a runner.
 */
export async function planContextProblem(db: Conn, p: PlanRow): Promise<string | null> {
  const [who] = p.requestedBy ? await db.select().from(people).where(eq(people.id, p.requestedBy)) : []
  if (!who) return 'requester_gone'
  const hosts = await hostInfo(db, meFromPerson(who), p.plan.targets)
  for (const id of p.plan.targets) {
    const h = hosts.get(id)
    if (!h || h.state !== 'active') return 'host_not_found'
    if (!OPS_ENVIRONMENTS.includes(h.environment)) return 'environment_not_allowed'
    if (p.plan.steps.some((s) => s.kind === 'reboot' && (!s.hosts || s.hosts.includes(id))) && h.tags.includes('no-auto-reboot')) return 'no_auto_reboot'
  }
  if ((await windowState(db, p.plan.targets, new Date())).missing.length) return 'no_change_window'
  const production = countsAsProduction(p.plan.targets, hosts)
  if (p.plan.origin?.kind === 'look') {
    if (!(await proposingOn(db))) return 'proposing_off'
    if (await patientDataBlock(db, p.plan.targets)) return 'patient_data_server'
    if (production.some((id) => !p.plan.production?.includes(id))) return 'production_now'
    // Also a run that waited: for a window, or for a runner that was away.
    if (p.expiresAt && p.expiresAt <= new Date()) return 'plan_expired'
  }
  // What production refuses, for a server that became production after the plan was made, or a plan from before 1.128.0.
  if (planProblems({ ...inputOf(p.plan), origin: p.plan.origin, production }).some((x) => x.reason === 'sign_in_log_on_production' || x.reason === 'journal_too_young_on_production')) return 'production_logs'
  // The first-run rule looks at runs before this plan only: this run's own canary must not raise the rest.
  const ctx = p.plan.targets.map((id) => ({ ...hosts.get(id)!, firstRun: p.plan.stepRisks.some((r) => r.reasons.includes('first_run')) ? true : hosts.get(id)!.firstRun }))
  const now = planRisk(inputOf(p.plan), ctx)
  if (RULE_RANK[now.rule] > RULE_RANK[p.plan.rule]) return 'risk_raised'
  if (now.ownerNeededFor.some((id) => !p.plan.ownerNeededFor.includes(id))) return 'risk_raised'
  if (now.ownerOrAdminNeededFor.some((id) => !(p.plan.ownerOrAdminNeededFor ?? []).includes(id))) return 'risk_raised'
  const approvals = await approvalsOf(db, p.id)
  if (await aloneVoid(db, approvals)) return 'approved_alone_void'
  if (approvals.some((a) => a.alone) && (await neverAlone(db, meFromPerson(who), p.plan))) return 'two_people_always'
  if (p.plan.requesterMayApprove && !now.requesterMayApprove && p.plan.rule === 'one') {
    // Approved by the requester on dev only: still all dev?
    if (approvals.some((a) => a.decision === 'approve' && a.personId === p.requestedBy)) return 'risk_raised'
  }
  return null
}

/** The second AI's answer comes within this time, or the check counts as not run. */
const SECOND_CHECK_MS = 5 * 60_000
export const secondCheckNow = (p: Pick<PlanRow, 'secondCheck' | 'createdAt'>, now: Date): SecondCheck | null => (p.secondCheck?.state === 'running' && now.getTime() - p.createdAt.getTime() > SECOND_CHECK_MS ? { state: 'not_run', steps: [] } : p.secondCheck)

/**
 * `twoPeopleAlways`, with the servers as they are now too: moved to production or shared, marked as holding patient data
 * since the plan was made, carrying a marked asset, or their mark taken off lately (`patientDataBlock`).
 */
export async function neverAlone(db: Conn, me: Me, plan: ResolvedPlan): Promise<NeverAlone | null> {
  const { liftedAt: _, ...patient } = (await patientDataBlock(db, plan.targets)) ?? { reason: null }
  if (patient.reason) return patient as NeverAlone
  const now = planRisk(inputOf(plan), [...(await hostInfo(db, me, plan.targets)).values()])
  const reason = twoPeopleAlways(plan) ?? twoPeopleAlways({ steps: plan.steps, ownerNeededFor: now.ownerNeededFor, stepRisks: now.steps })
  return reason && { reason, asset: null, path: [], until: null }
}

/**
 * Was the plan approved alone, and does that no longer count: the "one admin" setting was turned off since (turning it on
 * again does not bring it back), or the person is no longer an admin or their account is off (1.126.0)? Looked at with
 * the hosts: at the start, on continuing and for every batch.
 */
export async function aloneVoid(db: Conn, approvals: Pick<Approval, 'alone' | 'personId' | 'createdAt'>[]): Promise<boolean> {
  const a = approvals.find((x) => x.alone)
  if (!a) return false
  const [who] = await db.select({ isAdmin: people.isAdmin, off: people.accountDisabledAt }).from(people).where(eq(people.id, a.personId))
  const since = await oneAdminSince(db)
  return !who?.isAdmin || !!who.off || !since || a.createdAt < since
}

/** One plan at a time per host (M3): proposals and starts on the same hosts wait for each other. */
async function lockHosts(ctx: WorkCtx, ids: string[]): Promise<void> {
  for (const id of [...ids].sort()) await ctx.tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`infra-ops:${id}`}))`)
}

// ---------------------------------------------------------------------------------------------------------------
// Propose (and the dry run it starts)
// ---------------------------------------------------------------------------------------------------------------

/** The sentences of a plan without characters that show nothing or turn the reading direction (1.128.0, M6). */
function plainProse(p: ServerPlanInput): ServerPlanInput {
  const t = withoutHidden
  return {
    ...p,
    goal: t(p.goal),
    goalTh: t(p.goalTh),
    notes: t(p.notes),
    expectedDowntime: { perHost: t(p.expectedDowntime.perHost), total: t(p.expectedDowntime.total) },
    steps: p.steps.map((s) => ({ ...s, title: t(s.title), titleTh: t(s.titleTh), why: t(s.why), ...(s.raiseReason ? { raiseReason: t(s.raiseReason) } : {}), ...(s.claim ? { claim: { ...s.claim, effect: t(s.claim.effect), effectTh: t(s.claim.effectTh) } } : {}) })),
  }
}

/**
 * A new plan (§7.1 step 3): checked, resolved and hashed, then its dry run is queued on the site's infra runner.
 * Returns the plan id. 422 `plan_refused` with the problems otherwise.
 */
export async function proposePlan(ctx: WorkCtx, me: Me, raw: unknown, opts: { conversationId?: string | null; now?: Date; origin?: ResolvedPlan['origin']; secondCheck?: SecondCheck | null } = {}): Promise<string> {
  if (!me.isStaff) throw forbidden()
  const parsed = ServerPlanInput.safeParse(raw)
  if (!parsed.success) throw refused('bad_plan', parsed.error.issues.slice(0, 10).map((i) => ({ reason: 'schema', detail: `${i.path.join('.')}: ${i.message}`.slice(0, 200) })))
  // `origin` comes from Yoda's own code only: what a caller wrote into the plan itself is gone with the parse.
  const plan = plainProse(parsed.data)
  const { problems, hosts } = await planRefusals(ctx.tx, me, { ...plan, origin: opts.origin }, opts.now)
  if (problems.length) throw refused(problems[0]!.reason, problems)
  await lockHosts(ctx, plan.targets)
  await expireDueOn(ctx, plan.targets)
  const busy = await busyHosts(ctx.tx, plan.targets)
  if (busy.length) throw refused('host_busy', busy.map((id) => ({ reason: 'host_busy', detail: hosts.get(id)?.name ?? id })))
  const id = randomUUID()
  const siteId = hosts.get(plan.targets[0]!)!.siteId!
  const resolved = resolvePlan(id, siteId, plan, hosts, opts.origin)
  // §8.2: a plan may let some hosts fail and go on, but never a high-risk one.
  if (resolved.risk === 'high' && typeof resolved.stopOn === 'object') throw refused('max_fail_not_for_high', [{ reason: 'max_fail_not_for_high' }])
  const planHash = planHashOf(resolved)
  await ctx.tx.insert(serverPlans).values({ id, siteId, requestedBy: me.id, conversationId: opts.conversationId ?? null, status: 'checking', plan: resolved, planHash, risk: resolved.risk, assetIds: plan.targets, secondCheck: opts.secondCheck ?? null })
  const [job] = await ctx.tx
    .insert(infraSshJobs)
    .values({ kind: 'ops_check', siteId, requestedBy: me.id, assetIds: plan.targets, payload: { planId: id }, conversationId: opts.conversationId ?? null })
    .returning({ id: infraSshJobs.id })
  await ctx.tx.update(serverPlans).set({ dryRunJobId: job!.id }).where(eq(serverPlans.id, id))
  await opsAudit(ctx.tx, {
    actorId: me.id,
    actorKind: 'person',
    siteId,
    jobId: job!.id,
    action: 'infra.ops.plan.proposed',
    summary: `เสนอแผน "${resolved.goalTh.slice(0, 120)}" ${plan.targets.length} เครื่อง ${resolved.steps.length} ขั้นตอน ความเสี่ยง ${resolved.risk}`,
    payload: { planId: id, planHash, risk: resolved.risk, rule: resolved.rule, steps: resolved.steps.map((s) => s.kind), assetIds: plan.targets },
  })
  await notifySharedHosts(ctx, me, id, resolved, hosts)
  return id
}

/**
 * §8.1: a plan that touches a shared host is told to the PMs of every project with an asset on it (they may not
 * approve because of it; they learn of it before it runs).
 */
async function notifySharedHosts(ctx: WorkCtx, me: Me, planId: string, plan: ResolvedPlan, hosts: Map<string, HostInfo>): Promise<void> {
  const shared = plan.targets.filter((id) => hosts.get(id)?.shared)
  if (!shared.length) return
  const pms = await ctx.tx
    .selectDistinct({ personId: projectMembers.personId })
    .from(infraAssetProjects)
    .innerJoin(projectMembers, eq(projectMembers.projectId, infraAssetProjects.projectId))
    .where(and(inArray(infraAssetProjects.assetId, shared), sql`'PM' = any(${projectMembers.roles})`))
  const names = shared.map((id) => hosts.get(id)!.name).join(', ')
  for (const { personId } of pms) {
    if (personId === me.id) continue
    await notify(ctx, {
      personId,
      kind: 'infra_alert',
      title: 'แผนงานบนเครื่องที่ใช้ร่วมกัน',
      body: `มีแผน "${plan.goalTh.slice(0, 120)}" บนเครื่องที่ใช้ร่วมกัน (${names.slice(0, 200)}) ความเสี่ยง ${plan.risk} รอการอนุมัติและช่วงเวลาบำรุงรักษา`,
      link: `/infra/ops/plans/${planId}`,
      dedupeKey: `infra-ops-shared:${planId}`,
    })
  }
}

/**
 * Hosts with an open plan: being checked, waiting for approval, approved, or running (one plan at a time per host,
 * security review of #210 M3: two plans dry-run against the same state must not both run).
 */
export async function busyHosts(db: Conn, ids: string[], except?: string): Promise<string[]> {
  const live = await db
    .select({ id: serverPlans.id, assetIds: serverPlans.assetIds, status: serverPlans.status, expiresAt: serverPlans.expiresAt })
    .from(serverPlans)
    .where(inArray(serverPlans.status, ['checking', 'awaiting_approval', 'approved', 'running']))
  // A plan past its validity holds no host, even before someone opens it and it is marked expired (re-review, N4).
  const now = Date.now()
  const open = live.filter((l) => l.id !== except && !((l.status === 'awaiting_approval' || l.status === 'approved') && l.expiresAt && l.expiresAt.getTime() <= now))
  const taken = new Set(open.flatMap((l) => l.assetIds))
  return ids.filter((i) => taken.has(i))
}

/** A plan whose dry run failed (or expired): the same plan checked again, as a new plan the requester asks for. */
export async function recheckPlan(ctx: WorkCtx, me: Me, planId: string): Promise<string> {
  const [p] = await ctx.tx.select().from(serverPlans).where(eq(serverPlans.id, planId)).for('update')
  if (!p) throw notFound()
  if (p.requestedBy !== me.id && !me.isAdmin) throw forbidden()
  if (!['check_failed', 'expired', 'rejected'].includes(p.status)) throw invalidState('plan_not_recheckable')
  const input = inputOf(p.plan)
  await ctx.tx.update(serverPlans).set({ status: p.status === 'rejected' ? 'rejected' : 'cancelled', updatedAt: new Date() }).where(eq(serverPlans.id, planId))
  if (p.plan.origin?.kind === 'look' && !(await proposingOn(ctx.tx))) throw refused('proposing_off')
  // An answer still on its way goes to the old plan, so the new one does not wait for it.
  const secondCheck: SecondCheck | null = p.secondCheck?.state === 'running' ? { state: 'not_run', steps: [] } : p.secondCheck
  const next = await proposePlan(ctx, me, input, { conversationId: p.conversationId, origin: p.plan.origin, secondCheck })
  await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', siteId: p.siteId, action: 'infra.ops.plan.rechecked', summary: `ลองรันแผน "${p.plan.goalTh.slice(0, 100)}" ใหม่ แผนเดิมปิดแล้ว`, payload: { planId, newPlanId: next, oldStatus: p.status } })
  return next
}

// ---------------------------------------------------------------------------------------------------------------
// Approvals (§9, O4, O7)
// ---------------------------------------------------------------------------------------------------------------

type Approval = typeof serverPlanApprovals.$inferSelect

/** What qualifies `me` to approve this plan: roles on every target (`OWNER:<id>` per host they own), or admin. */
export async function approverRoles(db: Conn, me: Me, plan: ResolvedPlan): Promise<{ roles: string[]; medium: boolean; high: boolean }> {
  if (!me.isStaff) return { roles: [], medium: false, high: false }
  const per = await rolesOn(db, me, plan.targets)
  const roles = new Set<string>()
  if (me.isAdmin) roles.add('admin')
  // Shared hosts (phase 3): the department's infra operators operate them, so they approve for them too.
  const operator = await isInfraOperator(db, me.id)
  let medium = true
  let high = true
  for (const id of plan.targets) {
    const r = per.get(id)?.owns ?? new Set<string>()
    const forShared = operator && !!per.get(id)?.shared
    for (const x of r) if (['DEV', 'OPS', 'PM'].includes(x)) roles.add(x)
    if (r.has('OWNER')) roles.add(`OWNER:${id}`)
    if (forShared) roles.add('infra_operator')
    if (!me.isAdmin && !forShared && !['DEV', 'OPS', 'PM', 'OWNER'].some((x) => r.has(x))) medium = false
    if (!me.isAdmin && !forShared && !['OPS', 'PM', 'OWNER'].some((x) => r.has(x))) high = false
  }
  return { roles: [...roles].sort(), medium, high }
}

/** Who the plan still waits for (empty: approved). Only approvals of the current plan and dry-run hashes count. */
export function waitingFor(p: Pick<PlanRow, 'plan' | 'planHash' | 'dryRunHash' | 'requestedBy'>, approvals: (Pick<Approval, 'personId' | 'decision' | 'planHash' | 'dryRunHash' | 'roles'> & { alone?: boolean })[]): string[] {
  const valid = approvals.filter((a) => a.planHash === p.planHash && a.dryRunHash === p.dryRunHash)
  if (valid.some((a) => a.decision === 'reject')) return ['rejected']
  const { plan } = p
  if (plan.rule === 'confirm') return valid.some((a) => a.decision === 'confirm' && a.personId === p.requestedBy) ? [] : ['requester_confirm']
  const approvers = valid.filter((a) => a.decision === 'approve')
  // The admin who asked approved it alone (1.126.0): nobody else is waited for, except where two people always decide.
  if (approvers.some((a) => a.alone && a.personId === p.requestedBy) && !twoPeopleAlways(plan)) return []
  const people = [...new Set(approvers.map((a) => a.personId))]
  const out: string[] = []
  const need = plan.rule === 'two' ? 2 : 1
  if (people.length < need) out.push(`approvers:${need - people.length}`)
  if (plan.rule === 'two') {
    // An OPS or PM of the project (or an admin) among the two (§9).
    if (!approvers.some((a) => a.roles.some((r) => r === 'OPS' || r === 'PM' || r === 'admin' || r === 'infra_operator'))) out.push('ops_or_pm')
    // Patient-data hosts: their own owner, never an admin instead (O15).
    for (const id of plan.ownerNeededFor) if (!approvers.some((a) => a.roles.includes(`OWNER:${id}`))) out.push(`owner:${id}`)
    // High-criticality hosts: one of their owners, or an admin (§9; review of #210, M6).
    for (const id of plan.ownerOrAdminNeededFor ?? []) if (!approvers.some((a) => a.roles.includes(`OWNER:${id}`) || a.roles.includes('admin'))) out.push(`owner_or_admin:${id}`)
  }
  return out
}

export async function approvalsOf(db: Conn, planId: string): Promise<Approval[]> {
  return db.select().from(serverPlanApprovals).where(eq(serverPlanApprovals.planId, planId)).orderBy(serverPlanApprovals.id)
}

/**
 * Marks a plan expired when it is due, in its own transaction (the routes call it first), so the expiry and its audit
 * row stay even though the approval or start that found it then fails (security review of #210, L6).
 */
export async function expireDuePlan(ctx: WorkCtx, planId: string, now = new Date()): Promise<void> {
  const [p] = await ctx.tx.select().from(serverPlans).where(eq(serverPlans.id, planId)).for('update')
  if (p) await expireIfDue(ctx, p, now)
}

/** Marks the due plans on these hosts expired (audited), so the hosts are free for a new plan (re-review, N4). */
async function expireDueOn(ctx: WorkCtx, assetIds: string[], now = new Date()): Promise<void> {
  const due = await ctx.tx
    .select()
    .from(serverPlans)
    .where(and(inArray(serverPlans.status, ['awaiting_approval', 'approved']), lte(serverPlans.expiresAt, now), arrayOverlaps(serverPlans.assetIds, assetIds)))
    .for('update')
  for (const p of due) await expireIfDue(ctx, p, now)
}

/** A plan past its validity is expired (approvals and the start must come within 24 hours of the dry run). */
async function expireIfDue(ctx: WorkCtx, p: PlanRow, now: Date): Promise<PlanRow> {
  if ((p.status === 'awaiting_approval' || p.status === 'approved') && p.expiresAt && p.expiresAt <= now) {
    await ctx.tx.update(serverPlans).set({ status: 'expired', updatedAt: now }).where(eq(serverPlans.id, p.id))
    await opsAudit(ctx.tx, { actorId: null, actorKind: 'system', siteId: p.siteId, action: 'infra.ops.plan.expired', summary: `แผนหมดอายุ (ใช้ได้ถึง ${p.expiresAt.toISOString()})`, payload: { planId: p.id } })
    return { ...p, status: 'expired' }
  }
  return p
}

/** The digest of the plan's dry-run log rows, as the plan page lists them (`runLog`, at most 2000 rows). */
export async function dryRunLogDigestOf(db: Conn, p: Pick<PlanRow, 'dryRunJobId'>): Promise<string> {
  const rows = p.dryRunJobId
    ? await db
        .select({ seq: serverRunSteps.id, assetId: serverRunSteps.assetId, stepId: serverRunSteps.stepId, phase: sql<DigestRow['phase']>`${serverRunSteps.phase}`, status: sql<DigestRow['status']>`${serverRunSteps.status}`, command: serverRunSteps.command, output: serverRunSteps.output, diff: serverRunSteps.diff, note: serverRunSteps.note, expect: serverRunSteps.expect })
        .from(serverRunSteps)
        .where(eq(serverRunSteps.jobId, p.dryRunJobId))
        .orderBy(serverRunSteps.id)
        .limit(2000)
    : []
  return dryRunLogDigest(rows)
}

/**
 * Confirm (low: the requester's one click), approve (medium: one approver; high: two, neither the requester) or the
 * requester's own approval on dev (O7). The person must send the plan and dry-run hashes they saw (409 otherwise).
 *
 * With `input.alone` (1.126.0, the "one admin" setting) an admin approves the plan they asked for without anyone else.
 * `page` says the call comes from a person signed in to the page, and whether they signed in just now: only the HTTP
 * route passes it, so no assistant, chat channel, runner or job can approve alone.
 */
export async function approvePlan(ctx: WorkCtx, me: Me, planId: string, input: Omit<ApprovePlanInput, 'serials'> & { serials?: string[] }, now = new Date(), page: { recentSignIn: boolean } | null = null): Promise<{ status: string; waitingFor: string[] }> {
  const [row] = await ctx.tx.select().from(serverPlans).where(eq(serverPlans.id, planId)).for('update')
  if (!row || !me.isStaff) throw notFound()
  const p = await expireIfDue(ctx, row, now)
  if (p.status !== 'awaiting_approval') throw invalidState(p.status === 'expired' ? 'plan_expired' : 'plan_not_awaiting_approval')
  if (input.planHash !== p.planHash || input.dryRunHash !== p.dryRunHash) throw new HttpError(409, { error: 'conflict', reason: 'plan_changed' })
  // The page the approval came from loaded the whole dry-run log (re-review of #210, N6).
  if (input.logDigest !== (await dryRunLogDigestOf(ctx.tx, p))) throw new HttpError(409, { error: 'conflict', reason: 'log_not_seen' })
  if (p.plan.origin?.kind === 'look' && !(await proposingOn(ctx.tx))) throw invalidState('proposing_off')
  // What the second AI finds must be on the page before anybody decides; a doubt, or no answer, never blocks (review of #296, S4).
  if (secondCheckNow(p, now)?.state === 'running') throw invalidState('second_check_running')
  const approvals = await approvalsOf(ctx.tx, planId)
  const { plan } = p
  const requester = p.requestedBy === me.id
  let decision: 'confirm' | 'approve'
  let roles: string[]
  let alone: string | null = null
  if (plan.rule === 'confirm') {
    if (input.alone) throw new HttpError(422, { error: 'bad_request', reason: 'alone_not_needed' })
    if (!requester) throw new HttpError(403, { error: 'forbidden', reason: 'requester_confirms' })
    if ((await cannotOperate(ctx.tx, me, plan.targets)).length) throw forbidden()
    decision = 'confirm'
    roles = ['requester']
  } else {
    const q = await approverRoles(ctx.tx, me, plan)
    const own = plan.rule === 'one' && plan.requesterMayApprove
    if (input.alone && (!requester || own)) throw new HttpError(422, { error: 'bad_request', reason: 'alone_not_needed' })
    if (requester && !own) {
      if (!input.alone || !me.isAdmin || !(await oneAdminApproval(ctx.tx, true))) throw new HttpError(403, { error: 'forbidden', reason: 'requester_may_not_approve' })
      if (await neverAlone(ctx.tx, me, plan)) throw new HttpError(403, { error: 'forbidden', reason: 'two_people_always' })
      if (!page) throw new HttpError(403, { error: 'forbidden', reason: 'page_only' })
      if (input.alone.reason.trim().length < OPS_REASON_MIN) throw new HttpError(422, { error: 'bad_request', reason: 'alone_reason_required' })
      // What a dry run or a list cannot vouch for: each step read word for word and ticked (security review of #294, S3).
      const read = input.alone.read
      if (aloneChecks(plan.steps).some((c) => !read.includes(c.stepId))) throw new HttpError(422, { error: 'bad_request', reason: 'alone_steps_not_read' })
      if (!page.recentSignIn) throw new HttpError(401, { error: 'reauth_required' })
      alone = input.alone.reason.trim()
    }
    if (plan.rule === 'one' ? !q.medium : !q.high) throw new HttpError(403, { error: 'forbidden', reason: 'not_an_approver' })
    if (approvals.some((a) => a.personId === me.id && a.decision === 'approve' && a.planHash === p.planHash && a.dryRunHash === p.dryRunHash)) throw invalidState('already_approved')
    // Not someone whose sign-in an administrator set within 7 days (1.105.0 re-review R4): with the requester's or
    // another approver's, it could be one person's. (The requester's own dev approval is one person's anyway.) The
    // admin approving alone too: whoever set their sign-in could be signing in as them.
    if ((!requester || alone) && (await credentialCooling(ctx.tx, me.id))) throw new HttpError(403, { error: 'forbidden', reason: 'credential_cooling' })
    // A one-approver plan is the requester and the approver: not when the approver set the requester's sign-in within
    // 7 days (re-review 2, N2), or the two could be one person.
    if (plan.rule === 'one' && !requester && p.requestedBy && (await credentialSetBy(ctx.tx, p.requestedBy, me.id))) throw new HttpError(403, { error: 'forbidden', reason: 'credential_set_by_you' })
    if (plan.blastRadiusAck && !input.blastRadiusAck) throw new HttpError(422, { error: 'bad_request', reason: 'blast_radius_ack_required' })
    // §7.3: formatting a disk needs each approver to type its serial (compared, never shown back).
    const serials = plan.steps.flatMap((s) => (s.kind === 'storage.format' ? [s.params.serial] : []))
    if (serials.length && [...new Set(input.serials ?? [])].sort().join('\n') !== [...new Set(serials)].sort().join('\n')) throw new HttpError(422, { error: 'bad_request', reason: 'serials_mismatch' })
    decision = 'approve'
    roles = requester ? [...q.roles, 'requester'] : q.roles
  }
  const [a] = await ctx.tx
    .insert(serverPlanApprovals)
    .values({ planId, personId: me.id, decision, planHash: p.planHash, dryRunHash: p.dryRunHash, roles, blastRadiusAck: input.blastRadiusAck, ...(alone ? { alone: true, reason: alone, createdAt: sql`clock_timestamp()` } : {}) })
    .returning()
  const waiting = waitingFor(p, [...approvals, a!])
  const status = waiting.length ? 'awaiting_approval' : 'approved'
  if (status === 'approved') await ctx.tx.update(serverPlans).set({ status, updatedAt: now }).where(eq(serverPlans.id, planId))
  await opsAudit(ctx.tx, {
    actorId: me.id,
    actorKind: 'person',
    siteId: p.siteId,
    action: decision === 'confirm' ? 'infra.ops.plan.confirmed' : 'infra.ops.plan.approved',
    summary: `${decision === 'confirm' ? 'ยืนยัน' : alone ? 'อนุมัติคนเดียว (ไม่มีคนอื่นตรวจ) ' : 'อนุมัติ'}แผน "${plan.goalTh.slice(0, 100)}" (${roles.join(', ')})${waiting.length ? ` ยังรอ ${waiting.join(', ')}` : ' ครบแล้ว'}${alone ? `: ${alone.slice(0, 200)}` : ''}`,
    payload: { planId, planHash: p.planHash, dryRunHash: p.dryRunHash, roles, blastRadiusAck: input.blastRadiusAck, ...(alone ? { approvedAlone: true, reason: alone, stepsRead: aloneChecks(plan.steps).map((c) => c.stepId) } : {}) },
  })
  // Every admin hears of each one, the approver too (security review of #294, S2).
  if (alone) {
    const names = (await ctx.tx.select({ name: infraAssets.name }).from(infraAssets).where(inArray(infraAssets.id, plan.targets))).map((a) => a.name)
    await tellAdmins(ctx, {
      title: 'มีแผนงานบนเครื่องที่อนุมัติคนเดียว',
      body: `${me.displayName} ขอและอนุมัติแผน "${plan.goalTh.slice(0, 120)}" เอง ไม่มีคนอื่นตรวจ (${names.join(', ').slice(0, 200)}) เหตุผล: ${alone.slice(0, 300)} หากไม่ถูกต้อง ให้กดหยุดการรัน แล้วปิดการตั้งค่านี้`,
      link: `/infra/ops/plans/${planId}`,
    })
  }
  return { status, waitingFor: waiting }
}

/** Reject (an approver) or withdraw (the requester): the plan ends; a new plan starts over. */
export async function rejectPlan(ctx: WorkCtx, me: Me, planId: string, reason: string): Promise<void> {
  const [p] = await ctx.tx.select().from(serverPlans).where(eq(serverPlans.id, planId)).for('update')
  if (!p || !me.isStaff) throw notFound()
  if (!['checking', 'check_failed', 'awaiting_approval', 'approved'].includes(p.status)) throw invalidState('plan_not_open')
  const requester = p.requestedBy === me.id
  if (!requester) {
    const q = await approverRoles(ctx.tx, me, p.plan)
    if (!q.medium) throw new HttpError(403, { error: 'forbidden', reason: 'not_an_approver' })
  }
  await ctx.tx.insert(serverPlanApprovals).values({ planId, personId: me.id, decision: 'reject', planHash: p.planHash, dryRunHash: p.dryRunHash, roles: requester ? ['requester'] : [], reason: reason.slice(0, 1000) })
  await ctx.tx.update(serverPlans).set({ status: 'rejected', updatedAt: new Date() }).where(eq(serverPlans.id, planId))
  if (p.status === 'checking' && p.dryRunJobId) await ctx.tx.update(infraSshJobs).set({ status: 'cancelled', error: 'plan_rejected', finishedAt: new Date() }).where(and(eq(infraSshJobs.id, p.dryRunJobId), inArray(infraSshJobs.status, ['queued', 'running'])))
  await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', siteId: p.siteId, action: 'infra.ops.plan.rejected', summary: `${requester ? 'ถอน' : 'ไม่อนุมัติ'}แผน "${p.plan.goalTh.slice(0, 100)}": ${reason.slice(0, 200)}`, payload: { planId } })
}

// ---------------------------------------------------------------------------------------------------------------
// Runs (§8.2): canary, then batches; stop on first failure; pause, continue, stop
// ---------------------------------------------------------------------------------------------------------------

/** May `me` start a plan outside its window (§8.3): an admin, or a PM of a project that owns every target. */
export async function mayStartUrgent(db: Conn, me: Me, targets: string[]): Promise<boolean> {
  if (!me.isStaff) return false
  if (me.isAdmin) return true
  const per = await rolesOn(db, me, targets)
  return targets.every((id) => per.get(id)?.owns.has('PM'))
}

/**
 * Start an approved plan: the requester, an approver or an admin. Queues the canary batch, or (phase 3) waits for the
 * hosts' maintenance window: the run is queued with `not_before` and starts when the window opens. `urgent` starts it
 * now, outside the window (a PM of the hosts' projects or an admin, with a reason; audited).
 */
export async function startRun(ctx: WorkCtx, me: Me, planId: string, input: StartPlanInput = {}, now = new Date()): Promise<string> {
  const [row] = await ctx.tx.select().from(serverPlans).where(eq(serverPlans.id, planId)).for('update')
  if (!row || !me.isStaff) throw notFound()
  const p = await expireIfDue(ctx, row, now)
  if (p.status !== 'approved') throw invalidState(p.status === 'expired' ? 'plan_expired' : 'plan_not_approved')
  const approvals = await approvalsOf(ctx.tx, planId)
  // Defence in depth: the approvals must still cover this exact plan and dry run.
  if (waitingFor(p, approvals).length || planHashOf(p.plan) !== p.planHash) throw invalidState('plan_not_approved')
  const approver = approvals.some((a) => a.personId === me.id && a.decision !== 'reject')
  if (p.requestedBy !== me.id && !approver && !me.isAdmin) throw forbidden()
  if ((await cannotOperate(ctx.tx, me, p.plan.targets)).length && !approver) throw forbidden()
  await lockHosts(ctx, p.plan.targets)
  if ((await busyHosts(ctx.tx, p.plan.targets, p.id)).length) throw invalidState('host_busy')
  const changed = await planContextProblem(ctx.tx, p)
  if (changed) throw new HttpError(409, { error: 'conflict', reason: 'plan_context_changed', problems: [{ reason: changed }] })
  const urgent = input.urgent?.reason?.trim()
  if (urgent && !(await mayStartUrgent(ctx.tx, me, p.plan.targets))) throw new HttpError(403, { error: 'forbidden', reason: 'urgent_pm_only' })
  const when = urgent ? ({ wait: false } as const) : await batchStart(ctx.tx, p.plan, now)
  if (when.wait && !when.until) throw invalidState('no_window_ahead')
  // A run that waits for its window starts before the plan's validity ends (the dry run stays recent enough).
  if (when.wait && p.expiresAt && when.until! >= p.expiresAt) throw invalidState('window_after_expiry')
  const [run] = await ctx.tx
    .insert(serverRuns)
    .values({ planId, status: when.wait ? 'queued' : 'running', startedBy: me.id, batchIndex: 0, batchCount: p.plan.batches.length, notBefore: when.wait ? when.until : null, urgentBy: urgent ? me.id : null, urgentReason: urgent ?? null })
    .returning()
  await ctx.tx.insert(serverRunHosts).values(p.plan.batches.flatMap((b, i) => b.map((assetId) => ({ runId: run!.id, assetId, batch: i, canary: i === 0 }))))
  await ctx.tx.update(serverPlans).set({ status: 'running', updatedAt: now }).where(eq(serverPlans.id, planId))
  if (urgent) {
    await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', siteId: p.siteId, action: 'infra.ops.urgent', summary: `เริ่มนอกช่วงเวลาบำรุงรักษา (เร่งด่วน): ${urgent.slice(0, 200)}`, payload: { planId, runId: run!.id, reason: urgent } })
  }
  if (when.wait) {
    await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', siteId: p.siteId, action: 'infra.ops.run.scheduled', summary: `รอช่วงเวลาบำรุงรักษา เริ่ม ${when.until!.toISOString()}${when.why === 'window_closing' ? ' (ช่วงนี้เหลือเวลาไม่พอ)' : ''}`, payload: { planId, runId: run!.id, notBefore: when.until!.toISOString(), why: when.why } })
  } else await queueBatch(ctx, p, run!, 0)
  const alone = approvals.some((a) => a.alone)
  await opsAudit(ctx.tx, {
    actorId: me.id,
    actorKind: 'person',
    siteId: p.siteId,
    action: 'infra.ops.run.started',
    summary: `เริ่มรันแผน "${p.plan.goalTh.slice(0, 100)}" ${p.plan.targets.length} เครื่อง ${p.plan.batches.length} ชุด${alone ? ' (อนุมัติคนเดียว)' : ''}`,
    payload: { planId, runId: run!.id, planHash: p.planHash, ...(alone ? { approvedAlone: true } : {}) },
  })
  return run!.id
}

async function queueBatch(ctx: WorkCtx, p: PlanRow, run: RunRow, batch: number): Promise<void> {
  const assetIds = p.plan.batches[batch] ?? []
  const [job] = await ctx.tx
    .insert(infraSshJobs)
    .values({ kind: 'ops_run', siteId: p.siteId, requestedBy: p.requestedBy, assetIds, payload: { planId: p.id, runId: run.id, batch }, conversationId: p.conversationId })
    .returning({ id: infraSshJobs.id })
  await ctx.tx.update(serverRuns).set({ batchIndex: batch, jobId: job!.id, status: 'running', notBefore: null }).where(eq(serverRuns.id, run.id))
  await opsAudit(ctx.tx, { actorId: ctx.actorId, actorKind: ctx.actorKind === 'person' ? 'person' : 'system', siteId: p.siteId, jobId: job!.id, action: 'infra.ops.run.batch', summary: `ชุดที่ ${batch + 1}/${p.plan.batches.length}${batch === 0 ? ' (นำร่อง)' : ''}: ${assetIds.length} เครื่อง`, payload: { runId: run.id, batch, assetIds } })
}

/**
 * The next batch, or a wait for the window (§8.3): outside the hosts' window, or with less than the plan's batch time
 * left in it (`window_closing`), the run is queued until the window opens again (`startDueRuns`). Urgent runs go on.
 */
async function nextBatch(ctx: WorkCtx, p: PlanRow, run: RunRow, batch: number, now = new Date()): Promise<void> {
  const when = run.urgentReason ? ({ wait: false } as const) : await batchStart(ctx.tx, p.plan, now)
  if (!when.wait) return queueBatch(ctx, p, run, batch)
  if (!when.until) return finishRun(ctx, run, p, 'stopped', 'no_window_ahead')
  await ctx.tx.update(serverRuns).set({ status: 'queued', batchIndex: batch, jobId: null, notBefore: when.until }).where(eq(serverRuns.id, run.id))
  await opsAudit(ctx.tx, { actorId: null, actorKind: 'system', siteId: p.siteId, action: 'infra.ops.run.scheduled', summary: `ชุดที่ ${batch + 1} รอช่วงเวลาบำรุงรักษาถัดไป ${when.until.toISOString()}${when.why === 'window_closing' ? ' (window_closing)' : ''}`, payload: { runId: run.id, batch, notBefore: when.until.toISOString(), why: when.why } })
}

/**
 * Runs waiting for their window whose time has come (`runner-lease-sweep`, every minute): the window is checked again,
 * the hosts' context too, then the batch is queued.
 */
export async function startDueRuns(deps: WorkDeps, now = new Date()): Promise<number> {
  const due = await deps.db.select({ id: serverRuns.id }).from(serverRuns).where(and(eq(serverRuns.status, 'queued'), lte(serverRuns.notBefore, now)))
  let n = 0
  for (const { id } of due) {
    await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
      const [run] = await ctx.tx.select().from(serverRuns).where(eq(serverRuns.id, id)).for('update')
      if (!run || run.status !== 'queued' || run.jobId || !run.notBefore || run.notBefore > now) return
      const [plan] = await ctx.tx.select().from(serverPlans).where(eq(serverPlans.id, run.planId)).for('update')
      if (!plan || plan.status !== 'running') return
      const changed = await planContextProblem(ctx.tx, plan)
      if (changed) return finishRun(ctx, run, plan, 'failed', 'plan_context_changed')
      await nextBatch(ctx, plan, run, run.batchIndex, now)
      n++
    })
  }
  return n
}

/** Who may pause, continue or stop a run: whoever may operate its hosts, its requester, approvers and admins. */
async function mayControl(db: Conn, me: Me, p: PlanRow): Promise<boolean> {
  if (!me.isStaff) return false
  if (me.isAdmin || p.requestedBy === me.id || (await canManageCredentials(db, me))) return true
  if ((await approvalsOf(db, p.id)).some((a) => a.personId === me.id)) return true
  return (await cannotOperate(db, me, p.plan.targets)).length < p.plan.targets.length
}

async function runAndPlan(ctx: WorkCtx, runId: string): Promise<{ run: RunRow; plan: PlanRow }> {
  const [run] = await ctx.tx.select().from(serverRuns).where(eq(serverRuns.id, runId)).for('update')
  if (!run) throw notFound()
  const [plan] = await ctx.tx.select().from(serverPlans).where(eq(serverPlans.id, run.planId))
  return { run, plan: plan! }
}

/** "หยุดชั่วคราว": finish the current batch, start no new one until someone continues. */
export async function pauseRun(ctx: WorkCtx, me: Me, runId: string): Promise<void> {
  const { run, plan } = await runAndPlan(ctx, runId)
  if (!(await mayControl(ctx.tx, me, plan))) throw notFound()
  // A run waiting for its window pauses at once, its batch still to run (`notBefore` kept: re-review of #214, R2).
  if (run.status === 'queued' && !run.jobId) {
    await ctx.tx.update(serverRuns).set({ status: 'paused' }).where(eq(serverRuns.id, runId))
    await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', siteId: plan.siteId, action: 'infra.ops.run.paused', summary: `หยุดชั่วคราวก่อนชุดที่ ${run.batchIndex + 1}`, payload: { runId } })
    return
  }
  if (run.status !== 'running') throw invalidState('run_not_running')
  await ctx.tx.update(serverRuns).set({ status: 'pausing' }).where(eq(serverRuns.id, runId))
  await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', siteId: plan.siteId, action: 'infra.ops.run.paused', summary: 'หยุดชั่วคราวหลังจบชุดนี้', payload: { runId } })
}

/**
 * Who may let a run go on past the canary or a pause: its requester, the people who approved it, and admins only
 * (security review of #210, L3). Pause and stop stay open to everyone who may control it.
 */
async function mayResume(db: Conn, me: Me, p: PlanRow): Promise<boolean> {
  if (!me.isStaff) return false
  if (me.isAdmin || p.requestedBy === me.id) return true
  return (await approvalsOf(db, p.id)).some((a) => a.personId === me.id && a.decision !== 'reject')
}

/** "ไปต่อ": the next batch (after the canary, or a pause). */
export async function resumeRun(ctx: WorkCtx, me: Me, runId: string): Promise<void> {
  const { run, plan } = await runAndPlan(ctx, runId)
  if (!(await mayControl(ctx.tx, me, plan))) throw notFound()
  if (!(await mayResume(ctx.tx, me, plan))) throw new HttpError(403, { error: 'forbidden', reason: 'not_requester_or_approver' })
  if (run.status === 'pausing') {
    await ctx.tx.update(serverRuns).set({ status: 'running' }).where(eq(serverRuns.id, runId))
    await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', siteId: plan.siteId, action: 'infra.ops.run.resumed', summary: 'ยกเลิกการหยุดชั่วคราว รันต่อ', payload: { runId } })
    return
  }
  if (run.status !== 'paused') throw invalidState('run_not_paused')
  const changed = await planContextProblem(ctx.tx, plan)
  if (changed) throw new HttpError(409, { error: 'conflict', reason: 'plan_context_changed', problems: [{ reason: changed }] })
  // A paused run with `notBefore` paused before its batch ran (waiting for the window): that batch, not the next.
  const next = run.notBefore ? run.batchIndex : run.batchIndex + 1
  await nextBatch(ctx, plan, run, next)
  await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', siteId: plan.siteId, action: 'infra.ops.run.resumed', summary: `ไปต่อชุดที่ ${next + 1}`, payload: { runId } })
}

/** "หยุด": each host finishes its current step, nothing new starts; a queued batch is cancelled at once. */
export async function stopRun(ctx: WorkCtx, me: Me, runId: string): Promise<void> {
  const { run, plan } = await runAndPlan(ctx, runId)
  if (!(await mayControl(ctx.tx, me, plan))) throw notFound()
  if (!['queued', 'running', 'pausing', 'paused'].includes(run.status)) throw invalidState('run_not_running')
  await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', siteId: plan.siteId, action: 'infra.ops.run.stopped', summary: 'สั่งหยุดการรัน', payload: { runId } })
  const [job] = run.jobId ? await ctx.tx.select().from(infraSshJobs).where(eq(infraSshJobs.id, run.jobId)).for('update') : []
  if (job?.status === 'running') {
    await ctx.tx.update(serverRuns).set({ status: 'stopping' }).where(eq(serverRuns.id, runId))
    return
  }
  if (job?.status === 'queued') await ctx.tx.update(infraSshJobs).set({ status: 'cancelled', error: 'stopped', finishedAt: new Date() }).where(eq(infraSshJobs.id, job.id))
  await finishRun(ctx, run, plan, 'stopped', 'stopped_by_person')
}

/** The run ends: hosts not reached are skipped, the plan is finished, the summary and a fact refresh are queued. */
async function finishRun(ctx: WorkCtx, run: RunRow, plan: PlanRow, status: 'done' | 'failed' | 'stopped', error: string | null): Promise<void> {
  const now = new Date()
  await ctx.tx.update(serverRunHosts).set({ status: status === 'stopped' ? 'stopped' : 'skipped', finishedAt: now, currentStep: null }).where(and(eq(serverRunHosts.runId, run.id), eq(serverRunHosts.status, 'waiting')))
  await ctx.tx.update(serverRunHosts).set({ status: 'stopped', finishedAt: now, currentStep: null }).where(and(eq(serverRunHosts.runId, run.id), eq(serverRunHosts.status, 'running')))
  await ctx.tx.update(serverRuns).set({ status, error, finishedAt: now }).where(eq(serverRuns.id, run.id))
  await ctx.tx.update(serverPlans).set({ status: 'finished', updatedAt: now }).where(eq(serverPlans.id, plan.id))
  const hosts = await ctx.tx.select().from(serverRunHosts).where(eq(serverRunHosts.runId, run.id))
  const n = (s: string) => hosts.filter((h) => h.status === s).length
  await opsAudit(ctx.tx, {
    actorId: null,
    actorKind: 'system',
    siteId: plan.siteId,
    action: 'infra.ops.run.finished',
    summary: `จบการรัน (${status}): สำเร็จ ${n('ok')} ล้มเหลว ${n('failed')} หยุด ${n('stopped')} ข้าม ${n('skipped')}${error ? ` (${error})` : ''}`,
    payload: { runId: run.id, status, error },
  })
  ctx.jobs.push({ name: 'infra-ops-summary', id: run.id })
  // §7.1 step 8: the profiles of the hosts that ran are read again (read only, as the person who asked).
  const touched = hosts.filter((h) => h.status === 'ok' || h.status === 'failed').map((h) => h.assetId)
  const [who] = plan.requestedBy ? await ctx.tx.select().from(people).where(eq(people.id, plan.requestedBy)) : []
  if (touched.length && who) {
    const me = meFromPerson(who)
    const refusedIds = new Set(await cannotOperate(ctx.tx, me, touched))
    const ids = touched.filter((id) => !refusedIds.has(id))
    if (ids.length) {
      const kinds = plan.plan.steps.map((s) => s.kind)
      const sets = ['system', 'packages', 'services', ...(kinds.some((k) => k.startsWith('compose.') || k === 'db.dump' || k === 'remove.images' || k.startsWith('app.')) ? ['containers'] : []), ...(kinds.some((k) => k.startsWith('storage.') || REMOVE_KINDS.includes(k)) ? ['storage'] : []), ...(kinds.some((k) => REMOVE_KINDS.includes(k)) ? ['disk'] : []), ...(kinds.some((k) => k.startsWith('file.')) ? ['web'] : [])]
      await ctx.tx.insert(infraSshJobs).values({ kind: 'facts', siteId: plan.siteId, requestedBy: who.id, assetIds: ids, sets, conversationId: plan.conversationId })
      await opsAudit(ctx.tx, { actorId: null, actorKind: 'system', siteId: plan.siteId, action: 'infra.facts.requested', summary: `สำรวจใหม่หลังการรัน ${ids.length} เครื่อง`, payload: { runId: run.id, assetIds: ids } })
    }
  }
}

/** After a batch: stop on first failure, pause after the canary (unless all low) or when the plan asks, or go on. */
async function advance(ctx: WorkCtx, run: RunRow, plan: PlanRow): Promise<void> {
  const batch = await ctx.tx.select().from(serverRunHosts).where(and(eq(serverRunHosts.runId, run.id), eq(serverRunHosts.batch, run.batchIndex)))
  if (run.status === 'stopping') return finishRun(ctx, run, plan, 'stopped', run.error ?? 'stopped_by_person')
  if (batch.some((h) => h.status !== 'ok')) {
    // §8.2: a plan may let up to maxFailPercent of its hosts fail (never a high-risk plan, never a person's stop).
    const all = await ctx.tx.select().from(serverRunHosts).where(eq(serverRunHosts.runId, run.id))
    const failed = all.filter((h) => h.status === 'failed' || h.status === 'skipped').length
    const pct = failPercent(plan.plan)
    const stopped = batch.some((h) => h.status === 'stopped')
    if (!pct || stopped || failed * 100 > pct * plan.plan.targets.length) return finishRun(ctx, run, plan, 'failed', pct && !stopped ? 'max_fail_exceeded' : 'stopped_on_failure')
  }
  if (run.batchIndex + 1 >= run.batchCount) {
    // Within maxFailPercent the run is done; the hosts that failed are listed with their error.
    const failed = (await ctx.tx.select().from(serverRunHosts).where(eq(serverRunHosts.runId, run.id))).some((h) => h.status === 'failed')
    return finishRun(ctx, run, plan, 'done', failed ? 'some_hosts_failed' : null)
  }
  const pauseAfterCanary = run.batchIndex === 0 && plan.plan.risk !== 'low'
  if (run.status === 'pausing' || pauseAfterCanary || plan.plan.pauseBetween === 'ask') {
    await ctx.tx.update(serverRuns).set({ status: 'paused', jobId: null, notBefore: null }).where(eq(serverRuns.id, run.id))
    await opsAudit(ctx.tx, { actorId: null, actorKind: 'system', siteId: plan.siteId, action: 'infra.ops.run.paused', summary: `รอคนกด "ไปต่อ" หลังชุดที่ ${run.batchIndex + 1}${pauseAfterCanary ? ' (นำร่อง)' : ''}`, payload: { runId: run.id } })
    return
  }
  await nextBatch(ctx, plan, run, run.batchIndex + 1)
}

/** The share of hosts a plan lets fail (0: stop on the first failure). High-risk plans never. */
const failPercent = (plan: ResolvedPlan): number => (plan.risk !== 'high' && typeof plan.stopOn === 'object' ? plan.stopOn.maxFailPercent : 0)

// ---------------------------------------------------------------------------------------------------------------
// The runner side: building ops jobs, progress, reports
// ---------------------------------------------------------------------------------------------------------------

export const isOpsKind = (kind: string): kind is 'ops_check' | 'ops_run' => kind === 'ops_check' || kind === 'ops_run'

/** The plan of an ops job, when it may still run (`null`: nothing to do). */
async function jobPlan(tx: Conn, job: JobRow): Promise<{ plan: PlanRow; run: RunRow | null } | null> {
  const [plan] = await tx.select().from(serverPlans).where(eq(serverPlans.id, String(job.payload.planId)))
  if (!plan || planHashOf(ResolvedPlan.parse(plan.plan)) !== plan.planHash) return null
  if (job.kind === 'ops_check') return plan.status === 'checking' && plan.dryRunJobId === job.id ? { plan, run: null } : null
  const [run] = await tx.select().from(serverRuns).where(eq(serverRuns.id, String(job.payload.runId)))
  if (!run || run.jobId !== job.id || !['running', 'pausing'].includes(run.status) || plan.status !== 'running') return null
  if (waitingFor(plan, await approvalsOf(tx, plan.id)).length) return null
  // What the batch carries (`expect`) is what was approved: the dry run's rows still hash to the approved hash.
  if (!plan.dryRunJobId || !plan.dryRunHash || (await dryRunHashOf(tx, plan, plan.dryRunJobId, plan.dryRun ?? [])) !== plan.dryRunHash) {
    dropReasons.set(job.id, 'dry_run_changed')
    return null
  }
  return { plan, run }
}

/** Why the last ops job `buildOpsJob` said `nothing` to was dropped (read once by the claim). */
const dropReasons = new Map<string, string>()
export const takeDropReason = (jobId: string): string | null => {
  const r = dropReasons.get(jobId) ?? null
  dropReasons.delete(jobId)
  return r
}

/**
 * Builds an ops job for this runner from the phase 1 bundle (the same host, pin, scope and password checks), or says
 * `later` (an older runner of the site leaves it to a newer one) or `nothing`.
 */
export async function buildOpsJob(
  ctx: WorkCtx,
  rc: RunnerCtx,
  job: JobRow,
  bundle: (job: JobRow, requester: Me | null) => Promise<{ hosts: BundleHost[]; skipped: { assetId: string; outcome: string }[] }>,
): Promise<OpsJob | 'later' | 'nothing'> {
  const tx = ctx.tx
  if (!rc.runner.version || olderVersion(rc.runner.version, INFRA_SSH_OPS_RUNNER_VERSION)) return 'later'
  const found = await jobPlan(tx, job)
  if (!found) return 'nothing'
  // Phase 3 steps, checks and settings need a phase 3 runner; an older one of the site leaves the job to it.
  if (olderVersion(rc.runner.version, opsRunnerVersionFor(found.plan.plan))) return 'later'
  // The hosts as they are now still fit the approved plan (M2): checked again for every batch handed out.
  if (job.kind === 'ops_run') {
    const changed = await planContextProblem(tx, found.plan)
    if (changed) {
      dropReasons.set(job.id, 'plan_context_changed')
      return 'nothing'
    }
    // The window again when a runner takes the batch (security review of #214, M2): a batch queued in its window but
    // claimed after it (the runner was offline or too old) waits for the next opening instead of running now.
    const run = found.run!
    if (!run.urgentReason) {
      const now = new Date()
      const when = await batchStart(tx, found.plan.plan, now)
      if (when.wait) {
        if (!when.until) {
          // No window ahead: the run stops with that reason; its hosts are not counted as failed (re-review N2).
          await tx.update(infraSshJobs).set({ status: 'cancelled', error: 'no_window_ahead', finishedAt: now }).where(eq(infraSshJobs.id, job.id))
          await finishRun(ctx, run, found.plan, 'stopped', 'no_window_ahead')
          return 'later'
        }
        await tx.update(infraSshJobs).set({ status: 'cancelled', error: when.why, finishedAt: now }).where(eq(infraSshJobs.id, job.id))
        await tx
          .update(serverRuns)
          // A pausing run stays paused (re-review of #214, R2); its batch never ran, which `notBefore` on a paused run
          // says, so "continue" runs this batch and not the next one.
          .set({ status: run.status === 'pausing' ? 'paused' : 'queued', jobId: null, notBefore: when.until })
          .where(and(eq(serverRuns.id, run.id), eq(serverRuns.jobId, job.id)))
        await opsAudit(tx, { actorId: null, actorKind: 'system', siteId: found.plan.siteId, jobId: job.id, action: 'infra.ops.run.scheduled', summary: `ชุดที่ ${run.batchIndex + 1} เลยช่วงเวลาบำรุงรักษาก่อนเครื่องรันรับงาน รอช่วงถัดไป ${when.until.toISOString()}`, payload: { runId: run.id, batch: run.batchIndex, notBefore: when.until.toISOString(), why: when.why, late: true } })
        return 'later'
      }
    }
  }
  const [who] = found.plan.requestedBy ? await tx.select().from(people).where(eq(people.id, found.plan.requestedBy)) : []
  const built = await bundle(job, who ? meFromPerson(who) : null)
  const hosts: BundleHost[] = []
  const skipped = built.skipped.map((s) => ({ assetId: s.assetId, outcome: s.outcome as OpsHostResult['outcome'] }))
  for (const h of built.hosts) {
    // Every phase 2 step but a free command as the login needs root; the runner refuses too.
    if (h.sudoMode === 'none' && h.login.loginUser !== 'root') skipped.push({ assetId: h.assetId, outcome: 'no_root' })
    else if (h.sudoMode === 'password' && !h.sudo) skipped.push({ assetId: h.assetId, outcome: 'no_root' })
    else hosts.push(h)
  }
  if (!hosts.length) return 'nothing'
  const plan = ResolvedPlan.parse(found.plan.plan)
  const production = [...(await productionWhy(tx, hosts.map((h) => h.assetId))).keys()]
  return job.kind === 'ops_check'
    ? { id: job.id, kind: 'ops_check', plan, planHash: found.plan.planHash, hosts, skipped, production }
    : {
        id: job.id,
        kind: 'ops_run',
        runId: found.run!.id,
        batch: Number(job.payload.batch ?? 0),
        plan,
        planHash: found.plan.planHash,
        hosts,
        skipped,
        expect: await dryRunExpect(tx, found.plan, hosts.map((h) => h.assetId)),
        failBudget: await failBudget(tx, plan, found.run!.id),
        production,
      }
}

/** How many more hosts may fail in this run before the others stop (`maxFailPercent`, §8.2). */
async function failBudget(tx: Conn, plan: ResolvedPlan, runId: string): Promise<number> {
  const pct = failPercent(plan)
  if (!pct) return 0
  const failed = (await tx.select({ status: serverRunHosts.status }).from(serverRunHosts).where(eq(serverRunHosts.runId, runId))).filter((h) => h.status === 'failed' || h.status === 'skipped').length
  return Math.max(0, Math.floor((pct * plan.targets.length) / 100) - failed)
}

/** What the dry run saw, per host and step (`expect`), for the run to compare with (M1; covered by the dry-run hash). */
async function dryRunExpect(tx: Conn, plan: PlanRow, assetIds: string[]): Promise<Record<string, Record<string, string>>> {
  if (!plan.dryRunJobId || !assetIds.length) return {}
  const rows = await tx
    .select({ assetId: serverRunSteps.assetId, stepId: serverRunSteps.stepId, expect: serverRunSteps.expect })
    .from(serverRunSteps)
    .where(and(eq(serverRunSteps.jobId, plan.dryRunJobId), eq(serverRunSteps.phase, 'check'), inArray(serverRunSteps.assetId, assetIds)))
  const out: Record<string, Record<string, string>> = {}
  for (const r of rows) if (r.expect !== null) (out[r.assetId] ??= {})[r.stepId] = r.expect
  return out
}

/** An ops job that never reached the runner (no host could be sent, or the plan moved on): its plan or run ends. */
export async function opsJobDropped(ctx: WorkCtx, job: JobRow, outcome: string): Promise<void> {
  const skipped = job.assetIds.map((assetId) => ({ assetId, outcome: 'skipped' as const, error: outcome }))
  await applyOpsReport(ctx, null, job, { jobId: job.id, kind: job.kind as 'ops_check', ok: false, error: outcome, hosts: skipped, steps: [] })
}

/** Lines of a log that still look like a secret after the runner's masking are hidden here too (§4.4). */
export function scrubLog(text: string): { text: string; hidden: number } {
  let hidden = 0
  const out = text
    .split('\n')
    .map((line) => {
      if (secretLine(line)) {
        hidden++
        return '[hidden: looks like a secret]'
      }
      return line
    })
    .join('\n')
  return { text: out.length > OPS_OUTPUT_KEEP ? `${out.slice(0, OPS_OUTPUT_KEEP)}\n[… cut at 1 MB]` : out, hidden }
}

/**
 * A step's output as the AI may read it (get_run_log, the run summary): scrubbed again, and never a config test's
 * output, which quotes the lines of the files it read (security review of #210, M4).
 */
export function aiStepOutput(e: { kind: string; output: string; exitCode: number | null }, patientData = false): string {
  // A patient-data host's output may name patients or studies (O15; security review of #214, M3): never to the AI.
  if (patientData) return `(output of a patient-data server is not shown to the assistant; exit ${e.exitCode ?? '?'})`
  if (e.kind === 'config.test' || e.kind === 'ssh.config') return `(the config test's output is not shown to the assistant; exit ${e.exitCode ?? '?'})`
  return scrubLog(e.output).text
}

/** Stores step results (once each), scrubbed again; returns how many lines were hidden. */
async function storeSteps(ctx: WorkCtx, rc: RunnerCtx | null, job: JobRow, planId: string, runId: string | null, steps: OpsStepResult[]): Promise<number> {
  let hiddenTotal = 0
  const [row] = await ctx.tx.select({ plan: serverPlans.plan, status: serverPlans.status, dryRunJobId: serverPlans.dryRunJobId }).from(serverPlans).where(eq(serverPlans.id, planId))
  const plan = row?.plan
  const known = new Set(plan?.steps.map((s) => s.id) ?? [])
  // A dry run's rows count only while it is the plan's dry run being checked: the dry-run hash covers what came
  // before it was computed, and nothing after (security review of #210, L5).
  if (job.kind === 'ops_check' && (row?.status !== 'checking' || row.dryRunJobId !== job.id)) return 0
  for (const raw of steps) {
    const s = OpsStepResult.safeParse(raw)
    if (!s.success || !job.assetIds.includes(s.data.assetId)) continue
    const r = s.data
    if (!known.has(r.stepId) && !/^(verify-\d{1,2}|rollback|connect)$/.test(r.stepId)) continue
    if (job.kind === 'ops_check' && r.phase !== 'check') continue
    if (job.kind === 'ops_run' && r.phase === 'check') continue
    const out = scrubLog(r.output)
    const cmd = scrubLog(r.command)
    const diff = r.diff === null ? null : scrubLog(r.diff)
    const note = r.note === null ? null : scrubLog(r.note)
    const hidden = out.hidden + cmd.hidden + (diff?.hidden ?? 0) + (note?.hidden ?? 0)
    hiddenTotal += hidden
    const inserted = await ctx.tx
      .insert(serverRunSteps)
      .values({
        planId,
        runId,
        jobId: job.id,
        assetId: r.assetId,
        stepId: r.stepId,
        kind: r.kind,
        phase: r.phase,
        status: r.status,
        exitCode: r.exitCode,
        changed: r.changed,
        command: cmd.text.slice(0, 8000),
        output: out.text,
        diff: diff?.text ?? null,
        note: note ? note.text.slice(0, 500) : null,
        expect: job.kind === 'ops_check' ? r.expect : null,
        space: r.space,
        startedAt: new Date(r.startedAt),
        endedAt: new Date(r.endedAt),
      })
      .onConflictDoNothing()
      .returning({ id: serverRunSteps.id })
    if (!inserted.length) continue
    if (plan) await noteAside(ctx, plan, row!.dryRunJobId, runId, r)
    if (hidden) await opsAudit(ctx.tx, { actorId: null, actorKind: 'runner', runnerId: rc?.runner.id ?? null, siteId: job.siteId, jobId: job.id, assetId: r.assetId, action: 'infra.secret_rejected', summary: `ซ่อนบรรทัดที่ดูเหมือนความลับ ${hidden} บรรทัด (${r.stepId})`, payload: { stepId: r.stepId, lines: hidden } })
    if (runId && r.phase !== 'check') {
      await opsAudit(ctx.tx, {
        actorId: null,
        actorKind: 'runner',
        runnerId: rc?.runner.id ?? null,
        siteId: job.siteId,
        jobId: job.id,
        assetId: r.assetId,
        action: r.phase === 'rollback' ? 'infra.ops.rollback' : 'infra.ops.step',
        summary: `${r.kind} ${r.phase}: ${r.status}${r.exitCode !== null ? ` (exit ${r.exitCode})` : ''}`,
        payload: { runId, stepId: r.stepId, kind: r.kind, phase: r.phase, status: r.status, exitCode: r.exitCode, changed: r.changed },
      })
    }
  }
  return hiddenTotal
}

/**
 * The server's list of folders that were moved aside (1.128.0): one a run moved goes on it, one it put back or deleted leaves
 * it. After a removal that broke off the folder is on it as not certain (`whole: false`), so a person sees it and can finish it;
 * a dry run that finds no such folder takes it off again. `lost`: the runner went away in the step and said nothing.
 */
async function noteAside(ctx: WorkCtx, plan: ResolvedPlan, dryRunJobId: string | null, runId: string | null, r: Pick<OpsStepResult, 'stepId' | 'assetId' | 'phase' | 'space'> & { lost?: boolean }): Promise<void> {
  const step = plan.steps.find((s) => s.id === r.stepId)
  const { space } = r
  const unsure = !!space?.unsure || !!r.lost
  if (step?.kind === 'aside.finish' && plan.origin?.kind === 'aside') {
    const mine = and(eq(serverSetAside.id, plan.origin.asideId), eq(serverSetAside.assetId, r.assetId), eq(serverSetAside.state, 'aside'))
    if (space?.skipped[0]?.why === 'gone') await ctx.tx.update(serverSetAside).set({ state: 'gone', doneAt: new Date() }).where(and(mine, eq(serverSetAside.whole, false)))
    else if (r.phase === 'run' && space?.removed) await ctx.tx.update(serverSetAside).set({ state: step.params.action === 'delete' ? 'deleted' : 'restored', doneAt: new Date() }).where(mine)
    else if (r.phase === 'run' && unsure) await ctx.tx.update(serverSetAside).set({ whole: false }).where(mine)
    return
  }
  if (step?.kind !== 'remove.folder' || r.phase !== 'run' || !runId || !dryRunJobId) return
  const atPath = asidePath(step.params.path, runId, step.id)
  const aside = !!space?.removed && space.aside
  if (!aside && (!unsure || space?.removed)) {
    // Heard after all, from a runner that had been given up: it is not there.
    if (space) await ctx.tx.update(serverSetAside).set({ state: space.removed ? 'deleted' : 'gone', doneAt: new Date() }).where(and(eq(serverSetAside.assetId, r.assetId), eq(serverSetAside.atPath, atPath), eq(serverSetAside.state, 'aside'), eq(serverSetAside.whole, false)))
    return
  }
  const [check] = await ctx.tx.select({ expect: serverRunSteps.expect }).from(serverRunSteps).where(and(eq(serverRunSteps.jobId, dryRunJobId), eq(serverRunSteps.stepId, step.id), eq(serverRunSteps.assetId, r.assetId), eq(serverRunSteps.phase, 'check')))
  const seen = parseSeen(check?.expect)
  if (seen?.what !== 'folder') return
  const f = seen.items[0]!
  await ctx.tx
    .insert(serverSetAside)
    .values({ assetId: r.assetId, planId: plan.planId, fromPath: step.params.path, atPath, hash: f.hash, entries: f.entries, bytes: f.bytes, whole: !unsure })
    .onConflictDoUpdate({ target: [serverSetAside.assetId, serverSetAside.atPath], set: { whole: !unsure }, setWhere: eq(serverSetAside.state, 'aside') })
}

/** `infra_ssh_ops_progress`: step results as they finish, the hosts' current steps, and a sign of life. */
export async function opsProgress(deps: WorkDeps, rc: RunnerCtx, input: OpsProgressInput): Promise<{ active: boolean }> {
  return runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    const [job] = await ctx.tx.select().from(infraSshJobs).where(eq(infraSshJobs.id, input.jobId)).for('update')
    if (!job || job.runnerId !== rc.runner.id || !isOpsKind(job.kind)) throw notFound()
    const planId = String(job.payload.planId)
    const runId = job.kind === 'ops_run' ? String(job.payload.runId) : null
    // Steps that ran are kept even when the job was cancelled meanwhile: the log says what happened on the host.
    await storeSteps(ctx, rc, job, planId, runId, input.steps)
    if (job.status !== 'running') return { active: false }
    await ctx.tx.update(infraSshJobs).set({ heartbeatAt: new Date() }).where(eq(infraSshJobs.id, job.id))
    if (runId) {
      for (const c of input.current) {
        if (!job.assetIds.includes(c.assetId)) continue
        await ctx.tx
          .update(serverRunHosts)
          .set({ status: 'running', currentStep: c.stepId.slice(0, 60), startedAt: sql`coalesce(${serverRunHosts.startedAt}, now())` })
          .where(and(eq(serverRunHosts.runId, runId), eq(serverRunHosts.assetId, c.assetId), inArray(serverRunHosts.status, ['waiting', 'running'])))
      }
      const [run] = await ctx.tx.select({ status: serverRuns.status }).from(serverRuns).where(eq(serverRuns.id, runId))
      return { active: run?.status !== 'stopping' }
    }
    return { active: true }
  })
}

/** Does an ops job still stand (the runner asks before each step)? A stopping run says no. Also a sign of life. */
export async function opsJobActive(tx: Conn, job: JobRow): Promise<boolean> {
  await tx.update(infraSshJobs).set({ heartbeatAt: new Date() }).where(eq(infraSshJobs.id, job.id))
  if (job.kind !== 'ops_run') return true
  const [run] = await tx.select({ status: serverRuns.status }).from(serverRuns).where(eq(serverRuns.id, String(job.payload.runId)))
  return !!run && run.status !== 'stopping'
}

/** The hash of a dry run: every host's outcome and every check step's status, changed flag and output digest. */
async function dryRunHashOf(tx: Conn, plan: PlanRow, jobId: string, hosts: { assetId: string; outcome: string }[]): Promise<string> {
  const steps = await tx.select().from(serverRunSteps).where(eq(serverRunSteps.jobId, jobId))
  return sha256(
    canonicalJson({
      planHash: plan.planHash,
      hosts: [...hosts].sort((a, b) => a.assetId.localeCompare(b.assetId)).map((h) => ({ assetId: h.assetId, outcome: h.outcome })),
      steps: steps
        .map((s) => ({ assetId: s.assetId, stepId: s.stepId, status: s.status, changed: s.changed, exitCode: s.exitCode, output: sha256(s.output), diff: s.diff === null ? null : sha256(s.diff), expect: s.expect }))
        .sort((a, b) => `${a.assetId}/${a.stepId}`.localeCompare(`${b.assetId}/${b.stepId}`)),
    }),
  )
}

/**
 * A finished ops job (from `report_infra_ssh_job`, or a job that never reached a runner): steps stored, hosts
 * marked, the credential use logged, then the dry run's verdict or the run's next batch.
 */
export async function applyOpsReport(ctx: WorkCtx, rc: RunnerCtx | null, job: JobRow, input: Extract<ReportSshJobInput, { kind: 'ops_check' | 'ops_run' }>): Promise<{ status: 'done' | 'failed' | 'cancelled' }> {
  const planId = String(job.payload.planId)
  const runId = job.kind === 'ops_run' ? String(job.payload.runId) : null
  await storeSteps(ctx, rc, job, planId, runId, input.steps)
  const results = new Map<string, OpsHostResult>()
  for (const h of input.hosts) if (job.assetIds.includes(h.assetId)) results.set(h.assetId, h)
  for (const id of job.assetIds) if (!results.has(id)) results.set(id, { assetId: id, outcome: 'skipped', error: 'not_reported' })
  for (const h of results.values()) {
    if (h.outcome === 'host_key_changed') await markHostKeyChanged(ctx, h.assetId, h.seenFingerprint ?? null, job.id, rc?.runner.id ?? null)
    const connected = ['ok', 'failed', 'stopped', 'base_changed', 'not_back'].includes(h.outcome)
    if (connected && rc) {
      const [sh] = await ctx.tx.select().from(infraSshHosts).where(eq(infraSshHosts.assetId, h.assetId))
      if (sh?.credentialId) {
        await ctx.tx.update(infraCredentials).set({ lastUsedAt: new Date(), lastUsedAsset: h.assetId }).where(eq(infraCredentials.id, sh.credentialId))
        await opsAudit(ctx.tx, {
          actorId: null,
          actorKind: 'runner',
          runnerId: rc.runner.id,
          siteId: job.siteId,
          jobId: job.id,
          assetId: h.assetId,
          credentialId: sh.credentialId,
          action: 'infra.credential.used',
          summary: job.kind === 'ops_check' ? 'ใช้เข้าเครื่องเพื่อทดลองรันแผน (check mode)' : 'ใช้เข้าเครื่องเพื่อรันแผนที่อนุมัติแล้ว',
          payload: { planId, runId },
        })
      }
    }
  }
  const cancelled = job.status === 'cancelled'
  const ok = input.ok && [...results.values()].every((h) => h.outcome === 'ok')
  const [plan] = await ctx.tx.select().from(serverPlans).where(eq(serverPlans.id, planId)).for('update')
  if (!plan) return { status: 'failed' }
  if (job.kind === 'ops_check') {
    const hosts = [...results.values()].map((h) => ({ assetId: h.assetId, outcome: h.outcome, error: h.error?.slice(0, 300) ?? null }))
    if (plan.status === 'checking' && plan.dryRunJobId === job.id) {
      const now = new Date()
      const dryRunHash = await dryRunHashOf(ctx.tx, plan, job.id, hosts)
      const status = cancelled ? 'cancelled' : ok ? 'awaiting_approval' : 'check_failed'
      await ctx.tx
        .update(serverPlans)
        .set({ status, dryRun: hosts, dryRunHash, dryRunAt: now, expiresAt: ok ? await planExpiry(ctx.tx, plan.plan, now) : null, error: ok ? null : (input.error ?? 'dry_run_failed').slice(0, 300), updatedAt: now })
        .where(eq(serverPlans.id, plan.id))
      await opsAudit(ctx.tx, {
        actorId: null,
        actorKind: rc ? 'runner' : 'system',
        runnerId: rc?.runner.id ?? null,
        siteId: job.siteId,
        jobId: job.id,
        action: 'infra.ops.plan.dry_run',
        summary: `ทดลองรัน: ${ok ? 'ผ่านทุกเครื่อง รออนุมัติ' : `ไม่ผ่าน ${hosts.filter((h) => h.outcome !== 'ok').length} เครื่อง`}`,
        payload: { planId, dryRunHash, hosts: hosts.map((h) => `${h.assetId}:${h.outcome}`) },
      })
    }
    return { status: cancelled ? 'cancelled' : ok ? 'done' : 'failed' }
  }
  // ops_run: each host of the batch, then the run's next move.
  const now = new Date()
  for (const h of results.values()) {
    const status = h.outcome === 'ok' ? 'ok' : h.outcome === 'stopped' ? 'stopped' : h.outcome === 'skipped' ? 'skipped' : 'failed'
    await ctx.tx
      .update(serverRunHosts)
      .set({ status, outcome: h.outcome, error: h.error?.slice(0, 300) ?? null, currentStep: null, finishedAt: now, startedAt: sql`coalesce(${serverRunHosts.startedAt}, now())` })
      .where(and(eq(serverRunHosts.runId, runId!), eq(serverRunHosts.assetId, h.assetId)))
    if (status === 'ok') await ctx.tx.update(infraSshHosts).set({ firstRunAt: sql`coalesce(${infraSshHosts.firstRunAt}, now())` }).where(eq(infraSshHosts.assetId, h.assetId))
  }
  const [run] = await ctx.tx.select().from(serverRuns).where(eq(serverRuns.id, runId!)).for('update')
  if (run && run.jobId === job.id && ['running', 'pausing', 'stopping'].includes(run.status)) {
    if (cancelled) await finishRun(ctx, run, plan, 'stopped', job.error ?? 'cancelled')
    else if (!input.ok && input.error && (input.error === 'plan_context_changed' || input.error === 'dry_run_changed' || ![...results.values()].some((h) => h.outcome !== 'ok'))) await finishRun(ctx, run, plan, 'failed', input.error.slice(0, 300))
    else await advance(ctx, run, plan)
  }
  return { status: cancelled ? 'cancelled' : ok ? 'done' : 'failed' }
}

/**
 * How long a dry run stays good: 24 hours, or (phase 3) until the end of the hosts' next maintenance window when it
 * opens within 7 days, so a plan approved on Friday can run in Sunday's window (the run still compares every file and
 * package list with the dry run: base changed). After a look (1.128.0, N7): 4 hours where no window applies, and always
 * with a `program` step, whose dry run does nothing, so nothing could be compared again before the start.
 */
async function planExpiry(db: Conn, plan: ResolvedPlan, now: Date): Promise<Date> {
  const short = new Date(now.getTime() + LOOK_PLAN_HOURS * 3_600_000)
  if (plan.origin?.kind === 'look' && plan.steps.some((s) => s.kind === 'program')) return short
  const day = new Date(now.getTime() + OPS_PLAN_VALID_HOURS * 3_600_000)
  const ws = await windowState(db, plan.targets, now)
  if (plan.origin?.kind === 'look' && !ws.needed) return short
  if (!ws.needed || !ws.nextOpen || ws.nextOpen.getTime() - now.getTime() > 7 * 86_400_000) return day
  const at = ws.open ? now : ws.nextOpen
  const closes = (await windowState(db, plan.targets, at)).closes
  return closes && closes > day ? closes : day
}

/** A job that timed out or was cancelled (a revoke): its plan or run ends with that reason. */
export async function opsJobEnded(ctx: WorkCtx, job: JobRow, reason: string): Promise<void> {
  const planId = String(job.payload.planId)
  const [plan] = await ctx.tx.select().from(serverPlans).where(eq(serverPlans.id, planId)).for('update')
  if (!plan) return
  if (job.kind === 'ops_check') {
    if (plan.status === 'checking' && plan.dryRunJobId === job.id) await ctx.tx.update(serverPlans).set({ status: 'check_failed', error: reason.slice(0, 300), updatedAt: new Date() }).where(eq(serverPlans.id, plan.id))
    return
  }
  const [run] = await ctx.tx.select().from(serverRuns).where(eq(serverRuns.id, String(job.payload.runId))).for('update')
  // The runner went away in the middle of a step: a folder it was moving or deleting may be anywhere between (S6).
  if (run) {
    for (const h of await ctx.tx.select().from(serverRunHosts).where(and(eq(serverRunHosts.runId, run.id), inArray(serverRunHosts.assetId, job.assetIds), eq(serverRunHosts.status, 'running')))) {
      if (!h.currentStep || (await ctx.tx.select({ id: serverRunSteps.id }).from(serverRunSteps).where(and(eq(serverRunSteps.jobId, job.id), eq(serverRunSteps.assetId, h.assetId), eq(serverRunSteps.stepId, h.currentStep)))).length) continue
      await noteAside(ctx, plan.plan, plan.dryRunJobId, run.id, { assetId: h.assetId, stepId: h.currentStep, phase: 'run', space: null, lost: true })
    }
  }
  if (run && run.jobId === job.id && ['running', 'pausing', 'stopping'].includes(run.status)) await finishRun(ctx, run, plan, reason === 'timed_out' ? 'failed' : 'stopped', reason.slice(0, 300))
}

/**
 * Hides one log row's output, diff and note for good (a secret a person spotted that the masking missed; security
 * review of #210, B3). Vault managers and admins only; the row itself stays, marked hidden, and the database lets this
 * one change through and nothing else (migration 0111's guard).
 */
export async function redactStep(ctx: WorkCtx, me: Me, seq: number): Promise<void> {
  if (!me.isStaff) throw notFound()
  if (!me.isAdmin && !(await canManageCredentials(ctx.tx, me))) throw forbidden()
  const [row] = await ctx.tx.select({ id: serverRunSteps.id, planId: serverRunSteps.planId, runId: serverRunSteps.runId, jobId: serverRunSteps.jobId, redactedAt: serverRunSteps.redactedAt }).from(serverRunSteps).where(eq(serverRunSteps.id, seq))
  if (!row) throw notFound()
  if (row.redactedAt) return
  const [plan] = await ctx.tx.select({ siteId: serverPlans.siteId }).from(serverPlans).where(eq(serverPlans.id, row.planId))
  await ctx.tx.update(serverRunSteps).set({ output: '', diff: null, note: null, redactedAt: new Date(), redactedBy: me.id }).where(eq(serverRunSteps.id, seq))
  // A hidden row of an open plan's dry run: nobody can approve what they cannot read, so the plan is cancelled and must
  // be dry-run again (re-review of #210, N5).
  const [open] = await ctx.tx.select().from(serverPlans).where(eq(serverPlans.id, row.planId)).for('update')
  if (open && open.dryRunJobId === row.jobId && ['checking', 'awaiting_approval', 'approved'].includes(open.status)) {
    await ctx.tx.update(serverPlans).set({ status: 'cancelled', error: 'log_redacted', updatedAt: new Date() }).where(eq(serverPlans.id, open.id))
    await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', siteId: open.siteId, action: 'infra.ops.plan.cancelled', summary: 'ยกเลิกแผน: ซ่อนบันทึกการทดลองรันแล้ว ต้องทดลองรันใหม่', payload: { planId: open.id, reason: 'log_redacted' } })
  } else if (open && open.dryRunJobId === row.jobId) {
    // While its plan runs, the run stops on purpose with `log_redacted`, instead of failing at the next batch with
    // `dry_run_changed` (re-review 2 of #210, nit 1). A batch already on the hosts finishes its current step first.
    const [run] = await ctx.tx.select().from(serverRuns).where(eq(serverRuns.planId, open.id)).for('update')
    if (run && ['queued', 'running', 'pausing', 'paused', 'stopping'].includes(run.status)) {
      await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', siteId: open.siteId, action: 'infra.ops.run.stopped', summary: 'หยุดการรัน: ซ่อนบันทึกการทดลองรันแล้ว', payload: { runId: run.id, reason: 'log_redacted' } })
      const [job] = run.jobId ? await ctx.tx.select().from(infraSshJobs).where(eq(infraSshJobs.id, run.jobId)).for('update') : []
      if (job?.status === 'running') await ctx.tx.update(serverRuns).set({ status: 'stopping', error: 'log_redacted' }).where(eq(serverRuns.id, run.id))
      else {
        if (job?.status === 'queued') await ctx.tx.update(infraSshJobs).set({ status: 'cancelled', error: 'log_redacted', finishedAt: new Date() }).where(eq(infraSshJobs.id, job.id))
        await finishRun(ctx, run, open, 'stopped', 'log_redacted')
      }
    }
  }
  await opsAudit(ctx.tx, { actorId: me.id, actorKind: 'person', siteId: plan?.siteId ?? null, action: 'infra.ops.log.redacted', summary: 'ซ่อนผลลัพธ์ของขั้นตอนหนึ่งในบันทึกการรัน', payload: { seq, planId: row.planId, runId: row.runId } })
}
