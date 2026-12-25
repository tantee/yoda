import { randomUUID } from 'node:crypto'
import { InfraImport, dryRunLogDigest, b64uEncode, runnerKeyFingerprint, sealAad, sealTo, type Me, type OpsJob, type OpsStepResult, type RunLogEntry, type ServerPlanInput, type ServerPlanView, type WebKey } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { accountCredentialSets, departmentSettings, infraAssetProjects, infraAssets, infraHostFacts, infraLinks, infraOpsAudit, infraPatientMarksLifted, infraSources, infraSshHosts, notifications, people, projectMembers, projects, runners, serverPlanApprovals, serverPlans, serverRunHosts, serverRuns, settingsAudit } from '../src/db/schema.js'
import { reportSnapshot } from '../src/infra/collect.js'
import { deleteAssetForever, importAssets } from '../src/infra/service.js'
import { requestWays } from '../src/infra/request-ways.js'
import { confirmHostKey, setSshHost } from '../src/infra/ssh/hosts.js'
import { claimSshJob, reportSshJob } from '../src/infra/ssh/jobs.js'
import { approvePlan, startDueRuns, waitingFor } from '../src/infra/ssh/ops.js'
import { addWindow } from '../src/infra/ssh/ops-windows.js'
import { confirmRunnerKey, createSite, importCredential, registerRunnerKey, sealKeys } from '../src/infra/ssh/vault.js'
import type { InlineJobQueue } from '../src/jobs/queue.js'
import type { RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { masterKey } from '../src/settings/crypto.js'
import { SettingsStore } from '../src/settings/store.js'
import { runWork } from '../src/work/context.js'
import { resetDb, testDb } from './helpers.js'
import { signToken } from './jwt.js'
import { login, makeApp } from './support.js'

/**
 * The "one admin" setting (1.126.0, owner's decision of 2026-12-25), through the routes a signed-in person uses: off by
 * default, admins only, never for patient data nor for formatting a disk, never from anything but the page.
 */

let app: FastifyInstance
let boss: Me
let projectId: string
let siteId: string
let credId: string
let runner: RunnerCtx

const now = () => Math.floor(Date.now() / 1000)
/** A page's token: `signedIn` seconds ago (null: the token does not say), `claims` for the odd ones. */
const token = (username: string, signedIn: number | null = 30, claims: Record<string, unknown> = {}) =>
  signToken({ sub: `sub-${username}`, preferred_username: username, name: username, groups: ['/it-dev'], ...(signedIn === null ? {} : { auth_time: now() - signedIn }), ...claims })

async function call(as: string | { token: string }, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: object) {
  const bearer = typeof as === 'string' ? await token(as) : as.token
  const res = await app.inject({ method, url, headers: { authorization: `Bearer ${bearer}` }, ...(payload ? { payload } : {}) })
  return { status: res.statusCode, body: res.body ? res.json() : null }
}

async function person(username: string, set: Partial<typeof people.$inferInsert> = {}): Promise<Me> {
  const { id } = await login(app, username, { staff: true })
  const [p] = await app.deps.db.update(people).set({ lastSeenStaff: true, ...set }).where(eq(people.id, id)).returning()
  return meFromPerson(p!)
}
const as = <T>(me: Me, fn: Parameters<typeof runWork<T>>[2]) => runWork(app.deps, { id: me.id, kind: 'person' }, fn)

const ED_PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMbBjUMjKOkNf4zz1FBr3vvGaOT82AMxoAFK1x/ML6gQ test@x'
let hosts = 0
async function host(name: string, extra: Partial<typeof infraAssets.$inferInsert> = {}): Promise<string> {
  const db = app.deps.db
  const [a] = await db.insert(infraAssets).values({ kind: 'vm', name, environment: 'test', ...extra }).returning()
  await db.insert(infraAssetProjects).values({ assetId: a!.id, projectId, relation: 'owns' })
  const address = `10.20.1.${++hosts + 1}`
  await as(boss, (ctx) => setSshHost(ctx, boss, a!.id, { siteId, address, port: 22, credentialId: credId, tags: [] }))
  await as(boss, (ctx) => confirmHostKey(ctx, boss, a!.id, { knownHostsLine: `${address} ${ED_PUB.replace(' test@x', '')}` }))
  await db.insert(infraHostFacts).values({ assetId: a!.id, set: 'system', facts: {}, observedAt: new Date() })
  return a!.id
}
/** Yoda ran on it before, so the first-run rule does not raise the risk. */
async function ranBefore(assetId: string) {
  const id = randomUUID()
  await app.deps.db.insert(serverPlans).values({ id, siteId, requestedBy: boss.id, status: 'finished', plan: {} as never, planHash: 'x', risk: 'low', assetIds: [assetId] })
  const [run] = await app.deps.db.insert(serverRuns).values({ planId: id, status: 'done', batchCount: 1 }).returning()
  await app.deps.db.insert(serverRunHosts).values({ runId: run!.id, assetId, batch: 0, status: 'ok' })
}

const step = (id: string, kind: string, params: Record<string, unknown> = {}) => ({ id, kind, params, title: id, titleTh: id, why: '' }) as ServerPlanInput['steps'][number]
const UPGRADE = [step('update', 'apt.update'), step('upgrade', 'apt.upgrade')]
const FORMAT = [step('fmt', 'storage.format', { device: '/dev/disk/by-id/scsi-0QEMU_HARDDISK_drive1', serial: 'drive1', fstype: 'xfs' })]

const result = (assetId: string, s: { id: string; kind: string }, phase: OpsStepResult['phase']): OpsStepResult => ({
  assetId, stepId: s.id, kind: s.kind as never, phase, status: 'ok', exitCode: 0, changed: false, command: s.kind, output: '', diff: null, note: null, expect: null, space: null, startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
}) as OpsStepResult

/** The runner takes the next job and reports every host ok. */
async function work(kind: 'ops_check' | 'ops_run') {
  const job = (await claimSshJob(app.deps, runner)) as OpsJob | null
  if (!job) return null
  expect(job.kind).toBe(kind)
  await reportSshJob(app.deps, runner, { jobId: job.id, kind, ok: true, hosts: job.hosts.map((h) => ({ assetId: h.assetId, outcome: 'ok' })), steps: job.hosts.flatMap((h) => job.plan.steps.map((s) => result(h.assetId, s, kind === 'ops_check' ? 'check' : 'run'))) })
  return job
}

/** A plan `who` asked for, dry-run and waiting. */
async function plan(who: string, targets: string[], steps = UPGRADE): Promise<string> {
  const res = await call(who, 'POST', '/infra/ops/plans', { goal: 'Upgrade packages', goalTh: 'อัปเดตแพ็กเกจ', targets, pauseBetween: 'none', steps, verify: [], expectedDowntime: { perHost: '', total: '' }, notes: '', unsure: false })
  expect(res, JSON.stringify(res.body)).toMatchObject({ status: 201 })
  await work('ops_check')
  return res.body.id as string
}
const view = async (who: string, id: string) => (await call(who, 'GET', `/infra/ops/plans/${id}`)).body as ServerPlanView
/** What the plan page sends after it loaded the plan and the whole dry-run log. */
async function seen(who: string, id: string) {
  const v = await view(who, id)
  const log = (await call(who, 'GET', `/infra/ops/plans/${id}/log`)).body as RunLogEntry[]
  return { planHash: v.planHash, dryRunHash: v.dryRunHash!, blastRadiusAck: true, logDigest: await dryRunLogDigest(log) }
}
const REASON = 'only admin here, checked the dry run myself'
const alone = async (who: string, id: string, over: Record<string, unknown> = {}, bearer: string | { token: string } = who) =>
  call(bearer, 'POST', `/infra/ops/plans/${id}/approve`, { ...(await seen(who, id)), alone: { reason: REASON }, ...over })
const turn = (on: boolean, who: string | { token: string } = 'boss') => call(who, 'PUT', '/infra/ops/one-admin', { on })
const stored = async () => !!(await app.deps.db.select({ since: departmentSettings.oneAdminSince }).from(departmentSettings))[0]?.since
const opsRows = (action: string) => app.deps.db.select().from(infraOpsAudit).where(eq(infraOpsAudit.action, action))

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  hosts = 0
  const store = await SettingsStore.open({ db, env: {}, masterKey: { status: 'ok', key: masterKey(Buffer.alloc(32, 0x5a)) }, log: { warn: vi.fn(), info: vi.fn() }, channel: `settings_test_${randomUUID().slice(0, 8)}` })
  app = await makeApp({ settings: store })
  // The first admin of a new install: made by signing in (nobody set their sign-in from Admin → People).
  boss = await person('boss')
  expect(boss.isAdmin).toBe(true)
  const [p] = await db.insert(projects).values({ name: 'PACS' }).returning()
  projectId = p!.id
  siteId = await as(boss, (ctx) => createSite(ctx, { name: 'DC-A', note: '', fromAddresses: ['10.20.0.15'] }))
  const { hash, prefix } = newRunnerToken()
  const [r] = await db.insert(runners).values({ name: 'infra-a', kind: 'infra', ownerId: boss.id, accountType: null, capabilities: ['infra', 'infra-ssh'], mode: 'unattended', maxConcurrent: 1, tokenHash: hash, tokenPrefix: prefix, createdBy: boss.id, version: '1.107.0', lastSeenAt: new Date() }).returning()
  runner = { runner: r!, owner: boss }
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as unknown as { publicKey: WebKey }
  const pub = b64uEncode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey as never)))
  await registerRunnerKey(app.deps, runner, pub)
  await as(boss, async (ctx) => confirmRunnerKey(ctx, r!.id, { siteId, fingerprint: await runnerKeyFingerprint(pub) }))
  credId = randomUUID()
  const seals = await Promise.all((await sealKeys(db, siteId)).map(async (k) => ({ fingerprint: k.fingerprint, blob: await sealTo(k.publicKey, { kind: 'ssh_key', privateKey: 'pem' }, sealAad(credId, 'ssh_key', k.fingerprint)) })))
  await as(boss, (ctx) => importCredential(ctx, boss, { id: credId, siteId, kind: 'ssh_key', name: 'yoda-ops', loginUser: 'yoda-ops', sudoMode: 'nopasswd', scope: { kind: 'site' }, rotateDays: 180, publicKey: ED_PUB, seals }))
})
afterEach(async () => {
  await (app.deps.jobs as InlineJobQueue).drain()
  await app.close()
})

