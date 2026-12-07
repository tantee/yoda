import type { Me } from '@yoda/shared'
import { and, eq, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppDeps } from '../src/app.js'
import type { CodeHost } from '../src/code-hosts/host.js'
import { HostError } from '../src/code-hosts/host.js'
import { defectReports, events, infraProdReadiness, mergeRequests, people, projectMembers, projectRepos, projects, releaseItems, releases, runners, streams, tasks, workItemRepos, workItems } from '../src/db/schema.js'
import { runMrEffect } from '../src/gitlab/effects.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { deterministicChangelog, draftChangelog } from '../src/releases/changelog.js'
import { addItems, confirmPlan, createRelease, freezeRelease, holdItem, patchRelease, recordManualTag, removeItem, runReleaseMerge, stopMerge, tagRelease } from '../src/releases/service.js'
import { changeKind, releaseView } from '../src/releases/view.js'
import { claimTask, type RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { getContextPack } from '../src/runners/work.js'
import { withBranchUpdateLock } from '../src/streams/branch-update.js'
import { healthOf, refreshMrHealth, updateBranch } from '../src/streams/health.js'
import { createStream, createStreamBranch, listStreams, patchStream } from '../src/streams/service.js'
import { runWork } from '../src/work/context.js'
import { patchWorkItem } from '../src/work/engine.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDb, testDeps } from './helpers.js'

// Large projects phase C: streams and their leads (D1/D2), stream branches (D3), branch health and "update from main"
// (D4), and the release view: Yoda proposes, a person confirms, Yoda merges and tags through the host (D6/D7).

const host = {
  type: 'gitlab' as const,
  changeRequestHealth: vi.fn(),
  changeRequestFiles: vi.fn(),
  updateChangeRequestBranch: vi.fn(),
  mergeChangeRequest: vi.fn(),
  createBranch: vi.fn(),
  createTag: vi.fn(),
  createRelease: vi.fn(),
  tagCommit: vi.fn(),
  branchHead: vi.fn(),
  repoIsPublic: vi.fn(),
}

/** The host's branches: what `branchHead` answers; a merge moves the target to the merge commit. */
let branches: Record<string, string> = {}

vi.mock('../src/code-hosts/connections.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/code-hosts/connections.js')>()
  return { ...real, hostForRepo: async () => host as unknown as CodeHost }
})

let deps: AppDeps
let pm: Me
let dev: Me
let qc: Me
let lead: Me
let outsider: Me
let projectId: string
let repoId: string
let templateId: string

const db = () => testDb()
const act = <T>(me: Me, fn: Parameters<typeof runWork<T>>[2]) => runWork(deps, { id: me.id, kind: 'person' }, fn)
const drain = () => (deps.jobs as InlineJobQueue).drain()

async function person(username: string): Promise<Me> {
  const [p] = await (await db()).insert(people).values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true }).returning()
  return meFromPerson(p!)
}

async function item(title: string, opts: { streamId?: string | null; step?: string; requestType?: string; breaking?: boolean; flag?: string } = {}): Promise<string> {
  const [w] = await (await db())
    .insert(workItems)
    .values({ projectId, templateId, title, ownerId: pm.id, currentStepKey: opts.step ?? 'dev', streamId: opts.streamId ?? null, requestType: opts.requestType ?? 'bug', breaking: opts.breaking ?? false, featureFlag: opts.flag ?? null })
    .returning()
  await (await db()).insert(workItemRepos).values({ workItemId: w!.id, repoId })
  return w!.id
}

let iid = 0
async function mr(workItemId: string, o: { state?: string; pipeline?: string; files?: string[]; conflicts?: boolean; draft?: boolean; branch?: string } = {}): Promise<string> {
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
      sourceBranch: o.branch ?? `yoda/${workItemId.slice(0, 8)}-mr${iid}`,
      headSha: `sha${iid}`,
      pipeline: o.pipeline ?? 'success',
      draft: o.draft ?? false,
      targetBranch: 'main',
      changedFiles: o.files ?? [`src/f${iid}.ts`],
      hasConflicts: o.conflicts ?? false,
      healthCheckedAt: new Date(),
    })
    .returning()
  return m!.id
}

/** An open code review of the item. */
async function review(workItemId: string, attempt = 1): Promise<string> {
  const [t] = await (await db()).insert(tasks).values({ workItemId, projectId, stepKey: 'dev', attempt, type: 'review', role: 'DEV', executor: 'human', state: 'open', templateTaskKey: 'review-code' }).returning()
  await (await db()).insert(events).values({ projectId, workItemId, taskId: t!.id, type: 'task.created', actorKind: 'system', payload: {} })
  return t!.id
}

/**
 * The item's code is done (implemented by `implementer`) and its code review approved by `by` (a person, unless
 * `system`) of the commits its open merge requests are at now (or `heads`).
 */
async function reviewed(workItemId: string, o: { by?: Me; implementer?: Me; system?: boolean; heads?: Record<string, string>; reviewFirst?: boolean } = {}): Promise<void> {
  const d = await db()
  const by = o.by ?? qc
  const implementer = o.implementer ?? dev
  const base = { workItemId, projectId, stepKey: 'dev', attempt: 1 }
  const code = async () => {
    const [impl] = await d.insert(tasks).values({ ...base, type: 'ai', role: 'DEV', executor: 'ai', state: 'accepted', templateTaskKey: 'implement', assigneeId: implementer.id }).returning()
    await d.insert(events).values({ projectId, workItemId, taskId: impl!.id, type: 'task.created', actorKind: 'system', payload: {} })
    await d.insert(events).values({ projectId, workItemId, taskId: impl!.id, type: 'task.accepted', actorKind: 'system', payload: {} })
  }
  if (!o.reviewFirst) await code()
  const open = await d.select().from(mergeRequests).where(and(eq(mergeRequests.workItemId, workItemId), eq(mergeRequests.state, 'opened')))
  const heads = o.heads ?? Object.fromEntries(open.map((m) => [m.id, m.headSha!]))
  const [rev] = await d.insert(tasks).values({ ...base, type: 'review', role: 'DEV', executor: 'human', state: 'accepted', templateTaskKey: 'review-code', assigneeId: by.id, result: { decision: 'approve' } as never }).returning()
  await d.insert(events).values({ projectId, workItemId, taskId: rev!.id, type: 'task.created', actorKind: 'system', payload: {} })
  await d.insert(events).values({ projectId, workItemId, taskId: rev!.id, type: 'task.accepted', actorKind: o.system ? 'system' : 'person', actorId: o.system ? null : by.id, payload: { heads } })
  if (o.reviewFirst) await code()
}

