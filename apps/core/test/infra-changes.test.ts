import { DEFAULT_INFRA_POLICY, InfraAssetPatch, type InfraPolicy, type Me, type PanelDryRun, type ProposeInfraChangeInput } from '@yoda/shared'
import { and, eq, inArray, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { agentSubmit, claimAgentTask } from '../src/agent-tasks/runs.js'
import { accountCredentialSets, agentTasks, events, infraAudit, infraAssetProjects, infraAssets, infraChanges, infraProdReadiness, infraSources, notifications, people, projectMembers, projectRepos, projects, runners } from '../src/db/schema.js'
import {
  approveInfraChange,
  cancelInfraChange,
  claimInfraStep,
  getInfraChange,
  imageRepo,
  infraChangeSummary,
  infraMrMerged,
  infraPipelineResult,
  linkInfraMergeRequest,
  listAssetChanges,
  listProjectChanges,
  proposeInfraChange,
  recordEmergencyChange,
  recordInfraVerification,
  prodProgress,
  rejectInfraChange,
  reportInfraStep,
  requestAutoInfraChange,
  requestInfraChange,
  reviewInfraChange,
  reviseInfraChange,
  sweepInfraChanges,
} from '../src/infra/changes.js'
import { aiScope } from '../src/infra/ai.js'
import { checkProdReadiness, createGateToken, infraGate, listProdReadiness } from '../src/infra/prod-readiness.js'
import { requestWays } from '../src/infra/request-ways.js'
import { updateAsset } from '../src/infra/service.js'
import { GitLabClient } from '../src/gitlab/client.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import type { RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { runWork } from '../src/work/context.js'
import { FakeGitLab, startFakeGitLab } from './fake-gitlab.js'
import { resetDb, testDb, testDeps } from './helpers.js'
import { auth, login, makeApp } from './support.js'

let deps: AppDeps
let admin: Me
let pm: Me
let dev: Me
let qc: Me
let owner: Me
let outsider: Me
let projectId: string
let repoId: string
let sourceId: string
let infraRc: RunnerCtx
let agentRc: RunnerCtx
let fake: FakeGitLab
let basePolicy: InfraPolicy
const HEAD = 'c'.repeat(40)
const MERGE = 'e'.repeat(40)
const sys = { id: null, kind: 'system' as const }
const setPolicy = (over: Partial<InfraPolicy>) => deps.db.update(projects).set({ infraPolicy: { ...basePolicy, ...over } }).where(eq(projects.id, projectId))

// Built at run time so the repository's secret scanner never sees a token-shaped literal.
const FAKE_GITLAB_TOKEN = ['gl', 'pat-', 'Zx9'.repeat(8)].join('')
const PANEL = 'https://panel.example.invalid'
const DRY: PanelDryRun = { action: 'update', changes: [{ field: 'image', service: 'api', from: 'api:1', to: 'api:2' }], warnings: [] }

async function person(username: string, opts: { admin?: boolean } = {}): Promise<Me> {
  const [p] = await (await testDb())
    .insert(people)
    .values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true, isAdmin: opts.admin ?? false })
    .returning()
  return meFromPerson(p!)
}

async function runner(who: Me, kind: 'infra' | 'server', capabilities: string[], version = '1.29.0'): Promise<RunnerCtx> {
  const { hash, prefix } = newRunnerToken()
  const [r] = await deps.db
    .insert(runners)
    .values({ name: `${who.username}-${kind}-${prefix}`, kind, ownerId: who.id, accountType: kind === 'infra' ? null : 'api-key', capabilities, version, mode: 'unattended', maxConcurrent: 4, tokenHash: hash, tokenPrefix: prefix, createdBy: who.id })
    .returning()
  return { runner: r!, owner: who }
}

/** An asset linked to the project (a panel stack by default: the instance `appt-test` of the infra-panel source). */
async function asset(name: string, over: Partial<typeof infraAssets.$inferInsert> = {}): Promise<string> {
  const [a] = await deps.db
    .insert(infraAssets)
    .values({
      kind: 'stack',
      name,
      environment: 'test',
      sourceKind: 'infra-panel',
      sourceId,
      sourceRef: `appctl/instance/${name}`,
      owners: [{ personId: owner.id, team: null }],
      ...over,
    })
    .returning()
  await deps.db.insert(infraAssetProjects).values({ assetId: a!.id, projectId, relation: 'owns' })
  return a!.id
}

const row = async (id: string) => (await deps.db.select().from(infraChanges).where(eq(infraChanges.id, id)))[0]!
const eventsOf = async (type: string) => deps.db.select().from(events).where(eq(events.type, type))
const ask = (me: Me, over: Record<string, unknown> = {}) =>
  requestInfraChange(deps, me, projectId, { goal: 'อัปเดต image ของ appt-api บนเครื่องทดสอบ', environment: 'test', level: 'panel', assetIds: [], ...over } as never)

const plan = (runId: string, over: Partial<ProposeInfraChangeInput> = {}): ProposeInfraChangeInput => ({
  runId,
  summary: 'อัปเดต appt-api เป็น api:2',
  changes: [{ asset: 'appt-test', field: 'image (api)', from: 'api:1', to: 'api:2' }],
  affectedAssets: [{ kind: 'stack', name: 'appt-test' }],
  dryRun: { ok: true, command: 'panel dry run', output: '1 change' },
  expectedDowntime: 'about 1 minute',
  rollback: 'put image api:1 back',
  checks: ['instance running'],
  routine: 'update-image',
  panel: { instance: 'appt-test', templateId: 'appt', infraInstanceId: null, images: { api: 'api:2' }, reseed: false, seed: null },
  ...over,
})

/** Asks, plans (the agent run proposes and submits) and, for a direct change, runs the panel dry run: awaiting approval. */
async function planned(
  assetIds: string[],
  over: { level?: 'panel' | 'code'; environment?: string; plan?: Partial<ProposeInfraChangeInput>; by?: Me; request?: Record<string, unknown>; files?: string[] } = {},
): Promise<string> {
  const level = over.level ?? 'panel'
  const id = await ask(over.by ?? dev, { assetIds, level, environment: over.environment ?? 'test', ...(level === 'code' ? { repoId } : {}), ...over.request })
  const c = await row(id)
  const { runId } = await claimAgentTask(deps, agentRc, c.agentTaskId!)
  const scope = await aiScope(deps.db, projectId)
  const named = (await deps.db.select().from(infraAssets).where(inArray(infraAssets.id, assetIds))).map((a) => ({ kind: a.kind as 'vm', name: scope.label.get(a.id)! }))
  const codePlan = { panel: null, routine: null, affectedAssets: named, changes: [{ asset: named[0]!.name, field: 'memory', from: '2G', to: '4G' }] }
  await proposeInfraChange(deps, agentRc, plan(runId, level === 'code' ? { ...codePlan, ...over.plan } : over.plan))
  if (level === 'code') {
    await runWork(deps, sys, (ctx) => linkInfraMergeRequest(ctx, c.agentTaskId!, { url: 'https://git.example.invalid/ops/infra/-/merge_requests/7', iid: 7, path: 'ops/infra' }, HEAD))
    fake.mrHeads.set('77/7', { sha: HEAD, files: over.files ?? ['envs/test/main.tf'] })
  }
  await agentSubmit(deps, agentRc, { runId, text: 'Planned.' })
  if (level === 'panel') {
    expect((await row(id)).state).toBe('dry_run')
    const step = await claimInfraStep(deps, infraRc)
    expect(step).toMatchObject({ changeId: id, step: 'dry_run' })
    await reportInfraStep(deps, infraRc, { changeId: id, step: 'dry_run', ok: true, error: null, dryRun: DRY, before: null, status: null, jobStatus: null, called: false })
  }
  return id
}

beforeEach(async () => {
  await resetDb(await testDb())
  fake = await startFakeGitLab()
  fake.addProject('ops/infra', 77)
  deps = await testDeps({ gitlab: new GitLabClient({ baseUrl: fake.url, policy: { allowLoopback: true }, token: 'fake-test-token', retryBaseMs: 1 }) })
  admin = await person('admin', { admin: true })
  pm = await person('pm')
  dev = await person('dev')
  qc = await person('qc')
  owner = await person('owner')
  outsider = await person('outsider')
  const [p] = await deps.db.insert(projects).values({ name: 'Appointments' }).returning()
  projectId = p!.id
  await deps.db.insert(projectMembers).values([
    { projectId, personId: pm.id, roles: ['PM'] },
    { projectId, personId: dev.id, roles: ['DEV'] },
    { projectId, personId: qc.id, roles: ['QC'] },
    { projectId, personId: owner.id, roles: ['QC'] },
  ])
  const [repo] = await deps.db.insert(projectRepos).values({ projectId, externalId: 77, pathWithNamespace: 'ops/infra', webUrl: 'https://git.example.invalid/ops/infra', defaultBranch: 'main' }).returning()
  repoId = repo!.id
  await deps.db.update(projects).set({ agentWriteRepoIds: [repoId] }).where(eq(projects.id, projectId))
  basePolicy = { ...DEFAULT_INFRA_POLICY, codePaths: [{ repoId, environment: 'test', paths: ['envs/test/**'] }] }
  await setPolicy({})
  infraRc = await runner(admin, 'infra', ['infra', 'infra-apply'])
  agentRc = await runner(dev, 'server', ['agent', 'agent-write'])
  const [s] = await deps.db
    .insert(infraSources)
    .values({ kind: 'infra-panel', label: 'panel', projectId, runnerId: infraRc.runner.id, settings: { appctlUrl: PANEL, infractlUrl: null, credential: 'panel-ro', ciCredential: 'panel-ci', syntheticDataOnly: true } })
    .returning()
  sourceId = s!.id
})

afterEach(async () => {
  await (deps.jobs as InlineJobQueue).drain()
  await fake.stop()
})

