import { STAFF_AGENT_PRESETS, type Me } from '@yoda/shared'
import { and, asc, desc, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { archivePreset, listEditablePresets, listPresets, savePreset } from '../src/agent-tasks/presets.js'
import { claimAgentTask, getAgentContextPack } from '../src/agent-tasks/runs.js'
import { secretaryMayStart } from '../src/agent-tasks/secretary.js'
import {
  confirmAgentTask,
  createAgentTask,
  createProjectAgentTask,
  decideAgentTask,
  declineAgentTask,
  getAgentTask,
  insertAgentTask,
  runOnGateway,
} from '../src/agent-tasks/service.js'
import { builtIn } from '../src/agent-tasks/presets.js'
import { agentRuns, agentTasks, conversations, events, messages, people, projectMembers, projectRepos, projects, runners, tasks, workItemRepos, workItems } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { listAvailableTasks, type RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { secretaryTools, type PendingAction } from '../src/secretary/tools.js'
import { runWork } from '../src/work/context.js'
import { assignTask, createWorkItem, retryAiTask, submitTask } from '../src/work/engine.js'
import { getTask, getWorkItemDetail } from '../src/work/queries.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDb, testDeps } from './helpers.js'

let deps: AppDeps
let dev: Me
let pm: Me
let other: Me
let admin: Me
let projectId: string
let itemId: string
let repoId: string

async function person(username: string, opts: { admin?: boolean } = {}): Promise<Me> {
  const db = await testDb()
  const [p] = await db
    .insert(people)
    .values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true, isAdmin: opts.admin ?? false })
    .returning()
  return meFromPerson(p!)
}

async function runner(who: Me): Promise<RunnerCtx> {
  const { hash, prefix } = newRunnerToken()
  const [r] = await deps.db
    .insert(runners)
    .values({ name: `${who.username}-runner`, kind: 'dev-machine', ownerId: who.id, accountType: 'api-key', capabilities: ['agent', 'code-change'], mode: 'unattended', maxConcurrent: 2, tokenHash: hash, tokenPrefix: prefix, createdBy: who.id })
    .returning()
  return { runner: r!, owner: who }
}

const row = async (id: string) => (await deps.db.select().from(agentTasks).where(eq(agentTasks.id, id)))[0]!
const drain = () => (deps.jobs as InlineJobQueue).drain()
const preset = (over: Record<string, unknown> = {}) => ({
  key: 'db-review',
  title: { th: 'ตรวจ schema', en: 'Review the schema' },
  goalTemplate: 'Review the tables of {{area}}',
  instructions: 'Read the migrations and report risky changes.',
  fields: [{ key: 'area', label: { th: 'ส่วน', en: 'Area' } }],
  ...over,
})

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  deps = await testDeps()
  dev = await person('dev')
  pm = await person('pm')
  other = await person('other')
  admin = await person('admin', { admin: true })
  const [p] = await db.insert(projects).values({ name: 'Lab', autonomy: 'propose' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values([
    { projectId, personId: dev.id, roles: ['DEV'] },
    { projectId, personId: pm.id, roles: ['PM'] },
  ])
  const templateId = (await latestTemplate(db, 'bug-fix'))!.id
  const [w] = await db
    .insert(workItems)
    .values({ projectId, templateId, title: 'Lab report shows duplicates', ownerId: dev.id, currentStepKey: 'dev' })
    .returning()
  itemId = w!.id
  const [repo] = await db
    .insert(projectRepos)
    .values({ projectId, externalId: 42, pathWithNamespace: 'lab/report', webUrl: 'https://gitlab.example/lab/report', defaultBranch: 'main' })
    .returning()
  repoId = repo!.id
  await db.insert(workItemRepos).values({ workItemId: itemId, repoId })
})

afterEach(async () => {
  await drain()
})

