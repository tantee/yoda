import {
  type BranchImportCreate,
  type BranchImportInput,
  BranchImportPreview,
  type BranchImportProblem,
  type BranchImportSource,
  floorApprovalKeys,
  IMPORT_BRANCH,
  type ImportedBranch,
  type ImportStartSteps,
  type Me,
  type PipelineStatus,
  runnerReaches,
  type WorkflowTemplateDef,
  WorkItemCreate,
} from '@yoda/shared'
import { and, eq, isNotNull, ne, sql } from 'drizzle-orm'
import type { AiGateway } from '../ai/gateway.js'
import { forbidden, gitlabNotConnected, gitlabUnavailable, HttpError, invalidState, notFound } from '../auth/plugin.js'
import { type CodeHostDeps, hostForRepo, repoRef, repoScope } from '../code-hosts/connections.js'
import { CHANGE_REQUEST_STATES, type CodeHost, type HostChangeRequest, HostError } from '../code-hosts/host.js'
import type { Db, Tx } from '../db/client.js'
import { knowledgeEntries, mergeRequests, people, projectRepos, projects, workItemRepos, workItems } from '../db/schema.js'
import { sensitiveDefectIds } from '../defects/ai-view.js'
import { recordMrNote, upsertMergeRequest } from '../gitlab/webhook.js'
import type { JobRun } from '../jobs/queue.js'
import { createAiEntryOnce } from '../knowledge/service.js'
import { lockProject } from '../projects/access.js'
import { queueHealth } from '../streams/health.js'
import { baseBranchFor } from '../streams/service.js'
import { recordEvent, runWork, type WorkCtx, type WorkDeps } from '../work/context.js'
import { createWorkItem, definitionOf, jumpToStepForImport, lockItem, memberRoles, reopenWorkItem } from '../work/engine.js'
import { canSeeProject } from '../work/queries.js'
import { latestTemplate } from '../workflow/seed.js'

/**
 * Importing an existing branch or merge request into a work item (1.47.0). A DEV or PM of the project (or an admin)
 * names a merge/pull request URL, or one of the project's repos and a branch; Yoda reads it from the code host, refuses
 * what it must not take over (a fork, the default, a protected, release or stream branch, a branch another item has),
 * records the branch and its merge request on the item, reads its pipeline and the review comments already on it, and
 * drafts a summary of what the branch already does. The item's code tasks then work on that branch (runners/work.ts),
 * runners push to it only when the project lets the AI write that repo, and never over someone else's push.
 *
 * Nothing here writes to the code host: an import reads, an unlink forgets.
 */

type Conn = Db | Tx
export type ImportDeps = CodeHostDeps & WorkDeps & { ai?: AiGateway }

/** Runners that work on an imported branch (pack `code.imported`, the push guard). Older ones never get such an item. */
export const RUNNER_IMPORT_VERSION = '1.47.0'

const COMMITS_MAX = 50
const FILES_MAX = 100
const COMMENTS_MAX = 200
/** Characters of the branch's diff the AI summary reads. */
const SUMMARY_DIFF_CHARS = 40_000
export const IMPORT_SUMMARY_TITLE = 'สิ่งที่ branch นี้ทำไว้แล้ว / What the imported branch already does'

type RepoRow = typeof projectRepos.$inferSelect

/** May `me` import into (or unlink from) the project's items: staff who see it, and a DEV or PM there, or an admin. */
async function requireImporter(db: Conn, me: Me, projectId: string): Promise<void> {
  if (!me.isStaff || !(await canSeeProject(db, me, projectId))) throw notFound()
  if (me.isAdmin) return
  const roles = (await memberRoles(db, projectId, me.id)) ?? []
  if (!roles.includes('DEV') && !roles.includes('PM')) throw forbidden()
}

/** The merge/pull request a URL names in one of the project's repos: `<repo web url>/-/merge_requests/<n>` or `/pull/<n>`. */
export function parseChangeRequestUrl(url: string, repos: Pick<RepoRow, 'id' | 'webUrl'>[]): { repoId: string; number: number } | null {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return null
  }
  const clean = `${u.origin}${u.pathname}`.replace(/\/+$/, '').toLowerCase()
  for (const r of repos) {
    const base = r.webUrl.replace(/\/+$/, '').toLowerCase()
    if (!clean.startsWith(`${base}/`)) continue
    const m = clean.slice(base.length).match(/^\/(?:-\/merge_requests|pulls?)\/(\d{1,9})(?:\/[a-z]*)?$/)
    if (m) return { repoId: r.id, number: Number(m[1]) }
  }
  return null
}

