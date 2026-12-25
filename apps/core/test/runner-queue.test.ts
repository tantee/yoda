import type { Me } from '@yoda/shared'
import { parseChatFailure } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { AiFailed, AiGateway } from '../src/ai/gateway.js'
import { chatReasonOf, listAiFailures, providerErrorClass, purgeAiFailures, recordAiFailure, redactSecrets } from '../src/ai/failures.js'
import { claimAgentTask } from '../src/agent-tasks/runs.js'
import { createProjectAgentTask, getAgentTask, listProjectAgentTasks } from '../src/agent-tasks/service.js'
import { ensurePersonalConversation } from '../src/chat/service.js'
import { agentRuns, agentTasks, aiFailures, people, projectMembers, projectRepos, projects, runners } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { listAvailableTasks, type RunnerCtx } from '../src/runners/claims.js'
import { requeueRunnerWork, runnerQueue } from '../src/runners/queue.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { failingModel } from './ai-mocks.js'
import { mockModels, resetDb, testConfig, testDb, testDeps } from './helpers.js'
import { auth, login, makeApp } from './support.js'

let deps: AppDeps
let admin: Me
let dev: Me
let outsider: Me
let projectId: string
let convId: string

async function person(username: string, opts: { admin?: boolean } = {}): Promise<Me> {
  const db = await testDb()
  const [p] = await db.insert(people).values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true, isAdmin: opts.admin ?? false }).returning()
  return meFromPerson(p!)
}

async function runner(who: Me, name: string, capabilities: string[], seen = true): Promise<RunnerCtx> {
  const db = await testDb()
  const { hash, prefix } = newRunnerToken()
  const [r] = await db
    .insert(runners)
    .values({
      name,
      kind: 'dev-machine',
      ownerId: who.id,
      accountType: 'api-key',
      capabilities,
      mode: 'unattended',
      maxConcurrent: 1,
      tokenHash: hash,
      tokenPrefix: prefix,
      createdBy: who.id,
      version: '1.38.0',
      lastSeenAt: seen ? new Date() : null,
    })
    .returning()
  return { runner: r!, owner: who }
}

/** A runner's poll as yoda-runner 1.38 sends it (repo keys from its config). */
const poll = (rc: RunnerCtx, repos: string[]) =>
  listAvailableTasks(deps as never, rc, { agent: { repos, unanchored: true, tools: [], write: false }, files: true })

const fresh = async (rc: RunnerCtx): Promise<RunnerCtx> => {
  const [r] = await deps.db.select().from(runners).where(eq(runners.id, rc.runner.id))
  return { runner: r!, owner: rc.owner }
}

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  deps = await testDeps()
  admin = await person('admin', { admin: true })
  dev = await person('dev')
  outsider = await person('outsider')
  const [p] = await db.insert(projects).values({ name: 'HIS', autonomy: 'propose' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values({ projectId, personId: dev.id, roles: ['DEV'] })
  await db.insert(projectRepos).values([
    { projectId, externalId: 1, pathWithNamespace: 'tnh-his/his-service', webUrl: 'https://gitlab.softstone.cc/tnh-his/his-service', defaultBranch: 'main' },
    { projectId, externalId: 2, pathWithNamespace: 'tnh-his/his-ui', webUrl: 'https://gitlab.softstone.cc/tnh-his/his-ui', defaultBranch: 'main' },
  ])
  convId = await ensurePersonalConversation(db, dev)
})

afterEach(async () => {
  await (deps.jobs as InlineJobQueue).drain()
})

/** The owner's report: "ให้ runner ช่วย" from the chat on both repos, a runner that never takes it. */
const askRunner = () => createProjectAgentTask(deps, dev, projectId, { presetKey: 'explore', goal: 'อยากให้ลอง design mockup ใหม่ให้หน่อย', conversationId: convId })

/** The reasons without the runner ids (asserted on their own below). */
const reasonsOf = async (id: string, me: Me = dev) =>
  (await runnerQueue(deps.db, me)).items.find((i) => i.id === id)?.reasons.map(({ runnerId: _id, ...r }) => r)

