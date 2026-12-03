import type { Me, WorkflowTemplateDef } from '@yoda/shared'
import { RUNNER_STEP_FILES_VERSION } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { agentRuns, attachments, defectReports, events, fileTemplates, people, projectMembers, projects, runners, tasks, workflowTemplates, workItems } from '../src/db/schema.js'
import { claimTask, listAvailableTasks, releaseRun, type RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { attachTaskRunFile, readTaskRunFile } from '../src/runners/run-files.js'
import { agentTaskFiles, filesState, stepAttachmentIds, stepFilesOfTask } from '../src/runners/step-files.js'
import { setTaskTextOnly } from '../src/runners/text-only.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { getContextPack } from '../src/runners/work.js'
import { getTask } from '../src/work/queries.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDb, testDeps } from './helpers.js'

type TaskRow = typeof tasks.$inferSelect

let deps: AppDeps & { now: () => Date }
let owner: Me
let projectId: string
let itemId: string
let implement: TaskRow
let investigate: TaskRow

const WED_10 = new Date('2026-11-25T03:00:00Z')

async function person(username: string): Promise<Me> {
  const [p] = await (await testDb())
    .insert(people)
    .values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true })
    .returning()
  return meFromPerson(p!)
}

async function runner(who: Me, patch: Partial<typeof runners.$inferInsert> = {}): Promise<RunnerCtx> {
  const { hash, prefix } = newRunnerToken()
  const [r] = await (await testDb())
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

/** Stores an object and its attachment row on the work item (`o` overrides). */
async function file(name: string, body: string, o: Partial<typeof attachments.$inferInsert> = {}) {
  const storageKey = `projects/${projectId}/test/${crypto.randomUUID()}/${name}`
  await deps.storage.put(storageKey, Buffer.from(body), o.contentType ?? 'text/plain')
  const [a] = await (await testDb())
    .insert(attachments)
    .values({ projectId, workItemId: itemId, storageKey, fileName: name, contentType: 'text/plain', sizeBytes: Buffer.byteLength(body), uploadedBy: owner.id, extractedText: body, ...o })
    .returning()
  return a!
}

/** A department template of `key` (a Markdown file). */
async function template(key: string, body = '# Report\n\n## Result\n') {
  const storageKey = `department/templates/${crypto.randomUUID()}/report.md`
  await deps.storage.put(storageKey, Buffer.from(body), 'text/markdown')
  const [t] = await (await testDb())
    .insert(fileTemplates)
    .values({ key, name: 'Test report', description: 'The QA form', storageKey, fileName: 'report.md', format: 'md', contentType: 'text/markdown', sizeBytes: body.length })
    .returning()
  return t!
}

/** Points the work item at a copy of bug-fix whose implement task names the `key` template. */
async function stepNamesTemplate(key: string) {
  const db = await testDb()
  const base = (await latestTemplate(db, 'bug-fix'))!
  const def = structuredClone(base.definition) as WorkflowTemplateDef
  for (const s of def.steps) for (const t of s.tasks) if (t.key === 'implement') t.fileTemplate = key
  const [row] = await db.insert(workflowTemplates).values({ key: 'bug-fix-files', version: 1, definition: def }).returning()
  await db.update(workItems).set({ templateId: row!.id }).where(eq(workItems.id, itemId))
}

async function refused(p: Promise<unknown>, reason: string): Promise<void> {
  await expect(p).rejects.toMatchObject({ statusCode: 409, body: { error: 'invalid_state', reason } })
}

const listed = async (rc: RunnerCtx, files?: boolean) => (await listAvailableTasks(deps, rc, files ? { files } : {})).map((t) => t.taskId)

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  const base = await testDeps()
  deps = { ...base, now: () => WED_10 }
  owner = await person('dev')
  const [p] = await db.insert(projects).values({ name: 'Lab' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values({ projectId, personId: owner.id, roles: ['DEV', 'PM'] })
  const templateId = (await latestTemplate(db, 'bug-fix'))!.id
  const [w] = await db.insert(workItems).values({ projectId, templateId, title: 'Fix lab report', ownerId: owner.id, currentStepKey: 'dev' }).returning()
  itemId = w!.id
  ;[investigate] = await db
    .insert(tasks)
    .values({ workItemId: itemId, projectId, stepKey: 'dev', templateTaskKey: 'investigate', attempt: 1, type: 'ai', role: 'DEV', executor: 'ai', state: 'accepted' })
    .returning()
  ;[implement] = await db
    .insert(tasks)
    .values({ workItemId: itemId, projectId, stepKey: 'dev', templateTaskKey: 'implement', attempt: 1, type: 'ai', role: 'DEV', executor: 'ai', state: 'open' })
    .returning()
})

describe('stepFilesOfTask', () => {
  it('lists the work item files, Tester media by role and earlier steps; leaves out noAi and purged; names stay unique', async () => {
    await file('notes.txt', 'a')
    await file('notes.txt', 'b')
    await file('shot.png', 'png', { role: 'screenshot', contentType: 'image/png' })
    await file('secret.txt', 'x', { noAi: true })
    await file('gone.png', 'x', { role: 'screenshot', purgedAt: new Date() })
    await file('plan.md', 'plan', { taskId: investigate.id })
    await file('other.md', 'not a dependency', { taskId: implement.id })

    const { files, leftOut } = await stepFilesOfTask(await testDb(), implement.id)
    expect(leftOut).toEqual([])
    expect(files.map((f) => [f.path, f.kind])).toEqual([
      ['notes.txt', 'work_item'],
      ['notes (2).txt', 'work_item'],
      ['shot.png', 'defect_media'],
      ['plan.md', 'input'],
    ])
    expect(files[2]!.label).toBe('Screenshot of the defect (Yoda Tester)')
    expect(files[3]!.label).toMatch(/^From the earlier step: /)
  })

  it('withholds a sensitive defect’s files and gives nothing in a "do not send to AI" project', async () => {
    const db = await testDb()
    await file('shot.png', 'png', { role: 'screenshot' })
    expect((await stepFilesOfTask(db, implement.id)).files).toHaveLength(1)
    await db.insert(defectReports).values({
      workItemId: itemId,
      kind: 'defect',
      severity: 'major',
      steps: [],
      pageUrl: 'https://app.example.org/',
      backendBuilds: [],
      client: {} as never,
      capturedAt: new Date(),
      reportedBy: owner.id,
      sensitive: true,
    })
    expect((await stepFilesOfTask(db, implement.id)).files).toEqual([])
    await db.update(defectReports).set({ sensitive: false }).where(eq(defectReports.workItemId, itemId))
    await db.update(projects).set({ noAi: true }).where(eq(projects.id, projectId))
    expect((await stepFilesOfTask(db, implement.id)).files).toEqual([])
  })

  it('puts the template the step names under templates/ and a too large file in the left-out list', async () => {
    await template('test-report')
    await stepNamesTemplate('test-report')
    await file('huge.bin', 'x', { sizeBytes: 50 * 1024 * 1024 })
    const { files, leftOut } = await stepFilesOfTask(await testDb(), implement.id)
    expect(files.map((f) => [f.path, f.kind])).toEqual([['templates/report.md', 'template']])
    expect(files[0]!.label).toContain('Template to fill: Test report')
    expect(leftOut).toEqual([{ fileName: 'huge.bin', why: 'too_large' }])
    // A workflow agent step reads the attachments only (its task keeps the template apart).
    expect(await stepAttachmentIds(await testDb(), implement.id)).toEqual([])
  })
})

describe('what each file\'s own report and the template allow', () => {
  const sensitiveDefect = (workItemId: string) =>
    testDb().then((db) =>
      db.insert(defectReports).values({
        workItemId,
        kind: 'defect',
        severity: 'major',
        steps: [],
        pageUrl: 'https://app.example.org/',
        backendBuilds: [],
        client: {} as never,
        capturedAt: new Date(),
        reportedBy: owner.id,
        sensitive: true,
      }),
    )

  it('an agent task never gets a file of another, sensitive defect, whatever it names', async () => {
    const db = await testDb()
    const templateId = (await latestTemplate(db, 'bug-fix'))!.id
    const [other] = await db.insert(workItems).values({ projectId, templateId, title: 'Other', ownerId: owner.id, currentStepKey: 'dev' }).returning()
    const mine = await file('mine.txt', 'a')
    const theirs = await file('theirs.png', 'png', { workItemId: other!.id, role: 'screenshot' })
    const task = { projectId, workItemId: itemId, attachmentIds: [mine.id, theirs.id], fileTemplateId: null, textOnly: false }
    expect((await agentTaskFiles(db, task)).files.map((f) => f.path)).toEqual(['mine.txt', 'theirs.png'])
    await sensitiveDefect(other!.id)
    expect((await agentTaskFiles(db, task)).files.map((f) => f.path)).toEqual(['mine.txt'])
  })

  it('a template marked "do not send to AI" is never copied', async () => {
    const t = await template('test-report')
    await stepNamesTemplate('test-report')
    expect((await stepFilesOfTask(await testDb(), implement.id)).files.map((f) => f.kind)).toEqual(['template'])
    await (await testDb()).update(fileTemplates).set({ noAi: true }).where(eq(fileTemplates.id, t.id))
    expect((await stepFilesOfTask(await testDb(), implement.id)).files).toEqual([])
    const task = { projectId, workItemId: itemId, attachmentIds: [], fileTemplateId: t.id, textOnly: false }
    expect((await agentTaskFiles(await testDb(), task)).files).toEqual([])
  })
})

describe('runners and step files', () => {
  it('a runner that does not say it takes files skips a step with files, and its claim is refused', async () => {
    await file('notes.txt', 'a')
    const rc = await runner(owner)
    expect(await listed(rc)).toEqual([])
    expect(await listed(rc, true)).toEqual([implement.id])
    await refused(claimTask(deps, rc, implement.id), 'runner_no_files')
  })

  it('a person may choose text only: older runners then take it and get no files', async () => {
    await file('notes.txt', 'a')
    const rc = await runner(owner, { version: '1.20.0' })
    await setTaskTextOnly(deps, owner, implement.id, true)
    expect(await listed(rc)).toEqual([implement.id])
    const { run } = await claimTask(deps, rc, implement.id)
    const pack = await getContextPack(deps, rc, run.id)
    expect(pack.files).toEqual([])
    const [ev] = await (await testDb()).select().from(events).where(eq(events.type, 'task.text_only'))
    expect(ev!.payload).toEqual({ textOnly: true })
  })

  it('the context pack lists the files; read_attachment gives a Tester log redacted', async () => {
    await file('console.log', `GET /api?token=abc\nAuthorization: Bearer ${['sk', 'ant', 'api03', 'SECRETSECRETSECRETSECRET'].join('-')}`, { role: 'console' })
    const rc = await runner(owner)
    const { run } = await claimTask(deps, rc, implement.id, { files: true })
    const pack = await getContextPack(deps, rc, run.id)
    expect(pack.files.map((f) => f.path)).toEqual(['console.log'])
    const read = await readTaskRunFile(deps, rc, { runId: run.id, attachmentId: pack.files[0]!.id, binary: true })
    const text = Buffer.from(read.contentBase64!, 'base64').toString('utf8')
    expect(text).not.toContain('SECRETSECRET')
    expect(read.text).not.toContain('SECRETSECRET')
    await refused(readTaskRunFile(deps, rc, { runId: run.id, attachmentId: crypto.randomUUID() }), 'not_an_input')
  })

  it('a filled template comes back through attach_artifact and is removed when the run does not succeed', async () => {
    const rc = await runner(owner)
    const plain = await claimTask(deps, rc, implement.id, { files: true })
    await refused(attachTaskRunFile(deps, rc, { runId: plain.run.id, fileName: 'r.md', content: '# r' }), 'no_artifact_output')
    await releaseRun(deps, rc, { runId: plain.run.id, reason: 'test', failed: false })

    await template('test-report')
    await stepNamesTemplate('test-report')
    const { run } = await claimTask(deps, rc, implement.id, { files: true })
    const { attachmentId } = await attachTaskRunFile(deps, rc, { runId: run.id, fileName: 'report.md', content: '# Report\n\n## Result\nPass\n' })
    const db = await testDb()
    const [a] = await db.select().from(attachments).where(eq(attachments.id, attachmentId))
    expect(a).toMatchObject({ taskId: implement.id, runId: run.id, format: 'md', noAi: false })
    await releaseRun(deps, rc, { runId: run.id, reason: 'test', failed: true })
    expect(await db.select().from(attachments).where(eq(attachments.id, attachmentId))).toEqual([])
    expect((await db.select().from(agentRuns).where(eq(agentRuns.id, run.id)))[0]!.state).toBe('failed')
  })

  it('warns on the task when no runner of the project can take files', async () => {
    await file('notes.txt', 'a')
    const db = await testDb()
    await runner(owner, { version: '1.23.0' })
    const view = await getTask(db, owner, implement.id)
    expect(view.stepFiles).toEqual({ count: 1, textOnly: false, upgradeTo: RUNNER_STEP_FILES_VERSION })
    await runner(owner, { name: 'new', version: RUNNER_STEP_FILES_VERSION })
    expect((await getTask(db, owner, implement.id)).stepFiles).toEqual({ count: 1, textOnly: false, upgradeTo: null })
    expect(await filesState(db, { projectId, count: 2, textOnly: true, capability: 'code-change', min: '9.0.0' })).toEqual({ count: 2, textOnly: true, upgradeTo: null })
  })
})
