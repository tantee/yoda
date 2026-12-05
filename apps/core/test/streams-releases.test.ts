import type { Me } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppDeps } from '../src/app.js'
import type { CodeHost } from '../src/code-hosts/host.js'
import { HostError } from '../src/code-hosts/host.js'
import { defectReports, events, mergeRequests, people, projectMembers, projectRepos, projects, releaseItems, releases, runners, streams, tasks, workItemRepos, workItems } from '../src/db/schema.js'
import { runMrEffect } from '../src/gitlab/effects.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { deterministicChangelog, draftChangelog } from '../src/releases/changelog.js'
import { addItems, confirmPlan, createRelease, freezeRelease, holdItem, patchRelease, recordManualTag, runReleaseMerge, stopMerge, tagRelease } from '../src/releases/service.js'
import { changeKind, releaseView } from '../src/releases/view.js'
import { claimTask, type RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { getContextPack } from '../src/runners/work.js'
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
}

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
async function mr(workItemId: string, o: { state?: string; pipeline?: string; files?: string[]; conflicts?: boolean; draft?: boolean } = {}): Promise<string> {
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
      sourceBranch: `yoda/${iid}`,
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

/** An open code review of the item (the merge decides it). */
async function review(workItemId: string): Promise<void> {
  const [t] = await (await db()).insert(tasks).values({ workItemId, projectId, stepKey: 'dev', attempt: 1, type: 'review', role: 'DEV', executor: 'human', state: 'open', templateTaskKey: 'review-code' }).returning()
  await (await db()).insert(events).values({ projectId, workItemId, taskId: t!.id, type: 'task.created', actorKind: 'system', payload: {} })
}

beforeEach(async () => {
  const d = await db()
  await resetDb(d)
  deps = await testDeps()
  for (const f of Object.values(host)) if (typeof f === 'function') f.mockReset()
  host.changeRequestHealth.mockResolvedValue({ targetBranch: 'main', behindBy: 0, conflicts: false, headSha: 'x', state: 'opened' })
  host.changeRequestFiles.mockResolvedValue({ headSha: 'x', files: ['src/a.ts'] })
  host.createBranch.mockResolvedValue({ created: true })
  host.mergeChangeRequest.mockImplementation(async (_r: unknown, n: number) => ({ sha: `merged${n}` }))
  host.createTag.mockResolvedValue({ sha: 'tagsha' })
  host.createRelease.mockResolvedValue({ url: 'https://code.example/lab/app/-/releases/v0.1.0' })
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
    await act(pm, (ctx) => addItems(ctx, pm, id, { workItemIds: [fix, feat, broken, waiting] }))
    const v = await releaseView(await db(), dev, id)
    expect(v.release).toMatchObject({ version: '0.1.0', state: 'planning', itemCount: 4 })
    const status = Object.fromEntries(v.items.map((i) => [i.title, `${i.status}/${i.reason}`]))
    expect(status).toEqual({ 'Fix totals': 'ready_to_merge/ready', 'New invoice': 'ready_to_merge/ready', Conflicting: 'blocked/conflicts', 'No MR yet': 'pending/no_mr' })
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

  it('merges the confirmed order one at a time through the host, holding what the person skipped', async () => {
    const id = await release()
    const a = await item('A', { requestType: 'feature', flag: 'a.flag' })
    const b = await item('B')
    const c = await item('C', { flag: 'c.flag' })
    const ma = await mr(a)
    const mb = await mr(b)
    await mr(c)
    await review(a)
    await review(b)
    await act(pm, (ctx) => addItems(ctx, pm, id, { workItemIds: [a, b, c] }))
    // An item not ready, a duplicate, an item outside the release: refused.
    await expect(act(pm, (ctx) => confirmPlan(ctx, pm, id, { order: [a, a], skip: [], manual: [] }))).rejects.toMatchObject({ statusCode: 422 })
    // The open code review is DEV's: a planner without the role cannot merge it.
    await (await db()).update(projectMembers).set({ roles: ['PM'] }).where(eq(projectMembers.personId, pm.id))
    await expect(act(pm, (ctx) => confirmPlan(ctx, pm, id, { order: [a, b], skip: [], manual: [] }))).rejects.toMatchObject({ statusCode: 403, body: { reason: 'review_role' } })
    await (await db()).update(projectMembers).set({ roles: ['PM', 'DEV'] }).where(eq(projectMembers.personId, pm.id))

    await act(pm, (ctx) => confirmPlan(ctx, pm, id, { order: [b, a], skip: [{ workItemId: c, reason: 'รอทดสอบกับฝ่ายการเงิน' }], manual: [] }))
    await drain()
    expect(host.mergeChangeRequest.mock.calls.map((x) => x[2])).toEqual(['sha' + (await iidOf(mb)), 'sha' + (await iidOf(ma))])
    const v = await releaseView(await db(), pm, id)
    expect(v.release.merge).toMatchObject({ state: 'done', order: [b, a], done: [b, a] })
    expect(v.items.find((i) => i.workItemId === c)).toMatchObject({ status: 'held', heldReason: 'รอทดสอบกับฝ่ายการเงิน' })
    expect(v.heldFlags).toEqual([{ workItemId: c, flag: 'c.flag' }])
    const rows = await (await db()).select().from(mergeRequests).where(eq(mergeRequests.id, ma))
    expect(rows[0]).toMatchObject({ state: 'merged', mergeCommitSha: `merged${await iidOf(ma)}` })
    // The merge approves the code review, as a merge on the host does (gitlab-mr-effect; the test queue drops it).
    await runMrEffect(deps, { id: ma })
    const [rev] = await (await db()).select().from(tasks).where(and(eq(tasks.workItemId, a), eq(tasks.templateTaskKey, 'review-code')))
    expect(rev!.state).toBe('accepted')
    const audit = v.audit.map((e) => e.type)
    expect(audit).toEqual(expect.arrayContaining(['release.plan_confirmed', 'release.item_held', 'release.merged', 'release.merge_done']))
    expect(v.audit.find((e) => e.type === 'release.plan_confirmed')!.actorName).toBe('pm')
  })

  it('stops at the first host refusal and waits while a pipeline runs', async () => {
    const id = await release()
    const a = await item('A')
    const b = await item('B')
    await mr(a)
    await mr(b)
    await act(pm, (ctx) => addItems(ctx, pm, id, { workItemIds: [a, b] }))
    host.mergeChangeRequest.mockRejectedValueOnce(new HostError('protected', 405, 'forbidden'))
    await act(pm, (ctx) => confirmPlan(ctx, pm, id, { order: [a, b], skip: [], manual: [] }))
    await drain()
    let [r] = await (await db()).select().from(releases).where(eq(releases.id, id))
    expect(r!.merge).toMatchObject({ state: 'stopped', stoppedAt: a, reason: 'host_forbidden', done: [] })
    expect(host.mergeChangeRequest).toHaveBeenCalledTimes(1)

    // A pipeline still running: the run waits and looks again later.
    await (await db()).update(mergeRequests).set({ pipeline: 'running' }).where(eq(mergeRequests.workItemId, a))
    await (await db()).update(releases).set({ merge: { state: 'running', order: [a, b], done: [], stoppedAt: null, reason: null, by: pm.id } }).where(eq(releases.id, id))
    const send = vi.fn()
    await runReleaseMerge({ ...deps, jobs: { send } as never }, { id })
    ;[r] = await (await db()).select().from(releases).where(eq(releases.id, id))
    expect(r!.merge).toMatchObject({ state: 'waiting', reason: 'pipeline_running', stoppedAt: a })
    expect(send).toHaveBeenCalledWith('release-merge', { id }, { startAfterSeconds: 60 })
    await act(pm, (ctx) => stopMerge(ctx, pm, id))
    ;[r] = await (await db()).select().from(releases).where(eq(releases.id, id))
    expect(r!.merge).toMatchObject({ state: 'stopped', reason: 'stopped_by_person' })
  })

  it('freezes (cutting release/x.y when the project wants it) and tags only when every item is merged and approved', async () => {
    await (await db()).update(projects).set({ releaseBranches: true }).where(eq(projects.id, projectId))
    const id = await release()
    const a = await item('A', { step: 'qc' })
    await mr(a, { state: 'merged' })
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
    const out = await tagRelease(deps, pm, id, input)
    expect(out).toEqual([{ repoId, repoPath: 'lab/app', ok: true, error: null }])
    expect(host.createTag).toHaveBeenCalledWith(expect.anything(), 'v0.1.0', 'release/0.1', 'v0.1.0 ธันวาคม')
    expect(host.createRelease).toHaveBeenCalledWith(expect.anything(), 'v0.1.0', 'ธันวาคม', '## 0.1.0\n- A\n\n---\n\n## 0.1.0\n- A')
    v = await releaseView(await db(), pm, id)
    expect(v.release).toMatchObject({ state: 'released', tags: [{ tag: 'v0.1.0', byHand: false, url: expect.stringContaining('releases') }] })
    expect(v.audit.map((e) => e.type)).toEqual(expect.arrayContaining(['release.frozen', 'release.tagged', 'release.released']))
    // The next release builds on it.
    const next = await release()
    expect((await releaseView(await db(), pm, next)).release.version).toBe('0.2.0')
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
