import { resolveBranchName, splitAgentResult, type AgentResult, type Me, type ResolutionReport } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { agentSubmit, claimAgentTask, getAgentContextPack } from '../src/agent-tasks/runs.js'
import type { CodeHost } from '../src/code-hosts/host.js'
import { confirmBlockedOf, confirmResolution, markManual, recheckResolution, rejectResolution, requestResolution, resolutionView, runResolutionApply } from '../src/conflicts/service.js'
import {
  agentTasks,
  conflictResolutions,
  events,
  infraProdReadiness,
  mergeRequests,
  notifications,
  people,
  projectMembers,
  projectRepos,
  projects,
  releaseItems,
  releaseTrains,
  releases,
  runners,
  streams,
  tasks,
  workItemRepos,
  workItems,
} from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { reaches } from '../src/releases/gate.js'
import { holdItem } from '../src/releases/service.js'
import { createTrain, listTrains, patchTrain, runTrainTick } from '../src/releases/trains.js'
import { releaseView } from '../src/releases/view.js'
import type { RunnerCtx } from '../src/runners/claims.js'
import { openMergeRequest } from '../src/runners/merge-requests.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { runWork } from '../src/work/context.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDb, testDeps } from './helpers.js'

// Large projects phase D: assisted conflict resolution (a runner agent proposes, a person confirms or overrides, Yoda
// applies through the host's sha-pinned merge) and release trains (schedule, candidates, carry-over, notifications).

const host = {
  type: 'gitlab' as const,
  changeRequestHealth: vi.fn(),
  changeRequestFiles: vi.fn(),
  mergeChangeRequest: vi.fn(),
  branchHead: vi.fn(),
  openChangeRequest: vi.fn(),
  compareDiff: vi.fn(),
  closeChangeRequest: vi.fn(),
  getChangeRequest: vi.fn(),
}

let branches: Record<string, string> = {}

vi.mock('../src/code-hosts/connections.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/code-hosts/connections.js')>()
  return { ...real, hostForRepo: async () => host as unknown as CodeHost }
})

let deps: AppDeps
let pm: Me
let dev: Me
let dev2: Me
let qc: Me
let lead: Me
let projectId: string
let repoId: string
let templateId: string

const db = () => testDb()
const act = <T>(me: Me, fn: Parameters<typeof runWork<T>>[2]) => runWork(deps, { id: me.id, kind: 'person' }, fn)
const drain = () => (deps.jobs as InlineJobQueue).drain()
const sha = (c: string) => c.repeat(40)

async function person(username: string): Promise<Me> {
  const [p] = await (await db()).insert(people).values({ keycloakSub: `sub-${username}`, username, displayName: username, email: `${username}@example.test`, lastSeenStaff: true }).returning()
  return meFromPerson(p!)
}

async function runner(who: Me, version = '1.46.0'): Promise<RunnerCtx> {
  const { hash, prefix } = newRunnerToken()
  const [r] = await deps.db
    .insert(runners)
    .values({ name: `${who.username}-${prefix}`, kind: 'server', ownerId: who.id, accountType: 'api-key', capabilities: ['agent', 'agent-write'], version, mode: 'unattended', maxConcurrent: 4, tokenHash: hash, tokenPrefix: prefix, createdBy: who.id })
    .returning()
  return { runner: r!, owner: who }
}

async function item(title: string, o: { streamId?: string | null; step?: string } = {}): Promise<string> {
  const [w] = await (await db())
    .insert(workItems)
    .values({ projectId, templateId, title, ownerId: pm.id, currentStepKey: o.step ?? 'dev', streamId: o.streamId ?? null, requestType: 'bug' })
    .returning()
  await (await db()).insert(workItemRepos).values({ workItemId: w!.id, repoId })
  return w!.id
}

let iid = 0
async function mr(workItemId: string, o: { conflicts?: boolean; headSha?: string; state?: string } = {}): Promise<string> {
  iid++
  const [m] = await (await db())
    .insert(mergeRequests)
    .values({
      repoId,
      mrIid: iid,
      workItemId,
      title: `MR ${iid}`,
      url: `https://code.example/lab/app/-/merge_requests/${iid}`,
      state: o.state ?? 'opened',
      sourceBranch: `yoda/${workItemId.replace(/-/g, '').slice(0, 8)}-fix-${iid}`,
      headSha: o.headSha ?? sha(String(iid % 10)),
      pipeline: 'success',
      targetBranch: 'main',
      changedFiles: ['src/a.ts'],
      hasConflicts: o.conflicts ?? true,
      healthCheckedAt: new Date(),
    })
    .returning()
  return m!.id
}

/** The item's code by `dev`, its code review approved by `qc` of `heads` (default: the open MRs' heads now). */
async function reviewed(workItemId: string, heads?: Record<string, string>): Promise<void> {
  const d = await db()
  const base = { workItemId, projectId, stepKey: 'dev', attempt: 1 }
  const [impl] = await d.insert(tasks).values({ ...base, type: 'ai', role: 'DEV', executor: 'ai', state: 'accepted', templateTaskKey: 'implement', assigneeId: dev.id }).returning()
  await d.insert(events).values({ projectId, workItemId, taskId: impl!.id, type: 'task.created', actorKind: 'system', payload: {} })
  await d.insert(events).values({ projectId, workItemId, taskId: impl!.id, type: 'task.accepted', actorKind: 'system', payload: {} })
  const open = await d.select().from(mergeRequests).where(and(eq(mergeRequests.workItemId, workItemId), eq(mergeRequests.state, 'opened')))
  const h = heads ?? Object.fromEntries(open.map((m) => [m.id, m.headSha!]))
  const [rev] = await d.insert(tasks).values({ ...base, type: 'review', role: 'DEV', executor: 'human', state: 'accepted', templateTaskKey: 'review-code', assigneeId: qc.id, result: { decision: 'approve' } as never }).returning()
  await d.insert(events).values({ projectId, workItemId, taskId: rev!.id, type: 'task.created', actorKind: 'system', payload: {} })
  await d.insert(events).values({ projectId, workItemId, taskId: rev!.id, type: 'task.accepted', actorKind: 'person', actorId: qc.id, payload: { heads: h } })
}

