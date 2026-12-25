import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { AGENT_RUN_BACKSTOP_MINUTES, AGENT_RUN_CEILING_MINUTES, STAFF_AGENT_PRESETS, type Me } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import type { FastifyBaseLogger } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import {
  agentHeartbeat,
  agentProgress,
  agentRelease,
  agentSubmit,
  claimAgentTask,
  getAgentContextPack,
  reaches,
  sweepAgentTasks,
  TIMEOUT_GRACE_MINUTES,
} from '../src/agent-tasks/runs.js'
import { agentFetchUrl, agentWebSearch } from '../src/agent-tasks/web.js'
import { AGENT_ONLINE_MS, cancelAgentTask, createAgentTask, decideAgentTask, getAgentTask, listAgentTasks } from '../src/agent-tasks/service.js'
import { monthUsage } from '../src/ai/gateway.js'
import { agentRuns, agentTasks, events, people, projectMembers, projectRepos, projects, runners, tasks, webLookups, workItemRepos, workItems } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { createMcpServer } from '../src/mcp/server.js'
import { listAvailableTasks, type RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson, revokeRunner } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDb, testDeps } from './helpers.js'
import { auth, login, makeApp } from './support.js'

let deps: AppDeps & { now: () => Date }
let clock: Date
let dev: Me
let pm: Me
let other: Me
let projectId: string
let itemId: string
let repoId: string
let rc: RunnerCtx

const START = new Date('2026-12-02T03:00:00Z')

async function person(username: string, opts: { admin?: boolean; staff?: boolean } = {}): Promise<Me> {
  const db = await testDb()
  const [p] = await db
    .insert(people)
    .values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: opts.staff ?? true, isAdmin: opts.admin ?? false })
    .returning()
  return meFromPerson(p!)
}

async function runner(who: Me, capabilities: string[] = ['agent'], mode = 'unattended'): Promise<RunnerCtx> {
  const db = await testDb()
  const { hash, prefix } = newRunnerToken()
  const [r] = await db
    .insert(runners)
    .values({ name: `${who.username}-runner`, kind: 'dev-machine', ownerId: who.id, accountType: 'api-key', capabilities, mode, maxConcurrent: 2, tokenHash: hash, tokenPrefix: prefix, createdBy: who.id })
    .returning()
  return { runner: r!, owner: who }
}

async function refused(p: Promise<unknown>, reason: string): Promise<void> {
  await expect(p).rejects.toMatchObject({ statusCode: 409, body: { error: 'invalid_state', reason } })
}

const row = async (id: string) => (await (await testDb()).select().from(agentTasks).where(eq(agentTasks.id, id)))[0]!
const runRow = async (id: string) => (await (await testDb()).select().from(agentRuns).where(eq(agentRuns.id, id)))[0]!
const create = (body: Parameters<typeof createAgentTask>[3] = { presetKey: 'explore', goal: 'How is the lab report built?' }) =>
  createAgentTask(deps, dev, itemId, body)
/** Moves the clock to `minutes` after `from` for a run whose runner kept in touch (its lease goes on, nothing held). */
async function workedUntil(runId: string, from: Date, minutes: number): Promise<void> {
  clock = new Date(from.getTime() + minutes * 60_000)
  await deps.db.update(agentRuns).set({ leaseExpiresAt: new Date(clock.getTime() + 60_000), holdUntil: new Date(clock.getTime() + 60_000) }).where(eq(agentRuns.id, runId))
}
const list = (keys = ['gitlab.example/lab/report']) => listAvailableTasks(deps, rc, { agent: { repos: keys } })

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  clock = START
  const base = await testDeps()
  deps = { ...base, now: () => clock }
  dev = await person('dev')
  pm = await person('pm')
  other = await person('other')
  const [p] = await db.insert(projects).values({ name: 'Lab', autonomy: 'propose' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values([
    { projectId, personId: dev.id, roles: ['DEV'] },
    { projectId, personId: pm.id, roles: ['PM'] },
  ])
  const templateId = (await latestTemplate(db, 'bug-fix'))!.id
  const [w] = await db
    .insert(workItems)
    .values({ projectId, templateId, title: 'Lab report shows duplicates', description: 'Rows repeat across months', ownerId: dev.id, currentStepKey: 'dev' })
    .returning()
  itemId = w!.id
  const [repo] = await db
    .insert(projectRepos)
    .values({ projectId, externalId: 42, pathWithNamespace: 'lab/report', webUrl: 'https://gitlab.example/lab/report', defaultBranch: 'main' })
    .returning()
  repoId = repo!.id
  await db.insert(workItemRepos).values({ workItemId: itemId, repoId })
  rc = await runner(dev)
})