type Resolved = {
  repo: RepoRow
  host: CodeHost
  branch: string
  cr: HostChangeRequest | null
  headSha: string | null
  author: string | null
  protected: boolean
  branchMissing: boolean
}

const hostCall = async <T>(fn: () => Promise<T>): Promise<T> => {
  try {
    return await fn()
  } catch (err) {
    if (err instanceof HostError && err.code === 'not_found') throw new HttpError(422, { error: 'import_not_found' })
    if (err instanceof HostError) throw gitlabUnavailable()
    throw err
  }
}

/** Reads the source from the code host (no writes). 422 `import_not_found` when the host does not have it. */
async function resolveSource(deps: ImportDeps, projectId: string, source: BranchImportSource): Promise<Resolved | { problem: 'repo_not_linked' }> {
  const repos = await deps.db.select().from(projectRepos).where(eq(projectRepos.projectId, projectId))
  let repo: RepoRow | undefined
  let number: number | null = null
  if (source.url) {
    const hit = parseChangeRequestUrl(source.url, repos)
    if (!hit) return { problem: 'repo_not_linked' }
    repo = repos.find((r) => r.id === hit.repoId)
    number = hit.number
  } else {
    repo = repos.find((r) => r.id === source.repoId)
    if (!repo) return { problem: 'repo_not_linked' }
  }
  const host = await hostForRepo(deps, repo!)
  if (!host) throw gitlabNotConnected()
  if (!host.branchInfo || !host.changeRequestForBranch || !host.readChangeRequest) throw invalidState('not_supported')
  const ref = repoRef(repo!)
  let cr: HostChangeRequest | null
  let branch: string
  if (number !== null) {
    cr = await hostCall(() => host.readChangeRequest!(ref, number!))
    branch = cr.sourceBranch
  } else {
    branch = source.branch!
    cr = await hostCall(() => host.changeRequestForBranch!(ref, branch))
  }
  let info: Awaited<ReturnType<NonNullable<CodeHost['branchInfo']>>> | null = null
  try {
    info = await host.branchInfo(ref, branch)
  } catch (err) {
    if (!(err instanceof HostError) || err.code !== 'not_found') throw err instanceof HostError ? gitlabUnavailable() : err
  }
  if (!info && !cr) throw new HttpError(422, { error: 'import_not_found' })
  return {
    repo: repo!,
    host,
    branch,
    cr,
    headSha: info?.sha ?? cr?.headSha ?? null,
    author: cr?.author ?? info?.author ?? null,
    protected: info?.protected ?? false,
    branchMissing: !info,
  }
}

/** Branch names Yoda never takes over: its own, release and stream branches (whatever the host protects). */
const OWN = /^(?:yoda|stream|release|releases)\//i

