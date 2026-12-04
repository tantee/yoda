import type { Me, RunTests } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { agentRuns, attachments, events, mergeRequests, people, projectMembers, projectRepos, projects, runners, tasks, workItemRepos, workItems } from '../src/db/schema.js'
import { runMrEffect } from '../src/gitlab/effects.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { claimTask, listAvailableTasks, type RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { attachTaskRunFile } from '../src/runners/run-files.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { getContextPack, submitResult } from '../src/runners/work.js'
import { runWork } from '../src/work/context.js'
import { overrideFailingTests } from '../src/work/engine.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDb, testDeps } from './helpers.js'

// Large projects D12 (a runner's failing checks wait for a person) and D13 (evidence), core side.

type TaskRow = typeof tasks.$inferSelect

let deps: AppDeps
let dev: Me
let qc: Me
let pm: Me
let projectId: string
let itemId: string
let repoId: string
let implement: TaskRow
let rc: RunnerCtx

async function person(username: string): Promise<Me> {
  const [p] = await (await testDb())
    .insert(people)
    .values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true })
    .returning()
  return meFromPerson(p!)
}

const failing: RunTests = {
  status: 'failing',
  profile: 'repo',
  checks: [{ name: 'test', command: 'pnpm test', ok: false, output: '1 failed: books on a holiday' }],
  retries: 2,
  evidence: ['runner-checks.txt'],
}
const passing: RunTests = { ...failing, status: 'passing', checks: [{ name: 'test', command: 'pnpm test', ok: true, output: '12 passed' }], retries: 0 }

const taskRow = async (id: string) => (await (await testDb()).select().from(tasks).where(eq(tasks.id, id)))[0]!
const claim = async () => (await claimTask(deps, rc, implement.id)).run.id

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  deps = await testDeps()
  dev = await person('dev')
  qc = await person('qc')
  pm = await person('pm')
  const [p] = await db.insert(projects).values({ name: 'Lab', autonomy: 'auto-assign' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values([
    { projectId, personId: dev.id, roles: ['DEV'] },
    { projectId, personId: qc.id, roles: ['QC'] },
    { projectId, personId: pm.id, roles: ['PM'] },
  ])
  const templateId = (await latestTemplate(db, 'bug-fix'))!.id
  const [w] = await db.insert(workItems).values({ projectId, templateId, title: 'Fix the booking date', ownerId: dev.id, currentStepKey: 'dev' }).returning()
  itemId = w!.id
  ;[implement] = await db
    .insert(tasks)
    .values({ workItemId: itemId, projectId, stepKey: 'dev', attempt: 1, type: 'ai', role: 'DEV', executor: 'ai', state: 'open', templateTaskKey: 'implement' })
    .returning() as [TaskRow]
  const [repo] = await db
    .insert(projectRepos)
    .values({ projectId, externalId: 42, pathWithNamespace: 'lab/booking', webUrl: 'https://gitlab.example/lab/booking', defaultBranch: 'main', devProfile: { test: 'pnpm test', ui: ['apps/web/**'] } })
    .returning()
  repoId = repo!.id
  await db.insert(workItemRepos).values({ workItemId: itemId, repoId })
  const { hash, prefix } = newRunnerToken()
  const [r] = await db
    .insert(runners)
    .values({ name: 'r', kind: 'server', ownerId: dev.id, accountType: 'api-key', capabilities: ['code-change'], mode: 'unattended', tokenHash: hash, tokenPrefix: prefix, createdBy: dev.id })
    .returning()
  rc = { runner: r!, owner: dev }
})

afterEach(async () => {
  await (deps.jobs as InlineJobQueue).drain()
})

