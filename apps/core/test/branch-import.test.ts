import type { Me, WorkflowTemplateDef } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppDeps } from '../src/app.js'
import type { CodeHost } from '../src/code-hosts/host.js'
import { HostError } from '../src/code-hosts/host.js'
import { events, knowledgeEntries, mergeRequests, people, projectMembers, projectRepos, projects, reviewComments, runners, tasks, workItemRepos, workItems } from '../src/db/schema.js'
import { upsertMergeRequest } from '../src/gitlab/webhook.js'
import { workItemCode } from '../src/gitlab/repos.js'
import { createItemFromBranch, importBranch, importStartSteps, IMPORT_SUMMARY_TITLE, parseChangeRequestUrl, previewImport, unlinkBranch } from '../src/imports/service.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { mergeGate } from '../src/releases/gate.js'
import { claimTask, type RunnerCtx } from '../src/runners/claims.js'
import { openMergeRequest } from '../src/runners/merge-requests.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { getContextPack } from '../src/runners/work.js'
import { runWork } from '../src/work/context.js'
import { definitionOf, lockItem } from '../src/work/engine.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDb, testDeps } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

// 1.47.0: importing a branch or merge request made outside Yoda into a work item, and letting a runner continue it.

const H1 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678'
const H2 = 'b2c3d4e5f60718293a4b5c6d7e8f9012345678a1'
const S1 = 'c3d4e5f60718293a4b5c6d7e8f9012345678a1b2'
const WEB = 'https://code.example/lab/app'
const host = {
  type: 'gitlab' as const,
  whoami: vi.fn(),
  readChangeRequest: vi.fn(),
  changeRequestForBranch: vi.fn(),
  branchInfo: vi.fn(),
  compareDiff: vi.fn(),
  changeRequestComments: vi.fn(),
  listBranches: vi.fn(),
  checksStatus: vi.fn(),
  openChangeRequest: vi.fn(),
  changeRequestHealth: vi.fn(),
  // Writes an import must never make.
  createBranch: vi.fn(),
  mergeChangeRequest: vi.fn(),
  closeChangeRequest: vi.fn(),
}

vi.mock('../src/code-hosts/connections.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/code-hosts/connections.js')>()
  return { ...real, hostForRepo: async () => host as unknown as CodeHost }
})

let deps: AppDeps
let pm: Me
let dev: Me
let qc: Me
let admin: Me
let outsider: Me
let author: Me
let projectId: string
let repoId: string
let templateId: string

const db = () => testDb()
const drain = () => (deps.jobs as InlineJobQueue).drain()

async function person(username: string, o: { admin?: boolean } = {}): Promise<Me> {
  const [p] = await (await db()).insert(people).values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true, isAdmin: o.admin ?? false }).returning()
  return meFromPerson(p!)
}

const cr = (o: Record<string, unknown> = {}) => ({
  repoExternalId: 7,
  number: 12,
  title: 'Add the lab report export',
  url: `${WEB}/-/merge_requests/12`,
  state: 'opened',
  sourceBranch: 'feature/export',
  body: 'Started by hand.',
  sourceRepoExternalId: 7,
  headSha: H1,
  draft: false,
  author: 'somchai',
  targetBranch: 'main',
  pipeline: 'failed',
  ...o,
})

/** A work item at `step` (bug-fix), linked to the repo. */
async function item(title = 'Export', step = 'dev'): Promise<string> {
  const [w] = await (await db()).insert(workItems).values({ projectId, templateId, title, ownerId: pm.id, currentStepKey: step }).returning()
  await (await db()).insert(workItemRepos).values({ workItemId: w!.id, repoId })
  return w!.id
}

const byUrl = { url: `${WEB}/-/merge_requests/12` }

