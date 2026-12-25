import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { masterKey } from '../src/settings/crypto.js'
import { SettingsStore } from '../src/settings/store.js'
import { aiCalls, departmentSettings, projectMembers, projects, settingsAudit } from '../src/db/schema.js'
import { resetDb, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

let app: FastifyInstance
let boss: Who
let pm: Who
let requester: Who
let projectId: string

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  app = await makeApp()
  boss = await login(app, 'boss')
  pm = await login(app, 'pm', { staff: true })
  requester = await login(app, 'req')
  const [p] = await db.insert(projects).values({ name: 'P' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values({ projectId, personId: pm.id, roles: ['PM'] })
})
afterEach(() => app.close())

describe('/admin/ai-settings', () => {
  it('admin reads and updates the department budget; usage counts project-less calls only', async () => {
    const db = await testDb()
    await db.insert(aiCalls).values([
      { projectId: null, job: 'fast', ok: true, costUsd: '0.014000' },
      { projectId: null, job: 'fast', ok: true, costUsd: '0.010000' },
      { projectId, job: 'draft', ok: true, costUsd: '3.000000' },
    ])
    const get = await app.inject({ url: '/admin/ai-settings', headers: auth(boss) })
    expect(get.statusCode).toBe(200)
    expect(get.json()).toMatchObject({ aiBudgetUsd: null, usage: { costUsd: 0.024, budgetUsd: null, calls: 2 } })
    expect(get.json().usage.month).toMatch(/^\d{4}-\d{2}$/)

    const patch = await app.inject({
      method: 'PATCH',
      url: '/admin/ai-settings',
      headers: auth(boss),
      payload: { aiBudgetUsd: 12.5 },
    })
    expect(patch.statusCode).toBe(200)
    expect(patch.json()).toMatchObject({ aiBudgetUsd: 12.5, usage: { budgetUsd: 12.5, calls: 2 } })
    const [row] = await db.select().from(departmentSettings)
    expect(row).toMatchObject({ id: 1, aiBudgetUsd: '12.50', updatedBy: boss.id })

    const clear = await app.inject({
      method: 'PATCH',
      url: '/admin/ai-settings',
      headers: auth(boss),
      payload: { aiBudgetUsd: null },
    })
    expect(clear.json()).toMatchObject({ aiBudgetUsd: null })
  })

  it('PM and requester get 403', async () => {
    for (const who of [pm, requester]) {
      expect((await app.inject({ url: '/admin/ai-settings', headers: auth(who) })).statusCode).toBe(403)
      const res = await app.inject({
        method: 'PATCH',
        url: '/admin/ai-settings',
        headers: auth(who),
        payload: { aiBudgetUsd: 1 },
      })
      expect(res.statusCode).toBe(403)
    }
    const [row] = await (await testDb()).select().from(departmentSettings)
    expect(row!.aiBudgetUsd).toBeNull()
  })

  it('accepts the numeric(12,2) maximum; rejects negative, missing, too large or sub-cent budgets with 400', async () => {
    const ok = await app.inject({
      method: 'PATCH',
      url: '/admin/ai-settings',
      headers: auth(boss),
      payload: { aiBudgetUsd: 9_999_999_999.99 },
    })
    expect(ok.statusCode).toBe(200)
    expect(ok.json().aiBudgetUsd).toBe(9_999_999_999.99)
    for (const payload of [{ aiBudgetUsd: -1 }, {}, { aiBudgetUsd: 10_000_000_000 }, { aiBudgetUsd: 9_999_999_999.999 }, { aiBudgetUsd: 0.015 }]) {
      const res = await app.inject({ method: 'PATCH', url: '/admin/ai-settings', headers: auth(boss), payload })
      expect(res.statusCode).toBe(400)
    }
  })
})

describe('fun mode (Task 9)', () => {
  it('is on by default; an admin switches it off and on without touching the budget', async () => {
    const get = await app.inject({ url: '/admin/ai-settings', headers: auth(boss) })
    expect(get.json()).toMatchObject({ funMode: true, aiBudgetUsd: null })

    await app.inject({ method: 'PATCH', url: '/admin/ai-settings', headers: auth(boss), payload: { aiBudgetUsd: 5 } })
    const off = await app.inject({ method: 'PATCH', url: '/admin/ai-settings', headers: auth(boss), payload: { funMode: false } })
    expect(off.statusCode).toBe(200)
    expect(off.json()).toMatchObject({ funMode: false, aiBudgetUsd: 5 })
    const [row] = await (await testDb()).select().from(departmentSettings)
    expect(row).toMatchObject({ funMode: false, aiBudgetUsd: '5.00', updatedBy: boss.id })

    // A budget change leaves fun mode as it is.
    const budget = await app.inject({ method: 'PATCH', url: '/admin/ai-settings', headers: auth(boss), payload: { aiBudgetUsd: 6 } })
    expect(budget.json()).toMatchObject({ funMode: false, aiBudgetUsd: 6 })
    const on = await app.inject({ method: 'PATCH', url: '/admin/ai-settings', headers: auth(boss), payload: { funMode: true } })
    expect(on.json()).toMatchObject({ funMode: true, aiBudgetUsd: 6 })
  })

  it('only admins can switch it; non-boolean values are rejected', async () => {
    for (const who of [pm, requester]) {
      const res = await app.inject({ method: 'PATCH', url: '/admin/ai-settings', headers: auth(who), payload: { funMode: false } })
      expect(res.statusCode).toBe(403)
    }
    const bad = await app.inject({ method: 'PATCH', url: '/admin/ai-settings', headers: auth(boss), payload: { funMode: 'no' } })
    expect(bad.statusCode).toBe(400)
    const [row] = await (await testDb()).select().from(departmentSettings)
    expect(row!.funMode).toBe(true)
  })

  it('GET /ui-config shows the switch read-only to every signed-in user, requesters included', async () => {
    for (const who of [boss, pm, requester]) {
      const res = await app.inject({ url: '/ui-config', headers: auth(who) })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toEqual({ funMode: true, staffModule: false })
    }
    await app.inject({ method: 'PATCH', url: '/admin/ai-settings', headers: auth(boss), payload: { funMode: false } })
    expect((await app.inject({ url: '/ui-config', headers: auth(requester) })).json()).toEqual({ funMode: false, staffModule: false })
    expect((await app.inject({ url: '/ui-config' })).statusCode).toBe(401)
    // Read-only: there is no write route next to it.
    const put = await app.inject({ method: 'PATCH', url: '/ui-config', headers: auth(requester), payload: { funMode: true } })
    expect(put.statusCode).toBe(404)
  })
})

describe('runner minutes a month (1.122.3)', () => {
  // The changes are audited, so the app needs the settings store.
  beforeEach(async () => {
    await app.close()
    const log = { warn: vi.fn(), info: vi.fn() }
    const store = await SettingsStore.open({ db: await testDb(), env: {}, masterKey: { status: 'ok', key: masterKey(Buffer.alloc(32, 0x5a)) }, log, channel: `settings_test_${randomUUID().slice(0, 8)}` })
    app = await makeApp({ settings: store })
  })
  const call = (who: Who, method: 'GET' | 'PATCH', url: string, payload?: object) => app.inject({ method, url, headers: auth(who), ...(payload ? { payload } : {}) })
  const setDefault = (n: unknown, who = boss) => call(who, 'PATCH', '/admin/ai-settings', { projectRunnerMinutes: n })
  const setProject = (v: unknown, who = boss) => call(who, 'PATCH', `/projects/${projectId}`, { runnerMinutesBudget: v })
  const project = async () => {
    const p = (await call(pm, 'GET', `/projects/${projectId}`)).json()
    return [p.runnerMinutesSource, p.runnerMinutesBudget, p.runnerMinutesDefault]
  }
  const audited = async () =>
    (await (await testDb()).select().from(settingsAudit).orderBy(settingsAudit.id)).filter((r) => r.action.endsWith('runner_minutes')).map((r) => [r.action, r.key, r.newValue, r.actorPerson])

  it('a project follows the default (3,000) as it changes; its own number, no limit and the default never mix', async () => {
    expect((await call(boss, 'GET', '/admin/ai-settings')).json()).toMatchObject({ projectRunnerMinutes: 3000, runnerMinutesBudget: null })
    expect(await project()).toEqual(['default', 3000, 3000])
    expect((await setDefault(4000)).json().projectRunnerMinutes).toBe(4000)
    expect(await project()).toEqual(['default', 4000, 4000])
    // The same number as the default, but the project's own: it stays when the default moves.
    expect((await setProject(4000)).statusCode).toBe(200)
    await setDefault(5000)
    expect(await project()).toEqual(['own', 4000, 5000])
    await setProject(null)
    expect(await project()).toEqual(['none', null, 5000])
    await setProject(600)
    expect(await project()).toEqual(['own', 600, 5000])
    await setProject('default')
    expect(await project()).toEqual(['default', 5000, 5000])
    expect((await call(pm, 'GET', '/projects')).json().find((p: { id: string }) => p.id === projectId)).toMatchObject({ runnerMinutesSource: 'default', runnerMinutesBudget: 5000 })
  })

  it('admins only, whole minutes from 0 to 45,000', async () => {
    for (const who of [pm, requester]) {
      expect((await setDefault(100, who)).statusCode).toBe(403)
      expect((await setProject(100, who)).statusCode).toBe(403)
      expect((await setProject('default', who)).statusCode).toBe(403)
    }
    for (const bad of [-1, 1.5, 45_001, '100', 'none']) {
      expect((await setDefault(bad)).statusCode, String(bad)).toBe(400)
      expect((await setProject(bad)).statusCode, String(bad)).toBe(400)
    }
    // The default is a number: "no limit" is a project's choice or the empty department total.
    expect((await setDefault(null)).statusCode).toBe(400)
    for (const ok of [0, 45_000]) expect((await setDefault(ok)).statusCode).toBe(200)
    expect(await project()).toEqual(['default', 45_000, 45_000])
  })

  it('audits the old and the new value, and nothing when nothing changed', async () => {
    await setDefault(3000)
    await setProject('default')
    expect(await audited()).toEqual([])
    await setDefault(4000)
    await call(boss, 'PATCH', '/admin/ai-settings', { runnerMinutesBudget: 9000 })
    await setProject(700)
    await setProject(null)
    await setProject('default')
    const key = `project:${projectId}`
    expect(await audited()).toEqual([
      ['department.project_runner_minutes', 'department', { from: 3000, to: 4000 }, boss.id],
      ['department.runner_minutes', 'department', { from: null, to: 9000 }, boss.id],
      ['project.runner_minutes', key, { from: { limit: 4000, source: 'default' }, to: { limit: 700, source: 'own' } }, boss.id],
      ['project.runner_minutes', key, { from: { limit: 700, source: 'own' }, to: { limit: null, source: 'none' } }, boss.id],
      ['project.runner_minutes', key, { from: { limit: null, source: 'none' }, to: { limit: 4000, source: 'default' } }, boss.id],
    ])
    const ai = (await call(boss, 'GET', '/admin/settings/audit?category=ai')).json() as { entries: { action: string }[] }
    expect(ai.entries.filter((e) => e.action.endsWith('runner_minutes'))).toHaveLength(5)
    const mail = (await call(boss, 'GET', '/admin/settings/audit?category=email')).json() as { entries: { action: string }[] }
    expect(mail.entries.filter((e) => e.action.endsWith('runner_minutes'))).toHaveLength(0)
  })

  it('shows use and limit: the department total to admins, to others only when it is nearly used up', async () => {
    const url = `/projects/${projectId}/runner-minutes`
    expect((await call(pm, 'GET', url)).json()).toEqual({ projectId, used: 0, limit: 3000, source: 'default', level: 'ok', department: null, canChange: false })
    expect((await call(boss, 'GET', url)).json()).toMatchObject({ department: { used: 0, limit: null, level: 'ok' }, canChange: true })
    await call(boss, 'PATCH', '/admin/ai-settings', { runnerMinutesBudget: 0 })
    expect((await call(pm, 'GET', url)).json()).toMatchObject({ level: 'ok', department: { used: 0, limit: 0, level: 'used_up' }, canChange: false })
    expect((await call(requester, 'GET', url)).statusCode).toBe(403)
    const outsider = await login(app, 'outsider', { staff: true })
    expect((await call(outsider, 'GET', url)).statusCode).toBe(404)
  })

  it('the migration: 600 follows the default, any other number and no limit stay', async () => {
    const db = await testDb()
    const sqlText = readFileSync(new URL('../drizzle/0140_runner_minutes_default.sql', import.meta.url), 'utf8').split('--> statement-breakpoint').find((s) => /^UPDATE/m.test(s))!
    const rows = await db.insert(projects).values([600, 0, 1200, 3000, null].map((n) => ({ name: `M${n}`, runnerMinutesBudget: n }))).returning()
    await db.execute(sql.raw(sqlText))
    const after = new Map((await db.select().from(projects)).map((p) => [p.id, [p.runnerMinutesBudget, p.runnerMinutesFollowDefault]]))
    expect(rows.map((r) => after.get(r.id))).toEqual([[600, true], [0, false], [1200, false], [3000, false], [null, false]])
  })
})