/** The commits the person sees and confirms: each open merge request's head as Yoda has it. */
async function headsOf(...workItemIds: string[]): Promise<{ mergeRequestId: string; headSha: string }[]> {
  const rows = await (await db()).select().from(mergeRequests).where(eq(mergeRequests.state, 'opened'))
  return rows.filter((m) => workItemIds.includes(m.workItemId!)).map((m) => ({ mergeRequestId: m.id, headSha: m.headSha! }))
}

beforeEach(async () => {
  const d = await db()
  await resetDb(d)
  deps = await testDeps()
  for (const f of Object.values(host)) if (typeof f === 'function') f.mockReset()
  host.changeRequestHealth.mockImplementation(async (_r: unknown, n: number) => ({ targetBranch: 'main', behindBy: 0, conflicts: false, headSha: `sha${n}`, state: 'opened' }))
  host.changeRequestFiles.mockResolvedValue({ headSha: 'x', files: ['src/a.ts'] })
  host.createBranch.mockResolvedValue({ created: true })
  host.createTag.mockResolvedValue({ sha: 'tagsha' })
  host.createRelease.mockResolvedValue({ url: 'https://code.example/lab/app/-/releases/v0.1.0' })
  branches = { main: 'base0', 'release/0.1': 'base0' }
  host.branchHead.mockImplementation(async (_r: unknown, b: string) => branches[b] ?? 'none')
  host.mergeChangeRequest.mockImplementation(async (_r: unknown, n: number) => {
    branches.main = `merged${n}`
    return { sha: `merged${n}` }
  })
  host.repoIsPublic.mockResolvedValue(false)
  pm = await person('pm')
  dev = await person('dev')
  qc = await person('qc')
  lead = await person('lead')
  outsider = await person('outsider')
  const [p] = await d.insert(projects).values({ name: 'Lab' }).returning()
  projectId = p!.id
  await d.insert(projectMembers).values([
    { projectId, personId: pm.id, roles: ['PM', 'DEV'] },
    { projectId, personId: dev.id, roles: ['DEV'] },
    { projectId, personId: qc.id, roles: ['QC'] },
    { projectId, personId: lead.id, roles: ['SA'] },
  ])
  const [repo] = await d.insert(projectRepos).values({ projectId, externalId: 7, pathWithNamespace: 'lab/app', webUrl: 'https://code.example/lab/app', defaultBranch: 'main' }).returning()
  repoId = repo!.id
  templateId = (await latestTemplate(d, 'bug-fix'))!.id
  // bug-fix is a production workflow: Yoda merges into main only with the repo's production readiness check passed.
  await d.insert(infraProdReadiness).values({ repoId, environment: 'production', branch: 'main', ok: true, detail: [], checkedBy: pm.id })
})

afterEach(async () => {
  await drain()
})

const newStream = (key = 'billing', o: { leadId?: string | null; branchMode?: 'trunk' | 'stream' } = {}) =>
  act(pm, (ctx) => createStream(ctx, pm, projectId, { key, nameTh: 'การเงิน', nameEn: 'Billing', description: '', leadId: o.leadId === undefined ? lead.id : o.leadId, branchMode: o.branchMode ?? 'trunk' }))

describe('D1/D2: streams and their leads', () => {
  it('the PM creates a stream; the lead edits it but never its lead or branch mode; others cannot', async () => {
    const id = await newStream()
    await expect(newStream()).rejects.toMatchObject({ statusCode: 409 })
    await expect(act(dev, (ctx) => createStream(ctx, dev, projectId, { key: 'x', nameTh: 'x', nameEn: '', description: '', leadId: null, branchMode: 'trunk' }))).rejects.toMatchObject({ statusCode: 403 })
    await expect(act(pm, (ctx) => createStream(ctx, pm, projectId, { key: 'y', nameTh: 'y', nameEn: '', description: '', leadId: outsider.id, branchMode: 'trunk' }))).rejects.toMatchObject({ statusCode: 422 })

    await act(lead, (ctx) => patchStream(ctx, lead, id, { nameTh: 'การเงินผู้ป่วย', status: 'active' }))
    await expect(act(lead, (ctx) => patchStream(ctx, lead, id, { leadId: dev.id }))).rejects.toMatchObject({ statusCode: 403 })
    await expect(act(lead, (ctx) => patchStream(ctx, lead, id, { branchMode: 'stream' }))).rejects.toMatchObject({ statusCode: 403 })
    await expect(act(dev, (ctx) => patchStream(ctx, dev, id, { nameTh: 'z' }))).rejects.toMatchObject({ statusCode: 403 })

    const a = await item('A', { streamId: id, step: 'close' })
    await (await db()).update(workItems).set({ state: 'done' }).where(eq(workItems.id, a))
    const [s] = await listStreams(await db(), dev, projectId)
    expect(s).toMatchObject({ key: 'billing', nameTh: 'การเงินผู้ป่วย', status: 'active', leadName: 'lead', counts: { total: 1, active: 0, done: 1 }, suggestAwaitingRelease: true })
    const types = (await (await db()).select({ t: events.type }).from(events).where(eq(events.projectId, projectId))).map((e) => e.t)
    expect(types).toEqual(expect.arrayContaining(['stream.created', 'stream.updated']))
  })

  it('a lead acts like the PM on the items of their stream only, and moves items only between streams they lead', async () => {
    const mine = await newStream('billing')
    const other = await newStream('lab', { leadId: null })
    const a = await item('A', { streamId: mine })
    const b = await item('B', { streamId: other })
    await act(lead, (ctx) => patchWorkItem(ctx, lead, a, { targetDate: '2027-01-15' }))
    await expect(act(lead, (ctx) => patchWorkItem(ctx, lead, b, { targetDate: '2027-01-15' }))).rejects.toMatchObject({ statusCode: 403 })
    await expect(act(lead, (ctx) => patchWorkItem(ctx, lead, a, { streamId: other }))).rejects.toMatchObject({ statusCode: 403 })
    await act(pm, (ctx) => patchWorkItem(ctx, pm, b, { streamId: mine }))
    await act(dev, (ctx) => patchWorkItem(ctx, dev, a, { featureFlag: 'billing.new_invoice', breaking: true }))
    const [row] = await (await db()).select().from(workItems).where(eq(workItems.id, a))
    expect(row).toMatchObject({ targetDate: '2027-01-15', featureFlag: 'billing.new_invoice', breaking: true })
    const [moved] = await (await db()).select().from(workItems).where(eq(workItems.id, b))
    expect(moved!.streamId).toBe(mine)
  })
})

