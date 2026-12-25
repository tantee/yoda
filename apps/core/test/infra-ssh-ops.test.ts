import { dryRunLogDigest, b64uEncode, ed25519PublicLine, runnerKeyFingerprint, sealAad, sealTo, type Me, type OpsJob, type OpsStepResult, type ServerPlanInput, type WebKey } from '@yoda/shared'
import { eq, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import {
  accountCredentialSets,
  infraAssetProjects,
  infraAssets,
  infraHostFacts,
  infraOpsAudit,
  infraSshJobs,
  notifications,
  people,
  projectMembers,
  serverPlanApprovals,
  projects,
  runners,
  serverPlans,
  serverRunHosts,
  serverRunSteps,
  serverRuns,
} from '../src/db/schema.js'
import { confirmHostKey, setSshHost } from '../src/infra/ssh/hosts.js'
import { cancelJobsUsing, claimSshJob, reportSshJob, sshJobActive } from '../src/infra/ssh/jobs.js'
import { aiStepOutput, approvePlan, expireDuePlan, pauseRun, opsProgress, planHashOf, proposePlan, redactStep, rejectPlan, resumeRun, startDueRuns, startRun, stopRun } from '../src/infra/ssh/ops.js'
import { addWindow, removeWindow } from '../src/infra/ssh/ops-windows.js'
import { requestServerWork, requestWays } from '../src/infra/request-ways.js'
import { planView, runLog, runView } from '../src/infra/ssh/ops-views.js'
import { confirmRunnerKey, createSite, importCredential, registerRunnerKey, revokeCredential, sealKeys } from '../src/infra/ssh/vault.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import type { RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { runWork } from '../src/work/context.js'
import { resetDb, testDb, testDeps } from './helpers.js'

/**
 * Server operations phase 2 (1.103.0): plans of typed steps, the dry run, approvals bound to the plan and dry-run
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

async function infraRunner(name: string, version = '1.103.1'): Promise<RunnerCtx & { fp: string }> {
  const { hash, prefix } = newRunnerToken()
  const [r] = await deps.db
    .insert(runners)
    .values({ name, kind: 'infra', ownerId: admin.id, accountType: null, capabilities: ['infra', 'infra-ssh'], mode: 'unattended', maxConcurrent: 1, tokenHash: hash, tokenPrefix: prefix, createdBy: admin.id, version, lastSeenAt: new Date() })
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

const result = (assetId: string, stepId: string, kind: string, phase: OpsStepResult['phase'], extra: Partial<OpsStepResult> = {}): OpsStepResult =>
  Object.assign(
    {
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
  expect: null,
    },
    extra,
  ) as OpsStepResult

/** The runner's dry run: every host ok (or as given). */
async function dryRun(planId: string, outcomes: Record<string, 'ok' | 'failed'> = {}) {
  const job = (await claimSshJob(deps, runner)) as OpsJob
  expect(job.kind).toBe('ops_check')
  expect((job as { plan: { planId: string } }).plan.planId).toBe(planId)
  const steps = job.hosts.flatMap((h) => job.plan.steps.map((s) => result(h.assetId, s.id, s.kind, 'check', { status: (outcomes[h.assetId] ?? 'ok') === 'ok' ? 'ok' : 'failed', expect: s.kind === 'apt.upgrade' ? 'install:openssl=3.0.3' : null })))
  await reportSshJob(deps, runner, { jobId: job.id, kind: 'ops_check', ok: true, hosts: job.hosts.map((h) => ({ assetId: h.assetId, outcome: outcomes[h.assetId] ?? 'ok' })), steps })
  return job
}

/** What the plan page sends: the hashes it showed and the digest of the dry-run log it loaded. */
async function seen(me: Me, planId: string) {
  const v = await planView(deps.db, me, planId)
  return { v, logDigest: await dryRunLogDigest(await runLog(deps.db, me, { planId })) }
}

async function approveAs(me: Me, planId: string, blastRadiusAck = false) {
  const { v, logDigest } = await seen(me, planId)
  return as(me, (ctx) => approvePlan(ctx, me, planId, { planHash: v.planHash, dryRunHash: v.dryRunHash!, blastRadiusAck, logDigest }))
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
    // Phase 3: production runs in a maintenance window; none is set yet.
    expect(await refused(dev, aptPlan([prod]))).toBe('no_change_window')
    expect(await refused(dev, aptPlan([stale]))).toBe('facts_stale')
    expect(await refused(dev, aptPlan([h], { steps: [step('x', 'command', { command: 'cat /etc/shadow' })] }))).toBe('command_refused')
    expect(await refused(dev, aptPlan([h], { steps: [step('x', 'command', { command: 'rm -rf /srv/data' })] }))).toBe('command_refused')
    expect(await refused(dev, aptPlan([h], { steps: [step('r', 'service.reload', { unit: 'nginx' })] }))).toBe('reload_without_config_test')
    expect(await refused(dev, aptPlan([h], { steps: [step('w', 'file.write', { path: '/etc/ssh/sshd_config', content: 'x' })] }))).toBe('protected_path')
    // Outside the folders Yoda may write (cron, systemd, ld.so.preload…: free root; review of #210, B2).
    for (const path of ['/etc/cron.d/x', '/etc/systemd/system/x.service', '/etc/ld.so.preload', '/usr/local/bin/x', '/etc/apt/apt.conf.d/99x'])
      expect(await refused(dev, aptPlan([h], { steps: [step('w', 'file.write', { path, content: 'x' })] }))).toBe('path_not_allowed')
    expect(await refused(dev, aptPlan([h], { steps: [step('s', 'service.restart', { unit: 'ssh' })] }))).toBe('unit_not_allowed')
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
    const { logDigest } = await seen(ops, planId)
    await expect(as(ops, (ctx) => approvePlan(ctx, ops, planId, { planHash: '0'.repeat(64), dryRunHash: v.dryRunHash!, blastRadiusAck: false, logDigest }))).rejects.toMatchObject({ statusCode: 409 })
    expect((await planView(deps.db, ops, planId)).can.approve).toBe(true)
    expect(await approveAs(ops, planId)).toEqual({ status: 'approved', waitingFor: [] })
    v = await planView(deps.db, dev, planId)
    expect(v).toMatchObject({ status: 'approved', can: { start: true } })
    expect(v.approvals).toMatchObject([{ personName: 'ops', decision: 'approve' }])
  })

  it('1.105.0 R4: someone whose sign-in an administrator set within 7 days approves no plan yet', async () => {
    const a = await host('test-web-01')
    await ranBefore([a])
    const planId = await as(dev, (ctx) => proposePlan(ctx, dev, aptPlan([a])))
    await dryRun(planId)
    const [o] = await deps.db.select({ sub: people.keycloakSub }).from(people).where(eq(people.id, ops.id))
    // The admin typed a temporary password for ops in Admin → People yesterday.
    await deps.db.insert(accountCredentialSets).values({ keycloakSub: o!.sub, username: 'ops', kind: 'password', setBy: admin.id, at: new Date(Date.now() - 86_400_000) })
    expect(await planView(deps.db, ops, planId)).toMatchObject({ can: { approve: false }, approveBlocked: 'credential_cooling' })
    await expect(approveAs(ops, planId)).rejects.toMatchObject({ statusCode: 403, body: { reason: 'credential_cooling' } })
    await deps.db.update(accountCredentialSets).set({ at: new Date(Date.now() - 8 * 86_400_000) })
    expect(await planView(deps.db, ops, planId)).toMatchObject({ can: { approve: true }, approveBlocked: null })
    expect(await approveAs(ops, planId)).toMatchObject({ status: 'approved' })
  })

  it('1.105.0 re-review 2, N2: a one-approver plan is not approved by whoever set the requester\'s sign-in within 7 days', async () => {
    const a = await host('test-web-01')
    await ranBefore([a])
    const planId = await as(dev, (ctx) => proposePlan(ctx, dev, aptPlan([a])))
    await dryRun(planId)
    const [d] = await deps.db.select({ sub: people.keycloakSub }).from(people).where(eq(people.id, dev.id))
    // ops typed the requester's password yesterday (ops would need to be an admin; the rule does not care who).
    await deps.db.insert(accountCredentialSets).values({ keycloakSub: d!.sub, username: 'dev', kind: 'password', setBy: ops.id, at: new Date(Date.now() - 86_400_000) })
    expect(await planView(deps.db, ops, planId)).toMatchObject({ can: { approve: false }, approveBlocked: 'credential_set_by_you' })
    await expect(approveAs(ops, planId)).rejects.toMatchObject({ statusCode: 403, body: { reason: 'credential_set_by_you' } })
    // Someone else approves it.
    expect(await approveAs(ops2, planId)).toMatchObject({ status: 'approved' })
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
    const { logDigest } = await seen(ops, planId)
    await expect(as(ops, (ctx) => approvePlan(ctx, ops, planId, { planHash: v.planHash, dryRunHash: v.dryRunHash!, blastRadiusAck: false, logDigest }, later))).rejects.toMatchObject({ body: { reason: 'plan_expired' } })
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

  it('the database keeps a plan, its hashes and its approvals as they were (L7)', async () => {
    const { planId } = await approvedPlan(1)
    await as(dev, (ctx) => startRun(ctx, dev, planId))
    const [row] = await deps.db.select().from(serverPlans).where(eq(serverPlans.id, planId))
    await expect(deps.db.update(serverPlans).set({ plan: { ...row!.plan, steps: [step('x', 'command', { command: 'echo hi' })] } }).where(eq(serverPlans.id, planId))).rejects.toThrow()
    await expect(deps.db.update(serverPlans).set({ planHash: '0'.repeat(64) }).where(eq(serverPlans.id, planId))).rejects.toThrow()
    await expect(deps.db.update(serverPlans).set({ dryRunHash: '0'.repeat(64) }).where(eq(serverPlans.id, planId))).rejects.toThrow()
    await expect(deps.db.delete(serverPlans).where(eq(serverPlans.id, planId))).rejects.toThrow()
    await expect(deps.db.delete(serverPlanApprovals)).rejects.toThrow()
    await expect(deps.db.update(serverPlanApprovals).set({ decision: 'reject' })).rejects.toThrow()
    // The run's batch carries what the dry run saw, for the runner to compare with (M1).
    const job = (await claimSshJob(deps, runner)) as Extract<OpsJob, { kind: 'ops_run' }>
    expect(job.expect[job.hosts[0]!.assetId]).toEqual({ upgrade: 'install:openssl=3.0.3' })
  })

  it('checks the hosts again when the run starts, continues and hands out a batch (M2)', async () => {
    const { ids, planId } = await approvedPlan(3)
    await deps.db.update(infraAssets).set({ holdsPatientData: true }).where(eq(infraAssets.id, ids[2]!))
    await expect(as(dev, (ctx) => startRun(ctx, dev, planId))).rejects.toMatchObject({ body: { reason: 'plan_context_changed' } })
    await deps.db.update(infraAssets).set({ holdsPatientData: false }).where(eq(infraAssets.id, ids[2]!))
    const runId = await as(dev, (ctx) => startRun(ctx, dev, planId))
    await runBatch()
    // After the canary a host moves to production: going on is refused, and a batch already queued is dropped.
    await deps.db.update(infraAssets).set({ environment: 'prod' }).where(eq(infraAssets.id, ids[1]!))
    await expect(as(ops, (ctx) => resumeRun(ctx, ops, runId))).rejects.toMatchObject({ body: { reason: 'plan_context_changed' } })
    await deps.db.update(infraAssets).set({ environment: 'test' }).where(eq(infraAssets.id, ids[1]!))
    await as(ops, (ctx) => resumeRun(ctx, ops, runId))
    await deps.db.update(infraAssets).set({ environment: 'prod' }).where(eq(infraAssets.id, ids[1]!))
    expect(await claimSshJob(deps, runner)).toBeNull()
    expect(await runView(deps.db, dev, runId)).toMatchObject({ status: 'failed', error: 'plan_context_changed' })
  })

  it('lets only the requester, an approver or an admin go on after the canary (L3)', async () => {
    const { planId } = await approvedPlan(2)
    const runId = await as(dev, (ctx) => startRun(ctx, dev, planId))
    await runBatch()
    expect((await runView(deps.db, ops2, runId)).can.resume).toBe(false)
    await expect(as(ops2, (ctx) => resumeRun(ctx, ops2, runId))).rejects.toMatchObject({ statusCode: 403 })
    await as(dev, (ctx) => resumeRun(ctx, dev, runId))
    expect((await runView(deps.db, dev, runId)).status).toBe('running')
  })

  it('hides a log row for good: vault managers and admins only, and only once (B3)', async () => {
    const { planId } = await approvedPlan(1)
    const runId = await as(dev, (ctx) => startRun(ctx, dev, planId))
    await runBatch()
    const [row] = await runLog(deps.db, dev, { runId })
    await expect(as(dev, (ctx) => redactStep(ctx, dev, row!.seq))).rejects.toMatchObject({ statusCode: 403 })
    await as(admin, (ctx) => redactStep(ctx, admin, row!.seq))
    const after = (await runLog(deps.db, dev, { runId })).find((l) => l.seq === row!.seq)!
    expect(after).toMatchObject({ redacted: true, output: '', diff: null, note: null, stepId: row!.stepId })
    await expect(deps.db.update(serverRunSteps).set({ redactedAt: null }).where(eq(serverRunSteps.id, row!.seq))).rejects.toThrow()
    expect((await deps.db.select().from(infraOpsAudit)).map((a) => a.action)).toContain('infra.ops.log.redacted')
  })

  it('hiding a dry-run row while its plan runs stops the run with log_redacted (re-review 2, nit 1)', async () => {
    // Paused after the canary: the run stops at once.
    const paused = await approvedPlan(2)
    const runId = await as(dev, (ctx) => startRun(ctx, dev, paused.planId))
    await runBatch()
    expect((await runView(deps.db, dev, runId)).status).toBe('paused')
    const [row] = await runLog(deps.db, dev, { planId: paused.planId })
    await as(admin, (ctx) => redactStep(ctx, admin, row!.seq))
    expect(await runView(deps.db, dev, runId)).toMatchObject({ status: 'stopped', error: 'log_redacted' })
    expect((await deps.db.select().from(infraOpsAudit)).filter((a) => a.action === 'infra.ops.run.stopped').map((a) => a.payload)).toEqual([{ runId, reason: 'log_redacted' }])
  })

  it('a batch on the hosts when a dry-run row is hidden finishes, then the run stops with log_redacted (nit 1)', async () => {
    const { planId } = await approvedPlan(1)
    const runId = await as(dev, (ctx) => startRun(ctx, dev, planId))
    const [row] = await runLog(deps.db, dev, { planId })
    const job = (await claimSshJob(deps, runner)) as Extract<OpsJob, { kind: 'ops_run' }>
    await as(admin, (ctx) => redactStep(ctx, admin, row!.seq))
    expect((await runView(deps.db, dev, runId)).status).toBe('stopping')
    await reportSshJob(deps, runner, { jobId: job.id, kind: 'ops_run', ok: true, hosts: job.hosts.map((h) => ({ assetId: h.assetId, outcome: 'ok' })), steps: [] })
    expect(await runView(deps.db, dev, runId)).toMatchObject({ status: 'stopped', error: 'log_redacted' })
  })
})

