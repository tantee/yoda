import type { Me, RunTests } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import {
  agentRuns,
  attachments,
  defectReports,
  events,
  mergeRequests,
  people,
  projectAppUrls,
  projectMembers,
  projectRepos,
  projects,
  projectTestEnvironments,
  runnerSettings,
  runners,
  tasks,
  workItemRepos,
  workItems,
} from '../src/db/schema.js'
import { runMrEffect } from '../src/gitlab/effects.js'
import { listProjectRepos } from '../src/gitlab/repos.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { claimTask, listAvailableTasks, type RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { attachTaskRunFile } from '../src/runners/run-files.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { getContextPack, submitResult } from '../src/runners/work.js'
import { runWork } from '../src/work/context.js'
import { overrideFailingTests } from '../src/work/engine.js'
import { getTask, getTodo, getWorkItemDetail } from '../src/work/queries.js'
import { checkEvidenceUrl } from '../src/test-env/service.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDb, testDeps } from './helpers.js'

// Large projects D12 (a runner's failing checks wait for a person) and D13 (evidence), core side.

type TaskRow = typeof tasks.$inferSelect

let deps: AppDeps
let dev: Me
let dev2: Me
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
  dev2 = await person('dev2')
  qc = await person('qc')
  pm = await person('pm')
  const [p] = await db.insert(projects).values({ name: 'Lab', autonomy: 'auto-assign' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values([
    { projectId, personId: dev.id, roles: ['DEV'] },
    { projectId, personId: dev2.id, roles: ['DEV'] },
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
  it('the context pack carries the repo\'s dev profile, the admin\'s sandbox choice and the preview host', async () => {
    const runId = await claim()
    const pack = await getContextPack(deps, rc, runId)
    expect(pack.code.repos[0]!.devProfile).toEqual({ test: 'pnpm test', ui: ['apps/web/**'] })
    expect(pack.code.checks).toEqual({ allowUnsandboxed: false, previewHosts: [] })
    const db = await testDb()
    await db.insert(runnerSettings).values({ id: 1, allowUnsandboxedChecks: true }).onConflictDoUpdate({ target: runnerSettings.id, set: { allowUnsandboxedChecks: true } })
    await db.insert(projectTestEnvironments).values({ projectId, url: 'https://booking-test.example.test/app' })
    expect((await getContextPack(deps, rc, runId)).code.checks).toEqual({ allowUnsandboxed: true, previewHosts: ['booking-test.example.test'] })
  })

  it('F1: a profile stored before 1.85.0 (Thai text, a tab, aligned spaces) never fails the pack; those commands are left out and named', async () => {
    const db = await testDb()
    const old = { install: 'pnpm i', test: 'pnpm test -- -t "\u0e17\u0e14\u0e2a\u0e2d\u0e1a"', lint: 'eslint\t.', typecheck: 'tsc     --noEmit', ui: ['apps/web/**'] }
    await db.update(projectRepos).set({ devProfile: old }).where(eq(projectRepos.id, repoId))
    const runId = await claim()
    const pack = await getContextPack(deps, rc, runId)
    expect(pack.code.repos[0]!.devProfile).toEqual({ install: 'pnpm i', ui: ['apps/web/**'] })
    const [repo] = await listProjectRepos(db, projectId)
    expect(repo!.devProfile).toEqual(old)
    expect(repo!.devProfileNeedsFix).toEqual([
      { command: 'test', problem: 'not_plain_ascii' },
      { command: 'lint', problem: 'not_plain_ascii' },
      { command: 'typecheck', problem: 'long_space_run' },
    ])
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

  it('an independent DEV or PM may accept it anyway with a reason; others may not; only while the tests failed', async () => {
    const runId = await claim()
    const override = (me: Me, reason = 'The failing test is flaky on CI; checked by hand') =>
      runWork(deps, { id: me.id, kind: 'person' }, (ctx) => overrideFailingTests(ctx, me, implement.id, reason))
    // Nothing failed yet.
    await expect(override(dev2)).rejects.toMatchObject({ statusCode: 409 })
    await submitResult(deps, rc, { runId, text: 'Fixed the date', tests: failing })
    await expect(override(qc)).rejects.toMatchObject({ statusCode: 403 })
    // Not the person the run worked for (the runner's owner, also the item's owner here).
    await expect(override(dev)).rejects.toMatchObject({ statusCode: 403, body: { reason: 'override_not_independent' } })
    // Nor the item's requester or creator, even as PM.
    await (await testDb()).update(workItems).set({ requesterId: pm.id }).where(eq(workItems.id, itemId))
    await expect(override(pm)).rejects.toMatchObject({ statusCode: 403, body: { reason: 'override_not_independent' } })
    await override(dev2)
    const t = await taskRow(implement.id)
    expect(t.state).toBe('accepted')
    expect(t.result).toMatchObject({ tests: failing })
    expect(t.result!.text).toContain('The failing test is flaky on CI')
    const db = await testDb()
    const [ev] = await db.select().from(events).where(and(eq(events.taskId, implement.id), eq(events.type, 'task.tests_overridden')))
    expect(ev).toMatchObject({ actorId: dev2.id, reason: 'The failing test is flaky on CI; checked by hand', payload: expect.objectContaining({ runId }) })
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

  it('evidence of a phase of a sensitive defect is kept from AI (1.53.0)', async () => {
    const runId = await claim()
    const db = await testDb()
    const templateId = (await latestTemplate(db, 'bug-fix'))!.id
    const [parent] = await db.insert(workItems).values({ projectId, templateId, title: 'Parent', ownerId: dev.id, currentStepKey: 'dev' }).returning()
    await db.update(workItems).set({ parentId: parent!.id }).where(eq(workItems.id, itemId))
    await db.insert(defectReports).values({ workItemId: parent!.id, kind: 'defect', severity: 'major', steps: [], pageUrl: 'https://app.example.org/', backendBuilds: [], client: {} as never, capturedAt: new Date(), reportedBy: dev.id, sensitive: true })
    const { attachmentId } = await attachTaskRunFile(deps, rc, { runId, fileName: 'runner-checks.txt', content: 'PASS test', evidence: true })
    const [row] = await db.select({ noAi: attachments.noAi }).from(attachments).where(eq(attachments.id, attachmentId))
    expect(row!.noAi).toBe(true)
  })

  // Before 1.50.1 a code task whose run attached evidence could not be opened (GET /tasks/:id answered 400 `validation`):
  // the evidence rows' `role: evidence` was missing from the Attachment schema. The review task that takes the code
  // task as its input carries the same files and failed too.
  it('the task with evidence, and the review task taking it as input, still load', async () => {
    const runId = await claim()
    await attachTaskRunFile(deps, rc, { runId, fileName: 'runner-checks.txt', content: 'PASS test', evidence: true })
    await attachTaskRunFile(deps, rc, { runId, fileName: 'ac1.png', contentBase64: Buffer.from([0x89, 0x50]).toString('base64'), evidence: true })
    expect(await submitResult(deps, rc, { runId, text: 'Fixed', tests: passing })).toEqual({ outcome: 'accepted' })
    const db = await testDb()
    const task = await getTask(db, pm, implement.id)
    expect(task.state).toBe('accepted')
    expect(task.attachments.map((a) => [a.fileName, a.role]).sort()).toEqual([
      ['ac1.png', 'evidence'],
      ['runner-checks.txt', 'evidence'],
    ])
    const [existing] = await db.select().from(tasks).where(and(eq(tasks.workItemId, itemId), eq(tasks.templateTaskKey, 'review-code')))
    const review =
      existing ??
      (await db
        .insert(tasks)
        .values({ workItemId: itemId, projectId, stepKey: 'dev', attempt: 1, type: 'review', role: 'DEV', executor: 'human', state: 'open', templateTaskKey: 'review-code' })
        .returning())[0]
    const reviewTask = await getTask(db, pm, review!.id)
    expect(reviewTask.inputs[0]!.attachments.map((a) => a.role)).toEqual(['evidence', 'evidence'])
    // The reviewer's to-do (/me/todo, which the chat also reads for its proposal cards) carries the same input.
    await db.update(tasks).set({ assigneeId: pm.id }).where(eq(tasks.id, review!.id))
    const todo = await getTodo(db, pm)
    expect(todo.tasks.find((t) => t.id === review!.id)!.inputs[0]!.attachments).toHaveLength(2)
    // The work item page lists both, as before.
    expect((await getWorkItemDetail(db, pm, itemId)).tasks.map((t) => t.templateTaskKey)).toEqual(expect.arrayContaining(['implement', 'review-code']))
  })
})

describe('evidence is redacted and follows "do not send to AI"', () => {
  it('text and logs are stored redacted; a noAi project\'s evidence is noAi', async () => {
    const runId = await claim()
    // A token shape the redaction knows, built at run time (no literal token in the repo).
    const token = ['glpat', 'abcdefghijklmnopqrst'].join('-')
    await attachTaskRunFile(deps, rc, { runId, fileName: 'server.log', content: `GET /book?session=abc123def HTTP/1.1\nAuthorization: Bearer ${token}\nHN 1234567 booked`, evidence: true })
    const db = await testDb()
    const [row] = await db.select().from(attachments).where(eq(attachments.fileName, 'server.log'))
    expect(row!.extractedText).not.toMatch(/abc123def|1234567/)
    expect(row!.extractedText).not.toContain(token)
    expect((await deps.storage.get(row!.storageKey)).toString()).not.toContain(token)
    expect(row!.noAi).toBe(false)
    await db.update(projects).set({ noAi: true }).where(eq(projects.id, projectId))
    await attachTaskRunFile(deps, rc, { runId, fileName: 'runner-checks.txt', content: 'PASS', evidence: true })
    const [second] = await db.select().from(attachments).where(eq(attachments.fileName, 'runner-checks.txt'))
    expect(second!.noAi).toBe(true)
  })
})

describe('the dev profile url (D13)', () => {
  it('loopback and the test environment host only; never production', async () => {
    const db = await testDb()
    await expect(checkEvidenceUrl(db, projectId, 'http://localhost:{port}/app')).resolves.toBeUndefined()
    await expect(checkEvidenceUrl(db, projectId, 'http://127.0.0.1:3000')).resolves.toBeUndefined()
    await expect(checkEvidenceUrl(db, projectId, 'https://booking-test.example.test/')).rejects.toMatchObject({ statusCode: 422, body: { reason: 'dev_profile_url' } })
    await db.insert(projectTestEnvironments).values({ projectId, url: 'https://booking-test.example.test/app' })
    await expect(checkEvidenceUrl(db, projectId, 'https://booking-test.example.test/')).resolves.toBeUndefined()
    await db.insert(projectAppUrls).values({ projectId, pattern: 'https://booking-test.example.test/*', production: true })
    await expect(checkEvidenceUrl(db, projectId, 'https://booking-test.example.test/')).rejects.toMatchObject({ statusCode: 422, body: { reason: 'production_url' } })
    await expect(checkEvidenceUrl(db, projectId, 'ftp://localhost/')).rejects.toMatchObject({ statusCode: 422 })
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

  it('while the runner\'s checks fail, marking the MR ready does not accept the task; the override does', async () => {
    const runId = await claim()
    await submitResult(deps, rc, { runId, text: 'Fixed', tests: failing })
    await runMrEffect(deps, { id: await mr(false) })
    expect((await taskRow(implement.id)).state).toBe('open')
    await runWork(deps, { id: dev2.id, kind: 'person' }, (ctx) => overrideFailingTests(ctx, dev2, implement.id, 'checked by hand'))
    expect((await taskRow(implement.id)).state).toBe('accepted')
  })
})
