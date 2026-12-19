import type { FastifyInstance } from 'fastify'
import type { MeCounts, Task, TaskTeam, Todo, WorkItemDetail, WorkspaceCandidate, WorkspaceFullView } from '@yoda/shared'
import { and, eq, sql } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { events, notifications, taskTeammates, tasks } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { resetPresence, trackTurn } from '../src/workspace/team.js'
import { resetDb, testConfig, testDb, seedWorkflow193 } from './helpers.js'
import { acceptStepAdvance, auth, withRev, login, makeApp, type Who } from './support.js'

/**
 * Teammates on any task (1.106.0): the owner, a PM or an admin adds staff of the project to a task with a note; the
 * task's workspace shares the same list; the to-do list shows "working with others" with what is new; teammates
 * contribute but only the owner hands in; a send-back keeps them.
 */

let app: FastifyInstance
let queue: InlineJobQueue
let admin: Who
let pm: Who
let ba: Who
let dev: Who
let qa: Who
let outsider: Who
let nurse: Who

const call = async (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: (await withRev(url, payload)) as object | undefined })

async function boot() {
  queue = new InlineJobQueue({
    ignore: ['draft-task', 'secretary-chat', 'secretary-event', 'discussion-brief', 'gitlab-issue-sync', 'gitlab-mr-effect', 'gitlab-mr-reconcile', 'phase-plan', 'step-suggest', 'topic-actions', 'task-briefing', 'notify-deliver'] as never,
  })
  app = await makeApp({ jobs: queue, bus: new LiveBus(), config: testConfig() })
  admin = await login(app, 'boss', { staff: true })
  pm = await login(app, 'pm', { staff: true })
  ba = await login(app, 'ba', { staff: true })
  dev = await login(app, 'dev', { staff: true })
  qa = await login(app, 'qa', { staff: true })
  outsider = await login(app, 'outsider', { staff: true })
  nurse = await login(app, 'nurse1')
}

async function project(): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name: 'นัดผู้ป่วยนอก', description: 'ระบบนัด' })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [ba, ['BA']], [dev, ['DEV']], [qa, ['QC']]] as [Who, string[]][]) {
    expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  }
  return id
}
const detail = async (id: string): Promise<WorkItemDetail> => (await call(pm, 'GET', `/work-items/${id}`)).json()
const latest = async (id: string, key: string): Promise<Task | undefined> => (await detail(id)).tasks.filter((t) => t.templateTaskKey === key).at(-1)
async function assign(taskId: string, who: Who): Promise<void> {
  const r = await call(pm, 'POST', `/tasks/${taskId}/assign`, { personId: who.id })
  expect(r.statusCode, r.body).toBe(200)
}
async function drive(id: string, key: string, who: Who, result: Record<string, unknown> = { text: 'ok' }): Promise<void> {
  const t = (await latest(id, key))!
  if (t.assigneeId !== who.id) await assign(t.id, who)
  const res = await call(who, 'POST', `/tasks/${t.id}/submit`, result)
  expect(res.statusCode, `${key}: ${res.body}`).toBe(200)
  await acceptStepAdvance(app, pm, id)
}
async function item(projectId: string): Promise<string> {
  const res = await call(pm, 'POST', `/projects/${projectId}/work-items`, { title: 'นัดตรวจติดตามออนไลน์', description: 'ให้ผู้ป่วยเลื่อนนัดเอง', templateKey: 'new-feature', requesterId: nurse.id })
  expect(res.statusCode, res.body).toBe(201)
  return (res.json() as WorkItemDetail).id
}
/** The item at the BA's clarify task (owner: ba). */
async function atClarify(projectId: string): Promise<{ itemId: string; taskId: string }> {
  const itemId = await item(projectId)
  await drive(itemId, 'accept-intake', pm, { text: '', decision: 'approve' })
  await drive(itemId, 'draft-requirements', ba, { text: 'ข้อกำหนด' })
  const d = (await latest(itemId, 'draft-requirements'))!
  await (await testDb())
    .update(tasks)
    .set({ result: { text: 'ข้อกำหนด', attachmentIds: [], data: { view: 'requirements', version: 1, stories: [{ id: 'US-1', role: 'ผู้ป่วย', want: 'เลื่อนนัดเอง', so: 'ไม่ต้องโทร', ac: [] }], outOfScope: [], openQuestions: [] } } as never })
    .where(eq(tasks.id, d.id))
  await drive(itemId, 'answer-questions', nurse, { text: 'ไม่นับ', data: { view: 'questions', version: 1, answers: [] } })
  const t = (await latest(itemId, 'clarify-requirements'))!
  if (t.assigneeId !== ba.id) await assign(t.id, ba)
  return { itemId, taskId: t.id }
}