/** What blocks importing `r` into `workItemId` (null: a new item). Reads the database; the import re-checks under its locks. */
async function problemsOf(db: Conn, r: Resolved, workItemId: string | null): Promise<BranchImportProblem[]> {
  const out: BranchImportProblem[] = []
  if (r.cr && r.cr.sourceRepoExternalId !== r.repo.externalId) out.push('fork')
  if (!IMPORT_BRANCH.test(r.branch)) out.push('release_branch')
  if (r.branch === r.repo.defaultBranch || r.branch === r.cr?.targetBranch) out.push('default_branch')
  if (r.protected) out.push('protected_branch')
  if (OWN.test(r.branch)) out.push(/^yoda\//i.test(r.branch) ? 'linked_elsewhere' : 'release_branch')
  if (r.branchMissing) out.push('branch_missing')
  if (r.cr && CHANGE_REQUEST_STATES[r.cr.state] !== 'opened') out.push('mr_not_open')
  const other = workItemId ? ne(workItemRepos.workItemId, workItemId) : undefined
  const [taken] = await db
    .select({ w: workItemRepos.workItemId })
    .from(workItemRepos)
    .where(and(eq(workItemRepos.repoId, r.repo.id), eq(workItemRepos.importedBranch, r.branch), other))
    .limit(1)
  const otherMr = workItemId ? ne(mergeRequests.workItemId, workItemId) : undefined
  const [mrTaken] = await db
    .select({ w: mergeRequests.workItemId })
    .from(mergeRequests)
    .where(
      and(
        eq(mergeRequests.repoId, r.repo.id),
        isNotNull(mergeRequests.workItemId),
        otherMr,
        r.cr ? sql`(${mergeRequests.mrIid} = ${r.cr.number} or (${mergeRequests.sourceBranch} = ${r.branch} and ${mergeRequests.state} = 'opened'))` : sql`${mergeRequests.sourceBranch} = ${r.branch} and ${mergeRequests.state} = 'opened'`,
      ),
    )
    .limit(1)
  if ((taken || mrTaken) && !out.includes('linked_elsewhere')) out.push('linked_elsewhere')
  return [...new Set(out)]
}

const writableRepo = async (db: Conn, projectId: string, repoId: string) => {
  const [p] = await db.select({ ids: projects.agentWriteRepoIds }).from(projects).where(eq(projects.id, projectId))
  return !!p?.ids.includes(repoId)
}

/** POST /projects/:id/branch-imports/preview: what the host has, and what would block the import. */
export async function previewImport(deps: ImportDeps, me: Me, projectId: string, source: BranchImportSource, workItemId?: string): Promise<BranchImportPreview> {
  await requireImporter(deps.db, me, projectId)
  if (workItemId) {
    const [w] = await deps.db.select({ projectId: workItems.projectId }).from(workItems).where(eq(workItems.id, workItemId))
    if (!w || w.projectId !== projectId) throw notFound()
  }
  const r = await resolveSource(deps, projectId, source)
  if ('problem' in r) throw new HttpError(422, { error: 'import_refused', reason: r.problem })
  const problems = await problemsOf(deps.db, r, workItemId ?? null)
  const base = r.cr?.targetBranch ?? r.repo.defaultBranch
  let commits: BranchImportPreview['commits'] = []
  let commitsTruncated = false
  let files: string[] = []
  let filesTruncated = false
  if (r.headSha && base && r.host.compareDiff && !r.branchMissing) {
    try {
      const cmp = await r.host.compareDiff(repoRef(r.repo), base, r.headSha, FILES_MAX, { mergeBase: true })
      commits = cmp.commits
        .slice(-COMMITS_MAX)
        .reverse()
        .map((c) => ({ sha: c.sha, title: (c.title ?? '').slice(0, 200), author: c.author ?? null }))
      commitsTruncated = cmp.commitsTruncated || cmp.commits.length > COMMITS_MAX
      files = cmp.files.map((f) => f.path)
      filesTruncated = cmp.truncated
    } catch {
      // A compare the host cannot do (a huge branch): the preview shows the branch without its commits.
      commitsTruncated = true
    }
  }
  const state = r.cr ? (CHANGE_REQUEST_STATES[r.cr.state] ?? 'closed') : null
  return BranchImportPreview.parse({
    repoId: r.repo.id,
    pathWithNamespace: r.repo.pathWithNamespace,
    hostType: r.host.type,
    branch: r.branch,
    headSha: r.headSha,
    baseBranch: base,
    mergeRequest:
      r.cr && state
        ? { number: r.cr.number, title: r.cr.title, url: r.cr.url, state, draft: r.cr.draft, author: r.cr.author ?? null, description: r.cr.body.slice(0, 4000) }
        : null,
    author: r.author,
    commits,
    commitsTruncated,
    files,
    filesTruncated,
    problems,
    writable: await writableRepo(deps.db, projectId, r.repo.id),
  })
}

/**
 * The steps an import may start from: from the first up to the workflow's code step, and never past a step holding a
 * policy floor (a floor's approval is never skipped). Empty when the workflow has no code step.
 */
export function importStartSteps(def: WorkflowTemplateDef): WorkflowTemplateDef['steps'] {
  const codeIdx = def.steps.findIndex((s) => s.tasks.some((t) => t.capability === 'code-change'))
  if (codeIdx < 0) return []
  const floors = floorApprovalKeys(def)
  const out: WorkflowTemplateDef['steps'] = []
  for (const step of def.steps.slice(0, codeIdx + 1)) {
    out.push(step)
    if (step.tasks.some((t) => floors.has(t.key))) break
  }
  return out
}

/** GET /work-items/:id/branch-import/steps or the template's (a new item): the steps an import may start from. */
export async function startStepsFor(db: Db, me: Me, at: { workItemId: string } | { projectId: string; templateKey: string }): Promise<ImportStartSteps> {
  if ('workItemId' in at) {
    return db.transaction(async (tx) => {
      const [item] = await tx.select().from(workItems).where(eq(workItems.id, at.workItemId))
      if (!item) throw notFound()
      await requireImporter(tx, me, item.projectId)
      const def = await definitionOf(tx, item)
      return { steps: importStartSteps(def).map((s) => ({ key: s.key, name: s.name })), current: item.currentStepKey }
    })
  }
  await requireImporter(db, me, at.projectId)
  const t = await latestTemplate(db, at.templateKey)
  if (!t) throw notFound()
  return { steps: importStartSteps(t.definition as WorkflowTemplateDef).map((s) => ({ key: s.key, name: s.name })), current: null }
}

/** The CI state of the imported change request now (GitLab: its head pipeline; GitHub: the head commit's checks). */
async function pipelineOf(r: Resolved): Promise<PipelineStatus | null> {
  if (!r.cr) return null
  if (r.cr.pipeline) return r.cr.pipeline
  if (r.host.checksStatus && r.cr.headSha) return r.host.checksStatus(repoRef(r.repo), r.cr.headSha).catch(() => null)
  return null
}

/**
 * Records the import on the locked item: the repo link with the imported branch, the merge request linked to the item
 * (without the "opened" effect: an import is not a finished code task), its pipeline and target, and the event. The
 * unique indexes keep a branch on one item and one branch per item when two imports race.
 */
async function recordImport(ctx: WorkCtx, me: Me, workItemId: string, r: Resolved, pipeline: PipelineStatus | null, startStep: string | null, scope: Awaited<ReturnType<typeof repoScope>>): Promise<string | null> {
  const { tx } = ctx
  const item = await lockItem(tx, workItemId)
  if (item.state !== 'active') throw invalidState()
  const [already] = await tx
    .select({ branch: workItemRepos.importedBranch })
    .from(workItemRepos)
    .where(and(eq(workItemRepos.workItemId, workItemId), isNotNull(workItemRepos.importedBranch)))
  if (already) throw invalidState('already_imported')
  const problems = await problemsOf(tx, r, workItemId)
  if (problems.length) throw new HttpError(422, { error: 'import_refused', reason: problems[0] })
  const baseBranch = await baseBranchFor(tx, item)
  if (baseBranch && r.branch === baseBranch) throw new HttpError(422, { error: 'import_refused', reason: 'release_branch' })
  const values = { importedBranch: r.branch, importedHeadSha: r.headSha, importedAuthor: r.author?.slice(0, 200) ?? null, importedBy: me.id, importedAt: new Date() }
  try {
    await tx
      .insert(workItemRepos)
      .values({ workItemId, repoId: r.repo.id, ...values })
      .onConflictDoUpdate({ target: [workItemRepos.workItemId, workItemRepos.repoId], set: values })
  } catch (err) {
    if ((err as { code?: string }).code === '23505') throw new HttpError(422, { error: 'import_refused', reason: 'linked_elsewhere' })
    throw err
  }
  let mergeRequestId: string | null = null
  if (r.cr) {
    const jobsBefore = ctx.jobs.length
    await upsertMergeRequest(ctx, {
      scope,
      externalId: r.repo.externalId,
      iid: r.cr.number,
      title: r.cr.title,
      url: r.cr.url,
      state: r.cr.state,
      headSha: r.cr.headSha,
      sourceBranch: r.branch,
      description: '',
      sourceProjectId: r.cr.sourceRepoExternalId,
      draft: r.cr.draft,
      linkTo: { repoId: r.repo.id, workItemId },
    })
    // The link is not "a merge request was opened for the code task": the task stays for the runner or a person.
    for (let i = ctx.jobs.length - 1; i >= jobsBefore; i--) if (ctx.jobs[i]!.name === 'gitlab-mr-effect') ctx.jobs.splice(i, 1)
    const [mr] = await tx.select().from(mergeRequests).where(and(eq(mergeRequests.repoId, r.repo.id), eq(mergeRequests.mrIid, r.cr.number)))
    if (mr) {
      mergeRequestId = mr.id
      await tx
        .update(mergeRequests)
        .set({ ...(pipeline ? { pipeline } : {}), ...(r.cr.targetBranch ? { targetBranch: r.cr.targetBranch } : {}), updatedAt: sql`now()` })
        .where(eq(mergeRequests.id, mr.id))
      queueHealth(ctx, [mr.id])
    }
  }
  await recordEvent(ctx, {
    type: 'code.branch_imported',
    projectId: item.projectId,
    workItemId,
    taskId: null,
    payload: {
      repoId: r.repo.id,
      path: r.repo.pathWithNamespace,
      branch: r.branch,
      headSha: r.headSha,
      author: r.author,
      ...(mergeRequestId ? { mergeRequestId, mrIid: r.cr!.number, url: r.cr!.url } : {}),
      ...(startStep ? { startStep } : {}),
    },
  })
  ctx.jobs.push({ name: 'branch-import-summary', id: workItemId })
  return mergeRequestId
}

/** The review comments already on the merge request, as the webhooks record them (bot and portal notes left out). */
async function backfillComments(deps: ImportDeps, me: Me, r: Resolved, mergeRequestId: string | null): Promise<void> {
  if (!r.cr || !mergeRequestId || !r.host.changeRequestComments) return
  let notes: Awaited<ReturnType<NonNullable<CodeHost['changeRequestComments']>>>
  let bot: number | null = null
  try {
    notes = await r.host.changeRequestComments(repoRef(r.repo), r.cr.number, COMMENTS_MAX)
    bot = (await r.host.whoami().catch(() => null))?.id ?? null
  } catch (err) {
    // The import stands; comments made later still arrive by webhook.
    console.warn(`branch-import: could not read the comments of ${r.repo.pathWithNamespace} ${r.cr.number}: ${err instanceof Error ? err.name : 'error'}`)
    return
  }
  if (!notes.length) return
  const scope = await repoScope(deps, r.repo.connectionId)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    for (const n of notes) {
      await recordMrNote(ctx, scope, bot, { host: r.host.type, repoExternalId: r.repo.externalId, mrNumber: r.cr!.number, noteId: n.id, body: n.body, author: n.author, path: n.path, line: n.line, url: n.url })
    }
  })
}

