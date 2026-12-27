import type { Me } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { agentListStale, agentMarkChecked, agentWriteKnowledge } from '../src/agent-tasks/knowledge.js'
import { queueRefresh, requestEntryRefresh, scheduleKnowledgeRefresh } from '../src/agent-tasks/refresh.js'
import { agentHeartbeat, claimAgentTask, getAgentContextPack } from '../src/agent-tasks/runs.js'
import { createAgentTask, listProjectAgentTasks } from '../src/agent-tasks/service.js'
import { reserveWeb, AGENT_WEB_LIMITS } from '../src/agent-tasks/web.js'
import { agentRuns, agentTasks, aiCalls, departmentSettings, knowledgeEntries, notifications, people, projectMembers, projectRepos, projects, runners, workItems } from '../src/db/schema.js'
import { handleGitHubWebhook } from '../src/github/webhook.js'
import { handleWebhook } from '../src/gitlab/webhook.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { searchKnowledge } from '../src/knowledge/search.js'
import { acceptVersion, confirmEntry, getEntry, keepVersion, listEntries, markChecked, updateEntry } from '../src/knowledge/service.js'
import { listAvailableTasks, type RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { searchPrice } from '../src/web/lookup.js'
import { runWork } from '../src/work/context.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDb, testDeps } from './helpers.js'

let deps: AppDeps & { now: () => Date }
let clock: Date
let dev: Me
let pm: Me
let admin: Me
let projectId: string
let repoId: string
let rc: RunnerCtx

const DAY = 86_400_000
const KEYS = ['gitlab.example/lab/report']

async function person(username: string, opts: { admin?: boolean } = {}): Promise<Me> {
  const [p] = await (await testDb())
    .insert(people)
    .values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true, isAdmin: opts.admin ?? false })
    .returning()
  return meFromPerson(p!)
}

async function refused(p: Promise<unknown>, reason: string): Promise<void> {
  await expect(p).rejects.toMatchObject({ statusCode: 409, body: { error: 'invalid_state', reason } })
}

/** A confirmed project entry written `daysAgo` days ago, optionally citing sources. */
async function entry(title: string, daysAgo: number, sources: unknown[] = [], extra: Partial<typeof knowledgeEntries.$inferInsert> = {}): Promise<string> {
  const [e] = await deps.db
    .insert(knowledgeEntries)
    .values({
      lineageId: crypto.randomUUID(),
      version: 1,
      scope: 'project',
      projectId,
      type: 'fact',
      title,
      body: `${title}: the body.`,
      status: 'confirmed',
      sourceKind: 'person',
      createdBy: dev.id,
      createdAt: new Date(Date.now() - daysAgo * DAY),
      sources: sources as never,
      ...extra,
    })
    .returning()
  return e!.id
}

const entryRow = async (id: string) => (await deps.db.select().from(knowledgeEntries).where(eq(knowledgeEntries.id, id)))[0]!
const asPerson = <T>(me: Me, fn: Parameters<typeof runWork<T>>[2]) => runWork(deps, { id: me.id, kind: 'person' }, fn)

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  clock = new Date()
  deps = { ...(await testDeps()), now: () => clock }
  dev = await person('dev')
  pm = await person('pm')
  admin = await person('root', { admin: true })
  const [p] = await db.insert(projects).values({ name: 'Lab', autonomy: 'auto-assign' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values([
    { projectId, personId: dev.id, roles: ['DEV'] },
    { projectId, personId: pm.id, roles: ['PM'] },
  ])
  const [repo] = await db
    .insert(projectRepos)
    .values({ projectId, externalId: 42, pathWithNamespace: 'lab/report', webUrl: 'https://gitlab.example/lab/report', defaultBranch: 'main' })
    .returning()
  repoId = repo!.id
  const { hash, prefix } = newRunnerToken()
  const [r] = await db
    .insert(runners)
    .values({ name: 'dev-runner', kind: 'dev-machine', ownerId: dev.id, accountType: 'api-key', capabilities: ['agent'], mode: 'unattended', maxConcurrent: 2, tokenHash: hash, tokenPrefix: prefix, createdBy: dev.id })
    .returning()
  rc = { runner: r!, owner: dev }
})

afterEach(async () => {
  await (deps.jobs as InlineJobQueue).drain()
})