describe('review fixes of #210 (M3, M6, L5, L6)', () => {
  it('one open plan per host, waiting for approval included (M3)', async () => {
    const a = await host('test-web-01')
    await ranBefore([a])
    const planId = await as(dev, (ctx) => proposePlan(ctx, dev, aptPlan([a])))
    await dryRun(planId)
    expect((await planView(deps.db, dev, planId)).status).toBe('awaiting_approval')
    await expect(as(ops, (ctx) => proposePlan(ctx, ops, aptPlan([a])))).rejects.toMatchObject({ body: { reason: 'host_busy' } })
  })

  it('a high plan on a high-criticality host needs its owner or an admin (M6)', async () => {
    const a = await host('test-core-01', { criticality: 'high' })
    await ranBefore([a])
    const planId = await as(dev, (ctx) => proposePlan(ctx, dev, aptPlan([a], { steps: [step('boot', 'reboot')] })))
    await dryRun(planId)
    const v = await planView(deps.db, dev, planId)
    expect(v.plan).toMatchObject({ rule: 'two', ownerOrAdminNeededFor: [a] })
    await approveAs(ops, planId, true)
    expect(await approveAs(pm, planId, true)).toMatchObject({ status: 'awaiting_approval', waitingFor: ['owner_or_admin:' + a] })
    expect((await planView(deps.db, dev, planId)).waitingFor).toEqual(['owner_or_admin:test-core-01'])
    expect(await approveAs(admin, planId, true)).toMatchObject({ status: 'approved' })
  })

  it('ignores dry-run rows that come after the dry run ended (L5)', async () => {
    const a = await host('test-web-01')
    await ranBefore([a])
    const planId = await as(dev, (ctx) => proposePlan(ctx, dev, aptPlan([a])))
    const job = await dryRun(planId)
    const before = await planView(deps.db, dev, planId)
    await opsProgress(deps, runner, { jobId: job.id, steps: [result(a, 'update', 'apt.update', 'check', { output: 'late' })], current: [] })
    expect((await runLog(deps.db, dev, { planId })).some((l) => l.output === 'late')).toBe(false)
    expect((await planView(deps.db, dev, planId)).dryRunHash).toBe(before.dryRunHash)
  })

  it('an expired plan stays expired when the approval then fails (L6)', async () => {
    const a = await host('test-web-01')
    await ranBefore([a])
    const planId = await as(dev, (ctx) => proposePlan(ctx, dev, aptPlan([a])))
    await dryRun(planId)
    await as(ops, (ctx) => expireDuePlan(ctx, planId, new Date(Date.now() + 25 * 3_600_000)))
    expect((await planView(deps.db, dev, planId)).status).toBe('expired')
    expect((await deps.db.select().from(infraOpsAudit)).map((x) => x.action)).toContain('infra.ops.plan.expired')
  })
})