/** The head the person saw must still be the branch's head (someone pushed meanwhile: they look again). */
function checkHead(r: Resolved, seen: string | null): void {
  if (seen && r.headSha && r.headSha.toLowerCase() !== seen.toLowerCase()) throw invalidState('head_moved')
}

/** POST /work-items/:id/branch-import: imports into an existing item, optionally moving it to a start step. */
export async function importBranch(deps: ImportDeps, me: Me, workItemId: string, input: BranchImportInput): Promise<void> {
  const [item] = await deps.db.select().from(workItems).where(eq(workItems.id, workItemId))
  if (!item) throw notFound()
  await requireImporter(deps.db, me, item.projectId)
  if (item.state !== 'active') throw invalidState()
  const r = await resolveSource(deps, item.projectId, input.source)
  if ('problem' in r) throw new HttpError(422, { error: 'import_refused', reason: r.problem })
  checkHead(r, input.headSha)
  const pipeline = await pipelineOf(r)
  const scope = await repoScope(deps, r.repo.connectionId)
  const mergeRequestId = await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    await lockProject(ctx.tx, item.projectId, 'share')
    const locked = await lockItem(ctx.tx, workItemId)
    let start: string | null = null
    if (input.startStep && input.startStep !== locked.currentStepKey) {
      const def = await definitionOf(ctx.tx, locked)
      const allowed = importStartSteps(def)
      if (!allowed.some((s) => s.key === input.startStep)) throw new HttpError(422, { error: 'invalid_state', reason: 'not_a_start_step' })
      start = input.startStep
    }
    const id = await recordImport(ctx, me, workItemId, r, pipeline, start, scope)
    if (start) {
      const def = await definitionOf(ctx.tx, locked)
      const cur = def.steps.findIndex((s) => s.key === locked.currentStepKey)
      const to = def.steps.findIndex((s) => s.key === start)
      // Back to an earlier step is a reopen (a PM or the stream lead); forward passes the steps the branch already did.
      if (to < cur) await reopenWorkItem(ctx, me, workItemId, start)
      else await jumpToStepForImport(ctx, workItemId, start)
    }
    return id
  })
  await backfillComments(deps, me, r, mergeRequestId)
}