describe('due for review', () => {
  it('is due after the project review period, and a person checking or editing it restarts the period', async () => {
    const old = await entry('Old fact', 100)
    const fresh = await entry('Fresh fact', 10)
    expect((await getEntry(deps.db, dev, old))?.due).toBe('review_period')
    expect((await getEntry(deps.db, dev, fresh))?.due).toBeNull()
    await deps.db.update(projects).set({ knowledgeReviewDays: 7 }).where(eq(projects.id, projectId))
    expect((await getEntry(deps.db, dev, fresh))?.due).toBe('review_period')
    expect((await listEntries(deps.db, dev, { projectId, due: true })).map((e) => e.title).sort()).toEqual(['Fresh fact', 'Old fact'])

    await asPerson(dev, (ctx) => markChecked(ctx, dev, old))
    const checked = await getEntry(deps.db, dev, old)
    expect(checked).toMatchObject({ due: null, version: 1 })
    expect(checked?.checkedAt).not.toBeNull()
    const edited = await asPerson(dev, (ctx) => updateEntry(ctx, dev, fresh, { body: 'Corrected.' }))
    expect(await getEntry(deps.db, dev, edited)).toMatchObject({ due: null, status: 'confirmed', version: 2 })
    // A draft is never due; confirming it counts as a check.
    const draft = await entry('A draft', 200, [], { status: 'draft', sourceKind: 'ai' })
    expect((await getEntry(deps.db, dev, draft))?.due).toBeNull()
    const confirmed = await asPerson(dev, (ctx) => confirmEntry(ctx, dev, draft))
    expect((await entryRow(confirmed)).checkedAt).not.toBeNull()
  })

  it('a push to the default branch that changes a cited file marks the entry due at once (GitLab and GitHub)', async () => {
    const cites = await entry('Report builder', 1, [{ repo: 'lab/report', path: 'src/report.ts', commit: 'abc' }])
    const folder = await entry('Exporters', 1, [{ repo: 'Lab/Report', path: './src/export/' }])
    const other = await entry('Unrelated', 1, [{ repo: 'lab/report', path: 'README.md' }, { url: 'https://example.org/doc' }])
    const scope = { ids: [], unassigned: true }
    const push = (ref: string, files: string[]) => ({
      object_kind: 'push',
      ref,
      project: { id: 42, default_branch: 'main' },
      commits: [{ added: [], modified: files, removed: [] }],
    })
    await handleWebhook(deps, crypto.randomUUID(), push('refs/heads/feature', ['src/report.ts']), null, { connectionId: null, scope, legacy: true })
    expect((await getEntry(deps.db, dev, cites))?.due).toBeNull()
    const res = await handleWebhook(deps, crypto.randomUUID(), push('refs/heads/main', ['src/report.ts', 'src/export/csv.ts']), null, {
      connectionId: null,
      scope,
      legacy: true,
    })
    expect(res).toMatchObject({ ok: true })
    expect((await getEntry(deps.db, dev, cites))?.due).toBe('source_changed')
    expect((await getEntry(deps.db, dev, folder))?.due).toBe('source_changed')
    expect((await getEntry(deps.db, dev, other))?.due).toBeNull()

    // GitHub: the repository id and the default branch.
    await deps.db.insert(projectRepos).values({ projectId, externalId: 777, pathWithNamespace: 'lab/api', webUrl: 'https://github.com/lab/api', defaultBranch: 'main' })
    const api = await entry('API auth', 1, [{ repo: 'lab/api', path: 'auth.go' }])
    await handleGitHubWebhook(
      deps,
      crypto.randomUUID(),
      'push',
      { ref: 'refs/heads/main', repository: { id: 777, full_name: 'lab/api', html_url: 'https://github.com/lab/api', default_branch: 'main' }, commits: [{ removed: ['auth.go'] }] },
      null,
      { connectionId: crypto.randomUUID(), scope },
    )
    expect((await getEntry(deps.db, dev, api))?.due).toBe('source_changed')
    // Checking it clears the flag.
    await asPerson(pm, (ctx) => markChecked(ctx, pm, api))
    expect((await getEntry(deps.db, dev, api))?.due).toBeNull()
  })
})