describe('asking for a change (D5, D8, D15)', () => {
  it('a DEV or PM asks; others may not; prod is not an environment; one change in flight per environment', async () => {
    const a = await asset('appt-test')
    await expect(ask(qc, { assetIds: [a] })).rejects.toMatchObject({ statusCode: 403 })
    await expect(ask(outsider, { assetIds: [a] })).rejects.toMatchObject({ statusCode: 404 })
    await expect(ask(dev, { assetIds: [a], environment: 'prod' })).rejects.toThrow()
    await expect(ask(dev, { assetIds: Array.from({ length: 21 }, () => a) })).rejects.toThrow()
    const id = await ask(dev, { assetIds: [a] })
    const c = await row(id)
    expect(c).toMatchObject({ state: 'planning', level: 'panel', environment: 'test', origin: 'person', requestedBy: dev.id })
    const [task] = await deps.db.select().from(agentTasks).where(eq(agentTasks.id, c.agentTaskId!))
    expect(task).toMatchObject({ presetKey: 'infra-change', route: 'runner', writeRepoId: null, state: 'queued' })
    expect(task!.outputs).not.toContain('merge_request')
    await expect(ask(pm, { assetIds: [a] })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'change_in_flight' } })
    expect((await eventsOf('infra.change.requested'))[0]?.payload).toMatchObject({ infraChangeId: id, level: 'panel', origin: 'person' })
  })

  it('refuses assets outside the project or environment, not for AI, and patient data directly', async () => {
    const a = await asset('appt-test')
    const dev2 = await asset('appt-dev', { environment: 'dev', sourceRef: 'appctl/instance/appt-dev' })
    const noAi = await asset('appt-secret', { noAi: true, sourceRef: 'appctl/instance/appt-secret' })
    const patient = await asset('appt-copy', { holdsPatientData: true, sourceRef: 'appctl/instance/appt-copy' })
    const [lone] = await deps.db.insert(infraAssets).values({ kind: 'vm', name: 'elsewhere', environment: 'test' }).returning()
    await expect(ask(dev, { assetIds: [lone!.id] })).rejects.toMatchObject({ body: { reason: 'asset_not_in_project' } })
    await expect(ask(dev, { assetIds: [a, dev2] })).rejects.toMatchObject({ body: { reason: 'asset_environment' } })
    await expect(ask(dev, { assetIds: [noAi] })).rejects.toMatchObject({ body: { reason: 'asset_no_ai' } })
    await expect(ask(dev, { assetIds: [patient] })).rejects.toMatchObject({ body: { reason: 'patient_data' } })
  })

  it('a direct change needs a synthetic-data-only panel with a CI credential; a change as code needs an allowed repo', async () => {
    const a = await asset('appt-test')
    for (const settings of [
      { appctlUrl: PANEL, credential: 'panel-ro', ciCredential: 'panel-ci', syntheticDataOnly: false },
      { appctlUrl: PANEL, credential: 'panel-ro', ciCredential: null, syntheticDataOnly: true },
    ]) {
      await deps.db.update(infraSources).set({ settings }).where(eq(infraSources.id, sourceId))
      await expect(ask(dev, { assetIds: [a] })).rejects.toMatchObject({ body: { reason: 'no_panel_target' } })
    }
    const vm = await asset('appt-vm', { kind: 'vm', sourceKind: 'manual', sourceId: null, sourceRef: null })
    await expect(ask(dev, { assetIds: [vm] })).rejects.toMatchObject({ body: { reason: 'no_panel_target' } })
    await deps.db.update(projects).set({ agentWriteRepoIds: [] }).where(eq(projects.id, projectId))
    await expect(ask(dev, { assetIds: [vm], level: 'code', repoId })).rejects.toMatchObject({ body: { reason: 'repo_write_not_allowed' } })
    await deps.db.update(projects).set({ agentWriteRepoIds: [repoId] }).where(eq(projects.id, projectId))
    const id = await ask(dev, { assetIds: [vm], level: 'code', repoId })
    const [task] = await deps.db.select().from(agentTasks).where(eq(agentTasks.id, (await row(id)).agentTaskId!))
    expect(task).toMatchObject({ writeRepoId: repoId, writeApprovedBy: dev.id })
    expect(task!.writeBranch).toMatch(/^yoda\/infra-[0-9a-f]{8}-/)
  })

  it('follows the project policy per environment', async () => {
    const a = await asset('appt-test')
    await setPolicy({ levels: { ...DEFAULT_INFRA_POLICY.levels, test: 'code' } })
    await expect(ask(dev, { assetIds: [a] })).rejects.toMatchObject({ body: { reason: 'level_not_allowed' } })
    await setPolicy({ levels: { ...DEFAULT_INFRA_POLICY.levels, test: 'read' } })
    await expect(ask(dev, { assetIds: [a], level: 'code', repoId })).rejects.toMatchObject({ body: { reason: 'level_not_allowed' } })
  })

  it('auto mode may plan but is never applied without a person, and drift is never fixed automatically (D9, D11)', async () => {
    const a = await asset('appt-test')
    await expect(requestAutoInfraChange(deps, projectId, { goal: 'fix drift', environment: 'test', assetIds: [a], onBehalfOf: dev.id, drift: true })).rejects.toMatchObject({
      body: { reason: 'drift_not_auto_fixed' },
    })
    await deps.db.update(projects).set({ autonomy: 'auto-assign' }).where(eq(projects.id, projectId))
    const id = await requestAutoInfraChange(deps, projectId, { goal: 'reseed the test data', environment: 'test', assetIds: [a], onBehalfOf: dev.id })
    expect(await row(id)).toMatchObject({ origin: 'auto', level: 'panel' })
    // Force it to approved with only an automatic approval: the runner never gets the apply step.
    await deps.db
      .update(infraChanges)
      .set({ state: 'approved', step: 'apply', plan: { ...plan('00000000-0000-4000-8000-000000000000'), panelDryRun: DRY } as never, approvals: [{ personId: null, name: 'auto', at: new Date().toISOString(), planHash: 'x', auto: true, prefilled: false, codeHost: null, commit: null, as: null, blastRadiusAck: false }] })
      .where(eq(infraChanges.id, id))
    expect(await claimInfraStep(deps, infraRc)).toBeNull()
  })
})

describe('the plan run (propose_infra_change)', () => {
  it('refuses assets outside the scope, another instance and secrets, logging each', async () => {
    const a = await asset('appt-test')
    await asset('lab-test', { sourceRef: 'appctl/instance/lab-test' })
    const id = await ask(dev, { assetIds: [a] })
    const { runId } = await claimAgentTask(deps, agentRc, (await row(id)).agentTaskId!)
    await expect(proposeInfraChange(deps, agentRc, plan(runId, { affectedAssets: [{ kind: 'stack', name: 'lab-test' }] }))).rejects.toMatchObject({
      statusCode: 422,
      body: { reason: 'out_of_scope' },
    })
    await expect(proposeInfraChange(deps, agentRc, plan(runId, { panel: { ...plan(runId).panel!, instance: 'lab-test' } }))).rejects.toMatchObject({ body: { reason: 'panel_target' } })
    await expect(proposeInfraChange(deps, agentRc, plan(runId, { rollback: `use ${FAKE_GITLAB_TOKEN}` }))).rejects.toMatchObject({ body: { reason: 'secret_value' } })
    await expect(proposeInfraChange(deps, agentRc, plan(runId, { panel: null }))).rejects.toMatchObject({ statusCode: 409, body: { reason: 'panel_action_required' } })
    expect((await eventsOf('infra.change.refused')).map((e) => e.reason).sort()).toEqual(['out_of_scope', 'panel_action_required', 'panel_target', 'secret_value'])
    expect((await row(id)).plan).toBeNull()
    expect(await proposeInfraChange(deps, agentRc, plan(runId))).toEqual({ changeId: id, affectedAssets: 1 })
  })

  it('a run that ends without a plan fails the change', async () => {
    const a = await asset('appt-test')
    const id = await ask(dev, { assetIds: [a] })
    const { runId } = await claimAgentTask(deps, agentRc, (await row(id)).agentTaskId!)
    await agentSubmit(deps, agentRc, { runId, text: 'Could not plan.' })
    expect(await row(id)).toMatchObject({ state: 'failed', reason: 'no_plan' })
  })

  it('runners older than 1.29 never get the plan run', async () => {
    const a = await asset('appt-test')
    const id = await ask(dev, { assetIds: [a] })
    const old = await runner(dev, 'server', ['agent', 'agent-write'], '1.28.0')
    await expect(claimAgentTask(deps, old, (await row(id)).agentTaskId!)).rejects.toMatchObject({ statusCode: 409 })
  })
})

describe('approval (D8, D14)', () => {
  it('approves the plan seen (hash), by a DEV/PM or an asset owner on test; never twice; expires after 24 hours', async () => {
    const a = await asset('appt-test')
    const id = await planned([a])
    const view = await getInfraChange(deps.db, dev, id)
    expect(view).toMatchObject({ state: 'awaiting_approval', can: { approve: true, reject: true, cancel: true } })
    expect(view.plan?.panelDryRun).toEqual(DRY)
    expect(view.planHash).toMatch(/^[0-9a-f]{64}$/)
    expect((await getInfraChange(deps.db, qc, id)).can.approve).toBe(false)
    expect((await deps.db.select().from(notifications).where(eq(notifications.kind, 'proposal_pending'))).map((n) => n.personId).sort()).toEqual([dev.id, pm.id, owner.id].sort())
    await expect(approveInfraChange(deps, qc, id, view.planHash!)).rejects.toMatchObject({ statusCode: 403 })
    await expect(approveInfraChange(deps, dev, id, 'f'.repeat(64))).rejects.toMatchObject({ body: { reason: 'plan_changed' } })
    await approveInfraChange(deps, owner, id, view.planHash!)
    expect(await row(id)).toMatchObject({ state: 'approved', step: 'apply' })
    expect((await row(id)).approvals).toEqual([expect.objectContaining({ personId: owner.id, planHash: view.planHash, auto: false })])
    await expect(approveInfraChange(deps, dev, id, view.planHash!)).rejects.toMatchObject({ body: { reason: 'not_awaiting_approval' } })

    // A second change, planned 25 hours ago: expired on approval and by the sweep.
    await deps.db.update(infraChanges).set({ state: 'done', step: null }).where(eq(infraChanges.id, id))
    const late = await planned([a])
    await deps.db.update(infraChanges).set({ plannedAt: sql`now() - interval '25 hours'` }).where(eq(infraChanges.id, late))
    await expect(approveInfraChange(deps, dev, late, (await row(late)).planHash!)).rejects.toMatchObject({ body: { reason: 'plan_expired' } })
    expect(await row(late)).toMatchObject({ state: 'expired', reason: 'plan_expired' })
  })

  it('a patient-data asset needs its owner (or an admin) to approve', async () => {
    const vm = await asset('appt-db', { kind: 'vm', holdsPatientData: true, sourceKind: 'manual', sourceId: null, sourceRef: null })
    const id = await planned([vm], { level: 'code' })
    const hash = (await row(id)).planHash!
    expect((await getInfraChange(deps.db, dev, id)).needs).toContain('patient_data_owner')
    await expect(approveInfraChange(deps, dev, id, hash)).rejects.toMatchObject({ statusCode: 403, body: { reason: 'owner_approval_needed' } })
    await approveInfraChange(deps, owner, id, hash)
    expect(await row(id)).toMatchObject({ state: 'approved', step: null })
  })

  it('auto-approves a listed routine action on dev or preview only, never with patient data', async () => {
    const d = await asset('appt-dev', { environment: 'dev', sourceRef: 'appctl/instance/appt-dev' })
    const t = await asset('appt-test')
    await setPolicy({ autoApprove: ['update-image'] })
    const devPlan = { panel: { ...plan('00000000-0000-4000-8000-000000000000').panel!, instance: 'appt-dev' }, affectedAssets: [{ kind: 'stack' as const, name: 'appt-dev' }] }
    const auto = await planned([d], { environment: 'dev', plan: devPlan })
    expect(await row(auto)).toMatchObject({ state: 'approved', step: 'apply' })
    expect((await row(auto)).approvals[0]).toMatchObject({ auto: true, personId: null })
    await deps.db.update(infraChanges).set({ state: 'done', step: null }).where(eq(infraChanges.id, auto))
    // Test environments always wait for a person.
    const manual = await planned([t])
    expect((await row(manual)).state).toBe('awaiting_approval')
    // Not routine when the action does not match the routine it claims.
    const fake = await planned([d], { environment: 'dev', plan: { ...devPlan, routine: 'update-image', panel: { ...devPlan.panel, images: {}, reseed: true } } })
    expect((await row(fake)).state).toBe('awaiting_approval')
  })

  it('reject, revise (a new plan with the note) and cancel', async () => {
    const a = await asset('appt-test')
    const id = await planned([a])
    await expect(rejectInfraChange(deps, qc, id, 'no')).rejects.toMatchObject({ statusCode: 403 })
    const next = await reviseInfraChange(deps, pm, id, { note: 'ใช้ api:3 แทน' })
    expect(await row(id)).toMatchObject({ state: 'rejected', reason: 'revision_requested' })
    // The requester stays the original one; the reviser is recorded.
    expect(await row(next)).toMatchObject({ state: 'planning', requestedBy: dev.id, revisedBy: [pm.id] })
    expect((await row(next)).goal).toContain('ใช้ api:3 แทน')
    await expect(cancelInfraChange(deps, qc, next)).rejects.toMatchObject({ statusCode: 403 })
    await cancelInfraChange(deps, dev, next)
    const c = await row(next)
    expect(c.state).toBe('cancelled')
    expect((await deps.db.select().from(agentTasks).where(eq(agentTasks.id, c.agentTaskId!)))[0]?.state).toBe('cancelled')
    const third = await planned([a])
    await rejectInfraChange(deps, dev, third, 'not now')
    expect(await row(third)).toMatchObject({ state: 'rejected', reason: 'rejected' })
  })
})

