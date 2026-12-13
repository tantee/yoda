import type { LiveEvent, Me, WorkingHours } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { agentRuns, aiCalls, discussions, events, notifications, people, projectMembers, projects, runners, runnerSettings, tasks, workItems } from '../src/db/schema.js'
import { claimTask, expireLeases, heartbeat, listAvailableTasks, myRuns, releaseHeldRun, releaseRun, requireLiveRun, type RunnerCtx } from '../src/runners/claims.js'
import { storeSessionSteps } from '../src/runners/session.js'
import { postProgress, submitResult, writeKnowledge, getContextPack } from '../src/runners/work.js'
import { meFromPerson, revokeRunner } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { deliverable } from '../src/routes/stream.js'
import { runWork } from '../src/work/context.js'
import { retryAiTask } from '../src/work/engine.js'
import { getTask, getTodo, getWorkItemDetail, tasksWithContext } from '../src/work/queries.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDb, testDeps } from './helpers.js'

type TaskRow = typeof tasks.$inferSelect

let deps: AppDeps & { now: () => Date }
let clock: Date
let owner: Me
let other: Me
let projectId: string
let itemId: string
let implement: TaskRow
let draftTests: TaskRow

// Wednesday 2026-11-25 10:00 in Asia/Bangkok (UTC+7).
const WED_10 = new Date('2026-11-25T03:00:00Z')
// Sunday 2026-11-29 10:00 in Asia/Bangkok.
const SUN_10 = new Date('2026-11-29T03:00:00Z')
const WEEKDAYS: WorkingHours = { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' }

async function person(username: string, opts: { admin?: boolean } = {}): Promise<Me> {
  const db = await testDb()
  const [p] = await db
    .insert(people)
    .values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true, isAdmin: opts.admin ?? false })
    .returning()
  return meFromPerson(p!)
}

async function runner(who: Me, patch: Partial<typeof runners.$inferInsert> = {}): Promise<RunnerCtx> {
  const db = await testDb()
  const { hash, prefix } = newRunnerToken()
  const [r] = await db
    .insert(runners)
    .values({
      name: `${who.username}-runner`,
      kind: 'server',
      ownerId: who.id,
      accountType: 'api-key',
      capabilities: ['code-change'],
      mode: 'unattended',
      tokenHash: hash,
      tokenPrefix: prefix,
      createdBy: who.id,
      ...patch,
    })
    .returning()
  return { runner: r!, owner: who }
}

async function addTask(values: Partial<typeof tasks.$inferInsert> & { templateTaskKey: string }): Promise<TaskRow> {
  const db = await testDb()
  const [t] = await db
    .insert(tasks)
    .values({ workItemId: itemId, projectId, stepKey: 'dev', attempt: 1, type: 'ai', role: 'DEV', executor: 'ai', state: 'open', ...values })
    .returning()
  return t!
}

const taskRow = async (id: string) => (await (await testDb()).select().from(tasks).where(eq(tasks.id, id)))[0]!
const runsOf = async (taskId: string) => (await testDb()).select().from(agentRuns).where(eq(agentRuns.taskId, taskId))
const listed = async (rc: RunnerCtx, capabilities?: RunnerCtx['runner']['capabilities']) =>
  (await listAvailableTasks(deps, rc, capabilities ? { capabilities: capabilities as never } : {})).map((t) => t.taskId)

async function refused(p: Promise<unknown>, reason: string): Promise<void> {
  await expect(p).rejects.toMatchObject({ statusCode: 409, body: { error: 'invalid_state', reason } })
}

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  clock = WED_10
  const base = await testDeps()
  deps = { ...base, now: () => clock }
  owner = await person('dev')
  other = await person('outsider')
  const [p] = await db.insert(projects).values({ name: 'Lab' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values({ projectId, personId: owner.id, roles: ['DEV'] })
  const templateId = (await latestTemplate(db, 'bug-fix'))!.id
  const [w] = await db
    .insert(workItems)
    .values({ projectId, templateId, title: 'Fix lab report', ownerId: owner.id, currentStepKey: 'dev' })
    .returning()
  itemId = w!.id
  implement = await addTask({ templateTaskKey: 'implement' })
  draftTests = await addTask({ templateTaskKey: 'draft-tests', role: 'QC' })
})