beforeEach(async () => {
  const d = await db()
  await resetDb(d)
  deps = await testDeps()
  for (const f of Object.values(host)) if (typeof f === 'function') f.mockReset()
  host.whoami.mockResolvedValue({ id: 999, login: 'yoda-bot' })
  host.readChangeRequest.mockResolvedValue(cr())
  host.changeRequestForBranch.mockResolvedValue(cr())
  host.branchInfo.mockResolvedValue({ name: 'feature/export', sha: H1, protected: false, author: 'Somchai' })
  host.compareDiff.mockResolvedValue({
    files: [{ path: 'src/export.ts', oldPath: null, status: 'added', diff: '+export const x = 1' }],
    truncated: false,
    commits: [
      { sha: 'c1', emails: [], title: 'Start the export', author: 'somchai' },
      { sha: H1, emails: [], title: 'WIP: CSV', author: 'somchai' },
    ],
    commitsTruncated: false,
  })
  host.changeRequestComments.mockResolvedValue([
    { id: '501', body: 'Please handle empty reports', author: { id: 3, login: 'qc' }, path: 'src/export.ts', line: 4, url: null },
    { id: '502', body: 'bot note', author: { id: 999, login: 'yoda-bot' }, path: null, line: null, url: null },
  ])
  host.changeRequestHealth.mockResolvedValue({ targetBranch: 'main', behindBy: 0, conflicts: false, headSha: H1, state: 'opened' })
  pm = await person('pm')
  dev = await person('dev')
  qc = await person('qc')
  admin = await person('admin', { admin: true })
  outsider = await person('outsider')
  author = await person('somchai')
  const [p] = await d.insert(projects).values({ name: 'Lab' }).returning()
  projectId = p!.id
  await d.insert(projectMembers).values([
    { projectId, personId: pm.id, roles: ['PM'] },
    { projectId, personId: dev.id, roles: ['DEV'] },
    { projectId, personId: qc.id, roles: ['QC'] },
    { projectId, personId: author.id, roles: ['DEV'] },
  ])
  const [repo] = await d.insert(projectRepos).values({ projectId, externalId: 7, pathWithNamespace: 'lab/app', webUrl: WEB, defaultBranch: 'main' }).returning()
  repoId = repo!.id
  // The AI may write this repo (agent-write list).
  await d.update(projects).set({ agentWriteRepoIds: [repoId] }).where(eq(projects.id, projectId))
  templateId = (await latestTemplate(d, 'bug-fix'))!.id
})

afterEach(async () => {
  await drain()
})

describe('finding what to import', () => {
  it('reads a merge request URL of a linked repo only', () => {
    const repos = [{ id: 'r1', webUrl: WEB }]
    expect(parseChangeRequestUrl(`${WEB}/-/merge_requests/12`, repos)).toEqual({ repoId: 'r1', number: 12 })
    expect(parseChangeRequestUrl(`${WEB}/-/merge_requests/12/diffs?x=1`, repos)).toEqual({ repoId: 'r1', number: 12 })
    expect(parseChangeRequestUrl('https://github.com/lab/app/pull/3', [{ id: 'g', webUrl: 'https://github.com/lab/app' }])).toEqual({ repoId: 'g', number: 3 })
    expect(parseChangeRequestUrl(`${WEB}-other/-/merge_requests/12`, repos)).toBeNull()
    expect(parseChangeRequestUrl('https://code.example/other/app/-/merge_requests/1', repos)).toBeNull()
    expect(parseChangeRequestUrl('not a url', repos)).toBeNull()
  })

  it('previews the merge request, its author, commits and files; nothing is written', async () => {
    const p = await previewImport(deps as never, dev, projectId, byUrl)
    expect(p).toMatchObject({
      repoId,
      branch: 'feature/export',
      headSha: H1,
      baseBranch: 'main',
      mergeRequest: { number: 12, state: 'opened', author: 'somchai' },
      author: 'somchai',
      commits: [{ sha: H1, title: 'WIP: CSV' }, { sha: 'c1' }],
      files: ['src/export.ts'],
      problems: [],
      writable: true,
    })
    expect(host.compareDiff).toHaveBeenCalledWith(expect.anything(), 'main', H1, expect.any(Number), { mergeBase: true })
    expect(host.createBranch).not.toHaveBeenCalled()
    expect(await (await db()).select().from(mergeRequests)).toHaveLength(0)
  })

  it('only a DEV or PM of the project, or an admin, may import', async () => {
    await expect(previewImport(deps as never, qc, projectId, byUrl)).rejects.toMatchObject({ statusCode: 403 })
    await expect(previewImport(deps as never, outsider, projectId, byUrl)).rejects.toMatchObject({ statusCode: 404 })
    await expect(previewImport(deps as never, pm, projectId, byUrl)).resolves.toMatchObject({ problems: [] })
    await expect(previewImport(deps as never, admin, projectId, byUrl)).resolves.toMatchObject({ problems: [] })
  })

  it('refuses a repo not linked, a fork, the default, protected, release and stream branches, a closed MR', async () => {
    await expect(previewImport(deps as never, dev, projectId, { url: 'https://code.example/other/app/-/merge_requests/1' })).rejects.toMatchObject({ statusCode: 422, body: { error: 'import_refused', reason: 'repo_not_linked' } })
    const problems = async (o: Record<string, unknown>, info: Record<string, unknown> = {}) => {
      host.readChangeRequest.mockResolvedValueOnce(cr(o))
      host.branchInfo.mockResolvedValueOnce({ name: String(o.sourceBranch ?? 'feature/export'), sha: H1, protected: false, author: null, ...info })
      return (await previewImport(deps as never, dev, projectId, byUrl)).problems
    }
    expect(await problems({ sourceRepoExternalId: 8 })).toContain('fork')
    expect(await problems({ sourceBranch: 'main' })).toContain('default_branch')
    expect(await problems({}, { protected: true })).toContain('protected_branch')
    expect(await problems({ sourceBranch: 'release/1.2' })).toContain('release_branch')
    expect(await problems({ sourceBranch: 'stream/billing' })).toContain('release_branch')
    expect(await problems({ sourceBranch: 'yoda/abcdef12-x' })).toContain('linked_elsewhere')
    expect(await problems({ state: 'merged' })).toContain('mr_not_open')
    host.readChangeRequest.mockRejectedValueOnce(new HostError('nope', 404, 'not_found'))
    await expect(previewImport(deps as never, dev, projectId, byUrl)).rejects.toMatchObject({ statusCode: 422, body: { error: 'import_not_found' } })
  })
})

