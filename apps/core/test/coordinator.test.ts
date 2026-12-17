import type { FastifyInstance } from 'fastify'
import type { CoordinatorView, PhasePlanView, ProjectCoordinatorView, Task, WorkItemDetail } from '@yoda/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { and, eq } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { agentRuns, aiCalls, coordinatorLog, coordinatorStates, events, mergeRequests, notifications, people, projectRepos, runners, settingsAudit, tasks, workItems } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { aboveDepartment, capsOf, coordinatorDigest, coordinatorSweep, coordinatorTick } from '../src/coordinator/service.js'
import { diffObservation, observe, planNotifications, signalText, type PhaseFact } from '../src/coordinator/observe.js'
import { classicDesignStep, resetDb, seedWorkflow193, testDb } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, type Who } from './support.js'

// The phase coordinator, phase A (watch): docs/design/phase-coordinator-proposal.md.

const MIN = 60_000
const at = (base: Date, minutes: number) => new Date(base.getTime() + minutes * MIN)

describe('coordinator watch rules (pure)', () => {
  const now = new Date('2026-12-07T05:00:00.000Z')
  const phase = (over: Partial<PhaseFact> = {}): PhaseFact => ({
    id: '00000000-0000-4000-8000-000000000001',
    number: 1,
    state: 'running',
    runs: [],
    expiredRuns: [],
    failedMrIids: [],
    lastEventAt: at(now, -5),
    progress: { done: 1, total: 3 },
    ...over,
  })
  const run = (over: Partial<PhaseFact['runs'][number]> = {}) => ({
    runId: 'r1',
    runnerName: 'lab-mac-02',
    runnerLastSeenAt: at(now, -1),
    startedAt: at(now, -120),
    leaseExpiresAt: at(now, 5),
    holdUntil: null,
    lastStepAt: at(now, -2),
    ...over,
  })
  const keys = (p: PhaseFact[], budget: Parameters<typeof observe>[1] = null) => Object.values(observe(p, budget, now).signals).map((s) => s.signal)

  it('a healthy running phase raises nothing', () => {
    expect(keys([phase({ runs: [run()] })])).toEqual([])
  })

  it('1.67.0: a repository the plan changes but nobody touched is raised, per finished phase and for the item', () => {
    expect(keys([phase({ state: 'done', untouchedRepos: ['shop/web'] })])).toEqual(['repo_untouched'])
    // A running phase is not judged yet.
    expect(keys([phase({ untouchedRepos: ['shop/web'], runs: [run()] })])).toEqual([])
    const o = observe([phase({ state: 'done' })], null, now, ['shop/web'])
    expect(Object.entries(o.signals)).toEqual([['repo_untouched:item:shop/web', expect.objectContaining({ signal: 'repo_untouched', phaseId: null, params: { repo: 'shop/web' } })]])
    expect(signalText('repo_untouched', { repo: 'shop/web' })).toContain('shop/web')
  })

  it('no progress, runner offline, held, hold expiring and expired runs', () => {
    expect(keys([phase({ runs: [run({ lastStepAt: at(now, -31) })] })])).toEqual(['no_progress'])
    // No step yet: counted from the start.
    expect(keys([phase({ runs: [run({ lastStepAt: null, startedAt: at(now, -45) })] })])).toEqual(['no_progress'])
    expect(keys([phase({ runs: [run({ lastStepAt: null, startedAt: at(now, -10) })] })])).toEqual([])
    expect(keys([phase({ runs: [run({ runnerLastSeenAt: at(now, -21), lastStepAt: at(now, -40) })] })])).toEqual(['runner_offline'])
    // Raised at 20 minutes, not before.
    expect(keys([phase({ runs: [run({ runnerLastSeenAt: at(now, -15) })] })])).toEqual([])
    expect(keys([phase({ runs: [run({ leaseExpiresAt: at(now, -1), holdUntil: at(now, 600) })] })])).toEqual(['run_held'])
    const expiring = observe([phase({ runs: [run({ leaseExpiresAt: at(now, -1), holdUntil: at(now, 90) })] })], null, now)
    expect(Object.values(expiring.signals)).toMatchObject([{ signal: 'hold_expiring', params: { runner: 'lab-mac-02', minutesLeft: 90 } }])
    expect(keys([phase({ expiredRuns: [{ runId: 'r0', runnerName: 'x', endedAt: at(now, -20) }] })])).toEqual(['run_expired'])
    expect(keys([phase({ expiredRuns: [{ runId: 'r0', runnerName: 'x', endedAt: at(now, -90) }] })])).toEqual([])
  })

  it('failed checks, an idle phase, and phases not running', () => {
    expect(keys([phase({ failedMrIids: [7], runs: [run()] })])).toEqual(['checks_failed'])
    expect(keys([phase({ lastEventAt: at(now, -25 * 60) })])).toEqual(['phase_idle'])
    expect(keys([phase({ state: 'done', failedMrIids: [7], lastEventAt: at(now, -48 * 60) })])).toEqual([])
  })

  it('budget: 80% warns, 100% is the cap, a cap of 0 is off', () => {
    expect(keys([], { usd: 12, capUsd: 15, minutes: 10, capMinutes: 600 })).toEqual(['budget_warn'])
    expect(keys([], { usd: 15, capUsd: 15, minutes: 600, capMinutes: 600 })).toEqual(['budget_cap', 'budget_cap'])
    expect(keys([], { usd: 99, capUsd: 0, minutes: 0, capMinutes: 0 })).toEqual([])
  })

  it('caps: a project is never looser than the department, and 0 means no cap at either level', () => {
    const dept = { killSwitch: false, capUsd: 15, capRunnerMinutes: 600 }
    const p = (capUsd: number | null, capRunnerMinutes: number | null) => ({ enabled: true, capUsd, capRunnerMinutes })
    expect(capsOf(dept, p(null, null))).toEqual({ capUsd: 15, capMinutes: 600 })
    expect(capsOf(dept, p(5, 0))).toEqual({ capUsd: 5, capMinutes: 600 })
    expect(aboveDepartment(dept, p(5, null))).toBe(false)
    expect(aboveDepartment(dept, p(20, null))).toBe(true)
    expect(aboveDepartment(dept, p(0, null))).toBe(true)
    const open = { ...dept, capUsd: 0 }
    expect(aboveDepartment(open, p(100, null))).toBe(false)
    expect(capsOf(open, p(100, null)).capUsd).toBe(100)
    expect(capsOf(open, p(null, null)).capUsd).toBe(0)
  })

  it('no progress is one signal per phase, whatever the number of stalled runs', () => {
    const o = observe([phase({ runs: [run({ runId: 'a', lastStepAt: at(now, -40) }), run({ runId: 'b', runnerName: 'b', lastStepAt: at(now, -70) })] })], null, now)
    expect(Object.entries(o.signals)).toMatchObject([[`no_progress:${phase().id}:phase`, { params: { runner: 'b', minutes: 70 } }]])
  })

  it('runner offline clears only after the runner has been in touch again for 10 minutes (no flapping)', () => {
    const r0 = { runnerLastSeenAt: at(now, -25), lastStepAt: at(now, -1) }
    const down = diffObservation(null, observe([phase({ runs: [run(r0)] })], null, now), now)
    const key = `runner_offline:${phase().id}:r1`
    expect(down.snapshot.signals[key]).toBeDefined()
    // Back 2 minutes later: kept, recovering since then.
    const t1 = at(now, 2)
    const back = diffObservation(down.snapshot, observe([phase({ runs: [run({ leaseExpiresAt: at(now, 24 * 60), runnerLastSeenAt: t1, lastStepAt: t1 })] })], null, t1), t1)
    expect(back.entries).toEqual([])
    expect(back.snapshot.signals[key]).toMatchObject({ since: now.toISOString(), backSince: t1.toISOString() })
    // Gone again before 10 minutes: still the same signal, its recovery forgotten.
    const t2 = at(now, 25 + 2 + 20)
    const again = diffObservation(back.snapshot, observe([phase({ runs: [run({ leaseExpiresAt: at(now, 24 * 60), runnerLastSeenAt: t1, lastStepAt: t1 })] })], null, t2), t2)
    expect(again.entries).toEqual([])
    expect(again.snapshot.signals[key]).toEqual({ since: now.toISOString(), params: expect.any(Object) })
    // In touch for 10 minutes: cleared, once.
    const t3 = at(t2, 1)
    const t4 = at(t3, 10)
    const rec = diffObservation(again.snapshot, observe([phase({ runs: [run({ leaseExpiresAt: at(now, 24 * 60), runnerLastSeenAt: t3, lastStepAt: t3 })] })], null, t3), t3)
    expect(rec.entries).toEqual([])
    const cleared = diffObservation(rec.snapshot, observe([phase({ runs: [run({ leaseExpiresAt: at(now, 24 * 60), runnerLastSeenAt: t4, lastStepAt: t4 })] })], null, t4), t4)
    expect(cleared.entries.map((e) => [e.code, e.signal])).toEqual([['signal_cleared', 'runner_offline']])
    // A run that ended clears at once.
    const ended = diffObservation(down.snapshot, observe([phase({ runs: [] })], null, t1), t1)
    expect(ended.entries.map((e) => e.code)).toEqual(['signal_cleared'])
  })

  it('notifications: warnings only, once per signal and phase per 6 hours; a restart sends one summary', () => {
    const stalled = (runs: PhaseFact['runs'], when = now) => observe([phase({ runs, failedMrIids: [7] })], null, when)
    const first = diffObservation({ signals: {}, phases: {} }, stalled([run({ leaseExpiresAt: at(now, 24 * 60), lastStepAt: at(now, -40) })]), now)
    const plan = planNotifications(first.entries, first.snapshot, now, false)
    expect(plan.send.map((e) => e.signal).sort()).toEqual(['checks_failed', 'no_progress'])
    expect(Object.keys(plan.notified).sort()).toEqual([`checks_failed:${phase().id}`, `no_progress:${phase().id}`])
    // Cleared and raised again within 6 hours: logged, not sent again.
    const gone = diffObservation({ ...first.snapshot, notified: plan.notified }, observe([phase()], null, now), now)
    const t = at(now, 60)
    const back = diffObservation(gone.snapshot, stalled([run({ leaseExpiresAt: at(now, 24 * 60), runnerLastSeenAt: t, lastStepAt: at(t, -40) })], t), t)
    expect(back.entries.filter((e) => e.code === 'signal_raised')).toHaveLength(2)
    expect(planNotifications(back.entries, back.snapshot, t, false).send).toEqual([])
    // After 6 hours it may be sent again.
    const later = at(now, 6 * 60 + 1)
    expect(planNotifications(back.entries, back.snapshot, later, false).send).toHaveLength(2)
    // Restart: nothing one by one, one summary of the open warnings.
    const sum = planNotifications(first.entries, first.snapshot, now, true)
    expect(sum.send).toEqual([])
    expect(sum.summary.map((x) => x.signal).sort()).toEqual(['checks_failed', 'no_progress'])
  })

  it('logs the start, each signal once with its first time, its clearing, and phase state and progress changes', () => {
    const stalled = observe([phase({ runs: [run({ lastStepAt: at(now, -40) })] })], null, now)
    const first = diffObservation(null, stalled, now)
    expect(first.entries.map((e) => e.code)).toEqual(['watch_started', 'signal_raised'])
    const again = diffObservation(first.snapshot, observe([phase({ runs: [run({ lastStepAt: at(now, -50) })] })], null, now), at(now, 10))
    expect(again.entries).toEqual([])
    expect(Object.values(again.snapshot.signals)[0]!.since).toBe(now.toISOString())
    const moved = diffObservation(again.snapshot, observe([phase({ state: 'done', progress: { done: 3, total: 3 } })], null, now), now)
    expect(moved.entries.map((e) => [e.code, e.signal])).toEqual([
      ['phase_state', null],
      ['signal_cleared', 'no_progress'],
    ])
    const progressed = diffObservation(first.snapshot, observe([phase({ progress: { done: 2, total: 3 }, runs: [run({ lastStepAt: at(now, -40) })] })], null, now), now)
    expect(progressed.entries).toMatchObject([{ code: 'phase_progress', params: { done: 2, total: 3, phase: 1 } }])
  })
})