describe('listAvailableTasks', () => {
  it('offers an open code-change AI task to a code-change runner of a project member', async () => {
    const rc = await runner(owner)
    const list = await listAvailableTasks(deps, rc, {})
    expect(list).toEqual([
      {
        kind: 'task',
        taskId: implement.id,
        title: expect.objectContaining({ en: expect.any(String), th: expect.any(String) }),
        workItemId: itemId,
        workItemTitle: 'Fix lab report',
        projectName: 'Lab',
        capability: 'code-change',
        stepKey: 'dev',
        priority: 'normal',
        createdAt: implement.createdAt.toISOString(),
      },
    ])
  })

  it('never offers draft-text, other capabilities, no-AI projects or projects the owner cannot see', async () => {
    const rc = await runner(owner)
    expect(await listed(rc)).not.toContain(draftTests.id)
    expect(await listed(rc, ['analyze-repo'])).toEqual([])
    expect(await listed(await runner(owner, { capabilities: ['analyze-repo'] }))).toEqual([])
    expect(await listed(await runner(other))).toEqual([])
    const db = await testDb()
    await db.update(projects).set({ noAi: true }).where(eq(projects.id, projectId))
    expect(await listed(rc)).toEqual([])
  })

  it('refuses an on-demand runner polling the queue (a personal subscription); a direct claim still works', async () => {
    const rc = await runner(owner, { accountType: 'personal-subscription', mode: 'on-demand' })
    await refused(listAvailableTasks(deps, rc, {}), 'on_demand_runner')
    const { run } = await claimTask(deps, rc, implement.id)
    expect(run.state).toBe('running')
  })

  it('admins see every project', async () => {
    const admin = await person('boss', { admin: true })
    expect(await listed(await runner(admin))).toEqual([implement.id])
  })

  it('skips assigned, claimed, superseded, other-step and parked tasks; a decided discussion unparks', async () => {
    const db = await testDb()
    const rc = await runner(owner)
    await db.update(tasks).set({ assigneeId: owner.id }).where(eq(tasks.id, implement.id))
    expect(await listed(rc)).toEqual([])
    await db.update(tasks).set({ assigneeId: null, supersededAt: new Date() }).where(eq(tasks.id, implement.id))
    expect(await listed(rc)).toEqual([])
    await db.update(tasks).set({ supersededAt: null }).where(eq(tasks.id, implement.id))
    await db.update(workItems).set({ currentStepKey: 'qc' }).where(eq(workItems.id, itemId))
    expect(await listed(rc)).toEqual([])
    await db.update(workItems).set({ currentStepKey: 'dev' }).where(eq(workItems.id, itemId))

    const [d] = await db
      .insert(discussions)
      .values({ projectId, workItemId: itemId, taskId: implement.id, question: 'which?', raisedBy: owner.id })
      .returning()
    await db.update(tasks).set({ parkedDiscussionId: d!.id }).where(eq(tasks.id, implement.id))
    expect(await listed(rc)).toEqual([])
    await db.update(discussions).set({ state: 'decided' }).where(eq(discussions.id, d!.id))
    expect(await listed(rc)).toEqual([implement.id])

    await claimTask(deps, rc, implement.id)
    expect(await listed(rc)).toEqual([])
  })

  it('orders by priority (urgent first), then oldest', async () => {
    const db = await testDb()
    const templateId = (await latestTemplate(db, 'bug-fix'))!.id
    const [w2] = await db
      .insert(workItems)
      .values({ projectId, templateId, title: 'Urgent', ownerId: owner.id, currentStepKey: 'dev', priority: 'urgent' })
      .returning()
    const [urgent] = await db
      .insert(tasks)
      .values({ workItemId: w2!.id, projectId, stepKey: 'dev', templateTaskKey: 'implement', attempt: 1, type: 'ai', role: 'DEV', executor: 'ai', state: 'open' })
      .returning()
    expect(await listed(await runner(owner))).toEqual([urgent!.id, implement.id])
  })
})

describe('claimTask', () => {
  it('claims: the task is in progress and the run is running with a lease', async () => {
    const rc = await runner(owner)
    const { run } = await claimTask(deps, rc, implement.id)
    expect(run).toMatchObject({ taskId: implement.id, runnerId: rc.runner.id, runnerName: 'dev-runner', state: 'running' })
    expect(new Date(run.leaseExpiresAt).getTime()).toBe(WED_10.getTime() + 600_000)
    expect((await taskRow(implement.id)).state).toBe('in_progress')
    const [ev] = await (await testDb()).select().from(events).where(eq(events.type, 'run.claimed'))
    expect(ev).toMatchObject({ actorId: owner.id, actorKind: 'ai', taskId: implement.id })
    expect(ev!.payload).toMatchObject({ runId: run.id, onBehalfOf: owner.id })
  })

  it('a second claim by another runner is refused', async () => {
    await claimTask(deps, await runner(owner), implement.id)
    await refused(claimTask(deps, await runner(owner, { name: 'second' }), implement.id), 'task_unavailable')
  })

  it('two concurrent claims: exactly one wins', async () => {
    const a = await runner(owner)
    const b = await runner(owner, { name: 'b' })
    const results = await Promise.allSettled([claimTask(deps, a, implement.id), claimTask(deps, b, implement.id)])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult
    expect(lost.reason).toMatchObject({ statusCode: 409, body: { error: 'invalid_state' } })
    expect(await runsOf(implement.id)).toHaveLength(1)
  })

  it('refuses draft-text tasks and tasks of projects the owner cannot see', async () => {
    await refused(claimTask(deps, await runner(owner), draftTests.id), 'task_unavailable')
    await expect(claimTask(deps, await runner(other), implement.id)).rejects.toMatchObject({ statusCode: 404 })
  })
})

