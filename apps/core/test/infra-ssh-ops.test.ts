import { b64uEncode, ed25519PublicLine, runnerKeyFingerprint, sealAad, sealTo, type Me, type OpsJob, type OpsStepResult, type ServerPlanInput, type WebKey } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import {
  infraAssetProjects,
  infraAssets,
  infraHostFacts,
  infraOpsAudit,
  infraSshJobs,
  people,
  projectMembers,
  projects,
  runners,
  serverPlans,
  serverRunHosts,
  serverRunSteps,
  serverRuns,
} from '../src/db/schema.js'
import { confirmHostKey, setSshHost } from '../src/infra/ssh/hosts.js'
import { cancelJobsUsing, claimSshJob, reportSshJob, sshJobActive } from '../src/infra/ssh/jobs.js'
import { approvePlan, opsProgress, planHashOf, proposePlan, rejectPlan, resumeRun, startRun, stopRun } from '../src/infra/ssh/ops.js'
import { planView, runLog, runView } from '../src/infra/ssh/ops-views.js'
import { confirmRunnerKey, createSite, importCredential, registerRunnerKey, revokeCredential, sealKeys } from '../src/infra/ssh/vault.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import type { RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { runWork } from '../src/work/context.js'
import { resetDb, testDb, testDeps } from './helpers.js'

/**
 * Server operations phase 2 (1.104.0): plans of typed steps, the dry run, approvals bound to the plan and dry-run
 * hashes (O7), runs by batch with stop on first failure (O8), the per-host log masked twice (O11). Runner reports are
 * simulated here; the runner's own executor is tested in apps/runner (and against a local sshd container).
 */

let deps: AppDeps
let admin: Me
let operator: Me
let ops: Me
let ops2: Me
let pm: Me
let dev: Me
let qc: Me
let owner: Me
let projectId: string
let siteId: string
let runner: RunnerCtx & { fp: string }
let credId: string

async function person(username: string, opts: { admin?: boolean; operator?: boolean } = {}): Promise<Me> {
  const [p] = await (await testDb())
    .insert(people)
    .values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true, isAdmin: opts.admin ?? false, isInfraOperator: opts.operator ?? false })
    .returning()
  return meFromPerson(p!)
}

const as = <T>(me: Me, fn: Parameters<typeof runWork<T>>[2]) => runWork(deps, { id: me.id, kind: 'person' }, fn)

async function infraRunner(name: string, version = '1.104.0'): Promise<RunnerCtx & { fp: string }> {
  const { hash, prefix } = newRunnerToken()
  const [r] = await deps.db
    .insert(runners)
    .values({ name, kind: 'infra', ownerId: admin.id, accountType: 'api-key', capabilities: ['infra', 'infra-ssh'], mode: 'unattended', maxConcurrent: 1, tokenHash: hash, tokenPrefix: prefix, createdBy: admin.id, version, lastSeenAt: new Date() })
    .returning()
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as unknown as { publicKey: WebKey; privateKey: WebKey }
  const pub = b64uEncode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)))
  const fp = await runnerKeyFingerprint(pub)
  const rc = { runner: r!, owner: admin }
  await registerRunnerKey(deps, rc, pub)
  await as(admin, (ctx) => confirmRunnerKey(ctx, r!.id, { siteId, fingerprint: fp }))
  return { ...rc, fp }
}

const ED_PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMbBjUMjKOkNf4zz1FBr3vvGaOT82AMxoAFK1x/ML6gQ test@x'
const HOST_KEY = ED_PUB.split(' ')[1]!