afterEach(async () => {
  await (deps.jobs as InlineJobQueue).drain()
})

describe('create and list', () => {
  it('creates a queued task with the preset defaults and the work item repos', async () => {
    const id = await create()
    const t = await getAgentTask(deps.db, dev, id)
    expect(t).toMatchObject({ state: 'queued', presetKey: 'explore', exec: false, maxCostUsd: 1, outputs: ['report'], repos: [{ id: repoId, path: 'lab/report' }], createdByName: 'dev' })
    const inv = await createAgentTask(deps, dev, itemId, { presetKey: 'investigate', goal: 'Why do rows repeat?', exec: false })
    expect(await getAgentTask(deps.db, dev, inv)).toMatchObject({ outputs: ['report', 'patch'], exec: false, maxCostUsd: 3 })
    const all = await listAgentTasks(deps.db, dev, itemId)
    expect(all.tasks.map((x) => x.id)).toEqual([inv, id])
    expect(all.runnersOnline).toBe(0)
    // Online for the panel's hint means seen in the last few minutes (1.62), not the runner list's 10.
    await deps.db.update(runners).set({ lastSeenAt: new Date(Date.now() - AGENT_ONLINE_MS + 30_000) }).where(eq(runners.id, rc.runner.id))
    expect((await listAgentTasks(deps.db, dev, itemId)).runnersOnline).toBe(1)
    await deps.db.update(runners).set({ lastSeenAt: new Date(Date.now() - 5 * 60_000) }).where(eq(runners.id, rc.runner.id))
    expect((await listAgentTasks(deps.db, dev, itemId)).runnersOnline).toBe(0)
    const [ev] = await deps.db.select().from(events).where(eq(events.type, 'agent_task.created')).limit(1)
    expect(ev?.payload).toMatchObject({ presetKey: 'explore' })
  })

  it('refuses outsiders, no-AI projects, inactive items, unlinked repos and foreign tasks', async () => {
    await expect(createAgentTask(deps, other, itemId, { goal: 'x y z' })).rejects.toMatchObject({ statusCode: 404 })
    const requester = await person('nurse', { staff: false })
    await expect(createAgentTask(deps, requester, itemId, { goal: 'x y z' })).rejects.toMatchObject({ statusCode: 403 })
    await expect(listAgentTasks(deps.db, requester, itemId)).rejects.toMatchObject({ statusCode: 403 })
    await expect(create({ goal: 'x y z', repoIds: [crypto.randomUUID()] })).rejects.toMatchObject({ statusCode: 422, body: { reason: 'repo_not_linked' } })
    const db = deps.db
    const [foreign] = await db
      .insert(workItems)
      .values({ projectId, templateId: (await latestTemplate(db, 'bug-fix'))!.id, title: 'Other', ownerId: dev.id, currentStepKey: 'dev' })
      .returning()
    const [t] = await db
      .insert(tasks)
      .values({ workItemId: foreign!.id, projectId, stepKey: 'dev', templateTaskKey: 'implement', attempt: 1, type: 'ai', role: 'DEV', executor: 'ai', state: 'open' })
      .returning()
    await expect(create({ goal: 'x y z', taskId: t!.id })).rejects.toMatchObject({ statusCode: 422, body: { reason: 'task_not_on_work_item' } })
    await db.update(workItems).set({ state: 'done' }).where(eq(workItems.id, itemId))
    await refused(create(), 'work_item_not_active')
    await db.update(workItems).set({ state: 'active' }).where(eq(workItems.id, itemId))
    await db.update(projects).set({ noAi: true }).where(eq(projects.id, projectId))
    await refused(create(), 'no_ai')
  })
})