describe('department and project presets (D3)', () => {
  it('admins add department presets, PMs project presets; others are refused', async () => {
    const dept = await savePreset(deps, admin, null, null, preset())
    expect(dept).toMatchObject({ scope: 'department', version: 1, key: 'db-review' })
    await expect(savePreset(deps, pm, null, null, preset({ key: 'other-one' }))).rejects.toMatchObject({ statusCode: 403 })
    const proj = await savePreset(deps, pm, projectId, null, preset({ key: 'slow-query' }))
    expect(proj).toMatchObject({ scope: 'project', projectId })
    await expect(savePreset(deps, dev, projectId, null, preset({ key: 'mine' }))).rejects.toMatchObject({ statusCode: 403 })
    await expect(savePreset(deps, other, projectId, null, preset({ key: 'mine' }))).rejects.toMatchObject({ statusCode: 404 })
    await expect(savePreset(deps, pm, projectId, null, preset({ key: 'slow-query' }))).rejects.toMatchObject({ statusCode: 409, body: { reason: 'duplicate_key' } })
    await expect(savePreset(deps, pm, projectId, null, preset({ key: 'explore' }))).rejects.toThrow()
    const edited = await savePreset(deps, pm, projectId, proj.id, preset({ key: 'slow-query', instructions: 'Find slow queries and say why.' }))
    expect(edited.version).toBe(2)
    expect((await listEditablePresets(deps.db, pm, projectId)).map((p) => p.key)).toEqual(['slow-query'])
    const keys = (await listPresets(deps.db, dev, projectId)).map((p) => p.key)
    expect(keys).toEqual([...STAFF_AGENT_PRESETS, 'db-review', 'slow-query'])
    await archivePreset(deps, pm, projectId, proj.id!)
    expect((await listPresets(deps.db, dev, projectId)).map((p) => p.key)).not.toContain('slow-query')
  })

  it('a project preset never asks for more than the project allows; department presets are narrowed', async () => {
    await deps.db.update(projects).set({ agentExec: false }).where(eq(projects.id, projectId))
    await expect(savePreset(deps, pm, projectId, null, preset({ exec: true }))).rejects.toMatchObject({ statusCode: 422, body: { reason: 'above_project_policy' } })
    const dept = await savePreset(deps, admin, null, null, preset({ exec: true }))
    const id = await createAgentTask(deps, dev, itemId, { presetId: dept.id!, goal: 'Review the tables of lab' })
    const t = await row(id)
    expect(t).toMatchObject({ exec: false, presetKey: 'custom', presetId: dept.id, presetVersion: 1, instructions: 'Read the migrations and report risky changes.', route: 'runner' })
    expect(await getAgentTask(deps.db, dev, id)).toMatchObject({ presetTitle: { en: 'Review the schema' }, origin: 'person' })
  })

  it('PM-only presets are offered to PMs only; the run reads the recorded instructions', async () => {
    const p = await savePreset(deps, pm, projectId, null, preset({ startableBy: ['PM'] }))
    expect((await listPresets(deps.db, dev, projectId)).map((x) => x.key)).not.toContain('db-review')
    await expect(createAgentTask(deps, dev, itemId, { presetId: p.id!, goal: 'Review it' })).rejects.toMatchObject({ statusCode: 403 })
    const id = await createAgentTask(deps, pm, itemId, { presetId: p.id!, goal: 'Review it' })
    await savePreset(deps, pm, projectId, p.id, preset({ startableBy: ['PM'], instructions: 'Something else entirely now.' }))
    const rc = await runner(dev)
    const { runId } = await claimAgentTask(deps, rc, id)
    const pack = await getAgentContextPack(deps as never, rc, runId)
    expect(pack.text).toContain('Read the migrations and report risky changes.')
    expect(pack.text).toContain('Review the schema')
  })
})