describe('the setting', () => {
  it('is off by default; only an admin reads or changes it', async () => {
    await person('ops')
    expect(await call('boss', 'GET', '/infra/ops/one-admin')).toEqual({ status: 200, body: { on: false } })
    expect((await call('ops', 'GET', '/infra/ops/one-admin')).status).toBe(403)
    expect((await turn(true, 'ops')).status).toBe(403)
    expect(await stored()).toBe(false)
  })

  it('needs a recent sign-in to turn on, not to turn off', async () => {
    expect(await turn(true, { token: await token('boss', 3600) })).toMatchObject({ status: 401, body: { error: 'reauth_required' } })
    expect(await turn(true, { token: await token('boss', null) })).toMatchObject({ status: 401, body: { error: 'reauth_required' } })
    expect(await stored()).toBe(false)
    expect(await turn(true)).toEqual({ status: 200, body: { on: true } })
    expect(await turn(false, { token: await token('boss', 3600) })).toEqual({ status: 200, body: { on: false } })
    expect(await stored()).toBe(false)
  })

  it('is in the settings audit log with the old and new value, and every admin is told; saving the same says nothing', async () => {
    const second = await person('second', { isAdmin: true })
    const staff = await person('ops')
    await turn(true)
    await turn(true)
    await turn(false)
    const rows = await app.deps.db.select().from(settingsAudit).where(eq(settingsAudit.action, 'infra.one_admin_approval')).orderBy(settingsAudit.id)
    expect(rows.map((r) => [r.actorPerson, r.newValue])).toEqual([[boss.id, { from: false, to: true }], [boss.id, { from: true, to: false }]])
    // The Security page's "recent changes" show it.
    const page = (await call('boss', 'GET', '/admin/settings/audit?category=security&limit=10')).body as { entries: { action: string }[] }
    expect(page.entries.map((e) => e.action)).toEqual(['infra.one_admin_approval', 'infra.one_admin_approval'])
    const told = async (id: string) => (await app.deps.db.select().from(notifications).where(and(eq(notifications.personId, id), eq(notifications.kind, 'security_alert')))).length
    expect([await told(boss.id), await told(second.id), await told(staff.id)]).toEqual([2, 2, 0])
  })
})