describe('the runner protocol', () => {
  it('lists agent tasks only for runners with the capability that ask and reach every repo', async () => {
    const id = await create()
    expect((await listAvailableTasks(deps, rc, {})).map((t) => t.taskId)).toEqual([])
    expect(await list(['other/repo'])).toEqual([])
    expect((await list(['lab/report'])).map((t) => t.taskId)).toEqual([id])
    const [t] = await list()
    expect(t).toMatchObject({ kind: 'agent', capability: 'agent', workItemTitle: 'Lab report shows duplicates', projectName: 'Lab' })
    expect(t!.title.en).toContain('Explore code: How is the lab report built?')
    const code = await runner(pm, ['code-change'])
    expect(await listAvailableTasks(deps, code, { agent: { repos: ['lab/report'] } })).toEqual([])
    await refused(claimAgentTask(deps, code, id), 'task_unavailable')
  })

  it('reaches matches host/path or bare path keys, case-insensitively', () => {
    const repo = { path: 'Lab/Report', webUrl: 'https://GitLab.example:8443/Lab/Report' }
    expect(reaches(new Set(['lab/report']), repo)).toBe(true)
    expect(reaches(new Set(['gitlab.example:8443/lab/report']), repo)).toBe(true)
    expect(reaches(new Set(['gitlab.example/lab/report']), repo)).toBe(false)
  })

  it('claims, builds a read-only pack, takes progress and a structured result, then a person keeps it', async () => {
    const id = await create({ presetKey: 'investigate', goal: 'Why do rows repeat across months?' })
    const { runId } = await claimAgentTask(deps, rc, id)
    expect((await row(id)).state).toBe('running')
    await refused(claimAgentTask(deps, rc, id), 'already_claimed')

    const pack = await getAgentContextPack(deps, rc, runId)
    expect(pack.capability).toBe('agent')
    expect(pack.agent).toMatchObject({ presetKey: 'investigate', exec: true, outputs: ['report', 'patch'] })
    expect(pack.code.repos).toMatchObject([{ path: 'lab/report', defaultBranch: 'main', host: 'gitlab.example' }])
    expect(pack.code.branch).toMatch(/^yoda\/[0-9a-f]{8}-agent$/)
    expect(pack.text).toContain('Why do rows repeat across months?')
    expect(pack.text).toContain('Read-only')
    expect(pack.text).toContain('Lab report shows duplicates')

    await agentProgress(deps, rc, { runId, note: 'Reading LabReportService' })
    expect((await listAgentTasks(deps.db, dev, itemId)).tasks[0]!.run).toMatchObject({ state: 'running', progress: 'Reading LabReportService', runnerName: 'dev-runner' })

    clock = new Date(START.getTime() + 7 * 60_000)
    const text = 'The query is not distinct.\n\n## Proposed patch\n\n```diff\n-select a\n+select distinct a\n```\n<!--yoda-result {"summary":"Missing DISTINCT","confidence":"high","evidence":[{"ref":"lab/report/src/q.sql:12","note":"the query"}]}-->'
    expect(await agentSubmit(deps, rc, { runId, text, usage: { model: 'claude-opus-5-5', costUsd: 0.42 } })).toEqual({ outcome: 'accepted' })
    const done = await getAgentTask(deps.db, dev, id)
    expect(done).toMatchObject({ state: 'submitted', costUsd: 0.42, minutes: 7 })
    expect(done.result).toMatchObject({ summary: 'Missing DISTINCT', confidence: 'high', evidence: [{ ref: 'lab/report/src/q.sql:12' }], patch: '-select a\n+select distinct a' })
    expect(done.result!.report).not.toContain('yoda-result')
    expect((await runRow(runId)).state).toBe('succeeded')
    expect((await monthUsage(deps.db, projectId)).costUsd).toBeCloseTo(0.42)
    expect((await listAgentTasks(deps.db, dev, itemId)).monthMinutes).toBe(7)

    await expect(decideAgentTask(deps, other, id, 'accept')).rejects.toMatchObject({ statusCode: 404 })
    await decideAgentTask(deps, pm, id, 'accept')
    expect(await getAgentTask(deps.db, dev, id)).toMatchObject({ state: 'accepted', decidedByName: 'pm' })
    await refused(decideAgentTask(deps, dev, id, 'discard'), 'not_submitted')
  })

  it('refuses the workflow-only tools on an agent run', async () => {
    const id = await create()
    const { runId } = await claimAgentTask(deps, rc, id)
    const server = createMcpServer(deps, rc, { error: () => undefined } as unknown as FastifyBaseLogger)
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair()
    await server.connect(serverSide)
    const client = new Client({ name: 'agent-test', version: '0.0.0' })
    await client.connect(clientSide)
    const call = async (name: string, args: Record<string, unknown>) => {
      const res = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] }
      return { isError: !!res.isError, body: JSON.parse(res.content[0]!.text) }
    }
    expect(await call('open_merge_request', { runId, repoId, sourceBranch: 'yoda/x', title: 't', description: '' })).toEqual({ isError: true, body: { code: 'invalid_state', reason: 'read_only_task' } })
    expect(await call('ask_human', { runId, question: 'q?', details: '' })).toEqual({ isError: true, body: { code: 'invalid_state', reason: 'read_only_task' } })
    expect(await call('write_knowledge', { runId, type: 'fact', title: 't', body: 'b' })).toEqual({ isError: true, body: { code: 'invalid_state', reason: 'read_only_task' } })
    const listed = await call('list_available_tasks', { agent: { repos: ['lab/report'] } })
    expect(listed.isError).toBe(false)
    const pack = await call('get_context_pack', { runId })
    expect(pack.body).toMatchObject({ capability: 'agent' })
    expect((await call('heartbeat', { runId })).isError).toBe(false)
    expect((await call('post_progress', { runId, note: 'working' })).isError).toBe(false)
    expect((await call('project_context', { runId })).body.projectContext).toContain('read-only')
    expect(await call('submit_result', { runId, text: 'It is built in LabReportService.' })).toEqual({ isError: false, body: { outcome: 'accepted' } })
    expect((await row(id)).result).toMatchObject({ summary: 'It is built in LabReportService.', patch: null })
    await client.close()
  })
})