describe('knowledge refresh', () => {
  async function refreshRun(): Promise<{ taskId: string; runId: string }> {
    const n = await scheduleKnowledgeRefresh(deps)
    expect(n).toBe(1)
    const [t] = await deps.db.select().from(agentTasks).where(and(eq(agentTasks.projectId, projectId), eq(agentTasks.state, 'queued')))
    const { runId } = await claimAgentTask(deps, rc, t!.id)
    return { taskId: t!.id, runId }
  }

  it('queues one refresh task a day per auto-assign project, at most 10 entries, oldest first and source changes before age', async () => {
    const ids: string[] = []
    for (let i = 0; i < 12; i++) ids.push(await entry(`Fact ${i}`, 100 + i))
    const changed = await entry('Changed', 1)
    await deps.db.update(knowledgeEntries).set({ dueAt: new Date(), dueReason: 'source_changed' }).where(eq(knowledgeEntries.id, changed))
    await entry('Not due', 5)
    expect(await scheduleKnowledgeRefresh(deps)).toBe(1)
    const [task] = await deps.db.select().from(agentTasks).where(eq(agentTasks.projectId, projectId))
    expect(task).toMatchObject({ presetKey: 'refresh', workItemId: null, createdBy: null, outputs: ['report', 'knowledge'], web: true, repoIds: [repoId], state: 'queued' })
    expect(task!.knowledgeIds).toHaveLength(10)
    expect(task!.knowledgeIds[0]).toBe(changed)
    expect(task!.knowledgeIds.slice(1)).toEqual([ids[11], ids[10], ids[9], ids[8], ids[7], ids[6], ids[5], ids[4], ids[3]])
    // One live refresh task at a time, and 10 entries a day.
    expect(await scheduleKnowledgeRefresh(deps)).toBe(0)
    await deps.db.update(agentTasks).set({ state: 'accepted' }).where(eq(agentTasks.id, task!.id))
    expect(await scheduleKnowledgeRefresh(deps)).toBe(0)

    const view = await listProjectAgentTasks(deps.db, dev, projectId, 'refresh')
    expect(view.tasks).toMatchObject([{ presetKey: 'refresh', createdById: null, createdByName: '', workItemId: null }])
    expect(view.monthBudget).toBe(3000)
  })

  it('follows the project mode: off in propose unless turned on; never for no-AI or with refresh off', async () => {
    await entry('Old', 200)
    await deps.db.update(projects).set({ autonomy: 'propose' }).where(eq(projects.id, projectId))
    expect(await scheduleKnowledgeRefresh(deps)).toBe(0)
    await deps.db.update(projects).set({ knowledgeRefresh: true, noAi: true }).where(eq(projects.id, projectId))
    expect(await scheduleKnowledgeRefresh(deps)).toBe(0)
    await deps.db.update(projects).set({ autonomy: 'auto-assign', knowledgeRefresh: false, noAi: false }).where(eq(projects.id, projectId))
    expect(await scheduleKnowledgeRefresh(deps)).toBe(0)
    await deps.db.update(projects).set({ autonomy: 'propose', knowledgeRefresh: true }).where(eq(projects.id, projectId))
    expect(await scheduleKnowledgeRefresh(deps)).toBe(1)
  })

  it('lists a task without a work item only to runners that handle it', async () => {
    await entry('Old', 200)
    expect(await scheduleKnowledgeRefresh(deps)).toBe(1)
    expect(await listAvailableTasks(deps, rc, { agent: { repos: KEYS } })).toEqual([])
    const tasks = await listAvailableTasks(deps, rc, { agent: { repos: KEYS, unanchored: true } })
    expect(tasks).toMatchObject([{ kind: 'agent', workItemId: null, workItemTitle: '', priority: 'normal', title: { en: expect.stringContaining('Refresh knowledge') } }])
  })

  it('a refresh run reviews its entries: lists them, checks one, proposes a new version of another; people accept or keep', async () => {
    const a = await entry('Report columns', 200, [{ repo: 'lab/report', path: 'src/report.ts' }])
    const b = await entry('Export format', 150)
    const c = await entry('Retention', 120)
    const { runId, taskId } = await refreshRun()

    const pack = await getAgentContextPack(deps, rc, runId)
    expect(pack.agent).toMatchObject({ presetKey: 'refresh', outputs: ['report', 'knowledge'] })
    expect(pack.text).toContain('started by the knowledge-refresh schedule')
    expect(pack.text).toContain(`\`${a}\` Report columns`)

    const { entries: stale } = await agentListStale(deps, rc, { runId })
    expect(stale.map((e) => e.id)).toEqual([a, b, c])
    expect(stale[0]).toMatchObject({ due: 'review_period', sources: [{ repo: 'lab/report', path: 'src/report.ts' }] })

    await agentMarkChecked(deps, rc, { runId, knowledgeId: c, commit: 'abc123', note: 'Still 90 days.' })
    expect((await getEntry(deps.db, dev, c))?.due).toBeNull()

    const proposal = await agentWriteKnowledge(deps, rc, {
      runId,
      type: 'fact',
      title: 'Report columns',
      body: 'The report has 7 columns now.',
      supersedes: a,
      sources: [{ repo: 'lab/report', path: './src/report.ts', commit: 'abc123' }],
    })
    const second = await agentWriteKnowledge(deps, rc, { runId, type: 'fact', title: 'Export format', body: 'CSV and XLSX.', supersedes: b })
    expect(await entryRow(proposal)).toMatchObject({ status: 'draft', sourceKind: 'ai', sourceRef: taskId, supersedesId: a, sources: [{ repo: 'lab/report', path: 'src/report.ts', commit: 'abc123' }] })
    // Not one of the task's entries, and only when the task hands back knowledge.
    const stranger = await entry('Stranger', 300)
    await refused(agentWriteKnowledge(deps, rc, { runId, type: 'fact', title: 'x', body: 'y', supersedes: stranger }), 'not_in_task')
    await refused(agentMarkChecked(deps, rc, { runId, knowledgeId: stranger }), 'not_in_task')
    // Another refresh does not take an entry with a proposal waiting.
    await deps.db.update(agentTasks).set({ state: 'accepted' }).where(eq(agentTasks.id, taskId))

    // The proposal is never sent to the AI while it waits.
    const hits = await searchKnowledge(deps.db, admin, { query: '7 columns', projectId, forAi: true })
    expect(hits.map((h) => h.id)).not.toContain(proposal)

    // Accept with edits: the next version of the old lineage, confirmed and checked; the proposal is retired.
    const accepted = await asPerson(pm, (ctx) => acceptVersion(ctx, pm, proposal, { body: 'The report has 8 columns.' }))
    const acc = await entryRow(accepted)
    expect(acc).toMatchObject({ lineageId: (await entryRow(a)).lineageId, version: 2, status: 'confirmed', body: 'The report has 8 columns.', title: 'Report columns', supersedesId: null })
    expect(acc.checkedAt).not.toBeNull()
    expect(acc.sources).toEqual([{ repo: 'lab/report', path: 'src/report.ts', commit: 'abc123' }])
    expect((await entryRow(proposal)).supersededAt).not.toBeNull()
    expect((await entryRow(a)).supersededAt).not.toBeNull()

    // Keep the old one: the proposal goes, the old entry counts as checked.
    const kept = await asPerson(pm, (ctx) => keepVersion(ctx, pm, second))
    expect(kept).toBe(b)
    expect((await getEntry(deps.db, dev, b))?.due).toBeNull()
    expect((await entryRow(second)).supersededAt).not.toBeNull()
    await expect(asPerson(pm, (ctx) => acceptVersion(ctx, pm, second))).rejects.toMatchObject({ statusCode: 409 })

    // Confirming a proposal by hand accepts it into the entry it replaces too.
    const run2 = await (async () => {
      await deps.db.update(knowledgeEntries).set({ checkedAt: new Date(Date.now() - 400 * DAY) }).where(eq(knowledgeEntries.id, b))
      const t = await runWork(deps, { id: null, kind: 'system' }, (ctx) => queueRefresh(ctx, projectId))
      return (await claimAgentTask(deps, rc, t!)).runId
    })()
    const third = await agentWriteKnowledge(deps, rc, { runId: run2, type: 'fact', title: 'Export format', body: 'CSV only.', supersedes: b })
    const confirmed = await asPerson(dev, (ctx) => confirmEntry(ctx, dev, third))
    expect(await entryRow(confirmed)).toMatchObject({ lineageId: (await entryRow(b)).lineageId, version: 2, body: 'CSV only.' })
  })

  it('security re-review of PR #164 (N2): a refresh run shares no memory and proposes no version of another type', async () => {
    const a = await entry('Report columns', 200)
    const { runId } = await refreshRun()
    await expect(agentWriteKnowledge(deps, rc, { runId, type: 'memory', title: 'Build', body: 'Java 21.' })).rejects.toMatchObject({ body: { reason: 'memory_refused: an agent task does not share memory' } })
    await expect(agentWriteKnowledge(deps, rc, { runId, type: 'memory', title: 'Build', body: 'Java 21.', supersedes: a })).rejects.toMatchObject({ body: { reason: 'memory_refused: an agent task does not share memory' } })
    await refused(agentWriteKnowledge(deps, rc, { runId, type: 'document', title: 'Report columns', body: 'x', supersedes: a }), 'type_mismatch')
    expect(await deps.db.select().from(knowledgeEntries).where(eq(knowledgeEntries.type, 'memory'))).toEqual([])
  })

  it('agent tasks that do not hand back knowledge may not write it', async () => {
    const templateId = (await latestTemplate(deps.db, 'bug-fix'))!.id
    const [w] = await deps.db.insert(workItems).values({ projectId, templateId, title: 'Bug', ownerId: dev.id, currentStepKey: 'dev' }).returning()
    const id = await createAgentTask(deps, dev, w!.id, { presetKey: 'explore', goal: 'Where is the report?' })
    const { runId } = await claimAgentTask(deps, rc, id)
    await refused(agentWriteKnowledge(deps, rc, { runId, type: 'fact', title: 'x', body: 'y' }), 'read_only_task')
    await refused(agentListStale(deps, rc, { runId }), 'read_only_task')
    // Staff cannot start a refresh by hand.
    await expect(createAgentTask(deps, dev, w!.id, { presetKey: 'refresh' as never, goal: 'Refresh it' })).rejects.toThrow()
  })
})

