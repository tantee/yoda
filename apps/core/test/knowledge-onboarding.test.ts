import { randomUUID } from 'node:crypto'
import { AGENT_PRESETS, type Me } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { agentSubmit, claimAgentTask, getAgentContextPack } from '../src/agent-tasks/runs.js'
import { agentWriteKnowledge } from '../src/agent-tasks/knowledge.js'
import { queueCodebaseOnboarding } from '../src/agent-tasks/onboarding.js'
import { agentRuns, agentTasks, events, knowledgeEntries, knowledgeOnboardings, people, projectMembers, projectRepos, projects, runners } from '../src/db/schema.js'
import { GitLabClient } from '../src/gitlab/client.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { confirmEntry, getEntry } from '../src/knowledge/service.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { runWork } from '../src/work/context.js'
import { FakeGitLab, startFakeGitLab } from './fake-gitlab.js'
import { resetDb, testDb, testDeps } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

let deps: AppDeps & { now: () => Date }
let db: Awaited<ReturnType<typeof testDb>>
let dev: Me
let pm: Me
let admin: Me
let projectId: string
let repoA: string
let repoB: string
let rc: { runner: typeof runners.$inferSelect; owner: Me }

async function person(username: string, opts: { admin?: boolean } = {}): Promise<Me> {
  const [p] = await db
    .insert(people)
    .values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true, isAdmin: opts.admin ?? false })
    .returning()
  return meFromPerson(p!)
}

async function addRepo(path: string, defaultBranch: string | null = 'main', project = projectId): Promise<string> {
  const [r] = await db
    .insert(projectRepos)
    .values({ projectId: project, externalId: Math.floor(Math.random() * 1_000_000), pathWithNamespace: path, webUrl: `https://gitlab.example/${path}`, defaultBranch })
    .returning()
  return r!.id
}

async function addRunner(): Promise<{ runner: typeof runners.$inferSelect; owner: Me }> {
  const { hash, prefix } = newRunnerToken()
  const [r] = await db
    .insert(runners)
    .values({ name: 'dev-runner', kind: 'dev-machine', ownerId: dev.id, accountType: 'api-key', capabilities: ['agent'], mode: 'unattended', maxConcurrent: 2, tokenHash: hash, tokenPrefix: prefix, createdBy: dev.id })
    .returning()
  return { runner: r!, owner: dev }
}

const auto = () => queueCodebaseOnboarding(deps, projectId, { trigger: 'auto' })
const manual = (me: Me = pm) => queueCodebaseOnboarding(deps, projectId, { me, trigger: 'manual' })
const taskRow = async (id: string) => (await db.select().from(agentTasks).where(eq(agentTasks.id, id)))[0]!
const allTasks = () => db.select().from(agentTasks).where(eq(agentTasks.projectId, projectId))
const coverage = () => db.select().from(knowledgeOnboardings).where(eq(knowledgeOnboardings.projectId, projectId))
const asPerson = <T>(me: Me, fn: Parameters<typeof runWork<T>>[2]) => runWork(deps, { id: me.id, kind: 'person' }, fn)

/** A second project with one linked repo, for guard tests. */
async function otherProject(opts: { noAi?: boolean; archived?: boolean; repo?: boolean } = {}): Promise<{ projectId: string; repoId: string | null }> {
  const [p] = await db
    .insert(projects)
    .values({ name: `Other ${randomUUID().slice(0, 6)}`, status: opts.archived ? 'archived' : 'active', noAi: opts.noAi ?? false })
    .returning()
  await db.insert(projectMembers).values([{ projectId: p!.id, personId: pm.id, roles: ['PM'] }])
  const repoId = opts.repo === false ? null : await addRepo('lab/other', 'main', p!.id)
  return { projectId: p!.id, repoId }
}