describe('web lookup (D6)', () => {
  it('allows web_search and fetch_url only when the task allows the web and the project has it on', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html' })
      res.end('<title>Docs</title><p>LabReportService builds it.</p>')
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const page = `http://docs.example:${(server.address() as AddressInfo).port}/x`
    try {
      deps = { ...deps, outbound: { allowLoopback: true, lookup: async () => [{ address: '127.0.0.1', family: 4 }] } }
      const off = await create({ presetKey: 'explore', goal: 'How is the lab report built?', web: false })
      expect((await getAgentTask(deps.db, dev, off)).web).toBe(false)
      const offRun = (await claimAgentTask(deps, rc, off)).runId
      expect((await getAgentContextPack(deps, rc, offRun)).agent).toMatchObject({ web: false })
      await refused(agentFetchUrl(deps, rc, { runId: offRun, url: page }), 'web_off')
      await cancelAgentTask(deps, dev, off)
      // The test clock is fixed while cancel ends the run at SQL now(), so the cancelled run counts
      // every minute since START against the runner budget. Lift the budget so the next claim passes.
      await deps.db.update(projects).set({ runnerMinutesFollowDefault: false, runnerMinutesBudget: null }).where(eq(projects.id, projectId))

      const on = await create()
      expect((await getAgentTask(deps.db, dev, on)).web).toBe(true)
      const { runId } = await claimAgentTask(deps, rc, on)
      const pack = await getAgentContextPack(deps, rc, runId)
      expect(pack.agent).toMatchObject({ web: true })
      expect(JSON.stringify(pack)).toContain('A search query leaves the hospital')
      expect(await agentFetchUrl(deps, rc, { runId, url: page })).toMatchObject({ untrusted_web_content: { title: 'Docs', text: 'LabReportService builds it.' } })
      // The query filter knows the project's own names.
      expect(await agentWebSearch(deps, rc, { runId, query: 'lab/report duplicates' })).toMatchObject({ refused: 'internal_name' })
      const logged = await deps.db.select().from(webLookups).where(eq(webLookups.agentRunId, runId))
      expect(logged.map((r) => [r.kind, r.ok, r.via, r.projectId])).toEqual(
        expect.arrayContaining([
          ['fetch', true, 'agent', projectId],
          ['search', false, 'agent', projectId],
        ]),
      )
      // The PM turns the web off for the project: the next lookup is refused.
      await deps.db.update(projects).set({ webEnabled: false }).where(eq(projects.id, projectId))
      await refused(agentFetchUrl(deps, rc, { runId, url: page }), 'web_off')
    } finally {
      await new Promise((r) => server.close(r))
    }
  })
})