describe('applying directly through the panel (level T)', () => {
  it('apply, verify, done; only the source\'s infra runner with infra-apply gets the steps', async () => {
    const a = await asset('appt-test')
    const id = await planned([a])
    await approveInfraChange(deps, dev, id, (await row(id)).planHash!)
    const other = await runner(admin, 'infra', ['infra', 'infra-apply'])
    const readOnly = await runner(admin, 'infra', ['infra'])
    expect(await claimInfraStep(deps, other)).toBeNull()
    expect(await claimInfraStep(deps, readOnly)).toBeNull()
    const step = await claimInfraStep(deps, infraRc)
    expect(step).toMatchObject({ changeId: id, step: 'apply', panel: { baseUrl: PANEL, ciCredential: 'panel-ci', inventoryCredential: 'panel-ro' }, approvedDryRun: DRY, action: { instance: 'appt-test' } })
    expect((await row(id)).state).toBe('applying')
    const before = { templateId: 'appt', infraInstanceId: null, images: { api: 'api:1' } }
    await expect(reportInfraStep(deps, other, { changeId: id, step: 'apply', ok: true, error: null, dryRun: null, before, status: 'running', jobStatus: 'succeeded', called: true })).rejects.toMatchObject({
      body: { reason: 'step_unavailable' },
    })
    expect(await reportInfraStep(deps, infraRc, { changeId: id, step: 'apply', ok: true, error: null, dryRun: null, before, status: 'running', jobStatus: 'succeeded', called: true })).toEqual({ state: 'verifying' })
    expect(await claimInfraStep(deps, infraRc)).toMatchObject({ step: 'verify', appliedAt: expect.any(String) })
    expect(await recordInfraVerification(deps, infraRc, { changeId: id, ok: true, checks: [{ name: 'instance running', ok: true, detail: 'status running' }], detail: 'verified' })).toEqual({ state: 'done' })
    expect(await row(id)).toMatchObject({ state: 'done', step: null, before })
    expect((await eventsOf('infra.change.verified'))).toHaveLength(1)
    expect(await claimInfraStep(deps, infraRc)).toBeNull()
    expect((await listAssetChanges(deps.db, dev, a)).map((c) => c.id)).toEqual([id])
    expect(await listAssetChanges(deps.db, outsider, a)).toEqual([])
  })

  it('base changed: nothing applied, nothing rolled back', async () => {
    const a = await asset('appt-test')
    const id = await planned([a])
    await approveInfraChange(deps, dev, id, (await row(id)).planHash!)
    await claimInfraStep(deps, infraRc)
    await reportInfraStep(deps, infraRc, { changeId: id, step: 'apply', ok: false, error: 'base_changed', dryRun: DRY, before: null, status: null, jobStatus: null, called: false })
    expect(await row(id)).toMatchObject({ state: 'failed', reason: 'base_changed' })
    expect(await deps.db.select().from(infraChanges).where(eq(infraChanges.rollbackOf, id))).toEqual([])
  })

  it('a failed verify rolls back with the approval pre-filled; the original ends rolled back', async () => {
    const a = await asset('appt-test')
    const id = await planned([a])
    await approveInfraChange(deps, dev, id, (await row(id)).planHash!)
    await claimInfraStep(deps, infraRc)
    const before = { templateId: 'appt', infraInstanceId: null, images: { api: 'api:1' } }
    await reportInfraStep(deps, infraRc, { changeId: id, step: 'apply', ok: true, error: null, dryRun: null, before, status: 'running', jobStatus: 'succeeded', called: true })
    await claimInfraStep(deps, infraRc)
    await recordInfraVerification(deps, infraRc, { changeId: id, ok: false, checks: [{ name: 'instance running', ok: false, detail: 'status exited' }], detail: 'failed' })
    expect(await row(id)).toMatchObject({ state: 'failed', reason: 'verify_failed' })
    const [rb] = await deps.db.select().from(infraChanges).where(eq(infraChanges.rollbackOf, id))
    expect(rb).toMatchObject({ origin: 'rollback', state: 'approved', step: 'rollback', before })
    expect(rb!.approvals[0]).toMatchObject({ personId: dev.id, prefilled: true })
    const step = await claimInfraStep(deps, infraRc)
    expect(step).toMatchObject({ changeId: rb!.id, step: 'rollback', before })
    await reportInfraStep(deps, infraRc, { changeId: rb!.id, step: 'rollback', ok: true, error: null, dryRun: null, before: null, status: 'running', jobStatus: 'succeeded', called: true })
    expect(await row(rb!.id)).toMatchObject({ state: 'done' })
    expect(await row(id)).toMatchObject({ state: 'rolled_back' })
    expect((await getInfraChange(deps.db, dev, id)).rolledBackBy).toBe(rb!.id)
    expect(await eventsOf('infra.change.rolled_back')).toHaveLength(1)
    // People who asked and approved hear of the failure.
    expect((await deps.db.select().from(notifications).where(and(eq(notifications.kind, 'infra_alert'), eq(notifications.personId, dev.id)))).length).toBeGreaterThan(0)
  })

  it('the sweep fails a step held over 30 minutes and expires a dry run nobody took', async () => {
    const a = await asset('appt-test')
    const id = await planned([a])
    await approveInfraChange(deps, dev, id, (await row(id)).planHash!)
    await claimInfraStep(deps, infraRc)
    await sweepInfraChanges(deps, new Date(Date.now() + 31 * 60_000))
    expect(await row(id)).toMatchObject({ state: 'failed', reason: 'step_timed_out', step: null })
    const next = await ask(dev, { assetIds: [a] })
    const c = await row(next)
    await deps.db.update(infraChanges).set({ state: 'dry_run', step: 'dry_run', updatedAt: sql`now() - interval '25 hours'` }).where(eq(infraChanges.id, next))
    await sweepInfraChanges(deps)
    expect(await row(next)).toMatchObject({ state: 'expired', reason: 'no_infra_runner' })
    expect(c.agentTaskId).toBeTruthy()
  })
})

describe('changes as code (level C)', () => {
  const vmAsset = () => asset('appt-vm', { kind: 'vm', sourceKind: 'manual', sourceId: null, sourceRef: null })

  it('approval binds the MR head; merge of that head and its merge commit\'s pipeline: done; other pipelines are ignored', async () => {
    const id = await planned([await vmAsset()], { level: 'code' })
    expect(await row(id)).toMatchObject({ state: 'awaiting_approval', mergeRequest: { iid: 7, path: 'ops/infra' } })
    await approveInfraChange(deps, pm, id, (await row(id)).planHash!)
    // Bound to the head the code host reports; approved in GitLab at that head (pm neither asked nor ran the plan).
    expect((await row(id)).approvals.at(-1)).toMatchObject({ personId: pm.id, commit: HEAD, codeHost: 'approved' })
    expect(fake.approvals.get('77/7')).toEqual([HEAD])
    expect((await getInfraChange(deps.db, pm, id)).needs).toContain('merge_in_code_host')
    await runWork(deps, sys, (ctx) => infraMrMerged(ctx, repoId, 7, { head: HEAD, merge: MERGE }))
    expect(await row(id)).toMatchObject({ state: 'applying', reason: null, mergeRequest: { mergeCommit: MERGE } })
    expect(await eventsOf('infra.change.merged_unapproved')).toEqual([])
    await runWork(deps, sys, (ctx) => infraPipelineResult(ctx, repoId, 'feature', MERGE, true))
    await runWork(deps, sys, (ctx) => infraPipelineResult(ctx, repoId, 'main', 'f'.repeat(40), true))
    expect((await row(id)).state).toBe('applying')
    await runWork(deps, sys, (ctx) => infraPipelineResult(ctx, repoId, 'main', MERGE, true))
    expect(await row(id)).toMatchObject({ state: 'done' })
  })

  it('no self-approval in the code host: the requester\'s (or plan runner owner\'s) approval is not given there', async () => {
    const id = await planned([await vmAsset()], { level: 'code' })
    await approveInfraChange(deps, dev, id, (await row(id)).planHash!)
    expect((await row(id)).approvals.at(-1)).toMatchObject({ personId: dev.id, commit: HEAD, codeHost: 'skipped' })
    expect(fake.approvals.get('77/7')).toBeUndefined()
  })

  it('refuses approval when the head moved, the host cannot tell it, or the MR touches files outside the policy\'s paths', async () => {
    const id = await planned([await vmAsset()], { level: 'code' })
    const hash = (await row(id)).planHash!
    fake.mrHeads.set('77/7', { sha: 'd'.repeat(40), files: ['envs/test/main.tf'] })
    await expect(approveInfraChange(deps, pm, id, hash)).rejects.toMatchObject({ body: { reason: 'plan_changed' } })
    fake.mrHeads.delete('77/7')
    await expect(approveInfraChange(deps, pm, id, hash)).rejects.toMatchObject({ body: { reason: 'head_unknown' } })
    fake.mrHeads.set('77/7', { sha: HEAD, files: ['envs/test/main.tf', 'envs/prod/main.tf', '.gitlab-ci.yml'] })
    await expect(approveInfraChange(deps, pm, id, hash)).rejects.toMatchObject({ body: { reason: 'paths_out_of_scope' } })
    expect((await eventsOf('infra.change.refused')).find((e) => e.reason === 'paths_out_of_scope')?.payload).toMatchObject({ count: 2 })
    expect((await row(id)).state).toBe('awaiting_approval')
  })

  it('a change as code needs the admin\'s paths for its repository and environment', async () => {
    const vm = await vmAsset()
    await setPolicy({ codePaths: [] })
    await expect(ask(dev, { assetIds: [vm], level: 'code', repoId })).rejects.toMatchObject({ body: { reason: 'no_code_paths' } })
  })

  it('a merge before approval, or of another head, is merged_unapproved (never done), audited and told to people', async () => {
    const id = await planned([await vmAsset()], { level: 'code' })
    await runWork(deps, sys, (ctx) => infraMrMerged(ctx, repoId, 7, { head: HEAD, merge: MERGE }))
    expect(await row(id)).toMatchObject({ state: 'merged_unapproved', reason: 'merged_without_yoda_approval' })
    const next = await planned([await vmAsset().catch(() => (row(id).then((r) => r.assetIds[0]!)))], { level: 'code' })
    await approveInfraChange(deps, pm, next, (await row(next)).planHash!)
    await runWork(deps, sys, (ctx) => infraMrMerged(ctx, repoId, 7, { head: 'd'.repeat(40), merge: MERGE }))
    expect(await row(next)).toMatchObject({ state: 'merged_unapproved', reason: 'merged_commit_differs' })
    expect((await eventsOf('infra.change.merged_unapproved')).map((e) => e.reason).sort()).toEqual(['merged_commit_differs', 'merged_without_yoda_approval'])
    expect((await deps.db.select().from(notifications).where(eq(notifications.kind, 'infra_alert'))).length).toBeGreaterThan(0)
  })

  it('a failed pipeline of the merge commit starts a revert plan that people approve again (never pre-filled)', async () => {
    const vm = await vmAsset()
    const id = await planned([vm], { level: 'code' })
    await approveInfraChange(deps, pm, id, (await row(id)).planHash!)
    await runWork(deps, sys, (ctx) => infraMrMerged(ctx, repoId, 7, { head: HEAD, merge: MERGE }))
    await runWork(deps, sys, (ctx) => infraPipelineResult(ctx, repoId, 'main', MERGE, false))
    expect(await row(id)).toMatchObject({ state: 'failed', reason: 'pipeline_failed' })
    const [rb] = await deps.db.select().from(infraChanges).where(eq(infraChanges.rollbackOf, id))
    expect(rb).toMatchObject({ origin: 'rollback', level: 'code', state: 'planning', repoId })
    expect(rb!.goal).toContain('!7')
    // Its plan run: the revert MR waits for a person like any plan.
    const { runId } = await claimAgentTask(deps, agentRc, rb!.agentTaskId!)
    const scope = await aiScope(deps.db, projectId)
    await proposeInfraChange(deps, agentRc, plan(runId, { panel: null, routine: null, affectedAssets: [{ kind: 'vm', name: scope.label.get(vm)! }], changes: [{ asset: scope.label.get(vm)!, field: 'memory', from: '4G', to: '2G' }] }))
    await runWork(deps, sys, (ctx) => linkInfraMergeRequest(ctx, rb!.agentTaskId!, { url: 'https://git.example.invalid/ops/infra/-/merge_requests/8', iid: 8, path: 'ops/infra' }, HEAD))
    await agentSubmit(deps, agentRc, { runId, text: 'Reverted.' })
    expect(await row(rb!.id)).toMatchObject({ state: 'awaiting_approval', approvals: [] })
  })

  it('people can no longer record a pipeline result by hand', async () => {
    const app = await makeApp({ storage: deps.storage })
    try {
      const devTok = await login(app, 'dev', { staff: true })
      const res = await app.inject({ method: 'POST', url: `/infra-changes/00000000-0000-4000-8000-000000000000/pipeline`, headers: auth(devTok), payload: { ok: false } })
      expect(res.statusCode).toBe(404)
    } finally {
      await app.close()
    }
  })
})