beforeEach(async () => {
  db = await testDb()
  await resetDb(db)
  deps = { ...(await testDeps()), now: () => new Date() }
  dev = await person('dev')
  pm = await person('pm')
  admin = await person('boss', { admin: true })
  const [p] = await db.insert(projects).values({ name: 'Lab' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values([
    { projectId, personId: dev.id, roles: ['DEV'] },
    { projectId, personId: pm.id, roles: ['PM'] },
  ])
  repoA = await addRepo('lab/app', 'main')
  repoB = await addRepo('lab/api', 'main')
  rc = await addRunner()
})

afterEach(async () => {
  await (deps?.jobs as InlineJobQueue | undefined)?.drain()
})

describe('codebase onboarding preset', () => {
  it('is a read-only knowledge preset with no web, bounded limits and rules against secrets and personal data', () => {
    const p = AGENT_PRESETS['codebase-onboarding']
    expect(p).toMatchObject({ key: 'codebase-onboarding', outputs: ['report', 'knowledge'], exec: false, repos: true, web: false, timeoutMinutes: 30, maxCostUsd: 2, startableBy: [] })
    expect(p.title.th).toBeTruthy()
    expect(p.title.en).toBeTruthy()
    expect(p.description.th).toBeTruthy()
    expect(p.description.en).toBeTruthy()
    expect(p.instructions).toMatch(/read-only/i)
    expect(p.instructions).toMatch(/secrets|passwords|tokens/i)
    expect(p.instructions).toMatch(/write_knowledge/)
    expect(p.instructions).toMatch(/sources/)
    expect(p.instructions).not.toMatch(/web_search|fetch_url/)
  })
})

describe('automatic and manual onboarding tasks', () => {
  it('queues one task for all linked repositories with the preset defaults, system origin and audit event', async () => {
    const id = await auto()
    expect(id).toBeTruthy()
    const row = await taskRow(id!)
    expect(row).toMatchObject({
      projectId,
      workItemId: null,
      taskId: null,
      presetKey: 'codebase-onboarding',
      origin: 'schedule',
      route: 'runner',
      state: 'queued',
      createdBy: null,
      outputs: ['report', 'knowledge'],
      exec: false,
      web: false,
      timeoutMinutes: 30,
      maxCostUsd: '2.00',
    })
    expect(new Set(row.repoIds)).toEqual(new Set([repoA, repoB]))
    const rows = await coverage()
    expect(rows).toHaveLength(2)
    expect(rows.every((r) => r.agentTaskId === id && r.branch === 'main')).toBe(true)

    const [ev] = await db.select().from(events).where(and(eq(events.projectId, projectId), eq(events.type, 'agent_task.created')))
    expect(ev).toMatchObject({ actorId: null, actorKind: 'system' })
    expect(ev!.payload).toMatchObject({
      agentTaskId: id,
      presetKey: 'codebase-onboarding',
      origin: 'schedule',
      route: 'runner',
      automatic: true,
      trigger: 'auto',
      repos: 2,
    })
    expect((ev!.payload as { repoIds: string[] }).repoIds.sort()).toEqual([repoA, repoB].sort())

    // A live task is coalesced, not duplicated.
    expect(await auto()).toBe(id)
    expect(await allTasks()).toHaveLength(1)
  })

  it('extends a queued live task with repositories linked meanwhile and coalesces while running', async () => {
    const id = await auto()
    const repoC = await addRepo('lab/web', 'main')
    expect(await auto()).toBe(id)
    expect(new Set((await taskRow(id!)).repoIds)).toEqual(new Set([repoA, repoB, repoC]))
    expect(await coverage()).toHaveLength(3)

    await db.update(agentTasks).set({ state: 'running' }).where(eq(agentTasks.id, id!))
    const repoD = await addRepo('lab/worker', 'main')
    expect(await auto()).toBe(id)
    expect(new Set((await taskRow(id!)).repoIds)).toEqual(new Set([repoA, repoB, repoC]))
    expect((await taskRow(id!)).repoIds).not.toContain(repoD)
    expect(await allTasks()).toHaveLength(1)
  })

  it('does not re-queue an initialized repository and branch, and covers a new repo or changed branch alone', async () => {
    const first = (await auto())!
    await db.update(agentTasks).set({ state: 'submitted' }).where(eq(agentTasks.id, first))
    expect(await auto()).toBeNull()
    expect(await allTasks()).toHaveLength(1)

    // A changed default branch of one repository is not initialized for that branch.
    await db.update(projectRepos).set({ defaultBranch: 'develop' }).where(eq(projectRepos.id, repoA))
    const second = (await auto())!
    expect((await taskRow(second)).repoIds).toEqual([repoA])
    expect((await coverage()).filter((r) => r.agentTaskId === second)).toMatchObject([{ repoId: repoA, branch: 'develop' }])

    await db.update(agentTasks).set({ state: 'submitted' }).where(eq(agentTasks.id, second))
    const repoC = await addRepo('lab/web', 'main')
    const third = (await auto())!
    expect((await taskRow(third)).repoIds).toEqual([repoC])
    expect((await allTasks())).toHaveLength(3)
  })

  it('caps a task at ten repositories and covers the rest in a follow-up task', async () => {
    const project = await otherProject({ repo: false })
    for (let i = 0; i < 11; i++) await addRepo(`lab/r-${String(i).padStart(2, '0')}`, 'main', project.projectId)
    const first = (await queueCodebaseOnboarding(deps, project.projectId))!
    expect((await taskRow(first)).repoIds).toHaveLength(10)
    await db.update(agentTasks).set({ state: 'submitted' }).where(eq(agentTasks.id, first))
    const second = (await queueCodebaseOnboarding(deps, project.projectId))!
    expect(second).not.toBe(first)
    expect((await taskRow(second)).repoIds).toHaveLength(1)
    expect((await db.select().from(knowledgeOnboardings).where(eq(knowledgeOnboardings.projectId, project.projectId)))).toHaveLength(11)
    // Once all repositories are covered there is nothing left to queue.
    await db.update(agentTasks).set({ state: 'submitted' }).where(eq(agentTasks.id, second))
    expect(await queueCodebaseOnboarding(deps, project.projectId)).toBeNull()
  })

  it('records an empty repository default branch and queues it again when the branch appears', async () => {
    const project = await otherProject({ repo: false })
    const emptyRepo = await addRepo('lab/empty', null, project.projectId)
    const first = (await queueCodebaseOnboarding(deps, project.projectId))!
    expect((await db.select().from(knowledgeOnboardings).where(eq(knowledgeOnboardings.projectId, project.projectId)))[0]).toMatchObject({ repoId: emptyRepo, branch: '' })
    await db.update(agentTasks).set({ state: 'submitted' }).where(eq(agentTasks.id, first))
    await db.update(projectRepos).set({ defaultBranch: 'main' }).where(eq(projectRepos.id, emptyRepo))
    const second = (await queueCodebaseOnboarding(deps, project.projectId))!
    expect((await taskRow(second)).repoIds).toEqual([emptyRepo])
  })

  it('covers a repository linked while a run is already running when that run submits', async () => {
    const first = (await auto())!
    const { runId } = await claimAgentTask(deps, rc, first)
    const repoC = await addRepo('lab/web', 'main')
    // Coalesced while running: no second live task.
    expect(await auto()).toBe(first)
    expect(await allTasks()).toHaveLength(1)
    expect(await agentSubmit(deps, rc, { runId, text: 'Onboarding report', usage: { model: 'test', costUsd: 0.1 } })).toEqual({ outcome: 'accepted' })
    await (deps.jobs as InlineJobQueue).drain()
    const rows = await allTasks()
    expect(rows).toHaveLength(2)
    const second = rows.find((r) => r.id !== first)!
    expect(second).toMatchObject({ presetKey: 'codebase-onboarding', origin: 'schedule', state: 'queued', createdBy: null })
    expect(second.repoIds).toEqual([repoC])
    // Submitting the follow-up (all repositories now covered) does not queue another task.
    await db.update(agentTasks).set({ state: 'submitted' }).where(eq(agentTasks.id, second.id))
    expect(await auto()).toBeNull()
    expect(await allTasks()).toHaveLength(2)
  })

  it('respects no-AI, archived, budget and missing-repository guards at creation time', async () => {
    const noAi = await otherProject({ noAi: true })
    expect(await queueCodebaseOnboarding(deps, noAi.projectId)).toBeNull()
    await expect(queueCodebaseOnboarding(deps, noAi.projectId, { me: pm, trigger: 'manual' })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'no_ai' } })

    const archived = await otherProject({ archived: true })
    expect(await queueCodebaseOnboarding(deps, archived.projectId)).toBeNull()
    await expect(queueCodebaseOnboarding(deps, archived.projectId, { me: pm, trigger: 'manual' })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'project_archived' } })

    const noRepo = await otherProject({ repo: false })
    expect(await queueCodebaseOnboarding(deps, noRepo.projectId)).toBeNull()
    await expect(queueCodebaseOnboarding(deps, noRepo.projectId, { me: pm, trigger: 'manual' })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'repo_not_linked' } })

    // Runner minutes spent past the budget: no new automatic task and a manual start is refused.
    const id = (await auto())!
    await db.insert(agentRuns).values({
      agentTaskId: id,
      runnerId: rc.runner.id,
      ownerId: dev.id,
      state: 'succeeded',
      startedAt: new Date(Date.now() - 30 * 60_000),
      heartbeatAt: new Date(),
      endedAt: new Date(),
      leaseExpiresAt: new Date(),
    })
    await db.update(projects).set({ runnerMinutesBudget: 30 }).where(eq(projects.id, projectId))
    await db.update(agentTasks).set({ state: 'cancelled' }).where(eq(agentTasks.id, id))
    expect(await auto()).toBeNull()
    await expect(manual()).rejects.toMatchObject({ statusCode: 409, body: { reason: 'budget_exceeded' } })
    expect((await allTasks()).filter((r) => r.state === 'queued')).toHaveLength(0)
  })

  it('manual action coalesces with a live task and starts a new attempt over every repository after one finished', async () => {
    const first = (await auto())!
    expect(await manual(pm)).toBe(first)
    expect(await allTasks()).toHaveLength(1)

    await db.update(agentTasks).set({ state: 'submitted' }).where(eq(agentTasks.id, first))
    const rerun = (await manual(dev))!
    expect(rerun).not.toBe(first)
    const row = await taskRow(rerun)
    expect(row).toMatchObject({ presetKey: 'codebase-onboarding', origin: 'person', createdBy: dev.id, state: 'queued' })
    expect(new Set(row.repoIds)).toEqual(new Set([repoA, repoB]))
    const [ev] = (await db.select().from(events).where(eq(events.type, 'agent_task.created'))).filter((e) => (e.payload as { agentTaskId?: string }).agentTaskId === rerun)
    expect(ev).toMatchObject({ actorId: dev.id, actorKind: 'person' })
    expect(ev!.payload).toMatchObject({ presetKey: 'codebase-onboarding', origin: 'person', trigger: 'manual', rerun: true, repos: 2 })
    expect(await manual(dev)).toBe(rerun)
    expect((await allTasks()).filter((r) => r.state === 'queued')).toHaveLength(1)
  })
})