describe('re-review fixes of #210 (N1, N4, N5, N6)', () => {
  it('writes to web server config are high, and lines that make root write anywhere are refused (N1)', async () => {
    const a = await host('dev-web-01', { environment: 'dev' })
    await ranBefore([a])
    const write = (content: string) => aptPlan([a], { steps: [step('w', 'file.write', { path: '/etc/nginx/conf.d/x.conf', content })] })
    await expect(as(dev, (ctx) => proposePlan(ctx, dev, write("log_format c '* * * * * root id';\naccess_log /etc/cron.d/yoda c;\n")))).rejects.toMatchObject({ body: { reason: 'config_directive_not_allowed' } })
    const planId = await as(dev, (ctx) => proposePlan(ctx, dev, write('server_tokens off;\n')))
    await dryRun(planId)
    // Not medium any more: the requester cannot approve their own nginx change on dev.
    expect((await planView(deps.db, dev, planId)).plan).toMatchObject({ risk: 'high', rule: 'two', requesterMayApprove: false })
  })

  it('a plan past its validity holds its hosts no longer, and its validity is fixed (N4)', async () => {
    const a = await host('test-web-01')
    await ranBefore([a])
    const planId = await as(dev, (ctx) => proposePlan(ctx, dev, aptPlan([a])))
    await dryRun(planId)
    await expect(deps.db.update(serverPlans).set({ expiresAt: new Date(Date.now() + 99 * 3_600_000) }).where(eq(serverPlans.id, planId))).rejects.toThrow()
    // Make it due the way time would: a fresh plan with the same hosts is accepted and the old one is marked expired.
    await deps.db.execute(sql`alter table server_plans disable trigger server_plans_fixed`)
    await deps.db.update(serverPlans).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(serverPlans.id, planId))
    await deps.db.execute(sql`alter table server_plans enable trigger server_plans_fixed`)
    const next = await as(ops, (ctx) => proposePlan(ctx, ops, aptPlan([a])))
    expect(next).not.toBe(planId)
    expect((await planView(deps.db, dev, planId)).status).toBe('expired')
  })

  it('hiding a dry-run row cancels the open plan; approving needs the log the page loaded (N5, N6)', async () => {
    const a = await host('test-web-01')
    await ranBefore([a])
    const planId = await as(dev, (ctx) => proposePlan(ctx, dev, aptPlan([a])))
    await dryRun(planId)
    const { v } = await seen(ops, planId)
    await expect(as(ops, (ctx) => approvePlan(ctx, ops, planId, { planHash: v.planHash, dryRunHash: v.dryRunHash!, blastRadiusAck: false, logDigest: '0'.repeat(64) }))).rejects.toMatchObject({ body: { reason: 'log_not_seen' } })
    const [row] = await runLog(deps.db, ops, { planId })
    await as(admin, (ctx) => redactStep(ctx, admin, row!.seq))
    expect(await planView(deps.db, dev, planId)).toMatchObject({ status: 'cancelled' })
    await expect(approveAs(ops, planId)).rejects.toMatchObject({ body: { reason: 'plan_not_awaiting_approval' } })
    expect((await deps.db.select().from(infraOpsAudit)).map((x) => x.action)).toContain('infra.ops.plan.cancelled')
  })
})