describe('safeguards', () => {
  it('global pause', async () => {
    await (await testDb()).update(runnerSettings).set({ paused: true })
    await refused(claimTask(deps, await runner(owner), implement.id), 'all_runners_paused')
  })

  it('runner pause, read from the runner row at claim time', async () => {
    const rc = await runner(owner)
    await (await testDb()).update(runners).set({ paused: true }).where(eq(runners.id, rc.runner.id))
    await refused(claimTask(deps, rc, implement.id), 'runner_paused')
  })

  it('outside working hours (Asia/Bangkok) for unattended claims', async () => {
    const rc = await runner(owner, { workingHours: WEEKDAYS })
    clock = SUN_10
    await refused(claimTask(deps, rc, implement.id), 'outside_hours')
    clock = new Date('2026-11-25T10:30:00Z') // Wednesday 17:30 in Bangkok
    await refused(claimTask(deps, rc, implement.id), 'outside_hours')
    clock = WED_10
    await claimTask(deps, rc, implement.id)
  })

  it('at capacity', async () => {
    const rc = await runner(owner, { maxConcurrent: 1 })
    const [w] = await (await testDb())
      .insert(tasks)
      .values({ workItemId: itemId, projectId, stepKey: 'dev', templateTaskKey: 'review-code', attempt: 1, type: 'human', role: 'DEV', executor: 'human', state: 'open', assigneeId: owner.id })
      .returning()
    await claimTask(deps, rc, w!.id)
    await refused(claimTask(deps, rc, implement.id), 'at_capacity')
  })

  it('personal subscription unattended: refused until the admin allows it', async () => {
    const rc = await runner(owner, { accountType: 'personal-subscription' })
    await refused(claimTask(deps, rc, implement.id), 'personal_unattended_not_allowed')
    await (await testDb()).update(runnerSettings).set({ allowPersonalUnattended: true })
    await claimTask(deps, rc, implement.id)
  })

  it('no-AI project', async () => {
    const db = await testDb()
    const rc = await runner(owner)
    const own = await addTask({ templateTaskKey: 'review-code', type: 'human', executor: 'human', assigneeId: owner.id })
    await db.update(projects).set({ noAi: true }).where(eq(projects.id, projectId))
    await refused(claimTask(deps, rc, own.id), 'no_ai')
  })

  it('budget used up', async () => {
    const db = await testDb()
    await db.update(projects).set({ aiBudgetUsd: '1.00' }).where(eq(projects.id, projectId))
    await db.insert(aiCalls).values({ projectId, job: 'draft', ok: true, costUsd: '1.500000' })
    await refused(claimTask(deps, await runner(owner), implement.id), 'budget_exceeded')
  })

  it('on demand: the owner claims their own assigned human task outside working hours', async () => {
    const rc = await runner(owner, { workingHours: WEEKDAYS })
    const own = await addTask({ templateTaskKey: 'review-code', type: 'human', executor: 'human', assigneeId: owner.id })
    clock = SUN_10
    const { run } = await claimTask(deps, rc, own.id)
    expect(run.state).toBe('running')
    expect((await taskRow(own.id)).state).toBe('in_progress')
  })
})

describe('leases', () => {
  it('heartbeat extends the lease', async () => {
    const rc = await runner(owner)
    const { run } = await claimTask(deps, rc, implement.id)
    clock = new Date(WED_10.getTime() + 300_000)
    const { leaseExpiresAt } = await heartbeat(deps, rc, run.id)
    expect(new Date(leaseExpiresAt).getTime()).toBe(clock.getTime() + 600_000)
  })

  it('heartbeat ends the run (released, task_unavailable) when its task was reassigned or superseded', async () => {
    const db = await testDb()
    const rc = await runner(owner)
    const { run } = await claimTask(deps, rc, implement.id)
    await db.update(tasks).set({ assigneeId: other.id, executor: 'human' }).where(eq(tasks.id, implement.id))
    await refused(heartbeat(deps, rc, run.id), 'run_not_active')
    const [r] = await runsOf(implement.id)
    expect(r).toMatchObject({ state: 'released' })
    const [ev] = await db.select().from(events).where(and(eq(events.type, 'run.released'), eq(events.taskId, implement.id)))
    expect(ev).toMatchObject({ reason: 'task_unavailable' })
    // Not a strike, and a later call on the run stays refused.
    expect(r!.error).toBeNull()
    await refused(heartbeat(deps, rc, run.id), 'run_not_active')

    await db.update(tasks).set({ assigneeId: null, executor: 'ai', state: 'open' }).where(eq(tasks.id, implement.id))
    const { run: run2 } = await claimTask(deps, rc, implement.id)
    await heartbeat(deps, rc, run2.id)
    await db.update(tasks).set({ supersededAt: new Date() }).where(eq(tasks.id, implement.id))
    await refused(heartbeat(deps, rc, run2.id), 'run_not_active')
    expect((await runsOf(implement.id)).find((x) => x.id === run2.id)).toMatchObject({ state: 'released' })
  })

  it('expireLeases: an expired run reopens its AI task; the stale heartbeat is refused', async () => {
    const rc = await runner(owner)
    const { run } = await claimTask(deps, rc, implement.id)
    clock = new Date(WED_10.getTime() + 601_000)
    // Before the sweep, the lapsed lease already refuses calls on the run.
    await refused(heartbeat(deps, rc, run.id), 'run_not_active')
    await expireLeases(deps)
    const [r] = await runsOf(implement.id)
    expect(r).toMatchObject({ state: 'expired' })
    expect(r!.endedAt).not.toBeNull()
    expect((await taskRow(implement.id)).state).toBe('open')
    expect(await listed(rc)).toEqual([implement.id])
    await refused(heartbeat(deps, rc, run.id), 'run_not_active')
    expect(await (await testDb()).select().from(events).where(eq(events.type, 'run.expired'))).toHaveLength(1)
  })

  it('expireLeases leaves a live run and a person’s task with that person', async () => {
    const rc = await runner(owner, { maxConcurrent: 2 })
    const own = await addTask({ templateTaskKey: 'review-code', type: 'human', executor: 'human', assigneeId: owner.id })
    const { run } = await claimTask(deps, rc, own.id)
    await expireLeases(deps)
    expect((await runsOf(own.id))[0]!.state).toBe('running')
    clock = new Date(WED_10.getTime() + 601_000)
    await expireLeases(deps)
    expect((await runsOf(own.id))[0]!.state).toBe('expired')
    expect(await taskRow(own.id)).toMatchObject({ state: 'in_progress', assigneeId: owner.id })
    await refused(requireLiveRun((await testDb()) as never, rc, run.id), 'run_not_active')
  })

  it('heartbeats tell the staff live stream at most once a minute per run; requesters never get it', async () => {
    const rc = await runner(owner)
    const { run } = await claimTask(deps, rc, implement.id)
    const seen: LiveEvent[] = []
    const off = deps.bus.subscribe((e) => { if (e.type === 'run.heartbeat') seen.push(e) })
    try {
      const at = async (s: number) => {
        clock = new Date(WED_10.getTime() + s * 1000)
        await heartbeat(deps, rc, run.id)
      }
      await at(30)
      await at(60) // 30 s after the last one: throttled
      await at(95)
      expect(seen).toHaveLength(2)
      expect(seen[0]).toEqual({ type: 'run.heartbeat', projectId, workItemId: itemId, taskId: implement.id, conversationId: null, personId: null })
      const db = await testDb()
      const [p] = await db.insert(people).values({ keycloakSub: 'sub-req', username: 'req', displayName: 'req', lastSeenStaff: false }).returning()
      expect(await deliverable(db, meFromPerson(p!), seen[0]!)).toBe(false)
      expect(await deliverable(db, owner, seen[0]!)).toBe(true)
    } finally {
      off()
    }
  })

  it('a heartbeat from another runner is refused', async () => {
    const { run } = await claimTask(deps, await runner(owner), implement.id)
    await refused(heartbeat(deps, await runner(owner, { name: 'x' }), run.id), 'run_not_active')
  })
})

