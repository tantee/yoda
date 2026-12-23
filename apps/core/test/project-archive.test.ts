import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import type { DirectoryCard, ProjectDetail, ProjectListItem, SearchResult } from '@yoda/shared'
import { agentTasks, events, people, projects, runners, tasks, workItems } from '../src/db/schema.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { ensureSharedSpace } from '../src/projects/shared-space.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { claimTask, listAvailableTasks } from '../src/runners/claims.js'
import { claimAgentTask } from '../src/agent-tasks/runs.js'
import { resetDb, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

let app: FastifyInstance
let admin: Who
let pm: Who
let dev: Who
let outsider: Who
let nurse: Who

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

async function project(name = 'ระบบรายงานแล็บ', members: [Who, string[]][] = [[pm, ['PM']], [dev, ['DEV']]]) {
  const res = await call(admin, 'POST', '/projects', { name })
  expect(res.statusCode, res.body).toBe(201)
  const { id } = res.json() as { id: string }
  for (const [who, roles] of members) {
    const put = await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })
    expect(put.statusCode, put.body).toBe(200)
  }
  return id
}

const archive = (who: Who, id: string, reason?: string) =>
  call(who, 'POST', `/projects/${id}/archive`, reason === undefined ? {} : { reason })
const restore = (who: Who, id: string, reason?: string) =>
  call(who, 'POST', `/projects/${id}/restore`, reason === undefined ? {} : { reason })