/** POST /projects/:id/branch-imports: a new work item from a merge request or branch. Returns its id. */
export async function createItemFromBranch(deps: ImportDeps, me: Me, projectId: string, input: BranchImportCreate): Promise<string> {
  await requireImporter(deps.db, me, projectId)
  const r = await resolveSource(deps, projectId, input.source)
  if ('problem' in r) throw new HttpError(422, { error: 'import_refused', reason: r.problem })
  checkHead(r, input.headSha)
  const problems = await problemsOf(deps.db, r, null)
  if (problems.length) throw new HttpError(422, { error: 'import_refused', reason: problems[0] })
  const t = await latestTemplate(deps.db, input.templateKey)
  if (!t) throw notFound()
  const allowed = importStartSteps(t.definition as WorkflowTemplateDef)
  if (!allowed.length) throw new HttpError(422, { error: 'invalid_state', reason: 'no_code_step' })
  if (input.startStep && !allowed.some((s) => s.key === input.startStep)) throw new HttpError(422, { error: 'invalid_state', reason: 'not_a_start_step' })
  const pipeline = await pipelineOf(r)
  const scope = await repoScope(deps, r.repo.connectionId)
  // Without a choice the item starts at its code step: the branch is the work so far.
  const startStep = input.startStep ?? allowed[allowed.length - 1]!.key
  const title = (input.title ?? r.cr?.title ?? r.branch).slice(0, 200)
  const description = r.cr?.body ? r.cr.body.slice(0, 20000) : ''
  const create = WorkItemCreate.parse({ title, description, priority: input.priority, templateKey: input.templateKey })
  let mergeRequestId: string | null = null
  const workItemId = await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    // Exclusive: two imports of the same branch serialize here (the second sees the first's link).
    await lockProject(ctx.tx, projectId)
    // Only the imported repo is linked: the item's code is that branch.
    const id = await createWorkItem(ctx, me, projectId, create, { repos: [], floor: { signals: true }, startStep })
    mergeRequestId = await recordImport(ctx, me, id, r, pipeline, startStep, scope)
    return id
  })
  await backfillComments(deps, me, r, mergeRequestId)
  return workItemId
}