describe('asking the AI to update one entry (knowledge reader)', () => {
  const ask = (me: Me, id: string) => asPerson(me, (ctx) => requestEntryRefresh(ctx, me, id))

  it('queues a person-started refresh task for one confirmed entry, due or not, schedule on or off', async () => {
    await deps.db.update(projects).set({ autonomy: 'propose', knowledgeRefresh: false }).where(eq(projects.id, projectId))
    const fresh = await entry('Fresh fact', 1)
    const taskId = await ask(dev, fresh)
    const [task] = await deps.db.select().from(agentTasks).where(eq(agentTasks.id, taskId))
    expect(task).toMatchObject({ presetKey: 'refresh', createdBy: dev.id, origin: 'person', knowledgeIds: [fresh], repoIds: [repoId], state: 'queued', outputs: ['report', 'knowledge'] })
    // The run lists it although it is not due.
    const { runId } = await claimAgentTask(deps, rc, taskId)
    expect((await agentListStale(deps, rc, { runId })).entries.map((e) => e.id)).toEqual([fresh])
    // Once at a time per entry.
    await refused(ask(pm, fresh), 'refresh_running')
  })

  it('refuses drafts, no-AI entries and projects, waiting proposals, the daily limit, and people outside the project', async () => {
    const draft = await entry('Draft', 1, [], { status: 'draft', sourceKind: 'ai' })
    await refused(ask(dev, draft), 'not_refreshable')
    const secret = await entry('Secret', 1, [], { noAi: true })
    await refused(ask(dev, secret), 'no_ai')
    const target = await entry('Target', 1)
    await entry('Proposal', 1, [], { status: 'draft', sourceKind: 'ai', supersedesId: target })
    await refused(ask(dev, target), 'proposal_pending')
    const outsider = await person('outsider')
    await expect(ask(outsider, target)).rejects.toMatchObject({ statusCode: 404 })
    // KNOWLEDGE_REFRESH_DAILY_MAX entries a day, counted with the schedule's.
    for (let i = 0; i < 10; i++) {
      const id = await ask(dev, await entry(`Fact ${i}`, 1))
      await deps.db.update(agentTasks).set({ state: 'accepted' }).where(eq(agentTasks.id, id))
    }
    await refused(ask(dev, await entry('One more', 1)), 'refresh_daily_limit')
    await deps.db.update(projects).set({ noAi: true }).where(eq(projects.id, projectId))
    await refused(ask(dev, target), 'no_ai')
  })
})

