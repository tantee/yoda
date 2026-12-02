import { AGENT_WRITE_BRANCH, agentWriteBranch, type Me } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { builtIn } from '../src/agent-tasks/presets.js'
import { agentSubmit, claimAgentTask, sweepAgentTasks, getAgentContextPack, listAvailableAgentTasks } from '../src/agent-tasks/runs.js'
import { cancelAgentTask, createAgentTask, createProjectAgentTask, getAgentTask, insertAgentTask, listAgentTasks, runOnGateway } from '../src/agent-tasks/service.js'
import { approveWrite, declineWrite } from '../src/agent-tasks/write.js'
import { agentTasks, events, mergeRequests, notifications, people, projectMembers, projectRepos, projects, runners, workItems } from '../src/db/schema.js'
import { GitLabClient } from '../src/gitlab/client.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import type { RunnerCtx } from '../src/runners/claims.js'
import { openMergeRequest } from '../src/runners/merge-requests.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { runWork } from '../src/work/context.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { FakeGitLab, startFakeGitLab } from './fake-gitlab.js'
import { mockModels, resetDb, testDb, testDeps } from './helpers.js'
import { scriptedModel } from './ai-mocks.js'
import { AiGateway } from '../src/ai/gateway.js'
import { runLightAgentTask } from '../src/agent-tasks/light.js'
import { knowledgeEntries } from '../src/db/schema.js'
import { auth, login, type Who, makeApp } from './support.js'

const GL_PROJECT = 42

let fake: FakeGitLab
let deps: AppDeps
let jobs: InlineJobQueue
let dev: Me
let pm: Me
let qc: Me
let projectId: string
let itemId: string
let repoId: string
let otherRepoId: string

async function person(username: string): Promise<Me> {
  const db = await testDb()
  const [p] = await db.insert(people).values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true }).returning()
  return meFromPerson(p!)
}

async function runner(who: Me, over: { capabilities?: string[]; version?: string | null } = {}): Promise<RunnerCtx> {
  const { hash, prefix } = newRunnerToken()
  const [r] = await deps.db
    .insert(runners)
    .values({
      name: `${who.username}-runner-${prefix}`,
      kind: 'server',
      ownerId: who.id,
      accountType: 'api-key',
      capabilities: over.capabilities ?? ['agent', 'agent-write'],
      version: over.version === undefined ? '1.27.0' : over.version,
      mode: 'unattended',
      maxConcurrent: 4,
      tokenHash: hash,
      tokenPrefix: prefix,
      createdBy: who.id,
    })
    .returning()
  return { runner: r!, owner: who }
}

const allowWrite = (ids: string[]) => deps.db.update(projects).set({ agentWriteRepoIds: ids }).where(eq(projects.id, projectId))
const row = async (id: string) => (await deps.db.select().from(agentTasks).where(eq(agentTasks.id, id)))[0]!
const eventsOf = async (type: string) => deps.db.select().from(events).where(eq(events.type, type))
const writeTask = (who: Me, over: Record<string, unknown> = {}) =>
  createAgentTask(deps, who, itemId, { presetKey: 'tests', goal: 'Write tests for the lab report parser', writeRepoId: repoId, ...over })

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  fake = await startFakeGitLab()
  fake.addProject('lab/report', GL_PROJECT)
  jobs = new InlineJobQueue({
    onError: (err, name, id) => console.warn(`test job ${name} ${id} failed`, err),
    ignore: ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-reconcile', 'agent-light-run', 'notify-deliver'],
  })
  deps = await testDeps({ jobs, gitlab: new GitLabClient({ baseUrl: fake.url, policy: { allowLoopback: true }, token: 'fake-test-token', retryBaseMs: 1 }) })
  dev = await person('dev')
  pm = await person('pm')
  qc = await person('qc')
  const [p] = await db.insert(projects).values({ name: 'Lab', autonomy: 'propose' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values([
    { projectId, personId: dev.id, roles: ['DEV'] },
    { projectId, personId: pm.id, roles: ['PM'] },
    { projectId, personId: qc.id, roles: ['QC'] },
  ])
  const templateId = (await latestTemplate(db, 'bug-fix'))!.id
  const [w] = await db
    .insert(workItems)
    .values({ projectId, templateId, title: 'Lab report parser', ownerId: dev.id, currentStepKey: 'dev' })
    .returning()
  itemId = w!.id
  const [repo] = await db
    .insert(projectRepos)
    .values({ projectId, externalId: GL_PROJECT, pathWithNamespace: 'lab/report', webUrl: `${fake.url}/lab/report`, defaultBranch: 'main' })
    .returning()
  repoId = repo!.id
  const [other] = await db
    .insert(projectRepos)
    .values({ projectId, externalId: 43, pathWithNamespace: 'lab/other', webUrl: `${fake.url}/lab/other`, defaultBranch: 'main' })
    .returning()
  otherRepoId = other!.id
})