describe('releaseRun and the 3-strike rule', () => {
  it('release without failure reopens the task and is not a strike', async () => {
    const rc = await runner(owner)
    for (let i = 0; i < 3; i++) {
      const { run } = await claimTask(deps, rc, implement.id)
      await releaseRun(deps, rc, { runId: run.id, reason: 'shutting down', failed: false })
    }
    expect((await runsOf(implement.id)).map((r) => r.state)).toEqual(['released', 'released', 'released'])
    expect((await taskRow(implement.id)).state).toBe('open')
    expect(await listed(rc)).toEqual([implement.id])
    expect(await (await testDb()).select().from(events).where(eq(events.type, 'ai.failed'))).toHaveLength(0)
  })

  it('three failed or expired runs hand the task back to people', async () => {
    const db = await testDb()
    const rc = await runner(owner)
    const first = await claimTask(deps, rc, implement.id)
    await releaseRun(deps, rc, { runId: first.run.id, reason: 'tests fail', failed: true })
    expect(await listed(rc)).toEqual([implement.id])
    await claimTask(deps, rc, implement.id)
    clock = new Date(clock.getTime() + 601_000)
    await expireLeases(deps)
    expect(await listed(rc)).toEqual([implement.id])
    const third = await claimTask(deps, rc, implement.id)
    await releaseRun(deps, rc, { runId: third.run.id, reason: 'gave up', failed: true })

    expect((await runsOf(implement.id)).map((r) => r.state).sort()).toEqual(['expired', 'failed', 'failed'])
    const [failed] = await db.select().from(events).where(and(eq(events.type, 'ai.failed'), eq(events.taskId, implement.id)))
    expect(failed!.reason).toBe('runner_failed')
    expect(await taskRow(implement.id)).toMatchObject({ state: 'open', assigneeId: null })
    expect(await listed(rc)).toEqual([])
    // Offered to people: the PM sees it, and the work item shows that the AI could not finish it.
    const detail = await getWorkItemDetail(db, owner, itemId)
    expect(detail.tasks.find((t) => t.id === implement.id)).toMatchObject({ aiStatus: 'failed', aiFailReason: 'runner_failed' })
    const admin = await person('boss', { admin: true })
    expect((await getTodo(db, admin)).confirmations.map((t) => t.id)).toContain(implement.id)

    // A PM retry offers it to runners again, with fresh strikes.
    await runWork(deps, { id: admin.id, kind: 'person' }, (ctx) => retryAiTask(ctx, admin, implement.id))
    expect(await listed(rc)).toEqual([implement.id])
    const fourth = await claimTask(deps, rc, implement.id)
    await releaseRun(deps, rc, { runId: fourth.run.id, reason: 'again', failed: true })
    expect(await listed(rc)).toEqual([implement.id])
  })

  it('counts strikes per task row, not across attempts', async () => {
    const db = await testDb()
    const rc = await runner(owner)
    for (let i = 0; i < 2; i++) {
      const { run } = await claimTask(deps, rc, implement.id)
      await releaseRun(deps, rc, { runId: run.id, reason: 'x', failed: true })
    }
    await db.update(tasks).set({ state: 'rejected' }).where(eq(tasks.id, implement.id))
    const attempt2 = await addTask({ templateTaskKey: 'implement', attempt: 2 })
    const { run } = await claimTask(deps, rc, attempt2.id)
    await releaseRun(deps, rc, { runId: run.id, reason: 'x', failed: true })
    expect(await db.select().from(events).where(eq(events.type, 'ai.failed'))).toHaveLength(0)
    expect(await listed(rc)).toEqual([attempt2.id])
  })

  it('refuses to release a run that is not live', async () => {
    const rc = await runner(owner)
    const { run } = await claimTask(deps, rc, implement.id)
    await releaseRun(deps, rc, { runId: run.id, reason: 'done', failed: false })
    await refused(releaseRun(deps, rc, { runId: run.id, reason: 'again', failed: false }), 'run_not_active')
  })
})