describe('onboarding runs and knowledge drafts', () => {
  it('reads the project repositories read-only without web, proposes draft knowledge with sources, and a person confirms it', async () => {
    const id = (await auto())!
    const { runId } = await claimAgentTask(deps, rc, id)
    const pack = await getAgentContextPack(deps, rc, runId)
    expect(pack.agent).toMatchObject({ presetKey: 'codebase-onboarding', outputs: ['report', 'knowledge'], web: false, exec: false, timeoutMinutes: 30, maxCostUsd: 2 })
    expect(pack.code.repos.map((r) => r.path).sort()).toEqual(['lab/api', 'lab/app'])
    expect(pack.text).toContain('Onboard knowledge from code')
    expect(pack.text).toContain('started automatically when this project')
    expect(pack.text).toContain('Read-only')
    expect(pack.text).toContain('Web: not allowed for this task')
    expect(pack.text).toMatch(/Never copy secrets/i)
    expect(pack.text).toContain('lab/app')

    const draftId = await agentWriteKnowledge(deps, rc, {
      runId,
      type: 'document',
      title: 'Architecture overview',
      body: 'The app is a Nuxt/Vue portal backed by a Fastify API. See `src/server.ts`.',
      sources: [{ repo: 'lab/app', path: './src/server.ts', commit: 'abc123' }],
    })
    const draft = await getEntry(db, dev, draftId)
    expect(draft).toMatchObject({ status: 'draft', sourceKind: 'ai', sourceRef: id, type: 'document', title: 'Architecture overview', version: 1 })
    expect(draft!.sources).toEqual([{ repo: 'lab/app', path: 'src/server.ts', commit: 'abc123' }])
    expect((await getEntry(db, pm, draftId))?.status).toBe('draft')
    // Draft knowledge is not confirmed by the agent: a person confirms it and a new confirmed version is written.
    const confirmedId = await asPerson(pm, (ctx) => confirmEntry(ctx, pm, draftId))
    const confirmed = await getEntry(db, pm, confirmedId)
    expect(confirmed).toMatchObject({ status: 'confirmed', version: 2, lineageId: draft!.lineageId })
    expect((await db.select().from(knowledgeEntries).where(eq(knowledgeEntries.id, draftId)))[0]?.supersededAt).not.toBeNull()
  })

  it('refuses onboarding drafts with secret or personal data, and never shares memory from an agent task', async () => {
    const id = (await auto())!
    const { runId } = await claimAgentTask(deps, rc, id)
    await expect(
      agentWriteKnowledge(deps, rc, { runId, type: 'fact', title: 'Database', body: 'AWS key: AKIAIOSFODNN7EXAMPLE', sources: [{ repo: 'lab/app', path: 'config.ts' }] }),
    ).rejects.toMatchObject({ statusCode: 409, body: { reason: expect.stringMatching(/^knowledge_refused: .*AWS access key/) } })
    await expect(
      agentWriteKnowledge(deps, rc, { runId, type: 'fact', title: 'Support', body: 'Call the patient at 081-234-5678', sources: [{ repo: 'lab/app', path: 'readme.md' }] }),
    ).rejects.toMatchObject({ statusCode: 409, body: { reason: expect.stringMatching(/^knowledge_refused: .*phone number/) } })
    // Secret-looking values in a source URL are refused too.
    await expect(
      agentWriteKnowledge(deps, rc, { runId, type: 'fact', title: 'Docs', body: 'API details', sources: [{ url: 'https://example.org/x' }] }),
    ).resolves.toBeTruthy()
    expect(await db.select().from(knowledgeEntries)).toHaveLength(1)
    await expect(agentWriteKnowledge(deps, rc, { runId, type: 'memory', title: 'Build', body: 'Java 21.' })).rejects.toMatchObject({
      body: { reason: expect.stringMatching(/^memory_refused/) },
    })
    // Nothing was auto-confirmed.
    expect((await db.select().from(knowledgeEntries)).every((e) => e.status === 'draft')).toBe(true)
  })

  it('refuses an onboarding report with secrets or personal data and keeps the run live for a redacted report', async () => {
    const id = (await auto())!
    const { runId } = await claimAgentTask(deps, rc, id)
    await expect(agentSubmit(deps, rc, { runId, text: 'Report: key AKIAIOSFODNN7EXAMPLE', usage: { model: 'test', costUsd: 0.1 } })).rejects.toMatchObject({
      statusCode: 409,
      body: { reason: expect.stringMatching(/^report_refused: .*AWS access key/) },
    })
    expect(await taskRow(id)).toMatchObject({ state: 'running', result: null })
    const ok = await agentSubmit(deps, rc, { runId, text: 'Report: covered the app and API; drafts await review.', usage: { model: 'test', costUsd: 0.1 } })
    expect(ok).toEqual({ outcome: 'accepted' })
    expect(await taskRow(id)).toMatchObject({ state: 'submitted', result: { report: 'Report: covered the app and API; drafts await review.' } })
  })
})