describe('security review fixes', () => {
  const variant = async (env: 'dev', name: string, p: Partial<ProposeInfraChangeInput>, dry: PanelDryRun) => {
    const d = await asset(name, { environment: env, sourceRef: `appctl/instance/${name}` })
    const id = await ask(dev, { assetIds: [d], environment: env })
    const c = await row(id)
    const { runId } = await claimAgentTask(deps, agentRc, c.agentTaskId!)
    await proposeInfraChange(deps, agentRc, plan(runId, { affectedAssets: [{ kind: 'stack', name }], changes: [{ asset: name, field: 'x', from: null, to: null }], ...p, panel: { ...plan(runId).panel!, instance: name, ...p.panel } }))
    await agentSubmit(deps, agentRc, { runId, text: 'Planned.' })
    await claimInfraStep(deps, infraRc)
    await reportInfraStep(deps, infraRc, { changeId: id, step: 'dry_run', ok: true, error: null, dryRun: dry, before: null, status: null, jobStatus: null, called: false })
    return id
  }

  it('auto-approval checks the panel dry run against an allow-list per routine', async () => {
    await setPolicy({ autoApprove: ['restart', 'update-image', 'reseed', 'extend-preview', 'renew-certificate'] })
    const none: PanelDryRun = { action: 'none', changes: [], warnings: [] }
    const state = async (id: string) => {
      const st = (await row(id)).state
      // One change in flight per environment: set this one aside before the next.
      if (st !== 'done') await deps.db.update(infraChanges).set({ state: 'cancelled', step: null }).where(eq(infraChanges.id, id))
      return st
    }
    // restart with a new image or seed hidden in the action: waits for a person.
    expect(await state(await variant('dev', 'a1', { routine: 'restart', panel: { images: { api: 'evil/api:1' } } as never }, DRY))).toBe('awaiting_approval')
    expect(await state(await variant('dev', 'a2', { routine: 'restart', panel: { images: {}, seed: { service: 'api', command: ['sh', 'x'] } } as never }, none))).toBe('awaiting_approval')
    expect(await state(await variant('dev', 'a3', { routine: 'restart', panel: { images: {} } as never }, { action: 'update', changes: [{ field: 'template', from: 'a', to: 'b' }], warnings: [] }))).toBe('awaiting_approval')
    // A plain restart: auto-approved.
    const ok = await variant('dev', 'a4', { routine: 'restart', panel: { images: {} } as never }, { action: 'update', changes: [{ field: 'status', from: 'stopped', to: 'running' }], warnings: [] })
    expect(await state(ok)).toBe('approved')
    // update-image to another image repository, or with a revision change: waits.
    expect(await state(await variant('dev', 'a5', { routine: 'update-image' }, { action: 'update', changes: [{ field: 'image', service: 'api', from: 'reg/app/api:1', to: 'evil/api:1' }], warnings: [] }))).toBe('awaiting_approval')
    expect(await state(await variant('dev', 'a6', { routine: 'update-image' }, { action: 'update', changes: [{ field: 'image', service: 'api', from: 'reg/app/api:1', to: 'reg/app/api:2' }, { field: 'revision', from: 1, to: 2 }], warnings: [] }))).toBe('awaiting_approval')
    expect(await state(await variant('dev', 'a7', { routine: 'update-image' }, { action: 'update', changes: [{ field: 'image', service: 'api', from: 'reg/app/api:1', to: 'reg/app/api:2' }], warnings: [] }))).toBe('approved')
    // Never a create; extend-preview and renew-certificate are never auto-approved.
    expect(await state(await variant('dev', 'a8', { routine: 'update-image' }, { action: 'create', changes: [{ field: 'image', service: 'api', from: null, to: 'reg/app/api:2' }], warnings: [] }))).toBe('awaiting_approval')
    expect(await state(await variant('dev', 'a9', { routine: 'extend-preview', panel: { images: {} } as never }, none))).toBe('awaiting_approval')
    // reseed: only a seed people approved before for that instance.
    const seed = { service: 'api', command: ['bin/seed', 'demo'] }
    const reseed = { routine: 'reseed' as const, panel: { images: {}, reseed: true, seed } as never }
    const seedDry: PanelDryRun = { action: 'update', changes: [{ field: 'seed', from: 'seeded', to: 'api: bin/seed demo' }], warnings: [] }
    const first = await variant('dev', 'b1', reseed, seedDry)
    expect((await row(first)).state).toBe('awaiting_approval')
    await approveInfraChange(deps, pm, first, (await row(first)).planHash!)
    await deps.db.update(infraChanges).set({ state: 'done', step: null }).where(eq(infraChanges.id, first))
    const b1 = (await row(first)).assetIds
    const again = await ask(dev, { assetIds: b1, environment: 'dev' })
    const { runId } = await claimAgentTask(deps, agentRc, (await row(again)).agentTaskId!)
    await proposeInfraChange(deps, agentRc, plan(runId, { affectedAssets: [{ kind: 'stack', name: 'b1' }], changes: [{ asset: 'b1', field: 'seed', from: null, to: null }], routine: 'reseed', panel: { ...plan(runId).panel!, instance: 'b1', images: {}, reseed: true, seed } }))
    await agentSubmit(deps, agentRc, { runId, text: 'Planned.' })
    await claimInfraStep(deps, infraRc)
    await reportInfraStep(deps, infraRc, { changeId: again, step: 'dry_run', ok: true, error: null, dryRun: seedDry, before: null, status: null, jobStatus: null, called: false })
    expect((await row(again)).state).toBe('approved')
    expect(imageRepo('reg.example.invalid:5000/app/api:2')).toBe('reg.example.invalid:5000/app/api')
    expect(imageRepo('app/api@sha256:' + 'a'.repeat(64))).toBe('app/api')
  })

  it('only an owner or an admin changes the owners or turns the patient-data flag off (audited)', async () => {
    const a = await asset('appt-test', { holdsPatientData: true })
    const as = (me: Me, patch: unknown) => runWork(deps, { id: me.id, kind: 'person' }, (ctx) => updateAsset(ctx, me, a, InfraAssetPatch.parse(patch), { recentSignIn: true }))
    await expect(as(dev, { holdsPatientData: false })).rejects.toMatchObject({ statusCode: 403, body: { reason: 'owner_or_admin_only' } })
    await expect(as(dev, { owners: [{ personId: dev.id, team: null }] })).rejects.toMatchObject({ body: { reason: 'owner_or_admin_only' } })
    await as(dev, { notes: 'checked' })
    await as(owner, { holdsPatientData: false, patientDataReason: 'the data moved away' })
    await as(dev, { holdsPatientData: true })
    await as(admin, { owners: [{ personId: pm.id, team: null }] })
    const audit = await deps.db.select().from(infraAudit).where(and(eq(infraAudit.assetId, a), eq(infraAudit.action, 'protection_changed')))
    expect(audit.map((x) => x.summary)).toEqual(['holdsPatientData: yes → no; reason: the data moved away', 'holdsPatientData: no → yes', expect.stringContaining('owners:')])
  })

  it('an asset edited after planning changes the plan hash: approval and the runner\'s steps refuse it', async () => {
    const a = await asset('appt-test')
    const id = await planned([a])
    const hash = (await row(id)).planHash!
    await deps.db.update(infraAssets).set({ owners: [{ personId: dev.id, team: null }] }).where(eq(infraAssets.id, a))
    await expect(approveInfraChange(deps, dev, id, hash)).rejects.toMatchObject({ body: { reason: 'plan_changed' } })
    await deps.db.update(infraAssets).set({ owners: [{ personId: owner.id, team: null }] }).where(eq(infraAssets.id, a))
    await approveInfraChange(deps, dev, id, hash)
    // Marked as holding patient data after approval: the infra runner never gets the apply.
    await deps.db.update(infraAssets).set({ holdsPatientData: true }).where(eq(infraAssets.id, a))
    expect(await claimInfraStep(deps, infraRc)).toBeNull()
    expect(await row(id)).toMatchObject({ state: 'failed', reason: 'patient_data' })
  })

  it('a panel dry run that passed is an audit event', async () => {
    const id = await planned([await asset('appt-test')])
    expect((await eventsOf('infra.change.dry_run'))[0]?.payload).toMatchObject({ infraChangeId: id, ok: true, action: 'update', changes: ['image:api'] })
  })

  it('the sweep expires approved changes never applied, and changes as code with no pipeline of the merge commit', async () => {
    const a = await asset('appt-test')
    const id = await planned([a])
    await approveInfraChange(deps, dev, id, (await row(id)).planHash!)
    await deps.db.update(infraChanges).set({ updatedAt: sql`now() - interval '25 hours'` }).where(eq(infraChanges.id, id))
    await sweepInfraChanges(deps)
    expect(await row(id)).toMatchObject({ state: 'expired', reason: 'no_infra_runner' })
    const vm = await asset('appt-vm', { kind: 'vm', sourceKind: 'manual', sourceId: null, sourceRef: null })
    const code = await planned([vm], { level: 'code' })
    await approveInfraChange(deps, pm, code, (await row(code)).planHash!)
    await runWork(deps, sys, (ctx) => infraMrMerged(ctx, repoId, 7, { head: HEAD, merge: MERGE }))
    await deps.db.update(infraChanges).set({ updatedAt: sql`now() - interval '25 hours'` }).where(eq(infraChanges.id, code))
    await sweepInfraChanges(deps)
    expect(await row(code)).toMatchObject({ state: 'failed', reason: 'pipeline_unknown' })
  })

  it('one change in flight per asset, across projects', async () => {
    const a = await asset('appt-test')
    const [other] = await deps.db.insert(projects).values({ name: 'Lab' }).returning()
    await deps.db.insert(projectMembers).values({ projectId: other!.id, personId: dev.id, roles: ['DEV'] })
    await deps.db.insert(infraAssetProjects).values({ assetId: a, projectId: other!.id, relation: 'uses' })
    await deps.db.insert(infraSources).values({ kind: 'infra-panel', label: 'panel 2', projectId: other!.id, runnerId: infraRc.runner.id, settings: { appctlUrl: PANEL, infractlUrl: null, credential: 'panel-ro', ciCredential: 'panel-ci', syntheticDataOnly: true } })
    await ask(dev, { assetIds: [a] })
    await expect(requestInfraChange(deps, dev, other!.id, { goal: 'restart it', environment: 'test', level: 'panel', assetIds: [a] })).rejects.toMatchObject({ body: { reason: 'change_in_flight' } })
  })

  it('the database refuses a shared host, and production unless as code asked by a person with a reason (emergency records aside)', async () => {
    const a = await asset('appt-test')
    const base = { projectId, environment: 'prod', state: 'planning', goal: 'x', assetIds: [a] }
    await expect(deps.db.insert(infraChanges).values({ ...base, level: 'code', origin: 'person' })).rejects.toThrow()
    await expect(deps.db.insert(infraChanges).values({ ...base, level: 'panel', origin: 'person', requestReason: 'needed for the clinic' })).rejects.toThrow()
    await expect(deps.db.insert(infraChanges).values({ ...base, level: 'code', origin: 'auto', requestReason: 'needed for the clinic' })).rejects.toThrow()
    await expect(deps.db.insert(infraChanges).values({ ...base, environment: 'shared', level: 'code', origin: 'person', requestReason: 'needed for the clinic' })).rejects.toThrow()
    const id = await recordEmergencyChange(deps, qc, projectId, { environment: 'prod', assetIds: [a], summary: 'restarted prod', reason: 'outage', happenedAt: new Date().toISOString() })
    expect((await row(id)).environment).toBe('prod')
  })
})