describe('revoke vs claim', () => {
  it('a runner revoked after authenticating cannot claim', async () => {
    const rc = await runner(owner)
    await revokeRunner(deps, owner, rc.runner.id)
    await refused(claimTask(deps, rc, implement.id), 'runner_revoked')
    expect(await runsOf(implement.id)).toHaveLength(0)
  })

  it('runs claimed before the revoke are released', async () => {
    const rc = await runner(owner)
    await claimTask(deps, rc, implement.id)
    await revokeRunner(deps, owner, rc.runner.id)
    expect((await runsOf(implement.id))[0]!.state).toBe('released')
    expect((await taskRow(implement.id)).state).toBe('open')
  })

  it('claim racing a revoke never leaves a running run behind', async () => {
    for (let i = 0; i < 5; i++) {
      const db = await testDb()
      await db.delete(agentRuns)
      await db.update(tasks).set({ state: 'open' }).where(eq(tasks.id, implement.id))
      const rc = await runner(owner, { name: `r${i}` })
      const order = i % 2 === 0
        ? [claimTask(deps, rc, implement.id), revokeRunner(deps, owner, rc.runner.id)]
        : [revokeRunner(deps, owner, rc.runner.id), claimTask(deps, rc, implement.id)]
      const results = await Promise.allSettled(order)
      for (const r of results) {
        if (r.status === 'rejected') expect(r.reason).toMatchObject({ body: { error: 'invalid_state', reason: 'runner_revoked' } })
      }
      expect((await runsOf(implement.id)).filter((r) => r.state === 'running')).toHaveLength(0)
      expect((await taskRow(implement.id)).state).toBe('open')
    }
  })
})

describe('task view', () => {
  it('staff see the latest run on the work item; task lists carry no run', async () => {
    const db = await testDb()
    const rc = await runner(owner)
    await claimTask(deps, rc, implement.id)
    const detail = await getWorkItemDetail(db, owner, itemId)
    const t = detail.tasks.find((x) => x.id === implement.id)!
    expect(t.run).toMatchObject({ state: 'running', runnerName: 'dev-runner', branch: null })
    expect(typeof t.run!.heartbeatAt).toBe('string')
    expect(detail.tasks.find((x) => x.id === draftTests.id)!.run).toBeNull()
    const [withContext] = await tasksWithContext(db, eq(tasks.id, implement.id), [], owner)
    expect(withContext).not.toHaveProperty('run')
    expect(withContext!.capability).toBe('code-change')
  })

  it('staff see why the latest run failed; other states carry no error', async () => {
    const db = await testDb()
    const rc = await runner(owner)
    const { run } = await claimTask(deps, rc, implement.id)
    await releaseRun(deps, rc, { runId: run.id, failed: true, reason: 'claude printed no JSON result' })
    const t = (await getWorkItemDetail(db, owner, itemId)).tasks.find((x) => x.id === implement.id)!
    expect(t.run).toMatchObject({ state: 'failed', error: 'claude printed no JSON result' })
    expect((await getTask(db, owner, implement.id)).run).toMatchObject({ state: 'failed', error: 'claude printed no JSON result' })
  })

  it('staff see the latest run on the task detail too', async () => {
    const db = await testDb()
    const rc = await runner(owner)
    await claimTask(deps, rc, implement.id)
    const t = await getTask(db, owner, implement.id)
    expect(t.run).toMatchObject({ state: 'running', runnerName: 'dev-runner' })
    expect((await getTask(db, owner, draftTests.id)).run).toBeNull()
  })

  it('staff see whether a task is still parked on its question; a decided question clears it', async () => {
    const db = await testDb()
    const [d] = await db
      .insert(discussions)
      .values({ projectId, workItemId: itemId, taskId: implement.id, question: 'which?', raisedBy: owner.id })
      .returning()
    await db.update(tasks).set({ parkedDiscussionId: d!.id }).where(eq(tasks.id, implement.id))
    const parkedOf = async () => (await getWorkItemDetail(db, owner, itemId)).tasks.find((x) => x.id === implement.id)!.parked
    expect(await parkedOf()).toBe(true)
    expect((await getTask(db, owner, implement.id)).parked).toBe(true)
    await db.update(discussions).set({ state: 'decided' }).where(eq(discussions.id, d!.id))
    expect(await parkedOf()).toBe(false)
    expect((await getTask(db, owner, implement.id)).parked).toBe(false)
    expect((await getTask(db, owner, draftTests.id)).parked).toBe(false)
  })
})