const resolution = async (id: string) => (await (await db()).select().from(conflictResolutions).where(eq(conflictResolutions.id, id)))[0]!
const typesOf = async (prefix: string) => (await (await db()).select({ t: events.type }).from(events).where(eq(events.projectId, projectId))).map((e) => e.t).filter((t) => t.startsWith(prefix))

function report(over: Partial<ResolutionReport> = {}): ResolutionReport {
  return {
    headSha: sha('c'),
    itemSha: sha('1'),
    targetSha: sha('b'),
    conflicted: ['src/a.ts'],
    notes: [{ path: 'src/a.ts', note: 'kept both: the new dose check and main\'s rounding' }],
    checks: { status: 'passing', profile: 'repo', checks: [{ name: 'test', command: 'pnpm test', ok: true, output: 'ok' }], retries: 0, evidence: [] },
    sandbox: 'container',
    checksOnly: false,
    delta: delta(['src/a.ts']),
    ...over,
  }
}

/** A resolution delta (against git's own merge) touching `files`; each shows the conflict markers resolved. */
function delta(files: string[], truncated = false): NonNullable<ResolutionReport['delta']> {
  const diff = files
    .map((f) => `diff --git a/${f} b/${f}\nindex 1111111..2222222 100644\n--- a/${f}\n+++ b/${f}\n@@ -1,5 +1 @@\n-<<<<<<< ours\n-x\n-=======\n-y\n->>>>>>> theirs\n+xy\n`)
    .join('')
  return { files, diff, truncated }
}

/** The host's compare: `item→head` lists `changed`, the target's side lists `theirs`; `commits` for edits. */
function compareWith(o: { changed?: string[]; theirs?: string[]; commits?: { sha: string; emails: string[] }[]; truncated?: boolean } = {}) {
  const f = (path: string) => ({ path, oldPath: null, status: 'modified' as const, diff: '@@ -1 +1 @@\n-a\n+b' })
  host.compareDiff.mockImplementation(async (_r: unknown, _from: string, to: string, _max: number, opts?: { mergeBase?: boolean }) => ({
    files: (opts?.mergeBase ? (o.theirs ?? ['docs/z.md', 'src/a.ts']) : (o.changed ?? ['docs/z.md', 'src/a.ts'])).map(f),
    truncated: o.truncated ?? false,
    commits: o.commits ?? [],
    commitsTruncated: false,
  }))
}

const result = (r: ResolutionReport, confidence: 'high' | 'medium' | 'low' = 'high'): AgentResult => ({
  ...splitAgentResult(`src/a.ts: kept both\n<!--yoda-result {"summary":"Resolved 1 file","confidence":"${confidence}"}-->`, { withPatch: false }),
  resolution: r,
})

/** dev asks; dev's 1.46 runner claims, pushes, opens the resolution MR and submits `r`. */
async function proposed(mrId: string, r: ResolutionReport = report(), confidence: 'high' | 'medium' | 'low' = 'high', owner: Me = dev): Promise<string> {
  const id = await requestResolution(deps, dev, mrId)
  const row = await resolution(id)
  const rc = await runner(owner)
  const { runId } = await claimAgentTask(deps, rc, row.agentTaskId!)
  await openMergeRequest(deps, rc, { runId, repoId, sourceBranch: row.branch, commit: r.headSha, title: 'Resolve', description: 'x' })
  await agentSubmit(deps, rc, { runId, text: 'Resolved.', agent: result(r, confidence), branch: row.branch })
  branches[row.branch] = r.headSha
  return id
}

beforeEach(async () => {
  const d = await db()
  await resetDb(d)
  deps = await testDeps()
  for (const f of Object.values(host)) if (typeof f === 'function') f.mockReset()
  host.changeRequestHealth.mockImplementation(async (_r: unknown, n: number) => ({ targetBranch: 'main', behindBy: 0, conflicts: false, headSha: null, state: 'opened' }))
  host.changeRequestFiles.mockResolvedValue({ headSha: 'x', files: ['src/a.ts'] })
  branches = { main: sha('b') }
  host.branchHead.mockImplementation(async (_r: unknown, b: string) => branches[b] ?? sha('0'))
  host.openChangeRequest.mockImplementation(async () => ({ number: 900, url: 'https://code.example/lab/app/-/merge_requests/900', state: 'opened', headSha: null }))
  compareWith()
  host.closeChangeRequest.mockResolvedValue(undefined)
  host.mergeChangeRequest.mockImplementation(async () => ({ sha: sha('d') }))
  pm = await person('pm')
  dev = await person('dev')
  dev2 = await person('dev2')
  qc = await person('qc')
  lead = await person('lead')
  const [p] = await d.insert(projects).values({ name: 'Lab' }).returning()
  projectId = p!.id
  await d.insert(projectMembers).values([
    { projectId, personId: pm.id, roles: ['PM'] },
    { projectId, personId: dev.id, roles: ['DEV'] },
    { projectId, personId: dev2.id, roles: ['DEV'] },
    { projectId, personId: qc.id, roles: ['QC'] },
    { projectId, personId: lead.id, roles: ['SA'] },
  ])
  const [repo] = await d.insert(projectRepos).values({ projectId, externalId: 7, pathWithNamespace: 'lab/app', webUrl: 'https://code.example/lab/app', defaultBranch: 'main' }).returning()
  repoId = repo!.id
  // Agents may write this repo (the project's agent-write list); a resolution needs it like any write task.
  await d.update(projects).set({ agentWriteRepoIds: [repoId] }).where(eq(projects.id, projectId))
  templateId = (await latestTemplate(d, 'bug-fix'))!.id
  await d.insert(infraProdReadiness).values({ repoId, environment: 'production', branch: 'main', ok: true, detail: [], checkedBy: pm.id })
})