describe('importing into a work item', () => {
  it('records the branch and links the MR without finishing the code task; reads its pipeline and comments; audits', async () => {
    const w = await item()
    const d = await db()
    const [impl] = await d.insert(tasks).values({ workItemId: w, projectId, stepKey: 'dev', attempt: 1, type: 'ai', role: 'DEV', executor: 'ai', state: 'open', templateTaskKey: 'implement' }).returning()
    await importBranch(deps as never, dev, w, { source: byUrl, headSha: H1 })
    await drain()

    const [link] = await d.select().from(workItemRepos).where(eq(workItemRepos.workItemId, w))
    expect(link).toMatchObject({ importedBranch: 'feature/export', importedHeadSha: H1, importedAuthor: 'somchai', importedBy: dev.id })
    const [mr] = await d.select().from(mergeRequests)
    expect(mr).toMatchObject({ workItemId: w, mrIid: 12, sourceBranch: 'feature/export', pipeline: 'failed', targetBranch: 'main', headSha: H1 })
    // An import is not "the code task opened its merge request": the task stays for the runner.
    expect((await d.select().from(tasks).where(eq(tasks.id, impl!.id)))[0]!.state).toBe('open')
    // The review comments already there (not the bot's) are on the item, as webhooks record them.
    const comments = await d.select().from(reviewComments)
    expect(comments).toEqual([expect.objectContaining({ workItemId: w, mergeRequestId: mr!.id, externalId: '501', author: 'qc', path: 'src/export.ts', line: 4, state: 'open' })])
    const [ev] = await d.select().from(events).where(eq(events.type, 'code.branch_imported'))
    expect(ev).toMatchObject({ workItemId: w, actorId: dev.id, payload: expect.objectContaining({ branch: 'feature/export', author: 'somchai', mergeRequestId: mr!.id }) })
    // The summary of what it already does (no AI in this test: the commit and file list).
    const [entry] = await d.select().from(knowledgeEntries).where(and(eq(knowledgeEntries.workItemId, w), eq(knowledgeEntries.title, IMPORT_SUMMARY_TITLE)))
    expect(entry).toMatchObject({ type: 'document', status: 'draft', sourceKind: 'ai' })
    expect(entry!.body).toContain('WIP: CSV')
    expect(entry!.body).toContain('src/export.ts')
    const code = await workItemCode(d, (await d.select().from(workItems).where(eq(workItems.id, w)))[0]!, true)
    expect(code.imported).toMatchObject({ branch: 'feature/export', author: 'somchai', importedByName: 'dev', writable: true, summaryEntryId: entry!.id })
    // Nothing was written on the host.
    for (const f of [host.createBranch, host.mergeChangeRequest, host.closeChangeRequest, host.openChangeRequest]) expect(f).not.toHaveBeenCalled()
  })

  it('refuses a branch that moved since the preview, a second import, and a branch another item has', async () => {
    const w = await item()
    await expect(importBranch(deps as never, dev, w, { source: byUrl, headSha: 'older1' })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'head_moved' } })
    await importBranch(deps as never, dev, w, { source: byUrl, headSha: H1 })
    await expect(importBranch(deps as never, dev, w, { source: { repoId, branch: 'feature/other' }, headSha: null })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'already_imported' } })
    const other = await item('Other')
    await expect(importBranch(deps as never, pm, other, { source: byUrl, headSha: H1 })).rejects.toMatchObject({ statusCode: 422, body: { reason: 'linked_elsewhere' } })
    expect((await previewImport(deps as never, pm, projectId, byUrl, other)).problems).toEqual(['linked_elsewhere'])
    await expect(importBranch(deps as never, qc, other, { source: byUrl, headSha: H1 })).rejects.toMatchObject({ statusCode: 403 })
  })

  it('moves the item forward to the chosen step, recording the steps passed by', async () => {
    const w = await item('Export', 'intake')
    const d = await db()
    await d.insert(tasks).values({ workItemId: w, projectId, stepKey: 'intake', attempt: 1, type: 'approval', role: 'PM', executor: 'human', state: 'open', templateTaskKey: 'accept-bug' })
    await importBranch(deps as never, dev, w, { source: byUrl, headSha: H1, startStep: 'dev' })
    const [row] = await d.select().from(workItems).where(eq(workItems.id, w))
    expect(row!.currentStepKey).toBe('dev')
    const [skipped] = await d.select().from(events).where(and(eq(events.workItemId, w), eq(events.type, 'work_item.step_skipped')))
    expect(skipped).toMatchObject({ reason: 'imported', payload: { step: 'intake', to: 'dev', by: 'import' } })
    const intake = await d.select().from(tasks).where(and(eq(tasks.workItemId, w), eq(tasks.stepKey, 'intake')))
    expect(intake[0]!.state).toBe('rejected')
    // Past the code step is never a start step.
    const w2 = await item('Two', 'intake')
    host.readChangeRequest.mockResolvedValueOnce(cr({ number: 13, sourceBranch: 'feature/two', url: `${WEB}/-/merge_requests/13` }))
    host.branchInfo.mockResolvedValueOnce({ name: 'feature/two', sha: H2, protected: false, author: null })
    await expect(importBranch(deps as never, dev, w2, { source: { url: `${WEB}/-/merge_requests/13` }, headSha: H2, startStep: 'qc' })).rejects.toMatchObject({ statusCode: 422, body: { reason: 'not_a_start_step' } })
  })

  it('never starts past a step that holds a policy floor', () => {
    const def = {
      key: 'x',
      policyTags: ['patient-data'],
      steps: [
        { key: 'intake', name: { th: 'a', en: 'a' }, tasks: [{ key: 'owner-ok', type: 'approval', role: 'OWNER', dependsOn: [] }] },
        { key: 'dev', name: { th: 'b', en: 'b' }, tasks: [{ key: 'implement', type: 'ai', role: 'DEV', capability: 'code-change', dependsOn: [] }] },
      ],
    } as unknown as WorkflowTemplateDef
    expect(importStartSteps(def).map((s) => s.key)).toEqual(['intake'])
    expect(importStartSteps({ ...def, policyTags: [] } as WorkflowTemplateDef).map((s) => s.key)).toEqual(['intake', 'dev'])
    expect(importStartSteps({ ...def, steps: [def.steps[0]!] } as WorkflowTemplateDef)).toEqual([])
  })

  it('creates a new work item from a merge request, at its code step by default', async () => {
    const id = await createItemFromBranch(deps as never, dev, projectId, { source: byUrl, headSha: H1, templateKey: 'bug-fix', priority: 'normal' })
    const d = await db()
    const [w] = await d.select().from(workItems).where(eq(workItems.id, id))
    expect(w).toMatchObject({ title: 'Add the lab report export', description: 'Started by hand.', currentStepKey: 'dev', createdBy: dev.id })
    const links = await d.select().from(workItemRepos).where(eq(workItemRepos.workItemId, id))
    expect(links).toEqual([expect.objectContaining({ repoId, importedBranch: 'feature/export' })])
    expect((await d.select().from(mergeRequests))[0]!.workItemId).toBe(id)
    await expect(createItemFromBranch(deps as never, dev, projectId, { source: byUrl, headSha: H1, templateKey: 'bug-fix', priority: 'normal' })).rejects.toMatchObject({ statusCode: 422, body: { reason: 'linked_elsewhere' } })
  })

  it('unlinks without touching the host; the item goes back to a Yoda branch', async () => {
    const w = await item()
    await importBranch(deps as never, dev, w, { source: byUrl, headSha: H1 })
    await expect(unlinkBranch(deps as never, qc, w)).rejects.toMatchObject({ statusCode: 403 })
    await unlinkBranch(deps as never, pm, w)
    const d = await db()
    const [link] = await d.select().from(workItemRepos).where(eq(workItemRepos.workItemId, w))
    expect(link).toMatchObject({ importedBranch: null, importedBy: null })
    expect((await d.select().from(mergeRequests))[0]!.workItemId).toBeNull()
    const [ev] = await d.select().from(events).where(eq(events.type, 'code.branch_unlinked'))
    expect(ev).toMatchObject({ actorId: pm.id, payload: expect.objectContaining({ branch: 'feature/export', mrIids: [12] }) })
    await expect(unlinkBranch(deps as never, pm, w)).rejects.toMatchObject({ statusCode: 409, body: { reason: 'not_imported' } })
    for (const f of [host.createBranch, host.mergeChangeRequest, host.closeChangeRequest]) expect(f).not.toHaveBeenCalled()
  })

  it('a merge request opened later from the imported branch links to the item', async () => {
    // Import by branch without a merge request.
    host.changeRequestForBranch.mockResolvedValueOnce(null)
    host.branchInfo.mockResolvedValueOnce({ name: 'feature/solo', sha: S1, protected: false, author: 'somchai' })
    const w2 = await item('Solo')
    await importBranch(deps as never, dev, w2, { source: { repoId, branch: 'feature/solo' }, headSha: S1 })
    await runWork(deps, { id: null, kind: 'system' }, (ctx) =>
      upsertMergeRequest(ctx, { scope: { ids: [], unassigned: true }, externalId: 7, iid: 40, title: 'Solo', url: `${WEB}/-/merge_requests/40`, state: 'opened', sourceBranch: 'feature/solo', description: '', sourceProjectId: 7 }),
    )
    const [mr] = await (await db()).select().from(mergeRequests).where(eq(mergeRequests.mrIid, 40))
    expect(mr!.workItemId).toBe(w2)
  })

})