describe('the hold: a silent runner\'s run waits for it (runner network resilience)', () => {
  const HOUR = 3_600_000
  beforeEach(() => {
    deps = { ...deps, config: { ...deps.config, runnerHoldHours: 24 } }
  })
  const at = (ms: number) => (clock = new Date(WED_10.getTime() + ms))

  it('past the lease the run is held: not expired, not claimable by another runner, and its runner can come back', async () => {
    const rc = await runner(owner)
    const { run } = await claimTask(deps, rc, implement.id)
    expect(new Date(run.holdUntil!).getTime()).toBe(WED_10.getTime() + 24 * HOUR)
    at(2 * HOUR) // network down for two hours
    await expireLeases(deps)
    expect((await runsOf(implement.id))[0]).toMatchObject({ state: 'running' })
    await refused(claimTask(deps, await runner(owner, { name: 'other' }), implement.id), 'task_unavailable')
    expect(await myRuns(deps, rc)).toEqual([expect.objectContaining({ runId: run.id, kind: 'task', taskId: implement.id, held: true })])
    const detail = (await getTask(await testDb(), owner, implement.id)).run!
    expect(detail).toMatchObject({ state: 'running', runId: run.id, holdUntil: new Date(WED_10.getTime() + 24 * HOUR).toISOString() })
    expect(new Date(detail.leaseExpiresAt!).getTime()).toBeLessThan(clock.getTime())
    // Back: the heartbeat revives it, the lease and hold start again, and the silent time is counted as held.
    const hb = await heartbeat(deps, rc, run.id)
    expect(new Date(hb.holdUntil).getTime()).toBe(clock.getTime() + 24 * HOUR)
    const [r] = await runsOf(implement.id)
    expect(r!.heldSeconds).toBe(2 * 3600 - 600)
    expect(await myRuns(deps, rc)).toEqual([expect.objectContaining({ runId: run.id, held: false })])
  })

  it('past the hold the sweep expires it (a strike) and the runner can no longer come back', async () => {
    const rc = await runner(owner)
    const { run } = await claimTask(deps, rc, implement.id)
    at(24 * HOUR + 1000)
    await expireLeases(deps)
    expect((await runsOf(implement.id))[0]).toMatchObject({ state: 'expired' })
    await refused(heartbeat(deps, rc, run.id), 'run_not_active')
    expect(await myRuns(deps, rc)).toEqual([])
    expect(await listed(rc)).toEqual([implement.id])
  })

  it('a PM, an admin or the runner\'s owner can stop waiting: released, no strike, back in the queue', async () => {
    const db = await testDb()
    const rc = await runner(owner)
    const { run } = await claimTask(deps, rc, implement.id)
    // Not held yet: refused.
    await refused(releaseHeldRun(deps, owner, run.id), 'not_held')
    at(HOUR)
    await expect(releaseHeldRun(deps, other, run.id)).rejects.toMatchObject({ statusCode: 404 })
    const pm = await person('pm')
    await db.insert(projectMembers).values({ projectId, personId: pm.id, roles: ['PM'] })
    await releaseHeldRun(deps, pm, run.id)
    expect((await runsOf(implement.id))[0]).toMatchObject({ state: 'released' })
    const [ev] = await db.select().from(events).where(eq(events.type, 'run.released'))
    expect(ev).toMatchObject({ reason: 'hold_released', actorId: pm.id })
    expect(await listed(rc)).toEqual([implement.id])
    await refused(heartbeat(deps, rc, run.id), 'run_not_active')
  })

  it('the next run gets the previous attempts: how they ended, their progress, and the knowledge already written', async () => {
    const rc = await runner(owner)
    const { run } = await claimTask(deps, rc, implement.id)
    // The first run of a task has none.
    expect((await getContextPack(deps, rc, run.id)).text).not.toContain('# Previous attempts')
    await postProgress(deps, rc, { runId: run.id, note: 'Surveyed his-service; drafted N-01 and N-02' })
    await writeKnowledge(deps, rc, { runId: run.id, type: 'fact', title: 'N-01 overview', body: 'x' })
    at(HOUR)
    await releaseHeldRun(deps, owner, run.id)
    const next = await claimTask(deps, rc, implement.id)
    const { text } = await getContextPack(deps, rc, next.run.id)
    expect(text).toContain('# Previous attempts')
    expect(text).toContain('Why it ended: released by dev while waiting for the runner')
    expect(text).toContain('Surveyed his-service; drafted N-01 and N-02')
    expect(text).toMatch(/- fact `[0-9a-f-]{36}` \[draft\] N-01 overview/)
    expect(text).toContain('git log')
  })
})

