import type { FastifyInstance } from 'fastify'
import { WORKSPACE_TEAM_MAX, type LiveEvent, type Task, type WorkItemDetail, type WorkspaceCandidate, type WorkspaceFullView, type WorkspacePresence } from '@yoda/shared'
import { and, eq, isNull, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { events, notifications, projects, taskTeammates, taskTeams, tasks, workspaceScreenLocks, workspaces } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { notifyMentions, resetPresence, stopTurns, trackTurn } from '../src/workspace/team.js'
import { closeExpired } from '../src/work/teammates.js'
import { recordEvent, runWork } from '../src/work/context.js'
import { resetDb, testConfig, testDb, seedWorkflow193 } from './helpers.js'
import { acceptStepAdvance, auth, withRev, login, makeApp, type Who } from './support.js'

/**
 * Teammates in a workspace (1.98.0, docs/design/workspace-teammates.md phase 1): the owner (the task's assignee), a PM or
 * an admin adds project members as co-editors; they edit but do not agree, ask or hand in; removal ends their access at
 * once; the previous owner stays for 7 days after a reassignment; presence; the soft lock on a screen; the running turn.
 */

let app: FastifyInstance
let queue: InlineJobQueue
let bus: LiveBus
let admin: Who
let pm: Who
let ba: Who
let dev: Who
let qa: Who
let outsider: Who
let nurse: Who

const call = async (who: Who, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown) => app.inject({ method, url, headers: auth(who), payload: (await withRev(url, payload)) as object | undefined })

async function boot() {
  queue = new InlineJobQueue({
    ignore: ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-effect', 'gitlab-mr-reconcile', 'phase-plan', 'step-suggest', 'topic-actions', 'task-briefing', 'notify-deliver'] as never,
  })
  bus = new LiveBus()
  app = await makeApp({ jobs: queue, bus, config: testConfig() })
  admin = await login(app, 'boss', { staff: true })
  pm = await login(app, 'pm', { staff: true })
  ba = await login(app, 'ba', { staff: true })
  dev = await login(app, 'dev', { staff: true })
  qa = await login(app, 'qa', { staff: true })
  outsider = await login(app, 'outsider', { staff: true })
  nurse = await login(app, 'nurse1')
}

async function project(name = 'นัดผู้ป่วยนอก'): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name, description: 'ระบบนัด' })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [ba, ['BA']], [dev, ['DEV']], [qa, ['QC']]] as [Who, string[]][]) {
    expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  }
  return id
}
const detail = async (id: string): Promise<WorkItemDetail> => (await call(pm, 'GET', `/work-items/${id}`)).json()
const latest = async (id: string, key: string): Promise<Task | undefined> => (await detail(id)).tasks.filter((t) => t.templateTaskKey === key).at(-1)
async function drive(id: string, key: string, who: Who, result: Record<string, unknown> = { text: 'ok' }): Promise<void> {
  const t = (await latest(id, key))!
  if (t.assigneeId !== who.id) expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: who.id })).statusCode).toBe(200)
  const res = await call(who, 'POST', `/tasks/${t.id}/submit`, result)
  expect(res.statusCode, `${key}: ${res.body}`).toBe(200)
  await acceptStepAdvance(app, pm, id)
}

/** A feature at the BA's clarify task (owner: ba) with the workspace open and a screen S-1 (version 2). */
async function workspace(projectId?: string): Promise<{ projectId: string; itemId: string; taskId: string; ws: WorkspaceFullView }> {
  const p = projectId ?? (await project())
  const res = await call(pm, 'POST', `/projects/${p}/work-items`, { title: 'นัดตรวจติดตามออนไลน์', description: 'ให้ผู้ป่วยเลื่อนนัดเอง', templateKey: 'new-feature', requesterId: nurse.id })
  expect(res.statusCode, res.body).toBe(201)
  const itemId = (res.json() as WorkItemDetail).id
  await drive(itemId, 'accept-intake', pm, { text: '', decision: 'approve' })
  await drive(itemId, 'draft-requirements', ba, { text: 'ข้อกำหนด' })
  const db = await testDb()
  const d = (await latest(itemId, 'draft-requirements'))!
  await db
    .update(tasks)
    .set({ result: { text: 'ข้อกำหนด', attachmentIds: [], data: { view: 'requirements', version: 1, stories: [{ id: 'US-1', role: 'ผู้ป่วย', want: 'เลื่อนนัดเอง', so: 'ไม่ต้องโทร', ac: [] }], outOfScope: [], openQuestions: [] } } as never })
    .where(eq(tasks.id, d.id))
  await drive(itemId, 'answer-questions', nurse, { text: 'ไม่นับ', data: { view: 'questions', version: 1, answers: [] } })
  const t = (await latest(itemId, 'clarify-requirements'))!
  if (t.assigneeId !== ba.id) expect((await call(pm, 'POST', `/tasks/${t.id}/assign`, { personId: ba.id })).statusCode).toBe(200)
  const opened = await call(ba, 'POST', `/tasks/${t.id}/workspace`)
  expect(opened.statusCode, opened.body).toBe(200)
  const id = (opened.json() as { id: string }).id
  const added = await call(ba, 'POST', `/workspaces/${id}/ops`, { base: 1, ops: [{ op: 'add', kind: 'screen', fields: { title: 'นัดของฉัน', stories: ['US-1'], states: [{ id: 'list', label: 'มีนัด' }] } }] })
  expect(added.statusCode, added.body).toBe(200)
  return { projectId: p, itemId, taskId: t.id, ws: (added.json() as { workspace: WorkspaceFullView }).workspace }
}