/** A host ready for plans: owned by the project, a login with sudo, a confirmed pin, facts read just now. */
async function host(name: string, extra: Partial<typeof infraAssets.$inferInsert> = {}, opts: { address?: string; tags?: string[]; facts?: boolean } = {}): Promise<string> {
  const [a] = await deps.db.insert(infraAssets).values({ kind: 'vm', name, environment: 'test', ...extra }).returning()
  await deps.db.insert(infraAssetProjects).values({ assetId: a!.id, projectId, relation: 'owns' })
  const address = opts.address ?? `10.20.1.${Math.floor(Math.random() * 200) + 2}`
  await as(operator, (ctx) => setSshHost(ctx, operator, a!.id, { siteId, address, port: 22, credentialId: credId, tags: opts.tags ?? [] }))
  await as(operator, (ctx) => confirmHostKey(ctx, operator, a!.id, { knownHostsLine: `${address} ssh-ed25519 ${HOST_KEY}` }))
  if (opts.facts !== false) await deps.db.insert(infraHostFacts).values({ assetId: a!.id, set: 'system', facts: {}, observedAt: new Date() })
  return a!.id
}

/** Yoda ran a plan on these hosts before (so the first-run rule does not raise the risk). */
async function ranBefore(assetIds: string[]) {
  const id = crypto.randomUUID()
  await deps.db.insert(serverPlans).values({ id, siteId, requestedBy: admin.id, status: 'finished', plan: {} as never, planHash: 'x', risk: 'low', assetIds })
  const [run] = await deps.db.insert(serverRuns).values({ planId: id, status: 'done', batchCount: 1 }).returning()
  await deps.db.insert(serverRunHosts).values(assetIds.map((assetId) => ({ runId: run!.id, assetId, batch: 0, status: 'ok' })))
}

const step = (id: string, kind: string, params: Record<string, unknown> = {}) => ({ id, kind, params, title: id, titleTh: id, why: '' }) as ServerPlanInput['steps'][number]

function aptPlan(targets: string[], extra: Partial<ServerPlanInput> = {}): ServerPlanInput {
  return {
    goal: 'Upgrade packages on the test servers',
    goalTh: 'อัปเดตแพ็กเกจเครื่องทดสอบ',
    targets,
    pauseBetween: 'none',
    steps: [step('update', 'apt.update'), step('upgrade', 'apt.upgrade')],
    verify: [{ kind: 'no-new-failed-units' }],
    expectedDowntime: { perHost: '', total: '' },
    notes: '',
    unsure: false,
    ...extra,
  }
}

const result = (assetId: string, stepId: string, kind: string, phase: OpsStepResult['phase'], extra: Partial<OpsStepResult> = {}): OpsStepResult => ({
  assetId,
  stepId,
  kind,
  phase,
  status: 'ok',
  exitCode: 0,
  changed: false,
  command: kind,
  output: '',
  diff: null,
  note: null,
  startedAt: new Date().toISOString(),
  endedAt: new Date().toISOString(),
  ...extra,
})

/** The runner's dry run: every host ok (or as given). */
async function dryRun(planId: string, outcomes: Record<string, 'ok' | 'failed'> = {}) {
  const job = (await claimSshJob(deps, runner)) as OpsJob
  expect(job.kind).toBe('ops_check')
  expect((job as { plan: { planId: string } }).plan.planId).toBe(planId)
  const steps = job.hosts.flatMap((h) => job.plan.steps.map((s) => result(h.assetId, s.id, s.kind, 'check', { status: (outcomes[h.assetId] ?? 'ok') === 'ok' ? 'ok' : 'failed' })))
  await reportSshJob(deps, runner, { jobId: job.id, kind: 'ops_check', ok: true, hosts: job.hosts.map((h) => ({ assetId: h.assetId, outcome: outcomes[h.assetId] ?? 'ok' })), steps })
  return job
}

async function approveAs(me: Me, planId: string, blastRadiusAck = false) {
  const v = await planView(deps.db, me, planId)
  return as(me, (ctx) => approvePlan(ctx, me, planId, { planHash: v.planHash, dryRunHash: v.dryRunHash!, blastRadiusAck }))
}