let app: FastifyInstance
let admin: Who
let pm: Who
let dev: Who
let dev2: Who
let qc: Who
let ba: Who
let sa: Who
let nurse: Who
let outsider: Who

const call = (who: Who, method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })
const drain = () => InlineJobQueue.drainAll()
const deps = () => (app as unknown as { deps: Parameters<typeof coordinatorTick>[0] }).deps
const view = async (id: string, who: Who = pm): Promise<CoordinatorView> => (await call(who, 'GET', `/work-items/${id}/coordinator`)).json()
const detail = async (id: string): Promise<WorkItemDetail> => (await call(pm, 'GET', `/work-items/${id}`)).json()
const latest = async (id: string, key: string): Promise<Task | undefined> => (await detail(id)).tasks.filter((t) => t.templateTaskKey === key).at(-1)

async function drive(id: string, key: string, who: Who, result: Record<string, unknown> = { text: 'ok' }): Promise<void> {
  const t = (await latest(id, key))!
  if (t.state === 'accepted') return
  if (t.assigneeId !== who.id) expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: who.id })).statusCode).toBe(200)
  const res = await call(who, 'POST', `/tasks/${t.id}/submit`, result)
  expect(res.statusCode, `${key}: ${res.body}`).toBe(200)
  await acceptStepAdvance(app, pm, id)
}
const approve = { text: '', decision: 'approve' }