afterEach(async () => {
  await jobs.drain()
  await fake.stop()
})

describe('write branch names', () => {
  it('yoda/agent-<8 hex>-<slug>, from the goal\'s ASCII words or the preset key', () => {
    const id = '0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0'
    expect(agentWriteBranch(id, 'Write tests for LabReportService!', 'tests')).toBe('yoda/agent-0f1e2d3c-write-tests-for-labreportservice')
    expect(agentWriteBranch(id, 'เขียนชุดทดสอบให้รายงานผลแล็บ', 'tests')).toBe('yoda/agent-0f1e2d3c-tests')
    for (const b of [agentWriteBranch(id, 'x'.repeat(200), 'tests'), agentWriteBranch(id, '---', 'tests')]) expect(b).toMatch(AGENT_WRITE_BRANCH)
  })
})

describe('starting a write task (§6.1, D4)', () => {
  it('only on a repo the project lets agent tasks write; none by default', async () => {
    await expect(writeTask(dev)).rejects.toMatchObject({ statusCode: 409, body: { reason: 'repo_write_not_allowed' } })
    await allowWrite([repoId])
    await expect(writeTask(dev, { writeRepoId: otherRepoId })).rejects.toMatchObject({ body: { reason: 'repo_write_not_allowed' } })
    await expect(writeTask(dev, { writeRepoId: undefined })).rejects.toMatchObject({ statusCode: 422, body: { reason: 'write_repo_required' } })
    await expect(createAgentTask(deps, dev, itemId, { presetKey: 'explore', goal: 'How does it work?', writeRepoId: repoId })).rejects.toMatchObject({
      statusCode: 422,
      body: { reason: 'write_not_offered' },
    })
  })

  it('a DEV or PM grants it by starting it: queued at once, the write repo first, both events recorded', async () => {
    await allowWrite([repoId])
    const id = await writeTask(dev, { repoIds: [otherRepoId] })
    const r = await row(id)
    expect(r).toMatchObject({ state: 'queued', route: 'runner', writeRepoId: repoId, writeApprovedBy: dev.id, exec: true, outputs: ['report', 'merge_request'] })
    expect(r.repoIds).toEqual([repoId, otherRepoId])
    expect(r.writeBranch).toMatch(new RegExp(`^yoda/agent-${id.replace(/-/g, '').slice(0, 8)}-write-tests-for-the-lab-report-parser$`))
    const view = await getAgentTask(deps.db, dev, id)
    expect(view.write).toMatchObject({ repoId, path: 'lab/report', branch: r.writeBranch, approvedByName: 'dev' })
    expect((await eventsOf('agent_task.write_requested'))[0]?.payload).toMatchObject({ agentTaskId: id, repoId, needsApproval: false })
    expect((await eventsOf('agent_task.write_approved'))[0]?.payload).toMatchObject({ agentTaskId: id, byStarter: true })
    // A write task never runs on the gateway.
    await expect(runOnGateway(deps, dev, id)).rejects.toMatchObject({ body: { reason: 'not_reroutable' } })
  })

  it('anyone else waits for a DEV or PM to approve: notified, approve queues it, decline ends it', async () => {
    await allowWrite([repoId])
    const id = await writeTask(qc)
    expect(await row(id)).toMatchObject({ state: 'approval', writeApprovedBy: null })
    expect((await getAgentTask(deps.db, qc, id)).write?.approvedByName).toBeNull()
    expect((await eventsOf('agent_task.write_requested'))[0]?.payload).toMatchObject({ needsApproval: true })
    const notes = await deps.db.select().from(notifications).where(eq(notifications.kind, 'proposal_pending'))
    expect(notes.map((n) => n.personId).sort()).toEqual([dev.id, pm.id].sort())
    expect((await listAgentTasks(deps.db, qc, itemId)).canGrantWrite).toBe(false)
    expect((await listAgentTasks(deps.db, pm, itemId)).canGrantWrite).toBe(true)

    await expect(approveWrite(deps, qc, id)).rejects.toMatchObject({ statusCode: 403 })
    // Not listed to any runner while it waits.
    const rc = await runner(dev)
    expect(await listAvailableAgentTasks(deps, rc, ['lab/report', 'lab/other'], false, [], true)).toEqual([])
    await approveWrite(deps, pm, id)
    expect(await row(id)).toMatchObject({ state: 'queued', writeApprovedBy: pm.id })
    expect((await eventsOf('agent_task.write_approved')).at(-1)?.actorId).toBe(pm.id)
    await expect(approveWrite(deps, pm, id)).rejects.toMatchObject({ body: { reason: 'not_awaiting_approval' } })

    const other = await writeTask(qc)
    await declineWrite(deps, dev, other)
    expect(await row(other)).toMatchObject({ state: 'declined', reason: 'write_declined' })
    expect(await eventsOf('agent_task.write_declined')).toHaveLength(1)
    // The person who asked may withdraw it while it waits.
    const third = await writeTask(qc)
    await cancelAgentTask(deps, qc, third)
    expect((await row(third)).state).toBe('cancelled')
  })

  it('approval is refused once the PM takes the repo off the list', async () => {
    await allowWrite([repoId])
    const id = await writeTask(qc)
    await allowWrite([])
    await expect(approveWrite(deps, pm, id)).rejects.toMatchObject({ body: { reason: 'repo_write_not_allowed' } })
  })

  it('a write nobody approves expires after 7 days (not_approved)', async () => {
    await allowWrite([repoId])
    const id = await writeTask(qc)
    await deps.db.update(agentTasks).set({ createdAt: new Date((deps.now?.() ?? new Date()).getTime() - 8 * 86_400_000) }).where(eq(agentTasks.id, id))
    await sweepAgentTasks(deps)
    expect(await row(id)).toMatchObject({ state: 'expired', reason: 'not_approved' })
  })

  it('never from the secretary, a workflow step or a schedule; a project task only from a DEV or PM', async () => {
    await allowWrite([repoId])
    expect(builtIn('tests').startableBy).toEqual(['staff'])
    for (const origin of ['secretary', 'workflow', 'schedule'] as const) {
      await expect(
        runWork(deps, { id: null, kind: 'system' }, (ctx) =>
          insertAgentTask(ctx, {
            projectId,
            workItemId: itemId,
            taskId: null,
            preset: builtIn('tests'),
            goal: 'Write tests',
            repoIds: [repoId],
            createdBy: origin === 'secretary' ? dev.id : null,
            origin,
            writeRepoId: repoId,
            writeGrantedBy: dev.id,
          }),
        ),
      ).rejects.toMatchObject({ body: { reason: 'write_needs_person' } })
    }
    await expect(createProjectAgentTask(deps, qc, projectId, { presetKey: 'tests', goal: 'Write tests', writeRepoId: repoId })).rejects.toMatchObject({
      body: { reason: 'approval_needs_work_item' },
    })
    const id = await createProjectAgentTask(deps, pm, projectId, { presetKey: 'tests', goal: 'Write tests', writeRepoId: repoId })
    expect((await row(id)).state).toBe('queued')
  })
})