afterEach(async () => {
  await drain()
})

describe('phase D: asking for a resolution', () => {
  it('a DEV asks; the runner task writes only its resolve branch; one live resolution per merge request', async () => {
    const w = await item('Dose check')
    const m = await mr(w)
    const clean = await mr(await item('Clean'), { conflicts: false })
    await expect(requestResolution(deps, qc, m)).rejects.toMatchObject({ statusCode: 403 })
    await expect(requestResolution(deps, dev, clean)).rejects.toMatchObject({ statusCode: 409, body: { reason: 'no_conflicts' } })
    const id = await requestResolution(deps, dev, m)
    const r = await resolution(id)
    expect(r).toMatchObject({ state: 'requested', attempt: 1, branch: resolveBranchName(w, 1), targetBranch: 'main', requestedBy: dev.id })
    const [task] = await deps.db.select().from(agentTasks).where(eq(agentTasks.id, r.agentTaskId!))
    expect(task).toMatchObject({ presetKey: 'resolve-conflicts', writeRepoId: repoId, writeBranch: resolveBranchName(w, 1), writeApprovedBy: dev.id, state: 'queued', workItemId: w })
    expect(task!.goal).toContain(`!${(await (await db()).select().from(mergeRequests).where(eq(mergeRequests.id, m)))[0]!.mrIid}`)
    await expect(requestResolution(deps, dev, m)).rejects.toMatchObject({ statusCode: 409, body: { reason: 'resolution_in_flight' } })
    expect(await typesOf('conflict.')).toEqual(['conflict.resolution_requested'])
  })

  it('the repo must be on the project\'s agent-write list, as for any write task', async () => {
    const m = await mr(await item('Dose check'))
    await (await db()).update(projects).set({ agentWriteRepoIds: [] }).where(eq(projects.id, projectId))
    await expect(requestResolution(deps, dev, m)).rejects.toMatchObject({ statusCode: 409, body: { reason: 'repo_write_not_allowed' } })
    // Taken off the list after the request: no runner may take it.
    await (await db()).update(projects).set({ agentWriteRepoIds: [repoId] }).where(eq(projects.id, projectId))
    const id = await requestResolution(deps, dev, m)
    await (await db()).update(projects).set({ agentWriteRepoIds: [] }).where(eq(projects.id, projectId))
    await expect(claimAgentTask(deps, await runner(dev), (await resolution(id)).agentTaskId!)).rejects.toMatchObject({ statusCode: 409 })
  })

  it('only a 1.46 runner claims it; its pack names the branches and the sandbox policy', async () => {
    const m = await mr(await item('Dose check'))
    const id = await requestResolution(deps, dev, m)
    const r = await resolution(id)
    await expect(claimAgentTask(deps, await runner(dev, '1.45.0'), r.agentTaskId!)).rejects.toMatchObject({ statusCode: 409 })
    const rc = await runner(dev)
    const { runId } = await claimAgentTask(deps, rc, r.agentTaskId!)
    const pack = await getAgentContextPack(deps, rc, runId)
    expect(pack.agent.resolve).toEqual({ itemBranch: r.itemBranch, targetBranch: 'main', checksOnly: false, itemSha: null, targetSha: null })
    expect(pack.agent.write).toMatchObject({ repoId, branch: r.branch })
    expect(pack.code.checks).toEqual({ allowUnsandboxed: false, previewHosts: [] })
  })
})