describe('production as code (phase D: D5, D7, D9, D12, D14)', () => {
  // Monday 10:00 and Saturday 10:00 in Asia/Bangkok.
  const MON = new Date('2026-11-30T03:00:00Z')
  const SAT = new Date('2026-12-05T03:00:00Z')
  // Monday 19:00 in Asia/Bangkok: the same day, after the window.
  const MON_EVENING = new Date('2026-11-30T12:00:00Z')
  const at = (when: Date) => ({ ...deps, now: () => when })
  const reason = 'ต้องเพิ่มหน่วยความจำก่อนเปิดคลินิกวันจันทร์'
  /** Production paths and a window; the repository passed its production readiness check. */
  const prodPolicy = async (over: Partial<InfraPolicy> = {}) => {
    await deps.db.insert(infraProdReadiness).values({ repoId, environment: 'production', branch: 'main', ok: true, detail: [] }).onConflictDoNothing()
    return setPolicy({
      codePaths: [...basePolicy.codePaths, { repoId, environment: 'prod', paths: ['envs/prod/**'] }],
      changeWindows: [{ environment: 'prod', days: [1, 2, 3, 4, 5], start: '07:00', end: '17:00' }],
      ...over,
    })
  }
  const prodAsset = (name = 'appt-prod', over: Partial<typeof infraAssets.$inferInsert> = {}) =>
    asset(name, { kind: 'vm', environment: 'prod', sourceKind: 'manual', sourceId: null, sourceRef: null, ...over })
  /** Planned an hour before `when` (the test clock), so the plan is still valid then. */
  const prodPlanned = async (ids: string[], over: { by?: Me; request?: Record<string, unknown>; when?: Date } = {}) => {
    const id = await planned(ids, { level: 'code', environment: 'prod', by: over.by, request: { reason, ...over.request }, files: ['envs/prod/main.tf'] })
    await deps.db.update(infraChanges).set({ plannedAt: new Date((over.when ?? MON).getTime() - 3600_000) }).where(eq(infraChanges.id, id))
    return id
  }
  const approve = (me: Me, id: string, when = MON, ack = true) => row(id).then((c) => approveInfraChange(at(when), me, id, c.planHash!, { blastRadiusAck: ack }))

  it('a production change is as code only, with a written reason, an admin\'s change window and paths; never auto mode', async () => {
    const a = await prodAsset()
    const req = (over: Record<string, unknown>) => ask(dev, { assetIds: [a], environment: 'prod', level: 'code', repoId, reason, ...over })
    await expect(req({ level: 'panel' })).rejects.toThrow()
    await expect(req({ reason: undefined })).rejects.toThrow()
    await expect(req({ urgent: true })).rejects.toThrow()
    await expect(req({})).rejects.toMatchObject({ body: { reason: 'no_change_window' } })
    await prodPolicy({ codePaths: basePolicy.codePaths })
    await expect(req({})).rejects.toMatchObject({ body: { reason: 'no_code_paths' } })
    await prodPolicy({ levels: { ...DEFAULT_INFRA_POLICY.levels, prod: 'read' } })
    await expect(req({})).rejects.toMatchObject({ body: { reason: 'level_not_allowed' } })
    await prodPolicy()
    await expect(ask(qc, { assetIds: [a], environment: 'prod', level: 'code', repoId, reason })).rejects.toMatchObject({ statusCode: 403 })
    await deps.db.update(projects).set({ autonomy: 'auto-assign' }).where(eq(projects.id, projectId))
    await expect(requestAutoInfraChange(deps, projectId, { goal: 'restart prod', environment: 'prod' as never, assetIds: [a], onBehalfOf: dev.id })).rejects.toMatchObject({
      body: { reason: 'auto_never_prod' },
    })
    const id = await req({})
    expect(await row(id)).toMatchObject({ environment: 'prod', level: 'code', origin: 'person', requestReason: reason, urgent: false })
  })

  it('two people approve: the PM and an owner, neither the requester, inside the window, the blast radius acknowledged; never in the code host', async () => {
    await prodPolicy({ autoApprove: ['restart', 'update-image', 'reseed'] })
    const a = await prodAsset()
    const id = await prodPlanned([a])
    // The routine list never applies to production.
    expect((await row(id)).state).toBe('awaiting_approval')
    expect((await getInfraChange(deps.db, pm, id)).can.approve).toBeDefined()
    await expect(approve(pm, id, MON, false)).rejects.toMatchObject({ body: { reason: 'blast_radius_ack_required' } })
    await expect(approve(dev, id)).rejects.toMatchObject({ statusCode: 403 })
    await expect(approve(pm, id, MON_EVENING)).rejects.toMatchObject({ body: { reason: 'outside_change_window' } })
    await approve(pm, id)
    let c = await row(id)
    expect(c.state).toBe('awaiting_approval')
    expect(c.approvals).toMatchObject([{ personId: pm.id, codeHost: 'production', commit: HEAD, blastRadiusAck: true, as: { pm: true, owner: [], admin: false } }])
    expect(prodProgress(c, [{ id: a, name: 'appt-prod', holdsPatientData: false }]).needs).toEqual(['prod_owner:appt-prod', 'prod_second_person'])
    expect((await eventsOf('infra.change.signed'))[0]?.payload).toMatchObject({ infraChangeId: id, by: pm.id })
    await expect(approve(pm, id)).rejects.toMatchObject({ body: { reason: 'already_approved' } })
    // The database never takes an approved production change with one person.
    await expect(deps.db.update(infraChanges).set({ state: 'approved' }).where(eq(infraChanges.id, id))).rejects.toThrow()
    await approve(owner, id)
    c = await row(id)
    expect(c.state).toBe('approved')
    expect(c.approvals.map((x) => x.codeHost)).toEqual(['production', 'production'])
    expect(fake.approvals.get('77/7')).toBeUndefined()
    expect((await getInfraChange(deps.db, dev, id)).needs).toContain('merge_in_code_host')
    // Merged inside the window: applying; its merge commit's pipeline: done.
    await runWork(deps, sys, (ctx) => infraMrMerged(ctx, repoId, 7, { head: HEAD, merge: MERGE }, MON))
    expect(await row(id)).toMatchObject({ state: 'applying', reason: null })
    await runWork(deps, sys, (ctx) => infraPipelineResult(ctx, repoId, 'main', MERGE, true))
    expect((await row(id)).state).toBe('done')
  })

  it('the requester (or the plan run\'s owner) never approves; with the requester as PM another PM must', async () => {
    await prodPolicy()
    const pm2 = await person('pm2')
    await deps.db.insert(projectMembers).values({ projectId, personId: pm2.id, roles: ['PM'] })
    const a = await prodAsset()
    const id = await prodPlanned([a], { by: pm })
    await expect(approve(pm, id)).rejects.toMatchObject({ statusCode: 403, body: { reason: 'self_approval' } })
    await approve(owner, id)
    await approve(admin, id)
    expect(await row(id)).toMatchObject({ state: 'awaiting_approval' })
    expect((await getInfraChange(deps.db, pm2, id)).needs).toContain('prod_pm')
    await approve(pm2, id)
    expect((await row(id)).state).toBe('approved')
    // The plan run's owner (whose runner pushed the MR) is not an approver either.
    const b = await prodAsset('lab-prod')
    await deps.db.update(infraChanges).set({ state: 'done' }).where(eq(infraChanges.id, id))
    const other = await prodPlanned([b], { by: pm2 })
    await deps.db.update(runners).set({ ownerId: owner.id }).where(eq(runners.id, agentRc.runner.id))
    await expect(approve(owner, other)).rejects.toMatchObject({ body: { reason: 'self_approval' } })
  })

  it('1.105.0 R4: an account whose sign-in an administrator set within 7 days is not counted as an approver', async () => {
    await prodPolicy()
    const a = await prodAsset()
    const id = await prodPlanned([a])
    const [ownerRow] = await deps.db.select({ sub: people.keycloakSub }).from(people).where(eq(people.id, owner.id))
    // The admin typed a password for the owner (Admin → People) yesterday: the admin plus "the owner" could be one person.
    await deps.db.insert(accountCredentialSets).values({ keycloakSub: ownerRow!.sub, username: 'owner', kind: 'password', setBy: admin.id, at: new Date(Date.now() - 86_400_000) })
    expect((await getInfraChange(deps.db, owner, id))).toMatchObject({ can: { approve: false }, approveBlocked: 'credential_cooling' })
    await expect(approve(owner, id)).rejects.toMatchObject({ statusCode: 403, body: { reason: 'credential_cooling' } })
    await approve(pm, id)
    expect((await row(id)).state).toBe('awaiting_approval')
    // Eight days on, it counts again.
    await deps.db.update(accountCredentialSets).set({ at: new Date(Date.now() - 8 * 86_400_000) })
    expect((await getInfraChange(deps.db, owner, id)).approveBlocked).toBeNull()
    await approve(owner, id)
    expect((await row(id)).state).toBe('approved')
  })

  it('a PM who owns the asset still needs a second person; a patient-data asset needs its own owner, not an admin (D14)', async () => {
    await prodPolicy()
    const a = await prodAsset('appt-prod', { owners: [{ personId: pm.id, team: null }] })
    const id = await prodPlanned([a])
    await approve(pm, id)
    expect((await row(id)).state).toBe('awaiting_approval')
    await approve(admin, id)
    expect((await row(id)).state).toBe('approved')
    await deps.db.update(infraChanges).set({ state: 'done' }).where(eq(infraChanges.id, id))
    const p = await prodAsset('ehr-prod', { holdsPatientData: true })
    const pid = await prodPlanned([p])
    await approve(pm, pid)
    await approve(admin, pid)
    expect((await row(pid)).state).toBe('awaiting_approval')
    expect((await getInfraChange(deps.db, pm, pid)).needs).toEqual(expect.arrayContaining(['patient_data_owner', 'prod_owner:ehr-prod']))
    await approve(owner, pid)
    expect((await row(pid)).state).toBe('approved')
  })

  it('urgent changes may be approved and merged outside the window; others are recorded when merged outside it', async () => {
    await prodPolicy()
    const a = await prodAsset()
    const id = await prodPlanned([a], { by: admin, when: SAT, request: { urgent: true, urgentReason: 'ระบบนัดหมายล่ม ต้องแก้ทันที' } })
    expect(await row(id)).toMatchObject({ urgent: true, urgentBy: admin.id })
    await approve(pm, id, SAT)
    await approve(owner, id, SAT)
    await runWork(deps, sys, (ctx) => infraMrMerged(ctx, repoId, 7, { head: HEAD, merge: MERGE }, SAT))
    expect(await row(id)).toMatchObject({ state: 'applying', reason: null })
    await deps.db.update(infraChanges).set({ state: 'done' }).where(eq(infraChanges.id, id))
    const next = await prodPlanned([a])
    await approve(pm, next)
    await approve(owner, next)
    await runWork(deps, sys, (ctx) => infraMrMerged(ctx, repoId, 7, { head: HEAD, merge: MERGE }, MON_EVENING))
    expect(await row(next)).toMatchObject({ state: 'merged_unapproved', reason: 'merged_outside_window' })
    expect((await eventsOf('infra.change.merged_unapproved')).map((e) => e.reason)).toEqual(['merged_outside_window'])
  })

  it('a merge with only one approval is a merge without Yoda\'s approval; a failed pipeline starts a revert two people approve again', async () => {
    await prodPolicy()
    const a = await prodAsset()
    const id = await prodPlanned([a])
    await approve(pm, id)
    await runWork(deps, sys, (ctx) => infraMrMerged(ctx, repoId, 7, { head: HEAD, merge: MERGE }, MON))
    expect(await row(id)).toMatchObject({ state: 'merged_unapproved', reason: 'merged_without_yoda_approval' })
    await runWork(deps, sys, (ctx) => infraPipelineResult(ctx, repoId, 'main', MERGE, false))
    // The result is recorded; the state stays for the review after the fact.
    expect(await row(id)).toMatchObject({ state: 'merged_unapproved', applyResult: { ok: false } })
    const [rb] = await deps.db.select().from(infraChanges).where(eq(infraChanges.rollbackOf, id))
    expect(rb).toMatchObject({ environment: 'prod', origin: 'rollback', level: 'code', state: 'planning', urgent: true, approvals: [] })
    expect(rb!.requestReason).toContain('!7')
  })

  it('an MR touching files outside production\'s paths is refused', async () => {
    await prodPolicy()
    const id = await prodPlanned([await prodAsset()])
    fake.mrHeads.set('77/7', { sha: HEAD, files: ['envs/prod/main.tf', '.gitlab-ci.yml'] })
    await expect(approve(pm, id)).rejects.toMatchObject({ body: { reason: 'paths_out_of_scope' } })
  })

  it('a break-glass record is reviewed after the fact by a PM or an admin other than who recorded it (D12)', async () => {
    const a = await prodAsset()
    const id = await recordEmergencyChange(deps, qc, projectId, { environment: 'prod', assetIds: [a], summary: 'restarted appt prod by hand', reason: 'outage at 02:00', happenedAt: new Date().toISOString() })
    const told = await deps.db.select().from(notifications).where(eq(notifications.kind, 'infra_alert'))
    expect(told.map((n) => n.personId).sort()).toEqual([pm.id, owner.id].sort())
    expect((await getInfraChange(deps.db, pm, id))).toMatchObject({ needs: ['emergency_review'], can: { review: true }, review: null })
    await expect(reviewInfraChange(deps, owner, id, 'looks fine')).rejects.toMatchObject({ statusCode: 403 })
    await expect(reviewInfraChange(deps, pm, id, `token ${FAKE_GITLAB_TOKEN}`)).rejects.toMatchObject({ body: { reason: 'secret_value' } })
    // 1.105.0 re-review 2, N3: not a PM whose sign-in an administrator set within 7 days.
    const [pmRow] = await deps.db.select({ sub: people.keycloakSub }).from(people).where(eq(people.id, pm.id))
    const [cool] = await deps.db.insert(accountCredentialSets).values({ keycloakSub: pmRow!.sub, username: 'pm', kind: 'password', setBy: admin.id }).returning()
    expect((await getInfraChange(deps.db, pm, id)).can.review).toBe(false)
    await expect(reviewInfraChange(deps, pm, id, 'ตรวจแล้ว')).rejects.toMatchObject({ statusCode: 403, body: { reason: 'credential_cooling' } })
    await deps.db.delete(accountCredentialSets).where(eq(accountCredentialSets.id, cool!.id))
    // 1.105.0 re-review 3, F1: not whoever set the recorder's sign-in within 7 days.
    const [qcRow] = await deps.db.select({ sub: people.keycloakSub }).from(people).where(eq(people.id, qc.id))
    const [setQc] = await deps.db.insert(accountCredentialSets).values({ keycloakSub: qcRow!.sub, username: 'qc', kind: 'password', setBy: pm.id }).returning()
    expect((await getInfraChange(deps.db, pm, id)).can.review).toBe(false)
    await expect(reviewInfraChange(deps, pm, id, 'ตรวจแล้ว')).rejects.toMatchObject({ statusCode: 403, body: { reason: 'credential_set_by_you' } })
    await deps.db.delete(accountCredentialSets).where(eq(accountCredentialSets.id, setQc!.id))
    await reviewInfraChange(deps, pm, id, 'ตรวจแล้ว ตรงกับที่บันทึก')
    expect((await getInfraChange(deps.db, pm, id))).toMatchObject({ needs: [], can: { review: false }, review: { by: { id: pm.id }, note: 'ตรวจแล้ว ตรงกับที่บันทึก' } })
    await expect(reviewInfraChange(deps, admin, id, 'again')).rejects.toMatchObject({ body: { reason: 'not_reviewable' } })
    expect(await eventsOf('infra.emergency.reviewed')).toHaveLength(1)
    const own = await recordEmergencyChange(deps, pm, projectId, { environment: 'prod', assetIds: [a], summary: 'rolled back by hand', reason: 'bad deploy', happenedAt: new Date().toISOString() })
    await expect(reviewInfraChange(deps, pm, own, 'mine')).rejects.toMatchObject({ body: { reason: 'self_review' } })
    await reviewInfraChange(deps, admin, own, 'checked by the infra admin')
  })

  it('a merge while still planning is merged_unapproved: the plan run stops, admins are alerted, and a PM reviews it (review fixes 1a, 5)', async () => {
    const vm = await asset('appt-vm', { kind: 'vm', sourceKind: 'manual', sourceId: null, sourceRef: null })
    const id = await ask(dev, { assetIds: [vm], level: 'code', repoId })
    const c = await row(id)
    await claimAgentTask(deps, agentRc, c.agentTaskId!)
    await runWork(deps, sys, (ctx) => linkInfraMergeRequest(ctx, c.agentTaskId!, { url: 'https://git.example.invalid/ops/infra/-/merge_requests/7', iid: 7, path: 'ops/infra' }, HEAD))
    expect((await row(id)).state).toBe('planning')
    await runWork(deps, sys, (ctx) => infraMrMerged(ctx, repoId, 7, { head: HEAD, merge: MERGE }))
    expect(await row(id)).toMatchObject({ state: 'merged_unapproved', reason: 'merged_without_yoda_approval', mergeRequest: { mergeCommit: MERGE } })
    expect((await deps.db.select().from(agentTasks).where(eq(agentTasks.id, c.agentTaskId!)))[0]?.state).toBe('cancelled')
    expect((await eventsOf('infra.change.merged_unapproved'))[0]).toMatchObject({ reason: 'merged_without_yoda_approval', payload: { was: 'planning' } })
    const alerted = (await deps.db.select().from(notifications).where(eq(notifications.dedupeKey, `infra-unapproved:${id}`))).map((n) => n.personId)
    expect(alerted.sort()).toEqual([admin.id, pm.id, owner.id].sort())
    // Its pipeline is recorded, the state stays; never done.
    await runWork(deps, sys, (ctx) => infraPipelineResult(ctx, repoId, 'main', MERGE, true))
    expect(await row(id)).toMatchObject({ state: 'merged_unapproved', applyResult: { ok: true } })
    expect(await getInfraChange(deps.db, pm, id)).toMatchObject({ needs: ['merge_review'], can: { review: true } })
    expect((await getInfraChange(deps.db, dev, id)).can.review).toBe(false)
    await expect(reviewInfraChange(deps, dev, id, 'I merged it')).rejects.toMatchObject({ statusCode: 403 })
    await reviewInfraChange(deps, pm, id, 'merged by mistake; the change itself is fine')
    expect(await getInfraChange(deps.db, pm, id)).toMatchObject({ needs: [], review: { by: { id: pm.id } } })
    expect((await eventsOf('infra.change.reviewed'))[0]).toMatchObject({ reason: 'merged_without_yoda_approval' })
  })

  it('unreviewed emergency records and unapproved merges are reminded daily, and admins after three days (review fix 7)', async () => {
    const a = await prodAsset()
    const id = await recordEmergencyChange(deps, qc, projectId, { environment: 'prod', assetIds: [a], summary: 'restarted appt prod', reason: 'outage', happenedAt: new Date().toISOString() })
    const reminded = async () => (await deps.db.select().from(notifications).where(sql`${notifications.dedupeKey} like ${`infra-review:${id}:%`}`)).map((n) => `${n.personId}@${n.dedupeKey!.slice(-10)}`).sort()
    const now = Date.now()
    await sweepInfraChanges(deps, new Date(now + 3600_000))
    expect(await reminded()).toEqual([])
    const day1 = new Date(now + 25 * 3600_000)
    await sweepInfraChanges(deps, day1)
    await sweepInfraChanges(deps, day1)
    const d1 = day1.toISOString().slice(0, 10)
    expect(await reminded()).toEqual([`${pm.id}@${d1}`, `${owner.id}@${d1}`].sort())
    const day4 = new Date(now + 4 * 24 * 3600_000)
    await sweepInfraChanges(deps, day4)
    const d4 = day4.toISOString().slice(0, 10)
    expect(await reminded()).toEqual([`${pm.id}@${d1}`, `${owner.id}@${d1}`, `${pm.id}@${d4}`, `${owner.id}@${d4}`, `${admin.id}@${d4}`].sort())
    await reviewInfraChange(deps, pm, id, 'checked')
    await sweepInfraChanges(deps, new Date(now + 5 * 24 * 3600_000))
    expect(await reminded()).toHaveLength(5)
  })

  it('a test change never touches production files: approval refuses them, and the policy refuses overlapping globs (review fix 2)', async () => {
    await prodPolicy({ codePaths: [{ repoId, environment: 'test', paths: ['envs/**'] }, { repoId, environment: 'prod', paths: ['envs/prod/**'] }] })
    const vm = await asset('appt-vm', { kind: 'vm', sourceKind: 'manual', sourceId: null, sourceRef: null })
    const id = await planned([vm], { level: 'code', files: ['envs/test/main.tf', 'envs/prod/main.tf'] })
    await expect(approveInfraChange(deps, pm, id, (await row(id)).planHash!)).rejects.toMatchObject({ body: { reason: 'paths_touch_prod' } })
    expect((await eventsOf('infra.change.refused')).find((e) => e.reason === 'paths_touch_prod')?.payload).toMatchObject({ count: 1, files: ['envs/prod/main.tf'] })
    expect((await row(id)).state).toBe('awaiting_approval')
    const app = await makeApp({ storage: deps.storage })
    try {
      const adminTok = await login(app, 'admin', { staff: true })
      const url = `/projects/${projectId}/infra-policy`
      const policy = (test: string[]) => ({ ...basePolicy, codePaths: [{ repoId, environment: 'test', paths: test }, { repoId, environment: 'prod', paths: ['envs/prod/**'] }] })
      for (const glob of ['envs/**', '**/*.tf', 'envs/*/main.tf']) {
        const res = await app.inject({ method: 'PUT', url, headers: auth(adminTok), payload: policy([glob]) })
        expect(res.statusCode).toBe(422)
        expect(res.json()).toMatchObject({ reason: 'paths_overlap_prod' })
      }
      expect((await app.inject({ method: 'PUT', url, headers: auth(adminTok), payload: policy(['envs/test/**']) })).statusCode).toBe(200)
    } finally {
      await app.close()
    }
  })

  it('a revise keeps the requester, and neither the requester nor the reviser approves; urgency is set again by a PM or an admin (review fixes 3, 4)', async () => {
    await prodPolicy()
    const pm2 = await person('pm2')
    await deps.db.insert(projectMembers).values({ projectId, personId: pm2.id, roles: ['PM'] })
    const a = await prodAsset()
    await expect(prodPlanned([a], { request: { urgent: true, urgentReason: 'ระบบนัดหมายล่ม ต้องแก้ทันที' } })).rejects.toMatchObject({ statusCode: 403, body: { reason: 'urgent_pm_only' } })
    const id = await prodPlanned([a], { by: admin, request: { urgent: true, urgentReason: 'ระบบนัดหมายล่ม ต้องแก้ทันที' } })
    expect((await eventsOf('infra.change.urgent'))[0]).toMatchObject({ payload: { infraChangeId: id, by: admin.id } })
    await expect(reviseInfraChange(deps, dev, id, { note: 'use 8G', urgent: true, urgentReason: 'still urgent for the clinic' })).rejects.toMatchObject({ body: { reason: 'urgent_pm_only' } })
    expect((await row(id)).state).toBe('awaiting_approval')
    const next = await reviseInfraChange(deps, pm, id, { note: 'ใช้ 8G แทน' })
    expect(await row(next)).toMatchObject({ requestedBy: admin.id, revisedBy: [pm.id], urgent: false, urgentReason: null, urgentBy: null, requestReason: reason })
    // Plan the revision and check who may approve it.
    const c = await row(next)
    const { runId } = await claimAgentTask(deps, agentRc, c.agentTaskId!)
    const scope = await aiScope(deps.db, projectId)
    const named = [{ kind: 'vm' as const, name: scope.label.get(a)! }]
    await proposeInfraChange(deps, agentRc, plan(runId, { panel: null, routine: null, affectedAssets: named, changes: [{ asset: named[0]!.name, field: 'memory', from: '2G', to: '8G' }] }))
    await runWork(deps, sys, (ctx) => linkInfraMergeRequest(ctx, c.agentTaskId!, { url: 'https://git.example.invalid/ops/infra/-/merge_requests/7', iid: 7, path: 'ops/infra' }, HEAD))
    await agentSubmit(deps, agentRc, { runId, text: 'Planned.' })
    await deps.db.update(infraChanges).set({ plannedAt: new Date(MON.getTime() - 3600_000) }).where(eq(infraChanges.id, next))
    await expect(approve(pm, next)).rejects.toMatchObject({ body: { reason: 'self_approval' } })
    await expect(approve(admin, next)).rejects.toMatchObject({ body: { reason: 'self_approval' } })
    await approve(pm2, next)
    await approve(owner, next)
    expect((await row(next)).state).toBe('approved')
    // The urgent revise by a PM is attributed to them.
    await deps.db.update(infraChanges).set({ state: 'done' }).where(eq(infraChanges.id, next))
    const third = await prodPlanned([a], { by: dev })
    const fourth = await reviseInfraChange(deps, pm2, third, { note: 'now urgent', urgent: true, urgentReason: 'the clinic opens in an hour' })
    expect(await row(fourth)).toMatchObject({ requestedBy: dev.id, revisedBy: [pm2.id], urgent: true, urgentBy: pm2.id })
    expect((await eventsOf('infra.change.urgent')).map((e) => (e.payload as { by: string }).by)).toEqual([admin.id, pm2.id])
    // The admin's view counts urgent use per project; nobody else sees it.
    expect(await infraChangeSummary(deps.db, admin)).toEqual([expect.objectContaining({ projectId, urgent: 2, prodChanges: 4 })])
    await expect(infraChangeSummary(deps.db, pm)).rejects.toMatchObject({ statusCode: 403 })
  })

  it('the database counts only other people who approved this plan hash, never the requester, a reviser or the plan-run owner (review fix 6)', async () => {
    await prodPolicy()
    const a = await prodAsset()
    const id = await prodPlanned([a])
    const c = await row(id)
    const sign = (p: Me, hash = c.planHash!) => ({ personId: p.id, name: p.username, at: MON.toISOString(), planHash: hash, auto: false, prefilled: false, codeHost: 'production' as const, commit: HEAD, as: { pm: true, owner: [], admin: false }, blastRadiusAck: true })
    const force = (approvals: ReturnType<typeof sign>[], extra: Partial<typeof infraChanges.$inferInsert> = {}) =>
      deps.db.update(infraChanges).set({ approvals, state: 'approved', ...extra }).where(eq(infraChanges.id, id))
    await expect(force([sign(pm), sign(owner, 'other-hash')])).rejects.toThrow()
    await expect(force([sign(pm), sign(dev)])).rejects.toThrow()
    await expect(force([sign(pm), sign(owner)], { revisedBy: [owner.id] })).rejects.toThrow()
    // The plan run's runner belongs to dev (the requester) here; make it the owner's: the trigger refuses it too.
    await deps.db.update(runners).set({ ownerId: owner.id }).where(eq(runners.id, agentRc.runner.id))
    await expect(force([sign(pm), sign(owner)])).rejects.toMatchObject({ cause: { constraint_name: 'infra_changes_prod_guard' } })
    await deps.db.update(runners).set({ ownerId: dev.id }).where(eq(runners.id, agentRc.runner.id))
    await force([sign(pm), sign(owner)])
    expect((await row(id)).state).toBe('approved')
  })

  it('production paths and changes need the repository\'s readiness check: a protected branch and environment with approvals (review fix 1b)', async () => {
    await setPolicy({ changeWindows: [{ environment: 'prod', days: [1, 2, 3, 4, 5], start: '07:00', end: '17:00' }] })
    await expect(checkProdReadiness(deps, pm, projectId, repoId, {})).rejects.toMatchObject({ statusCode: 403 })
    let r = await checkProdReadiness(deps, admin, projectId, repoId, {})
    expect(r).toMatchObject({ ok: false, environment: 'production', branch: 'main', detail: ['branch_unprotected', 'environment_unprotected', 'no_required_approvals'], checkedBy: { id: admin.id } })
    const app = await makeApp({ storage: deps.storage })
    try {
      const adminTok = await login(app, 'admin', { staff: true })
      const url = `/projects/${projectId}/infra-policy`
      const withProd = { ...basePolicy, codePaths: [...basePolicy.codePaths, { repoId, environment: 'prod', paths: ['envs/prod/**'] }], changeWindows: [{ environment: 'prod', days: [1, 2, 3, 4, 5], start: '07:00', end: '17:00' }] }
      const refused = await app.inject({ method: 'PUT', url, headers: auth(adminTok), payload: withProd })
      expect(refused.statusCode).toBe(422)
      expect(refused.json()).toMatchObject({ reason: 'prod_not_ready', key: repoId })
      fake.protectedBranches.set('77/main', { allow_force_push: false })
      fake.protectedEnvironments.set('77/production', { required_approval_count: 0, approval_rules: [] })
      r = await checkProdReadiness(deps, admin, projectId, repoId, {})
      expect(r).toMatchObject({ ok: false, detail: ['branch_protected', 'environment_protected', 'no_required_approvals'] })
      fake.protectedEnvironments.set('77/production', { required_approval_count: 0, approval_rules: [{ required_approvals: 1 }] })
      expect((await app.inject({ method: 'POST', url: `/projects/${projectId}/infra-prod-readiness/${repoId}`, headers: auth(await login(app, 'pm', { staff: true })), payload: {} })).statusCode).toBe(403)
      expect(await checkProdReadiness(deps, admin, projectId, repoId, { environment: 'production' })).toMatchObject({ ok: true, detail: ['branch_protected', 'environment_protected'] })
      expect((await app.inject({ method: 'PUT', url, headers: auth(adminTok), payload: withProd })).statusCode).toBe(200)
      expect((await eventsOf('infra.prod.readiness_checked')).map((e) => e.reason)).toEqual(['not_ready', 'not_ready', null])
      // A later failing check blocks new production changes and approvals.
      const a = await prodAsset()
      fake.protectedBranches.delete('77/main')
      await checkProdReadiness(deps, admin, projectId, repoId, {})
      await expect(ask(dev, { assetIds: [a], environment: 'prod', level: 'code', repoId, reason })).rejects.toMatchObject({ body: { reason: 'prod_not_ready' } })
      expect(await listProdReadiness(deps.db, qc, projectId)).toEqual([expect.objectContaining({ repoId, ok: false })])
    } finally {
      await app.close()
    }
  })

  it('the production deploy job asks the gate whether its commit has two Yoda approvals (review fix 1c)', async () => {
    await prodPolicy()
    await expect(createGateToken(deps, pm, projectId, repoId)).rejects.toMatchObject({ statusCode: 403 })
    const { token, prefix } = await createGateToken(deps, admin, projectId, repoId)
    expect(token.startsWith('yoda_ig_') && token.startsWith(prefix)).toBe(true)
    const bearer = `Bearer ${token}`
    await expect(infraGate(deps, undefined, { commit: HEAD })).rejects.toMatchObject({ statusCode: 401 })
    await expect(infraGate(deps, `Bearer yoda_ig_${'A'.repeat(43)}`, { commit: HEAD })).rejects.toMatchObject({ statusCode: 401 })
    expect(await infraGate(deps, bearer, { commit: HEAD })).toMatchObject({ allowed: false, reason: 'no_approved_change' })
    const id = await prodPlanned([await prodAsset()])
    await approve(pm, id)
    expect(await infraGate(deps, bearer, { commit: HEAD })).toMatchObject({ allowed: false, reason: 'not_approved', changeId: id, approvals: 1 })
    await approve(owner, id)
    expect(await infraGate(deps, bearer, { commit: HEAD })).toMatchObject({ allowed: true, changeId: id, approvals: 2 })
    expect(await infraGate(deps, bearer, { commit: 'd'.repeat(40) })).toMatchObject({ allowed: false })
    await runWork(deps, sys, (ctx) => infraMrMerged(ctx, repoId, 7, { head: HEAD, merge: MERGE }, MON))
    const app = await makeApp({ storage: deps.storage })
    try {
      const res = await app.inject({ url: `/infra/gate?commit=${MERGE}`, headers: { authorization: bearer } })
      expect(res.json()).toMatchObject({ allowed: true, changeId: id })
      expect((await app.inject({ url: `/infra/gate?commit=${MERGE}` })).statusCode).toBe(401)
    } finally {
      await app.close()
    }
    expect((await eventsOf('infra.gate.checked')).length).toBeGreaterThanOrEqual(5)
    expect(await eventsOf('infra.gate.token_created')).toHaveLength(1)
    // A merge without the approvals: the gate refuses its commit.
    await deps.db.update(infraChanges).set({ state: 'done' }).where(eq(infraChanges.id, id))
    const other = await prodPlanned([await prodAsset('lab-prod')])
    await approve(pm, other)
    await runWork(deps, sys, (ctx) => infraMrMerged(ctx, repoId, 7, { head: HEAD, merge: 'a'.repeat(40) }, MON))
    expect(await infraGate(deps, bearer, { commit: 'a'.repeat(40) })).toMatchObject({ allowed: false, reason: 'merged_unapproved', changeId: other })
  })

  it('the change windows are an admin\'s', async () => {
    const app = await makeApp({ storage: deps.storage })
    try {
      const pmTok = await login(app, 'pm', { staff: true })
      const adminTok = await login(app, 'admin', { staff: true })
      const url = `/projects/${projectId}/infra-policy`
      const windows = [{ environment: 'prod', days: [1, 2, 3, 4, 5], start: '07:00', end: '17:00' }]
      expect((await app.inject({ method: 'PUT', url, headers: auth(pmTok), payload: { ...basePolicy, changeWindows: windows } })).statusCode).toBe(403)
      expect((await app.inject({ method: 'PUT', url, headers: auth(adminTok), payload: { ...basePolicy, changeWindows: [{ ...windows[0], end: '06:00' }] } })).statusCode).toBe(400)
      expect((await app.inject({ method: 'PUT', url, headers: auth(adminTok), payload: { ...basePolicy, changeWindows: windows } })).json()).toMatchObject({ changeWindows: windows })
    } finally {
      await app.close()
    }
  })
})