describe('runners and core enforcement', () => {
  it('listed and claimed only by an agent-write runner (1.27+) of a DEV or PM that works write tasks, while the repo stays allowed', async () => {
    await allowWrite([repoId])
    const id = await writeTask(dev)
    const keys = ['lab/report', 'lab/other']
    const plain = await runner(dev, { capabilities: ['agent'] })
    const old = await runner(dev, { version: '1.26.0' })
    const good = await runner(dev)
    expect(await listAvailableAgentTasks(deps, plain, keys, false, [], true)).toEqual([])
    expect(await listAvailableAgentTasks(deps, old, keys, false, [], true)).toEqual([])
    expect(await listAvailableAgentTasks(deps, good, keys, false, [], false)).toEqual([])
    expect((await listAvailableAgentTasks(deps, good, keys, false, [], true)).map((t) => t.taskId)).toEqual([id])
    await expect(claimAgentTask(deps, plain, id)).rejects.toMatchObject({ body: { reason: 'task_unavailable' } })
    await expect(claimAgentTask(deps, old, id)).rejects.toMatchObject({ body: { reason: 'task_unavailable' } })
    await allowWrite([])
    expect(await listAvailableAgentTasks(deps, good, keys, false, [], true)).toEqual([])
    await expect(claimAgentTask(deps, good, id)).rejects.toMatchObject({ body: { reason: 'repo_write_not_allowed' } })
    await allowWrite([repoId])
    // The runner pushes with its owner's credentials: a runner of someone who is not a DEV or PM of the project never
    // gets the task.
    const qcRunner = await runner(qc)
    expect(await listAvailableAgentTasks(deps, qcRunner, keys, false, [], true)).toEqual([])
    await expect(claimAgentTask(deps, qcRunner, id)).rejects.toMatchObject({ body: { reason: 'owner_cannot_write' } })
    const { runId } = await claimAgentTask(deps, good, id)
    const pack = await getAgentContextPack(deps, good, runId)
    expect(pack.agent.write).toEqual({ repoId, path: 'lab/report', branch: (await row(id)).writeBranch })
    expect(pack.text).toContain('you may change files in lab/report only')
  })

  it('open_merge_request: a write run opens one MR on its own branch, recorded on the task, not as a work item MR', async () => {
    await allowWrite([repoId])
    const id = await writeTask(dev)
    const rc = await runner(dev)
    const { runId } = await claimAgentTask(deps, rc, id)
    const branch = (await row(id)).writeBranch!
    const commit = 'a'.repeat(40)
    // The push is recorded before the MR is asked for: an MR the code host refuses leaves the push visible.
    await expect(openMergeRequest(deps, rc, { runId, repoId, sourceBranch: branch, commit, title: 'Tests', description: 'x' })).rejects.toMatchObject({ statusCode: 422 })
    expect((await eventsOf('agent_task.pushed')).map((e) => e.payload)).toEqual([
      expect.objectContaining({ runId, repoId, path: 'lab/report', branch, commit, runnerId: rc.runner.id }),
    ])
    expect(await eventsOf('agent_task.merge_request')).toEqual([])
    fake.pushBranch(GL_PROJECT, branch)
    await expect(openMergeRequest(deps, rc, { runId, repoId, sourceBranch: 'yoda/agent-00000000-other', title: 'Tests', description: 'x' })).rejects.toMatchObject({
      statusCode: 422,
    })
    await expect(openMergeRequest(deps, rc, { runId, repoId: otherRepoId, sourceBranch: branch, title: 'Tests', description: 'x' })).rejects.toMatchObject({
      body: { reason: 'read_only_task' },
    })
    const out = await openMergeRequest(deps, rc, { runId, repoId, sourceBranch: branch, commit, title: 'Add parser tests', description: 'Fixes #3' })
    const [mr] = fake.mergeRequests.get(GL_PROJECT)!
    expect(mr).toMatchObject({ source_branch: branch, target_branch: 'main', title: 'Add parser tests' })
    expect(mr!.description).toContain('Refs #3')
    expect(mr!.description).toContain('Yoda never merges it')
    expect(out).toEqual({ mrIid: mr!.iid, url: mr!.web_url })
    expect(await openMergeRequest(deps, rc, { runId, repoId, sourceBranch: branch, title: 'Add parser tests', description: 'Fixes #3' })).toEqual(out)
    expect(fake.mergeRequests.get(GL_PROJECT)).toHaveLength(1)
    expect(await deps.db.select().from(mergeRequests)).toEqual([])
    expect((await row(id)).mergeRequest).toMatchObject({ repoId, iid: mr!.iid, url: mr!.web_url, branch })
    expect(await eventsOf('agent_task.merge_request')).toHaveLength(1)
    // One push event per attempt that reached the code host; the repeat call (MR already open) adds none.
    expect(await eventsOf('agent_task.pushed')).toHaveLength(2)
    const refused = await eventsOf('agent_task.write_refused')
    expect(refused.map((e) => e.reason).sort()).toEqual(['invalid_branch', 'read_only_task'])

    await agentSubmit(deps, rc, { runId, text: 'Added tests.\n<!--yoda-result {"summary":"Added 6 tests","confidence":"high"}-->', branch })
    const view = await getAgentTask(deps.db, dev, id)
    expect(view.state).toBe('submitted')
    expect(view.mergeRequest?.url).toBe(mr!.web_url)
  })

  it('a read-only run: open_merge_request is refused and logged; reporting a pushed branch fails the task and is logged', async () => {
    const id = await createAgentTask(deps, dev, itemId, { presetKey: 'explore', goal: 'How does the parser work?' })
    const rc = await runner(dev)
    const { runId } = await claimAgentTask(deps, rc, id)
    await expect(openMergeRequest(deps, rc, { runId, repoId, sourceBranch: 'yoda/agent-00000000-x', title: 'T', description: 'x' })).rejects.toMatchObject({
      statusCode: 409,
      body: { reason: 'read_only_task' },
    })
    expect(fake.mergeRequests.get(GL_PROJECT) ?? []).toHaveLength(0)
    await expect(agentSubmit(deps, rc, { runId, text: 'Done.', branch: 'yoda/agent-00000000-x' })).rejects.toMatchObject({ body: { reason: 'read_only_task' } })
    expect(await row(id)).toMatchObject({ state: 'failed', reason: 'push_refused' })
    const refused = await deps.db.select().from(events).where(and(eq(events.type, 'agent_task.write_refused')))
    expect(refused.map((e) => (e.payload as { what: string }).what).sort()).toEqual(['merge_request', 'pushed_branch'])
  })

  it('a write task that reports a branch other than its own fails too', async () => {
    await allowWrite([repoId])
    const id = await writeTask(dev)
    const rc = await runner(dev)
    const { runId } = await claimAgentTask(deps, rc, id)
    await expect(agentSubmit(deps, rc, { runId, text: 'Done.', branch: 'yoda/agent-00000000-elsewhere' })).rejects.toMatchObject({ body: { reason: 'read_only_task' } })
    expect((await row(id)).state).toBe('failed')
  })
})