describe('phase D: the proposal', () => {
  it('the resolution MR goes into the item branch; passing sandboxed checks make it proposed and people are told', async () => {
    const w = await item('Dose check')
    const m = await mr(w)
    await reviewed(w)
    const id = await proposed(m)
    const [call] = host.openChangeRequest.mock.calls
    expect(call![1]).toMatchObject({ sourceBranch: resolveBranchName(w, 1), targetBranch: (await resolution(id)).itemBranch })
    expect((call![1] as { body: string }).body).toContain('only after a person confirms')
    const r = await resolution(id)
    expect(r).toMatchObject({ state: 'proposed', headSha: sha('c'), itemSha: sha('1'), targetSha: sha('b'), confidence: 'high', conflicted: ['src/a.ts'], resolutionMr: { iid: 900 } })
    expect(r.checks).toMatchObject({ sha: sha('c'), status: 'passing', sandbox: 'container' })
    const told = await deps.db.select().from(notifications).where(eq(notifications.kind, 'proposal_pending'))
    expect(told.map((n) => n.personId).sort()).toEqual([dev.id].sort())
    expect(told[0]!.link).toBe(`/conflict-resolutions/${id}`)
    // Merge request health carries it.
    const view = await releaseView(deps.db, pm, (await act(pm, async (ctx) => {
      const [rel] = await ctx.tx.insert(releases).values({ projectId, version: '0.1.0' }).returning()
      await ctx.tx.insert(releaseItems).values({ releaseId: rel!.id, workItemId: w })
      return rel!.id
    })))
    expect(view.items[0]!.mrs[0]!.health.resolution).toEqual({ id, state: 'proposed' })
  })

  it('the view: the resolution delta (against git\'s own merge) with its notes; confirm only for someone independent', async () => {
    const w = await item('Dose check')
    const m = await mr(w)
    branches[(await (await db()).select().from(mergeRequests).where(eq(mergeRequests.id, m)))[0]!.sourceBranch] = sha('1')
    await reviewed(w)
    const id = await proposed(m)
    expect((await resolution(id))).toMatchObject({ agentHeadSha: sha('c'), delta: { sha: sha('c'), files: ['src/a.ts'], truncated: false } })
    const v = await resolutionView(deps, pm, id)
    // Exactly the delta: the target's own changes (docs/z.md) are not part of what a person confirms.
    expect(v.files.map((f) => f.path)).toEqual(['src/a.ts'])
    expect(v.files[0]).toMatchObject({ conflicted: true, status: 'modified', note: expect.stringContaining('kept both'), diff: expect.stringContaining('-<<<<<<< ours') })
    expect(v.resolution).toMatchObject({ diffSource: 'delta', scope: { known: true, outside: [] } })
    // The scope is checked on the host too: the item → head files against the target's side.
    expect(host.compareDiff).toHaveBeenCalledWith(expect.anything(), sha('1'), sha('b'), 3000, { mergeBase: true })
    expect(v.resolution).toMatchObject({ state: 'proposed', confirmBlocked: null, can: { confirm: true, reject: true, manual: true, recheck: true } })
    expect(v.resolution.checks).toMatchObject({ current: true, status: 'passing' })
    // dev implemented the item: never confirms its resolution.
    expect((await resolutionView(deps, dev, id)).resolution).toMatchObject({ confirmBlocked: 'not_independent', can: { confirm: false } })
  })

  it.each([
    ['failing checks', report({ checks: { status: 'failing', profile: 'repo', checks: [{ name: 'test', command: 'x', ok: false, output: 'boom' }], retries: 0, evidence: [] } }), 'high', 'checks_failed'],
    ['checks outside a sandbox', report({ sandbox: 'off', checks: { status: 'not_run', profile: 'none', checks: [], retries: 0, evidence: [] } }), 'high', 'checks_unsandboxed'],
    ['no checks run', report({ checks: { status: 'not_run', profile: 'none', checks: [], retries: 0, evidence: [] } }), 'high', 'checks_not_run'],
    ['an unsure agent', report(), 'low', 'low_confidence'],
  ] as const)('%s: needs attention, never confirmable', async (_label, r, confidence, reason) => {
    const w = await item('Dose check')
    const m = await mr(w)
    const id = await proposed(m, r, confidence)
    expect(await resolution(id)).toMatchObject({ state: 'needs_attention', reason })
    await expect(confirmResolution(deps, pm, id, { headSha: r.headSha, itemSha: sha('1') })).rejects.toMatchObject({ statusCode: 409, body: { reason } })
  })

  it('a run that ends without a result fails the resolution; a new attempt is then allowed', async () => {
    const m = await mr(await item('Dose check'))
    const id = await requestResolution(deps, dev, m)
    await deps.db.update(agentTasks).set({ state: 'expired' }).where(eq(agentTasks.id, (await resolution(id)).agentTaskId!))
    expect((await resolutionView(deps, pm, id)).resolution).toMatchObject({ state: 'failed', reason: 'run_expired' })
    const again = await requestResolution(deps, dev, m)
    expect(await resolution(again)).toMatchObject({ attempt: 2, state: 'requested' })
    expect((await resolution(id)).state).toBe('superseded')
  })
})