describe('records', () => {
  it('an emergency change is recorded (no secrets), and change rows are never deleted', async () => {
    const a = await asset('appt-test')
    await expect(
      recordEmergencyChange(deps, outsider, projectId, { environment: 'test', assetIds: [a], summary: 'restarted', reason: 'down', happenedAt: new Date().toISOString() }),
    ).rejects.toMatchObject({ statusCode: 404 })
    await expect(
      recordEmergencyChange(deps, qc, projectId, { environment: 'test', assetIds: [a], summary: `token ${FAKE_GITLAB_TOKEN}`, reason: 'down', happenedAt: new Date().toISOString() }),
    ).rejects.toMatchObject({ body: { reason: 'secret_value' } })
    const id = await recordEmergencyChange(deps, qc, projectId, { environment: 'test', assetIds: [a], summary: 'restarted appt-api', reason: 'down at night', happenedAt: new Date().toISOString() })
    expect(await row(id)).toMatchObject({ state: 'recorded', origin: 'emergency', level: null })
    expect((await listProjectChanges(deps.db, qc, projectId)).map((c) => c.id)).toEqual([id])
    await expect(deps.db.delete(infraChanges).where(eq(infraChanges.id, id))).rejects.toThrow()
  })

  it('the policy: a PM sets levels; only an admin changes the auto-approved list', async () => {
    const app = await makeApp({ storage: deps.storage })
    try {
      const pmTok = await login(app, 'pm', { staff: true })
      const qcTok = await login(app, 'qc', { staff: true })
      const url = `/projects/${projectId}/infra-policy`
      expect((await app.inject({ url, headers: auth(pmTok) })).json()).toEqual(basePolicy)
      const lower = { ...basePolicy, levels: { ...DEFAULT_INFRA_POLICY.levels, dev: 'code' } }
      expect((await app.inject({ method: 'PUT', url, headers: auth(qcTok), payload: lower })).statusCode).toBe(403)
      expect((await app.inject({ method: 'PUT', url, headers: auth(pmTok), payload: lower })).json()).toEqual(lower)
      expect((await app.inject({ method: 'PUT', url, headers: auth(pmTok), payload: { ...lower, autoApprove: ['reseed'] } })).statusCode).toBe(403)
      // The files changes as code may touch are the admin's too.
      expect((await app.inject({ method: 'PUT', url, headers: auth(pmTok), payload: { ...lower, codePaths: [{ repoId, environment: 'test', paths: ['**'] }] } })).statusCode).toBe(403)
      // Production stays at most "as code".
      expect((await app.inject({ method: 'PUT', url, headers: auth(pmTok), payload: { ...lower, levels: { ...lower.levels, prod: 'panel' } } })).statusCode).toBe(400)
      expect(await eventsOf('project.infra_policy_changed')).toHaveLength(1)
    } finally {
      await app.close()
    }
  })
})