describe('project policy', () => {
  it('the PM sets the repos agent tasks may write (linked ones only), recorded; unlinking a repo drops it', async () => {
    const app = await makeApp({ storage: deps.storage })
    try {
      const pmTok = await login(app, 'pm', { staff: true })
      const qcTok = await login(app, 'qc', { staff: true })
      const patch = (tok: Who, ids: string[]) => app.inject({ method: 'PATCH', url: `/projects/${projectId}`, headers: auth(tok), payload: { agentWriteRepoIds: ids } })
      expect((await patch(qcTok, [repoId])).statusCode).toBe(403)
      expect((await patch(pmTok, ['00000000-0000-4000-8000-000000000000'])).json()).toMatchObject({ reason: 'repo_not_linked' })
      const ok = await patch(pmTok, [repoId])
      expect(ok.statusCode).toBe(200)
      expect(ok.json().agentWriteRepoIds).toEqual([repoId])
      await patch(pmTok, [repoId])
      const changed = await eventsOf('project.agent_write_changed')
      expect(changed).toHaveLength(1)
      expect(changed[0]?.payload).toMatchObject({ added: [repoId], removed: [] })
      const res = await app.inject({ method: 'DELETE', url: `/projects/${projectId}/repos/${repoId}`, headers: auth(pmTok) })
      expect(res.statusCode).toBe(204)
      expect((await deps.db.select().from(projects).where(eq(projects.id, projectId)))[0]?.agentWriteRepoIds).toEqual([])
      // Unlinking took the repo off the write list: recorded as a policy change too.
      const after = await eventsOf('project.agent_write_changed')
      expect(after).toHaveLength(2)
      expect(after.find((e) => (e.payload as { unlinked?: boolean }).unlinked)?.payload).toMatchObject({ repoIds: [], added: [], removed: [repoId] })
    } finally {
      await app.close()
    }
  })

  it('routes: approve and decline a write', async () => {
    await allowWrite([repoId])
    const id = await writeTask(qc)
    const app = await makeApp({ storage: deps.storage })
    try {
      const qcTok = await login(app, 'qc', { staff: true })
      const devTok = await login(app, 'dev', { staff: true })
      expect((await app.inject({ method: 'POST', url: `/agent-tasks/${id}/approve-write`, headers: auth(qcTok) })).statusCode).toBe(403)
      const res = await app.inject({ method: 'POST', url: `/agent-tasks/${id}/approve-write`, headers: auth(devTok) })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toMatchObject({ state: 'queued', write: { approvedByName: 'dev' } })
      expect((await app.inject({ method: 'POST', url: `/agent-tasks/${id}/decline-write`, headers: auth(devTok) })).json()).toMatchObject({ reason: 'not_awaiting_approval' })
    } finally {
      await app.close()
    }
  })
})