describe('phase D: confirm and apply', () => {
  async function ready(): Promise<{ w: string; m: string; id: string; itemBranch: string }> {
    const w = await item('Dose check')
    const m = await mr(w, { headSha: sha('1') })
    await reviewed(w)
    const id = await proposed(m)
    const itemBranch = (await resolution(id)).itemBranch
    branches[itemBranch] = sha('1')
    return { w, m, id, itemBranch }
  }

  it('confirm binds the commits shown; Yoda merges exactly that head into the item branch and the review still counts', async () => {
    const { w, m, id, itemBranch } = await ready()
    await expect(confirmResolution(deps, dev, id, { headSha: sha('c'), itemSha: sha('1') })).rejects.toMatchObject({ statusCode: 403, body: { reason: 'not_independent' } })
    await expect(confirmResolution(deps, qc, id, { headSha: sha('c'), itemSha: sha('1') })).rejects.toMatchObject({ statusCode: 403, body: { reason: 'role' } })
    await expect(confirmResolution(deps, pm, id, { headSha: sha('e'), itemSha: sha('1') })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'stale_resolution' } })
    branches[itemBranch] = sha('9')
    await expect(confirmResolution(deps, pm, id, { headSha: sha('c'), itemSha: sha('1') })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'item_moved' } })
    branches[itemBranch] = sha('1')
    host.mergeChangeRequest.mockImplementation(async () => {
      branches[itemBranch] = sha('d')
      return { sha: sha('d') }
    })
    await confirmResolution(deps, pm, id, { headSha: sha('c'), itemSha: sha('1') })
    expect((await resolution(id)).state).toBe('applying')
    await drain()
    expect(host.mergeChangeRequest).toHaveBeenCalledWith(expect.anything(), 900, sha('c'))
    const r = await resolution(id)
    expect(r).toMatchObject({ state: 'applied', confirmation: { by: pm.id, headSha: sha('c'), itemSha: sha('1'), appliedSha: sha('d') } })
    expect(await typesOf('conflict.')).toEqual(expect.arrayContaining(['conflict.resolution_confirmed', 'conflict.resolution_applied']))
    const [applied] = await (await db()).select().from(events).where(eq(events.type, 'conflict.resolution_applied'))
    expect(applied).toMatchObject({ actorId: pm.id, payload: expect.objectContaining({ itemBefore: sha('1'), itemAfter: sha('d') }) })
    // The item MR is now at the merge commit; qc's review of sha('1') reaches it through the applied resolution.
    expect((await (await db()).select().from(mergeRequests).where(eq(mergeRequests.id, m)))[0]!.headSha).toBe(sha('d'))
    const relId = await act(pm, async (ctx) => {
      const [rel] = await ctx.tx.insert(releases).values({ projectId, version: '0.1.0' }).returning()
      await ctx.tx.insert(releaseItems).values({ releaseId: rel!.id, workItemId: w })
      return rel!.id
    })
    await (await db()).update(mergeRequests).set({ hasConflicts: false }).where(eq(mergeRequests.id, m))
    expect((await releaseView(deps.db, pm, relId)).items[0]).toMatchObject({ status: 'ready_to_merge', gate: null })
  })

  it('a push after the confirmation, or an expired one, stops the apply', async () => {
    const { id } = await ready()
    await confirmResolution(deps, pm, id, { headSha: sha('c'), itemSha: sha('1') })
    branches[(await resolution(id)).branch] = sha('e')
    await drain()
    expect(host.mergeChangeRequest).not.toHaveBeenCalled()
    expect(await resolution(id)).toMatchObject({ state: 'needs_attention', reason: 'head_moved', confirmation: null })

    // A confirmation older than its hour (the job was late): nothing merges.
    const second = await ready()
    const expired = { by: pm.id, at: new Date(Date.now() - 2 * 3600_000).toISOString(), expiresAt: new Date(Date.now() - 3600_000).toISOString(), headSha: sha('c'), itemSha: sha('1') }
    await (await db()).update(conflictResolutions).set({ state: 'applying', confirmation: expired }).where(eq(conflictResolutions.id, second.id))
    await runResolutionApply(deps, { id: second.id })
    expect(host.mergeChangeRequest).not.toHaveBeenCalled()
    expect(await resolution(second.id)).toMatchObject({ state: 'proposed', reason: 'confirmation_expired' })
    expect(await typesOf('conflict.resolution_apply_stopped')).toHaveLength(2)
  })

  it('a resolution that changes files beyond the conflicted ones applies, but the earlier review no longer counts', async () => {
    const w = await item('Dose check')
    const m = await mr(w, { headSha: sha('1') })
    await reviewed(w)
    const id = await proposed(m, report({ delta: delta(['src/a.ts', 'src/extra.ts']) }))
    const itemBranch = (await resolution(id)).itemBranch
    branches[itemBranch] = sha('1')
    const v = await resolutionView(deps, pm, id)
    expect(v.resolution.scope).toEqual({ known: true, outside: ['src/extra.ts'] })
    expect(v.files.find((f) => f.path === 'src/extra.ts')).toMatchObject({ conflicted: false })
    // Confirming is still the person's call; the page says the item needs a new review.
    await confirmResolution(deps, pm, id, { headSha: sha('c'), itemSha: sha('1') })
    await drain()
    expect(await resolution(id)).toMatchObject({ state: 'applied', confirmation: { scoped: false, outside: ['src/extra.ts'], appliedSha: sha('d') } })
    const relId = await act(pm, async (ctx) => {
      const [rel] = await ctx.tx.insert(releases).values({ projectId, version: '0.1.0' }).returning()
      await ctx.tx.insert(releaseItems).values({ releaseId: rel!.id, workItemId: w })
      return rel!.id
    })
    await (await db()).update(mergeRequests).set({ hasConflicts: false }).where(eq(mergeRequests.id, m))
    expect((await releaseView(deps.db, pm, relId)).items[0]).toMatchObject({ gate: 'review_stale' })
  })

  it('the host\'s file lists catch a change the delta does not show; an unknown scope never carries the review', async () => {
    const w = await item('Dose check')
    const m = await mr(w, { headSha: sha('1') })
    await reviewed(w)
    const id = await proposed(m)
    branches[(await resolution(id)).itemBranch] = sha('1')
    // The resolution changes src/sneaky.ts, which the target's side never touched.
    compareWith({ changed: ['docs/z.md', 'src/a.ts', 'src/sneaky.ts'] })
    expect((await resolutionView(deps, pm, id)).resolution.scope).toEqual({ known: true, outside: ['src/sneaky.ts'] })
    // The host cut a list: Yoda cannot tell.
    compareWith({ truncated: true })
    expect((await resolutionView(deps, pm, id)).resolution.scope).toMatchObject({ known: false })
  })

  it('confirm is off while the diff a person sees is cut or could not be read', async () => {
    // The delta itself was cut by the runner.
    const w = await item('Dose check')
    const m = await mr(w, { headSha: sha('1') })
    const id = await proposed(m, report({ delta: delta(['src/a.ts'], true) }))
    branches[(await resolution(id)).itemBranch] = sha('1')
    expect((await resolutionView(deps, pm, id)).resolution).toMatchObject({ confirmBlocked: 'diff_incomplete', can: { confirm: false } })
    await expect(confirmResolution(deps, pm, id, { headSha: sha('c'), itemSha: sha('1') })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'diff_incomplete' } })
    // One file too long to show.
    const big = report({ delta: { files: ['src/a.ts'], diff: `diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n${'+x\n'.repeat(8000)}`, truncated: false } })
    const id2 = await proposed(await mr(await item('Big'), { headSha: sha('1') }), big)
    branches[(await resolution(id2)).itemBranch] = sha('1')
    expect((await resolutionView(deps, pm, id2)).resolution.confirmBlocked).toBe('diff_incomplete')
    // No delta from the runner: the host's compare, which here is cut.
    const id3 = await proposed(await mr(await item('Old git'), { headSha: sha('1') }), report({ delta: null }))
    branches[(await resolution(id3)).itemBranch] = sha('1')
    compareWith({ truncated: true })
    const v3 = await resolutionView(deps, pm, id3)
    expect(v3).toMatchObject({ filesError: 'truncated', resolution: { diffSource: 'compare', confirmBlocked: 'diff_incomplete', scope: { known: false } } })
    // The compare could not be read at all.
    host.compareDiff.mockRejectedValue(new Error('down'))
    expect((await resolutionView(deps, pm, id3)).resolution.confirmBlocked).toBe('diff_incomplete')
  })

  it('without a merge commit in the host\'s answer, Yoda asks the merged change request, never the branch head', async () => {
    const { id, itemBranch } = await ready()
    host.mergeChangeRequest.mockImplementation(async () => {
      branches[itemBranch] = sha('9') // someone else pushed right after
      return { sha: null }
    })
    host.getChangeRequest.mockResolvedValue({ mergeCommitSha: sha('d') })
    await confirmResolution(deps, pm, id, { headSha: sha('c'), itemSha: sha('1') })
    await drain()
    expect(host.getChangeRequest).toHaveBeenCalledWith(expect.anything(), 900)
    expect((await resolution(id)).confirmation).toMatchObject({ appliedSha: sha('d') })
    // Still unknown: applied, but no chain for a review to follow.
    const second = await ready()
    host.getChangeRequest.mockResolvedValue({ mergeCommitSha: null })
    await confirmResolution(deps, pm, second.id, { headSha: sha('c'), itemSha: sha('1') })
    await drain()
    const r = await resolution(second.id)
    expect(r.state).toBe('applied')
    expect(r.confirmation!.appliedSha).toBeUndefined()
  })

  it('the owner of the runner that made the resolution does not confirm it', async () => {
    const w = await item('Dose check')
    const m = await mr(w, { headSha: sha('1') })
    const id = await proposed(m, report(), 'high', dev2)
    branches[(await resolution(id)).itemBranch] = sha('1')
    expect((await resolutionView(deps, dev2, id)).resolution.confirmBlocked).toBe('not_independent')
    await expect(confirmResolution(deps, dev2, id, { headSha: sha('c'), itemSha: sha('1') })).rejects.toMatchObject({ statusCode: 403, body: { reason: 'not_independent' } })
    expect((await resolutionView(deps, pm, id)).resolution.confirmBlocked).toBeNull()
  })

  it('a review the resolution chain does not reach stays stale', () => {
    const independent = (by: string) => by !== 'dev'
    expect(reaches('a', 'c', [{ from: 'a', to: 'c', by: 'pm' }], independent)).toBe(true)
    expect(reaches('a', 'c', [{ from: 'a', to: 'c', by: 'dev' }], independent)).toBe(false)
    expect(reaches('a', 'd', [{ from: 'a', to: 'c', by: 'pm' }], independent)).toBe(false)
    expect(reaches('a', 'd', [{ from: 'a', to: 'c', by: 'pm' }, { from: 'c', to: 'd', by: 'pm' }], independent)).toBe(true)
    expect(reaches(null, 'a', [], independent)).toBe(false)
  })

  it('confirmBlockedOf: confirm only on a proposed resolution whose sandboxed checks passed at the head', () => {
    const base = { state: 'proposed', resolutionMr: { iid: 1, url: 'u' }, itemSha: 'i', reason: null, checks: { sha: 'h', status: 'passing' as const, sandbox: 'container' as const, items: [] } }
    expect(confirmBlockedOf(base, 'h')).toBeNull()
    expect(confirmBlockedOf(base, 'x')).toBe('checks_stale')
    expect(confirmBlockedOf({ ...base, checks: { ...base.checks, sandbox: 'host' } }, 'h')).toBeNull()
    expect(confirmBlockedOf({ ...base, state: 'applying' }, 'h')).toBe('state_applying')
  })
})

