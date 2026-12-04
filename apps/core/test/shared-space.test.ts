import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MoveWorkItems, type ProjectDetail, type ProjectListItem } from '@yoda/shared'
import { and, eq, sql } from 'drizzle-orm'
import { attachments, events, knowledgeEntries, projectMembers, projects, tasks, workItems } from '../src/db/schema.js'
import { ensureSharedSpace, sharedSpaceId, syncSharedSpace } from '../src/projects/shared-space.js'
import { moveWorkItems } from '../src/projects/move.js'
import { runWork } from '../src/work/context.js'
import { startTask } from '../src/work/engine.js'
import { canSeeProject } from '../src/work/queries.js'
import { intakeProjects } from '../src/secretary/intake.js'
import { projectTools } from '../src/secretary/project-tools.js'
import { resetDb, testDb } from './helpers.js'
import { auth, login, makeApp, timelineOf, type Who } from './support.js'

let app: FastifyInstance
let admin: Who
let somchai: Who
let other: Who
let nurse: Who
let sharedId: string

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

async function project(name: string, members: [Who, string[]][] = []) {
  const p = (await call(admin, 'POST', '/projects', { name })).json() as { id: string }
  for (const [who, roles] of members) await call(admin, 'PUT', `/projects/${p.id}/members/${who.id}`, { roles })
  return p.id
}