describe('ending runs', () => {
  it('requeues a released run, and fails the task after three failed or expired runs', async () => {
    const id = await create()
    let { runId } = await claimAgentTask(deps, rc, id)
    await agentRelease(deps, rc, { runId, reason: 'stopping', failed: false })
    expect((await row(id)).state).toBe('queued')
    for (let i = 0; i < 2; i++) {
      ;({ runId } = await claimAgentTask(deps, rc, id))
      await agentRelease(deps, rc, { runId, reason: 'agent crashed', failed: true })
      expect((await row(id)).state).toBe('queued')
    }
    ;({ runId } = await claimAgentTask(deps, rc, id))
    clock = new Date(START.getTime() + 11 * 60_000)
    await sweepAgentTasks(deps)
    expect((await runRow(runId)).state).toBe('expired')
    expect(await row(id)).toMatchObject({ state: 'failed', reason: 'runner_failed' })
  })

  it('has no time limit of its own: a run goes on for hours, whatever an older portal asks or a stored task says', async () => {
    const id = await create({ goal: 'Explore the export', timeoutMinutes: 5 } as Parameters<typeof create>[0])
    await deps.db.update(agentTasks).set({ timeoutMinutes: 5 }).where(eq(agentTasks.id, id))
    const { runId } = await claimAgentTask(deps, rc, id)
    const pack = await getAgentContextPack(deps, rc, runId)
    // A runner before 1.117.38 still needs a number: the ceiling, never the stored value.
    expect(pack.agent!.timeoutMinutes).toBe(AGENT_RUN_CEILING_MINUTES)
    expect(pack.text).toContain('60 minutes with no output and no tool call, or after 8 hours')
    expect(pack.text).not.toContain('Cost cap')
    for (const m of [16, 131, AGENT_RUN_CEILING_MINUTES]) {
      await workedUntil(runId, START, m)
      await agentHeartbeat(deps, rc, runId)
    }
    await sweepAgentTasks(deps)
    expect(await row(id)).toMatchObject({ state: 'running' })
    await agentSubmit(deps, rc, { runId, text: 'Report.' })
    expect((await runRow(runId)).state).toBe('succeeded')
  })

  it('core ends a run its runner never stopped, on heartbeat, and the sweep catches one that stopped beating', async () => {
    const id = await create({ goal: 'Explore the export' })
    // Without a limit on runner minutes: 600 (the default) would stop the run first.
    await deps.db.update(projects).set({ runnerMinutesFollowDefault: false, runnerMinutesBudget: null }).where(eq(projects.id, projectId))
    const { runId } = await claimAgentTask(deps, rc, id)
    await workedUntil(runId, START, AGENT_RUN_BACKSTOP_MINUTES + TIMEOUT_GRACE_MINUTES - 1)
    await agentHeartbeat(deps, rc, runId)
    await workedUntil(runId, START, AGENT_RUN_BACKSTOP_MINUTES + TIMEOUT_GRACE_MINUTES + 1)
    await refused(agentHeartbeat(deps, rc, runId), 'run_not_active')
    expect(await row(id)).toMatchObject({ state: 'failed', reason: 'timeout' })
    expect((await runRow(runId)).state).toBe('failed')
    const silent = await create({ goal: 'Explore the import' })
    const second = await claimAgentTask(deps, rc, silent)
    await workedUntil(second.runId, clock, AGENT_RUN_BACKSTOP_MINUTES + TIMEOUT_GRACE_MINUTES + 1)
    await sweepAgentTasks(deps)
    expect(await row(silent)).toMatchObject({ state: 'failed', reason: 'timeout' })
    expect((await runRow(second.runId)).state).toBe('failed')
  })

  it('a held run (its runner silent) neither times out nor counts runner minutes while it waits', async () => {
    deps = { ...deps, config: { ...deps.config, runnerHoldHours: 24 } }
    const id = await create({ goal: 'Explore the export' })
    const { runId, holdUntil } = await claimAgentTask(deps, rc, id)
    expect(new Date(holdUntil).getTime()).toBe(START.getTime() + 24 * 3_600_000)
    clock = new Date(START.getTime() + 10 * 60_000)
    await agentHeartbeat(deps, rc, runId)
    // Silent for three hours (the lease of 10 minutes passed at +20 min): held, not expired, not timed out.
    clock = new Date(START.getTime() + 180 * 60_000)
    await sweepAgentTasks(deps)
    expect((await runRow(runId)).state).toBe('running')
    expect((await getAgentTask(deps.db, dev, id))!.run).toMatchObject({ state: 'running', runId })
    // Back: revived; the 160 held minutes are not counted toward its time.
    await agentHeartbeat(deps, rc, runId)
    expect((await runRow(runId)).heldSeconds).toBe(160 * 60)
    clock = new Date(START.getTime() + 185 * 60_000)
    await agentSubmit(deps, rc, { runId, text: 'Report.' })
    expect((await runRow(runId)).state).toBe('succeeded')
    // 185 minutes of wall time, 160 of them held: 25 runner minutes.
    expect((await getAgentTask(deps.db, dev, id))!.minutes).toBe(25)
  })

  it('cancel ends the live run and the next heartbeat stops the runner', async () => {
    const id = await create()
    const { runId } = await claimAgentTask(deps, rc, id)
    await expect(cancelAgentTask(deps, other, id)).rejects.toMatchObject({ statusCode: 404 })
    const outsiderDev = await person('dev2')
    await deps.db.insert(projectMembers).values({ projectId, personId: outsiderDev.id, roles: ['DEV'] })
    await expect(cancelAgentTask(deps, outsiderDev, id)).rejects.toMatchObject({ statusCode: 403 })
    await cancelAgentTask(deps, dev, id)
    expect(await row(id)).toMatchObject({ state: 'cancelled' })
    expect((await runRow(runId)).state).toBe('released')
    await refused(agentHeartbeat(deps, rc, runId), 'run_not_active')
    await refused(cancelAgentTask(deps, pm, id), 'not_cancellable')
  })

  it('expires tasks no runner took within the queue days, and revoking a runner requeues its runs', async () => {
    const stale = await create()
    clock = new Date(START.getTime() + 8 * 86_400_000)
    await deps.db.update(agentTasks).set({ createdAt: START }).where(eq(agentTasks.id, stale))
    const fresh = await create({ goal: 'Another question' })
    await deps.db.update(agentTasks).set({ createdAt: clock }).where(eq(agentTasks.id, fresh))
    const { runId } = await claimAgentTask(deps, rc, fresh)
    await sweepAgentTasks(deps)
    expect(await row(stale)).toMatchObject({ state: 'expired', reason: 'no_runner' })
    await revokeRunner(deps, pm, rc.runner.id)
    expect((await runRow(runId)).state).toBe('released')
    expect((await row(fresh)).state).toBe('queued')
  })
})

