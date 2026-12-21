import { readFileSync } from 'node:fs'
import type { DirectoryCard, InboxWaiting, OrgUnitList, ProjectDetail, ProjectListItem, Todo } from '@yoda/shared'
import { unitSubtree, unitTreeOrder } from '@yoda/shared'
import { and, eq, sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { departmentSettings, events, hrAudit, hrGrants, orgUnits, projectMembers, projects, projectSurfaces, staffProfiles } from '../src/db/schema.js'
import { todoOfProjects } from '../src/projects/owner-unit.js'
import { resetDb, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

/** 1.108.0, the project's owning unit: the default on creation, who changes it, the sub-unit filter and the backfill. */

let app: FastifyInstance
let admin: Who
let pm: Who
let dev: Who
let outsider: Who

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

/** The tree: HOSP > IT > IT-DEV, HOSP > IT > IT-OPS, LAB (closed: OLD). */
async function tree() {
  const db = await testDb()
  const add = async (code: string, parentId: string | null = null, activeTo: string | null = null) =>
    (await db.insert(orgUnits).values({ code, nameTh: `หน่วย ${code}`, nameEn: `Unit ${code}`, parentId, activeTo }).returning())[0]!.id
  const hosp = await add('HOSP')
  const it = await add('IT', hosp)
  const itDev = await add('IT-DEV', it)
  const itOps = await add('IT-OPS', it)
  const lab = await add('LAB')
  const old = await add('OLD', it, '2026-09-30')
  return { hosp, it, itDev, itOps, lab, old }
}

let staffSeq = 0
async function staffIn(who: Who, unitId: string | null, left = false) {
  await (await testDb())
    .insert(staffProfiles)
    .values({ employeeId: `E${++staffSeq}`, displayName: `staff ${staffSeq}`, personId: who.id, orgUnitId: unitId, ...(left ? { employment: 'left', leftOn: '2026-11-30' } : {}) })
}
const staffModule = async (on: boolean) => (await testDb()).update(departmentSettings).set({ staffModule: on }).where(eq(departmentSettings.id, 1))
const backfill = async () => {
  const statements = readFileSync(new URL('../drizzle/0116_project_owner_unit.sql', import.meta.url), 'utf8')
    .split('--> statement-breakpoint')
    .map((s) => s.trim())
    .filter((s) => s.includes('UPDATE "projects"'))
  expect(statements).toHaveLength(1)
  await (await testDb()).execute(sql.raw(statements[0]!))
}

async function create(who: Who, body: Record<string, unknown> = {}): Promise<ProjectDetail> {
  const res = await call(who, 'POST', '/projects', { name: `โครงการ ${Math.random().toString(36).slice(2, 7)}`, ...body })
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

async function withMembers(body: Record<string, unknown> = {}, members: [Who, string[]][] = [[pm, ['PM']], [dev, ['DEV']]]): Promise<string> {
  const { id } = await create(admin, body)
  for (const [who, roles] of members) expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  return id
}

const ownerOf = async (id: string) => (await (await testDb()).select({ u: projects.ownerUnitId }).from(projects).where(eq(projects.id, id)))[0]!.u

describe('the project owning unit', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
    // The units are HR's: they show only with the staff module on (review of PR #218, L1).
    await staffModule(true)
    app = await makeApp()
    admin = await login(app, 'boss')
    pm = await login(app, 'pm', { staff: true })
    dev = await login(app, 'dev', { staff: true })
    outsider = await login(app, 'outsider', { staff: true })
  })
  afterEach(async () => {
    await app.close()
  })

  it('walks the tree for sub-units, without looping on a cycle', () => {
    const units = [
      { id: 'a', parentId: null, code: 'A' },
      { id: 'a1', parentId: 'a', code: 'A1' },
      { id: 'a1x', parentId: 'a1', code: 'A1X' },
      { id: 'b', parentId: null, code: 'B' },
      { id: 'c1', parentId: 'c2', code: 'C1' },
      { id: 'c2', parentId: 'c1', code: 'C2' },
    ]
    expect([...unitSubtree(units, 'a')].sort()).toEqual(['a', 'a1', 'a1x'])
    expect([...unitSubtree(units, 'a1')].sort()).toEqual(['a1', 'a1x'])
    expect([...unitSubtree(units, 'b')]).toEqual(['b'])
    expect([...unitSubtree(units, 'c1')].sort()).toEqual(['c1', 'c2'])
    expect(unitSubtree(units, 'nope').size).toBe(0)
    expect(unitTreeOrder(units).map((x) => `${x.unit.code}:${x.depth}`)).toEqual(['A:0', 'A1:1', 'A1X:2', 'B:0', 'C1:0', 'C2:0'])
  })

  it('defaults to the creator’s open staff unit; a unit chosen wins; closed or unknown units are refused', async () => {
    const u = await tree()
    // No staff record: no unit.
    expect((await create(admin)).ownerUnitId).toBeNull()
    await staffIn(admin, u.itDev)
    const p = await create(admin)
    expect(p.ownerUnitId).toBe(u.itDev)
    expect((await call(admin, 'GET', `/projects/${p.id}`)).json()).toMatchObject({ ownerUnit: { id: u.itDev, code: 'IT-DEV', nameTh: 'หน่วย IT-DEV', closed: false } })
    expect((await create(admin, { ownerUnitId: u.lab })).ownerUnitId).toBe(u.lab)
    expect((await create(admin, { ownerUnitId: null })).ownerUnitId).toBeNull()
    expect((await call(admin, 'POST', '/projects', { name: 'x', ownerUnitId: u.old })).json()).toMatchObject({ reason: 'unit_closed' })
    expect((await call(admin, 'POST', '/projects', { name: 'x', ownerUnitId: '00000000-0000-4000-8000-000000000000' })).json()).toMatchObject({ reason: 'unknown_unit' })

    // A creator whose own unit is closed: none by default.
    await (await testDb()).update(staffProfiles).set({ orgUnitId: u.old }).where(eq(staffProfiles.personId, admin.id))
    expect((await create(admin)).ownerUnitId).toBeNull()

    // The unit list for the picker: every unit (closed ones flagged) and the reader's own open unit.
    await staffIn(pm, u.itOps)
    const list = (await call(pm, 'GET', '/org-units')).json() as OrgUnitList
    expect(list.mine).toBe(u.itOps)
    expect(list.units.find((x) => x.id === u.old)).toMatchObject({ closed: true, parentId: u.it })
  })

  it('a new project from the shared space or from an accepted proposal gets the creating PM’s unit', async () => {
    const u = await tree()
    await staffIn(admin, u.lab)
    const db = await testDb()
    const [shared] = await db.insert(projects).values({ name: 'งานส่วนกลาง', kind: 'shared' }).returning()
    await db.insert(projectMembers).values({ projectId: shared!.id, personId: admin.id, roles: ['PM'] })
    const item = await call(admin, 'POST', `/projects/${shared!.id}/work-items`, { title: 'งานย้าย', templateKey: 'bug-fix' })
    expect(item.statusCode, item.body).toBe(201)
    const moved = await call(admin, 'POST', `/projects/${shared!.id}/move-items`, { workItemIds: [item.json().id], newProject: { name: 'โครงการใหม่จากงาน' } })
    expect(moved.statusCode, moved.body).toBe(200)
    expect(await ownerOf(moved.json().projectId)).toBe(u.lab)
  })

  it('a PM of the project or an admin changes it (recorded); other members and outsiders cannot', async () => {
    const u = await tree()
    const id = await withMembers()
    expect((await call(dev, 'PATCH', `/projects/${id}`, { ownerUnitId: u.it })).statusCode).toBe(403)
    expect((await call(outsider, 'PATCH', `/projects/${id}`, { ownerUnitId: u.it })).statusCode).toBe(403)
    expect(await ownerOf(id)).toBeNull()

    const res = await call(pm, 'PATCH', `/projects/${id}`, { ownerUnitId: u.itDev })
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json()).toMatchObject({ ownerUnitId: u.itDev, ownerUnit: { code: 'IT-DEV' } })
    expect((await call(admin, 'PATCH', `/projects/${id}`, { ownerUnitId: u.lab })).statusCode).toBe(200)
    // A closed or unknown unit is refused; the same unit again records nothing.
    expect((await call(pm, 'PATCH', `/projects/${id}`, { ownerUnitId: u.old })).json()).toMatchObject({ reason: 'unit_closed' })
    expect((await call(pm, 'PATCH', `/projects/${id}`, { ownerUnitId: '00000000-0000-4000-8000-000000000000' })).json()).toMatchObject({ reason: 'unknown_unit' })
    expect((await call(pm, 'PATCH', `/projects/${id}`, { ownerUnitId: u.lab })).statusCode).toBe(200)
    expect((await call(pm, 'PATCH', `/projects/${id}`, { ownerUnitId: null })).statusCode).toBe(200)

    const db = await testDb()
    const changes = await db.select().from(events).where(and(eq(events.projectId, id), eq(events.type, 'project.owner_unit_changed'))).orderBy(events.createdAt)
    expect(changes.map((e) => [e.actorId, e.payload])).toEqual([
      [pm.id, { from: null, to: u.itDev }],
      [admin.id, { from: u.itDev, to: u.lab }],
      [pm.id, { from: u.lab, to: null }],
    ])

    // A unit closed after it was set stays on the project (history) and can be kept, but not chosen again.
    expect((await call(pm, 'PATCH', `/projects/${id}`, { ownerUnitId: u.itOps })).statusCode).toBe(200)
    await db.update(orgUnits).set({ activeTo: '2026-12-01' }).where(eq(orgUnits.id, u.itOps))
    expect((await call(pm, 'GET', `/projects/${id}`)).json()).toMatchObject({ ownerUnit: { id: u.itOps, closed: true } })
    expect((await call(pm, 'PATCH', `/projects/${id}`, { ownerUnitId: u.itOps })).statusCode).toBe(200)
    // Deleting the unit leaves the project without one.
    await db.delete(orgUnits).where(eq(orgUnits.id, u.itOps))
    expect(await ownerOf(id)).toBeNull()
  })

  it('filters by a unit and its sub-units: project list, directory, to-do and request inbox, within what each reader sees', async () => {
    const u = await tree()
    const inDev = await withMembers({ ownerUnitId: u.itDev, name: 'ระบบ DEV' })
    const inIt = await withMembers({ ownerUnitId: u.it, name: 'ระบบ IT' })
    const inLab = await withMembers({ ownerUnitId: u.lab, name: 'ระบบ LAB' })
    const none = await withMembers({ ownerUnitId: null, name: 'ระบบไม่มีหน่วย' })
    // Unlisted in the directory: only its members (and admins) see its card, with a filter or without.
    const unlisted = await withMembers({ ownerUnitId: u.itOps, name: 'ระบบลับ' }, [[pm, ['PM']]])
    await (await testDb()).insert(projectSurfaces).values({ projectId: unlisted, unlisted: true })

    const ids = async (who: Who, url: string) => ((await call(who, 'GET', url)).json() as { id: string }[]).map((p) => p.id).sort()
    expect(await ids(admin, `/projects?unit=${u.hosp}`)).toEqual([inDev, inIt, unlisted].sort())
    expect(await ids(admin, `/projects?unit=${u.it}`)).toEqual([inDev, inIt, unlisted].sort())
    expect(await ids(admin, `/projects?unit=${u.itDev}`)).toEqual([inDev])
    expect(await ids(admin, `/projects?unit=${u.lab}`)).toEqual([inLab])
    expect(await ids(admin, '/projects')).toEqual([inDev, inIt, inLab, none, unlisted].sort())
    // A staff member's list stays their own projects.
    expect(await ids(dev, `/projects?unit=${u.hosp}`)).toEqual([inDev, inIt].sort())
    expect(((await call(dev, 'GET', '/projects')).json() as ProjectListItem[]).find((p) => p.id === inDev)!.ownerUnit).toMatchObject({ code: 'IT-DEV' })

    // The directory: the unit filter, the unit on the card, search by unit; unlisted rules unchanged.
    expect(await ids(outsider, `/directory?unit=${u.it}`)).toEqual([inDev, inIt].sort())
    expect(await ids(pm, `/directory?unit=${u.it}`)).toEqual([inDev, inIt, unlisted].sort())
    expect(await ids(outsider, `/directory?unit=${u.itOps}`)).toEqual([])
    const cards = (await call(outsider, 'GET', `/directory?unit=${u.itDev}`)).json() as DirectoryCard[]
    expect(cards[0]!.ownerUnit).toMatchObject({ code: 'IT-DEV', nameEn: 'Unit IT-DEV' })
    expect(((await call(outsider, 'GET', `/directory?q=${encodeURIComponent('หน่วย LAB')}`)).json() as DirectoryCard[]).map((c) => [c.id, c.matched])).toEqual([[inLab, 'unit LAB']])
    expect(await ids(outsider, `/directory?q=${encodeURIComponent('ระบบ')}&unit=${u.lab}`)).toEqual([inLab])
    expect((await call(outsider, 'GET', '/directory?unit=nope')).statusCode).toBe(400)

    // To-do and the request inbox: the PM's rows of the unit's projects only.
    for (const p of [inDev, inLab]) {
      expect((await call(pm, 'POST', `/projects/${p}/work-items`, { title: `งาน ${p}`, templateKey: 'bug-fix' })).statusCode).toBe(201)
      expect((await call(dev, 'POST', `/projects/${p}/requests`, { title: 'ขอรายงาน', summary: 'สรุป', priority: 'normal' })).statusCode).toBe(201)
    }
    const projectsOf = (t: Todo) => new Set([...t.tasks, ...t.confirmations].map((x) => x.projectId).concat(t.awaitingAdvance.map((w) => w.projectId)))
    const all = (await call(pm, 'GET', '/me/todo')).json() as Todo
    expect([...projectsOf(all)].sort()).toEqual([inDev, inLab].sort())
    const it = (await call(pm, 'GET', `/me/todo?unit=${u.it}`)).json() as Todo
    expect([...projectsOf(it)]).toEqual([inDev])
    expect(Object.keys(it.projectNames).every((id) => id === inDev)).toBe(true)
    expect(Object.values(it.workItems).every((w) => w.projectId === inDev)).toBe(true)
    const waiting = async (url: string) => ((await call(pm, 'GET', url)).json() as InboxWaiting).map((r) => r.projectId).sort()
    expect(await waiting('/me/inbox-waiting')).toEqual([inDev, inLab].sort())
    expect(await waiting(`/me/inbox-waiting?unit=${u.hosp}`)).toEqual([inDev])
    expect(await waiting(`/me/inbox-waiting?unit=${u.lab}`)).toEqual([inLab])
    expect(await waiting(`/me/inbox-waiting?unit=${u.itOps}`)).toEqual([])
  })

  it('todoOfProjects drops proposals without a project', () => {
    const todo: Todo = { tasks: [], confirmations: [], proposals: [{ projectId: null } as never, { projectId: 'p1' } as never], awaitingAdvance: [], workItems: {}, projectNames: { p1: 'a', p2: 'b' }, withOthers: [{ id: 't1', projectId: 'p2' } as never], team: { t1: {} as never } }
    const kept = todoOfProjects(todo, new Set(['p1']))
    expect(kept.proposals).toHaveLength(1)
    expect(kept.projectNames).toEqual({ p1: 'a' })
    expect(kept.withOthers).toEqual([])
    expect(kept.team).toEqual({})
  })

  it('the 0116 backfill sets a unit only when every PM has an active staff record in the same open unit', async () => {
    const u = await tree()
    const db = await testDb()
    const pm2 = await login(app, 'pm2', { staff: true })
    const pm3 = await login(app, 'pm3', { staff: true })
    const pmNoRecord = await login(app, 'pm4', { staff: true })
    const pmOld = await login(app, 'pm5', { staff: true })
    const pmLeft = await login(app, 'pm6', { staff: true })
    await staffIn(pm, u.itDev)
    await staffIn(pm2, u.itDev)
    await staffIn(pm3, u.lab)
    await staffIn(pmOld, u.old)
    await staffIn(dev, u.lab)
    await staffIn(pmLeft, u.itDev, true)
    const make = async (name: string, members: [Who, string[]][]) => {
      const [p] = await db.insert(projects).values({ name }).returning()
      for (const [who, roles] of members) await db.insert(projectMembers).values({ projectId: p!.id, personId: who.id, roles })
      return p!.id
    }
    const sameUnit = await make('two PMs, one unit', [[pm, ['PM']], [pm2, ['PM', 'DEV']], [dev, ['DEV']]])
    const mixed = await make('two PMs, two units', [[pm, ['PM']], [pm3, ['PM']]])
    const missing = await make('a PM without a record', [[pm, ['PM']], [pmNoRecord, ['PM']]])
    const closed = await make('a closed unit', [[pmOld, ['PM']]])
    const noPm = await make('no PM', [[dev, ['DEV']]])
    const kept = await make('already set', [[pm, ['PM']]])
    // L2: a PM who has left counts as one without a record.
    const withLeft = await make('a PM who has left', [[pm, ['PM']], [pmLeft, ['PM']]])
    const onlyLeft = await make('only a PM who has left', [[pmLeft, ['PM']]])
    await db.update(projects).set({ ownerUnitId: u.lab }).where(eq(projects.id, kept))

    // Off: nothing is filled from HR's records (L1).
    await staffModule(false)
    await backfill()
    expect(await ownerOf(sameUnit)).toBeNull()
    await staffModule(true)
    await backfill()

    expect(await ownerOf(sameUnit)).toBe(u.itDev)
    expect(await ownerOf(mixed)).toBeNull()
    expect(await ownerOf(missing)).toBeNull()
    expect(await ownerOf(closed)).toBeNull()
    expect(await ownerOf(noPm)).toBeNull()
    expect(await ownerOf(kept)).toBe(u.lab)
    expect(await ownerOf(withLeft)).toBeNull()
    expect(await ownerOf(onlyLeft)).toBeNull()
  })

  it('with the staff module off, no unit is listed and no staff record picks a default; a creator who has left gets none', async () => {
    const u = await tree()
    await staffIn(admin, u.itDev)
    await staffModule(false)
    expect((await call(pm, 'GET', '/org-units')).json()).toEqual({ units: [], mine: null, state: 'module_off', canAdd: false, hrAdmins: [] })
    expect((await create(admin)).ownerUnitId).toBeNull()
    await staffModule(true)
    expect(((await call(pm, 'GET', '/org-units')).json() as OrgUnitList).units).toHaveLength(6)
    expect((await create(admin)).ownerUnitId).toBe(u.itDev)
    // L2: the record of someone who has left gives no default.
    await (await testDb()).update(staffProfiles).set({ employment: 'left', leftOn: '2026-11-30' }).where(eq(staffProfiles.personId, admin.id))
    expect((await create(admin)).ownerUnitId).toBeNull()
    expect(((await call(admin, 'GET', '/org-units')).json() as OrgUnitList).mine).toBeNull()
  })

  it('lists a deep or wide tree in order without recursion', () => {
    const chain = Array.from({ length: 20_000 }, (_, i) => ({ id: `c${i}`, parentId: i ? `c${i - 1}` : null, code: `C${String(i).padStart(5, '0')}` }))
    const order = unitTreeOrder(chain)
    expect(order).toHaveLength(20_000)
    expect(order[19_999]).toMatchObject({ depth: 19_999 })
    expect(unitSubtree(chain, 'c0').size).toBe(20_000)
    const wide = [{ id: 'r', parentId: null, code: 'R' }, ...Array.from({ length: 20_000 }, (_, i) => ({ id: `w${i}`, parentId: 'r', code: `W${i}` }))]
    expect(unitSubtree(wide, 'r').size).toBe(20_001)
  })

  it('says why no unit is listed, offers "set" per row to PMs and admins, and fills from PMs on demand or when the module is switched on (1.113.4)', async () => {
    // The owner's case: upgraded with the staff module off, so the upgrade filled nothing and the list hid the filter.
    await staffModule(false)
    expect(((await call(pm, 'GET', '/org-units')).json() as OrgUnitList).state).toBe('module_off')
    await staffModule(true)
    expect(((await call(pm, 'GET', '/org-units')).json() as OrgUnitList)).toMatchObject({ units: [], state: 'no_units' })
    await staffModule(false)
    const u = await tree()
    const same = await withMembers()
    const split = await withMembers({}, [[pm, ['PM']], [dev, ['PM']]])
    const none = await withMembers({}, [[dev, ['DEV']]])
    await staffIn(pm, u.itDev)
    await staffIn(dev, u.lab)
    // Each row says whether the reader may set its unit: admins and its PMs.
    const rows = (who: Who) => call(who, 'GET', '/projects').then((r) => r.json() as ProjectListItem[])
    expect((await rows(admin)).every((r) => r.canManage && r.ownerUnit === null)).toBe(true)
    expect(Object.fromEntries((await rows(pm)).map((r) => [r.id, r.canManage]))).toEqual({ [same]: true, [split]: true })
    expect(Object.fromEntries((await rows(dev)).map((r) => [r.id, r.canManage]))).toEqual({ [same]: false, [split]: true, [none]: false })

    // Only admins fill; with the module off nothing is read.
    expect((await call(pm, 'POST', '/org-units/backfill')).statusCode).toBe(403)
    expect((await call(admin, 'POST', '/org-units/backfill')).json()).toEqual({ filled: 0, left: 3 })
    expect(await ownerOf(same)).toBeNull()

    // Switching the module on fills what it can, recorded on the project's timeline.
    expect((await call(admin, 'PUT', '/admin/staff-module', { enabled: true })).statusCode).toBe(200)
    expect(((await call(pm, 'GET', '/org-units')).json() as OrgUnitList).state).toBe('ready')
    expect(await ownerOf(same)).toBe(u.itDev)
    expect(await ownerOf(split)).toBeNull()
    expect(await ownerOf(none)).toBeNull()
    const ev = await (await testDb()).select().from(events).where(and(eq(events.projectId, same), eq(events.type, 'project.owner_unit_changed')))
    expect(ev.map((e) => e.payload)).toEqual([{ from: null, to: u.itDev }])

    // Later: HR moves dev into the same unit; the admin's "fill from PMs" picks up the split project, never one already set.
    await (await testDb()).update(staffProfiles).set({ orgUnitId: u.itDev }).where(eq(staffProfiles.personId, dev.id))
    await call(admin, 'PATCH', `/projects/${same}`, { ownerUnitId: u.lab })
    expect((await call(admin, 'POST', '/org-units/backfill')).json()).toEqual({ filled: 1, left: 1 })
    expect(await ownerOf(split)).toBe(u.itDev)
    expect(await ownerOf(same)).toBe(u.lab)
    expect((await call(admin, 'POST', '/org-units/backfill')).json()).toEqual({ filled: 0, left: 1 })
  })

  it('with no unit yet, an admin without a staff record or an HR admin adds one from the picker and sets it; a PM is told who can (1.113.6)', async () => {
    const id = await withMembers()
    const db = await testDb()
    // The owner's case: the staff directory on, no unit, an admin with no staff record.
    const empty = (await call(admin, 'GET', '/org-units')).json() as OrgUnitList
    expect(empty).toMatchObject({ units: [], state: 'no_units', canAdd: true, hrAdmins: [] })
    expect(((await call(pm, 'GET', '/org-units')).json() as OrgUnitList).canAdd).toBe(false)

    // A PM cannot add one; bad input is refused like on the หน่วยงาน page.
    expect((await call(pm, 'POST', '/org-units', { code: 'IT', nameTh: 'ไอที' })).statusCode).toBe(403)
    expect((await call(admin, 'POST', '/org-units', { code: 'no spaces', nameTh: 'ไอที' })).statusCode).toBe(400)
    expect((await call(admin, 'POST', '/org-units', { code: 'IT', nameTh: '' })).statusCode).toBe(400)

    const res = await call(admin, 'POST', '/org-units', { code: 'IT', nameTh: 'ฝ่ายไอที' })
    expect(res.statusCode, res.body).toBe(201)
    const it1 = res.json() as { id: string; code: string; parentId: string | null; closed: boolean }
    expect(it1).toMatchObject({ code: 'IT', nameTh: 'ฝ่ายไอที', nameEn: '', parentId: null, closed: false })
    expect((await call(admin, 'POST', '/org-units', { code: 'IT', nameTh: 'ซ้ำ' })).json()).toMatchObject({ reason: 'unit_code_taken' })
    expect((await call(admin, 'POST', '/org-units', { code: 'X', nameTh: 'x', parentId: '00000000-0000-4000-8000-000000000000' })).json()).toMatchObject({ reason: 'unknown_unit' })
    // The same HR audit as the หน่วยงาน page.
    const audits = await db.select().from(hrAudit).where(eq(hrAudit.action, 'unit_create'))
    expect(audits.map((a) => [a.actorId, a.objectId])).toEqual([[admin.id, it1.id]])

    // The admin (no staff record) sets it on the project.
    expect((await call(admin, 'PATCH', `/projects/${id}`, { ownerUnitId: it1.id })).statusCode).toBe(200)
    expect(await ownerOf(id)).toBe(it1.id)

    // An HR admin who is not a Yoda admin adds a sub-unit; a PM sees who the HR admins are.
    await db.insert(hrGrants).values({ personId: dev.id, grant: 'hr_admin', grantedBy: admin.id })
    expect(((await call(dev, 'GET', '/org-units')).json() as OrgUnitList).canAdd).toBe(true)
    const sub = await call(dev, 'POST', '/org-units', { code: 'IT-DEV', nameTh: 'งานพัฒนา', parentId: it1.id })
    expect(sub.statusCode, sub.body).toBe(201)
    expect(sub.json()).toMatchObject({ parentId: it1.id })
    const forPm = (await call(pm, 'GET', '/org-units')).json() as OrgUnitList
    expect(forPm.canAdd).toBe(false)
    expect(forPm.hrAdmins).toHaveLength(1)
    // The PM sets the sub-unit on their own project.
    expect((await call(pm, 'PATCH', `/projects/${id}`, { ownerUnitId: (sub.json() as { id: string }).id })).statusCode).toBe(200)

    // With the staff directory off, nobody adds a unit.
    await staffModule(false)
    expect((await call(admin, 'POST', '/org-units', { code: 'LAB', nameTh: 'แล็บ' })).json()).toMatchObject({ reason: 'staff_module_off' })
    expect(((await call(admin, 'GET', '/org-units')).json() as OrgUnitList).canAdd).toBe(false)
  })
})