describe('D3: stream branches', () => {
  it('creates stream/<key> from the default branch on a person’s request; trunk streams have none', async () => {
    const trunk = await newStream('lab')
    await expect(createStreamBranch(deps, pm, trunk)).rejects.toMatchObject({ statusCode: 409, body: { reason: 'trunk_mode' } })
    const id = await newStream('billing', { branchMode: 'stream' })
    await expect(createStreamBranch(deps, dev, id)).rejects.toMatchObject({ statusCode: 403 })
    const out = await createStreamBranch(deps, lead, id)
    expect(out).toEqual([{ repoId, repoPath: 'lab/app', created: true, error: null }])
    expect(host.createBranch).toHaveBeenCalledWith(expect.objectContaining({ path: 'lab/app' }), 'stream/billing', 'main')
    const [s] = await (await db()).select().from(streams).where(eq(streams.id, id))
    expect(s!.branchCreatedAt).not.toBeNull()
    // The branch mode is fixed once the branch exists.
    await expect(act(pm, (ctx) => patchStream(ctx, pm, id, { branchMode: 'trunk' }))).rejects.toMatchObject({ statusCode: 409, body: { reason: 'branch_exists' } })
  })

  it('a stream-mode item’s code run starts from the stream branch; a runner older than 1.45 is refused', async () => {
    const id = await newStream('billing', { branchMode: 'stream' })
    await createStreamBranch(deps, pm, id)
    const w = await item('A', { streamId: id, flag: 'billing.v2' })
    const d = await db()
    const base = { workItemId: w, projectId, stepKey: 'dev', attempt: 1 }
    await d.insert(tasks).values([
      { ...base, type: 'ai', role: 'DEV', executor: 'ai', state: 'accepted', templateTaskKey: 'investigate' },
      { ...base, type: 'ai', role: 'DEV', executor: 'ai', state: 'open', templateTaskKey: 'implement' },
    ])
    const [impl] = await d.select().from(tasks).where(and(eq(tasks.workItemId, w), eq(tasks.templateTaskKey, 'implement')))
    const runner = async (version: string): Promise<RunnerCtx> => {
      const { hash, prefix } = newRunnerToken()
      const [r] = await d
        .insert(runners)
        .values({ name: `r${version}`, kind: 'server', ownerId: dev.id, accountType: 'api-key', capabilities: ['code-change'], mode: 'unattended', tokenHash: hash, tokenPrefix: prefix, createdBy: dev.id, version, lastSeenAt: new Date() })
        .returning()
      return { runner: r!, owner: dev }
    }
    await expect(claimTask(deps, await runner('1.44.0'), impl!.id)).rejects.toMatchObject({ statusCode: 409, body: { reason: 'runner_too_old' } })
    const rc = await runner('1.45.0')
    const { run } = await claimTask(deps, rc, impl!.id)
    const pack = await getContextPack(deps, rc, run.id)
    expect(pack.code.repos[0]).toMatchObject({ defaultBranch: 'main', baseBranch: 'stream/billing' })
    expect(pack.code.featureFlag).toBe('billing.v2')
    expect(pack.text).toContain('Base: `stream/billing`')
    expect(pack.text).toContain('Feature flag: `billing.v2`')
  })
})