describe('approving alone', () => {
  it('off: the admin who asked may not, whatever they send', async () => {
    const id = await plan('boss', [await host('web-1')])
    expect(await view('boss', id)).toMatchObject({ can: { approve: false, approveAlone: false }, oneAdmin: { on: false, never: null }, tooFew: { names: [], cooling: [] } })
    expect(await alone('boss', id)).toMatchObject({ status: 403, body: { reason: 'requester_may_not_approve' } })
    expect(await app.deps.db.select().from(serverPlanApprovals)).toEqual([])
  })

  it('on: approves a first run alone, marked so in the plan, the run and the audit log', async () => {
    await turn(true)
    const id = await plan('boss', [await host('web-1')])
    expect(await view('boss', id)).toMatchObject({ plan: { rule: 'two' }, can: { approve: false, approveAlone: true } })
    expect(await alone('boss', id)).toMatchObject({ status: 200, body: { status: 'approved', waitingFor: [] } })
    expect(await view('boss', id)).toMatchObject({ status: 'approved', aloneVoid: false, can: { start: true, approveAlone: false }, approvals: [{ personName: 'boss', decision: 'approve', alone: true, reason: REASON }] })
    const [approved] = await opsRows('infra.ops.plan.approved')
    expect(approved).toMatchObject({ actorId: boss.id, payload: { planId: id, approvedAlone: true, reason: REASON } })
    expect(approved!.summary).toContain('อนุมัติคนเดียว')
    const { body } = await call('boss', 'POST', `/infra/ops/plans/${id}/start`, {})
    expect((await call('boss', 'GET', `/infra/ops/runs/${body.runId}`)).body).toMatchObject({ approvedAlone: { byName: 'boss', reason: REASON } })
    const [started] = await opsRows('infra.ops.run.started')
    expect(started!.payload).toMatchObject({ approvedAlone: true })
    expect(await work('ops_run')).toMatchObject({ kind: 'ops_run' })
  })

  it('on: a production plan still waits for its window; the urgent start still needs its reason', async () => {
    await turn(true)
    const prod = await host('prod-1', { environment: 'prod' })
    // A window that is closed now: tomorrow's day of the week only.
    const tomorrow = new Date(Date.now() + 86_400_000 + 7 * 3_600_000).getUTCDay() || 7 // Sunday is 7
    await as(boss, (ctx) => addWindow(ctx, boss, { environment: 'prod', days: [tomorrow], start: '00:00', end: '23:59' }))
    const id = await plan('boss', [prod])
    expect(await alone('boss', id)).toMatchObject({ status: 200, body: { status: 'approved' } })
    expect((await call('boss', 'POST', `/infra/ops/plans/${id}/start`, { urgent: { reason: 'x' } })).status).toBe(400)
    const { body } = await call('boss', 'POST', `/infra/ops/plans/${id}/start`, {})
    expect((await call('boss', 'GET', `/infra/ops/runs/${body.runId}`)).body).toMatchObject({ status: 'queued', approvedAlone: { byName: 'boss' } })
    expect(await work('ops_run')).toBeNull()
  })

  it('on: a medium plan on a test server too; on dev the ordinary approval stays as it was', async () => {
    await turn(true)
    const t = await host('test-1')
    const d = await host('dev-1', { environment: 'dev' })
    await ranBefore(t)
    await ranBefore(d)
    const medium = await plan('boss', [t])
    expect(await view('boss', medium)).toMatchObject({ plan: { rule: 'one' }, can: { approve: false, approveAlone: true } })
    expect(await alone('boss', medium, { alone: undefined })).toMatchObject({ status: 403, body: { reason: 'requester_may_not_approve' } })
    expect(await alone('boss', medium)).toMatchObject({ status: 200, body: { status: 'approved' } })
    const dev = await plan('boss', [d])
    expect(await view('boss', dev)).toMatchObject({ can: { approve: true, approveAlone: false } })
    expect(await alone('boss', dev)).toMatchObject({ status: 422, body: { reason: 'alone_not_needed' } })
    expect(await alone('boss', dev, { alone: undefined })).toMatchObject({ status: 200, body: { status: 'approved' } })
    expect((await view('boss', dev)).approvals).toMatchObject([{ alone: false }])
  })

  it('on: someone who is not an admin may not, and learns nothing of the setting', async () => {
    await turn(true)
    const ops = await person('ops')
    await app.deps.db.insert(projectMembers).values({ projectId, personId: ops.id, roles: ['OPS', 'PM', 'OWNER'] })
    const id = await plan('ops', [await host('web-1')])
    expect(await view('ops', id)).toMatchObject({ can: { approve: false, approveAlone: false }, oneAdmin: null, tooFew: { names: ['boss'], cooling: [] } })
    expect(await alone('ops', id)).toMatchObject({ status: 403, body: { reason: 'requester_may_not_approve' } })
    // An admin approving somebody else's plan is one of two, not alone.
    expect(await alone('boss', id)).toMatchObject({ status: 422, body: { reason: 'alone_not_needed' } })
    expect(await alone('boss', id, { alone: undefined })).toMatchObject({ status: 200, body: { status: 'awaiting_approval', waitingFor: ['approvers:1'] } })
  })

  it('on: servers that hold patient data keep two people, also when marked after the plan was made', async () => {
    await turn(true)
    const pacs = await host('pacs', { holdsPatientData: true })
    const id = await plan('boss', [pacs])
    expect(await view('boss', id)).toMatchObject({ can: { approveAlone: false }, oneAdmin: { on: true, never: { reason: 'patient_data', asset: { id: pacs, name: 'pacs' } } } })
    expect(await alone('boss', id)).toMatchObject({ status: 403, body: { reason: 'two_people_always' } })
    const web = await host('web-1')
    const later = await plan('boss', [web])
    await app.deps.db.update(infraAssets).set({ holdsPatientData: true }).where(eq(infraAssets.id, web))
    expect((await view('boss', later)).can.approveAlone).toBe(false)
    expect(await alone('boss', later)).toMatchObject({ status: 403, body: { reason: 'two_people_always' } })
    // Marked after the approval: the start refuses it.
    const other = await host('web-2')
    const third = await plan('boss', [other])
    expect((await alone('boss', third)).status).toBe(200)
    await app.deps.db.update(infraAssets).set({ holdsPatientData: true }).where(eq(infraAssets.id, other))
    expect(await call('boss', 'POST', `/infra/ops/plans/${third}/start`, {})).toMatchObject({ status: 409, body: { reason: 'plan_context_changed' } })
  })

  it('on: formatting a disk keeps two people, whichever step of the plan it is', async () => {
    await turn(true)
    const id = await plan('boss', [await host('store-1')], [step('update', 'apt.update'), ...FORMAT])
    expect(await view('boss', id)).toMatchObject({ can: { approveAlone: false }, oneAdmin: { never: { reason: 'storage_format', asset: null } } })
    expect(await alone('boss', id, { serials: ['drive1'] })).toMatchObject({ status: 403, body: { reason: 'two_people_always' } })
    // Even a row that says "alone" does not count for such a plan.
    const [p] = await app.deps.db.select().from(serverPlans).where(eq(serverPlans.id, id))
    expect(waitingFor(p!, [{ personId: boss.id, decision: 'approve', planHash: p!.planHash, dryRunHash: p!.dryRunHash, roles: ['admin'], alone: true }])).toContain('approvers:1')
  })

  it('on: only for exactly the plan and dry run that were read, with a reason and the blast radius ticked', async () => {
    await turn(true)
    const id = await plan('boss', [await host('web-1')])
    const old = 'a'.repeat(64)
    expect(await alone('boss', id, { planHash: old })).toMatchObject({ status: 409, body: { reason: 'plan_changed' } })
    expect(await alone('boss', id, { dryRunHash: old })).toMatchObject({ status: 409, body: { reason: 'plan_changed' } })
    expect(await alone('boss', id, { logDigest: old })).toMatchObject({ status: 409, body: { reason: 'log_not_seen' } })
    expect(await alone('boss', id, { alone: { reason: '         short' } })).toMatchObject({ status: 400 })
    expect(await alone('boss', id, { alone: {} })).toMatchObject({ status: 400 })
    expect(await alone('boss', id, { blastRadiusAck: false })).toMatchObject({ status: 422, body: { reason: 'blast_radius_ack_required' } })
    expect(await app.deps.db.select().from(serverPlanApprovals)).toEqual([])
  })

  it('on: asks for the sign-in again when it is over 10 minutes old or the token does not say', async () => {
    await turn(true)
    const id = await plan('boss', [await host('web-1')])
    for (const signedIn of [601, null]) expect(await alone('boss', id, {}, { token: await token('boss', signedIn) })).toMatchObject({ status: 401, body: { error: 'reauth_required' } })
    expect(await app.deps.db.select().from(serverPlanApprovals)).toEqual([])
    expect((await alone('boss', id)).status).toBe(200)
  })

  it('on: never from an API token, another client, or a caller that is not the page', async () => {
    await turn(true)
    const id = await plan('boss', [await host('web-1')])
    const { token: runnerToken } = newRunnerToken()
    for (const bearer of ['yoda_xt_abcdefghijklmnopqrstuvwxyz', runnerToken, await token('boss', 30, { azp: 'other-client' }), await token('boss', 30, { typ: 'ID' })]) expect((await alone('boss', id, {}, { token: bearer })).status).toBe(401)
    // The assistant, a chat channel, a job: they call the service, never the route, and have no page to speak for.
    const input = { ...(await seen('boss', id)), alone: { reason: REASON, read: [] } }
    await expect(as(boss, (ctx) => approvePlan(ctx, boss, id, input))).rejects.toMatchObject({ statusCode: 403, body: { reason: 'page_only' } })
    expect(await app.deps.db.select().from(serverPlanApprovals)).toEqual([])
  })

  it('on: not while another admin set their sign-in within 7 days; the first admin and a password they set themself are fine', async () => {
    const second = await person('second', { isAdmin: true })
    await turn(true)
    const id = await plan('boss', [await host('web-1')])
    const set = (setBy: string | null) => app.deps.db.insert(accountCredentialSets).values({ keycloakSub: 'sub-boss', username: 'boss', kind: 'password', setBy })
    // `boss` signed in as a new install's first admin does: no record of anyone setting their sign-in.
    expect(await view('boss', id)).toMatchObject({ can: { approveAlone: true }, approveBlocked: null })
    await set(boss.id)
    expect(await view('boss', id)).toMatchObject({ can: { approveAlone: true }, approveBlocked: null })
    await set(second.id)
    expect(await view('boss', id)).toMatchObject({ can: { approveAlone: false }, approveBlocked: 'credential_cooling' })
    expect(await alone('boss', id)).toMatchObject({ status: 403, body: { reason: 'credential_cooling' } })
    await app.deps.db.update(accountCredentialSets).set({ at: new Date(Date.now() - 8 * 86_400_000) })
    expect((await alone('boss', id)).status).toBe(200)
  })

  it('turned off, or no longer an admin: a plan approved alone neither starts nor goes on', async () => {
    await turn(true)
    const a = await host('web-1')
    const b = await host('web-2')
    const id = await plan('boss', [a, b])
    expect((await alone('boss', id)).status).toBe(200)
    await turn(false)
    expect(await view('boss', id)).toMatchObject({ aloneVoid: true, can: { start: false } })
    expect(await call('boss', 'POST', `/infra/ops/plans/${id}/start`, {})).toMatchObject({ status: 409, body: { reason: 'plan_context_changed', problems: [{ reason: 'approved_alone_void' }] } })
    // Turned on again: what was approved before stays void; a new approval counts.
    await turn(true)
    expect(await view('boss', id)).toMatchObject({ aloneVoid: true, can: { start: false } })
    expect(await call('boss', 'POST', `/infra/ops/plans/${id}/start`, {})).toMatchObject({ status: 409, body: { reason: 'plan_context_changed' } })
    await call('boss', 'POST', `/infra/ops/plans/${id}/reject`, { reason: 'asked again' })
    const again = await plan('boss', [a, b])
    expect((await alone('boss', again)).status).toBe(200)
    const { body } = await call('boss', 'POST', `/infra/ops/plans/${again}/start`, {})
    await work('ops_run')
    // The canary ran; the rest waits for a person.
    expect((await call('boss', 'GET', `/infra/ops/runs/${body.runId}`)).body).toMatchObject({ status: 'paused' })
    await person('second', { isAdmin: true })
    await app.deps.db.update(people).set({ isAdmin: false }).where(eq(people.id, boss.id))
    expect(await call('second', 'POST', `/infra/ops/runs/${body.runId}/resume`)).toMatchObject({ status: 409, body: { reason: 'plan_context_changed' } })
  })

  it('an account that is switched off ends its approval', async () => {
    await turn(true)
    const id = await plan('boss', [await host('web-1')])
    expect((await alone('boss', id)).status).toBe(200)
    await person('second', { isAdmin: true })
    await app.deps.db.update(people).set({ accountDisabledAt: new Date() }).where(eq(people.id, boss.id))
    expect(await view('second', id)).toMatchObject({ aloneVoid: true })
    expect(await call('second', 'POST', `/infra/ops/plans/${id}/start`, {})).toMatchObject({ status: 409, body: { reason: 'plan_context_changed' } })
  })

  it('turned off after a batch was queued: the runner does not get it; nor when the window it waited for opens', async () => {
    await turn(true)
    const id = await plan('boss', [await host('web-1')])
    expect((await alone('boss', id)).status).toBe(200)
    const { body } = await call('boss', 'POST', `/infra/ops/plans/${id}/start`, {})
    await turn(false)
    expect(await claimSshJob(app.deps, runner)).toBeNull()
    expect((await call('boss', 'GET', `/infra/ops/runs/${body.runId}`)).body.hosts).toMatchObject([{ status: expect.not.stringMatching(/^(ok|running)$/) }])

    await turn(true)
    const prod = await host('prod-1', { environment: 'prod' })
    const tomorrow = new Date(Date.now() + 86_400_000 + 7 * 3_600_000).getUTCDay() || 7 // Sunday is 7
    await as(boss, (ctx) => addWindow(ctx, boss, { environment: 'prod', days: [tomorrow], start: '00:00', end: '23:59' }))
    const later = await plan('boss', [prod])
    expect((await alone('boss', later)).status).toBe(200)
    const run = (await call('boss', 'POST', `/infra/ops/plans/${later}/start`, {})).body.runId as string
    await turn(false)
    await startDueRuns(app.deps, new Date(Date.now() + 86_400_000))
    expect(await claimSshJob(app.deps, runner)).toBeNull()
    expect((await call('boss', 'GET', `/infra/ops/runs/${run}`)).body).toMatchObject({ status: expect.not.stringMatching(/^(running|done)$/) })
  })

  it('every admin is told of each one, the approver too, with the reason and the plan', async () => {
    const second = await person('second', { isAdmin: true })
    const ops = await person('ops')
    await turn(true)
    const id = await plan('boss', [await host('web-1')])
    await app.deps.db.delete(notifications)
    expect((await alone('boss', id)).status).toBe(200)
    const told = await app.deps.db.select().from(notifications).where(eq(notifications.kind, 'security_alert'))
    expect(told.map((n) => n.personId).sort()).toEqual([boss.id, second.id].sort())
    expect(told.map((n) => n.personId)).not.toContain(ops.id)
    for (const n of told) expect(n).toMatchObject({ link: `/infra/ops/plans/${id}`, body: expect.stringContaining(REASON) })
  })

  it('every command, SSH, firewall and code step must be ticked as read; core refuses without', async () => {
    await turn(true)
    const steps = [
      step('cmd', 'command', { command: 'systemctl list-timers', asRoot: false }),
      step('update', 'apt.update'),
      step('fw', 'firewall.ufw', { rules: [{ action: 'allow', port: 443, proto: 'tcp' }], enable: false }),
    ]
    const id = await plan('boss', [await host('web-1')], steps)
    for (const read of [undefined, [], ['cmd'], ['fw', 'update']]) expect(await alone('boss', id, { alone: { reason: REASON, ...(read ? { read } : {}) } })).toMatchObject({ status: 422, body: { reason: 'alone_steps_not_read' } })
    expect(await app.deps.db.select().from(serverPlanApprovals)).toEqual([])
    expect(await alone('boss', id, { alone: { reason: REASON, read: ['cmd', 'fw'] } })).toMatchObject({ status: 200 })
    expect((await opsRows('infra.ops.plan.approved'))[0]!.payload).toMatchObject({ stepsRead: ['cmd', 'fw'] })
  })

  it('a plan shows that another person turned down one on the same server before it', async () => {
    await turn(true)
    const web = await host('web-1')
    const ops = await person('ops')
    await app.deps.db.insert(projectMembers).values({ projectId, personId: ops.id, roles: ['OPS'] })
    const first = await plan('boss', [web])
    expect((await call('ops', 'POST', `/infra/ops/plans/${first}/reject`, { reason: 'not during the clinic' })).status).toBe(200)
    const own = await plan('boss', [web])
    expect((await view('boss', own)).earlierRejections).toMatchObject([{ planId: first, byName: 'ops', reason: 'not during the clinic' }])
    await call('boss', 'POST', `/infra/ops/plans/${own}/reject`, { reason: 'my own mistake' })
    // Turned down by its own requester: that is not another person's word. Another server has none.
    expect((await view('boss', await plan('boss', [web]))).earlierRejections.map((r) => r.planId)).toEqual([first])
    expect((await view('boss', await plan('boss', [await host('web-2')]))).earlierRejections).toEqual([])
  })

  it('adding archive storage keeps two people on production, not on a test server (the extra tick)', async () => {
    const storage = [step('st', 'app.dcm4chee.storage', { file: '/opt/arc/compose.yml', device: 'dcm4chee-arc', storageId: 'fs2', path: '/storage/fs2', writeStorage: false })]
    await turn(true)
    const t = await plan('boss', [await host('arc-test')], storage)
    expect(await view('boss', t)).toMatchObject({ can: { approveAlone: true }, oneAdmin: { never: null } })
    expect(await alone('boss', t)).toMatchObject({ status: 422, body: { reason: 'alone_steps_not_read' } })
    expect((await alone('boss', t, { alone: { reason: REASON, read: ['st'] } })).status).toBe(200)
    await as(boss, (ctx) => addWindow(ctx, boss, { environment: 'prod', days: [1], start: '00:00', end: '23:59' }))
    const p = await plan('boss', [await host('arc-prod', { environment: 'prod' })], storage)
    expect(await view('boss', p)).toMatchObject({ can: { approveAlone: false }, oneAdmin: { never: { reason: 'archive_storage' } } })
    expect(await alone('boss', p, { alone: { reason: REASON, read: ['st'] } })).toMatchObject({ status: 403, body: { reason: 'two_people_always' } })
  })

  it('the database keeps no approval "alone" without a reason', async () => {
    const id = await plan('boss', [await host('web-1')])
    const row = { planId: id, personId: boss.id, decision: 'approve', planHash: 'x', roles: ['admin'], alone: true }
    await expect(app.deps.db.insert(serverPlanApprovals).values(row)).rejects.toThrow()
    await expect(app.deps.db.insert(serverPlanApprovals).values({ ...row, decision: 'confirm', reason: REASON })).rejects.toThrow()
  })
})