/** 1.106.0: the team of a task's slot, and its member rows (removed ones too). */
async function teamOf(taskId: string) {
  const db = await testDb()
  const [t] = await db.select().from(tasks).where(eq(tasks.id, taskId))
  const [team] = await db.select().from(taskTeams).where(and(eq(taskTeams.workItemId, t!.workItemId), eq(taskTeams.templateTaskKey, t!.templateTaskKey)))
  return team ?? null
}
async function teamRows(taskId: string) {
  const team = await teamOf(taskId)
  return team ? (await testDb()).select().from(taskTeammates).where(eq(taskTeammates.teamId, team.id)) : []
}

const view = async (who: Who, id: string): Promise<WorkspaceFullView> => {
  const res = await call(who, 'GET', `/workspaces/${id}`)
  expect(res.statusCode, res.body).toBe(200)
  return res.json() as WorkspaceFullView
}
const add = (who: Who, wsId: string, personId: string, note?: string) => call(who, 'POST', `/workspaces/${wsId}/members`, { personId, ...(note ? { note } : {}) })
const edit = (who: Who, wsId: string, base: number, want = 'แก้โดยทีม') => call(who, 'POST', `/workspaces/${wsId}/ops`, { base, ops: [{ op: 'update', id: 'US-1', fields: { want } }] })