async function project(): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name: 'ระบบการเงิน' })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [dev, ['DEV']], [dev2, ['DEV']], [qc, ['QC']], [ba, ['BA']], [sa, ['SA']]] as [Who, string[]][]) {
    expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  }
  return id
}

/** A new feature designed in two parallel phases and confirmed by the PM: both phases start. */
async function phased(): Promise<{ id: string; projectId: string; children: string[] }> {
  const projectId = await project()
  const res = await call(pm, 'POST', `/projects/${projectId}/work-items`, { title: 'ระบบชำระเงิน', templateKey: 'new-feature', requesterId: nurse.id })
  const id = (res.json() as WorkItemDetail).id
  await classicDesignStep(id) // These tests drive the SA step as before the design workspace (1.92.0, tested in design-workspace.test.ts).
  await drive(id, 'accept-intake', pm, approve)
  await drive(id, 'draft-requirements', ba, { text: 'ข้อกำหนด' })
  await drive(id, 'answer-questions', nurse, { text: 'ตอบ' })
  await drive(id, 'clarify-requirements', ba, { text: 'ข้อกำหนดชัดเจน' })
  await drive(id, 'signoff-scope', nurse, approve)
  await drain()
  await drive(id, 'draft-design', sa, { text: 'การออกแบบ: เฟส 1 ข้อมูล, เฟส 2 หน้าจอ' })
  await drive(id, 'review-feasibility', dev, approve)
  await drive(id, 'approve-design', sa, approve)
  await drain()
  await acceptStepAdvance(app, pm, id)
  const put = await call(pm, 'PUT', `/work-items/${id}/phases`, { phases: [{ title: 'ข้อมูล', dependsOn: [] }, { title: 'หน้าจอ', dependsOn: [] }] })
  expect(put.statusCode, put.body).toBe(200)
  const v = put.json() as PhasePlanView
  return { id, projectId, children: v.phases.map((p) => p.child!.id) }
}