describe('failing checks (D12)', () => {
  it('the context pack carries the repo\'s dev profile from the settings', async () => {
    const runId = await claim()
    const pack = await getContextPack(deps, rc, runId)
    expect(pack.code.repos[0]!.devProfile).toEqual({ test: 'pnpm test', ui: ['apps/web/**'] })
  })

  it('a failing result is not accepted: the task waits for people and is not offered to runners again', async () => {
    const runId = await claim()
    const out = await submitResult(deps, rc, { runId, text: 'Fixed the date; one test still fails', tests: failing })
    expect(out).toEqual({ outcome: 'needs_person' })
    expect(await taskRow(implement.id)).toMatchObject({ state: 'open', executor: 'ai', assigneeId: null })
    const db = await testDb()
    const [failed] = await db.select().from(events).where(and(eq(events.taskId, implement.id), eq(events.type, 'ai.failed')))
    expect(failed).toMatchObject({ reason: 'tests_failing', payload: expect.objectContaining({ runId, tests: failing }) })
    const [run] = await db.select().from(agentRuns).where(eq(agentRuns.id, runId))
    expect(run!.state).toBe('succeeded')
    expect((await listAvailableTasks(deps, rc, {})).map((t) => t.taskId)).not.toContain(implement.id)
  })

  it('a passing result is accepted with its tests on the result', async () => {
    const runId = await claim()
    expect(await submitResult(deps, rc, { runId, text: 'Fixed', tests: passing })).toEqual({ outcome: 'accepted' })
    expect((await taskRow(implement.id)).result).toMatchObject({ text: 'Fixed', tests: passing })
  })

  it('a DEV or PM may accept it anyway with a reason; others may not; only while the tests failed', async () => {
    const runId = await claim()
    const override = (me: Me, reason = 'The failing test is flaky on CI; checked by hand') =>
      runWork(deps, { id: me.id, kind: 'person' }, (ctx) => overrideFailingTests(ctx, me, implement.id, reason))
    // Nothing failed yet.
    await expect(override(dev)).rejects.toMatchObject({ statusCode: 409 })
    await submitResult(deps, rc, { runId, text: 'Fixed the date', tests: failing })
    await expect(override(qc)).rejects.toMatchObject({ statusCode: 403 })
    await override(dev)
    const t = await taskRow(implement.id)
    expect(t.state).toBe('accepted')
    expect(t.result).toMatchObject({ tests: failing })
    expect(t.result!.text).toContain('The failing test is flaky on CI')
    const db = await testDb()
    const [ev] = await db.select().from(events).where(and(eq(events.taskId, implement.id), eq(events.type, 'task.tests_overridden')))
    expect(ev).toMatchObject({ actorId: dev.id, reason: 'The failing test is flaky on CI; checked by hand', payload: expect.objectContaining({ runId }) })
    const [accepted] = await db.select().from(events).where(and(eq(events.taskId, implement.id), eq(events.type, 'task.accepted')))
    expect(accepted!.reason).toBe('tests_overridden')
  })
})

describe('evidence (D13)', () => {
  it('a run attaches screenshots and logs as evidence; other types are refused; evidence stays after the run', async () => {
    const runId = await claim()
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64')
    const { attachmentId } = await attachTaskRunFile(deps, rc, { runId, fileName: 'ac1-booking.png', contentBase64: png, evidence: true })
    await attachTaskRunFile(deps, rc, { runId, fileName: 'runner-checks.txt', content: 'PASS test', evidence: true })
    await expect(attachTaskRunFile(deps, rc, { runId, fileName: 'tool.exe', content: 'MZ', evidence: true })).rejects.toMatchObject({ statusCode: 409 })
    // Without `evidence`, a step without a template still refuses files.
    await expect(attachTaskRunFile(deps, rc, { runId, fileName: 'a.md', content: '# x' })).rejects.toMatchObject({ statusCode: 409 })
    await submitResult(deps, rc, { runId, text: 'Fixed', tests: { ...failing } })
    const db = await testDb()
    const rows = await db.select().from(attachments).where(eq(attachments.taskId, implement.id))
    expect(rows.map((r) => [r.fileName, r.role, r.contentType]).sort()).toEqual([
      ['ac1-booking.png', 'evidence', 'image/png'],
      ['runner-checks.txt', 'evidence', 'text/plain'],
    ])
    expect(rows.find((r) => r.id === attachmentId)!.runId).toBe(runId)
  })
})

describe('draft merge requests (D12)', () => {
  async function mr(draft: boolean): Promise<string> {
    const [row] = await (await testDb())
      .insert(mergeRequests)
      .values({ repoId, mrIid: draft ? 5 : 6, workItemId: itemId, title: 'Fix', url: 'https://gitlab.example/lab/booking/-/merge_requests/5', state: 'opened', sourceBranch: 'yoda/abcd1234-fix', draft })
      .returning()
    return row!.id
  }

  it('an opened draft does not accept the code task; a ready one does', async () => {
    await runMrEffect(deps, { id: await mr(true) })
    expect((await taskRow(implement.id)).state).toBe('open')
    await runMrEffect(deps, { id: await mr(false) })
    expect((await taskRow(implement.id)).state).toBe('accepted')
  })
})