/**
 * DELETE /work-items/:id/branch-import: forgets the imported branch and its merge request on the item. Nothing changes
 * on the host (the branch, the merge request and its comments stay). The item's code tasks go back to a `yoda/…` branch;
 * its review comments of that merge request stay as a record.
 */
export async function unlinkBranch(deps: ImportDeps, me: Me, workItemId: string): Promise<void> {
  const [item] = await deps.db.select().from(workItems).where(eq(workItems.id, workItemId))
  if (!item) throw notFound()
  await requireImporter(deps.db, me, item.projectId)
  await runWork(deps, { id: me.id, kind: 'person' }, async (ctx) => {
    const { tx } = ctx
    await lockItem(tx, workItemId)
    const [link] = await tx
      .select({ repo: projectRepos, link: workItemRepos })
      .from(workItemRepos)
      .innerJoin(projectRepos, eq(projectRepos.id, workItemRepos.repoId))
      .where(and(eq(workItemRepos.workItemId, workItemId), isNotNull(workItemRepos.importedBranch)))
    if (!link) throw invalidState('not_imported')
    const branch = link.link.importedBranch!
    await tx
      .update(workItemRepos)
      .set({ importedBranch: null, importedHeadSha: null, importedAuthor: null, importedBy: null, importedAt: null })
      .where(and(eq(workItemRepos.workItemId, workItemId), eq(workItemRepos.repoId, link.repo.id)))
    const unlinked = await tx
      .update(mergeRequests)
      .set({ workItemId: null, updatedAt: sql`now()` })
      .where(and(eq(mergeRequests.workItemId, workItemId), eq(mergeRequests.repoId, link.repo.id), eq(mergeRequests.sourceBranch, branch)))
      .returning({ id: mergeRequests.id, mrIid: mergeRequests.mrIid })
    await recordEvent(ctx, {
      type: 'code.branch_unlinked',
      projectId: item.projectId,
      workItemId,
      taskId: null,
      payload: { repoId: link.repo.id, path: link.repo.pathWithNamespace, branch, mergeRequestIds: unlinked.map((m) => m.id), mrIids: unlinked.map((m) => m.mrIid) },
    })
  })
}