describe('over HTTP', () => {
  it('previews, imports, shows it on the Code card, keeps its repo linked, and unlinks', async () => {
    const app = await makeApp()
    try {
      const boss = await login(app, 'boss', { staff: true })
      const devWho = await login(app, 'devhttp', { staff: true })
      const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) => app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })
      const { id: pid } = (await call(boss, 'POST', '/projects', { name: 'HTTP' })).json() as { id: string }
      expect((await call(boss, 'PUT', `/projects/${pid}/members/${devWho.id}`, { roles: ['DEV'] })).statusCode).toBe(200)
      const [repo] = await (await db()).insert(projectRepos).values({ projectId: pid, externalId: 7, pathWithNamespace: 'lab/app', webUrl: WEB, defaultBranch: 'main' }).returning()
      const created = await call(devWho, 'POST', `/projects/${pid}/work-items`, { title: 'Export', templateKey: 'bug-fix' })
      expect(created.statusCode, created.body).toBe(201)
      const w = (created.json() as { id: string }).id

      const preview = await call(devWho, 'POST', `/projects/${pid}/branch-imports/preview`, { source: byUrl, workItemId: w })
      expect(preview.statusCode, preview.body).toBe(200)
      expect(preview.json()).toMatchObject({ branch: 'feature/export', problems: [], writable: false })
      const steps = await call(devWho, 'GET', `/work-items/${w}/branch-import/steps`)
      expect(steps.json()).toMatchObject({ steps: [{ key: 'intake' }, { key: 'dev' }], current: 'intake' })

      const imported = await call(devWho, 'POST', `/work-items/${w}/branch-import`, { source: byUrl, headSha: H1 })
      expect(imported.statusCode).toBe(200)
      expect(imported.json()).toMatchObject({ imported: { branch: 'feature/export', writable: false }, mergeRequests: [{ mrIid: 12 }] })
      const drop = await call(boss, 'PUT', `/work-items/${w}/repos`, { repoIds: [] })
      expect(drop.statusCode).toBe(409)
      expect(drop.json()).toMatchObject({ reason: 'imported_branch' })
      expect(repo).toBeTruthy()

      const unlinked = await call(devWho, 'DELETE', `/work-items/${w}/branch-import`)
      expect(unlinked.statusCode).toBe(200)
      expect(unlinked.json()).toMatchObject({ imported: null })
    } finally {
      await app.close()
    }
  })
})

