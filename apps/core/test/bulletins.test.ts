import type { Bulletin, BulletinAcks, BulletinList, BulletinSummary, LiveEvent, Notification } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { events, people, projectBulletinAcks, projectBulletins, tasks, workItems } from '../src/db/schema.js'
import { ensureSharedSpace } from '../src/projects/shared-space.js'
import { deliverable } from '../src/routes/stream.js'
import { meFromPerson } from '../src/runners/records.js'
import { resetDb, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

let app: FastifyInstance
let admin: Who
let pm: Who
let dev: Who
let qc: Who
let outsider: Who
let nurse: Who
let project: string
let live: LiveEvent[]

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })
const base = () => `/projects/${project}/bulletins`
const post = async (who: Who, title = 'ปิดระบบคืนนี้', extra: object = {}) => {
  const res = await call(who, 'POST', base(), { title, body: 'ปิดระบบ **22:00-23:00** น.', ...extra })
  expect(res.statusCode, res.body).toBe(201)
  return res.json() as Bulletin
}
const list = async (who: Who, query = '') => {
  const res = await call(who, 'GET', `${base()}${query}`)
  expect(res.statusCode, res.body).toBe(200)
  return res.json() as BulletinList
}
const summary = async (who: Who) => (await call(who, 'GET', `${base()}/summary`)).json() as BulletinSummary
const ack = (who: Who, id: string) => call(who, 'POST', `${base()}/${id}/ack`)
const acks = async (who: Who, id: string) => (await call(who, 'GET', `${base()}/${id}/acks`)).json() as BulletinAcks
const notices = async (who: Who) => ((await call(who, 'GET', '/me/notifications')).json() as Notification[]).filter((n) => n.kind === 'bulletin')