describe('project archive and restore', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    app = await makeApp()
    admin = await login(app, 'boss')
    pm = await login(app, 'pm', { staff: true, name: 'สมศรี ใจดี' })
    dev = await login(app, 'dev', { staff: true, name: 'สมชาย นักพัฒนา' })
    outsider = await login(app, 'outsider', { staff: true, name: 'คนนอก' })
    nurse = await login(app, 'nurse1')
  })
  afterEach(async () => {
    await app.close()
  })

  it('the PM or an admin archives and restores; ordinary members, outsiders and requesters are refused', async () => {
    const id = await project()
    expect((await archive(dev, id)).statusCode).toBe(403)
    expect((await archive(outsider, id)).statusCode).toBe(403)
    expect((await archive(nurse, id)).statusCode).toBe(403)

    const archived = await archive(pm, id, 'ปิดโครงการแล้ว')
    expect(archived.statusCode, archived.body).toBe(200)
    expect(archived.json()).toMatchObject({ id, status: 'archived' })
    expect((archived.json() as ProjectDetail).archivedAt).toEqual(expect.any(String))
    const db = await testDb()
    const [row] = await db.select().from(projects).where(eq(projects.id, id))
    expect(row).toMatchObject({ status: 'archived' })
    expect(row!.archivedAt).not.toBeNull()
    const archivedAt = (archived.json() as ProjectDetail).archivedAt
    const archivedEvents = await db.select().from(events).where(eq(events.projectId, id))
    expect(archivedEvents.filter((e) => e.type === 'project.archived')).toMatchObject([
      { type: 'project.archived', actorId: pm.id, actorKind: 'person', reason: 'ปิดโครงการแล้ว' },
    ])

    // Repeated archive: a no-op, keeping archivedAt and recording no duplicate event.
    const again = await archive(pm, id)
    expect(again.statusCode).toBe(200)
    expect((again.json() as ProjectDetail).archivedAt).toBe(archivedAt)
    expect((await db.select().from(events).where(eq(events.projectId, id))).filter((e) => e.type === 'project.archived')).toHaveLength(1)

    expect((await restore(dev, id)).statusCode).toBe(403)
    expect((await restore(outsider, id)).statusCode).toBe(403)
    const restored = await restore(pm, id, 'กลับมาทำต่อ')
    expect(restored.statusCode, restored.body).toBe(200)
    expect(restored.json()).toMatchObject({ id, status: 'active', archivedAt: null })
    expect((await db.select().from(events).where(eq(events.projectId, id))).filter((e) => e.type === 'project.restored')).toMatchObject([
      { type: 'project.restored', actorId: pm.id, actorKind: 'person', reason: 'กลับมาทำต่อ' },
    ])
    // Repeated restore: a no-op with no duplicate event.
    expect((await restore(pm, id)).statusCode).toBe(200)
    expect((await db.select().from(events).where(eq(events.projectId, id))).filter((e) => e.type === 'project.restored')).toHaveLength(1)

    // An admin may archive and restore another project.
    const other = await project('โครงการผู้ดูแล')
    const byAdmin = await archive(admin, other)
    expect(byAdmin.statusCode, byAdmin.body).toBe(200)
    expect(byAdmin.json()).toMatchObject({ status: 'archived' })
    expect((await restore(admin, other)).json()).toMatchObject({ status: 'active', archivedAt: null })
  })

  it('never archives the shared space, for an admin or its coordinator', async () => {
    const sharedId = await ensureSharedSpace(app.deps.db)
    expect((await archive(dev, sharedId)).statusCode).toBe(403)
    expect((await call(admin, 'PUT', `/projects/${sharedId}/members/${pm.id}`, { roles: ['PM'] })).statusCode).toBe(200)
    for (const who of [admin, pm]) {
      const res = await archive(who, sharedId)
      expect(res.statusCode, res.body).toBe(409)
      expect(res.json()).toMatchObject({ error: 'invalid_state', reason: 'shared_space_not_archivable' })
    }
    const db = await testDb()
    const [row] = await db.select().from(projects).where(eq(projects.id, sharedId))
    expect(row).toMatchObject({ kind: 'shared', status: 'active', archivedAt: null })
    expect((await db.select().from(events).where(eq(events.projectId, sharedId))).filter((e) => e.type === 'project.archived')).toEqual([])
  })

  it('hides an archived project from active lists, directory and search; /projects keeps it for the Archived tab', async () => {
    const active = await project('ระบบนัดหมายผู้ป่วยนอก')
    const closed = await project('ระบบนัดหมายที่เก็บแล้ว')
    const item = await call(pm, 'POST', `/projects/${closed}/work-items`, { title: 'นัดหมายเก่า', templateKey: 'bug-fix' })
    expect(item.statusCode, item.body).toBe(201)
    expect((await archive(pm, closed)).statusCode).toBe(200)

    const list = (await call(pm, 'GET', '/projects')).json() as ProjectListItem[]
    expect(list.find((p) => p.id === active)).toMatchObject({ status: 'active' })
    expect(list.find((p) => p.id === closed)).toMatchObject({ status: 'archived' })
    expect((await call(pm, 'GET', '/directory')).json() as DirectoryCard[]).not.toEqual(expect.arrayContaining([expect.objectContaining({ id: closed })]))
    const search = (await call(pm, 'GET', `/search?q=${encodeURIComponent('นัดหมาย')}`)).json() as SearchResult[]
    expect(search.map((s) => s.id)).toContain(active)
    expect(search.map((s) => s.id)).not.toContain(closed)
    expect(search.map((s) => s.id)).not.toContain(item.json().id)
  })

  it('takes no new work or edits while archived, and restore re-enables work', async () => {
    const id = await project()
    const wi = await call(pm, 'POST', `/projects/${id}/work-items`, { title: 'งานเดิม', templateKey: 'bug-fix' })
    expect(wi.statusCode, wi.body).toBe(201)
    const itemId = (wi.json() as { id: string }).id
    expect((await archive(pm, id)).statusCode).toBe(200)

    expect((await call(pm, 'POST', `/projects/${id}/work-items`, { title: 'งานใหม่', templateKey: 'bug-fix' })).json()).toMatchObject({ reason: 'project_archived' })
    expect((await call(pm, 'POST', `/projects/${id}/agent-tasks`, { presetKey: 'research', goal: 'สรุปข้อมูล' })).json()).toMatchObject({ reason: 'project_archived' })
    expect((await call(dev, 'POST', `/projects/${id}/requests`, { title: 'คำขอใหม่' })).json()).toMatchObject({ reason: 'project_archived' })
    expect((await call(pm, 'PATCH', `/projects/${id}`, { autonomy: 'auto-assign' })).json()).toMatchObject({ reason: 'project_archived' })
    expect((await call(pm, 'PUT', `/projects/${id}/members/${dev.id}`, { roles: ['PM'] })).json()).toMatchObject({ reason: 'project_archived' })
    expect((await call(pm, 'PATCH', `/work-items/${itemId}`, { breaking: true })).json()).toMatchObject({ reason: 'project_archived' })
    expect((await call(pm, 'POST', '/conversations', { kind: 'project', projectId: id })).json()).toMatchObject({ reason: 'project_archived' })
    expect((await call(pm, 'POST', '/knowledge', { scope: 'project', projectId: id, type: 'fact', title: 'บันทึก', body: 'x' })).json()).toMatchObject({ reason: 'project_archived' })
    // The project page itself stays readable for those who could see it.
    expect((await call(pm, 'GET', `/projects/${id}`)).json()).toMatchObject({ status: 'archived' })
    // Work already under way can still record its result (bookkeeping); no new work starts from it.
    const db = await testDb()
    const [openTask] = await db.select().from(tasks).where(eq(tasks.workItemId, itemId)).limit(1)
    await db.update(tasks).set({ state: 'open', assigneeId: pm.id, executor: 'human' }).where(eq(tasks.id, openTask!.id))
    const accepted = await call(pm, 'POST', `/tasks/${openTask!.id}/submit`, { decision: 'approve', text: '' })
    expect(accepted.statusCode, accepted.body).toBe(200)
    expect(accepted.json()).toMatchObject({ state: 'accepted' })

    expect((await restore(pm, id)).statusCode).toBe(200)
    const created = await call(pm, 'POST', `/projects/${id}/work-items`, { title: 'งานใหม่หลังกู้คืน', templateKey: 'bug-fix' })
    expect(created.statusCode, created.body).toBe(201)
    expect((await call(pm, 'PATCH', `/projects/${id}`, { autonomy: 'auto-assign' })).statusCode).toBe(200)
  })

  it('stops new runner claims and AI agent tasks while archived, without breaking the existing work', async () => {
    const id = await project()
    const db = await testDb()
    const [wi] = await db
      .insert(workItems)
      .values({ projectId: id, templateId: (await latestTemplate(db, 'bug-fix'))!.id, title: 'Fix lab report', ownerId: pm.id, currentStepKey: 'dev' })
      .returning()
    const [task] = await db
      .insert(tasks)
      .values({ workItemId: wi!.id, projectId: id, stepKey: 'dev', attempt: 1, type: 'ai', role: 'DEV', executor: 'ai', state: 'open', templateTaskKey: 'implement' })
      .returning()
    const [pmRow] = await db.select().from(people).where(eq(people.id, pm.id))
    const owner = meFromPerson(pmRow!)
    const { hash, prefix } = newRunnerToken()
    const [runner] = await db
      .insert(runners)
      .values({ name: 'pm-runner', kind: 'server', ownerId: pm.id, accountType: 'api-key', capabilities: ['code-change', 'agent'], mode: 'unattended', tokenHash: hash, tokenPrefix: prefix, createdBy: pm.id })
      .returning()
    const rc = { runner: runner!, owner }

    expect((await listAvailableTasks(app.deps, rc, {})).map((t) => t.taskId)).toContain(task!.id)
    const agent = await call(pm, 'POST', `/projects/${id}/agent-tasks`, { presetKey: 'research', goal: 'สรุปแนวทาง' })
    expect(agent.statusCode, agent.body).toBe(201)
    const agentTaskId = (agent.json() as { id: string }).id

    expect((await archive(pm, id)).statusCode).toBe(200)
    expect(await listAvailableTasks(app.deps, rc, {})).toEqual([])
    await expect(claimTask(app.deps, rc, task!.id)).rejects.toMatchObject({ statusCode: 409, body: { error: 'invalid_state', reason: 'project_archived' } })
    const claim = await call(pm, 'GET', `/agent-tasks/${agentTaskId}`)
    expect(claim.statusCode).toBe(200)
    const [agentRow] = await db.select().from(agentTasks).where(eq(agentTasks.id, agentTaskId))
    expect(agentRow).toMatchObject({ projectId: id })
    await expect(claimAgentTask(app.deps, rc, agentTaskId)).rejects.toMatchObject({ statusCode: 409, body: { error: 'invalid_state', reason: 'project_archived' } })
    // Existing work is still viewable/history kept.
    expect((await call(pm, 'GET', `/work-items/${wi!.id}`)).statusCode).toBe(200)

    expect((await restore(pm, id)).statusCode).toBe(200)
    expect((await listAvailableTasks(app.deps, rc, {})).map((t) => t.taskId)).toContain(task!.id)
  })
})