describe('runner minutes budget', () => {
  async function queued(): Promise<string> {
    const templateId = (await latestTemplate(deps.db, 'bug-fix'))!.id
    const [w] = await deps.db.insert(workItems).values({ projectId, templateId, title: 'Bug', ownerId: dev.id, currentStepKey: 'dev' }).returning()
    return createAgentTask(deps, dev, w!.id, { presetKey: 'explore', goal: 'Where is the report?' })
  }

  /** Spends exactly `minutes` of the project's runner time this month (an ended run). One clock read: minutes round up, so a 1 ms tick between start and end made 31 minutes 32. */
  async function spend(minutes: number): Promise<void> {
    const id = await queued()
    const now = new Date()
    const start = new Date(now.getTime() - minutes * 60_000)
    await deps.db.insert(agentRuns).values({ agentTaskId: id, runnerId: rc.runner.id, ownerId: dev.id, state: 'succeeded', startedAt: start, heartbeatAt: now, endedAt: now, leaseExpiresAt: now })
    await deps.db.update(agentTasks).set({ state: 'accepted' }).where(eq(agentTasks.id, id))
  }

  it('stops at 100% of the project budget: hidden from runners, claims refused, a running run stopped', async () => {
    await deps.db.update(projects).set({ runnerMinutesFollowDefault: false, runnerMinutesBudget: 30 }).where(eq(projects.id, projectId))
    const id = await queued()
    const { runId } = await claimAgentTask(deps, rc, id)
    await spend(30)
    await refused(agentHeartbeat(deps, rc, runId), 'budget_exceeded')
    expect((await deps.db.select().from(agentTasks).where(eq(agentTasks.id, id)))[0]).toMatchObject({ state: 'failed', reason: 'budget_exceeded' })
    const next = await queued()
    expect(await listAvailableTasks(deps, rc, { agent: { repos: KEYS } })).toEqual([])
    await refused(claimAgentTask(deps, rc, next), 'budget_exceeded')
    // The PM hears about it once.
    const notes = await deps.db.select().from(notifications).where(eq(notifications.personId, pm.id))
    expect(notes.map((n) => n.dedupeKey)).toEqual([expect.stringMatching(new RegExp(`^runner-minutes:${projectId}:\\d{4}-\\d{2}:exceeded:30$`))])
    // No limit: runs again; the scheduled refresh also waits for the budget.
    await deps.db.update(projects).set({ runnerMinutesFollowDefault: false, runnerMinutesBudget: null }).where(eq(projects.id, projectId))
    await expect(claimAgentTask(deps, rc, next)).resolves.toMatchObject({ runId: expect.any(String) })
  })

  it('a raised limit works at once: the running run goes on, waiting work is offered again, and the new limit warns again', async () => {
    const setDefault = (n: number) => deps.db.insert(departmentSettings).values({ id: 1, projectRunnerMinutes: n }).onConflictDoUpdate({ target: departmentSettings.id, set: { projectRunnerMinutes: n } })
    const warn = () => runWork(deps, { id: null, kind: 'system' }, async (ctx) => (await import('../src/agent-tasks/budget.js')).warnMinutes(ctx, projectId))
    const notes = async () => (await deps.db.select().from(notifications).where(eq(notifications.personId, pm.id))).map((n) => [n.dedupeKey!.split(':').slice(-2).join(':'), n.body, n.link])
    await setDefault(30)
    const running = await claimAgentTask(deps, rc, await queued())
    const waiting = await queued()
    await spend(31)
    await warn()
    await refused(claimAgentTask(deps, rc, waiting), 'budget_exceeded')
    expect(await listAvailableTasks(deps, rc, { agent: { repos: KEYS } })).toEqual([])
    await setDefault(35)
    await expect(agentHeartbeat(deps, rc, running.runId)).resolves.toMatchObject({ leaseExpiresAt: expect.any(String) })
    expect((await listAvailableTasks(deps, rc, { agent: { repos: KEYS } })).map((t) => t.taskId)).toContain(waiting)
    await expect(claimAgentTask(deps, rc, waiting)).resolves.toMatchObject({ runId: expect.any(String) })
    await warn()
    await warn()
    expect(await notes()).toEqual([
      ['exceeded:30', expect.stringMatching(/ใช้ไป 31 จาก 30 นาที .*ผู้ดูแลระบบเป็นผู้เพิ่มได้/), `/projects/${projectId}?tab=ai`],
      ['warning:35', expect.stringContaining('จาก 35 นาที'), `/projects/${projectId}?tab=ai`],
    ])
  })

  it("counts a running run's own minutes: one long run is stopped when it uses up the budget by itself", async () => {
    await deps.db.update(projects).set({ runnerMinutesFollowDefault: false, runnerMinutesBudget: 30 }).where(eq(projects.id, projectId))
    const { runId } = await claimAgentTask(deps, rc, await queued())
    const started = async (minutesAgo: number) =>
      deps.db.update(agentRuns).set({ startedAt: new Date(Date.now() - minutesAgo * 60_000), heartbeatAt: new Date() }).where(eq(agentRuns.id, runId))
    await started(20)
    await agentHeartbeat(deps, rc, runId)
    await started(31)
    await refused(agentHeartbeat(deps, rc, runId), 'budget_exceeded')
  })

  it("a used-up AI budget refuses the next run and lets the running one finish; the task's amount stops nothing", async () => {
    const running = await claimAgentTask(deps, rc, await queued())
    const next = await queued()
    await deps.db.update(projects).set({ aiBudgetUsd: '5.00' }).where(eq(projects.id, projectId))
    // Far more than the 1 USD the task was given.
    await deps.db.insert(aiCalls).values({ projectId, job: 'agent', ok: true, costUsd: '6.000000' })
    await expect(agentHeartbeat(deps, rc, running.runId)).resolves.toMatchObject({ leaseExpiresAt: expect.any(String) })
    await refused(claimAgentTask(deps, rc, next), 'budget_exceeded')
  })

  it('the department budget applies to every project; 80% warns admins', async () => {
    await deps.db.insert(departmentSettings).values({ id: 1, runnerMinutesBudget: 50 }).onConflictDoUpdate({ target: departmentSettings.id, set: { runnerMinutesBudget: 50 } })
    await spend(41)
    const id = await queued()
    const { runId } = await claimAgentTask(deps, rc, id)
    await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
      const { warnMinutes } = await import('../src/agent-tasks/budget.js')
      await warnMinutes(ctx, projectId)
    })
    const warned = await deps.db.select().from(notifications).where(eq(notifications.personId, admin.id))
    expect(warned.map((n) => n.dedupeKey)).toEqual([expect.stringMatching(/^dept-runner-minutes:\d{4}-\d{2}:warning:50$/)])
    await spend(10)
    await refused(agentHeartbeat(deps, rc, runId), 'budget_exceeded')
    await entry('Old', 200)
    expect(await scheduleKnowledgeRefresh(deps)).toBe(0)
  })
})