describe('a runner continues the imported branch', () => {
  async function runner(version: string): Promise<RunnerCtx> {
    const { hash, prefix } = newRunnerToken()
    const [r] = await (await db())
      .insert(runners)
      .values({ name: `r${version}`, kind: 'server', ownerId: dev.id, accountType: 'api-key', capabilities: ['code-change'], mode: 'unattended', tokenHash: hash, tokenPrefix: prefix, createdBy: dev.id, version, lastSeenAt: new Date() })
      .returning()
    return { runner: r!, owner: dev }
  }

  async function implementOf(w: string) {
    const d = await db()
    const base = { workItemId: w, projectId, stepKey: 'dev', attempt: 1 }
    await d.insert(tasks).values({ ...base, type: 'ai', role: 'DEV', executor: 'ai', state: 'accepted', templateTaskKey: 'investigate' })
    const [impl] = await d.insert(tasks).values({ ...base, type: 'ai', role: 'DEV', executor: 'ai', state: 'open', templateTaskKey: 'implement' }).returning()
    return impl!
  }

  it('gets the imported branch in its pack; an older runner, or a repo the AI may not write, is refused', async () => {
    const w = await item()
    const impl = await implementOf(w)
    await importBranch(deps as never, dev, w, { source: byUrl, headSha: H1 })
    await expect(claimTask(deps, await runner('1.46.0'), impl.id)).rejects.toMatchObject({ statusCode: 409, body: { reason: 'runner_too_old' } })
    const d = await db()
    await d.update(projects).set({ agentWriteRepoIds: [] }).where(eq(projects.id, projectId))
    await expect(claimTask(deps, await runner('1.47.0'), impl.id)).rejects.toMatchObject({ statusCode: 409, body: { reason: 'import_not_writable' } })
    await d.update(projects).set({ agentWriteRepoIds: [repoId] }).where(eq(projects.id, projectId))
    const rc = await runner('1.47.0')
    const { run } = await claimTask(deps, rc, impl.id)
    const pack = await getContextPack(deps, rc, run.id)
    expect(pack.code.branch).toBe('feature/export')
    expect(pack.code.imported).toEqual({ repoId, branch: 'feature/export' })
    expect(pack.text).toContain('started outside Yoda and imported')

    // Its merge request is the imported branch's (the host returns the open one); any other branch is refused.
    host.openChangeRequest.mockResolvedValue({ number: 12, url: `${WEB}/-/merge_requests/12`, state: 'opened', headSha: H2 })
    await expect(openMergeRequest(deps, rc, { runId: run.id, repoId, sourceBranch: `yoda/${w.slice(0, 8)}-export`, title: 'x', description: 'y' })).rejects.toMatchObject({ statusCode: 422 })
    await expect(openMergeRequest(deps, rc, { runId: run.id, repoId, sourceBranch: 'feature/export', title: 'x', description: 'y' })).resolves.toEqual({ mrIid: 12, url: `${WEB}/-/merge_requests/12` })
  })

  it('whoever wrote the imported branch cannot be its independent reviewer', async () => {
    const w = await item()
    await importBranch(deps as never, dev, w, { source: byUrl, headSha: H1 })
    const d = await db()
    const base = { workItemId: w, projectId, stepKey: 'dev', attempt: 1 }
    const [impl] = await d.insert(tasks).values({ ...base, type: 'ai', role: 'DEV', executor: 'ai', state: 'accepted', templateTaskKey: 'implement', assigneeId: dev.id }).returning()
    await d.insert(events).values({ projectId, workItemId: w, taskId: impl!.id, type: 'task.accepted', actorKind: 'system', payload: {} })
    const [rev] = await d.insert(tasks).values({ ...base, type: 'review', role: 'DEV', executor: 'human', state: 'accepted', templateTaskKey: 'review-code', assigneeId: author.id, result: { decision: 'approve' } as never }).returning()
    const [mr] = await d.select().from(mergeRequests)
    await d.insert(events).values({ projectId, workItemId: w, taskId: rev!.id, type: 'task.created', actorKind: 'system', payload: {} })
    await d.insert(events).values({ projectId, workItemId: w, taskId: rev!.id, type: 'task.accepted', actorKind: 'person', actorId: author.id, payload: { heads: { [mr!.id]: H1 } } })
    const facts = await d.transaction(async (tx) => {
      const it = await lockItem(tx, w)
      return mergeGate(tx, it, await definitionOf(tx, it), [{ id: mr!.id, headSha: H1 }])
    })
    expect(facts.implementers).toContain(author.id)
    expect(facts.gap).toBe('not_independent')
  })
})