describe('workspace teammates', { timeout: 60_000 }, () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    await seedWorkflow193(await testDb())
    resetPresence()
    await boot()
  }, 60_000)
  afterEach(async () => {
    vi.restoreAllMocks()
    await queue.drain()
    await app.close()
  })

  it('the owner adds a project member as a co-editor: they edit, the history names them, they do not agree', async () => {
    const { ws } = await workspace()
    // A DEV of the project reads the workspace but may not change it.
    expect((await view(dev, ws.id)).access).toBe('viewer')
    expect((await edit(dev, ws.id, ws.headN)).statusCode).toBe(403)

    const candidates = (await call(ba, 'GET', `/workspaces/${ws.id}/team/candidates`)).json() as WorkspaceCandidate[]
    expect(candidates.map((c) => c.personId)).toEqual(expect.arrayContaining([dev.id, qa.id, pm.id]))
    expect(candidates.map((c) => c.personId)).not.toContain(ba.id)
    expect(candidates.map((c) => c.personId)).not.toContain(outsider.id)

    const res = await add(ba, ws.id, dev.id, 'ช่วยทำหน้าจอนัดหน่อย')
    expect(res.statusCode, res.body).toBe(200)
    const after = res.json() as WorkspaceFullView
    expect(after.access).toBe('owner')
    expect(after.team.owner?.personId).toBe(ba.id)
    expect(after.team.members).toEqual([expect.objectContaining({ personId: dev.id, role: 'editor', note: 'ช่วยทำหน้าจอนัดหน่อย', keptUntil: null })])
    expect(after.team.canManage).toBe(true)

    const mine = await view(dev, ws.id)
    expect(mine).toMatchObject({ access: 'teammate', canEdit: true, canAgree: false, canHandOff: false })
    expect(mine.team.canManage).toBe(false)
    expect(mine.asking?.canAsk ?? false).toBe(false)
    const edited = await edit(dev, ws.id, mine.headN)
    expect(edited.statusCode, edited.body).toBe(200)
    const v = (edited.json() as { n: number; workspace: WorkspaceFullView }).workspace
    // Re-review of #193, N1: the edit went straight onto the page's version; its revision is the new head's.
    expect(edited.json()).toMatchObject({ onBase: true, rev: v.headRev })
    // Sent again from the revision the fold rewrote: taken in (no clash), but not on the base, so the page must not
    // chain its next queued edit onto it.
    const stale = await call(dev, 'POST', `/workspaces/${ws.id}/ops`, { base: v.headN, rev: mine.headRev, ops: [{ op: 'add', kind: 'screen', fields: { title: 'อีกหน้า', stories: ['US-1'], states: [{ id: 'list', label: 'มีนัด' }] } }] })
    expect(stale.statusCode, stale.body).toBe(200)
    expect(stale.json()).toMatchObject({ onBase: false })
    expect(v.versions.find((x) => x.n === v.headN)).toMatchObject({ authorId: dev.id, source: 'edit' })
    expect(v.editedSinceAgreed.names).toEqual(expect.arrayContaining(['dev']))

    // A teammate does not agree, ask the requester or manage the team (D1, D5).
    expect((await call(dev, 'POST', `/workspaces/${ws.id}/agree`, { n: v.headN })).statusCode).toBe(403)
    expect((await call(dev, 'POST', `/workspaces/${ws.id}/asks`, { questionIds: ['Q-1'], baseN: v.headN })).statusCode).toBe(403)
    expect((await call(dev, 'GET', `/workspaces/${ws.id}/asks/preview`)).statusCode).toBe(403)
    expect((await add(dev, ws.id, qa.id)).statusCode).toBe(403)
    expect((await call(dev, 'GET', `/workspaces/${ws.id}/team/candidates`)).statusCode).toBe(403)
    // The owner agrees the teammate's version (the history names who edited since).
    expect((await call(ba, 'POST', `/workspaces/${ws.id}/agree`, { n: v.headN })).statusCode).toBe(200)

    const db = await testDb()
    // 1.106.0: the team is the task's; the notice links to the task page (its workspace opens there).
    const note = (await db.select().from(notifications).where(eq(notifications.personId, dev.id))).find((n) => n.link === `/todo/${ws.taskId}`)
    expect(note).toMatchObject({ kind: 'workspace_team', body: 'ช่วยทำหน้าจอนัดหน่อย' })
    expect(note!.title).toContain('นัดตรวจติดตามออนไลน์')
    const ev = await db.select().from(events).where(and(eq(events.type, 'task.teammate_added'), eq(events.taskId, ws.taskId!), sql`${events.payload}->'workspaceIds' ? ${ws.id}`))
    expect(ev).toHaveLength(1)
  })

  it('who may add whom: the owner, a PM or an admin; project members only; not the owner; not twice; at most 8', async () => {
    const { ws, projectId } = await workspace()
    // Another BA of the project edits by role but does not manage the team.
    const ba2 = await login(app, 'ba2', { staff: true })
    expect((await call(admin, 'PUT', `/projects/${projectId}/members/${ba2.id}`, { roles: ['BA'] })).statusCode).toBe(200)
    expect((await add(ba2, ws.id, dev.id)).statusCode).toBe(403)
    expect((await add(pm, ws.id, dev.id)).statusCode).toBe(200)
    expect((await add(admin, ws.id, qa.id)).statusCode).toBe(200)
    // Not in the project (cross-project): refused, and never told more.
    const r1 = await add(ba, ws.id, outsider.id)
    expect(r1.statusCode).toBe(422)
    expect(r1.json()).toMatchObject({ reason: 'not_project_member' })
    // A requester (not staff) even if made a member.
    expect((await call(admin, 'PUT', `/projects/${projectId}/members/${nurse.id}`, { roles: ['DEV'] })).statusCode).not.toBe(500)
    expect((await add(ba, ws.id, nurse.id)).statusCode).toBe(422)
    expect((await add(ba, ws.id, ba.id)).json()).toMatchObject({ reason: 'already_owner' })
    expect((await add(ba, ws.id, dev.id)).json()).toMatchObject({ reason: 'already_member' })
    // An outsider does not even see the workspace.
    expect((await add(outsider, ws.id, dev.id)).statusCode).toBe(404)
    expect((await call(outsider, 'GET', `/workspaces/${ws.id}`)).statusCode).toBe(404)

    for (let i = 0; i < WORKSPACE_TEAM_MAX - 2; i++) {
      const p = await login(app, `extra${i}`, { staff: true })
      expect((await call(admin, 'PUT', `/projects/${projectId}/members/${p.id}`, { roles: ['DEV'] })).statusCode).toBe(200)
      expect((await add(ba, ws.id, p.id)).statusCode).toBe(200)
    }
    const last = await login(app, 'extra-last', { staff: true })
    expect((await call(admin, 'PUT', `/projects/${projectId}/members/${last.id}`, { roles: ['DEV'] })).statusCode).toBe(200)
    const full = await add(ba, ws.id, last.id)
    expect(full.statusCode).toBe(409)
    expect(full.json()).toMatchObject({ reason: 'team_full' })
  })

  it('removing a teammate ends their access at once; their versions stay; a teammate may leave', async () => {
    const { ws } = await workspace()
    await add(ba, ws.id, dev.id)
    await add(ba, ws.id, qa.id)
    const e = await edit(dev, ws.id, ws.headN)
    expect(e.statusCode).toBe(200)
    const n = (e.json() as { n: number }).n
    // Their running turn is stopped (D15).
    const turn = trackTurn(ws.id, dev.id)
    const qaTurn = trackTurn(ws.id, qa.id)
    expect((await call(dev, 'DELETE', `/workspaces/${ws.id}/members/${qa.id}`)).statusCode).toBe(403)
    expect((await call(ba, 'DELETE', `/workspaces/${ws.id}/members/${dev.id}`)).statusCode).toBe(204)
    expect(turn.signal.aborted).toBe(true)
    expect(qaTurn.signal.aborted).toBe(false)
    turn.done()
    qaTurn.done()
    expect((await edit(dev, ws.id, n, 'อีกครั้ง')).statusCode).toBe(403)
    const v = await view(dev, ws.id)
    expect(v.access).toBe('viewer')
    expect(v.versions.find((x) => x.n === n)).toMatchObject({ authorId: dev.id })
    expect(v.team.members.map((m) => m.personId)).toEqual([qa.id])
    // Told in Yoda only.
    const db = await testDb()
    const notes = await db.select().from(notifications).where(eq(notifications.personId, dev.id))
    expect(notes.some((x) => x.title.startsWith('คุณไม่ได้อยู่ในทีม'))).toBe(true)
    // A teammate leaves on their own; removing again is a 404.
    expect((await call(qa, 'DELETE', `/workspaces/${ws.id}/members/${qa.id}`)).statusCode).toBe(204)
    expect((await call(ba, 'DELETE', `/workspaces/${ws.id}/members/${qa.id}`)).statusCode).toBe(404)
    const rows = await teamRows(ws.taskId!)
    expect(rows.map((r) => [r.personId, r.removedReason]).sort()).toEqual([[dev.id, 'removed'], [qa.id, 'left']].sort())
    // They can be added again (a new row).
    expect((await add(ba, ws.id, dev.id)).statusCode).toBe(200)
    expect((await edit(dev, ws.id, (await view(dev, ws.id)).headN, 'กลับมาแล้ว')).statusCode).toBe(200)
  })

  it('a teammate who leaves the project, an archived project, or an item past the step: no more edits', async () => {
    const { ws, projectId, itemId } = await workspace()
    await add(ba, ws.id, dev.id)
    await add(ba, ws.id, qa.id)
    // Left the project: the member row stays but counts for nothing (and they no longer see the workspace).
    expect((await call(admin, 'DELETE', `/projects/${projectId}/members/${qa.id}`)).statusCode).toBeLessThan(300)
    expect((await call(qa, 'GET', `/workspaces/${ws.id}`)).statusCode).toBe(404)
    expect((await edit(qa, ws.id, ws.headN)).statusCode).toBe(404)

    // The item moves past the step: the teammate keeps reading, not editing.
    const db = await testDb()
    await db.update(tasks).set({ state: 'accepted' }).where(eq(tasks.id, ws.taskId!))
    expect((await view(dev, ws.id)).access).toBe('viewer')
    expect((await edit(dev, ws.id, ws.headN)).statusCode).toBe(403)
    expect((await add(ba, ws.id, qa.id)).statusCode).toBe(403)
    await db.update(tasks).set({ state: 'in_progress' }).where(eq(tasks.id, ws.taskId!))
    expect((await edit(dev, ws.id, ws.headN)).statusCode).toBe(200)

    // An archived project is read-only for everyone.
    await db.update(projects).set({ status: 'archived' }).where(eq(projects.id, projectId))
    expect((await edit(dev, ws.id, ws.headN + 1, 'อีก')).statusCode).toBe(409)
    expect((await add(ba, ws.id, qa.id)).statusCode).toBe(409)
    expect((await call(dev, 'POST', `/workspaces/${ws.id}/screens/S-1/lock`, {})).statusCode).toBe(409)
    expect(itemId).toBeTruthy()
  })

  it('a teammate of one workspace has no right in another (another item, another project)', async () => {
    const { ws, projectId } = await workspace()
    await add(ba, ws.id, dev.id)
    const second = await workspace(projectId)
    expect((await view(dev, second.ws.id)).access).toBe('viewer')
    expect((await edit(dev, second.ws.id, second.ws.headN)).statusCode).toBe(403)
    const other = await project('อีกโครงการ')
    const third = await workspace(other)
    // dev is a member of the other project too (by `project()`), as a DEV: still only a viewer there.
    expect((await edit(dev, third.ws.id, third.ws.headN)).statusCode).toBe(403)
    // The owner of the first cannot add people to the third's team.
    const pm2 = await login(app, 'pm2', { staff: true })
    expect((await call(admin, 'PUT', `/projects/${other}/members/${pm2.id}`, { roles: ['PM'] })).statusCode).toBe(200)
    expect((await add(pm2, ws.id, dev.id)).statusCode).toBe(404)
  })

  it('a reassignment keeps the previous owner for 7 days (D12); the new owner keeps them or not', async () => {
    const { ws, taskId } = await workspace()
    await add(ba, ws.id, dev.id)
    // The PM gives the task to the teammate: they own it now, and the previous owner stays as a teammate.
    expect((await call(pm, 'POST', `/tasks/${taskId}/assign`, { personId: dev.id })).statusCode).toBe(200)
    const v = await view(dev, ws.id)
    expect(v.access).toBe('owner')
    expect(v.team.owner?.personId).toBe(dev.id)
    const kept = v.team.members.find((m) => m.personId === ba.id)!
    expect(kept.keptUntil).not.toBeNull()
    const days = (new Date(kept.keptUntil!).getTime() - Date.now()) / 86_400_000
    expect(days).toBeGreaterThan(6.9)
    expect(days).toBeLessThanOrEqual(7)
    expect(v.team.members.some((m) => m.personId === dev.id)).toBe(false)
    const db = await testDb()
    const ev = await db.select().from(events).where(eq(events.type, 'task.team_owner_changed'))
    expect(ev.at(-1)!.payload).toMatchObject({ workspaceIds: [ws.id], from: ba.id, to: dev.id, kept: true })

    // The new owner keeps them with no end.
    const keep = await call(dev, 'POST', `/workspaces/${ws.id}/members/${ba.id}`, { action: 'keep' })
    expect(keep.statusCode, keep.body).toBe(200)
    expect((keep.json() as WorkspaceFullView).team.members.find((m) => m.personId === ba.id)!.keptUntil).toBeNull()

    // A previous owner whose days ran out is not a teammate any more (qa: not a role editor).
    expect((await call(pm, 'POST', `/tasks/${taskId}/assign`, { personId: qa.id })).statusCode).toBe(200)
    expect((await call(pm, 'POST', `/tasks/${taskId}/assign`, { personId: ba.id })).statusCode).toBe(200)
    const rows = (await teamRows(taskId)).filter((r) => r.personId === qa.id)
    expect(rows.at(-1)!.keptUntil).not.toBeNull()
    expect((await view(qa, ws.id)).access).toBe('teammate')
    await db.update(taskTeammates).set({ keptUntil: sql`now() - interval '1 minute'` }).where(eq(taskTeammates.personId, qa.id))
    expect((await view(qa, ws.id)).access).toBe('viewer')
    expect((await edit(qa, ws.id, (await view(ba, ws.id)).headN)).statusCode).toBe(403)
    // ... and can be added again.
    expect((await add(ba, ws.id, qa.id)).statusCode).toBe(200)
    // The task's team remembers its owner.
    expect((await teamOf(taskId))!.ownerId).toBe(ba.id)
  })

  it('security review of #193, B1: reassigning again and again, after a kept row expired too, never fails; one open row each', async () => {
    const { ws, taskId } = await workspace()
    const db = await testDb()
    const assign = async (who: Who) => {
      const r = await call(pm, 'POST', `/tasks/${taskId}/assign`, { personId: who.id })
      expect(r.statusCode, r.body).toBe(200)
    }
    const team = async () => (await teamOf(taskId))!.id
    const open = async (who: Who) => db.select().from(taskTeammates).where(and(eq(taskTeammates.teamId, await team()), eq(taskTeammates.personId, who.id), isNull(taskTeammates.removedAt)))
    const expire = (who: Who) => db.update(taskTeammates).set({ keptUntil: sql`now() - interval '1 minute'` }).where(and(eq(taskTeammates.personId, who.id), isNull(taskTeammates.removedAt)))
    // A (ba) -> B (dev): A kept. A's days run out. B -> A: A owns it again. A -> C (qa): A kept again.
    await assign(dev)
    await expire(ba)
    await assign(ba)
    expect(await open(ba)).toHaveLength(0)
    await assign(qa)
    expect(await open(ba)).toHaveLength(1)
    // Again, with the kept rows of dev and ba both run out and nobody sweeping them: still fine.
    await expire(ba)
    await expire(dev)
    await assign(dev)
    await assign(ba)
    await assign(dev)
    for (const who of [ba, dev, qa]) expect((await open(who)).length).toBeLessThanOrEqual(1)
    expect((await open(ba))[0]!.keptUntil).not.toBeNull()
    expect((await teamOf(taskId))!.ownerId).toBe(dev.id)
    // The nightly sweep ends rows whose days ran out.
    await expire(ba)
    expect(await closeExpired(db)).toBeGreaterThanOrEqual(1)
    expect(await open(ba)).toHaveLength(0)
    expect(await db.select().from(taskTeammates).where(and(eq(taskTeammates.personId, ba.id), eq(taskTeammates.removedReason, 'expired')))).not.toHaveLength(0)
  })

  it('security review of #193, M2: a person whose task was taken away (role removed) does not come back as a kept teammate', async () => {
    const { ws, taskId, projectId } = await workspace()
    const db = await testDb()
    // The PM takes the BA role from ba: their task is unassigned, and the workspace has no owner.
    expect((await call(admin, 'PUT', `/projects/${projectId}/members/${ba.id}`, { roles: ['DEV'] })).statusCode).toBe(200)
    expect((await db.select({ assigneeId: tasks.assigneeId }).from(tasks).where(eq(tasks.id, taskId)))[0]!.assigneeId).toBeNull()
    expect((await teamOf(taskId))!.ownerId).toBeNull()
    // Later the task goes to someone else: ba is not brought back.
    expect((await call(admin, 'PUT', `/projects/${projectId}/members/${dev.id}`, { roles: ['DEV', 'BA'] })).statusCode).toBe(200)
    const r = await call(pm, 'POST', `/tasks/${taskId}/assign`, { personId: dev.id })
    expect(r.statusCode, r.body).toBe(200)
    const v = await view(dev, ws.id)
    expect(v.team.owner?.personId).toBe(dev.id)
    expect(v.team.members.some((m) => m.personId === ba.id)).toBe(false)
    expect((await view(ba, ws.id)).access).toBe('viewer')
    expect((await edit(ba, ws.id, v.headN)).statusCode).toBe(403)
  })

  it('presence: who is here and what they look at, sent live to the project; outsiders see nothing', async () => {
    const { ws } = await workspace()
    const seen: LiveEvent[] = []
    bus.subscribe((e) => void (e.type === 'workspace.presence' && seen.push(e)))
    const r1 = await call(ba, 'POST', `/workspaces/${ws.id}/presence`, { tab: 'map', elementId: 'US-1', editing: true })
    expect(r1.statusCode, r1.body).toBe(200)
    await call(dev, 'POST', `/workspaces/${ws.id}/presence`, { tab: 'screens' })
    const here = (await view(dev, ws.id)).present
    expect(here.map((p) => [p.personId, p.tab, p.elementId, p.editing]).sort()).toEqual(
      [
        [ba.id, 'map', 'US-1', true],
        [dev.id, 'screens', null, false],
      ].sort(),
    )
    expect(seen).toHaveLength(2)
    expect(seen[1]!).toMatchObject({ projectId: ws.projectId, personId: null, payload: { workspaceId: ws.id } })
    // A plain heartbeat (no change) is not sent again.
    await call(dev, 'POST', `/workspaces/${ws.id}/presence`, { tab: 'screens' })
    expect(seen).toHaveLength(2)
    // Leaving is sent.
    expect((await call(dev, 'DELETE', `/workspaces/${ws.id}/presence`)).statusCode).toBe(204)
    expect(((seen.at(-1)!.payload as { present: WorkspacePresence[] }).present).map((p) => p.personId)).toEqual([ba.id])
    // Outsiders and requesters: 404, and nothing kept.
    expect((await call(outsider, 'POST', `/workspaces/${ws.id}/presence`, {})).statusCode).toBe(404)
    expect((await call(nurse, 'POST', `/workspaces/${ws.id}/presence`, {})).statusCode).toBe(403)
    // A bad element id is refused.
    expect((await call(ba, 'POST', `/workspaces/${ws.id}/presence`, { elementId: '<img>' })).statusCode).toBe(400)
    // Over the limit: dropped quietly.
    for (let i = 0; i < 10; i++) expect((await call(dev, 'POST', `/workspaces/${ws.id}/presence`, { tab: i % 2 ? 'map' : 'tree' })).statusCode).toBe(200)
  })

  it('the soft lock on a screen: one person in the hand editor; the owner may take it over', async () => {
    const { ws } = await workspace()
    await add(ba, ws.id, dev.id)
    const took = await call(dev, 'POST', `/workspaces/${ws.id}/screens/S-1/lock`, {})
    expect(took.statusCode, took.body).toBe(200)
    expect(took.json()).toEqual([expect.objectContaining({ screenKey: 'S-1', personId: dev.id, mine: true })])
    // A viewer may not take a lock.
    expect((await call(qa, 'POST', `/workspaces/${ws.id}/screens/S-1/lock`, {})).statusCode).toBe(403)
    // The owner finds it taken, and their page save is refused while it is.
    const busy = await call(ba, 'POST', `/workspaces/${ws.id}/screens/S-1/lock`, {})
    expect(busy.statusCode).toBe(409)
    expect(busy.json()).toMatchObject({ reason: 'screen_locked', holder: 'dev' })
    const save = await call(ba, 'POST', `/workspaces/${ws.id}/screens/hand`, { screen: 'S-1', baseRoundId: '00000000-0000-4000-8000-000000000000', base: ws.headN, html: '<!doctype html><html><head></head><body><p>x</p></body></html>' })
    expect(save.statusCode).toBe(409)
    expect(save.json()).toMatchObject({ reason: 'screen_locked' })
    expect((await view(ba, ws.id)).screenLocks).toEqual([expect.objectContaining({ screenKey: 'S-1', personId: dev.id, mine: false })])
    // A teammate may not take it over; the owner may (recorded).
    await add(ba, ws.id, qa.id)
    expect((await call(qa, 'POST', `/workspaces/${ws.id}/screens/S-1/lock`, { takeOver: true })).statusCode).toBe(403)
    expect((await call(ba, 'POST', `/workspaces/${ws.id}/screens/S-1/lock`, { takeOver: true })).statusCode).toBe(200)
    const db = await testDb()
    expect(await db.select().from(events).where(eq(events.type, 'workspace.screen_taken_over'))).toHaveLength(1)
    expect((await call(dev, 'POST', `/workspaces/${ws.id}/screens/S-1/lock`, {})).statusCode).toBe(409)
    // Let go: free again. Someone else's DELETE does nothing.
    expect((await call(dev, 'DELETE', `/workspaces/${ws.id}/screens/S-1/lock`)).statusCode).toBe(204)
    expect((await view(dev, ws.id)).screenLocks).toHaveLength(1)
    expect((await call(ba, 'DELETE', `/workspaces/${ws.id}/screens/S-1/lock`)).statusCode).toBe(204)
    expect((await view(dev, ws.id)).screenLocks).toHaveLength(0)
    // A lock with no heartbeat for over two minutes has ended.
    expect((await call(dev, 'POST', `/workspaces/${ws.id}/screens/S-1/lock`, {})).statusCode).toBe(200)
    await db.update(workspaceScreenLocks).set({ heartbeatAt: sql`now() - interval '3 minutes'` })
    expect((await call(ba, 'POST', `/workspaces/${ws.id}/screens/S-1/lock`, {})).statusCode).toBe(200)
    // Removing a teammate lets their screens go.
    expect((await call(ba, 'DELETE', `/workspaces/${ws.id}/screens/S-1/lock`)).statusCode).toBe(204)
    expect((await call(dev, 'POST', `/workspaces/${ws.id}/screens/S-1/lock`, {})).statusCode).toBe(200)
    expect((await call(ba, 'DELETE', `/workspaces/${ws.id}/members/${dev.id}`)).statusCode).toBe(204)
    expect(await db.select().from(workspaceScreenLocks)).toHaveLength(0)
    // Bad keys never reach the database.
    expect((await call(ba, 'POST', `/workspaces/${ws.id}/screens/x'--/lock`, {})).statusCode).toBe(400)
    // L1: only a screen the workspace has.
    expect((await call(ba, 'POST', `/workspaces/${ws.id}/screens/S-999/lock`, {})).json()).toMatchObject({ reason: 'unknown_screen' })
    expect(await db.select().from(workspaceScreenLocks)).toHaveLength(0)
  })

  it('1.99.2: a workspace opened before 1.98.0 (no owner recorded, no member rows) shows in full to its owner', async () => {
    const { ws } = await workspace()
    const db = await testDb()
    await db.delete(taskTeams)
    await db.update(workspaces).set({ turnPersonId: null, turnStartedAt: null }).where(eq(workspaces.id, ws.id))
    const v = await view(ba, ws.id)
    expect(v).toMatchObject({ access: 'owner', canEdit: true, headN: ws.headN })
    expect(v.model).toBeTruthy()
    expect(v.team.members).toEqual([])
    expect(v.team.owner).toMatchObject({ personId: ba.id })
  })

  it('the running turn: the team sees who asked; the asker, the owner or a PM stops it; a teammate may not', async () => {
    const { ws } = await workspace()
    await add(ba, ws.id, dev.id)
    await add(ba, ws.id, qa.id)
    const db = await testDb()
    await db.update(workspaces).set({ turnStartedAt: sql`now()`, turnPersonId: dev.id }).where(eq(workspaces.id, ws.id))
    const v = await view(qa, ws.id)
    expect(v.turn).toMatchObject({ personId: dev.id, name: 'dev', canStop: false })
    expect((await view(dev, ws.id)).turn?.canStop).toBe(true)
    expect((await view(ba, ws.id)).turn?.canStop).toBe(true)
    expect((await call(qa, 'POST', `/workspaces/${ws.id}/turn/stop`)).statusCode).toBe(403)
    // A turn this process runs is aborted; one it does not (lost) has its slot freed.
    const t = trackTurn(ws.id, dev.id)
    expect((await call(pm, 'POST', `/workspaces/${ws.id}/turn/stop`)).statusCode).toBe(200)
    expect(t.signal.aborted).toBe(true)
    t.done()
    // Re-review of #193, N4: an untracked slot this young may be a turn between taking it and tracking it: kept.
    const young = await call(dev, 'POST', `/workspaces/${ws.id}/turn/stop`)
    expect(young.statusCode).toBe(409)
    expect(young.json()).toMatchObject({ reason: 'turn_starting' })
    expect((await view(dev, ws.id)).turn).not.toBeNull()
    await db.update(workspaces).set({ turnStartedAt: sql`now() - interval '1 minute'` }).where(eq(workspaces.id, ws.id))
    expect((await call(dev, 'POST', `/workspaces/${ws.id}/turn/stop`)).statusCode).toBe(200)
    expect((await view(dev, ws.id)).turn).toBeNull()
    expect((await call(dev, 'POST', `/workspaces/${ws.id}/turn/stop`)).json()).toMatchObject({ reason: 'no_turn' })
    expect(await db.select().from(events).where(eq(events.type, 'workspace.turn_stopped'))).toHaveLength(2)
    expect(stopTurns(ws.id)).toBe(0)
    // M1: the system's draft is tracked too: stopping it aborts it and leaves its slot to it (it ends it itself).
    await db.update(workspaces).set({ turnStartedAt: sql`now()`, turnPersonId: null }).where(eq(workspaces.id, ws.id))
    expect((await view(ba, ws.id)).turn).toMatchObject({ personId: null, canStop: true })
    const draft = trackTurn(ws.id, null)
    expect((await call(ba, 'POST', `/workspaces/${ws.id}/turn/stop`)).statusCode).toBe(200)
    expect(draft.signal.aborted).toBe(true)
    expect((await db.select({ at: workspaces.turnStartedAt }).from(workspaces).where(eq(workspaces.id, ws.id)))[0]!.at).not.toBeNull()
    draft.done()
  })

  it('@mentions notify only the owner, teammates and role editors, never the writer; the title only', async () => {
    const { ws } = await workspace()
    await add(ba, ws.id, dev.id)
    const db = await testDb()
    const [row] = await db.select().from(workspaces).where(eq(workspaces.id, ws.id))
    const me = { id: dev.id, isStaff: true, isAdmin: false } as never
    await notifyMentions(app.deps, me, row!, '00000000-0000-4000-8000-0000000000aa', [ba.id, pm.id, qa.id, outsider.id, dev.id])
    const to = async (who: Who) => (await db.select().from(notifications).where(and(eq(notifications.personId, who.id), sql`${notifications.dedupeKey} like 'workspace-mention:%'`)))
    expect(await to(ba)).toHaveLength(1)
    expect(await to(pm)).toHaveLength(1)
    expect(await to(qa)).toHaveLength(0)
    expect(await to(outsider)).toHaveLength(0)
    expect(await to(dev)).toHaveLength(0)
    expect((await to(ba))[0]).toMatchObject({ kind: 'workspace_team', body: '', link: `/workspaces/${ws.id}` })
  })

  it('the chat message takes mentions; a non-editor still gets 403 before anything is sent', async () => {
    const { ws } = await workspace()
    const res = await call(dev, 'POST', `/workspaces/${ws.id}/messages`, { text: 'สวัสดี @ba', mentions: [ba.id] })
    expect(res.statusCode).toBe(403)
    const bad = await call(ba, 'POST', `/workspaces/${ws.id}/messages`, { text: 'x', mentions: Array.from({ length: 9 }, () => ba.id) })
    expect(bad.statusCode).toBe(400)
    const db = await testDb()
    expect(await db.select().from(notifications).where(sql`${notifications.dedupeKey} like 'workspace-mention:%'`)).toHaveLength(0)
  })

  it('security review of #212, M1: a team carries only onto a person\'s working task of the same step, recorded and told', async () => {
    const { ws, itemId, taskId } = await workspace()
    expect((await add(ba, ws.id, dev.id, 'หน้าจอนัด')).statusCode).toBe(200)
    const db = await testDb()
    const all = (await detail(itemId)).tasks
    const byKey = (key: string) => all.filter((t) => t.templateTaskKey === key).at(-1)!
    // Moves the workspace's binding as enabling or taking it over does, with the event the team follows.
    const move = async (toId: string, fromId: string) => {
      await runWork(app.deps, { id: null, kind: 'system' }, async (ctx) => {
        await ctx.tx.update(workspaces).set({ taskId: toId }).where(eq(workspaces.id, ws.id))
        await recordEvent(ctx, { type: 'workspace.task_changed', projectId: ws.projectId, workItemId: itemId, taskId: toId, payload: { workspaceId: ws.id, from: fromId, to: toId } })
      })
    }
    const live = { state: 'open', supersededAt: null, executor: 'human', assigneeId: pm.id } as const
    // Another step (a closed step's workspace re-enabled from a later step's person task): nothing carried.
    const intake = byKey('accept-intake')
    await db.update(tasks).set({ ...live, type: 'human' }).where(eq(tasks.id, intake.id))
    await move(intake.id, taskId)
    expect(await teamRows(intake.id)).toEqual([])
    // The same step, but the requester's own task, or a task an AI does: nothing carried.
    const asked = byKey('answer-questions')
    await move(asked.id, intake.id)
    await move(asked.id, taskId)
    expect(await teamRows(asked.id)).toEqual([])
    const draft = byKey('draft-requirements')
    await db.update(tasks).set({ state: 'open', supersededAt: null }).where(eq(tasks.id, draft.id))
    await move(draft.id, taskId)
    expect(await teamRows(draft.id)).toEqual([])
    // The same step, a person's working task: carried, recorded as added from where it came, the new owner told.
    await db.update(tasks).set({ ...live, type: 'human' }).where(eq(tasks.id, draft.id))
    await move(draft.id, taskId)
    // (The task's earlier owner stays 7 days as D12 says; the carried teammate has no end.)
    expect((await teamRows(draft.id)).filter((r) => !r.removedAt && !r.keptUntil)).toEqual([expect.objectContaining({ personId: dev.id, note: 'หน้าจอนัด', keptUntil: null })])
    const ev = await db.select().from(events).where(and(eq(events.type, 'task.teammate_added'), eq(events.taskId, draft.id)))
    expect(ev).toHaveLength(1)
    expect(ev[0]!.payload).toMatchObject({ personId: dev.id, carriedFrom: taskId })
    const told = await db.select().from(notifications).where(and(eq(notifications.personId, pm.id), eq(notifications.link, `/todo/${draft.id}`)))
    expect(told).toHaveLength(1)
    expect(told[0]!.body).toContain('dev')
  })
})