describe('phase 3: production and shared hosts (§8.3, O4)', () => {
  beforeEach(async () => {
    // A phase 3 runner (the credential is sealed to its key already).
    await deps.db.update(runners).set({ version: '1.107.0' }).where(eq(runners.id, runner.runner.id))
    runner = { ...runner, runner: { ...runner.runner, version: '1.107.0' } }
  })
  /** A window of two hours on every day, starting `inHours` from now (Bangkok clock), never across midnight. */
  function windowAhead(inHours: number): { start: string; end: string; opens: Date } {
    const bkk = new Date(Date.now() + 7 * 3_600_000)
    let h = (bkk.getUTCHours() + inHours) % 24
    if (h > 21) h = 1
    const pad = (n: number) => String(n).padStart(2, '0')
    const opens = new Date(Date.UTC(bkk.getUTCFullYear(), bkk.getUTCMonth(), bkk.getUTCDate(), h, 0) - 7 * 3_600_000)
    while (opens.getTime() <= Date.now()) opens.setUTCDate(opens.getUTCDate() + 1)
    return { start: `${pad(h)}:00`, end: `${pad(h + 2)}:00`, opens }
  }
  const allDays = [1, 2, 3, 4, 5, 6, 7]

  async function approvedProd(opts: { window: { start: string; end: string } }) {
    await as(admin, (ctx) => addWindow(ctx, admin, { environment: 'prod', days: allDays, ...opts.window }))
    const a = await host('prod-web-01', { environment: 'prod' })
    await ranBefore([a])
    const planId = await as(ops, (ctx) => proposePlan(ctx, ops, aptPlan([a])))
    await dryRun(planId)
    return { a, planId }
  }

  it('a production plan needs a window, two approvers, and waits for the window to start', async () => {
    const w = windowAhead(3)
    const { planId } = await approvedProd({ window: w })
    let v = await planView(deps.db, ops, planId)
    expect(v.plan).toMatchObject({ risk: 'high', rule: 'two' })
    expect(v.window).toMatchObject({ needed: true, open: false, missing: [] })
    expect(await approveAs(ops2, planId, true)).toMatchObject({ status: 'awaiting_approval', waitingFor: ['approvers:1'] })
    expect(await approveAs(pm, planId, true)).toMatchObject({ status: 'approved' })
    // Outside the window: the run is queued until it opens; nothing is handed to the runner yet.
    const runId = await as(ops, (ctx) => startRun(ctx, ops, planId))
    let r = await runView(deps.db, ops, runId)
    expect(r).toMatchObject({ status: 'queued', urgent: null })
    expect(new Date(r.notBefore!).getTime()).toBe(w.opens.getTime())
    expect(await claimSshJob(deps, runner)).toBeNull()
    expect(await startDueRuns(deps, new Date(w.opens.getTime() - 60_000))).toBe(0)
    expect(await startDueRuns(deps, w.opens)).toBe(1)
    r = await runView(deps.db, ops, runId)
    expect(r.status).toBe('running')
    v = await planView(deps.db, ops, planId)
    expect(v.status).toBe('running')
    // The runner claims the batch outside the window (here: the real clock, before the opening; in life, a runner that
    // was offline until after the window): it is not handed out but waits for the next opening (review of #214, M2).
    expect(await claimSshJob(deps, runner)).toBeNull()
    r = await runView(deps.db, ops, runId)
    expect(r.status).toBe('queued')
    expect(new Date(r.notBefore!).getTime()).toBe(w.opens.getTime())
    const late = (await deps.db.select().from(infraOpsAudit).where(eq(infraOpsAudit.action, 'infra.ops.run.scheduled'))).slice(-1)[0]!
    expect(late.payload).toMatchObject({ late: true, why: 'window_closed' })
    expect((await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.kind, 'ops_run')))[0]).toMatchObject({ status: 'cancelled', error: 'window_closed' })
  })

  it('a pause survives a late claim, and a run waiting for its window can be paused (re-review of #214, R2)', async () => {
    const w = windowAhead(3)
    const { planId } = await approvedProd({ window: w })
    await approveAs(ops2, planId, true)
    await approveAs(pm, planId, true)
    const runId = await as(ops, (ctx) => startRun(ctx, ops, planId))
    expect(await startDueRuns(deps, w.opens)).toBe(1)
    // Paused while the batch's job is still queued, then the runner takes it outside the window.
    await as(ops, (ctx) => pauseRun(ctx, ops, runId))
    expect((await runView(deps.db, ops, runId)).status).toBe('pausing')
    expect(await claimSshJob(deps, runner)).toBeNull()
    let r = await runView(deps.db, ops, runId)
    expect(r.status).toBe('paused')
    // The window comes round: a paused run is not started by the sweep.
    expect(await startDueRuns(deps, new Date(w.opens.getTime() + 86_400_000))).toBe(0)
    // "Continue" runs the batch that never ran (batch 1, not 2): outside the window it waits for it again.
    await as(ops, (ctx) => resumeRun(ctx, ops, runId))
    r = await runView(deps.db, ops, runId)
    expect(r).toMatchObject({ status: 'queued', batchIndex: 0 })
    // Paused while waiting for the window: paused at once, the same batch kept.
    expect(r.can.pause).toBe(true)
    await as(ops, (ctx) => pauseRun(ctx, ops, runId))
    expect(await runView(deps.db, ops, runId)).toMatchObject({ status: 'paused', batchIndex: 0 })
    expect(await startDueRuns(deps, new Date(w.opens.getTime() + 2 * 86_400_000))).toBe(0)
    await as(ops, (ctx) => resumeRun(ctx, ops, runId))
    expect(await runView(deps.db, ops, runId)).toMatchObject({ status: 'queued', batchIndex: 0 })
  })

  it('no window ahead at the claim: the run stops with that reason, its hosts not counted as failed (re-review N2)', async () => {
    const bkk = new Date(Date.now() + 7 * 3_600_000)
    if (bkk.getUTCHours() === 23 && bkk.getUTCMinutes() > 20) return // the all-day window would be closing
    const envW = await as(admin, (ctx) => addWindow(ctx, admin, { environment: 'prod', days: allDays, start: '00:00', end: '23:59' }))
    const tagW = await as(admin, (ctx) => addWindow(ctx, admin, { tag: 'group:pacs', days: allDays, start: '00:00', end: '23:59' }))
    const a = await host('prod-web-01', { environment: 'prod' })
    const b = await host('prod-pacs-01', { environment: 'prod' }, { tags: ['group:pacs'] })
    await ranBefore([a, b])
    const planId = await as(ops, (ctx) => proposePlan(ctx, ops, aptPlan([a, b])))
    await dryRun(planId)
    await approveAs(ops2, planId, true)
    await approveAs(pm, planId, true)
    const runId = await as(ops, (ctx) => startRun(ctx, ops, planId))
    expect((await runView(deps.db, ops, runId)).status).toBe('running')
    // The windows change before the runner takes the batch: the two hosts' windows never meet any more.
    await as(admin, (ctx) => removeWindow(ctx, admin, envW))
    await as(admin, (ctx) => removeWindow(ctx, admin, tagW))
    await as(admin, (ctx) => addWindow(ctx, admin, { environment: 'prod', days: allDays, start: '01:00', end: '02:00' }))
    await as(admin, (ctx) => addWindow(ctx, admin, { tag: 'group:pacs', days: allDays, start: '03:00', end: '04:00' }))
    expect(await claimSshJob(deps, runner)).toBeNull()
    const r = await runView(deps.db, ops, runId)
    expect(r).toMatchObject({ status: 'stopped', error: 'no_window_ahead' })
    expect(r.counts.failed).toBe(0)
    expect((await deps.db.select().from(infraSshJobs).where(eq(infraSshJobs.kind, 'ops_run')))[0]).toMatchObject({ status: 'cancelled', error: 'no_window_ahead' })
  })

  it('a batch claimed inside the window goes to the runner', async () => {
    const bkk = new Date(Date.now() + 7 * 3_600_000)
    if (bkk.getUTCHours() === 23 && bkk.getUTCMinutes() > 20) return // the window would be closing
    const { planId } = await approvedProd({ window: { start: '00:00', end: '23:59' } })
    await approveAs(ops2, planId, true)
    await approveAs(pm, planId, true)
    const runId = await as(ops, (ctx) => startRun(ctx, ops, planId))
    expect((await runView(deps.db, ops, runId)).status).toBe('running')
    expect((await claimSshJob(deps, runner))?.kind).toBe('ops_run')
  })

  it('urgent: a PM of the hosts or an admin starts now, outside the window, with a reason that stays', async () => {
    const { planId } = await approvedProd({ window: windowAhead(3) })
    await approveAs(ops2, planId, true)
    await approveAs(pm, planId, true)
    expect((await planView(deps.db, pm, planId)).can.startUrgent).toBe(true)
    expect((await planView(deps.db, ops, planId)).can.startUrgent).toBe(false)
    await expect(as(ops, (ctx) => startRun(ctx, ops, planId, { urgent: { reason: 'PACS down, security fix now' } }))).rejects.toMatchObject({ body: { reason: 'urgent_pm_only' } })
    const runId = await as(pm, (ctx) => startRun(ctx, pm, planId, { urgent: { reason: 'PACS down, security fix now' } }))
    const r = await runView(deps.db, pm, runId)
    expect(r).toMatchObject({ status: 'running', urgent: { reason: 'PACS down, security fix now' } })
    expect((await deps.db.select().from(infraOpsAudit)).map((x) => x.action)).toContain('infra.ops.urgent')
    await expect(deps.db.update(serverRuns).set({ urgentReason: 'changed' }).where(eq(serverRuns.id, runId))).rejects.toThrow()
  })

  it('a run inside the window starts at once; a later batch waits when the window is closing', async () => {
    const bkk = new Date(Date.now() + 7 * 3_600_000)
    const h = bkk.getUTCHours()
    // A window open now with under 30 minutes left is "closing": the first batch already waits.
    const pad = (n: number) => String(n).padStart(2, '0')
    const end = `${pad(h)}:${pad(Math.min(59, bkk.getUTCMinutes() + 10))}`
    if (end <= `${pad(h)}:00` || bkk.getUTCMinutes() > 45) return // too close to the hour to build this window
    const { planId } = await approvedProd({ window: { start: `${pad(h)}:00`, end } })
    await approveAs(ops2, planId, true)
    await approveAs(pm, planId, true)
    const runId = await as(ops, (ctx) => startRun(ctx, ops, planId))
    expect((await runView(deps.db, ops, runId)).status).toBe('queued')
    const [audit] = (await deps.db.select().from(infraOpsAudit).where(eq(infraOpsAudit.action, 'infra.ops.run.scheduled'))).slice(-1)
    expect(audit!.payload).toMatchObject({ why: 'window_closing' })
  })

  it('a shared host: infra operators count as approvers, and the PMs of the projects on it are told', async () => {
    await as(admin, (ctx) => addWindow(ctx, admin, { environment: 'shared', days: allDays, start: '00:00', end: '23:59' }))
    const a = await host('shared-proxy-01', { environment: 'shared' })
    const [other] = await deps.db.insert(projects).values({ name: 'LIS' }).returning()
    const otherPm = await person('lis-pm')
    await deps.db.insert(projectMembers).values({ projectId: other!.id, personId: otherPm.id, roles: ['PM'] })
    await deps.db.insert(infraAssetProjects).values({ assetId: a, projectId: other!.id, relation: 'uses' })
    await ranBefore([a])
    const planId = await as(ops, (ctx) => proposePlan(ctx, ops, aptPlan([a])))
    const told = await deps.db.select().from(notifications).where(eq(notifications.personId, otherPm.id))
    expect(told.map((n) => n.kind)).toContain('infra_alert')
    await dryRun(planId)
    expect(await approveAs(operator, planId, true)).toMatchObject({ status: 'awaiting_approval' })
    expect(await approveAs(ops2, planId, true)).toMatchObject({ status: 'approved' })
  })
})