describe('phase D: overrides', () => {
  it('edit: a person pushes, asks for the checks again; a passing checks-only run makes it confirmable by someone else', async () => {
    const w = await item('Dose check')
    const m = await mr(w)
    await reviewed(w)
    const id = await proposed(m, report(), 'low')
    expect((await resolution(id)).state).toBe('needs_attention')
    await expect(recheckResolution(deps, qc, id)).rejects.toMatchObject({ statusCode: 403 })
    await recheckResolution(deps, dev2, id)
    const r = await resolution(id)
    expect(r.state).toBe('checking')
    // The check run computes the delta again against the same two sides.
    // dev2's edit is at sha('f'); the checks-only run reports it.
    branches[r.branch] = sha('f')
    compareWith({ commits: [{ sha: sha('f'), emails: ['dev2@example.test'] }] })
    const rc = await runner(dev2)
    const { runId } = await claimAgentTask(deps, rc, r.checkTaskId!)
    expect((await getAgentContextPack(deps, rc, runId)).agent.resolve).toMatchObject({ checksOnly: true, itemSha: sha('1'), targetSha: sha('b') })
    await agentSubmit(deps, rc, { runId, text: 'Checks passing.', agent: result(report({ headSha: sha('f'), itemSha: null, targetSha: null, conflicted: [], notes: [], checksOnly: true }), 'low') })
    expect(await resolution(id)).toMatchObject({ state: 'proposed', headSha: sha('f'), checks: { sha: sha('f'), status: 'passing' }, delta: { sha: sha('f'), files: ['src/a.ts'] } })
    expect(await typesOf('conflict.checks_requested')).toHaveLength(1)
    // dev2 edited: they do not also confirm; pm does.
    expect((await resolutionView(deps, dev2, id)).resolution.confirmBlocked).toBe('not_independent')
    branches[(await resolution(id)).itemBranch] = sha('1')
    await confirmResolution(deps, pm, id, { headSha: sha('f'), itemSha: sha('1') })
    await drain()
    expect(host.mergeChangeRequest).toHaveBeenCalledWith(expect.anything(), 900, sha('f'))
  })

  it('who pushed edits (by the commits\' emails) does not confirm; an edit Yoda cannot attribute blocks confirm', async () => {
    const w = await item('Dose check')
    const m = await mr(w)
    await reviewed(w)
    const id = await proposed(m)
    const r0 = await resolution(id)
    branches[r0.itemBranch] = sha('1')
    // lead's commit on the resolve branch (lead is not a DEV here, so the role check alone would not stop them).
    await (await db()).update(projectMembers).set({ roles: ['DEV'] }).where(eq(projectMembers.personId, lead.id))
    branches[r0.branch] = sha('f')
    compareWith({ commits: [{ sha: sha('f'), emails: ['lead@example.test'] }] })
    // dev (the implementer) asks for the checks; the edit is recorded as lead's.
    await recheckResolution(deps, dev, id)
    expect((await resolution(id)).editors).toEqual([lead.id])
    const rc = await runner(dev)
    const { runId } = await claimAgentTask(deps, rc, (await resolution(id)).checkTaskId!)
    await agentSubmit(deps, rc, { runId, text: 'ok', agent: result(report({ headSha: sha('f'), itemSha: null, targetSha: null, conflicted: [], notes: [], checksOnly: true }), 'high') })
    const v = await resolutionView(deps, lead, id)
    expect(v.resolution).toMatchObject({ confirmBlocked: 'not_independent', editorNames: ['lead'] })
    await expect(confirmResolution(deps, lead, id, { headSha: sha('f'), itemSha: sha('1') })).rejects.toMatchObject({ statusCode: 403 })
    // A commit whose email matches no one: nobody confirms until it is attributed (or resolved on the host).
    compareWith({ commits: [{ sha: sha('f'), emails: ['lead@example.test'] }, { sha: sha('e'), emails: ['someone@else.test'] }] })
    expect((await resolutionView(deps, pm, id)).resolution.confirmBlocked).toBe('editor_unknown')
    await expect(confirmResolution(deps, pm, id, { headSha: sha('f'), itemSha: sha('1') })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'editor_unknown' } })
    compareWith({ commits: [{ sha: sha('f'), emails: ['lead@example.test'] }] })
    await confirmResolution(deps, pm, id, { headSha: sha('f'), itemSha: sha('1') })
    const [ev] = await (await db()).select().from(events).where(eq(events.type, 'conflict.resolution_confirmed'))
    expect(ev!.payload).toMatchObject({ editors: [lead.id], scoped: true })
  })

  it('reject closes the resolution MR; manual sets it aside; both are recorded with the reason', async () => {
    const m = await mr(await item('Dose check'))
    const id = await proposed(m)
    await expect(rejectResolution(deps, qc, id, 'no')).rejects.toMatchObject({ statusCode: 403 })
    await rejectResolution(deps, pm, id, 'drops the rounding fix')
    expect(host.closeChangeRequest).toHaveBeenCalledWith(expect.anything(), 900)
    expect(await resolution(id)).toMatchObject({ state: 'rejected', reason: 'drops the rounding fix' })
    await expect(confirmResolution(deps, pm, id, { headSha: sha('c'), itemSha: sha('1') })).rejects.toMatchObject({ statusCode: 409 })

    const again = await proposed(m)
    await markManual(deps, dev, again, 'resolved by hand in the IDE')
    expect(await resolution(again)).toMatchObject({ state: 'manual', reason: 'resolved by hand in the IDE' })
    const evs = await (await db()).select().from(events).where(eq(events.type, 'conflict.resolution_rejected'))
    expect(evs[0]).toMatchObject({ actorId: pm.id, reason: 'drops the rounding fix', payload: expect.objectContaining({ mrClosed: true }) })
    expect(await typesOf('conflict.resolution_manual')).toHaveLength(1)
  })
})