describe('the patient-data mark', () => {
  const WHY = 'moved to the archive server last week'
  const clear = (who: string | { token: string }, id: string, over: Record<string, unknown> = {}) => call(who, 'PATCH', `/infra/assets/${id}`, { holdsPatientData: false, patientDataReason: WHY, ...over })
  const link = (fromId: string, toId: string, kind = 'runs_on') => app.deps.db.insert(infraLinks).values({ fromId, toId, kind }).returning()
  /** What a plan on this server would say (one at a time per server, so it is turned down again). */
  const never = async (id: string) => {
    const p = await plan('boss', [id])
    const said = (await view('boss', p)).oneAdmin!.never
    expect((await call('boss', 'POST', `/infra/ops/plans/${p}/reject`, { reason: 'only looking' })).status).toBe(200)
    return said
  }
  const age = (days: number) => app.deps.db.update(infraPatientMarksLifted).set({ at: new Date(Date.now() - days * 86_400_000) })
  const addressOf = async (id: string) => (await app.deps.db.select().from(infraSshHosts).where(eq(infraSshHosts.assetId, id)))[0]!
  const marked = async (id: string) => (await app.deps.db.select().from(infraAssets).where(eq(infraAssets.id, id)))[0]!.holdsPatientData

  it('comes off with a reason and a recent sign-in; every admin is told', async () => {
    const second = await person('second', { isAdmin: true })
    const pacs = await host('pacs', { holdsPatientData: true })
    expect(await clear('boss', pacs, { patientDataReason: undefined })).toMatchObject({ status: 422, body: { reason: 'patient_data_reason_required' } })
    expect(await clear('boss', pacs, { patientDataReason: 'short' })).toMatchObject({ status: 400 })
    for (const ago of [601, null]) expect(await clear({ token: await token('boss', ago) }, pacs)).toMatchObject({ status: 401, body: { error: 'reauth_required' } })
    expect(await marked(pacs)).toBe(true)
    await app.deps.db.delete(notifications)
    expect((await clear('boss', pacs)).status).toBe(200)
    expect(await marked(pacs)).toBe(false)
    const told = await app.deps.db.select().from(notifications).where(eq(notifications.kind, 'security_alert'))
    expect(told.map((n) => n.personId).sort()).toEqual([boss.id, second.id].sort())
    expect(told[0]!.body).toContain(WHY)
    // Other changes, and setting the mark, ask nothing.
    expect((await call({ token: await token('boss', 3600) }, 'PATCH', `/infra/assets/${pacs}`, { holdsPatientData: true, notes: 'x' })).status).toBe(200)
  })

  it('off for less than 7 days: no approving alone, also when it was set and cleared after the approval', async () => {
    await turn(true)
    const pacs = await host('pacs', { holdsPatientData: true })
    await clear('boss', pacs)
    const id = await plan('boss', [pacs])
    expect(await view('boss', id)).toMatchObject({ can: { approveAlone: false }, oneAdmin: { never: { reason: 'patient_data_lifted', asset: { id: pacs, name: 'pacs' }, until: expect.any(String) } } })
    expect(await alone('boss', id)).toMatchObject({ status: 403, body: { reason: 'two_people_always' } })
    await age(6.9)
    expect((await alone('boss', id)).status).toBe(403)
    await age(7.1)
    expect((await alone('boss', id)).status).toBe(200)
    await call('boss', 'PATCH', `/infra/assets/${pacs}`, { holdsPatientData: true })
    await clear('boss', pacs)
    expect(await view('boss', id)).toMatchObject({ aloneVoid: true, can: { start: false } })
    expect(await call('boss', 'POST', `/infra/ops/plans/${id}/start`, {})).toMatchObject({ status: 409, body: { problems: [{ reason: 'two_people_always' }] } })
  })

  it('deleting the server and adding it again does not reset the date, nor lets an earlier date start over', async () => {
    await turn(true)
    const pacs = await host('pacs', { holdsPatientData: true })
    const { address } = await addressOf(pacs)
    const readd = async (name: string) => {
      hosts = Number(address.split('.')[3]) - 2
      return host(name)
    }
    await app.deps.db.update(infraAssets).set({ state: 'retired' }).where(eq(infraAssets.id, pacs))
    // Retired, and a second record of the same address: the mark still holds it back.
    const twin = await readd('pacs-new')
    expect(await never(twin)).toMatchObject({ reason: 'patient_data_address', asset: { id: pacs } })
    await as(boss, (ctx) => deleteAssetForever(ctx, boss, pacs))
    expect(await never(twin)).toMatchObject({ reason: 'patient_data_lifted', asset: { id: null, name: 'pacs' } })
    await age(5)
    await app.deps.db.update(infraAssets).set({ state: 'retired' }).where(eq(infraAssets.id, twin))
    await as(boss, (ctx) => deleteAssetForever(ctx, boss, twin))
    const third = await readd('pacs-3')
    const until = (await never(third))!.until!
    expect(Math.round((Date.parse(until) - Date.now()) / 86_400_000)).toBe(2)
  })

  it('moving the server to another address leaves the date at the old one', async () => {
    await turn(true)
    const pacs = await host('pacs', { holdsPatientData: true })
    const old = await addressOf(pacs)
    await as(boss, (ctx) => setSshHost(ctx, boss, pacs, { siteId, address: '10.20.1.99', port: 22, credentialId: credId, tags: [] }))
    hosts = Number(old.address.split('.')[3]) - 2
    expect(await never(await host('other'))).toMatchObject({ reason: 'patient_data_lifted', asset: { id: pacs } })
  })

  it('a list that does not mention the mark never takes it off', async () => {
    const pacs = await host('pacs', { holdsPatientData: true })
    const res = await as(boss, (ctx) => importAssets(ctx, boss, InfraImport.parse({ projectId, assets: [{ kind: 'vm', name: 'pacs', environment: 'test' }], links: [] })))
    expect(res.skipped.join()).toContain('patient-data mark is kept')
    expect(await marked(pacs)).toBe(true)
  })

  it('counts through what runs on the server or is part of it, and the page names the links', async () => {
    await turn(true)
    const web = await host('web-1')
    const db = app.deps.db
    const add = async (kind: string, name: string, holdsPatientData = false) => (await db.insert(infraAssets).values({ kind, name, environment: 'test', holdsPatientData }).returning())[0]!.id
    const archive = await add('service', 'archive')
    const store = await add('database', 'image-db', true)
    await link(archive, web)
    const [wrong] = await link(store, archive, 'part_of')
    // A loop in the links does not hang it; `depends_on` does not count.
    await link(web, store)
    const id = await plan('boss', [web])
    expect(await view('boss', id)).toMatchObject({ can: { approveAlone: false }, oneAdmin: { never: { reason: 'patient_data_linked', asset: { id: store, name: 'image-db' }, path: ['image-db', 'archive', 'web-1'] } } })
    expect(await alone('boss', id)).toMatchObject({ status: 403, body: { reason: 'two_people_always' } })
    expect((await requestWays(db, boss, [web], projectId)).server).toMatchObject({ alone: false, aloneOff: false })
    // Cleared on the linked asset: the server under it waits the 7 days too.
    await clear('boss', store)
    expect(await view('boss', id)).toMatchObject({ oneAdmin: { never: { reason: 'patient_data_lifted', asset: { id: store } } } })
    await age(8)
    expect((await view('boss', id)).can.approveAlone).toBe(true)
    // The mark back, and the wrong link corrected: at once in the inventory, approving alone after the 7 days.
    await db.update(infraAssets).set({ holdsPatientData: true }).where(eq(infraAssets.id, store))
    expect((await view('boss', id)).can.approveAlone).toBe(false)
    expect((await unlink(wrong!.id)).status).toBeLessThan(300)
    // `depends_on` neither blocks nor keeps a date.
    const [other] = await link(store, web, 'depends_on')
    expect(await view('boss', id)).toMatchObject({ can: { approveAlone: false }, oneAdmin: { never: { reason: 'patient_data_unlinked', asset: { name: 'image-db' } } } })
    expect(await alone('boss', id)).toMatchObject({ status: 403, body: { reason: 'two_people_always' } })
    await age(7.1)
    await unlink(other!.id)
    expect((await alone('boss', id)).status).toBe(200)
  })

  const asset = async (kind: string, name: string, extra: Partial<typeof infraAssets.$inferInsert> = {}) => (await app.deps.db.insert(infraAssets).values({ kind, name, environment: 'test', ...extra }).returning())[0]!.id
  const unlink = (id: string) => call('boss', 'DELETE', `/infra/links/${id}`)
  const alerts = async () => (await app.deps.db.select().from(notifications).where(eq(notifications.kind, 'security_alert'))).map((n) => [n.personId, n.body] as const)

  it('a person removes such a link, direct or on the way: the server waits, every admin is told, a plan approved alone stops', async () => {
    const second = await person('second', { isAdmin: true })
    await turn(true)
    const web = await host('web-1')
    const direct = await host('web-2')
    const archive = await asset('service', 'archive')
    const store = await asset('database', 'image-db', { holdsPatientData: true })
    await link(store, archive, 'part_of')
    const [way] = await link(archive, web)
    const [near] = await link(store, direct)
    await app.deps.db.delete(notifications)
    await unlink(way!.id)
    const told = await alerts()
    expect(told.map((t) => t[0]).sort()).toEqual([boss.id, second.id].sort())
    for (const [, body] of told) expect(body).toMatch(/image-db.*web-1/)
    expect(await never(web)).toMatchObject({ reason: 'patient_data_unlinked', asset: { name: 'image-db' }, until: expect.any(String) })
    // The one still linked is not freed or dated by it.
    expect(await never(direct)).toMatchObject({ reason: 'patient_data_linked' })
    await unlink(near!.id)
    expect(await never(direct)).toMatchObject({ reason: 'patient_data_unlinked' })

    // Approved alone once free; a marked asset linked and unlinked again stops it.
    await age(8)
    const id = await plan('boss', [web])
    expect((await alone('boss', id)).status).toBe(200)
    const [again] = await link(store, web)
    await unlink(again!.id)
    expect(await call('boss', 'POST', `/infra/ops/plans/${id}/start`, {})).toMatchObject({ status: 409, body: { problems: [{ reason: 'two_people_always' }] } })
  })

  it('clearing the mark and then the link neither frees the server nor starts the 7 days over, and is told once', async () => {
    await turn(true)
    const web = await host('web-1')
    const store = await asset('database', 'image-db', { holdsPatientData: true })
    const [l] = await link(store, web)
    await clear('boss', store)
    await age(5)
    await app.deps.db.delete(notifications)
    await unlink(l!.id)
    const said = await never(web)
    expect(said).toMatchObject({ reason: 'patient_data_unlinked' })
    expect(Math.round((Date.parse(said!.until!) - Date.now()) / 86_400_000)).toBe(2)
    expect(await alerts()).toEqual([])
  })

  it('a collector that loses the marked asset, finds it, and loses it again: the server waits each time, nobody is mailed', async () => {
    await turn(true)
    const web = await host('web-1')
    const other = await host('web-2')
    const [src] = await app.deps.db.insert(infraSources).values({ kind: 'proxmox', label: 'PVE', runnerId: runner.runner.id, settings: {}, intervalHours: 24, enabled: true, createdBy: boss.id } as never).returning()
    const node = (key: string, name: string) => ({ key, kind: 'vm' as const, name, attributes: {}, links: [] })
    const vm = (to: string) => ({ key: 'db', kind: 'database' as const, name: 'image-db', attributes: {}, links: [{ kind: 'runs_on' as const, to }] })
    const collect = (items: object[], complete = true) => reportSnapshot(app.deps, runner, { sourceId: src!.id, complete, items: items as never, error: null })
    const hostsSeen = [node('a', 'web-1'), node('b', 'web-2')]
    await collect([...hostsSeen, vm('a')])
    const [store] = await app.deps.db.update(infraAssets).set({ holdsPatientData: true }).where(eq(infraAssets.name, 'image-db')).returning()
    expect(await never(web)).toMatchObject({ reason: 'patient_data_linked' })
    await app.deps.db.delete(notifications)
    // An incomplete collection says nothing about what it did not see.
    await collect(hostsSeen, false)
    expect(await never(web)).toMatchObject({ reason: 'patient_data_linked' })
    await collect(hostsSeen)
    expect(await never(web)).toMatchObject({ reason: 'patient_data_unlinked', asset: { name: 'image-db' } })
    expect(await marked(store!.id)).toBe(true)
    // Seen again after a while and lost again: a new date, for it was there until now.
    await age(8)
    expect(await never(web)).toBeNull()
    await collect([...hostsSeen, vm('a')])
    expect(await never(web)).toMatchObject({ reason: 'patient_data_linked' })
    await collect(hostsSeen)
    const until = (await never(web))!.until!
    expect(Math.round((Date.parse(until) - Date.now()) / 86_400_000)).toBe(7)
    // Still missing on the next runs: nothing to keep, the date does not move.
    await collect(hostsSeen)
    expect((await never(web))!.until).toBe(until)
    // Moved to another host: the old one waits, the new one is linked.
    await collect([...hostsSeen, vm('a')])
    await collect([...hostsSeen, vm('b')])
    expect([(await never(web))!.reason, (await never(other))!.reason]).toEqual(['patient_data_unlinked', 'patient_data_linked'])
    expect(await alerts()).toEqual([])
  })

  it('deleting what stands between the marked asset and the server, or replacing a marked server, dates what is under it', async () => {
    await turn(true)
    const web = await host('web-1')
    const store = await asset('database', 'image-db', { holdsPatientData: true })
    const archive = await asset('service', 'archive', { state: 'retired' })
    await link(store, archive, 'part_of')
    await link(archive, web)
    await app.deps.db.delete(notifications)
    await as(boss, (ctx) => deleteAssetForever(ctx, boss, archive))
    expect(await never(web)).toMatchObject({ reason: 'patient_data_unlinked', asset: { id: null, name: 'image-db' } })
    expect((await alerts())[0]![1]).toMatch(/image-db.*web-1/)

    // "Add as new" for a retired marked server puts the mark on the new record; the machine under it loses the link.
    const metal = await host('metal-1')
    const pacs = await asset('vm', 'pacs', { holdsPatientData: true, state: 'retired' })
    await link(pacs, metal)
    await as(boss, (ctx) => deleteAssetForever(ctx, boss, pacs, { markCarried: true }))
    expect(await never(metal)).toMatchObject({ reason: 'patient_data_unlinked', asset: { name: 'pacs' } })
    expect((await alerts()).at(-1)![1]).toMatch(/pacs.*metal-1/)
  })

  it('deleting the marked asset that ran on a server leaves its date on the server', async () => {
    await turn(true)
    const web = await host('web-1')
    const [store] = await app.deps.db.insert(infraAssets).values({ kind: 'database', name: 'image-db', environment: 'test', holdsPatientData: true, state: 'retired' }).returning()
    await link(store!.id, web)
    expect(await never(web)).toMatchObject({ reason: 'patient_data_linked' })
    await as(boss, (ctx) => deleteAssetForever(ctx, boss, store!.id))
    expect(await never(web)).toMatchObject({ reason: 'patient_data_unlinked', asset: { id: null, name: 'image-db' } })
  })
})