/** The item's imported branch (one at most), for the runner's pack and the claim check. */
export async function importedBranchOf(db: Conn, workItemId: string): Promise<{ repoId: string; branch: string; headSha: string | null; author: string | null } | null> {
  const [row] = await db
    .select({ repoId: workItemRepos.repoId, branch: workItemRepos.importedBranch, headSha: workItemRepos.importedHeadSha, author: workItemRepos.importedAuthor })
    .from(workItemRepos)
    .where(and(eq(workItemRepos.workItemId, workItemId), isNotNull(workItemRepos.importedBranch)))
  return row ? { repoId: row.repoId, branch: row.branch!, headSha: row.headSha, author: row.author } : null
}

/**
 * Why a runner may not take the item's code task because of its imported branch (null: it may): an older runner
 * (`runner_too_old`, it would push a `yoda/…` branch), or a repo the project does not let the AI write
 * (`import_not_writable`: people push to it).
 */
export async function importBlocksRunner(db: Conn, item: { id: string; projectId: string }, runnerVersion: string | null): Promise<'runner_too_old' | 'import_not_writable' | null> {
  const imported = await importedBranchOf(db, item.id)
  if (!imported) return null
  if (!runnerReaches(runnerVersion, RUNNER_IMPORT_VERSION)) return 'runner_too_old'
  if (!(await writableRepo(db, item.projectId, imported.repoId))) return 'import_not_writable'
  return null
}

/** The item's Code card entry (`WorkItemCode.imported`). */
export async function importedView(db: Conn, item: { id: string; projectId: string }): Promise<ImportedBranch | null> {
  const [row] = await db
    .select({ link: workItemRepos, path: projectRepos.pathWithNamespace, byName: people.displayName })
    .from(workItemRepos)
    .innerJoin(projectRepos, eq(projectRepos.id, workItemRepos.repoId))
    .leftJoin(people, eq(people.id, workItemRepos.importedBy))
    .where(and(eq(workItemRepos.workItemId, item.id), isNotNull(workItemRepos.importedBranch)))
  if (!row) return null
  const [summary] = await db
    .select({ id: knowledgeEntries.id })
    .from(knowledgeEntries)
    .where(and(eq(knowledgeEntries.workItemId, item.id), eq(knowledgeEntries.sourceRef, summaryRef(item.id)), sql`${knowledgeEntries.supersededAt} is null`))
    .limit(1)
  return {
    repoId: row.link.repoId,
    pathWithNamespace: row.path,
    branch: row.link.importedBranch!,
    headSha: row.link.importedHeadSha,
    author: row.link.importedAuthor,
    importedById: row.link.importedBy,
    importedByName: row.byName ?? null,
    importedAt: (row.link.importedAt ?? new Date(0)).toISOString(),
    writable: await writableRepo(db, item.projectId, row.link.repoId),
    summaryEntryId: summary?.id ?? null,
  }
}

/** GET /projects/:id/repos/:repoId/branches?q=: branch names for the import picker (DEV/PM/admin). */
export async function searchBranches(deps: ImportDeps, me: Me, projectId: string, repoId: string, q: string): Promise<string[]> {
  await requireImporter(deps.db, me, projectId)
  const [repo] = await deps.db.select().from(projectRepos).where(and(eq(projectRepos.id, repoId), eq(projectRepos.projectId, projectId)))
  if (!repo) throw notFound()
  const host = await hostForRepo(deps, repo)
  if (!host) throw gitlabNotConnected()
  if (!host.listBranches) return []
  const names = await hostCall(() => host.listBranches!(repoRef(repo), q.slice(0, 100), 50))
  return names.filter((n) => n !== repo.defaultBranch && !OWN.test(n))
}

const summaryRef = (workItemId: string) => `branch-import:${workItemId}`

const SUMMARY_SYSTEM = `You read a git branch that a developer started outside the team's work tracker, so that an AI
developer can continue it. You get the merge request (if any), its commits and its diff against the base branch.
Write a short Markdown summary for that developer: what the branch already does (by area or file), what looks
unfinished or left as TODO, and anything risky to keep in mind. Do not invent anything that is not in the input. Write
in English, under 300 words.`