describe('phase 3: catalogue rules that need the host (O10, O15, maxFailPercent, serials)', () => {
  beforeEach(async () => {
    // A phase 3 runner (the credential is sealed to its key already).
    await deps.db.update(runners).set({ version: '1.107.0' }).where(eq(runners.id, runner.runner.id))
    runner = { ...runner, runner: { ...runner.runner, version: '1.107.0' } }
  })
  const refusedFor = async (me: Me, plan: ServerPlanInput) => {
    try {
      await as(me, (ctx) => proposePlan(ctx, me, plan))
      return null
    } catch (e) {
      return (e as { body: { reason: string; problems?: { reason: string }[] } }).body
    }
  }
  const compose = (images?: Record<string, string>) => step('up', 'compose.up', { file: '/srv/app/compose.yml', ...(images ? { images } : {}) })

  it('a compose upgrade of a stack with data needs a dump first, and a snapshot on a Proxmox VM (O10)', async () => {
    const a = await host('test-app-01', { attributes: { vmid: 120, node: 'pve1', type: 'qemu' } })
    await ranBefore([a])
    const up = compose({ app: 'registry.local/app:1.1' })
    expect((await refusedFor(ops, aptPlan([a], { steps: [up], verify: [] })))?.problems?.map((p) => p.reason)).toContain('compose_stack_not_in_facts')
    await deps.db.insert(infraHostFacts).values({
      assetId: a,
      set: 'containers',
      facts: { docker: '27.0', compose: [{ project: 'app', configFiles: '/srv/app/compose.yml', services: [{ service: 'db', image: 'postgres:16.1', state: 'running', health: 'healthy' }, { service: 'app', image: 'registry.local/app:1.0', state: 'running', health: null }] }], other: [] },
      observedAt: new Date(),
    })
    const reasons = (await refusedFor(ops, aptPlan([a], { steps: [up], verify: [] })))?.problems?.map((p) => p.reason)
    expect(reasons).toEqual(expect.arrayContaining(['dump_before_upgrade', 'snapshot_before_upgrade']))
    // A pull, then an up without pinned images, is an upgrade too (re-review N3).
    const pullUp = [step('pull', 'compose.pull', { file: '/srv/app/compose.yml' }), compose()]
    expect((await refusedFor(ops, aptPlan([a], { steps: pullUp, verify: [] })))?.problems?.map((p) => p.reason)).toContain('dump_before_upgrade')
    const ok = await as(ops, (ctx) => proposePlan(ctx, ops, aptPlan([a], { steps: [step('snap', 'vm.snapshot'), step('dump', 'db.dump', { file: '/srv/app/compose.yml', service: 'db', engine: 'postgres' }), up], verify: [] })))
    const [row] = await deps.db.select().from(serverPlans).where(eq(serverPlans.id, ok))
    expect(row!.plan.vms).toEqual({ [a]: { node: 'pve1', vmid: 120, type: 'qemu' } })
  })

  it('a patient-data host: verify by health, C-ECHO and version only; no command touching studies; the owner approves (O15)', async () => {
    const a = await host('test-pacs-01', { holdsPatientData: true })
    await ranBefore([a])
    const body = await refusedFor(ops, aptPlan([a], { verify: [{ kind: 'http.check', port: 8080, tls: false, path: '/dcm4chee-arc/ui2/', expectStatus: 200, headers: [] }] as ServerPlanInput['verify'] }))
    expect(body?.problems?.map((p) => p.reason)).toContain('check_not_allowed_on_patient_data')
    const cmd = await refusedFor(ops, aptPlan([a], { steps: [step('x', 'command', { command: 'ls /srv/pacs/storage/fs1' })], verify: [] }))
    expect(cmd?.problems?.map((p) => p.reason)).toContain('command_refused')
    // Every free command, not only those a denylist knows (review of #214, M3).
    for (const command of ['docker exec db psql -U pacs -c "select family_name from person_name"', 'docker exec db psql -c "select * from study"', 'ls /mnt/pacs/2026', 'df -h'])
      expect((await refusedFor(ops, aptPlan([a], { steps: [step('x', 'command', { command })], verify: [] })))?.problems?.map((p) => p.reason), command).toContain('command_refused')
    expect(aiStepOutput({ kind: 'apt.upgrade', output: 'Smith^John 1.2.840.1', exitCode: 0 }, true)).not.toContain('Smith')
    expect(aiStepOutput({ kind: 'apt.upgrade', output: 'tzdata upgraded', exitCode: 0 }, false)).toContain('tzdata')
    const planId = await as(ops, (ctx) => proposePlan(ctx, ops, aptPlan([a], { verify: [{ kind: 'dicom.echo', port: 11112, calledAe: 'DCM4CHEE', callingAe: 'YODA' }] as ServerPlanInput['verify'] })))
    await dryRun(planId)
    expect((await planView(deps.db, ops, planId)).plan).toMatchObject({ risk: 'high', ownerNeededFor: [a] })
  })

  it('maxFailPercent: refused on a high plan; within it the run goes on and ends done with the failed hosts listed', async () => {
    const ids: string[] = []
    for (let i = 0; i < 10; i++) ids.push(await host(`test-${i}`))
    await ranBefore(ids)
    expect((await refusedFor(ops, aptPlan([ids[0]!], { stopOn: { maxFailPercent: 10 }, steps: [step('w', 'file.write', { path: '/etc/nginx/conf.d/x.conf', content: 'x' })] })))?.reason).toBe('max_fail_not_for_high')
    const planId = await as(dev, (ctx) => proposePlan(ctx, dev, aptPlan(ids, { stopOn: { maxFailPercent: 10 }, pauseBetween: 'none' })))
    await dryRun(planId)
    await approveAs(ops, planId)
    const runId = await as(dev, (ctx) => startRun(ctx, dev, planId))
    const canary = await runBatch()
    expect(canary.failBudget).toBe(1)
    await as(ops, (ctx) => resumeRun(ctx, ops, runId))
    let job = await runBatch({ [ids[1]!]: 'failed' })
    expect(job.batch).toBe(1)
    for (;;) {
      const r = await runView(deps.db, dev, runId)
      if (r.status !== 'running') break
      job = await runBatch()
      expect(job.failBudget).toBe(0)
    }
    expect(await runView(deps.db, dev, runId)).toMatchObject({ status: 'done', error: 'some_hosts_failed', counts: { ok: 9, failed: 1 } })
  })

  it('formatting a disk: approvers type its serial (storage.format)', async () => {
    const a = await host('test-store-01')
    await ranBefore([a])
    const planId = await as(ops, (ctx) => proposePlan(ctx, ops, aptPlan([a], { steps: [step('fmt', 'storage.format', { device: '/dev/disk/by-id/scsi-0QEMU_HARDDISK_drive1', serial: 'drive1', fstype: 'xfs' })], verify: [] })))
    await dryRun(planId)
    expect((await planView(deps.db, ops2, planId)).serialsNeeded).toBe(1)
    const { v, logDigest } = await seen(ops2, planId)
    await expect(as(ops2, (ctx) => approvePlan(ctx, ops2, planId, { planHash: v.planHash, dryRunHash: v.dryRunHash!, blastRadiusAck: true, logDigest, serials: ['drive2'] }))).rejects.toMatchObject({ body: { reason: 'serials_mismatch' } })
    expect(await as(ops2, (ctx) => approvePlan(ctx, ops2, planId, { planHash: v.planHash, dryRunHash: v.dryRunHash!, blastRadiusAck: true, logDigest, serials: ['drive1'] }))).toMatchObject({ status: 'awaiting_approval' })
  })
})