const enable = (projectId: string, body: Record<string, unknown> = {}) => call(pm, 'PUT', `/projects/${projectId}/coordinator`, { enabled: true, capUsd: null, capRunnerMinutes: null, ...body })

async function runner(name = 'lab-mac-02'): Promise<string> {
  const db = await testDb()
  const [r] = await db
    .insert(runners)
    .values({ name, kind: 'dev-machine', ownerId: dev.id, accountType: 'api-key', capabilities: ['code-change'], mode: 'unattended', tokenHash: randomUUID(), tokenPrefix: 'yr_test', createdBy: dev.id, lastSeenAt: new Date() })
    .returning()
  return r!.id
}

/** A running run on the phase item's implement task, `ago` minutes old, its lease ending `lease` minutes from now. */
async function runOn(childId: string, runnerId: string, ago: number, lease: number, holdUntil: Date | null = null): Promise<string> {
  const db = await testDb()
  const [t] = await db.select().from(tasks).where(and(eq(tasks.workItemId, childId), eq(tasks.templateTaskKey, 'implement')))
  const now = new Date()
  const [r] = await db
    .insert(agentRuns)
    .values({ taskId: t!.id, runnerId, ownerId: dev.id, state: 'running', startedAt: at(now, -ago), heartbeatAt: at(now, -1), leaseExpiresAt: at(now, lease), holdUntil })
    .returning()
  return r!.id
}