describe('agent web limits and search prices', () => {
  it('takes the per-run web limit atomically: parallel calls never pass it', async () => {
    const templateId = (await latestTemplate(deps.db, 'bug-fix'))!.id
    const [w] = await deps.db.insert(workItems).values({ projectId, templateId, title: 'Bug', ownerId: dev.id, currentStepKey: 'dev' }).returning()
    const id = await createAgentTask(deps, dev, w!.id, { presetKey: 'explore', goal: 'Where is the report?' })
    const { runId } = await claimAgentTask(deps, rc, id)
    const tries = await Promise.all(Array.from({ length: 25 }, () => reserveWeb(deps.db, runId, 'search')))
    expect(tries.filter(Boolean)).toHaveLength(AGENT_WEB_LIMITS.searches)
    const fetches = await Promise.all(Array.from({ length: 40 }, () => reserveWeb(deps.db, runId, 'fetch')))
    expect(fetches.filter(Boolean)).toHaveLength(AGENT_WEB_LIMITS.fetches)
    expect((await deps.db.select().from(agentRuns).where(eq(agentRuns.id, runId)))[0]).toMatchObject({ webSearches: 10, webFetches: 30 })
  })

  it('a search backend costs its list price unless the admin sets one', () => {
    expect(searchPrice({}, 'brave')).toBe(0.005)
    expect(searchPrice({}, 'tavily')).toBe(0.008)
    expect(searchPrice({}, 'searxng')).toBe(0)
    expect(searchPrice({ webSearchPriceUsd: 0.02 }, 'brave')).toBe(0.02)
    expect(searchPrice({ webSearchPriceUsd: 0 }, 'tavily')).toBe(0)
  })
})