describe('when too few people could approve', () => {
  it('names who could and who cannot yet, and is silent when there are enough', async () => {
    const ops = await person('ops')
    await app.deps.db.insert(projectMembers).values({ projectId, personId: ops.id, roles: ['OPS'] })
    const id = await plan('boss', [await host('web-1')])
    expect((await view('boss', id)).tooFew).toEqual({ names: ['ops'], cooling: [] })
    const pm = await person('pm')
    await app.deps.db.insert(projectMembers).values({ projectId, personId: pm.id, roles: ['PM'] })
    expect((await view('boss', id)).tooFew).toBeNull()
    await app.deps.db.insert(accountCredentialSets).values({ keycloakSub: 'sub-pm', username: 'pm', kind: 'created', setBy: boss.id })
    expect((await view('boss', id)).tooFew).toEqual({ names: ['ops'], cooling: ['pm'] })
    // One who has approved already counts, once: the other is still missing.
    expect(await alone('ops', id, { alone: undefined })).toMatchObject({ body: { waitingFor: ['approvers:1'] } })
    expect((await view('ops', id)).tooFew).not.toBeNull()
  })

  it('the request dialog knows an admin may approve alone, except for patient data', async () => {
    const web = await host('web-1')
    const pacs = await host('pacs', { holdsPatientData: true })
    const says = async (me: Me, id: string) => (await requestWays(app.deps.db, me, [id], projectId)).server!.alone
    const off = async (me: Me, id: string) => (await requestWays(app.deps.db, me, [id], projectId)).server!.aloneOff
    expect(await says(boss, web)).toBe(false)
    // Nobody else could approve: an admin is told the setting exists, except where it would not help.
    expect([await off(boss, web), await off(boss, pacs)]).toEqual([true, false])
    await turn(true)
    expect([await says(boss, web), await says(boss, pacs)]).toEqual([true, false])
    const ops = await person('ops')
    await app.deps.db.insert(projectMembers).values({ projectId, personId: ops.id, roles: ['OPS'] })
    expect(await says(ops, web)).toBe(false)
    expect(await off(boss, web)).toBe(false)
    await turn(false)
    expect(await off(ops, web)).toBe(false)
  })
})