/** Claims the next batch and reports each host's outcome. */
async function runBatch(outcomes: Record<string, 'ok' | 'failed'> = {}) {
  const job = (await claimSshJob(deps, runner)) as Extract<OpsJob, { kind: 'ops_run' }>
  expect(job.kind).toBe('ops_run')
  const steps = job.hosts.flatMap((h) => [result(h.assetId, 'update', 'apt.update', 'run', { status: 'changed', changed: true }), result(h.assetId, 'upgrade', 'apt.upgrade', 'run', { status: (outcomes[h.assetId] ?? 'ok') === 'ok' ? 'changed' : 'failed', exitCode: (outcomes[h.assetId] ?? 'ok') === 'ok' ? 0 : 100 })])
  await reportSshJob(deps, runner, { jobId: job.id, kind: 'ops_run', ok: true, hosts: job.hosts.map((h) => ({ assetId: h.assetId, outcome: outcomes[h.assetId] ?? 'ok' })), steps })
  return job
}

beforeEach(async () => {
  await resetDb(await testDb())
  deps = await testDeps()
  admin = await person('admin', { admin: true })
  operator = await person('operator', { operator: true })
  ops = await person('ops')
  ops2 = await person('ops2')
  pm = await person('pm')
  dev = await person('dev')
  qc = await person('qc')
  owner = await person('owner')
  const [p] = await deps.db.insert(projects).values({ name: 'PACS' }).returning()
  projectId = p!.id
  await deps.db.insert(projectMembers).values([
    { projectId, personId: ops.id, roles: ['OPS'] },
    { projectId, personId: ops2.id, roles: ['OPS'] },
    { projectId, personId: pm.id, roles: ['PM'] },
    { projectId, personId: dev.id, roles: ['DEV'] },
    { projectId, personId: qc.id, roles: ['QC'] },
    { projectId, personId: owner.id, roles: ['OWNER'] },
  ])
  siteId = await as(admin, (ctx) => createSite(ctx, { name: 'DC-A', note: '', fromAddresses: ['10.20.0.15'] }))
  runner = await infraRunner('infra-a')
  credId = crypto.randomUUID()
  const keys = await sealKeys(deps.db, siteId)
  const seals = await Promise.all(keys.map(async (k) => ({ fingerprint: k.fingerprint, blob: await sealTo(k.publicKey, { kind: 'ssh_key', privateKey: 'pem' }, sealAad(credId, 'ssh_key', k.fingerprint)) })))
  await as(admin, (ctx) => importCredential(ctx, admin, { id: credId, siteId, kind: 'ssh_key', name: 'yoda-ops', loginUser: 'yoda-ops', sudoMode: 'nopasswd', scope: { kind: 'site' }, rotateDays: 180, publicKey: ED_PUB, seals }))
})

afterEach(async () => {
  await (deps.jobs as InlineJobQueue).drain()
})