/**
 * Job `branch-import-summary` `{ id: workItemId }`: a draft knowledge entry on the item saying what the imported branch
 * already does (its commits and files), written by the AI when the project allows AI and the item is not a sensitive
 * defect, else the plain list. Runners read it in the context pack; a person may verify it.
 */
export async function summarizeImport(deps: ImportDeps, run: Pick<JobRun, 'id'>): Promise<void> {
  const workItemId = run.id
  const [row] = await deps.db
    .select({ item: workItems, link: workItemRepos, repo: projectRepos, noAi: projects.noAi })
    .from(workItemRepos)
    .innerJoin(workItems, eq(workItems.id, workItemRepos.workItemId))
    .innerJoin(projectRepos, eq(projectRepos.id, workItemRepos.repoId))
    .innerJoin(projects, eq(projects.id, workItems.projectId))
    .where(and(eq(workItemRepos.workItemId, workItemId), isNotNull(workItemRepos.importedBranch)))
  if (!row?.link.importedHeadSha) return
  const host = await hostForRepo(deps, row.repo)
  if (!host?.compareDiff) return
  const [mr] = await deps.db
    .select()
    .from(mergeRequests)
    .where(and(eq(mergeRequests.workItemId, workItemId), eq(mergeRequests.repoId, row.repo.id), eq(mergeRequests.sourceBranch, row.link.importedBranch!)))
    .limit(1)
  const base = mr?.targetBranch ?? row.repo.defaultBranch
  if (!base) return
  let cmp: Awaited<ReturnType<NonNullable<CodeHost['compareDiff']>>>
  try {
    cmp = await host.compareDiff(repoRef(row.repo), base, row.link.importedHeadSha, FILES_MAX, { mergeBase: true })
  } catch (err) {
    console.warn(`branch-import-summary ${workItemId}: compare failed: ${err instanceof Error ? err.name : 'error'}`)
    return
  }
  const commitLines = cmp.commits.slice(-COMMITS_MAX).map((c) => `- ${c.sha.slice(0, 10)} ${(c.title ?? '').slice(0, 200)}${c.author ? ` (${c.author})` : ''}`)
  const fileLines = cmp.files.map((f) => `- ${f.status} ${f.path}`)
  const plain = [
    `Branch \`${row.link.importedBranch}\` of ${row.repo.pathWithNamespace}, against \`${base}\`${row.link.importedAuthor ? `, by ${row.link.importedAuthor}` : ''}.`,
    '',
    `## Commits${cmp.commitsTruncated ? ' (cut off)' : ''}`,
    '',
    ...(commitLines.length ? commitLines : ['- (none)']),
    '',
    `## Files${cmp.truncated ? ' (cut off)' : ''}`,
    '',
    ...(fileLines.length ? fileLines : ['- (none)']),
  ].join('\n')
  let body = plain
  const sensitive = (await sensitiveDefectIds(deps.db, [workItemId])).has(workItemId)
  if (!row.noAi && !sensitive && deps.ai?.available('fast')) {
    let diff = ''
    for (const f of cmp.files) {
      if (diff.length > SUMMARY_DIFF_CHARS) break
      diff += `\n--- ${f.path} (${f.status})\n${f.diff.slice(0, 8000)}`
    }
    try {
      const out = await deps.ai.generateText({
        feature: 'branch-import-summary',
        job: 'fast',
        projectId: row.item.projectId,
        system: SUMMARY_SYSTEM,
        prompt: [
          mr ? `Merge request: ${mr.title}` : 'No merge request yet.',
          '',
          plain,
          '',
          '## Diff (may be cut off)',
          '```diff',
          diff.slice(0, SUMMARY_DIFF_CHARS),
          '```',
        ].join('\n'),
        maxOutputTokens: 1200,
      })
      if (out.text.trim()) body = `${out.text.trim()}\n\n---\n\n${plain}`
    } catch (err) {
      console.warn(`branch-import-summary ${workItemId}: AI summary failed, the list stands: ${err instanceof Error ? err.name : 'error'}`)
    }
  }
  await runWork(deps, { id: null, kind: 'system' }, async (ctx) => {
    await createAiEntryOnce(ctx, null, {
      scope: 'work_item',
      projectId: row.item.projectId,
      workItemId,
      type: 'document',
      title: IMPORT_SUMMARY_TITLE,
      body,
      noAi: row.noAi,
      sourceRef: summaryRef(workItemId),
    })
  })
}