describe('light gateway run (§5.1)', () => {
  it('a task without repositories, commands or patch runs on the gateway and is never listed to runners', async () => {
    const p = await savePreset(deps, pm, projectId, null, preset({ repos: false, web: false }))
    const id = await createAgentTask(deps, dev, itemId, { presetId: p.id!, goal: 'Summarise what we know about the lab report' })
    expect(await row(id)).toMatchObject({ route: 'gateway', repoIds: [] })
    const rc = await runner(dev)
    expect(await listAvailableTasks(deps, rc, { agent: { repos: ['gitlab.example/lab/report'] } })).toEqual([])
    await expect(claimAgentTask(deps, rc, id)).rejects.toMatchObject({ statusCode: 409 })
    await drain()
    const t = await getAgentTask(deps.db, dev, id)
    expect(t).toMatchObject({ state: 'submitted', route: 'gateway', result: { summary: 'ok' } })
    const [ev] = await deps.db.select().from(events).where(eq(events.type, 'agent_task.submitted'))
    expect(ev?.payload).toMatchObject({ agentTaskId: id, route: 'gateway' })
  })

  it('"try the built-in AI" moves a queued runner task to the gateway without the code (D13)', async () => {
    const id = await createAgentTask(deps, dev, itemId, { presetKey: 'investigate', goal: 'Why do rows repeat?' })
    await expect(runOnGateway(deps, other, id)).rejects.toMatchObject({ statusCode: 404 })
    await runOnGateway(deps, dev, id)
    expect(await row(id)).toMatchObject({ route: 'gateway', repoIds: [], exec: false, outputs: ['report'] })
    await drain()
    expect((await row(id)).state).toBe('submitted')
    await expect(runOnGateway(deps, dev, id)).rejects.toMatchObject({ statusCode: 409 })
  })
})

describe('secretary (D12)', () => {
  const propose = async (me: Me, input: Record<string, unknown>) => {
    const pending: PendingAction[] = []
    const tools = secretaryTools({ db: deps.db, ai: deps.ai }, me, pending)
    const out = await (tools.propose_agent_task as { execute: (i: unknown, o: unknown) => Promise<unknown> }).execute(
      { projectId, goal: 'How does the lab report query work?', needsCode: true, web: false, why: 'needs the current code', ...input },
      { toolCallId: 'x', messages: [] },
    )
    const cards = await runWork(deps, { id: me.id, kind: 'ai' }, async (ctx) => Promise.all(pending.map((p) => p(ctx))))
    return { out, id: (cards[0] as { agentTaskId: string }).agentTaskId }
  }

  it('propose: always a card; the person confirms (narrowing) or declines', async () => {
    const { id } = await propose(dev, {})
    expect(await row(id)).toMatchObject({ state: 'proposed', origin: 'secretary', why: 'needs the current code', autoStarted: false, createdBy: dev.id })
    const rc = await runner(dev)
    expect(await listAvailableTasks(deps, rc, { agent: { repos: ['gitlab.example/lab/report'] } })).toEqual([])
    await expect(confirmAgentTask(deps, other, id)).rejects.toMatchObject({ statusCode: 404 })
    await expect(confirmAgentTask(deps, dev, id, { repoIds: [crypto.randomUUID()] })).rejects.toMatchObject({ statusCode: 422 })
    await confirmAgentTask(deps, dev, id, { goal: 'How is the query built?', web: false })
    expect(await row(id)).toMatchObject({ state: 'queued', goal: 'How is the query built?', route: 'runner' })
    await expect(confirmAgentTask(deps, dev, id)).rejects.toMatchObject({ statusCode: 409 })
    const second = (await propose(dev, {})).id
    await declineAgentTask(deps, pm, second)
    expect((await row(second)).state).toBe('declined')
  })

  it('auto-assign: no-web tasks start at once within 5 a project and 3 a person a day; web is a card', async () => {
    await deps.db.update(projects).set({ autonomy: 'auto-assign' }).where(eq(projects.id, projectId))
    const ids: string[] = []
    for (let i = 0; i < 3; i++) ids.push((await propose(dev, {})).id)
    for (const id of ids) expect(await row(id)).toMatchObject({ state: 'queued', autoStarted: true })
    expect((await row((await propose(dev, {})).id)).state).toBe('proposed')
    expect((await row((await propose(pm, { web: true })).id)).state).toBe('proposed')
    for (let i = 0; i < 2; i++) expect((await row((await propose(pm, {})).id)).state).toBe('queued')
    // The project's 5 are used: a new person's task is a card too.
    expect(await secretaryMayStart(deps.db, { projectId, personId: admin.id, web: false, preset: builtIn('explore') })).toEqual({ start: false, why: 'daily_cap' })
  })

  it('is refused in no-AI projects and never offered in a work item thread', async () => {
    await deps.db.update(projects).set({ noAi: true }).where(eq(projects.id, projectId))
    await expect(propose(dev, {})).rejects.toThrow()
    const tools = secretaryTools({ db: deps.db, ai: deps.ai }, dev, [], { projectId, workItemId: itemId, hideStaffNames: true, requesterVisible: false })
    expect(tools.propose_agent_task).toBeUndefined()
  })
})