describe('what the request dialog may offer (1.125.0)', () => {
  const MON = new Date('2026-11-30T03:00:00Z') // Monday 10:00 in Asia/Bangkok
  const conversations = async () => (await deps.db.execute(sql`select text as body from messages`)) as unknown as { body: string }[]

  it('a production server: over SSH, two other people, the next window; the first run on a dev server too', async () => {
    const prod = await host('pacs-prod', { environment: 'prod' })
    const w = (await requestWays(deps.db, dev, [prod], projectId, MON)).server!
    expect(w).toMatchObject({ ok: true, problems: [], rule: 'two', why: ['production', 'first_run'], window: { needed: true, set: false, open: false, nextOpen: null, late: false }, canSetWindow: false, notes: [] })
    // Never the person asking, and nobody without a right to approve.
    expect(w.approvers.names).toEqual(expect.arrayContaining(['admin', 'ops', 'ops2', 'pm']))
    expect(w.approvers.names).not.toContain('dev')
    expect(w.approvers.names).not.toContain('qc')
    expect(w.approvers.missing).toEqual([])
    expect((await requestWays(deps.db, admin, [prod], projectId, MON)).server!.canSetWindow).toBe(true)

    await as(admin, (ctx) => addWindow(ctx, admin, { environment: 'prod', tag: null, days: [1, 2, 3, 4, 5], start: '18:00', end: '22:00', note: '' }))
    expect((await requestWays(deps.db, dev, [prod], projectId, MON)).server!.window).toEqual({ needed: true, set: true, open: false, nextOpen: '2026-11-30T11:00:00.000Z', late: false })
    // From Friday night the next window opens after a plan made now has expired.
    expect((await requestWays(deps.db, dev, [prod], projectId, new Date('2026-12-04T16:00:00Z'))).server!.window).toMatchObject({ open: false, late: true })
    expect((await requestWays(deps.db, dev, [prod], projectId, new Date('2026-11-30T12:00:00Z'))).server!.window).toMatchObject({ open: true, late: false })

    const test = await host('pacs-test')
    expect((await requestWays(deps.db, dev, [test], projectId, MON)).server).toMatchObject({ rule: 'two', why: ['first_run'], window: { needed: false } })
    await ranBefore([test])
    expect((await requestWays(deps.db, dev, [test], projectId, MON)).server).toMatchObject({ rule: 'risk', why: [] })
  })

  it('with one administrator only, says what approval still needs, on a dev server\'s first run too', async () => {
    const a = await host('solo')
    await deps.db.delete(projectMembers).where(eq(projectMembers.projectId, projectId))
    await deps.db.update(people).set({ isInfraOperator: false }).where(eq(people.id, operator.id))
    const w = (await requestWays(deps.db, admin, [a], null, MON)).server!
    expect(w).toMatchObject({ ok: true, rule: 'two', why: ['first_run'] })
    expect(w.approvers.names).toEqual([])
    expect(w.approvers.missing).toContain('approvers:2')
    // The rules themselves are untouched: the plan waits for the same.
    const planId = await as(admin, (ctx) => proposePlan(ctx, admin, aptPlan([a])))
    await dryRun(planId)
    expect((await planView(deps.db, admin, planId)).waitingFor).toContain('approvers:2')
  })

  it('someone whose sign-in an administrator has just set does not count yet, and is named so', async () => {
    const a = await host('cool')
    await deps.db.insert(accountCredentialSets).values({ keycloakSub: 'sub-ops', username: 'ops', kind: 'created', setBy: admin.id })
    const w = (await requestWays(deps.db, dev, [a], projectId)).server!
    expect(w.approvers.cooling).toEqual(['ops'])
    expect(w.approvers.names).not.toContain('ops')
  })

  it('names what is unfinished, who may not, and what is no server', async () => {
    const [bare] = await deps.db.insert(infraAssets).values({ kind: 'vm', name: 'bare', environment: 'prod' }).returning()
    await deps.db.insert(infraAssetProjects).values({ assetId: bare!.id, projectId, relation: 'owns' })
    const reasons = async (me: Me, ids: string[]) => (await requestWays(deps.db, me, ids, projectId)).server?.problems.map((p) => `${p.name}:${p.reason}`)
    expect(await reasons(dev, [bare!.id])).toContain('bare:no_access_settings')
    const a = await host('ok-1')
    expect(await reasons(qc, [a])).toEqual(['ok-1:not_allowed'])
    const [db1] = await deps.db.insert(infraAssets).values({ kind: 'database', name: 'db', environment: 'test' }).returning()
    await deps.db.insert(infraAssetProjects).values({ assetId: db1!.id, projectId, relation: 'owns' })
    expect(await reasons(dev, [a, db1!.id])).toEqual(['db:not_server'])
    expect(await reasons(dev, [db1!.id])).toBeUndefined()
    const hidden = await host('hidden', { noAi: true })
    expect(await reasons(dev, [hidden])).toEqual(['hidden:no_ai'])
    const outsider = await person('outsider')
    await expect(requestWays(deps.db, outsider, [a], null)).rejects.toMatchObject({ statusCode: 404 })
  })

  it('sends the words to the person\'s own chat with the servers by id; a patient-data server is not named', async () => {
    const a = await host('pacs-prod', { environment: 'prod' })
    const p = await host('ward-db', { holdsPatientData: true })
    const goal = 'ตรวจสอบข้อมูลว่าทำไมเครื่องใช้พื้นที่เยอะ เพื่อวางแผนในการ cleanup'
    const { conversationId } = await requestServerWork(deps, dev, { assetIds: [a, p], goal })
    expect(conversationId).toBeTruthy()
    const [m] = await conversations()
    expect(m!.body).toContain(goal)
    expect(m!.body).toContain(`pacs-prod (assetId: ${a})`)
    expect(m!.body).toContain(`(assetId: ${p})`)
    expect(m!.body).not.toContain('ward-db')
    // Nothing on a server: no plan, no job.
    expect(await deps.db.select().from(serverPlans)).toHaveLength(0)
  })

  it('refuses to send what cannot work, or a secret', async () => {
    const a = await host('ok-1')
    await expect(requestServerWork(deps, qc, { assetIds: [a], goal: 'update it' })).rejects.toMatchObject({ statusCode: 403 })
    const [bare] = await deps.db.insert(infraAssets).values({ kind: 'vm', name: 'bare', environment: 'prod' }).returning()
    await expect(requestServerWork(deps, admin, { assetIds: [bare!.id], goal: 'update it' })).rejects.toMatchObject({ statusCode: 422 })
    const token = ['gl', 'pat-', 'Zx9'.repeat(8)].join('')
    await expect(requestServerWork(deps, dev, { assetIds: [a], goal: `use ${token}` })).rejects.toMatchObject({ body: { reason: 'secret_value' } })
    expect(await conversations()).toEqual([])
  })
})