const myNotes = async (who: Who) => (await testDb()).select().from(notifications).where(and(eq(notifications.personId, who.id), eq(notifications.kind, 'coordinator')))

describe('phase coordinator (phase A: watch)', { timeout: 120_000 }, () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    await seedWorkflow193(await testDb())
    app = await makeApp({
      jobs: new InlineJobQueue({
        onError: (err, name, id) => console.warn(`test job ${name} ${id} failed`, err),
        ignore: ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-effect', 'gitlab-mr-reconcile', 'phase-plan'],
      }),
    })
    admin = await login(app, 'boss')
    pm = await login(app, 'pm', { staff: true })
    dev = await login(app, 'dev', { staff: true })
    dev2 = await login(app, 'dev2', { staff: true })
    qc = await login(app, 'qc', { staff: true })
    ba = await login(app, 'ba', { staff: true })
    sa = await login(app, 'sa', { staff: true })
    outsider = await login(app, 'outsider', { staff: true })
    nurse = await login(app, 'nurse1')
  }, 60_000)
  afterEach(async () => {
    await drain()
    await app.close()
  })

  it('is off by default (D4); a PM turns it on within the department caps; every change is audited', async () => {
    const { id, projectId } = await phased()
    expect(await view(id)).toMatchObject({ applies: false })
    expect(await coordinatorSweep(deps())).toBe(0)
    expect(await (await testDb()).select().from(coordinatorStates)).toEqual([])

    const settings = (await call(pm, 'GET', `/projects/${projectId}/coordinator`)).json() as ProjectCoordinatorView
    expect(settings).toMatchObject({ project: { enabled: false, capUsd: null }, department: { killSwitch: false, capUsd: 15, capRunnerMinutes: 600 }, canManage: true })
    expect((await call(dev, 'GET', `/projects/${projectId}/coordinator`)).json()).toMatchObject({ canManage: false })
    expect((await call(outsider, 'GET', `/projects/${projectId}/coordinator`)).statusCode).toBe(404)
    expect((await call(dev, 'PUT', `/projects/${projectId}/coordinator`, { enabled: true, capUsd: null, capRunnerMinutes: null })).statusCode).toBe(403)
    expect((await enable(projectId, { capUsd: 20 })).json()).toMatchObject({ reason: 'above_department_limit' })

    expect((await enable(projectId, { capUsd: 10 })).statusCode).toBe(200)
    await drain()
    const db = await testDb()
    const [ev] = await db.select().from(events).where(eq(events.type, 'project.coordinator_changed'))
    expect(ev).toMatchObject({ actorId: pm.id, payload: { before: { enabled: false }, after: { enabled: true, capUsd: 10 } } })
    expect(await db.select({ action: settingsAudit.action, key: settingsAudit.key }).from(settingsAudit).where(eq(settingsAudit.action, 'coordinator.project_changed'))).toEqual([
      { action: 'coordinator.project_changed', key: `project:${projectId}` },
    ])
    // Turning it on looked at the project's phased items at once.
    const v = await view(id)
    expect(v).toMatchObject({ applies: true, state: 'watching', canControl: true, budget: { capUsd: 10, capMinutes: 600 } })
    expect(v.phases.map((p) => [p.number, p.title, p.state, p.progress.total])).toEqual([
      [1, 'ข้อมูล', 'running', 3],
      [2, 'หน้าจอ', 'running', 3],
    ])
    expect(v.log.map((l) => l.code)).toEqual(['watch_started'])

    // Admins: the department's kill switch and caps, audited; nobody else.
    expect((await call(pm, 'PUT', '/admin/coordinator', { killSwitch: true, capUsd: 15, capRunnerMinutes: 600 })).statusCode).toBe(403)
    expect((await call(admin, 'PUT', '/admin/coordinator', { killSwitch: true, capUsd: 8, capRunnerMinutes: 600 })).json()).toMatchObject({ killSwitch: true, capUsd: 8 })
    expect(await db.select({ key: settingsAudit.key }).from(settingsAudit).where(eq(settingsAudit.action, 'coordinator.department_changed'))).toEqual([{ key: 'coordinator' }])
    // Stopped: no sweep, and the project's cap is held to the department's lower one.
    expect(await coordinatorSweep(deps())).toBe(0)
    expect(await view(id)).toMatchObject({ state: 'stopped', budget: { capUsd: 8 } })
  })

  it('watches: a held run, a stall and failed checks are logged once and told to the planners; cleared when they pass', async () => {
    const { id, projectId, children } = await phased()
    expect((await enable(projectId)).statusCode).toBe(200)
    await drain()
    const r = await runner()
    // Phase 1: a run past its lease, held for its runner; phase 2: a run with no step for 40 minutes.
    const held = await runOn(children[0]!, r, 50, -5, new Date(Date.now() + 10 * 60 * MIN))
    await runOn(children[1]!, r, 40, 5)
    await coordinatorTick(deps(), id)
    await drain()
    let v = await view(id)
    expect(v.phases.map((p) => p.signals.map((s) => s.signal))).toEqual([['run_held'], ['no_progress']])
    expect(v.phases[0]!.runner).toMatchObject({ name: 'lab-mac-02', running: true })
    expect(v.log.filter((l) => l.code === 'signal_raised').map((l) => [l.signal, l.phaseNumber])).toEqual(
      expect.arrayContaining([
        ['run_held', 1],
        ['no_progress', 2],
      ]),
    )
    // The PM and the SA are told, once per problem; others are not (phase B: the stalled run's owner is nudged).
    expect((await myNotes(pm)).length).toBe(2)
    expect((await myNotes(sa)).length).toBe(2)
    expect((await myNotes(dev)).map((n) => n.body)).toEqual([expect.stringContaining('เฟส 2: runner lab-mac-02 ไม่มีความคืบหน้า')])
    expect((await myNotes(pm)).map((n) => n.body).sort()).toEqual([expect.stringContaining('เฟส 1: งานพักไว้รอ runner lab-mac-02'), expect.stringContaining('เฟส 2: ไม่มีความคืบหน้า')].sort())
    await coordinatorTick(deps(), id)
    expect((await myNotes(pm)).length).toBe(2)

    // The held run ends; phase 1's merge request fails its pipeline.
    const db = await testDb()
    await db.update(agentRuns).set({ state: 'succeeded', endedAt: new Date() }).where(eq(agentRuns.id, held))
    const [repo] = await db.insert(projectRepos).values({ projectId, externalId: 9, pathWithNamespace: 'fin/pay', webUrl: 'https://git.example.invalid/fin/pay', defaultBranch: 'main' }).returning()
    await db.insert(mergeRequests).values({ repoId: repo!.id, mrIid: 4, workItemId: children[0]!, title: 'phase 1', url: 'https://git.example.invalid/fin/pay/-/merge_requests/4', state: 'opened', sourceBranch: 'yoda/p1', pipeline: 'failed' })
    await coordinatorTick(deps(), id)
    v = await view(id)
    expect(v.phases[0]!.signals.map((s) => s.signal)).toEqual(['checks_failed'])
    expect(v.phases[0]!.mr).toMatchObject({ iid: 4, pipeline: 'failed' })
    // (Phase D logs the merge order and release plan too; the signals are what this is about.)
    expect(v.log.filter((l) => l.code.startsWith('signal_')).slice(0, 2).map((l) => [l.code, l.signal]).sort()).toEqual([
      ['signal_cleared', 'run_held'],
      ['signal_raised', 'checks_failed'],
    ])
  })

  it('pause and resume: planners only, audited; paused it still logs but tells no one', async () => {
    const { id, projectId, children } = await phased()
    expect((await enable(projectId)).statusCode).toBe(200)
    await drain()
    expect((await call(dev, 'POST', `/work-items/${id}/coordinator/pause`, {})).statusCode).toBe(403)
    expect((await call(outsider, 'GET', `/work-items/${id}/coordinator`)).statusCode).toBe(404)
    expect((await call(nurse, 'GET', `/work-items/${id}/coordinator`)).statusCode).toBe(403)
    expect(await view(id, dev)).toMatchObject({ applies: true, canControl: false })

    const paused = await call(sa, 'POST', `/work-items/${id}/coordinator/pause`, { reason: 'รอคุยกับผู้ขอ' })
    expect(paused.statusCode, paused.body).toBe(200)
    expect(paused.json()).toMatchObject({ state: 'paused', paused: { byName: expect.any(String), reason: 'รอคุยกับผู้ขอ' } })
    expect((await call(sa, 'POST', `/work-items/${id}/coordinator/pause`, {})).json()).toMatchObject({ reason: 'already_paused' })

    await runOn(children[1]!, await runner(), 40, 5)
    await coordinatorTick(deps(), id)
    const v = await view(id)
    expect(v.phases[1]!.signals.map((s) => s.signal)).toEqual(['no_progress'])
    expect((await myNotes(pm)).length).toBe(0)
    expect(v.log.find((l) => l.code === 'paused')).toMatchObject({ kind: 'person', reason: 'รอคุยกับผู้ขอ' })

    expect((await call(pm, 'POST', `/work-items/${id}/coordinator/resume`, {})).json()).toMatchObject({ state: 'watching', paused: null })
    await drain()
    const db = await testDb()
    expect((await db.select({ type: events.type }).from(events).where(eq(events.workItemId, id))).map((e) => e.type)).toEqual(
      expect.arrayContaining(['work_item.coordinator_paused', 'work_item.coordinator_resumed']),
    )
    // A phase item has no panel of its own.
    expect(await view(children[0]!)).toMatchObject({ applies: false })
  })

  it('the daily digest goes to planners and phase workers on days with a change, not when paused (D8)', async () => {
    const { id, projectId, children } = await phased()
    expect((await enable(projectId)).statusCode).toBe(200)
    await drain()
    const db = await testDb()
    // dev works on phase 1's implement task.
    const [impl] = await db.select().from(tasks).where(and(eq(tasks.workItemId, children[0]!), eq(tasks.templateTaskKey, 'implement')))
    expect((await call(pm, 'POST', `/tasks/${impl!.id}/assign`, { personId: dev.id })).statusCode).toBe(200)
    await coordinatorTick(deps(), id)
    expect(await coordinatorDigest(deps())).toBe(1)
    const digest = (await myNotes(dev)).filter((n) => n.title.startsWith('สรุปประจำวัน'))
    expect(digest).toHaveLength(1)
    expect(digest[0]!.body).toContain('เฟส 2: กำลังทำ 2')
    expect(digest[0]!.body).toContain('ค่าใช้จ่าย: AI 0.00 / 15 USD')
    expect((await myNotes(pm)).filter((n) => n.title.startsWith('สรุปประจำวัน'))).toHaveLength(1)
    expect((await myNotes(qc)).length).toBe(0)
    // Nothing changed since: no digest.
    await coordinatorTick(deps(), id)
    expect(await coordinatorDigest(deps())).toBe(0)

    // Spend past the cap: a new signal, but the coordinator is paused: logged, no digest.
    await db.insert(aiCalls).values({ projectId, taskId: impl!.id, job: 'draft-task', ok: true, costUsd: '16' })
    expect((await call(pm, 'POST', `/work-items/${id}/coordinator/pause`, {})).statusCode).toBe(200)
    await coordinatorTick(deps(), id)
    expect((await view(id)).signals.map((s) => s.signal)).toEqual(['budget_cap'])
    expect(await coordinatorDigest(deps(), new Date(Date.now() + 24 * 60 * MIN))).toBe(0)
    expect((await db.select().from(coordinatorLog).where(and(eq(coordinatorLog.workItemId, id), eq(coordinatorLog.code, 'digest_sent')))).length).toBe(1)
  })

  it('only staff who see the project hear from it; spend counts task-less AI calls; a restart sends one summary; stale and closed items show no signals', async () => {
    const { id, projectId, children } = await phased()
    expect((await enable(projectId)).statusCode).toBe(200)
    await drain()
    const db = await testDb()
    // The SA stopped being staff: still a member, never told.
    await db.update(people).set({ staffOverride: false }).where(eq(people.id, sa.id))
    const r = await runner()
    await runOn(children[0]!, r, 40, 60)
    // Phase planning has no task: it still counts for the item (13 of 15 USD: a warning).
    await db.insert(aiCalls).values({ projectId, taskId: null, workItemId: id, job: 'draft', feature: 'phase-plan', ok: true, costUsd: '13' })
    await coordinatorTick(deps(), id)
    expect((await view(id)).budget).toMatchObject({ usd: 13, capUsd: 15 })
    const first = (await myNotes(pm)).map((n) => n.body)
    expect(first).toHaveLength(2)
    expect(first).toEqual(expect.arrayContaining([expect.stringContaining('ใช้งบ AI ไปแล้ว 13 จาก 15 USD'), expect.stringContaining('เฟส 1: ไม่มีความคืบหน้า')]))
    expect(await myNotes(sa)).toEqual([])

    // Switched off, problems pile up, switched back on: one summary, not a message per problem.
    expect((await enable(projectId, { enabled: false })).statusCode).toBe(200)
    await runOn(children[1]!, r, 45, 60)
    expect((await enable(projectId)).statusCode).toBe(200)
    await drain()
    let notes = await myNotes(pm)
    expect(notes).toHaveLength(3)
    expect(notes.find((n) => n.body.startsWith('เริ่มเฝ้าดู'))!.body).toContain('พบ 3 เรื่องที่ต้องดู')
    expect((await view(id)).log.find((l) => l.code === 'notified')).toMatchObject({ params: { signals: 3, notified: 1 } })
    await coordinatorTick(deps(), id)
    expect(await myNotes(pm)).toHaveLength(3)

    // The kill switch off again (and no USD cap now): one summary on the next look; the cap shows as none.
    await call(admin, 'PUT', '/admin/coordinator', { killSwitch: true, capUsd: 15, capRunnerMinutes: 600 })
    await call(admin, 'PUT', '/admin/coordinator', { killSwitch: false, capUsd: 0, capRunnerMinutes: 600 })
    await coordinatorTick(deps(), id)
    notes = await myNotes(pm)
    expect(notes.filter((n) => n.body.startsWith('เริ่มเฝ้าดู'))).toHaveLength(2)
    expect((await view(id)).budget).toMatchObject({ usd: 13, capUsd: 0 })
    expect(await coordinatorDigest(deps())).toBe(1)
    expect((await myNotes(pm)).find((n) => n.title.startsWith('สรุปประจำวัน'))!.body).toContain('AI 13.00 USD (ไม่จำกัด)')

    // The last look is old: its signals are not shown as current.
    expect((await view(id)).phases.flatMap((p) => p.signals)).not.toEqual([])
    await db.update(coordinatorStates).set({ lastTickAt: new Date(Date.now() - 2 * 60 * MIN) }).where(eq(coordinatorStates.workItemId, id))
    let v = await view(id)
    expect(v.state).toBe('watching')
    expect(v.phases.flatMap((p) => p.signals)).toEqual([])
    // Cancelled: not watched, no signals, no controls; the log stays.
    await coordinatorTick(deps(), id)
    await db.update(workItems).set({ state: 'cancelled' }).where(eq(workItems.id, id))
    v = await view(id)
    expect(v).toMatchObject({ applies: true, state: 'not_watched', canControl: false, signals: [] })
    expect(v.phases.flatMap((p) => p.signals)).toEqual([])
    expect(v.log.length).toBeGreaterThan(0)
  })
})