describe('chat entry', () => {
  it('a task from the person\'s chat posts its card there; work item threads are refused', async () => {
    const [c] = await deps.db.insert(conversations).values({ kind: 'personal', ownerId: dev.id, title: 'ผู้ช่วย' }).returning()
    const id = await createProjectAgentTask(deps, dev, projectId, { presetKey: 'explore', goal: 'Where is the lab report built?', conversationId: c!.id })
    expect(await row(id)).toMatchObject({ conversationId: c!.id, workItemId: null, repoIds: [repoId] })
    const [m] = await deps.db.select().from(messages).where(eq(messages.conversationId, c!.id))
    expect(m?.actions).toEqual([{ type: 'agent_task', agentTaskId: id }])
    await expect(createProjectAgentTask(deps, pm, projectId, { goal: 'Not my chat', conversationId: c!.id })).rejects.toMatchObject({ statusCode: 404 })
    const [thread] = await deps.db.insert(conversations).values({ kind: 'work_item', ownerId: dev.id, projectId, workItemId: itemId, title: 't' }).returning()
    await expect(createProjectAgentTask(deps, dev, projectId, { goal: 'In a thread', conversationId: thread!.id })).rejects.toMatchObject({ statusCode: 404 })
  })
})

describe('workflow steps with "capability": "agent"', () => {
  const run = <T>(me: Me, fn: Parameters<typeof runWork<T>>[2]) => runWork(deps, { id: me.id, kind: 'person' }, fn)
  const latest = async (wi: string, key: string) =>
    (await deps.db.select().from(tasks).where(and(eq(tasks.workItemId, wi), eq(tasks.templateTaskKey, key))).orderBy(desc(tasks.attempt)).limit(1))[0]

  async function toDev(): Promise<string> {
    await deps.db.update(projects).set({ autonomy: 'auto-assign' }).where(eq(projects.id, projectId))
    const wi = await run(pm, (ctx) => createWorkItem(ctx, pm, projectId, { title: 'Bug', description: 'Rows repeat', templateKey: 'bug-fix', priority: 'normal' }))
    const intake = (await latest(wi, 'accept-bug'))!
    if (intake.assigneeId !== pm.id) await run(pm, (ctx) => assignTask(ctx, pm, intake.id, pm.id))
    await run(pm, (ctx) => submitTask(ctx, pm, intake.id, { text: '', attachmentIds: [], decision: 'approve' }))
    return wi
  }

  it('bug-fix investigates before implementing; keeping the result completes the step task', async () => {
    await runner(dev)
    const wi = await toDev()
    const inv = (await latest(wi, 'investigate'))!
    expect(await latest(wi, 'implement')).toBeUndefined()
    const [a] = await deps.db.select().from(agentTasks).where(eq(agentTasks.taskId, inv.id))
    expect(a).toMatchObject({ origin: 'workflow', presetKey: 'investigate', createdBy: null, state: 'queued', repoIds: [repoId], route: 'runner' })
    await deps.db.update(agentTasks).set({ state: 'submitted', result: { summary: 'Missing distinct', report: 'The query lacks distinct.', confidence: 'high', evidence: [], patch: null, partial: null, decisions: [] } }).where(eq(agentTasks.id, a!.id))
    await expect(decideAgentTask(deps, other, a!.id, 'accept')).rejects.toMatchObject({ statusCode: 404 })
    await decideAgentTask(deps, dev, a!.id, 'accept')
    expect((await latest(wi, 'investigate'))!.state).toBe('accepted')
    expect((await latest(wi, 'investigate'))!.result).toMatchObject({ text: expect.stringContaining('The query lacks distinct.') })
    expect(await latest(wi, 'implement')).toBeDefined()
  })

  it('a discarded result hands the step task back; a retry queues a new agent task', async () => {
    await runner(dev)
    const wi = await toDev()
    const inv = (await latest(wi, 'investigate'))!
    const [a] = await deps.db.select().from(agentTasks).where(eq(agentTasks.taskId, inv.id))
    await deps.db.update(agentTasks).set({ state: 'submitted', result: { summary: 's', report: 'r', confidence: 'low', evidence: [], patch: null, partial: null, decisions: [] } }).where(eq(agentTasks.id, a!.id))
    await decideAgentTask(deps, pm, a!.id, 'discard')
    const [failed] = await deps.db.select().from(events).where(and(eq(events.taskId, inv.id), eq(events.type, 'ai.failed')))
    expect(failed?.reason).toBe('agent_discarded')
    await run(pm, (ctx) => retryAiTask(ctx, pm, inv.id))
    const all = await deps.db.select().from(agentTasks).where(eq(agentTasks.taskId, inv.id)).orderBy(asc(agentTasks.createdAt))
    expect(all.map((x) => x.state)).toEqual(['discarded', 'queued'])
  })

  it('the step task shows its agent run: waiting reasons while queued, the runner while it runs (1.47.2)', async () => {
    const rc = await runner(dev)
    const wi = await toDev()
    const inv = (await latest(wi, 'investigate'))!
    const [a] = await deps.db.select().from(agentTasks).where(eq(agentTasks.taskId, inv.id))
    const queued = (await getWorkItemDetail(deps.db, dev, wi)).tasks.find((t) => t.id === inv.id)!
    expect(queued.run ?? null).toBeNull()
    expect(queued.waitReasons).toEqual([{ code: 'no_runner_online' }])
    expect((await getTask(deps.db, dev, inv.id)).waitReasons).toEqual([{ code: 'no_runner_online' }])
    await claimAgentTask(deps, rc, a!.id)
    const step = (await getWorkItemDetail(deps.db, dev, wi)).tasks.find((t) => t.id === inv.id)!
    expect(step.state).toBe('open')
    expect(step.run).toMatchObject({ state: 'running', runnerName: 'dev-runner', agentTaskId: a!.id })
    expect(step.waitReasons).toBeUndefined()
    expect((await getTask(deps.db, dev, inv.id)).run).toMatchObject({ state: 'running', runnerName: 'dev-runner', agentTaskId: a!.id })
  })

  it('is skipped with a note when the project has no agent runner, so the work goes on', async () => {
    const wi = await toDev()
    const inv = (await latest(wi, 'investigate'))!
    expect(inv.state).toBe('accepted')
    expect(inv.result).toMatchObject({ text: expect.stringContaining('no_agent_runner') })
    expect(await latest(wi, 'implement')).toBeDefined()
    expect(await deps.db.select().from(agentTasks).where(eq(agentTasks.taskId, inv.id))).toEqual([])
    expect(await deps.db.select().from(agentRuns)).toEqual([])
  })
})

describe('insertAgentTask', () => {
  it('drops the patch output when no repository is read', async () => {
    const id = await runWork(deps, { id: dev.id, kind: 'person' }, (ctx) =>
      insertAgentTask(ctx, { projectId, workItemId: itemId, taskId: null, preset: builtIn('investigate'), goal: 'Why?', repoIds: [], createdBy: dev.id, origin: 'person' }),
    )
    expect(await row(id)).toMatchObject({ outputs: ['report'], route: 'runner', exec: true })
  })
})