describe('phase D: release trains', () => {
  const at = (iso: string) => new Date(iso)

  it('the PM (or the stream lead) schedules a train; weekdays only for weekly trains; departures in Bangkok time', async () => {
    const [s] = await (await db()).insert(streams).values({ projectId, key: 'billing', nameTh: 'การเงิน', leadId: lead.id }).returning()
    await expect(act(dev, (ctx) => createTrain(ctx, dev, projectId, { name: 'Weekly', streamId: null, cadence: 'weekly', day: 3, time: '10:00', leadDays: 2, active: true }))).rejects.toMatchObject({ statusCode: 403 })
    // Monday 2026-12-07 08:00 Bangkok.
    const now = at('2026-12-07T01:00:00Z')
    const id = await act(pm, (ctx) => createTrain(ctx, pm, projectId, { name: 'Weekly', streamId: null, cadence: 'weekly', day: 3, time: '10:00', leadDays: 2, active: true }, now))
    const own = await act(lead, (ctx) => createTrain(ctx, lead, projectId, { name: 'Billing', streamId: s!.id, cadence: 'monthly', day: 15, time: '09:30', leadDays: 3, active: true }, now))
    const list = await listTrains(deps.db, dev, projectId)
    // Wednesday 2026-12-09 10:00 Bangkok = 03:00Z; the 15th at 09:30 Bangkok = 02:30Z.
    expect(list.find((t) => t.id === id)).toMatchObject({ nextDeparture: '2026-12-09T03:00:00.000Z', openRelease: null })
    expect(list.find((t) => t.id === own)).toMatchObject({ streamName: 'การเงิน', nextDeparture: '2026-12-15T02:30:00.000Z' })
    await expect(act(pm, (ctx) => patchTrain(ctx, pm, own, { day: 20, cadence: 'weekly' }))).rejects.toMatchObject({ statusCode: 422 })
    await act(pm, (ctx) => patchTrain(ctx, pm, id, { active: false }))
    expect((await listTrains(deps.db, pm, projectId)).find((t) => t.id === id)!.nextDeparture).toBeNull()
    expect((await typesOf('release.train_')).sort()).toEqual(['release.train_created', 'release.train_created', 'release.train_updated'])
  })

  it('the tick opens the release with the ready items, carries over what the last one held, tells the PM, and departs', async () => {
    const now = at('2026-12-07T01:00:00Z')
    const tid = await act(pm, (ctx) => createTrain(ctx, pm, projectId, { name: 'Weekly', streamId: null, cadence: 'weekly', day: 3, time: '10:00', leadDays: 2, active: true }, now))
    // An earlier release of the train held an item.
    const heldItem = await item('Held')
    await mr(heldItem, { conflicts: false })
    const old = await act(pm, async (ctx) => {
      const [rel] = await ctx.tx.insert(releases).values({ projectId, version: '0.1.0', trainId: tid, departure: at('2026-12-02T03:00:00Z') }).returning()
      await ctx.tx.insert(releaseItems).values({ releaseId: rel!.id, workItemId: heldItem })
      return rel!.id
    })
    await act(pm, (ctx) => holdItem(ctx, pm, old, heldItem, 'flag not ready'))
    await (await db()).update(releases).set({ state: 'released', releasedAt: at('2026-12-02T05:00:00Z') }).where(eq(releases.id, old))
    // Ready: reviewed with a clean open MR. Not ready: no review.
    const ready = await item('Ready')
    await mr(ready, { conflicts: false })
    await reviewed(ready)
    const notReady = await item('Not reviewed')
    await mr(notReady, { conflicts: false })

    // Before the lead time: nothing.
    expect(await runTrainTick(deps, at('2026-12-07T02:00:00Z'))).toEqual({ opened: [], departed: [] })
    // Monday 10:00 Bangkok: inside the two days before Wednesday 10:00.
    const out = await runTrainTick(deps, at('2026-12-07T03:30:00Z'))
    expect(out.opened).toHaveLength(1)
    const view = await releaseView(deps.db, pm, out.opened[0]!)
    expect(view.release).toMatchObject({ version: '0.2.0', trainId: tid, departure: '2026-12-09T03:00:00.000Z' })
    expect(view.train).toMatchObject({ id: tid, name: 'Weekly' })
    const byId = new Map(view.items.map((i) => [i.workItemId, i]))
    expect(byId.get(ready)).toMatchObject({ status: 'ready_to_merge', carriedFrom: null })
    // The person's hold goes with it: still held, with the reason, until someone lifts it.
    expect(byId.get(heldItem)).toMatchObject({ carriedFrom: { id: old, version: '0.1.0' }, heldReason: 'flag not ready', status: 'held' })
    expect(byId.has(notReady)).toBe(false)
    const told = await deps.db.select().from(notifications).where(eq(notifications.kind, 'release_update'))
    expect(told.map((n) => n.personId)).toEqual([pm.id])
    expect(told[0]!.title).toContain('0.2.0')
    expect(await typesOf('release.item_carried_over')).toHaveLength(1)
    expect((await listTrains(deps.db, pm, projectId))[0]!.openRelease).toMatchObject({ id: out.opened[0], version: '0.2.0', itemCount: 2 })

    // Again before the departure: nothing new, and the held item is not carried twice.
    expect(await runTrainTick(deps, at('2026-12-08T03:30:00Z'))).toEqual({ opened: [], departed: [] })
    expect(await typesOf('release.item_carried_over')).toHaveLength(1)
    // The departure: recorded, people told, the next one a week later.
    const dep = await runTrainTick(deps, at('2026-12-09T03:05:00Z'))
    expect(dep.departed).toEqual([tid])
    const [train] = await (await db()).select().from(releaseTrains).where(eq(releaseTrains.id, tid))
    expect(train!.nextDeparture!.toISOString()).toBe('2026-12-16T03:00:00.000Z')
    expect(await typesOf('release.train_')).toEqual(expect.arrayContaining(['release.train_opened', 'release.train_departing']))
    expect(await deps.db.select().from(notifications).where(eq(notifications.kind, 'release_update'))).toHaveLength(2)
  })

  it('a stream train takes only its stream\'s items and tells its lead; an unmerged item of an open earlier release moves', async () => {
    const [s] = await (await db()).insert(streams).values({ projectId, key: 'billing', nameTh: 'การเงิน', leadId: lead.id }).returning()
    const now = at('2026-12-07T01:00:00Z')
    const tid = await act(pm, (ctx) => createTrain(ctx, pm, projectId, { name: 'Billing', streamId: s!.id, cadence: 'weekly', day: 3, time: '10:00', leadDays: 2, active: true }, now))
    const mine = await item('Billing fix', { streamId: s!.id })
    await mr(mine, { conflicts: false })
    await reviewed(mine)
    const other = await item('Other fix')
    await mr(other, { conflicts: false })
    await reviewed(other)
    const stuck = await item('Stuck', { streamId: s!.id })
    await mr(stuck, { conflicts: true })
    const old = await act(pm, async (ctx) => {
      const [rel] = await ctx.tx.insert(releases).values({ projectId, version: '0.1.0', trainId: tid, departure: at('2026-12-02T03:00:00Z') }).returning()
      await ctx.tx.insert(releaseItems).values({ releaseId: rel!.id, workItemId: stuck })
      return rel!.id
    })
    const out = await runTrainTick(deps, at('2026-12-07T03:30:00Z'))
    const view = await releaseView(deps.db, pm, out.opened[0]!)
    expect(view.items.map((i) => i.workItemId).sort()).toEqual([mine, stuck].sort())
    expect(view.items.find((i) => i.workItemId === stuck)).toMatchObject({ status: 'blocked', carriedFrom: { id: old } })
    expect(await (await db()).select().from(releaseItems).where(eq(releaseItems.releaseId, old))).toEqual([])
    const told = await deps.db.select().from(notifications).where(eq(notifications.kind, 'release_update'))
    expect(told.map((n) => n.personId).sort()).toEqual([pm.id, lead.id].sort())
  })
})