describe('Research preset', () => {
  it('runs on the gateway and hands back knowledge', async () => {
    const id = await createAgentTask(deps, qc, itemId, { presetKey: 'research', goal: 'What does HL7 v2 ORU^R01 carry?' })
    expect(await row(id)).toMatchObject({ route: 'gateway', outputs: ['report', 'knowledge'], web: true, repoIds: [] })
    // A model that proposes one entry, then answers.
    const model = scriptedModel('claude-opus-5-5', [
      { toolCalls: [{ name: 'write_knowledge', input: { type: 'fact', title: 'ORU^R01 carries results', body: 'OBX segments hold the values.', sources: [{ url: 'https://example.org/hl7' }] } }] },
      { text: 'ORU^R01 carries observation results.\n<!--yoda-result {"summary":"ORU^R01 carries results","confidence":"medium"}-->' },
    ])
    const light = { ...deps, ai: new AiGateway({ db: deps.db, bus: deps.bus, models: mockModels({ draft: model }), config: deps.config }) }
    await light.db.update(projects).set({ webEnabled: false }).where(eq(projects.id, projectId))
    await runLightAgentTask(light, id)
    expect(await row(id)).toMatchObject({ state: 'submitted' })
    const [entry] = await deps.db.select().from(knowledgeEntries).where(eq(knowledgeEntries.sourceRef, id))
    expect(entry).toMatchObject({ status: 'draft', sourceKind: 'ai', workItemId: itemId, title: 'ORU^R01 carries results' })
  })
})