describe('runner queue: why an agent task waits (same gates as the claim)', () => {
  it('a runner without the agent capability (the default code-change) is never offered the chat task, and the queue says so', async () => {
    const id = await askRunner()
    const rc = await runner(dev, 'yoda-softstone', ['code-change'])
    expect(await poll(rc, ['tnh-his/his-service', 'tnh-his/his-ui'])).toEqual([])
    expect(await reasonsOf(id)).toEqual([{ code: 'runner_no_capability', capability: 'agent', runner: 'yoda-softstone' }])    // The reason names the runner's id, and its owner (or an admin) may edit it: the queue links to "turn it on".
    const q = await runnerQueue(deps.db, dev)
    expect(q.items[0]!.reasons[0]!.runnerId).toBe(rc.runner.id)
    expect(q.runners.find((r) => r.id === rc.runner.id)?.editable).toBe(true)
    expect((await runnerQueue(deps.db, admin)).runners.find((r) => r.id === rc.runner.id)?.editable).toBe(true)
    const other = await runner(admin, 'server-01', ['code-change'])
    expect((await runnerQueue(deps.db, dev)).runners.find((r) => r.id === other.runner.id)?.editable).toBe(false)
  })

  it('names the repo the online runner cannot reach, from what it last asked for', async () => {
    const id = await askRunner()
    let rc = await runner(dev, 'mac', ['agent'])
    // Not polled since core 1.40: the queue cannot tell yet.
    expect(await reasonsOf(id)).toEqual([{ code: 'runner_not_polled', runner: 'mac' }])
    expect(await poll(rc, ['gitlab.softstone.cc/tnh-his/his-service'])).toEqual([])
    expect(await reasonsOf(id)).toEqual([{ code: 'runner_repo', repo: 'tnh-his/his-ui', runner: 'mac' }])
    rc = await fresh(rc)
    const listed = await poll(rc, ['gitlab.softstone.cc/tnh-his/his-service', 'tnh-his/his-ui'])
    expect(listed.map((t) => t.taskId)).toEqual([id])
    expect(await reasonsOf(id)).toEqual([{ code: 'ready', runner: 'mac' }])
    const q = await runnerQueue(deps.db, dev)
    expect(q.runners.find((r) => r.name === 'mac')).toMatchObject({ online: true, version: '1.38.0', repos: ['gitlab.softstone.cc/tnh-his/his-service', 'tnh-his/his-ui'] })
  })

  it('no runner, none online, the owner not a member, the budget', async () => {
    const id = await askRunner()
    expect(await reasonsOf(id)).toEqual([{ code: 'no_runner' }])
    const off = await runner(dev, 'off', ['agent'], false)
    expect(await reasonsOf(id)).toEqual([{ code: 'no_runner_online' }])
    await deps.db.delete(runners).where(eq(runners.id, off.runner.id))
    const rc = await runner(outsider, 'theirs', ['agent'])
    await poll(rc, ['tnh-his/his-service', 'tnh-his/his-ui'])
    // Security review of PR #194, L1: the outsider's runner is not named to dev (who is not shown it); an admin sees its name.
    expect(await reasonsOf(id)).toEqual([{ code: 'runner_not_member' }])
    expect(await reasonsOf(id, admin)).toEqual([{ code: 'runner_not_member', runner: 'theirs' }])
    await deps.db.update(projects).set({ runnerMinutesFollowDefault: false, runnerMinutesBudget: 1 }).where(eq(projects.id, projectId))
    const mine = await runner(dev, 'mine', ['agent'])
    await poll(mine, ['tnh-his/his-service', 'tnh-his/his-ui'])
    // A run of 5 minutes this month spends the budget of 1.
    const other = await createProjectAgentTask(deps, dev, projectId, { presetKey: 'explore', goal: 'อีกงาน' })
    const start = new Date(Date.now() - 5 * 60_000)
    await deps.db.insert(agentRuns).values({ agentTaskId: other, runnerId: mine.runner.id, ownerId: dev.id, state: 'succeeded', startedAt: start, heartbeatAt: new Date(), endedAt: new Date(), leaseExpiresAt: new Date() })
    expect(await reasonsOf(id)).toEqual([{ code: 'minutes_budget' }])
  })

  it('staff see their projects only; admins all', async () => {
    const id = await askRunner()
    expect((await runnerQueue(deps.db, outsider)).items).toEqual([])
    expect((await runnerQueue(deps.db, admin)).items.map((i) => i.id)).toEqual([id])
    expect((await runnerQueue(deps.db, dev)).items[0]).toMatchObject({ kind: 'agent', state: 'queued', repos: ['tnh-his/his-service', 'tnh-his/his-ui'], requestedByName: 'dev', canCancel: true, conversationId: convId })
  })

  it('re-queues a running task: the run ends released and the task is queued again', async () => {
    const id = await askRunner()
    const rc = await runner(dev, 'mac', ['agent'])
    await poll(rc, ['tnh-his/his-service', 'tnh-his/his-ui'])
    const { runId } = await claimAgentTask(deps as never, await fresh(rc), id)
    expect((await runnerQueue(deps.db, dev)).items[0]).toMatchObject({ state: 'running', runnerName: 'mac', canRequeue: true, reasons: [] })
    await expect(requeueRunnerWork(deps, outsider, 'agent', id)).rejects.toMatchObject({ statusCode: 404 })
    await requeueRunnerWork(deps, dev, 'agent', id)
    expect((await deps.db.select().from(agentRuns).where(eq(agentRuns.id, runId)))[0]).toMatchObject({ state: 'released' })
    expect((await deps.db.select().from(agentTasks).where(eq(agentTasks.id, id)))[0]).toMatchObject({ state: 'queued' })
    await expect(requeueRunnerWork(deps, dev, 'agent', id)).rejects.toMatchObject({ statusCode: 409 })
  })

  it('GET /runner-queue over HTTP (staff) and the requeue route', async () => {
    const app = await makeApp({ jobs: deps.jobs })
    try {
      const d = await login(app, 'dev', { staff: true })
      const res = await app.inject({ method: 'GET', url: '/runner-queue', headers: auth(d) })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toMatchObject({ all: false })
      const bad = await app.inject({ method: 'POST', url: `/runner-queue/agent/${crypto.randomUUID()}/requeue`, headers: auth(d) })
      expect(bad.statusCode).toBe(404)
    } finally {
      await app.close()
    }
  })
})