describe('what the request dialog may offer (1.125.0)', () => {
  const MON = new Date('2026-11-30T03:00:00Z')
  const ways = (me: Me, ids: string[], pid: string | null = projectId, now = MON) => requestWays(deps.db, me, ids, pid, now)
  const machine = (name: string, over: Partial<typeof infraAssets.$inferInsert> = {}) => asset(name, { kind: 'vm', sourceKind: 'manual', sourceId: null, sourceRef: null, ...over })

  it('a control panel only where one runs the asset, and off for patient data', async () => {
    expect((await ways(dev, [await asset('appt-test')])).panel).toEqual({ ok: true, reason: null })
    expect((await ways(dev, [await machine('vm-test')])).panel).toBeNull()
    expect((await ways(dev, [await asset('ward-test', { holdsPatientData: true })])).panel).toMatchObject({ ok: false, reason: 'patient_data' })
    expect((await ways(dev, [await asset('appt-prod', { environment: 'prod' })])).panel).toBeNull()
  })

  it('as code: says what is missing first, and offers only the repositories that take it', async () => {
    const a = await machine('vm-test')
    const code = async (me: Me = dev, pid: string | null = projectId) => (await ways(me, [a], pid)).code
    expect(await code()).toMatchObject({ ok: true, reason: null, repoIds: [repoId], approvers: null, window: null })
    expect(await code(qc)).toMatchObject({ ok: false, reason: 'not_pm_dev' })
    expect(await code(dev, null)).toMatchObject({ ok: false, reason: 'no_project' })
    await setPolicy({ codePaths: [] })
    expect(await code()).toMatchObject({ ok: false, reason: 'no_code_paths', repoIds: [] })
    await deps.db.update(projects).set({ agentWriteRepoIds: [] }).where(eq(projects.id, projectId))
    expect(await code()).toMatchObject({ reason: 'repo_write_not_allowed' })
    await deps.db.delete(projectRepos).where(eq(projectRepos.projectId, projectId))
    expect(await code()).toMatchObject({ reason: 'no_repo' })
  })

  it('production as code: the window, the readiness check, and who approves', async () => {
    const a = await machine('appt-prod', { environment: 'prod' })
    const code = async (me: Me = dev, now = MON) => (await ways(me, [a], projectId, now)).code
    expect(await code()).toMatchObject({ ok: false, reason: 'no_change_window', window: { needed: true, set: false } })
    const paths = [...basePolicy.codePaths, { repoId, environment: 'prod' as const, paths: ['envs/prod/**'] }]
    await setPolicy({ codePaths: paths, changeWindows: [{ environment: 'prod', days: [1, 2, 3, 4, 5], start: '07:00', end: '17:00' }] })
    expect(await code()).toMatchObject({ ok: false, reason: 'prod_not_ready' })
    await deps.db.insert(infraProdReadiness).values({ repoId, environment: 'production', branch: 'main', ok: true, detail: [] })
    expect(await code()).toMatchObject({ ok: true, repoIds: [repoId], approvers: { names: ['admin', 'owner', 'pm'], missing: [] }, window: { set: true, open: true, late: false } })
    // Saturday: the next one opens Monday, after a plan made now has expired.
    expect((await code(dev, new Date('2026-12-05T03:00:00Z')))!.window).toMatchObject({ open: false, late: true })
    // The PM asks: no other PM is there to approve.
    expect((await code(pm))!.approvers!.missing).toContain('prod_pm')
    // What it offers is accepted when it is sent.
    await expect(ask(dev, { assetIds: [a], environment: 'prod', level: 'code', repoId, reason: 'ต้องเพิ่มหน่วยความจำก่อนเปิดคลินิก' })).resolves.toBeTruthy()
    expect(await code()).toMatchObject({ ok: false, reason: 'change_in_flight' })
  })

  it('a shared asset has no way through a project', async () => {
    expect(await ways(dev, [await machine('edge', { environment: 'shared' })])).toMatchObject({ panel: null, code: null, server: { ok: false } })
  })
})