describe('D4: branch health and update from main', () => {
  it('stores what the host says and shows other open changes to the same files', async () => {
    const a = await item('A')
    const b = await item('B')
    const ma = await mr(a, { files: [] })
    const mb = await mr(b, { files: ['src/a.ts', 'src/z.ts'] })
    host.changeRequestHealth.mockResolvedValueOnce({ targetBranch: 'main', behindBy: 3, conflicts: false, headSha: 'x', state: 'opened' })
    await refreshMrHealth(deps, { id: ma })
    const rows = await (await db()).select().from(mergeRequests)
    const h = await healthOf(await db(), rows)
    expect(h.get(ma)).toMatchObject({ targetBranch: 'main', behindBy: 3, conflicts: false, overlaps: [{ mergeRequestId: mb, workItemId: b, files: ['src/a.ts'] }] })
    expect(h.get(mb)!.overlaps.map((o) => o.mergeRequestId)).toEqual([ma])
    // A merge request gone from the host ends the check quietly (no retries); anything else fails the job.
    host.changeRequestHealth.mockRejectedValueOnce(new HostError('gone', 404, 'not_found'))
    await expect(refreshMrHealth(deps, { id: mb })).resolves.toBeUndefined()
    host.changeRequestHealth.mockRejectedValueOnce(new HostError('down', 502, 'unavailable'))
    await expect(refreshMrHealth(deps, { id: mb })).rejects.toThrow('down')
  })

  it('a DEV merges main into the branch through the host; a conflict is recorded and shown, not resolved', async () => {
    const a = await item('A')
    const m = await mr(a)
    await expect(updateBranch(deps, qc, m)).rejects.toMatchObject({ statusCode: 403 })
    host.updateChangeRequestBranch.mockResolvedValueOnce({ updated: true, conflicts: false })
    expect(await updateBranch(deps, dev, m)).toEqual({ updated: true, conflicts: false })
    expect(host.updateChangeRequestBranch).toHaveBeenCalledWith(expect.anything(), expect.any(Number), { sourceBranch: expect.stringMatching(/^yoda\//), targetBranch: 'main', headSha: expect.any(String) })
    host.updateChangeRequestBranch.mockResolvedValueOnce({ updated: false, conflicts: true })
    host.changeRequestHealth.mockResolvedValue({ targetBranch: 'main', behindBy: 2, conflicts: true, headSha: 'x', state: 'opened' })
    expect(await updateBranch(deps, pm, m)).toEqual({ updated: false, conflicts: true })
    await drain()
    const [row] = await (await db()).select().from(mergeRequests).where(eq(mergeRequests.id, m))
    expect(row).toMatchObject({ hasConflicts: true, behindBy: 2 })
    const types = (await (await db()).select({ t: events.type }).from(events).where(eq(events.workItemId, a))).map((e) => e.t)
    expect(types).toEqual(['code.branch_updated', 'code.branch_update_failed'])
  })

  it('only the branch Yoda made for the item: never an imported or shared one; one update of a merge request at a time', async () => {
    const a = await item('A')
    const b = await item('B')
    host.updateChangeRequestBranch.mockClear()
    host.updateChangeRequestBranch.mockResolvedValue({ updated: true, conflicts: false })
    // Not named for this item (another item's, or made outside Yoda).
    const foreign = await mr(a, { branch: `yoda/${b.slice(0, 8)}-other` })
    const outside = await mr(a, { branch: 'feature/login' })
    for (const m of [foreign, outside]) await expect(updateBranch(deps, dev, m)).rejects.toMatchObject({ statusCode: 409, body: { reason: 'branch_not_owned' } })
    // Imported into the item (1.47.0), though Yoda-like in name.
    const name = `yoda/${a.slice(0, 8)}-imported`
    await (await db()).update(workItemRepos).set({ importedBranch: name }).where(and(eq(workItemRepos.workItemId, a), eq(workItemRepos.repoId, repoId)))
    await expect(updateBranch(deps, dev, await mr(a, { branch: name }))).rejects.toMatchObject({ body: { reason: 'branch_not_owned' } })
    // Shared with another item's merge request.
    const shared = `yoda/${a.slice(0, 8)}-shared`
    const mine = await mr(a, { branch: shared })
    await mr(b, { branch: shared })
    await expect(updateBranch(deps, dev, mine)).rejects.toMatchObject({ body: { reason: 'branch_not_owned' } })
    expect(host.updateChangeRequestBranch).not.toHaveBeenCalled()
    // While another update of the same merge request runs: refused, the host not called twice.
    const own = await mr(a)
    let release!: () => void
    const holding = withBranchUpdateLock((await db()) as never, own, () => new Promise<void>((r) => (release = r)))
    await new Promise((r) => setTimeout(r, 50))
    await expect(updateBranch(deps, dev, own)).rejects.toMatchObject({ body: { reason: 'update_running' } })
    release()
    await holding
    expect(await updateBranch(deps, dev, own)).toEqual({ updated: true, conflicts: false })
    expect(host.updateChangeRequestBranch).toHaveBeenCalledTimes(1)
  })
})

describe('D6/D7: releases', () => {
  async function release(): Promise<string> {
    return act(pm, (ctx) => createRelease(ctx, pm, projectId, { name: 'ธันวาคม', targetDate: null }))
  }

  it('shows each item’s status and why, suggests the merge order and the version', async () => {
    const id = await release()
    const fix = await item('Fix totals', { requestType: 'bug' })
    const feat = await item('New invoice', { requestType: 'feature', flag: 'billing.invoice' })
    const broken = await item('Conflicting', { requestType: 'bug' })
    const waiting = await item('No MR yet')
    await mr(feat)
    await mr(fix)
    await mr(broken, { conflicts: true })
    await reviewed(fix)
    await reviewed(feat)
    await act(pm, (ctx) => addItems(ctx, pm, id, { workItemIds: [fix, feat, broken, waiting] }))
    const v = await releaseView(await db(), dev, id)
    expect(v.release).toMatchObject({ version: '0.1.0', state: 'planning', itemCount: 4 })
    const status = Object.fromEntries(v.items.map((i) => [i.title, `${i.status}/${i.reason}`]))
    expect(status).toEqual({ 'Fix totals': 'ready_to_merge/ready', 'New invoice': 'ready_to_merge/ready', Conflicting: 'blocked/conflicts', 'No MR yet': 'pending/no_mr' })
    expect(v.items.find((i) => i.title === 'Fix totals')!.mrs[0]!.headSha).toMatch(/^sha\d+$/)
    // Fixes before features; the version goes up by a minor (a feature).
    expect(v.suggestion.order.map((o) => o.workItemId)).toEqual([fix, feat])
    expect(v.suggestion.order[0]!.why).toContain('fix_first')
    expect(v.suggestion.order[1]!.why).toContain('behind_flag')
    expect(v.suggestion).toMatchObject({ bump: 'minor', version: '0.1.0', previous: null })
    expect(v.can).toEqual({ plan: false, tag: false })
    expect(changeKind('feature')).toBe('feature')
    // Without a request type, the workflow template says what the item is.
    expect(changeKind(null, 'bug-fix')).toBe('fix')
    expect(changeKind(null, 'new-feature')).toBe('feature')
    expect(changeKind('other', 'bug-fix')).toBe('other')
    expect(changeKind(null, 'document')).toBe('other')
  })

  it('security #1: an item is ready only when its reviews are done by independent people, of these commits, with no rework', async () => {
    const id = await release()
    const make = async (title: string) => {
      const w = await item(title)
      await mr(w)
      return w
    }
    const noCode = await make('No code task')
    const open = await make('Review open')
    await reviewed(open)
    await (await db()).update(tasks).set({ state: 'open' }).where(and(eq(tasks.workItemId, open), eq(tasks.templateTaskKey, 'review-code')))
    const self = await make('Reviewed by its implementer')
    await reviewed(self, { by: dev })
    const bySystem = await make('Approved by the system')
    await reviewed(bySystem, { system: true })
    const stale = await make('Reviewed other commits')
    await reviewed(stale, { heads: { x: 'old' } })
    const before = await make('Reviewed before the rework')
    await reviewed(before, { reviewFirst: true })
    const rework = await make('Rework under way')
    await reviewed(rework)
    await (await db()).insert(tasks).values({ workItemId: rework, projectId, stepKey: 'dev', attempt: 2, type: 'ai', role: 'DEV', executor: 'ai', state: 'open', templateTaskKey: 'implement' })
    const ok = await make('Done right')
    await reviewed(ok)
    await act(pm, (ctx) => addItems(ctx, pm, id, { workItemIds: [noCode, open, self, bySystem, stale, before, rework, ok] }))
    const v = await releaseView(await db(), pm, id)
    const status = Object.fromEntries(v.items.map((i) => [i.title, `${i.reason}`]))
    expect(status).toEqual({
      'No code task': 'rework_active',
      'Review open': 'review_pending',
      'Reviewed by its implementer': 'not_independent',
      'Approved by the system': 'review_missing',
      'Reviewed other commits': 'review_stale',
      'Reviewed before the rework': 'review_stale',
      'Rework under way': 'rework_active',
      'Done right': 'ready',
    })
    expect(v.items.find((i) => i.title === 'Review open')!.gate).toBe('review_pending')
    // Confirming never stands in for the missing review, whoever confirms.
    await expect(confirmPlan(deps, pm, id, { order: [open], skip: [], manual: [], heads: await headsOf(open) })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'not_ready', ids: [open] } })
  })

  it('security #1: only the PM or an admin confirms, never the implementer; a release merge never approves a review', async () => {
    const id = await release()
    const s = await newStream()
    const a = await item('A', { streamId: s })
    const b = await item('B', { streamId: s })
    const ma = await mr(a)
    await mr(b)
    await reviewed(a)
    await reviewed(b, { implementer: pm, by: qc })
    await act(pm, (ctx) => addItems(ctx, pm, id, { workItemIds: [a, b] }))
    // A stream lead plans, but the merge is the release role's.
    await expect(confirmPlan(deps, lead, id, { order: [a], skip: [], manual: [], heads: await headsOf(a) })).rejects.toMatchObject({ statusCode: 403 })
    await expect(confirmPlan(deps, pm, id, { order: [b], skip: [], manual: [], heads: await headsOf(b) })).rejects.toMatchObject({ statusCode: 403, body: { reason: 'not_independent', ids: [b] } })

    // A merge by the release while a code review is (again) open: the review stays open, marked, and the item blocked.
    await confirmPlan(deps, pm, id, { order: [a], skip: [], manual: [], heads: await headsOf(a) })
    await drain()
    const revId = await review(a, 2)
    await runMrEffect(deps, { id: ma })
    const [rev] = await (await db()).select().from(tasks).where(eq(tasks.id, revId))
    expect(rev!.state).toBe('open')
    const [missing] = await (await db()).select().from(events).where(and(eq(events.taskId, revId), eq(events.type, 'code.review_missing')))
    expect(missing).toMatchObject({ reason: 'merged_by_release', actorKind: 'person', actorId: pm.id })
  })

  it('merges the confirmed order one at a time through the host, at the commits confirmed, holding what the person skipped', async () => {
    const id = await release()
    const a = await item('A', { requestType: 'feature', flag: 'a.flag' })
    const b = await item('B')
    const c = await item('C', { flag: 'c.flag' })
    const ma = await mr(a)
    const mb = await mr(b)
    await mr(c)
    await reviewed(a)
    await reviewed(b)
    await act(pm, (ctx) => addItems(ctx, pm, id, { workItemIds: [a, b, c] }))
    // A duplicate is refused; so is a plan that does not name the commits the merge requests are at now.
    await expect(confirmPlan(deps, pm, id, { order: [a, a], skip: [], manual: [], heads: await headsOf(a) })).rejects.toMatchObject({ statusCode: 422 })
    await expect(confirmPlan(deps, pm, id, { order: [a, b], skip: [], manual: [], heads: [{ mergeRequestId: ma, headSha: 'abcdef0' }] })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'stale_plan', ids: [a, b] } })

    await confirmPlan(deps, pm, id, { order: [b, a], skip: [{ workItemId: c, reason: 'รอทดสอบกับฝ่ายการเงิน' }], manual: [], heads: await headsOf(a, b) })
    await drain()
    expect(host.mergeChangeRequest.mock.calls.map((x) => x[2])).toEqual(['sha' + (await iidOf(mb)), 'sha' + (await iidOf(ma))])
    const v = await releaseView(await db(), pm, id)
    expect(v.release.merge).toMatchObject({ state: 'done', order: [b, a], done: [b, a], confirmedAt: expect.any(String), expiresAt: expect.any(String) })
    expect(v.items.find((i) => i.workItemId === c)).toMatchObject({ status: 'held', heldReason: 'รอทดสอบกับฝ่ายการเงิน' })
    expect(v.heldFlags).toEqual([{ workItemId: c, flag: 'c.flag' }])
    const rows = await (await db()).select().from(mergeRequests).where(eq(mergeRequests.id, ma))
    expect(rows[0]).toMatchObject({ state: 'merged', mergeCommitSha: `merged${await iidOf(ma)}` })
    const audit = v.audit.map((e) => e.type)
    expect(audit).toEqual(expect.arrayContaining(['release.plan_confirmed', 'release.item_held', 'release.merged', 'release.merge_done']))
    expect(v.audit.find((e) => e.type === 'release.plan_confirmed')!.actorName).toBe('pm')
    // Security #5: the audit names the commits confirmed and merged, and the confirming person did the merges.
    const evs = await (await db()).select().from(events).where(eq(events.projectId, projectId))
    const confirmed = evs.find((e) => e.type === 'release.plan_confirmed')!
    expect(confirmed.payload).toMatchObject({ heads: { [ma]: `sha${await iidOf(ma)}`, [mb]: `sha${await iidOf(mb)}` }, targets: [{ repoId, branch: 'main', sha: 'base0' }], expiresAt: expect.any(String) })
    const merged = evs.filter((e) => e.type === 'release.merged')
    expect(merged.map((e) => e.actorId)).toEqual([pm.id, pm.id])
    expect(merged[0]!.payload).toMatchObject({ head: `sha${await iidOf(mb)}`, targetBefore: 'base0', targetAfter: `merged${await iidOf(mb)}` })
    expect(merged[1]!.payload).toMatchObject({ head: `sha${await iidOf(ma)}`, targetBefore: `merged${await iidOf(mb)}`, targetAfter: `merged${await iidOf(ma)}` })
    expect(evs.filter((e) => e.type === 'code.mr_merged').every((e) => e.actorKind === 'person' && e.actorId === pm.id)).toBe(true)
  })

  it('security #2: a push to either side, an expired confirmation or a confirmer without the role stops the run', async () => {
    const id = await release()
    const a = await item('A')
    const ma = await mr(a)
    await reviewed(a)
    await act(pm, (ctx) => addItems(ctx, pm, id, { workItemIds: [a] }))
    const stoppedWith = async () => (await (await db()).select().from(releases).where(eq(releases.id, id)))[0]!.merge
    const confirm = async () => {
      await (await db()).update(releases).set({ merge: { state: 'idle', order: [], done: [], stoppedAt: null, reason: null, by: null } }).where(eq(releases.id, id))
      // Queued nowhere: the test runs the merge job itself, after changing what it changes.
      await confirmPlan({ ...deps, jobs: { send: vi.fn() } as never }, pm, id, { order: [a], skip: [], manual: [], heads: await headsOf(a) })
    }
    const runIt = () => runReleaseMerge(deps, { id })

    // The merge request's branch moved on the host after the confirmation.
    host.changeRequestHealth.mockResolvedValueOnce({ targetBranch: 'main', behindBy: 0, conflicts: false, headSha: 'f00d123', state: 'opened' })
    await confirm()
    await runIt()
    expect(await stoppedWith()).toMatchObject({ state: 'stopped', reason: 'head_moved', stoppedAt: a })
    // The target branch moved.
    await confirm()
    branches.main = 'someone-else'
    await runIt()
    expect(await stoppedWith()).toMatchObject({ state: 'stopped', reason: 'target_moved' })
    // The confirmation expired.
    await confirm()
    await (await db()).update(releases).set({ merge: sql`jsonb_set(merge, '{expiresAt}', to_jsonb((now() - interval '1 minute')::text))` }).where(eq(releases.id, id))
    await runIt()
    expect(await stoppedWith()).toMatchObject({ state: 'stopped', reason: 'confirmation_expired' })
    // The confirmer lost the release role before the run.
    await confirm()
    await (await db()).update(projectMembers).set({ roles: ['DEV'] }).where(eq(projectMembers.personId, pm.id))
    await runIt()
    expect(await stoppedWith()).toMatchObject({ state: 'stopped', reason: 'confirmer_role' })
    await (await db()).update(projectMembers).set({ roles: ['PM', 'DEV'] }).where(eq(projectMembers.personId, pm.id))
    // A push Yoda saw (the webhook moved the head): the review is of other commits now, the run stops.
    await confirm()
    await (await db()).update(mergeRequests).set({ headSha: 'beef123' }).where(eq(mergeRequests.id, ma))
    await runIt()
    expect(await stoppedWith()).toMatchObject({ state: 'stopped', reason: 'review_stale' })
    expect(host.mergeChangeRequest).not.toHaveBeenCalled()
  })

  it('security #7: no merge into a production branch without its readiness check and two people', async () => {
    const id = await release()
    const a = await item('A')
    await mr(a)
    await reviewed(a, { by: pm })
    await act(pm, (ctx) => addItems(ctx, pm, id, { workItemIds: [a] }))
    // The PM approved the review: confirming as well would be one person behind a production merge.
    await expect(confirmPlan(deps, pm, id, { order: [a], skip: [], manual: [], heads: await headsOf(a) })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'production_gate' } })
    const b = await item('B')
    await mr(b)
    await reviewed(b)
    await act(pm, (ctx) => addItems(ctx, pm, id, { workItemIds: [b] }))
    await (await db()).update(infraProdReadiness).set({ ok: false }).where(eq(infraProdReadiness.repoId, repoId))
    await expect(confirmPlan(deps, pm, id, { order: [b], skip: [], manual: [], heads: await headsOf(b) })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'production_gate' } })
    await (await db()).delete(infraProdReadiness)
    await expect(confirmPlan(deps, pm, id, { order: [b], skip: [], manual: [], heads: await headsOf(b) })).rejects.toMatchObject({ statusCode: 409, body: { reason: 'production_gate' } })
  })

  it('stops at the first host refusal and waits while a pipeline runs; items stay put while merging', async () => {
    const id = await release()
    const a = await item('A')
    const b = await item('B')
    await mr(a)
    await mr(b)
    await reviewed(a)
    await reviewed(b)
    await act(pm, (ctx) => addItems(ctx, pm, id, { workItemIds: [a, b] }))
    host.mergeChangeRequest.mockRejectedValueOnce(new HostError('protected', 405, 'forbidden'))
    await confirmPlan(deps, pm, id, { order: [a, b], skip: [], manual: [], heads: await headsOf(a, b) })
    await drain()
    let [r] = await (await db()).select().from(releases).where(eq(releases.id, id))
    expect(r!.merge).toMatchObject({ state: 'stopped', stoppedAt: a, reason: 'host_forbidden', done: [] })
    expect(host.mergeChangeRequest).toHaveBeenCalledTimes(1)

    // A pipeline still running: the run waits and looks again later.
    await (await db()).update(mergeRequests).set({ pipeline: 'running' }).where(eq(mergeRequests.workItemId, a))
    await (await db()).update(releases).set({ merge: { ...r!.merge, state: 'running', stoppedAt: null, reason: null } }).where(eq(releases.id, id))
    const send = vi.fn()
    await runReleaseMerge({ ...deps, jobs: { send } as never }, { id })
    ;[r] = await (await db()).select().from(releases).where(eq(releases.id, id))
    expect(r!.merge).toMatchObject({ state: 'waiting', reason: 'pipeline_running', stoppedAt: a })
    expect(send).toHaveBeenCalledWith('release-merge', { id }, { startAfterSeconds: 60 })
    // Security #3: no item leaves (or joins) the release under a running merge.
    await expect(act(pm, (ctx) => removeItem(ctx, pm, id, b))).rejects.toMatchObject({ statusCode: 409, body: { reason: 'merge_running' } })
    const c = await item('C')
    await expect(act(pm, (ctx) => addItems(ctx, pm, id, { workItemIds: [c] }))).rejects.toMatchObject({ statusCode: 409, body: { reason: 'merge_running' } })
    await act(pm, (ctx) => stopMerge(ctx, pm, id))
    ;[r] = await (await db()).select().from(releases).where(eq(releases.id, id))
    expect(r!.merge).toMatchObject({ state: 'stopped', reason: 'stopped_by_person' })
    await act(pm, (ctx) => removeItem(ctx, pm, id, b))
  })

  it('a run confirmed before 1.45 security fixes (no commits bound) never merges', async () => {
    const id = await release()
    const a = await item('A')
    await mr(a)
    await reviewed(a)
    await act(pm, (ctx) => addItems(ctx, pm, id, { workItemIds: [a] }))
    await (await db()).update(releases).set({ merge: { state: 'running', order: [a], done: [], stoppedAt: null, reason: null, by: pm.id } }).where(eq(releases.id, id))
    await runReleaseMerge(deps, { id })
    const [r] = await (await db()).select().from(releases).where(eq(releases.id, id))
    expect(r!.merge).toMatchObject({ state: 'stopped', reason: 'not_confirmed' })
    expect(host.mergeChangeRequest).not.toHaveBeenCalled()
  })

  it('freezes (cutting release/x.y when the project wants it) and tags only when every item is merged and approved', async () => {
    await (await db()).update(projects).set({ releaseBranches: true }).where(eq(projects.id, projectId))
    const id = await release()
    const a = await item('A', { step: 'qc' })
    const ma = await mr(a, { state: 'merged' })
    await (await db()).update(mergeRequests).set({ mergeCommitSha: 'base0' }).where(eq(mergeRequests.id, ma))
    await act(pm, (ctx) => addItems(ctx, pm, id, { workItemIds: [a] }))
    await expect(freezeRelease(deps, dev, id)).rejects.toMatchObject({ statusCode: 403 })
    await freezeRelease(deps, pm, id)
    expect(host.createBranch).toHaveBeenCalledWith(expect.anything(), 'release/0.1', 'main')
    let v = await releaseView(await db(), pm, id)
    expect(v.release).toMatchObject({ state: 'frozen', branch: 'release/0.1' })
    expect(v.items[0]).toMatchObject({ status: 'merged', reason: 'awaiting_approval' })
    expect(v.tagBlocked).toBe('items_not_ready')
    const input = { version: '0.1.0', changelogTh: '## 0.1.0\n- A', changelogEn: '## 0.1.0\n- A' }
    await expect(tagRelease(deps, pm, id, input)).rejects.toMatchObject({ statusCode: 409, body: { reason: 'items_not_ready' } })

    // QC approved the release: the item is at the close step.
    await (await db()).update(workItems).set({ currentStepKey: 'close' }).where(eq(workItems.id, a))
    await expect(tagRelease(deps, dev, id, input)).rejects.toMatchObject({ statusCode: 403 })
    // Security #4: the branch moved past the release's last merge: not tagged, the person decides.
    branches['release/0.1'] = 'later1'
    expect(await tagRelease(deps, pm, id, input)).toEqual([{ repoId, repoPath: 'lab/app', ok: false, error: 'branch_moved' }])
    expect(host.createTag).not.toHaveBeenCalled()
    branches['release/0.1'] = 'base0'
    const out = await tagRelease(deps, pm, id, input)
    expect(out).toEqual([{ repoId, repoPath: 'lab/app', ok: true, error: null }])
    // Tagged at the exact commit, never at the branch name.
    expect(host.createTag).toHaveBeenCalledWith(expect.anything(), 'v0.1.0', 'base0', 'v0.1.0 ธันวาคม')
    expect(host.createRelease).toHaveBeenCalledWith(expect.anything(), 'v0.1.0', 'ธันวาคม', '## 0.1.0\n- A\n\n---\n\n## 0.1.0\n- A')
    v = await releaseView(await db(), pm, id)
    expect(v.release).toMatchObject({ state: 'released', tags: [{ tag: 'v0.1.0', byHand: false, url: expect.stringContaining('releases') }] })
    expect(v.audit.map((e) => e.type)).toEqual(expect.arrayContaining(['release.frozen', 'release.tagged', 'release.released']))
    // Security #5: the tag event records the commit tagged and the notes published.
    const tagged = (await (await db()).select().from(events).where(eq(events.type, 'release.tagged'))).find((e) => (e.payload as { ok: boolean }).ok)!
    expect(tagged.payload).toMatchObject({ commits: [{ repoId, sha: 'tagsha', ok: true }], notesTh: input.changelogTh, notesEn: input.changelogEn })
    // The next release builds on it.
    const next = await release()
    expect((await releaseView(await db(), pm, next)).release.version).toBe('0.2.0')
  })

  it('tags at the commit the merge run produced', async () => {
    const id = await release()
    const a = await item('A')
    const ma = await mr(a)
    await reviewed(a)
    await act(pm, (ctx) => addItems(ctx, pm, id, { workItemIds: [a] }))
    await confirmPlan(deps, pm, id, { order: [a], skip: [], manual: [], heads: await headsOf(a) })
    await drain()
    await (await db()).update(workItems).set({ currentStepKey: 'close' }).where(eq(workItems.id, a))
    const out = await tagRelease(deps, pm, id, { version: '0.1.0', changelogTh: '- A', changelogEn: '- A' })
    expect(out[0]).toMatchObject({ ok: true })
    expect(host.createTag).toHaveBeenCalledWith(expect.anything(), 'v0.1.0', `merged${await iidOf(ma)}`, expect.any(String))
  })

  it('security #6: restricted titles never reach the notes; a public repo needs an acknowledgement', async () => {
    const dataTemplate = (await latestTemplate(await db(), 'data-request'))!.id
    const id = await release()
    const a = await item('Export HN list for ward 5', { step: 'close' })
    await (await db()).update(workItems).set({ templateId: dataTemplate, state: 'done' }).where(eq(workItems.id, a))
    const ma = await mr(a, { state: 'merged' })
    await (await db()).update(mergeRequests).set({ mergeCommitSha: 'base0' }).where(eq(mergeRequests.id, ma))
    await act(pm, (ctx) => addItems(ctx, pm, id, { workItemIds: [a] }))
    const draft = await draftChangelog(deps, pm, id)
    expect(draft.en).toContain('Data or access change (details restricted)')
    expect(draft.th + draft.en).not.toContain('HN list')
    const leaky = { version: '0.1.0', changelogTh: '- Export HN list for ward 5', changelogEn: draft.en }
    await expect(tagRelease(deps, pm, id, leaky)).rejects.toMatchObject({ statusCode: 409, body: { reason: 'restricted_title', ids: [a] } })
    host.repoIsPublic.mockResolvedValue(true)
    const fine = { version: '0.1.0', changelogTh: draft.th, changelogEn: draft.en }
    await expect(tagRelease(deps, pm, id, fine)).rejects.toMatchObject({ statusCode: 409, body: { reason: 'public_repo', ids: ['lab/app'] } })
    expect(host.createTag).not.toHaveBeenCalled()
    expect(await tagRelease(deps, pm, id, { ...fine, acknowledgePublic: true })).toEqual([{ repoId, repoPath: 'lab/app', ok: true, error: null }])
  })

  it('records a tag made by hand, and only the PM changes the version', async () => {
    const id = await release()
    host.tagCommit.mockResolvedValueOnce('abc123')
    await recordManualTag(deps, pm, id, { repoId, tag: 'v0.1.0-hotfix' })
    const [r] = await (await db()).select().from(releases).where(eq(releases.id, id))
    expect(r!.tags).toEqual([{ repoId, repoPath: 'lab/app', tag: 'v0.1.0-hotfix', sha: 'abc123', url: null, byHand: true }])
    host.tagCommit.mockRejectedValueOnce(new HostError('nope', 404, 'not_found'))
    await expect(recordManualTag(deps, pm, id, { repoId, tag: 'v9' })).rejects.toMatchObject({ body: { reason: 'tag_not_found' } })
    await expect(act(dev, (ctx) => patchRelease(ctx, dev, id, { version: '2.0.0' }))).rejects.toMatchObject({ statusCode: 403 })
    await act(pm, (ctx) => patchRelease(ctx, pm, id, { version: '2.0.0' }))
  })

  it('a lead plans the items of their stream, never others', async () => {
    const s = await newStream()
    const id = await release()
    const mine = await item('Mine', { streamId: s })
    const theirs = await item('Theirs')
    await act(pm, (ctx) => addItems(ctx, pm, id, { workItemIds: [mine, theirs] }))
    await act(lead, (ctx) => holdItem(ctx, lead, id, mine, 'ยังไม่พร้อม'))
    await expect(act(lead, (ctx) => holdItem(ctx, lead, id, theirs, 'x'))).rejects.toMatchObject({ statusCode: 403 })
    const v = await releaseView(await db(), lead, id)
    expect(v.can).toEqual({ plan: true, tag: false })
    const [held] = await (await db()).select().from(releaseItems).where(eq(releaseItems.workItemId, mine))
    expect(held!.heldReason).toBe('ยังไม่พร้อม')
  })

  it('drafts the changelog by kind; a sensitive defect gets a neutral line', async () => {
    const id = await release()
    const a = await item('New invoice', { requestType: 'feature', flag: 'billing.invoice' })
    const b = await item('Patient HN 1234 wrong total')
    await (await db()).insert(defectReports).values({ workItemId: b, kind: 'defect', severity: 'major', steps: [], pageUrl: 'https://app.example.org/', backendBuilds: [], client: {} as never, capturedAt: new Date(), reportedBy: pm.id, sensitive: true })
    await act(pm, (ctx) => addItems(ctx, pm, id, { workItemIds: [a, b] }))
    const out = await draftChangelog(deps, pm, id)
    expect(out.th).toContain('### ความสามารถใหม่')
    expect(out.en).toContain('- New invoice — behind flag `billing.invoice`')
    expect(out.en).toContain('Defect fix (details restricted)')
    expect(out.th + out.en).not.toContain('HN 1234')
    expect(deterministicChangelog('1.0.0', [{ kind: 'breaking', title: 'Drop v1 API', stream: 'API', flag: null }], 'en')).toBe('## 1.0.0\n\n### Breaking changes\n- Drop v1 API (API)')
  })
})

async function iidOf(mrId: string): Promise<number> {
  const [m] = await (await db()).select({ iid: mergeRequests.mrIid }).from(mergeRequests).where(eq(mergeRequests.id, mrId))
  return m!.iid
}