describe('project bulletin board', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    app = await makeApp()
    admin = await login(app, 'boss', { staff: true, name: 'หัวหน้า' })
    pm = await login(app, 'pm', { staff: true, name: 'พีเอ็ม' })
    dev = await login(app, 'dev', { staff: true, name: 'เดฟ' })
    qc = await login(app, 'qc', { staff: true, name: 'คิวซี' })
    outsider = await login(app, 'outsider', { staff: true })
    nurse = await login(app, 'nurse')
    project = ((await call(admin, 'POST', '/projects', { name: 'ระบบแล็บ' })).json() as { id: string }).id
    for (const [who, role] of [[pm, 'PM'], [dev, 'DEV'], [qc, 'QC']] as const) {
      expect((await call(admin, 'PUT', `/projects/${project}/members/${who.id}`, { roles: [role] })).statusCode).toBe(200)
    }
    live = []
    app.deps.bus.subscribe((e) => void live.push(e))
  })
  afterEach(() => app.close())

  it('a member posts, the others are told and asked, and no work item or task is made', async () => {
    const b = await post(dev)
    expect(b).toMatchObject({ author: { id: dev.id, name: 'เดฟ' }, pinned: false, editedAt: null, ackedAt: null, needsAck: false, ackedCount: 0, audienceCount: 2, canEdit: true, canDelete: true, canPin: false, canSeePending: true })

    expect(await summary(dev)).toEqual({ total: 1, unacked: 0 })
    expect(await summary(qc)).toEqual({ total: 1, unacked: 1 })
    const seen = await list(qc)
    expect(seen).toMatchObject({ total: 1, unacked: 1, matching: 1, canPost: true, canPin: false })
    expect(seen.items[0]).toMatchObject({ id: b.id, body: 'ปิดระบบ **22:00-23:00** น.', needsAck: true, canEdit: false, canDelete: false, canPin: false, canSeePending: false })

    expect(await notices(dev)).toEqual([])
    expect(await notices(admin)).toEqual([])
    expect(await notices(qc)).toMatchObject([{ title: 'ประกาศใหม่ใน ระบบแล็บ: ปิดระบบคืนนี้', link: `/projects/${project}?tab=status`, readAt: null }])
    expect(live.filter((e) => e.type === 'bulletin.posted')).toMatchObject([{ projectId: project, personId: null }])

    const db = await testDb()
    expect(await db.select().from(workItems)).toEqual([])
    expect(await db.select().from(tasks)).toEqual([])
    expect((await db.select().from(events).where(eq(events.type, 'bulletin.posted'))).map((e) => e.payload)).toEqual([{ bulletinId: b.id }])
  })

  it('acknowledging counts once, keeps the first time, reads the notice and empties the unacknowledged list', async () => {
    const b = await post(pm)
    const first = await ack(dev, b.id)
    expect(first.statusCode, first.body).toBe(200)
    expect(first.json()).toMatchObject({ needsAck: false, ackedCount: 1, audienceCount: 2 })
    const at = (first.json() as Bulletin).ackedAt
    expect(at).toBeTruthy()
    const events1 = live.filter((e) => e.type.startsWith('bulletin.')).length

    const again = await ack(dev, b.id)
    expect(again.json()).toMatchObject({ ackedAt: at, ackedCount: 1 })
    expect(live.filter((e) => e.type.startsWith('bulletin.'))).toHaveLength(events1)
    expect(await (await testDb()).select().from(projectBulletinAcks)).toHaveLength(1)

    expect((await notices(dev))[0]!.readAt).toBeTruthy()
    expect((await notices(qc))[0]!.readAt).toBeNull()
    expect((await list(dev, '?filter=unacked'))).toMatchObject({ items: [], matching: 0, total: 1, unacked: 0 })
    expect((await list(qc, '?filter=unacked')).items.map((x) => x.id)).toEqual([b.id])
    expect(live.filter((e) => e.type === 'bulletin.acknowledged')).toMatchObject([{ personId: dev.id }])
  })

  it('two acknowledgements at the same moment leave one', async () => {
    const b = await post(pm)
    const both = await Promise.all([ack(dev, b.id), ack(dev, b.id)])
    expect(both.map((r) => r.statusCode)).toEqual([200, 200])
    expect(await summary(dev)).toEqual({ total: 1, unacked: 0 })
    expect(await (await testDb()).select().from(projectBulletinAcks)).toHaveLength(1)
  })

  it('the author is not asked, and an admin outside the project reads and posts but does not acknowledge', async () => {
    const b = await post(pm)
    expect((await ack(pm, b.id)).json()).toMatchObject({ ackedAt: null, ackedCount: 0 })
    const refused = await ack(admin, b.id)
    expect(refused.statusCode).toBe(422)
    expect(refused.json()).toEqual({ error: 'not_member' })
    expect((await list(admin)).items[0]).toMatchObject({ needsAck: false, canEdit: false, canDelete: true, canPin: true })
    expect(await post(admin, 'จากหัวหน้า')).toMatchObject({ audienceCount: 3 })
    expect(await summary(admin)).toEqual({ total: 2, unacked: 0 })
  })

  it('every member sees who acknowledged; only the author, PMs and admins see who has not', async () => {
    const b = await post(dev)
    await ack(qc, b.id)
    const full = { acked: [{ id: qc.id, name: 'คิวซี', at: expect.any(String) }], pending: [{ id: pm.id, name: 'พีเอ็ม' }] }
    expect(await acks(dev, b.id)).toEqual(full)
    expect(await acks(pm, b.id)).toEqual(full)
    expect(await acks(admin, b.id)).toEqual(full)
    expect(await acks(qc, b.id)).toEqual({ ...full, pending: null })
  })

  it('the counts follow the members: leaving, joining, and an account turned off', async () => {
    const b = await post(pm)
    await ack(dev, b.id)
    expect((await call(admin, 'DELETE', `/projects/${project}/members/${dev.id}`)).statusCode).toBe(204)
    expect((await list(pm)).items[0]).toMatchObject({ ackedCount: 0, audienceCount: 1 })
    expect((await call(dev, 'GET', base())).statusCode).toBe(404)
    await call(admin, 'PUT', `/projects/${project}/members/${outsider.id}`, { roles: ['BA'] })
    expect(await summary(outsider)).toEqual({ total: 1, unacked: 1 })
    expect((await list(pm)).items[0]).toMatchObject({ ackedCount: 0, audienceCount: 2 })
    await (await testDb()).update(people).set({ accountDisabledAt: new Date() }).where(eq(people.id, qc.id))
    expect((await list(pm)).items[0]).toMatchObject({ audienceCount: 1 })
    expect((await acks(pm, b.id)).pending!.map((p) => p.id)).toEqual([outsider.id])
  })

  it('people outside the project get 404 and requesters 403, on every route and the live stream', async () => {
    const b = await post(pm)
    const routes = [
      ['GET', base()], ['GET', `${base()}/summary`], ['GET', `${base()}/${b.id}/acks`], ['POST', `${base()}/${b.id}/ack`],
      ['POST', base(), { title: 'x', body: 'y' }], ['PATCH', `${base()}/${b.id}`, { title: 'x' }], ['PUT', `${base()}/${b.id}/pin`, { pinned: true }], ['DELETE', `${base()}/${b.id}`],
    ] as const
    for (const [method, url, body] of routes) {
      expect((await call(outsider, method, url, body)).statusCode, `${method} ${url}`).toBe(404)
      expect((await call(nurse, method, url, body)).statusCode, `${method} ${url}`).toBe(403)
    }
    const db = await testDb()
    const me = async (w: Who) => meFromPerson((await db.select().from(people).where(eq(people.id, w.id)))[0]!)
    const posted = live.find((e) => e.type === 'bulletin.posted')!
    expect(await deliverable(db, await me(qc), posted)).toBe(true)
    expect(await deliverable(db, await me(outsider), posted)).toBe(false)
    expect(await deliverable(db, await me(nurse), posted)).toBe(false)
  })

  it('a post is reached only through its own project', async () => {
    const b = await post(pm)
    const other = ((await call(admin, 'POST', '/projects', { name: 'อื่น' })).json() as { id: string }).id
    for (const [method, tail, body] of [['GET', '/acks'], ['PATCH', '', { title: 'x' }], ['PUT', '/pin', { pinned: true }], ['DELETE', '']] as const) {
      expect((await call(admin, method, `/projects/${other}/bulletins/${b.id}${tail}`, body)).statusCode, `${method}${tail}`).toBe(404)
    }
  })

  it('only the author edits; acknowledgements stay and nobody is told again', async () => {
    const b = await post(dev)
    await ack(qc, b.id)
    const url = `${base()}/${b.id}`
    for (const who of [qc, pm, admin]) expect((await call(who, 'PATCH', url, { title: 'แก้' })).statusCode).toBe(403)
    expect((await call(dev, 'PATCH', url, { title: b.title })).json()).toMatchObject({ editedAt: null })
    const res = await call(dev, 'PATCH', url, { title: 'เลื่อนเป็นพรุ่งนี้' })
    expect(res.json()).toMatchObject({ title: 'เลื่อนเป็นพรุ่งนี้', body: b.body, editedAt: expect.any(String), ackedCount: 1 })
    expect(await notices(pm)).toHaveLength(1)
  })

  it('the author or a PM deletes; the post, its acknowledgements and its notices go', async () => {
    const byDev = await post(dev, 'ของเดฟ')
    const byPm = await post(pm, 'ของพีเอ็ม')
    await ack(qc, byDev.id)
    expect((await call(qc, 'DELETE', `${base()}/${byDev.id}`)).statusCode).toBe(403)
    expect((await call(dev, 'DELETE', `${base()}/${byPm.id}`)).statusCode).toBe(403)
    expect((await call(pm, 'DELETE', `${base()}/${byDev.id}`)).statusCode).toBe(204)
    expect((await call(pm, 'DELETE', `${base()}/${byDev.id}`)).statusCode).toBe(404)
    expect((await ack(qc, byDev.id)).statusCode).toBe(404)
    expect((await list(qc)).items.map((x) => x.title)).toEqual(['ของพีเอ็ม'])
    expect((await notices(qc)).map((n) => n.title)).toEqual(['ประกาศใหม่ใน ระบบแล็บ: ของพีเอ็ม'])
    expect(await (await testDb()).select().from(projectBulletinAcks)).toEqual([])
    expect((await call(pm, 'DELETE', `${base()}/${byPm.id}`)).statusCode).toBe(204)
  })

  it('PMs and admins pin; pinned posts come first, then the newest', async () => {
    const a = await post(dev, 'ก')
    const b = await post(dev, 'ข')
    const c = await post(dev, 'ค')
    expect((await call(dev, 'PUT', `${base()}/${a.id}/pin`, { pinned: true })).statusCode).toBe(403)
    expect((await call(dev, 'POST', base(), { title: 'x', body: 'y', pinned: true })).statusCode).toBe(403)
    expect((await call(pm, 'PUT', `${base()}/${a.id}/pin`, { pinned: true })).json()).toMatchObject({ pinned: true, editedAt: null })
    expect((await list(qc)).items.map((x) => x.id)).toEqual([a.id, c.id, b.id])
    const page = await list(qc, '?limit=2')
    expect(page.items).toHaveLength(2)
    expect(page.matching).toBe(3)
    expect((await call(admin, 'PUT', `${base()}/${a.id}/pin`, { pinned: false })).statusCode).toBe(200)
    expect((await list(qc)).items.map((x) => x.id)).toEqual([c.id, b.id, a.id])
    expect(await post(pm, 'ปักหมุด', { pinned: true })).toMatchObject({ pinned: true })
  })

  it('refuses empty, too long and unknown input', async () => {
    const b = await post(dev)
    for (const body of [{}, { title: 'x' }, { body: 'y' }, { title: '  ', body: 'y' }, { title: 'x', body: ' \n ' }, { title: 'x'.repeat(201), body: 'y' }, { title: 'x', body: 'y'.repeat(10_001) }, { title: 'x', body: 'y', authorId: pm.id }]) {
      expect((await call(dev, 'POST', base(), body)).statusCode, JSON.stringify(body).slice(0, 60)).toBe(400)
    }
    expect((await call(dev, 'PATCH', `${base()}/${b.id}`, {})).statusCode).toBe(400)
    expect((await call(dev, 'GET', `${base()}?filter=mine`)).statusCode).toBe(400)
    expect(await (await testDb()).select().from(projectBulletins)).toHaveLength(1)
  })

  it('an archived project keeps its board to read, asks nobody and takes no change', async () => {
    const b = await post(dev)
    expect((await call(pm, 'POST', `/projects/${project}/archive`, {})).statusCode).toBe(200)
    expect(await list(qc)).toMatchObject({ total: 1, unacked: 0, canPost: false, canPin: false, items: [{ id: b.id, needsAck: false }] })
    expect((await list(dev)).items[0]).toMatchObject({ canEdit: false, canDelete: false })
    expect(await list(qc, '?filter=unacked')).toMatchObject({ items: [], matching: 0 })
    const url = `${base()}/${b.id}`
    for (const res of [
      await call(dev, 'POST', base(), { title: 'x', body: 'y' }), await call(dev, 'PATCH', url, { title: 'x' }), await call(pm, 'PUT', `${url}/pin`, { pinned: true }),
      await call(dev, 'DELETE', url), await ack(qc, b.id),
    ]) {
      expect(res.statusCode).toBe(409)
      expect(res.json()).toMatchObject({ error: 'invalid_state', reason: 'project_archived' })
    }
  })

  it('works on the shared space for every staff member, never for a requester', async () => {
    project = await ensureSharedSpace(await testDb())
    const b = await post(outsider, 'แจ้งทุกคน')
    expect(b.audienceCount).toBe(4)
    expect((await ack(dev, b.id)).statusCode).toBe(200)
    expect((await call(nurse, 'GET', base())).statusCode).toBe(403)
    expect(await notices(nurse)).toEqual([])
  })
})