describe('AI failure log', () => {
  it('records a failed gateway call with feature, class, redacted message and latency; the error carries its id', async () => {
    const ai = new AiGateway({
      db: deps.db,
      bus: new LiveBus(),
      models: mockModels({ fast: failingModel('claude-haiku-5-5', 'Request timed out (api key sk-ant-abcdefghijklmnop1234)') }),
      config: testConfig(),
    })
    const err = await ai.generateText({ feature: 'adaptive', job: 'fast', projectId, system: 's', prompt: 'secret prompt text' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(AiFailed)
    const failureId = (err as AiFailed).failureId
    expect(failureId).toBeTruthy()
    const [row] = await deps.db.select().from(aiFailures).where(eq(aiFailures.id, failureId!))
    expect(row).toMatchObject({ feature: 'adaptive', job: 'fast', projectId, provider: 'anthropic', model: 'claude-haiku-5-5', errorClass: 'timeout' })
    expect(row!.message).not.toContain('sk-ant-abcdefghijklmnop1234')
    expect(row!.message).not.toContain('secret prompt text')
    expect(row!.latencyMs).toBeGreaterThanOrEqual(0)
    const { items, features } = await listAiFailures(deps.db, { q: failureId! })
    expect(items.map((i) => i.id)).toEqual([failureId])
    expect(features).toContain('adaptive')
  })

  it('records refusals (do not send to AI) too', async () => {
    await deps.db.update(projects).set({ noAi: true }).where(eq(projects.id, projectId))
    const err = await deps.ai.generateText({ feature: 'drafter', job: 'fast', projectId, system: 's', prompt: 'p' }).catch((e: unknown) => e)
    expect((await listAiFailures(deps.db, { errorClass: 'no_ai' })).items).toMatchObject([{ id: (err as AiFailed).failureId, feature: 'drafter' }])
  })

  it('classifies provider errors and maps them to chat reasons', () => {
    expect(providerErrorClass({ statusCode: 429, message: 'Too many' })).toBe('rate_limited')
    expect(providerErrorClass({ statusCode: 401, message: 'invalid x-api-key' })).toBe('auth')
    expect(providerErrorClass({ statusCode: 529, message: 'Overloaded' })).toBe('overloaded')
    expect(providerErrorClass(new Error('fetch failed', { cause: { code: 'ENOTFOUND' } }))).toBe('network')
    expect(providerErrorClass(new Error('bad request'))).toBe('provider_error')
    expect(chatReasonOf('timeout')).toBe('timeout')
    expect(chatReasonOf('rate_limited')).toBe('busy')
    expect(chatReasonOf('no_ai')).toBe('no_ai')
    expect(chatReasonOf('auth')).toBe('ai_unavailable')
    expect(chatReasonOf('tool_error')).toBe('tool_error')
  })

  it('redacts keys, tokens and credentials', () => {
    const s = redactSecrets('Bearer abc.def.ghi key=hunter2 https://u:p@host/x?token=1 AIzaSyA1234567890abcdefghijk sk-proj-AAAA1111BBBB2222')
    expect(s).not.toMatch(/abc\.def|hunter2|u:p@|token=1|AIzaSy|sk-proj/)
  })

  it('parses the chat failure marker with and without its failure id', () => {
    expect(parseChatFailure('[[secretary.failed:timeout:0f8fad5b-d9cb-469f-a165-70867728950e]]')).toEqual({ reason: 'timeout', failureId: '0f8fad5b-d9cb-469f-a165-70867728950e' })
    expect(parseChatFailure('[[secretary.failed:budget_exceeded]]')).toEqual({ reason: 'budget_exceeded', failureId: null })
    expect(parseChatFailure('[[secretary.failed:weird]]')).toEqual({ reason: 'ai_failed', failureId: null })
    expect(parseChatFailure('hello')).toBeNull()
  })

  it('keeps 30 days; GET /admin/ai-failures is admins only', async () => {
    const id = await recordAiFailure(deps.db, { feature: 'chat' }, { errorClass: 'provider_error', message: 'x' })
    await deps.db.update(aiFailures).set({ createdAt: new Date(Date.now() - 31 * 86_400_000) }).where(eq(aiFailures.id, id!))
    await recordAiFailure(deps.db, { feature: 'chat' }, { errorClass: 'timeout' })
    expect(await purgeAiFailures(deps.db)).toBe(1)
    const app = await makeApp({ jobs: deps.jobs })
    try {
      const d = await login(app, 'dev', { staff: true })
      expect((await app.inject({ method: 'GET', url: '/admin/ai-failures', headers: auth(d) })).statusCode).toBe(403)
      const a = await login(app, 'admin', { staff: true })
      const res = await app.inject({ method: 'GET', url: '/admin/ai-failures?feature=chat', headers: auth(a) })
      expect(res.statusCode).toBe(200)
      expect(res.json().items).toHaveLength(1)
    } finally {
      await app.close()
    }
  })
})

describe('agent task cards: why a queued task waits (1.99.0)', () => {
  const pollTools = (rc: RunnerCtx, tools: string[]) =>
    listAvailableTasks(deps as never, rc, { agent: { repos: ['tnh-his/his-service', 'tnh-his/his-ui'], unanchored: true, tools, write: false }, files: true })
  const waitsOf = async (id: string) => (await listProjectAgentTasks(deps.db, dev, projectId)).tasks.find((t) => t.id === id)?.waitReasons

  it('a task that needs the browser tool says which runner lacks it, on the list and on its own, until a runner has it', async () => {
    const id = await askRunner()
    // A UI mockup needs `browser` (§5.2); the chat task is made to need it here.
    await deps.db.update(agentTasks).set({ needs: ['browser'] }).where(eq(agentTasks.id, id))
    // No runner at all, then one that never polled.
    expect(await waitsOf(id)).toEqual([{ code: 'no_runner' }])
    let rc = await runner(dev, 'mac', ['agent'])
    expect(await waitsOf(id)).toEqual([{ code: 'runner_not_polled', runner: 'mac', runnerId: rc.runner.id }])
    expect(await pollTools(rc, [])).toEqual([])
    const reasons = [{ code: 'runner_tool', tool: 'browser', runner: 'mac', runnerId: rc.runner.id }]
    expect(await waitsOf(id)).toEqual(reasons)
    expect((await getAgentTask(deps.db, dev, id)).waitReasons).toEqual(reasons)
    // Two runners, two reasons (the card shows the closest one).
    const other = await runner(admin, 'srv', ['agent'])
    await pollTools(other, ['office'])
    expect((await waitsOf(id))?.map((r) => `${r.runner}:${r.code}:${r.tool}`).sort()).toEqual(['mac:runner_tool:browser', 'srv:runner_tool:browser'])
    // The runner opts in to browser: it may take the task now.
    rc = await fresh(rc)
    expect((await pollTools(rc, ['browser'])).map((t) => t.taskId)).toEqual([id])
    expect(await waitsOf(id)).toEqual([{ code: 'ready', runner: 'mac', runnerId: rc.runner.id }])
  })

  it('security review of PR #194, L1: a runner whose owner shares no project with the viewer is not named', async () => {
    const id = await askRunner()
    const rc = await runner(outsider, 'far', ['agent'])
    await pollTools(rc, [])
    // The outsider is in no project of dev's: the reason stays, the runner's name and id do not.
    expect(await waitsOf(id)).toEqual([{ code: 'runner_not_member' }])
    // An admin sees every runner by name.
    expect((await runnerQueue(deps.db, admin, new Date(), { agentTaskIds: [id] })).items[0]!.reasons).toEqual([{ code: 'runner_not_member', runner: 'far', runnerId: rc.runner.id }])
  })

  it('security review of PR #194, L2: asking about given tasks keeps the queue\'s own visibility rule', async () => {
    const id = await askRunner()
    const staffElsewhere = await person('elsewhere')
    expect((await runnerQueue(deps.db, staffElsewhere, new Date(), { agentTaskIds: [id] })).items).toEqual([])
  })

  it('only queued runner tasks carry reasons', async () => {
    const id = await askRunner()
    await deps.db.update(agentTasks).set({ state: 'cancelled' }).where(eq(agentTasks.id, id))
    await runner(dev, 'mac', ['agent'])
    const t = (await listProjectAgentTasks(deps.db, dev, projectId)).tasks.find((x) => x.id === id)!
    expect(t.waitReasons).toBeUndefined()
  })
})