describe('proposing a plan (§7.1–§7.3, phase 2 limits)', () => {
  it('refuses what the catalogue, the person or the hosts do not allow', async () => {
    const h = await host('test-web-01')
    const prod = await host('prod-web-01', { environment: 'prod' })
    const stale = await host('test-web-02', {}, { facts: false })
    const refused = async (me: Me, plan: ServerPlanInput) => {
      try {
        await as(me, (ctx) => proposePlan(ctx, me, plan))
        return null
      } catch (e) {
        return (e as { body: { reason: string } }).body.reason
      }
    }
    expect(await refused(qc, aptPlan([h]))).toBe('not_allowed')
    expect(await refused(dev, aptPlan([prod]))).toBe('production_or_shared_phase_3')
    expect(await refused(dev, aptPlan([stale]))).toBe('facts_stale')
    expect(await refused(dev, aptPlan([h], { steps: [step('x', 'command', { command: 'cat /etc/shadow' })] }))).toBe('command_refused')
    expect(await refused(dev, aptPlan([h], { steps: [step('x', 'command', { command: 'rm -rf /srv/data' })] }))).toBe('command_refused')
    expect(await refused(dev, aptPlan([h], { steps: [step('r', 'service.reload', { unit: 'nginx' })] }))).toBe('reload_without_config_test')
    expect(await refused(dev, aptPlan([h], { steps: [step('w', 'file.write', { path: '/etc/ssh/sshd_config', content: 'x' })] }))).toBe('protected_path')
    expect(await refused(dev, aptPlan([h], { notes: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789AB' }))).toBe('secret_in_plan')
    const tagged = await host('test-db-01', {}, { tags: ['no-auto-reboot'] })
    expect(await refused(dev, aptPlan([tagged], { steps: [step('boot', 'reboot')] }))).toBe('no_auto_reboot')
    // A plan with nothing wrong is accepted, and the host is then busy until it ends.
    const id = await as(dev, (ctx) => proposePlan(ctx, dev, aptPlan([h])))
    expect(await refused(ops, aptPlan([h]))).toBe('host_busy')
    const [row] = await deps.db.select().from(serverPlans).where(eq(serverPlans.id, id))
    expect(row).toMatchObject({ status: 'checking', risk: 'high' })
    expect(row!.planHash).toBe(planHashOf(row!.plan))
    // A first run is always looked at (§9): high, two approvers.
    expect(row!.plan.stepRisks.find((s) => s.stepId === 'update')).toMatchObject({ risk: 'high', reasons: expect.arrayContaining(['first_run']) })
    expect(row!.plan.rule).toBe('two')
    expect((await deps.db.select().from(infraOpsAudit)).map((a) => a.action)).toContain('infra.ops.plan.proposed')
  })

  it('computes batches: a canary, then 25% of the rest at most 5, cluster members apart', async () => {
    const ids: string[] = []
    for (let i = 0; i < 9; i++) ids.push(await host(`test-${i}`, {}, { tags: i === 1 || i === 2 ? ['cluster:pg'] : [] }))
    const id = await as(dev, (ctx) => proposePlan(ctx, dev, aptPlan(ids, { canary: ids[4] })))
    const [row] = await deps.db.select().from(serverPlans).where(eq(serverPlans.id, id))
    const batches = row!.plan.batches
    expect(batches[0]).toEqual([ids[4]])
    expect(batches.slice(1).map((b) => b.length)).toEqual([2, 2, 2, 2])
    expect(batches.some((b) => b.includes(ids[1]!) && b.includes(ids[2]!))).toBe(false)
  })
})

describe('dry run and approvals (§7.1 steps 4–5, O7)', () => {
  it('runs the dry run on a new enough runner only, keeps the masked log, and waits for one approver (medium on test)', async () => {
    const a = await host('test-web-01')
    const b = await host('test-web-02')
    await ranBefore([a, b])
    const old = await infraRunner('infra-old', '1.101.0')
    const planId = await as(dev, (ctx) => proposePlan(ctx, dev, aptPlan([a, b]), { conversationId: null }))
    // An older runner of the site leaves the dry run to a newer one.
    expect(await claimSshJob(deps, old)).toBeNull()
    const job = (await claimSshJob(deps, runner)) as Extract<OpsJob, { kind: 'ops_check' }>
    expect(job.planHash).toBe(planHashOf(job.plan))
    expect(job.hosts.map((h) => h.assetId).sort()).toEqual([a, b].sort())
    expect(job.hosts[0]).toMatchObject({ sudoMode: 'nopasswd', login: { kind: 'ssh_key' } })
    // Progress: a line that looks like a secret is hidden again by core, and audited (field only).
    expect(
      await opsProgress(deps, runner, {
        jobId: job.id,
        steps: [result(a, 'upgrade', 'apt.upgrade', 'check', { output: 'Inst openssl\npassword=Sup3rSecretValue123', note: '3 to upgrade', changed: true, status: 'changed' })],
        current: [{ assetId: b, stepId: 'upgrade' }],
      }),
    ).toEqual({ active: true })
    await reportSshJob(deps, runner, { jobId: job.id, kind: 'ops_check', ok: true, hosts: [{ assetId: a, outcome: 'ok' }, { assetId: b, outcome: 'ok' }], steps: [result(b, 'upgrade', 'apt.upgrade', 'check')] })
    const log = await runLog(deps.db, dev, { planId })
    expect(log.map((l) => l.output).join('\n')).not.toContain('Sup3rSecretValue123')
    expect(log.find((l) => l.assetId === a)!.output).toContain('[hidden: looks like a secret]')
    expect((await deps.db.select().from(infraOpsAudit)).map((x) => x.action)).toEqual(expect.arrayContaining(['infra.secret_rejected', 'infra.ops.plan.dry_run', 'infra.credential.used']))

    let v = await planView(deps.db, dev, planId)
    expect(v).toMatchObject({ status: 'awaiting_approval', waitingFor: ['approvers:1'], plan: { risk: 'medium', rule: 'one', requesterMayApprove: false } })
    expect(v.dryRun.find((d) => d.assetId === a)!.steps[0]).toMatchObject({ stepId: 'upgrade', note: '3 to upgrade', changed: true })
    expect(v.can).toMatchObject({ approve: false, reject: true, start: false })
    // The requester may not approve their own medium plan on test; QC is no approver; a stale hash is refused.
    await expect(approveAs(dev, planId)).rejects.toMatchObject({ body: { reason: 'requester_may_not_approve' } })
    await expect(approveAs(qc, planId)).rejects.toMatchObject({ statusCode: 404 })
    await expect(as(ops, (ctx) => approvePlan(ctx, ops, planId, { planHash: '0'.repeat(64), dryRunHash: v.dryRunHash!, blastRadiusAck: false }))).rejects.toMatchObject({ statusCode: 409 })
    expect((await planView(deps.db, ops, planId)).can.approve).toBe(true)
    expect(await approveAs(ops, planId)).toEqual({ status: 'approved', waitingFor: [] })
    v = await planView(deps.db, dev, planId)
    expect(v).toMatchObject({ status: 'approved', can: { start: true } })
    expect(v.approvals).toMatchObject([{ personName: 'ops', decision: 'approve' }])
  })

  it('low risk: the requester confirms with one click, nobody else', async () => {
    const a = await host('test-web-01')
    await ranBefore([a])
    const planId = await as(dev, (ctx) => proposePlan(ctx, dev, aptPlan([a], { steps: [step('update', 'apt.update')], verify: [] })))
    await dryRun(planId)
    expect((await planView(deps.db, dev, planId)).plan).toMatchObject({ risk: 'low', rule: 'confirm' })
    await expect(approveAs(ops, planId)).rejects.toMatchObject({ body: { reason: 'requester_confirms' } })
    expect(await approveAs(dev, planId)).toEqual({ status: 'approved', waitingFor: [] })
  })

  it('medium on dev: the requester may approve their own plan', async () => {
    const a = await host('dev-web-01', { environment: 'dev' })
    await ranBefore([a])
    const planId = await as(dev, (ctx) => proposePlan(ctx, dev, aptPlan([a])))
    await dryRun(planId)
    expect((await planView(deps.db, dev, planId)).plan.requesterMayApprove).toBe(true)
    expect(await approveAs(dev, planId)).toMatchObject({ status: 'approved' })
  })

  it('high: two approvers, neither the requester, an OPS or PM among them, the blast radius ticked, and a patient-data host its own owner', async () => {
    const a = await host('test-pacs-01', { holdsPatientData: true })
    await ranBefore([a])
    const planId = await as(dev, (ctx) => proposePlan(ctx, dev, aptPlan([a])))
    await dryRun(planId)
    const v = await planView(deps.db, dev, planId)
    expect(v.plan).toMatchObject({ risk: 'high', rule: 'two', blastRadiusAck: true, ownerNeededFor: [a] })
    // DEV approves medium only; the blast radius must be ticked.
    await expect(approveAs(dev, planId, true)).rejects.toMatchObject({ statusCode: 403 })
    await expect(approveAs(ops, planId, false)).rejects.toMatchObject({ body: { reason: 'blast_radius_ack_required' } })
    expect(await approveAs(ops, planId, true)).toMatchObject({ status: 'awaiting_approval', waitingFor: ['approvers:1', 'owner:' + a] })
    await expect(approveAs(ops, planId, true)).rejects.toMatchObject({ body: { reason: 'already_approved' } })
    // A second OPS is two people, but the patient-data host's owner has not approved: an admin does not stand in.
    expect(await approveAs(admin, planId, true)).toMatchObject({ status: 'awaiting_approval', waitingFor: ['owner:' + a] })
    expect((await planView(deps.db, dev, planId)).waitingFor).toEqual(['owner:test-pacs-01'])
    expect(await approveAs(owner, planId, true)).toMatchObject({ status: 'approved', waitingFor: [] })
  })

  it('a failed dry run takes the plan back; a rejected plan ends', async () => {
    const a = await host('test-web-01')
    const b = await host('test-web-02')
    await ranBefore([a, b])
    const planId = await as(dev, (ctx) => proposePlan(ctx, dev, aptPlan([a, b])))
    await dryRun(planId, { [b]: 'failed' })
    expect(await planView(deps.db, dev, planId)).toMatchObject({ status: 'check_failed', can: { recheck: true, approve: false } })
    const again = await as(dev, (ctx) => proposePlan(ctx, dev, aptPlan([a])))
    await dryRun(again)
    await as(ops, (ctx) => rejectPlan(ctx, ops, again, 'not this week'))
    expect((await planView(deps.db, dev, again)).status).toBe('rejected')
    await expect(as(dev, (ctx) => startRun(ctx, dev, again))).rejects.toMatchObject({ body: { reason: 'plan_not_approved' } })
  })

  it('expires 24 hours after the dry run', async () => {
    const a = await host('test-web-01')
    await ranBefore([a])
    const planId = await as(dev, (ctx) => proposePlan(ctx, dev, aptPlan([a])))
    await dryRun(planId)
    const v = await planView(deps.db, ops, planId)
    const later = new Date(Date.now() + 25 * 3_600_000)
    await expect(as(ops, (ctx) => approvePlan(ctx, ops, planId, { planHash: v.planHash, dryRunHash: v.dryRunHash!, blastRadiusAck: false }, later))).rejects.toMatchObject({ body: { reason: 'plan_expired' } })
  })
})

describe('runs by batch (§8.2, O8)', () => {
  async function approvedPlan(n: number) {
    const ids: string[] = []
    for (let i = 0; i < n; i++) ids.push(await host(`test-${i}`))
    await ranBefore(ids)
    const planId = await as(dev, (ctx) => proposePlan(ctx, dev, aptPlan(ids), { conversationId: null }))
    await dryRun(planId)
    await approveAs(ops, planId)
    return { ids, planId }
  }

  it('runs the canary, waits for a person, then the batches; stops on the first failure and summarises', async () => {
    const { ids, planId } = await approvedPlan(6)
    // QC may not start it; the requester may.
    await expect(as(qc, (ctx) => startRun(ctx, qc, planId))).rejects.toMatchObject({ statusCode: 403 })
    const runId = await as(dev, (ctx) => startRun(ctx, dev, planId))
    const canary = await runBatch()
    expect(canary.hosts.map((h) => h.assetId)).toEqual([ids[0]])
    expect(canary.batch).toBe(0)
    // Medium plan: a person continues after the canary.
    let r = await runView(deps.db, dev, runId)
    expect(r).toMatchObject({ status: 'paused', batchIndex: 0, batchCount: 4, counts: { ok: 1, waiting: 5 }, can: { resume: true, stop: true } })
    expect(await claimSshJob(deps, runner)).toBeNull()
    await as(ops, (ctx) => resumeRun(ctx, ops, runId))
    const second = await runBatch()
    expect(second.batch).toBe(1)
    expect(second.hosts).toHaveLength(2)
    // No pause between the next batches; the third fails on one host.
    const third = await runBatch({ [ids[3]!]: 'failed' })
    expect(third.batch).toBe(2)
    r = await runView(deps.db, dev, runId)
    expect(r).toMatchObject({ status: 'failed', error: 'stopped_on_failure', counts: { ok: 4, failed: 2 } })
    expect(r.hosts.find((h) => h.assetId === ids[5])).toMatchObject({ status: 'skipped' })
    expect(await claimSshJob(deps, runner).then((j) => j?.kind)).toBe('facts')
    await (deps.jobs as InlineJobQueue).drain()
    const [run] = await deps.db.select().from(serverRuns).where(eq(serverRuns.id, runId))
    expect(run!.summary).toMatch(/^สำเร็จ 4 เครื่อง, ล้มเหลว 1 เครื่อง, ไม่ได้รัน 1 เครื่อง/)
    const actions = (await deps.db.select().from(infraOpsAudit)).map((a) => a.action)
    expect(actions).toEqual(expect.arrayContaining(['infra.ops.run.started', 'infra.ops.run.batch', 'infra.ops.step', 'infra.ops.run.paused', 'infra.ops.run.finished']))
    expect((await planView(deps.db, dev, planId)).status).toBe('finished')
    // The log rows are append-only.
    await expect(deps.db.update(serverRunSteps).set({ output: 'x' })).rejects.toThrow()
  })

  it('a stop lets the current step finish and starts nothing new', async () => {
    const { planId } = await approvedPlan(3)
    const runId = await as(dev, (ctx) => startRun(ctx, dev, planId))
    const job = (await claimSshJob(deps, runner)) as Extract<OpsJob, { kind: 'ops_run' }>
    expect(await sshJobActive(deps.db, runner, job.id)).toBe(true)
    await as(ops, (ctx) => stopRun(ctx, ops, runId))
    expect(await sshJobActive(deps.db, runner, job.id)).toBe(false)
    expect((await opsProgress(deps, runner, { jobId: job.id, steps: [], current: [] })).active).toBe(false)
    await reportSshJob(deps, runner, { jobId: job.id, kind: 'ops_run', ok: true, hosts: [{ assetId: job.hosts[0]!.assetId, outcome: 'stopped' }], steps: [] })
    expect(await runView(deps.db, dev, runId)).toMatchObject({ status: 'stopped', error: 'stopped_by_person', counts: { stopped: 3 } })
  })

  it('revoking the login cancels the batch; steps that already ran stay in the log', async () => {
    const { planId } = await approvedPlan(1)
    const runId = await as(dev, (ctx) => startRun(ctx, dev, planId))
    const job = (await claimSshJob(deps, runner)) as Extract<OpsJob, { kind: 'ops_run' }>
    await as(admin, (ctx) => revokeCredential(ctx, admin, credId))
    expect(await runView(deps.db, dev, runId)).toMatchObject({ status: 'stopped' })
    const h = job.hosts[0]!.assetId
    expect(await reportSshJob(deps, runner, { jobId: job.id, kind: 'ops_run', ok: true, hosts: [{ assetId: h, outcome: 'stopped' }], steps: [result(h, 'update', 'apt.update', 'run', { status: 'changed' })] })).toEqual({ status: 'cancelled' })
    expect((await runLog(deps.db, dev, { runId })).map((l) => l.stepId)).toEqual(['update'])
    expect(cancelJobsUsing).toBeTypeOf('function')
  })

  it('refuses a job whose plan no longer matches its hash', async () => {
    const { planId } = await approvedPlan(1)
    await as(dev, (ctx) => startRun(ctx, dev, planId))
    const [row] = await deps.db.select().from(serverPlans).where(eq(serverPlans.id, planId))
    await deps.db.update(serverPlans).set({ plan: { ...row!.plan, steps: [step('x', 'command', { command: 'echo hi' })] } }).where(eq(serverPlans.id, planId))
    expect(await claimSshJob(deps, runner)).toBeNull()
    expect((await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.kind, 'ops_run')))[0]!.status).toBe('failed')
  })
})