describe('repository link and manual onboarding routes', () => {
  let app: FastifyInstance
  let fake: FakeGitLab
  let appProject: string
  let appPm: Who
  let appDev: Who
  let appNurse: Who
  let appOther: Who

  beforeEach(async () => {
    fake = await startFakeGitLab()
    fake.addProject('dept/lab-report')
    fake.addProject('dept/lab-web')
    fake.addProject('dept/lab-empty', 99, null)
    app = await makeApp({ gitlab: new GitLabClient({ baseUrl: fake.url, policy: { allowLoopback: true }, token: 'secret-token', retryBaseMs: 1 }) })
    const boss = await login(app, 'boss', { staff: true })
    appPm = await login(app, 'pm-onboard', { staff: true })
    appDev = await login(app, 'dev-onboard', { staff: true })
    appOther = await login(app, 'other-onboard', { staff: true })
    appNurse = await login(app, 'nurse-onboard')
    appProject = ((await app.inject({ method: 'POST', url: '/projects', headers: auth(boss), payload: { name: 'ward' } })).json() as { id: string }).id
    await app.inject({ method: 'PUT', url: `/projects/${appProject}/members/${appPm.id}`, headers: auth(boss), payload: { roles: ['PM'] } })
    await app.inject({ method: 'PUT', url: `/projects/${appProject}/members/${appDev.id}`, headers: auth(boss), payload: { roles: ['DEV'] } })
  })

  afterEach(async () => {
    if (!app) return
    await (app.deps.jobs as InlineJobQueue).drain()
    await app.close()
    await fake.stop()
  })

  it('linking repositories queues one onboarding task with all linked repos and the system origin', async () => {
    const first = await app.inject({ method: 'POST', url: `/projects/${appProject}/repos`, headers: auth(appPm), payload: { path: 'dept/lab-report' } })
    expect(first.statusCode, first.body).toBe(201)
    await (app.deps.jobs as InlineJobQueue).drain()
    const linkedRepoIds = (await app.deps.db.select().from(projectRepos).where(eq(projectRepos.projectId, appProject))).map((r) => r.id)
    let tasks = await app.deps.db.select().from(agentTasks).where(eq(agentTasks.projectId, appProject))
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toMatchObject({ presetKey: 'codebase-onboarding', origin: 'schedule', createdBy: null, state: 'queued' })
    expect(tasks[0]!.repoIds).toEqual(linkedRepoIds)

    const second = await app.inject({ method: 'POST', url: `/projects/${appProject}/repos`, headers: auth(appPm), payload: { path: 'dept/lab-web' } })
    expect(second.statusCode, second.body).toBe(201)
    await (app.deps.jobs as InlineJobQueue).drain()
    tasks = await app.deps.db.select().from(agentTasks).where(eq(agentTasks.projectId, appProject))
    const allRepoIds = (await app.deps.db.select().from(projectRepos).where(eq(projectRepos.projectId, appProject))).map((r) => r.id)
    expect(tasks).toHaveLength(1)
    expect(new Set(tasks[0]!.repoIds)).toEqual(new Set(allRepoIds))
    // The same repo again is refused by the link route and does not create another task.
    expect((await app.inject({ method: 'POST', url: `/projects/${appProject}/repos`, headers: auth(appPm), payload: { path: 'dept/lab-report' } })).statusCode).toBe(409)
    await (app.deps.jobs as InlineJobQueue).drain()
    expect(await app.deps.db.select().from(agentTasks).where(eq(agentTasks.projectId, appProject))).toHaveLength(1)
    const event = (await app.deps.db.select().from(events).where(eq(events.projectId, appProject))).find((e) => e.type === 'agent_task.created')
    expect(event?.payload).toMatchObject({ presetKey: 'codebase-onboarding', origin: 'schedule', automatic: true })
  })

  it('queues a separate task for a repository linked after the first run was handed in', async () => {
    expect((await app.inject({ method: 'POST', url: `/projects/${appProject}/repos`, headers: auth(appPm), payload: { path: 'dept/lab-report' } })).statusCode).toBe(201)
    await (app.deps.jobs as InlineJobQueue).drain()
    const [first] = await app.deps.db.select().from(agentTasks).where(eq(agentTasks.projectId, appProject))
    await app.deps.db.update(agentTasks).set({ state: 'submitted' }).where(eq(agentTasks.id, first!.id))

    expect((await app.inject({ method: 'POST', url: `/projects/${appProject}/repos`, headers: auth(appPm), payload: { path: 'dept/lab-web' } })).statusCode).toBe(201)
    await (app.deps.jobs as InlineJobQueue).drain()
    const tasks = await app.deps.db.select().from(agentTasks).where(eq(agentTasks.projectId, appProject))
    expect(tasks).toHaveLength(2)
    const second = tasks.find((r) => r.id !== first!.id)!
    const webId = (await app.deps.db.select().from(projectRepos).where(and(eq(projectRepos.projectId, appProject), eq(projectRepos.pathWithNamespace, 'dept/lab-web'))))[0]!.id
    expect(second).toMatchObject({ presetKey: 'codebase-onboarding', origin: 'schedule', state: 'queued', createdBy: null })
    expect(second.repoIds).toEqual([webId])
  })

  it('does not queue a task for a no-AI project when a repo is linked', async () => {
    await app.deps.db.update(projects).set({ noAi: true }).where(eq(projects.id, appProject))
    const res = await app.inject({ method: 'POST', url: `/projects/${appProject}/repos`, headers: auth(appPm), payload: { path: 'dept/lab-report' } })
    expect(res.statusCode, res.body).toBe(201)
    await (app.deps.jobs as InlineJobQueue).drain()
    expect(await app.deps.db.select().from(agentTasks).where(eq(agentTasks.projectId, appProject))).toHaveLength(0)
  })

  it('manual route: staff who see the project get a queued task, coalesced while live; requesters and outsiders are refused; no repos is 409', async () => {
    const empty = await app.inject({ method: 'POST', url: `/projects/${appProject}/knowledge/onboarding`, headers: auth(appPm), payload: {} })
    expect(empty.statusCode).toBe(409)
    expect(empty.json()).toEqual({ error: 'invalid_state', reason: 'repo_not_linked' })

    expect((await app.inject({ method: 'POST', url: `/projects/${appProject}/repos`, headers: auth(appPm), payload: { path: 'dept/lab-report' } })).statusCode).toBe(201)
    await (app.deps.jobs as InlineJobQueue).drain()
    const queued = await app.deps.db.select().from(agentTasks).where(eq(agentTasks.projectId, appProject))
    expect(queued).toHaveLength(1)
    await app.deps.db.update(agentTasks).set({ state: 'submitted' }).where(eq(agentTasks.id, queued[0]!.id))

    expect((await app.inject({ method: 'POST', url: `/projects/${appProject}/knowledge/onboarding`, headers: auth(appNurse), payload: {} })).statusCode).toBe(403)
    expect((await app.inject({ method: 'POST', url: `/projects/${appProject}/knowledge/onboarding`, headers: auth(appOther), payload: {} })).statusCode).toBe(404)
    const started = await app.inject({ method: 'POST', url: `/projects/${appProject}/knowledge/onboarding`, headers: auth(appDev), payload: {} })
    expect(started.statusCode, started.body).toBe(201)
    expect(started.json()).toMatchObject({ presetKey: 'codebase-onboarding', origin: 'person', createdById: appDev.id, state: 'queued', outputs: ['report', 'knowledge'] })
    const id = started.json().id as string
    const again = await app.inject({ method: 'POST', url: `/projects/${appProject}/knowledge/onboarding`, headers: auth(appPm), payload: {} })
    expect(again.statusCode).toBe(201)
    expect(again.json().id).toBe(id)
    expect((await app.deps.db.select().from(agentTasks).where(eq(agentTasks.projectId, appProject))).filter((r) => r.state === 'queued')).toHaveLength(1)
    expect((await app.deps.db.select().from(agentTasks).where(eq(agentTasks.id, id)))[0]).toMatchObject({ presetKey: 'codebase-onboarding', origin: 'person', createdBy: appDev.id })
  })
})