const team = async (who: Who, taskId: string): Promise<TaskTeam> => {
  const r = await call(who, 'GET', `/tasks/${taskId}/team`)
  expect(r.statusCode, r.body).toBe(200)
  return r.json() as TaskTeam
}
const add = (who: Who, taskId: string, personId: string, note?: string) => call(who, 'POST', `/tasks/${taskId}/team`, { personId, ...(note ? { note } : {}) })
const todo = async (who: Who): Promise<Todo> => (await call(who, 'GET', '/me/todo')).json() as Todo

describe('task teammates', { timeout: 60_000 }, () => {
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

  it('the owner adds a teammate to a task with no workspace; the teammate sees it under "working with others" but does not hand it in', async () => {
    const p = await project()
    const itemId = await item(p)
    const t = (await latest(itemId, 'accept-intake'))!
    if (t.assigneeId !== pm.id) await assign(t.id, pm)
    const before = await team(dev, t.id)
    expect(before).toMatchObject({ owner: { personId: pm.id }, members: [], canManage: false, blocked: null, me: 'other', workspaceIds: [] })

    const candidates = (await call(pm, 'GET', `/tasks/${t.id}/team/candidates`)).json() as WorkspaceCandidate[]
    expect(candidates.map((c) => c.personId)).toEqual(expect.arrayContaining([ba.id, dev.id, qa.id]))
    expect(candidates.map((c) => c.personId)).not.toContain(pm.id)
    expect(candidates.map((c) => c.personId)).not.toContain(outsider.id)
    expect((await call(dev, 'GET', `/tasks/${t.id}/team/candidates`)).statusCode).toBe(403)

    const res = await add(pm, t.id, dev.id, 'ช่วยดูขอบเขตส่วนนัดซ้ำ')
    expect(res.statusCode, res.body).toBe(200)
    expect((res.json() as TaskTeam).members).toEqual([expect.objectContaining({ personId: dev.id, note: 'ช่วยดูขอบเขตส่วนนัดซ้ำ', addedByName: 'pm', keptUntil: null })])
    expect((await team(dev, t.id)).me).toBe('teammate')

    // Notified in Yoda (and on their channels by preference): the title, who and the note; the link is the task page.
    const db = await testDb()
    const note = (await db.select().from(notifications).where(eq(notifications.personId, dev.id))).find((n) => n.link === `/todo/${t.id}`)
    expect(note).toMatchObject({ kind: 'workspace_team', body: 'ช่วยดูขอบเขตส่วนนัดซ้ำ' })
    expect(note!.title).toContain('นัดตรวจติดตามออนไลน์')
    expect(await db.select().from(events).where(and(eq(events.type, 'task.teammate_added'), eq(events.taskId, t.id)))).toHaveLength(1)

    // The to-do list: the task under "working with others", with the owner and the part given; the badge counts it.
    const list = await todo(dev)
    expect(list.tasks.map((x) => x.id)).not.toContain(t.id)
    expect(list.withOthers.map((x) => x.id)).toEqual([t.id])
    expect(list.team[t.id]).toMatchObject({ ownerId: pm.id, ownerName: 'pm', note: 'ช่วยดูขอบเขตส่วนนัดซ้ำ', seenAt: null })
    expect(list.workItems[itemId]).toBeTruthy()
    const counts = (await call(dev, 'GET', '/me/counts')).json() as MeCounts & { todo: number }
    expect(counts.todo).toBeGreaterThanOrEqual(1)
    // The owner's own list does not show it twice.
    expect((await todo(pm)).withOthers).toEqual([])

    // A teammate contributes (raises a discussion on the task) but does not hand it in or manage the team.
    const raised = await call(dev, 'POST', `/tasks/${t.id}/raise-discussion`, { question: 'นัดซ้ำนับรวมไหม' })
    expect(raised.statusCode, raised.body).toBe(201)
    expect((await call(qa, 'POST', `/tasks/${t.id}/raise-discussion`, { question: 'ไม่ใช่ทีม' })).statusCode).toBe(403)
    expect((await call(dev, 'POST', `/tasks/${t.id}/submit`, { text: '', decision: 'approve' })).statusCode).not.toBe(200)
    expect((await add(dev, t.id, qa.id)).statusCode).toBe(403)
    // The owner changes the part given to them.
    const patched = await call(pm, 'PATCH', `/tasks/${t.id}/team/${dev.id}`, { note: 'ดูเรื่องนัดซ้ำและนัดแทน' })
    expect(patched.statusCode, patched.body).toBe(200)
    expect((await todo(dev)).team[t.id]!.note).toBe('ดูเรื่องนัดซ้ำและนัดแทน')
    // Outsiders and requesters see nothing.
    expect((await call(outsider, 'GET', `/tasks/${t.id}/team`)).statusCode).toBe(404)
    expect((await call(nurse, 'GET', `/tasks/${t.id}/team`)).statusCode).toBe(403)
    expect((await add(outsider, t.id, dev.id)).statusCode).toBe(404)
    // Not a project member: refused.
    expect((await add(pm, t.id, outsider.id)).json()).toMatchObject({ reason: 'not_project_member' })
  })

  it('what changed since I last looked: others\' events count until the teammate opens the task again', async () => {
    const p = await project()
    const itemId = await item(p)
    const t = (await latest(itemId, 'accept-intake'))!
    if (t.assigneeId !== pm.id) await assign(t.id, pm)
    expect((await add(pm, t.id, dev.id)).statusCode).toBe(200)
    expect((await todo(dev)).team[t.id]!.news.events).toBe(0)
    // Security review of #212, L4: a change elsewhere on the work item is not news about this task.
    expect((await call(pm, 'PATCH', `/work-items/${itemId}`, { targetDate: '2027-03-31' })).statusCode).toBeLessThan(300)
    expect((await todo(dev)).team[t.id]!.news.events).toBe(0)
    // The owner does something on the task: it is new for the teammate, with who did it.
    expect((await call(pm, 'POST', `/tasks/${t.id}/raise-discussion`, { question: 'ถามทีมก่อนรับเรื่อง' })).statusCode).toBe(201)
    const news = (await todo(dev)).team[t.id]!.news
    expect(news.events).toBeGreaterThan(0)
    expect(news.names).toContain('pm')
    // The teammate looks: nothing new again. Their own changes never count.
    expect((await call(dev, 'POST', `/tasks/${t.id}/team/seen`)).statusCode).toBe(204)
    const after = (await todo(dev)).team[t.id]!
    expect(after.news.events).toBe(0)
    expect(after.seenAt).not.toBeNull()
    expect((await call(dev, 'POST', `/tasks/${t.id}/raise-discussion`, { question: 'คำถามของฉัน' })).statusCode).toBe(201)
    expect((await todo(dev)).team[t.id]!.news.names).not.toContain('dev')
    // "Seen" by someone not on the team does nothing (and outsiders get 404).
    expect((await call(qa, 'POST', `/tasks/${t.id}/team/seen`)).statusCode).toBe(204)
    expect((await call(outsider, 'POST', `/tasks/${t.id}/team/seen`)).statusCode).toBe(404)
  })

  it('which tasks take teammates: not the requester\'s own task, not one an AI does; a person who takes it over may add them', async () => {
    const p = await project()
    const itemId = await item(p)
    await drive(itemId, 'accept-intake', pm, { text: '', decision: 'approve' })
    const draft = (await latest(itemId, 'draft-requirements'))!
    expect(draft.executor).toBe('ai')
    expect((await team(pm, draft.id)).blocked).toBe('ai_task')
    expect((await add(pm, draft.id, dev.id)).json()).toMatchObject({ reason: 'ai_task' })
    // A person takes it over: teammates are welcome.
    await assign(draft.id, ba)
    expect((await team(ba, draft.id)).blocked).toBeNull()
    expect((await add(ba, draft.id, dev.id)).statusCode).toBe(200)
    const r = await call(ba, 'POST', `/tasks/${draft.id}/submit`, { text: 'ข้อกำหนด' })
    expect(r.statusCode, r.body).toBe(200)
    // Handed in: closed for changes; it leaves the teammate's list.
    expect((await team(ba, draft.id)).blocked).toBe('closed')
    expect((await add(ba, draft.id, qa.id)).json()).toMatchObject({ reason: 'closed' })
    expect((await todo(dev)).withOthers.map((x) => x.id)).not.toContain(draft.id)
    // Security review of #212, L1: the closed step's team takes nobody new, but its owner may still remove someone,
    // who then does not come back with a send-back.
    expect((await team(ba, draft.id)).canRemove).toBe(true)
    expect((await call(ba, 'DELETE', `/tasks/${draft.id}/team/${dev.id}`)).statusCode).toBe(204)
    expect((await call(dev, 'DELETE', `/tasks/${draft.id}/team/${dev.id}`)).statusCode).toBe(404)
    // The requester's own task.
    await acceptStepAdvance(app, pm, itemId)
    const ask = (await latest(itemId, 'answer-questions'))!
    expect(ask.role).toBe('REQUESTER')
    expect((await team(pm, ask.id)).blocked).toBe('requester_task')
    expect((await add(pm, ask.id, dev.id)).json()).toMatchObject({ reason: 'requester_task' })
  })

  it('one list with the workspace: added on the task shows in the workspace and the other way round; removing ends both', async () => {
    const p = await project()
    const { taskId } = await atClarify(p)
    const opened = await call(ba, 'POST', `/tasks/${taskId}/workspace`)
    expect(opened.statusCode, opened.body).toBe(200)
    const wsId = (opened.json() as { id: string }).id
    expect((await add(ba, taskId, dev.id, 'หน้าจอนัด')).statusCode).toBe(200)
    const ws = (await call(dev, 'GET', `/workspaces/${wsId}`)).json() as WorkspaceFullView
    expect(ws.access).toBe('teammate')
    expect(ws.team.members).toEqual([expect.objectContaining({ personId: dev.id, note: 'หน้าจอนัด' })])
    // Added in the workspace: on the task.
    expect((await call(ba, 'POST', `/workspaces/${wsId}/members`, { personId: qa.id })).statusCode).toBe(200)
    const tt = await team(ba, taskId)
    expect(tt.members.map((m) => m.personId).sort()).toEqual([dev.id, qa.id].sort())
    expect(tt.workspaceIds).toEqual([wsId])
    // The teammate edits the workspace.
    const edited = await call(dev, 'POST', `/workspaces/${wsId}/ops`, { base: ws.headN, ops: [{ op: 'update', id: 'US-1', fields: { want: 'เลื่อนนัดผ่านแอป' } }] })
    expect(edited.statusCode, edited.body).toBe(200)
    // Removed on the task page: no more edits in the workspace, and their running AI turn there is stopped (D15).
    const turn = trackTurn(wsId, dev.id)
    expect((await call(ba, 'DELETE', `/tasks/${taskId}/team/${dev.id}`)).statusCode).toBe(204)
    expect(turn.signal.aborted).toBe(true)
    turn.done()
    const again = (await call(dev, 'GET', `/workspaces/${wsId}`)).json() as WorkspaceFullView
    expect(again.access).toBe('viewer')
    expect(again.team.members.map((m) => m.personId)).toEqual([qa.id])
    // A teammate leaves on their own from the task page.
    expect((await call(qa, 'DELETE', `/tasks/${taskId}/team/${qa.id}`)).statusCode).toBe(204)
    expect((await team(ba, taskId)).members).toEqual([])
  })

  it('a reassignment keeps the previous owner as a teammate for 7 days (D12) and tells the team', async () => {
    const p = await project()
    const { taskId } = await atClarify(p)
    expect((await add(ba, taskId, dev.id, 'ช่วยเขียน AC')).statusCode).toBe(200)
    // Reassigned: the previous owner stays as a teammate for 7 days; the teammate hears it in Yoda.
    await assign(taskId, qa)
    const after = await team(qa, taskId)
    expect(after.owner?.personId).toBe(qa.id)
    expect(after.members.find((m) => m.personId === ba.id)?.keptUntil).not.toBeNull()
    const db = await testDb()
    expect((await db.select().from(notifications).where(eq(notifications.personId, dev.id))).some((n) => n.title.startsWith('งานที่คุณช่วยอยู่มีเจ้าของใหม่'))).toBe(true)
  })

  it('a send-back (a PM reopens the step) keeps the teammates on the new attempt and tells them', async () => {
    const p = await project()
    const itemId = await item(p)
    const t = (await latest(itemId, 'accept-intake'))!
    if (t.assigneeId !== pm.id) await assign(t.id, pm)
    expect((await add(pm, t.id, dev.id, 'ช่วยเขียน AC')).statusCode).toBe(200)
    await drive(itemId, 'accept-intake', pm, { text: '', decision: 'approve' })
    expect((await todo(dev)).withOthers).toEqual([])
    const back = await call(pm, 'POST', `/work-items/${itemId}/reopen`, { stepKey: 'intake' })
    expect(back.statusCode, back.body).toBeLessThan(300)
    const next = (await latest(itemId, 'accept-intake'))!
    expect(next.id).not.toBe(t.id)
    expect(next.attempt).toBeGreaterThan(1)
    const kept = await team(pm, next.id)
    expect(kept.members).toEqual([expect.objectContaining({ personId: dev.id, note: 'ช่วยเขียน AC' })])
    expect((await todo(dev)).withOthers.map((x) => x.id)).toEqual([next.id])
    const db = await testDb()
    expect((await db.select().from(notifications).where(eq(notifications.personId, dev.id))).some((n) => n.link === `/todo/${next.id}` && n.title.startsWith('งานที่คุณช่วยอยู่กลับมา'))).toBe(true)
    // One row per person on the team, whichever attempt.
    expect(await db.select().from(taskTeammates).where(and(eq(taskTeammates.personId, dev.id), sql`${taskTeammates.removedAt} is null`))).toHaveLength(1)
    // Re-review of #212, N1: the owner of the earlier attempt (here ba, not a PM) no longer manages the shared team.
    await db.update(tasks).set({ assigneeId: ba.id }).where(eq(tasks.id, t.id))
    expect((await call(ba, 'DELETE', `/tasks/${t.id}/team/${dev.id}`)).statusCode).toBe(403)
    expect((await team(pm, next.id)).members.map((m) => m.personId)).toEqual([dev.id])
    // The owner of the current attempt does.
    await assign(next.id, ba)
    expect((await team(ba, next.id)).canRemove).toBe(true)
    expect((await call(ba, 'DELETE', `/tasks/${next.id}/team/${dev.id}`)).statusCode).toBe(204)
  })

  it('security review of #212, M2 and L1: a team left on a task the AI now does is dormant; leaving the project ends it', async () => {
    const p = await project()
    const { itemId, taskId } = await atClarify(p)
    expect((await add(ba, taskId, dev.id)).statusCode).toBe(200)
    expect((await add(ba, taskId, qa.id)).statusCode).toBe(200)
    expect((await todo(dev)).withOthers.map((x) => x.id)).toContain(taskId)
    const db = await testDb()
    // The task handed to the AI (the team's rows stay): no teammate rights, not on the to-do list.
    await db.update(tasks).set({ executor: 'ai' }).where(eq(tasks.id, taskId))
    expect((await call(dev, 'POST', `/tasks/${taskId}/raise-discussion`, { question: 'ยังช่วยได้ไหม' })).statusCode).toBe(403)
    expect((await todo(dev)).withOthers.map((x) => x.id)).not.toContain(taskId)
    expect((await call(dev, 'GET', '/me/counts')).json()).toMatchObject({ todo: 0 })
    // Its manager may still remove someone (L1); a person who takes the task over gets the rest of the team back.
    expect((await team(pm, taskId)).canRemove).toBe(true)
    expect((await call(pm, 'DELETE', `/tasks/${taskId}/team/${qa.id}`)).statusCode).toBe(204)
    await db.update(tasks).set({ executor: 'human' }).where(eq(tasks.id, taskId))
    expect((await todo(dev)).withOthers.map((x) => x.id)).toContain(taskId)
    expect((await todo(qa)).withOthers.map((x) => x.id)).not.toContain(taskId)
    // Out of the project: off every team in it, and a later re-add brings none of them back.
    expect((await call(admin, 'DELETE', `/projects/${p}/members/${dev.id}`)).statusCode).toBe(204)
    const rows = await db.select().from(taskTeammates).where(eq(taskTeammates.personId, dev.id))
    expect(rows.map((r) => r.removedReason)).toEqual(['project'])
    expect((await call(admin, 'PUT', `/projects/${p}/members/${dev.id}`, { roles: ['DEV'] })).statusCode).toBe(200)
    expect((await todo(dev)).withOthers).toEqual([])
    expect(itemId).toBeTruthy()
  })

  it('security review of #212, L2: a new owner is told only to teammates who still see the project', async () => {
    const p = await project()
    const { taskId } = await atClarify(p)
    expect((await add(ba, taskId, dev.id)).statusCode).toBe(200)
    expect((await add(ba, taskId, qa.id)).statusCode).toBe(200)
    const db = await testDb()
    // qa is no longer staff (still a member row): they hear nothing about the new owner.
    await db.execute(sql`update people set staff_override = false where id = ${qa.id}`)
    await assign(taskId, pm)
    const owner = async (id: string) => (await db.select().from(notifications).where(and(eq(notifications.personId, id), sql`${notifications.dedupeKey} like 'task-team-owner:%'`))).length
    expect(await owner(dev.id)).toBe(1)
    expect(await owner(qa.id)).toBe(0)
  })
})