describe('give-back: why a runner handed a run back, and the retry (1.81.0)', () => {
  const at = () => clock.toISOString()
  const http500 = () => ({ category: 'upstream_http_5xx' as const, message: "git fetch origin: fatal: unable to access 'https://oauth2:glpat-SECRET123456789@gitlab.example.org/lab/app.git/': The requested URL returned error: 500", at: at() })
  const minutes = (n: number) => (clock = new Date(clock.getTime() + n * 60_000))
  const giveBack = async (rc: RunnerCtx, cause: ReturnType<typeof http500> | { category: 'git_auth'; message: string; at: string }) => {
    const { run } = await claimTask(deps, rc, implement.id)
    return releaseRun(deps, rc, { runId: run.id, reason: `runner_environment: ${cause.message}`.slice(0, 500), failed: false, cause })
  }
  const timeline = async () =>
    (await (await testDb()).select().from(events).where(and(eq(events.taskId, implement.id)))).filter((e) => e.type === 'run.released')
  const notices = async () => (await (await testDb()).select().from(notifications)).filter((n) => n.dedupeKey?.startsWith('give-back'))

  it('stores the cause redacted, backs off 1, 2, 5, 10, then 15 minutes, and refuses claims meanwhile', async () => {
    const rc = await runner(owner)
    const other = await runner(owner, { name: 'second' })
    const first = await giveBack(rc, http500())
    expect(first.retryAt).toBe(new Date(WED_10.getTime() + 60_000).toISOString())
    const [stored] = await runsOf(implement.id)
    expect(stored!.giveBack).toMatchObject({ category: 'upstream_http_5xx', count: 1, since: WED_10.toISOString(), host: 'GitLab' })
    expect(stored!.giveBack!.message).not.toMatch(/glpat|SECRET|gitlab\.example\.org/)
    expect(stored!.giveBack!.message).toContain('500')
    // No runner takes it before the backoff passes: not listed, a claim is refused.
    expect(await listed(other)).not.toContain(implement.id)
    await refused(claimTask(deps, other, implement.id), 'retry_later')
    const backoff: number[] = []
    for (let i = 0; i < 6; i++) {
      const { retryAt } = await giveBackAfterWait(other)
      backoff.push(Math.round((Date.parse(retryAt!) - clock.getTime()) / 60_000))
    }
    expect(backoff).toEqual([2, 5, 10, 15, 15, 15])
    async function giveBackAfterWait(rc2: RunnerCtx) {
      const [last] = (await runsOf(implement.id)).sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
      clock = new Date(last!.giveBack!.retryAt!)
      minutes(0.01)
      return giveBack(rc2, http500())
    }
  })

  it('one timeline entry per cause in a row, with its count; the task page shows the latest give-back', async () => {
    const db = await testDb()
    const rc = await runner(owner)
    await giveBack(rc, http500())
    minutes(1.01)
    await giveBack(rc, http500())
    minutes(2.01)
    await giveBack(rc, http500())
    const entries = await timeline()
    expect(entries).toHaveLength(1)
    expect((entries[0]!.payload as { giveBack: { count: number } }).giveBack).toMatchObject({ count: 3, category: 'upstream_http_5xx', since: WED_10.toISOString() })
    const t = (await getWorkItemDetail(db, owner, itemId)).tasks.find((x) => x.id === implement.id)!
    expect(t.run!.giveBack).toMatchObject({ category: 'upstream_http_5xx', count: 3, transient: true, host: 'GitLab' })
    expect(Date.parse(t.run!.giveBack!.retryAt!)).toBe(clock.getTime() + 5 * 60_000)
    // A different cause starts a new streak: a new entry, the backoff from 1 minute again.
    minutes(5.01)
    const auth = await giveBack(rc, { category: 'git_auth', message: 'fatal: Authentication failed', at: at() })
    expect(Date.parse(auth.retryAt!)).toBe(clock.getTime() + 60_000)
    expect(await timeline()).toHaveLength(2)
  })

  it('an older runner: the cause is read from its runner_environment reason', async () => {
    const rc = await runner(owner)
    const { run } = await claimTask(deps, rc, implement.id)
    const out = await releaseRun(deps, rc, { runId: run.id, failed: false, reason: 'runner_environment: git fetch failed: error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502' })
    expect(out.retryAt).toBeDefined()
    expect((await runsOf(implement.id))[0]!.giveBack).toMatchObject({ category: 'upstream_http_5xx', count: 1 })
    // A release with no cause (the runner stopped) keeps none and no backoff.
    clock = new Date(out.retryAt!)
    minutes(0.01)
    const again = await claimTask(deps, rc, implement.id)
    expect(await releaseRun(deps, rc, { runId: again.run.id, failed: false, reason: 'runner_stopped' })).toEqual({})
    await claimTask(deps, rc, implement.id)
  })

  it('a cause that needs a person (auth) tells the PMs and the assignee once; a transient one tells nobody', async () => {
    const db = await testDb()
    const pm = await person('pm')
    await db.insert(projectMembers).values({ projectId, personId: pm.id, roles: ['PM'] })
    const rc = await runner(owner)
    await giveBack(rc, http500())
    expect(await notices()).toEqual([])
    minutes(1.01)
    await giveBack(rc, { category: 'git_auth', message: 'fatal: Authentication failed for https://gitlab.example.org/lab/app.git', at: at() })
    minutes(1.01)
    await giveBack(rc, { category: 'git_auth', message: 'fatal: Authentication failed', at: at() })
    const sent = await notices()
    // The PMs and the one waiting for the round (an AI task has no assignee: the work item's owner).
    expect(sent.map((n) => n.personId).sort()).toEqual([pm.id, owner.id].sort())
    expect(sent.every((n) => n.kind === 'action')).toBe(true)
    expect(sent[0]!.title).toContain('GitLab ไม่ยอมรับสิทธิ์ของรันเนอร์')
    expect(sent[0]!.body).not.toContain('gitlab.example.org')
  })

  it('blocked 30 minutes on one cause: the owner and the PMs hear it once; cleared when a run succeeds, not when a retry starts', async () => {
    const db = await testDb()
    const pm = await person('pm')
    await db.insert(projectMembers).values({ projectId, personId: pm.id, roles: ['PM'] })
    const rc = await runner(owner)
    const step = async () => {
      const [last] = (await runsOf(implement.id)).sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
      clock = new Date(Date.parse(last!.giveBack!.retryAt!) + 1000)
      return giveBack(rc, http500())
    }
    await giveBack(rc, http500())
    while (clock.getTime() - WED_10.getTime() < 30 * 60_000) {
      expect(await notices()).toEqual([])
      await step()
    }
    await step()
    const sent = await notices()
    expect(sent.map((n) => n.personId).sort()).toEqual([pm.id, owner.id].sort())
    expect(sent.every((n) => n.kind === 'work_item_stuck' && n.title.startsWith('รอบพัฒนาไม่เริ่ม เพราะ GitLab ใช้ไม่ได้'))).toBe(true)
    // The next run starts its agent: the notices stay (security review M2: a retry that fails again must not hide them).
    clock = new Date(Date.parse((await getTask(db, owner, implement.id)).run!.giveBack!.retryAt!) + 1000)
    const { run } = await claimTask(deps, rc, implement.id)
    await storeSessionSteps(deps, rc, run.id, { events: [{ at: at(), kind: 'text', text: 'hello' }] })
    expect((await notices()).every((n) => n.readAt === null)).toBe(true)
    // It succeeds: they are read.
    await submitResult(deps, rc, { runId: run.id, text: 'Implemented' })
    expect((await notices()).every((n) => n.readAt !== null)).toBe(true)
  })

  it('security review of 1.81.0 (M2): from the 7th give-back of a streak each one is a strike; three strikes hand the task to people', async () => {
    const rc = await runner(owner)
    const states: string[] = []
    for (let i = 0; i < 9; i++) {
      const last = (await runsOf(implement.id)).sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())[0]
      if (last?.giveBack?.retryAt) clock = new Date(Date.parse(last.giveBack.retryAt) + 1000)
      await giveBack(rc, http500())
      const [now] = (await runsOf(implement.id)).sort((a, b) => b.startedAt.getTime() - a.startedAt.getTime())
      states.push(now!.state)
    }
    expect(states.slice(0, 6)).toEqual(Array(6).fill('released'))
    expect(states.slice(6)).toEqual(['failed', 'failed', 'failed'])
    const detail = await getWorkItemDetail(await testDb(), owner, itemId)
    expect(detail.tasks.find((t) => t.id === implement.id)).toMatchObject({ aiStatus: 'failed', aiFailReason: 'runner_failed' })
    // Still one timeline entry for the streak.
    expect((await (await testDb()).select().from(events).where(eq(events.taskId, implement.id))).filter((e) => e.type === 'run.released' || e.type === 'run.failed')).toHaveLength(1)
  })

  it('security re-review of 1.81.0 (R2): one machine\'s streak never strikes the task; that runner waits an hour, others go on', async () => {
    const a = await runner(owner)
    const b = await runner(owner, { name: 'healthy' })
    const states: string[] = []
    const waits: number[] = []
    for (let i = 0; i < 9; i++) {
      const last = (await runsOf(implement.id)).sort((x, y) => y.startedAt.getTime() - x.startedAt.getTime())[0]
      if (last?.giveBack?.retryAt) clock = new Date(Date.parse(last.giveBack.retryAt) + 1000)
      await giveBack(a, { category: 'git_auth', message: 'fatal: Authentication failed', at: at() })
      const [now] = (await runsOf(implement.id)).sort((x, y) => y.startedAt.getTime() - x.startedAt.getTime())
      states.push(now!.state)
      waits.push(Math.round((Date.parse(now!.giveBack!.retryAt!) - clock.getTime()) / 60_000))
    }
    expect(states).toEqual(Array(9).fill('released'))
    expect(waits).toEqual([1, 2, 5, 10, 15, 15, 60, 60, 60])
    const detail = await getWorkItemDetail(await testDb(), owner, itemId)
    expect(detail.tasks.find((t) => t.id === implement.id)?.aiStatus).not.toBe('failed')
    // A is held; the healthy runner takes it.
    expect(await listed(a)).not.toContain(implement.id)
    expect(await listed(b)).toContain(implement.id)
  })

  it('security review of 1.81.0 (M3): one machine\'s cause holds off that runner only; the code host\'s holds off every runner', async () => {
    const a = await runner(owner)
    const b = await runner(owner, { name: 'healthy' })
    await giveBack(a, { category: 'git_auth', message: 'fatal: Authentication failed', at: at() })
    // A waits; B takes it at once.
    expect(await listed(a)).not.toContain(implement.id)
    await refused(claimTask(deps, a, implement.id), 'retry_later')
    expect(await listed(b)).toContain(implement.id)
    const { run } = await claimTask(deps, b, implement.id)
    // B gives it back for the code host's 5xx: everyone waits, A included.
    await releaseRun(deps, b, { runId: run.id, failed: false, reason: 'runner_environment: x', cause: http500() })
    expect(await listed(a)).not.toContain(implement.id)
    expect(await listed(b)).not.toContain(implement.id)
    // A's streak is its own: B's run in between does not end it.
    minutes(2)
    await giveBack(a, { category: 'git_auth', message: 'fatal: Authentication failed', at: at() })
    const mine = (await runsOf(implement.id)).filter((r) => r.runnerId === a.runner.id).sort((x, y) => y.startedAt.getTime() - x.startedAt.getTime())
    expect(mine[0]!.giveBack).toMatchObject({ category: 'git_auth', count: 2, since: WED_10.toISOString() })
  })

  it('security review of 1.81.0 (L1): the stored note and the notices carry no host, IP address or token', async () => {
    const db = await testDb()
    const pm = await person('pm')
    await db.insert(projectMembers).values({ projectId, personId: pm.id, roles: ['PM'] })
    const rc = await runner(owner)
    const { run } = await claimTask(deps, rc, implement.id)
    // An older runner: only its reason.
    await releaseRun(deps, rc, { runId: run.id, failed: false, reason: "runner_environment: git fetch failed: fatal: Authentication failed for 'https://oauth2:tok-abc@gitlab.int/lab/a.git/' via 10.1.2.3 in /home/svc-runner/work" })
    const [ev] = (await db.select().from(events).where(eq(events.taskId, implement.id))).filter((e) => e.type === 'run.released')
    const text = JSON.stringify(ev!.payload)
    for (const gone of ['gitlab.int', 'tok-abc', '10.1.2.3', 'svc-runner']) expect(text, gone).not.toContain(gone)
    const sent = await notices()
    expect(sent.length).toBeGreaterThan(0)
    for (const n of sent) for (const gone of ['gitlab.int', 'Authentication failed', '10.1.2.3']) expect(`${n.title} ${n.body}`).not.toContain(gone)
  })
})