describe('shared space (งานส่วนกลาง)', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    app = await makeApp()
    admin = await login(app, 'boss')
    somchai = await login(app, 'somchai', { staff: true, name: 'สมชาย' })
    nurse = await login(app, 'nurse1')
    sharedId = await ensureSharedSpace(app.deps.db)
    // Signs in after the space exists: joins it on the first request.
    other = await login(app, 'other', { staff: true })
  })
  afterEach(async () => {
    await app.close()
  })

  it('exists once, with every staff member (administrators as coordinators), first in the list', async () => {
    expect(await ensureSharedSpace(app.deps.db)).toBe(sharedId)
    const [row] = await app.deps.db.select().from(projects).where(eq(projects.id, sharedId))
    expect(row).toMatchObject({ name: 'งานส่วนกลาง', kind: 'shared', status: 'active' })
    const members = await app.deps.db.select().from(projectMembers).where(eq(projectMembers.projectId, sharedId))
    const roles = Object.fromEntries(members.map((m) => [m.personId, m.roles]))
    expect(roles).toEqual({ [admin.id]: ['PM'], [somchai.id]: ['MEMBER'], [other.id]: ['MEMBER'] })

    const p = await project('ระบบคิว', [[other, ['DEV']]])
    const list = (await call(other, 'GET', '/projects')).json() as ProjectListItem[]
    expect(list.map((x) => [x.id, x.kind])).toEqual([[sharedId, 'shared'], [p, 'project']])
    expect((await call(admin, 'GET', '/projects')).json()[0].id).toBe(sharedId)
    // Requesters never see it.
    expect((await call(nurse, 'GET', `/projects/${sharedId}`)).statusCode).toBe(403)
  })

  it('cannot be deleted, archived or turned into a project', async () => {
    const db = await testDb()
    await expect(db.delete(projects).where(eq(projects.id, sharedId))).rejects.toThrow()
    await expect(db.update(projects).set({ status: 'archived' }).where(eq(projects.id, sharedId))).rejects.toThrow()
    await expect(db.update(projects).set({ kind: 'project' }).where(eq(projects.id, sharedId))).rejects.toThrow()
    await expect(db.insert(projects).values({ name: 'อีกอัน', kind: 'shared' })).rejects.toThrow()
    expect(await sharedSpaceId(db)).toBe(sharedId)
  })

  it('any staff member creates items there; MEMBER is the shared space only and staff stay members', async () => {
    const wi = await call(somchai, 'POST', `/projects/${sharedId}/work-items`, { title: 'ขอข้อมูลจำนวนผู้ใช้', templateKey: 'quick-task' })
    expect(wi.statusCode).toBe(201)
    // Code workflows are off until a repository is linked.
    const code = await call(somchai, 'POST', `/projects/${sharedId}/work-items`, { title: 'แก้ปุ่ม', templateKey: 'bug-fix' })
    expect(code.json()).toMatchObject({ reason: 'workflow_not_offered' })

    // The coordinator role is configurable: an admin makes somchai a coordinator; dropping every role leaves MEMBER.
    const put = await call(admin, 'PUT', `/projects/${sharedId}/members/${somchai.id}`, { roles: ['PM', 'MEMBER'] })
    expect(put.statusCode).toBe(200)
    expect((put.json() as ProjectDetail).members.find((m) => m.personId === somchai.id)?.roles).toEqual(['PM'])
    const back = await call(admin, 'PUT', `/projects/${sharedId}/members/${somchai.id}`, { roles: ['MEMBER'] })
    expect((back.json() as ProjectDetail).members.find((m) => m.personId === somchai.id)?.roles).toEqual(['MEMBER'])
    const p = await project('ระบบคิว')
    expect((await call(admin, 'PUT', `/projects/${p}/members/${somchai.id}`, { roles: ['MEMBER'] })).json()).toMatchObject({ reason: 'member_role_shared_only' })
    expect((await call(admin, 'DELETE', `/projects/${sharedId}/members/${somchai.id}`)).json()).toMatchObject({ reason: 'shared_space_member' })
  })

  it('moves items to a project with their history, files and knowledge; checks the target', async () => {
    const target = await project('ระบบคิว', [[admin, ['PM']], [other, ['DEV']]])
    const wi = (await call(somchai, 'POST', `/projects/${sharedId}/work-items`, { title: 'ทำรายงานคิว', templateKey: 'document' })).json() as { id: string }
    const db = app.deps.db
    await db.insert(attachments).values({
      projectId: sharedId, workItemId: wi.id, uploadedBy: somchai.id, fileName: 'a.txt', contentType: 'text/plain', sizeBytes: 1, storageKey: `k/${wi.id}`,
    } as typeof attachments.$inferInsert)
    await db.insert(knowledgeEntries).values({
      lineageId: wi.id, version: 1, projectId: sharedId, workItemId: wi.id, scope: 'work_item', type: 'decision', status: 'draft', title: 'บันทึก', body: 'x', sourceKind: 'person',
    } as typeof knowledgeEntries.$inferInsert)

    // somchai owns it but is not a member of the target: not found there.
    expect((await call(somchai, 'POST', `/projects/${sharedId}/move-items`, { workItemIds: [wi.id], projectId: target })).statusCode).toBe(404)
    // other is a member of the target but neither the owner nor a coordinator.
    expect((await call(other, 'POST', `/projects/${sharedId}/move-items`, { workItemIds: [wi.id], projectId: target })).statusCode).toBe(403)

    const res = await call(admin, 'POST', `/projects/${sharedId}/move-items`, { workItemIds: [wi.id], projectId: target, reason: 'เป็นงานของระบบคิว' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ projectId: target, moved: [wi.id] })
    const [item] = await db.select().from(workItems).where(eq(workItems.id, wi.id))
    // somchai is not a member there: the owner becomes the mover (a member there).
    expect(item).toMatchObject({ projectId: target, ownerId: admin.id })
    for (const t of [tasks, events, attachments, knowledgeEntries]) {
      const left = await db.select({ n: sql<number>`count(*)::int` }).from(t).where(sql`${t.workItemId} = ${wi.id} and ${t.projectId} <> ${target}`)
      expect(left[0]!.n).toBe(0)
    }
    const timeline = await timelineOf(app, admin, wi.id)
    expect(timeline.map((e) => e.type)).toEqual(expect.arrayContaining(['work_item.created', 'work_item.moved']))
    expect(timeline.find((e) => e.type === 'work_item.moved')).toMatchObject({ reason: 'เป็นงานของระบบคิว', payload: { fromName: 'งานส่วนกลาง', toName: 'ระบบคิว' } })
    // Only items of the shared space move.
    expect((await call(admin, 'POST', `/projects/${target}/move-items`, { workItemIds: [wi.id], projectId: sharedId })).json()).toMatchObject({ reason: 'not_shared_space' })
  })

  it('re-checks the workflow and floors in the target, all or none', async () => {
    const target = await project('ระบบ HIS', [[admin, ['PM']]])
    await call(admin, 'PATCH', `/projects/${target}`, { workflowSettings: { disabled: ['quick-task'], defaults: {} } })
    const a = (await call(admin, 'POST', `/projects/${sharedId}/work-items`, { title: 'งาน ก', templateKey: 'quick-task' })).json() as { id: string }
    const b = (await call(admin, 'POST', `/projects/${sharedId}/work-items`, { title: 'งาน ข', templateKey: 'research' })).json() as { id: string }
    const res = await call(admin, 'POST', `/projects/${sharedId}/move-items`, { workItemIds: [a.id, b.id], projectId: target })
    expect(res.statusCode).toBe(422)
    expect(res.json()).toMatchObject({ reason: 'workflow_not_offered', workItemId: a.id })
    const rows = await app.deps.db.select({ p: workItems.projectId }).from(workItems)
    expect(rows.every((r) => r.p === sharedId)).toBe(true)
  })

  it('an administrator creates a new project from a group of items', async () => {
    const a = (await call(somchai, 'POST', `/projects/${sharedId}/work-items`, { title: 'ระบบจองห้อง 1', templateKey: 'research' })).json() as { id: string }
    const b = (await call(somchai, 'POST', `/projects/${sharedId}/work-items`, { title: 'ระบบจองห้อง 2', templateKey: 'document' })).json() as { id: string }
    expect((await call(somchai, 'POST', `/projects/${sharedId}/move-items`, { workItemIds: [a.id], newProject: { name: 'ระบบจองห้อง' } })).statusCode).toBe(403)
    const res = await call(admin, 'POST', `/projects/${sharedId}/move-items`, { workItemIds: [a.id, b.id], newProject: { name: 'ระบบจองห้อง' } })
    expect(res.statusCode).toBe(200)
    const { projectId } = res.json() as { projectId: string }
    const detail = (await call(admin, 'GET', `/projects/${projectId}`)).json() as ProjectDetail
    expect(detail).toMatchObject({ name: 'ระบบจองห้อง', kind: 'project', members: [{ personId: admin.id, roles: ['PM'] }] })
    const items = (await call(admin, 'GET', `/projects/${projectId}/work-items`)).json() as { id: string }[]
    expect(items.map((w) => w.id).sort()).toEqual([a.id, b.id].sort())
  })

  it('runs repo-less agent work there; code work needs a linked repository', async () => {
    const light = await call(somchai, 'POST', `/projects/${sharedId}/agent-tasks`, { presetKey: 'research', goal: 'สรุปแนวทางการสำรองข้อมูลของโรงพยาบาลอื่น' })
    expect(light.statusCode).toBe(201)
    expect(light.json()).toMatchObject({ projectId: sharedId, repos: [] })
    // A preset that writes code (a branch and a merge request) needs a repository linked to the space.
    const write = await call(admin, 'POST', `/projects/${sharedId}/agent-tasks`, { presetKey: 'tests', goal: 'เขียนชุดทดสอบ' })
    expect(write.statusCode).toBe(422)
    expect(write.json()).toMatchObject({ reason: 'write_repo_required' })
  })

  it('keeps "do not send to AI": only an administrator moves no-AI items to an AI project, audited, files stay no-AI', async () => {
    const db = app.deps.db
    await db.update(projects).set({ noAi: true }).where(eq(projects.id, sharedId))
    const aiTarget = await project('ระบบคิว', [[admin, ['PM']], [somchai, ['PM']]])
    const noAiTarget = await project('ระบบเวชระเบียน', [[admin, ['PM']], [somchai, ['PM']]])
    await db.update(projects).set({ noAi: true }).where(eq(projects.id, noAiTarget))
    const mk = async (title: string) => {
      const wi = (await call(somchai, 'POST', `/projects/${sharedId}/work-items`, { title, templateKey: 'document' })).json() as { id: string }
      await db.insert(attachments).values({
        projectId: sharedId, workItemId: wi.id, uploadedBy: somchai.id, fileName: 'a.txt', contentType: 'text/plain', sizeBytes: 1, storageKey: `k/${wi.id}`,
      } as typeof attachments.$inferInsert)
      await db.insert(knowledgeEntries).values({
        lineageId: wi.id, version: 1, projectId: sharedId, workItemId: wi.id, scope: 'work_item', type: 'decision', status: 'draft', title: 'บันทึก', body: 'x', sourceKind: 'person',
      } as typeof knowledgeEntries.$inferInsert)
      return wi.id
    }
    const a = await mk('รายชื่อผู้ป่วยรายวัน')
    const b = await mk('สรุปเวรพยาบาล')

    // The owner (not an administrator) may not lift "do not send to AI" by moving.
    const refused = await call(somchai, 'POST', `/projects/${sharedId}/move-items`, { workItemIds: [a], projectId: aiTarget })
    expect(refused.statusCode).toBe(422)
    expect(refused.json()).toMatchObject({ reason: 'no_ai_source' })
    expect((await db.select({ p: workItems.projectId }).from(workItems).where(eq(workItems.id, a)))[0]!.p).toBe(sharedId)
    // To another no-AI project: anyone who may move it.
    expect((await call(somchai, 'POST', `/projects/${sharedId}/move-items`, { workItemIds: [b], projectId: noAiTarget })).statusCode).toBe(200)

    // An administrator may; the move is audited (the route writes it to the settings audit log).
    const audited: { action: string; newValue: Record<string, unknown> }[] = []
    const adminMe = { id: admin.id, username: 'boss', displayName: 'boss', email: null, isAdmin: true, isStaff: true }
    await runWork(app.deps, { id: admin.id, kind: 'person' }, (ctx) =>
      moveWorkItems(ctx, adminMe, sharedId, MoveWorkItems.parse({ workItemIds: [a], projectId: aiTarget, reason: 'ตรวจแล้ว ไม่มีข้อมูลผู้ป่วย' }), {
        audit: async (e) => void audited.push(e),
      }),
    )
    expect(audited).toEqual([
      { action: 'project.move_from_no_ai', newValue: { fromProjectId: sharedId, toProjectId: aiTarget, workItemIds: [a], reason: 'ตรวจแล้ว ไม่มีข้อมูลผู้ป่วย' } },
    ])
    expect((await db.select({ p: workItems.projectId }).from(workItems).where(eq(workItems.id, a)))[0]!.p).toBe(aiTarget)
    for (const t of [attachments, knowledgeEntries]) {
      const rows = await db.select({ noAi: t.noAi, w: t.workItemId }).from(t)
      expect(rows.every((r) => r.noAi)).toBe(true)
      expect(rows.map((r) => r.w).sort()).toEqual([a, b].sort())
    }
    const timeline = await timelineOf(app, admin, a)
    expect(timeline.find((e) => e.type === 'work_item.moved')).toMatchObject({ payload: { noAi: true } })
  })

  it('re-syncs membership: non-staff leave, administrators coordinate, coordinators made by hand stay', async () => {
    const db = app.deps.db
    const roles = async () =>
      Object.fromEntries(
        (await db.select().from(projectMembers).where(eq(projectMembers.projectId, sharedId))).map((m) => [m.personId, m.roles]),
      )
    // somchai is made a coordinator by hand.
    await call(admin, 'PUT', `/projects/${sharedId}/members/${somchai.id}`, { roles: ['PM'] })

    // An administrator makes "other" an administrator: they become a coordinator; taken back, they step down.
    expect((await call(admin, 'PATCH', `/people/${other.id}`, { isAdmin: true })).statusCode).toBe(200)
    expect((await roles())[other.id]).toEqual(['PM'])
    expect((await call(admin, 'PATCH', `/people/${other.id}`, { isAdmin: false })).statusCode).toBe(200)
    expect((await roles())[other.id]).toEqual(['MEMBER'])
    // somchai's coordinator role was set by hand: a full sync (start-up) leaves it.
    await syncSharedSpace(app.deps)
    expect((await roles())[somchai.id]).toEqual(['PM'])

    // A task of theirs there, before they stop being staff.
    const wi = (await call(admin, 'POST', `/projects/${sharedId}/work-items`, { title: 'จัดห้องประชุม', templateKey: 'quick-task' })).json() as { id: string }
    const [task] = await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.workItemId, wi.id)).limit(1)
    await db.update(tasks).set({ assigneeId: other.id, state: 'open' }).where(eq(tasks.id, task!.id))
    // "other" signs in without the staff group: they leave the shared space on that request; their task goes back.
    other = await login(app, 'other')
    expect((await roles())[other.id]).toBeUndefined()
    const [after] = await db.select().from(tasks).where(eq(tasks.id, task!.id))
    expect(after).toMatchObject({ assigneeId: null, state: 'open' })
    const unassigned = await db.select().from(events).where(and(eq(events.taskId, task!.id), eq(events.type, 'task.unassigned')))
    expect(unassigned[0]).toMatchObject({ reason: 'member_removed' })

    // Staff turned off by an administrator: removed at once, coordinator or not.
    expect((await call(admin, 'PATCH', `/people/${somchai.id}`, { staffOverride: false })).statusCode).toBe(200)
    expect((await roles())[somchai.id]).toBeUndefined()
    expect((await call(admin, 'PATCH', `/people/${somchai.id}`, { staffOverride: null })).statusCode).toBe(200)
    expect((await roles())[somchai.id]).toEqual(['MEMBER'])
  })

  it('seeing it and acting there need staff status, not only a member row', async () => {
    const db = app.deps.db
    const p = await project('ระบบคิว')
    // Rows left behind (written straight to the database, as before the sync ran).
    await db.insert(projectMembers).values([
      { projectId: sharedId, personId: nurse.id, roles: ['MEMBER'] },
      { projectId: p, personId: nurse.id, roles: ['DEV'] },
    ])
    const nurseMe = { id: nurse.id, username: 'nurse1', displayName: 'nurse1', email: null, isAdmin: false, isStaff: false }
    expect(await canSeeProject(db, nurseMe, sharedId)).toBe(false)
    expect(await canSeeProject(db, { ...nurseMe, isStaff: true }, sharedId)).toBe(true)
    // Ordinary projects keep their rule (membership).
    expect(await canSeeProject(db, nurseMe, p)).toBe(true)

    // A staff task in the shared space assigned to the nurse: they may not act on it.
    const wi = (await call(admin, 'POST', `/projects/${sharedId}/work-items`, { title: 'ตรวจเอกสาร', templateKey: 'quick-task' })).json() as { id: string }
    const [task] = await db.select({ id: tasks.id }).from(tasks).where(and(eq(tasks.workItemId, wi.id), sql`${tasks.role} <> 'REQUESTER'`)).limit(1)
    await db.update(tasks).set({ assigneeId: nurse.id, state: 'open' }).where(eq(tasks.id, task!.id))
    await db.insert(projectMembers).values({ projectId: sharedId, personId: nurse.id, roles: ['MEMBER'] }).onConflictDoNothing()
    // The engine refuses a non-staff member of the shared space (staff may act on the same task).
    const act = (me: typeof nurseMe) => runWork(app.deps, { id: me.id, kind: 'person' }, (ctx) => startTask(ctx, me, task!.id))
    await expect(act(nurseMe)).rejects.toMatchObject({ statusCode: 403 })
    await expect(act({ ...nurseMe, isStaff: true })).resolves.toBeUndefined()
    // Through the API the nurse's own request takes them out of it first (and requesters see only requester tasks).
    expect((await call(nurse, 'POST', `/tasks/${task!.id}/submit`, { text: 'เสร็จ' })).statusCode).toBe(404)
    expect(await db.select().from(projectMembers).where(and(eq(projectMembers.projectId, sharedId), eq(projectMembers.personId, nurse.id)))).toEqual([])
  })

  it('the secretary offers it when no project matches, and requesters may file requests there', async () => {
    await project('ระบบคิวผู้ป่วยนอก')
    const me = { id: somchai.id, username: 'somchai', displayName: 'สมชาย', email: null, isAdmin: false, isStaff: true }
    const tools = projectTools(app.deps.db, me, [], { conversationId: '00000000-0000-4000-8000-000000000000', thai: true })
    const run = (words: string) => (tools.find_project!.execute as (i: unknown, o: unknown) => Promise<Record<string, unknown>>)({ words }, { toolCallId: 't', messages: [] })
    const none = await run('ขอทำสไลด์ประชุมประจำเดือน')
    expect(none).toMatchObject({ matches: [], sharedSpace: { projectId: sharedId, name: 'งานส่วนกลาง' } })
    expect(String(none.note)).toContain('งานส่วนกลาง')
    const hit = await run('ระบบคิวผู้ป่วยนอก')
    expect((hit.matches as unknown[]).length).toBe(1)
    expect(String(hit.note)).not.toContain('No project matched')

    const requester = { id: nurse.id, username: 'nurse1', displayName: 'nurse1', email: null, isAdmin: false, isStaff: false }
    expect((await intakeProjects(app.deps.db, requester)).map((p) => p.id)).toEqual([sharedId])
    expect((await intakeProjects(app.deps.db, me))[0]?.id).toBe(sharedId)
  })
})