describe('routes', () => {
  it('serves presets, create, list, cancel to staff and 403 to requesters', async () => {
    const app = await makeApp()
    try {
      const staff = await login(app, 'lead', { staff: true })
      const nurse = await login(app, 'nurse2')
      await deps.db.insert(projectMembers).values({ projectId, personId: staff.id, roles: ['PM'] })
      const presets = await app.inject({ url: '/agent-presets', headers: auth(staff) })
      expect(presets.json().map((p: { key: string }) => p.key)).toEqual([...STAFF_AGENT_PRESETS])
      expect((await app.inject({ url: '/agent-presets', headers: auth(nurse) })).statusCode).toBe(403)
      const created = await app.inject({ method: 'POST', url: `/work-items/${itemId}/agent-tasks`, headers: auth(staff), payload: { presetKey: 'custom', goal: 'Summarise the export module' } })
      expect(created.statusCode).toBe(201)
      expect(created.json()).toMatchObject({ state: 'queued', presetKey: 'custom' })
      const listed = await app.inject({ url: `/work-items/${itemId}/agent-tasks`, headers: auth(staff) })
      expect(listed.json().tasks).toHaveLength(1)
      expect((await app.inject({ url: `/work-items/${itemId}/agent-tasks`, headers: auth(nurse) })).statusCode).toBe(403)
      const cancel = await app.inject({ method: 'POST', url: `/agent-tasks/${created.json().id}/cancel`, headers: auth(staff) })
      expect(cancel.json()).toMatchObject({ state: 'cancelled' })
      const bad = await app.inject({ method: 'POST', url: `/work-items/${itemId}/agent-tasks`, headers: auth(staff), payload: { goal: 'x' } })
      expect(bad.statusCode).toBe(400)
    } finally {
      await app.close()
    }
  })
})
