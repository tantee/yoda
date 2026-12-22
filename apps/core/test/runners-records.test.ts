import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { agentRuns, events, people, projects, runners, runnerSettings, tasks, workItems } from '../src/db/schema.js'
import { authenticateRunner, reportedVersion } from '../src/runners/records.js'
import { hashToken, newRunnerToken } from '../src/runners/tokens.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

let app: FastifyInstance
let boss: Who
let dev: Who
let dev2: Who
let requester: Who

const devRunner = {
  name: 'my laptop',
  kind: 'dev-machine',
  accountType: 'org-plan',
  capabilities: ['code-change'],
  mode: 'on-demand',
  maxConcurrent: 1,
  workingHours: null,
}

async function create(who: Who, payload: Record<string, unknown> = devRunner) {
  return app.inject({ method: 'POST', url: '/runners', headers: auth(who), payload })
}

beforeEach(async () => {
  await resetDb(await testDb())
  app = await makeApp()
  boss = await login(app, 'boss')
  dev = await login(app, 'dev', { staff: true, name: 'Dev One' })
  dev2 = await login(app, 'dev2', { staff: true })
  requester = await login(app, 'req')
})
afterEach(() => app.close())

describe('runner tokens', () => {
  it('are prefixed, random and stored only as a SHA-256 hash', () => {
    const a = newRunnerToken()
    const b = newRunnerToken()
    expect(a.token).toMatch(/^yoda_rt_[A-Za-z0-9_-]{43}$/)
    expect(a.token).not.toBe(b.token)
    expect(a.hash).toBe(hashToken(a.token))
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(a.prefix).toBe(a.token.slice(0, 12))
  })
})

describe('/runners', () => {
  it('staff create a dev-machine runner; the token is shown once', async () => {
    const res = await create(dev)
    expect(res.statusCode).toBe(201)
    const body = res.json()
    expect(body.token).toMatch(/^yoda_rt_/)
    expect(body.runner).toMatchObject({ name: 'my laptop', kind: 'dev-machine', ownerId: dev.id, ownerName: 'Dev One', activeRuns: 0, paused: false, revokedAt: null })
    expect(JSON.stringify(body)).not.toContain('tokenHash')

    const list = await app.inject({ url: '/runners', headers: auth(dev) })
    expect(list.statusCode).toBe(200)
    expect(list.json()).toHaveLength(1)
    expect(list.body).not.toContain(body.token)
    expect(list.body).not.toContain(hashToken(body.token))
    expect(list.body).not.toContain('tokenHash')

    const [row] = await (await testDb()).select().from(runners)
    expect(row!.tokenHash).toBe(hashToken(body.token))
    expect(row!.createdBy).toBe(dev.id)
  })

  it('staff may not create server runners or runners for someone else', async () => {
    expect((await create(dev, { ...devRunner, kind: 'server' })).statusCode).toBe(403)
    expect((await create(dev, { ...devRunner, ownerId: dev2.id })).statusCode).toBe(403)
    expect((await create(dev, { ...devRunner, ownerId: dev.id })).statusCode).toBe(201)
  })

  it('admin creates a server runner for another staff person, but not for a requester', async () => {
    const res = await create(boss, { ...devRunner, kind: 'server', accountType: 'api-key', mode: 'unattended', ownerId: dev.id })
    expect(res.statusCode).toBe(201)
    expect(res.json().runner).toMatchObject({ kind: 'server', ownerId: dev.id })
    const [row] = await (await testDb()).select().from(runners)
    expect(row!.createdBy).toBe(boss.id)
    expect((await create(boss, { ...devRunner, kind: 'server', ownerId: requester.id })).statusCode).toBe(422)
  })

  it('allows an unattended personal-subscription runner at creation', async () => {
    const res = await create(dev, { ...devRunner, accountType: 'personal-subscription', mode: 'unattended' })
    expect(res.statusCode).toBe(201)
  })

  it('requesters get 403', async () => {
    expect((await create(requester)).statusCode).toBe(403)
    expect((await app.inject({ url: '/runners', headers: auth(requester) })).statusCode).toBe(403)
  })

  it('a runner token does not authenticate REST routes', async () => {
    const { token } = (await create(dev)).json()
    for (const url of ['/runners', '/me']) {
      const res = await app.inject({ url, headers: { authorization: `Bearer ${token}` } })
      expect(res.statusCode).toBe(401)
    }
  })

  it('lists own runners; admins see all with ?all=1', async () => {
    await create(dev)
    await create(dev2, { ...devRunner, name: 'other' })
    expect((await app.inject({ url: '/runners', headers: auth(dev) })).json().map((r: { name: string }) => r.name)).toEqual(['my laptop'])
    expect((await app.inject({ url: '/runners?all=1', headers: auth(dev) })).json()).toHaveLength(1)
    expect((await app.inject({ url: '/runners', headers: auth(boss) })).json()).toHaveLength(0)
    expect((await app.inject({ url: '/runners?all=1', headers: auth(boss) })).json()).toHaveLength(2)
  })

  it('PATCH by owner or admin; another staff gets 404; an empty patch is 422', async () => {
    const id = (await create(dev)).json().runner.id
    const patch = (who: Who, payload: Record<string, unknown>) =>
      app.inject({ method: 'PATCH', url: `/runners/${id}`, headers: auth(who), payload })
    expect((await patch(dev2, { paused: true })).statusCode).toBe(404)
    const own = await patch(dev, { paused: true, name: 'renamed' })
    expect(own.statusCode).toBe(200)
    expect(own.json()).toMatchObject({ paused: true, name: 'renamed' })
    expect(own.body).not.toContain('tokenHash')
    expect((await patch(boss, { maxConcurrent: 2 })).json()).toMatchObject({ maxConcurrent: 2 })
    expect((await patch(dev, {})).statusCode).toBe(422)
    expect((await patch(dev, { maxConcurrent: 9 })).statusCode).toBe(400)
  })

  it('editing capabilities (1.41.1): agent added to an existing runner, infra rules as on create, every change audited', async () => {
    const id = (await create(dev)).json().runner.id
    const patch = (who: Who, payload: Record<string, unknown>) =>
      app.inject({ method: 'PATCH', url: `/runners/${id}`, headers: auth(who), payload })
    const edited = await patch(dev, { capabilities: ['code-change', 'agent'], name: 'yoda-softstone', mode: 'unattended', maxConcurrent: 2 })
    expect(edited.statusCode).toBe(200)
    expect(edited.json()).toMatchObject({ capabilities: ['code-change', 'agent'], name: 'yoda-softstone', mode: 'unattended', maxConcurrent: 2 })
    // A non-infra runner never gets the infra capabilities; at least one capability; nothing changed on a 400.
    expect((await patch(dev, { capabilities: ['agent', 'infra'] })).json()).toMatchObject({ error: 'bad_request', reason: 'infra_capability' })
    expect((await patch(dev, { capabilities: [] })).statusCode).toBe(400)
    // An admin's edit is audited under the admin; a patch that changes nothing records nothing.
    await patch(boss, { paused: true })
    await patch(dev, { maxConcurrent: 2 })

    const changes = (who: Who) => app.inject({ url: `/runners/${id}/changes`, headers: auth(who) })
    expect((await changes(dev2)).statusCode).toBe(404)
    const list = (await changes(dev)).json()
    expect(list.map((c: { action: string }) => c.action)).toEqual(['updated', 'updated', 'created'])
    expect(list[0]).toMatchObject({ actorId: boss.id, changes: { paused: { from: false, to: true } } })
    expect(list[1]).toMatchObject({
      actorId: dev.id,
      actorName: 'Dev One',
      changes: {
        capabilities: { from: ['code-change'], to: ['code-change', 'agent'] },
        name: { from: 'my laptop', to: 'yoda-softstone' },
        mode: { from: 'on-demand', to: 'unattended' },
        maxConcurrent: { from: 1, to: 2 },
      },
    })
    expect(list[2].changes).toMatchObject({ name: { from: null, to: 'my laptop' }, capabilities: { from: null, to: ['code-change'] } })
    expect((await changes(boss)).json()).toHaveLength(3)

    await app.inject({ method: 'DELETE', url: `/runners/${id}`, headers: auth(dev) })
    await app.inject({ method: 'DELETE', url: `/runners/${id}`, headers: auth(dev) })
    expect((await changes(dev)).json().map((c: { action: string }) => c.action)).toEqual(['revoked', 'updated', 'updated', 'created'])
  })

  it('an infra runner keeps infra and may add infra-apply, never agent', async () => {
    const noAccount = { ...devRunner, accountType: undefined }
    const id = (await create(boss, { ...noAccount, name: 'collector', kind: 'infra', capabilities: ['infra'], mode: 'unattended' })).json().runner.id
    const patch = (payload: Record<string, unknown>) => app.inject({ method: 'PATCH', url: `/runners/${id}`, headers: auth(boss), payload })
    expect((await patch({ capabilities: ['infra', 'infra-apply'] })).statusCode).toBe(200)
    expect((await patch({ capabilities: ['infra-apply'] })).statusCode).toBe(400)
    expect((await patch({ capabilities: ['infra', 'agent'] })).statusCode).toBe(400)
  })

  it('1.116.3: an infra runner has no account type (it runs no AI); every other runner needs one', async () => {
    const noAccount = { ...devRunner, accountType: undefined }
    const infra = { ...noAccount, name: 'collector-2', kind: 'infra', capabilities: ['infra'], mode: 'unattended' }
    const made = await create(boss, infra)
    expect(made.statusCode).toBe(201)
    expect(made.json().runner.accountType).toBeNull()
    const listed = (await app.inject({ method: 'GET', url: '/runners?all=1', headers: auth(boss) })).json() as { id: string; accountType: string | null }[]
    expect(listed.find((r) => r.id === made.json().runner.id)?.accountType).toBeNull()
    // Given one anyway: refused, as is a task runner without one.
    const withAccount = await create(boss, { ...infra, name: 'collector-3', accountType: 'api-key' })
    expect(withAccount.statusCode).toBe(400)
    expect(withAccount.json().reason).toBe('infra_account_type')
    const missing = await create(boss, { ...noAccount, name: 'laptop-2' })
    expect(missing.statusCode).toBe(400)
    expect(missing.json().reason).toBe('account_type_required')
  })

  it('DELETE revokes: owner or admin; another staff gets 404', async () => {
    const id = (await create(dev)).json().runner.id
    expect((await app.inject({ method: 'DELETE', url: `/runners/${id}`, headers: auth(dev2) })).statusCode).toBe(404)
    const res = await app.inject({ method: 'DELETE', url: `/runners/${id}`, headers: auth(dev) })
    expect(res.statusCode).toBe(200)
    expect(res.json().revokedAt).not.toBeNull()
    // Revoked runners can no longer be changed.
    const patch = await app.inject({ method: 'PATCH', url: `/runners/${id}`, headers: auth(dev), payload: { paused: true } })
    expect(patch.statusCode).toBe(409)
  })
})

describe('authenticateRunner', () => {
  it('returns the runner and its owner for the right token, null otherwise', async () => {
    const db = await testDb()
    const { token, runner } = (await create(dev)).json()
    const ok = await authenticateRunner(db, `Bearer ${token}`)
    expect(ok?.runner.id).toBe(runner.id)
    expect(ok?.owner).toEqual({ id: dev.id, username: 'dev', displayName: 'Dev One', email: null, isStaff: true, isAdmin: false })
    expect(ok?.runner.lastSeenAt).not.toBeNull()

    expect(await authenticateRunner(db, undefined)).toBeNull()
    expect(await authenticateRunner(db, token)).toBeNull()
    expect(await authenticateRunner(db, `Bearer ${token.slice(0, -1)}x`)).toBeNull()
    expect(await authenticateRunner(db, `Bearer ${newRunnerToken().token}`)).toBeNull()
    expect(await authenticateRunner(db, `Bearer ${dev.token}`)).toBeNull()
  })

  it('throttles last_seen_at to once a minute', async () => {
    const db = await testDb()
    const { token, runner } = (await create(dev)).json()
    const recent = new Date(Date.now() - 30_000)
    await db.update(runners).set({ lastSeenAt: recent }).where(eq(runners.id, runner.id))
    await authenticateRunner(db, `Bearer ${token}`)
    const [a] = await db.select().from(runners)
    expect(a!.lastSeenAt!.getTime()).toBe(recent.getTime())
    const old = new Date(Date.now() - 120_000)
    await db.update(runners).set({ lastSeenAt: old }).where(eq(runners.id, runner.id))
    await authenticateRunner(db, `Bearer ${token}`)
    const [b] = await db.select().from(runners)
    expect(b!.lastSeenAt!.getTime()).toBeGreaterThan(old.getTime() + 60_000)
  })

  it('stores the version the runner reports, at once when it changes, and ignores one that is not a version', async () => {
    const db = await testDb()
    const { token, runner } = (await create(dev)).json()
    expect((await authenticateRunner(db, `Bearer ${token}`, '1.20.0'))?.runner.version).toBe('1.20.0')
    // Within the last-seen minute: an upgrade still shows at once.
    expect((await authenticateRunner(db, `Bearer ${token}`, '1.20.1'))?.runner.version).toBe('1.20.1')
    expect((await authenticateRunner(db, `Bearer ${token}`, 'not a version<script>'))?.runner.version).toBe('1.20.1')
    expect((await authenticateRunner(db, `Bearer ${token}`))?.runner.version).toBe('1.20.1')
    const [row] = await db.select().from(runners).where(eq(runners.id, runner.id))
    expect(row!.version).toBe('1.20.1')
    expect(reportedVersion(['1.2.3-rc.1'])).toBe('1.2.3-rc.1')
    expect(reportedVersion('dev')).toBe('dev')
    expect(reportedVersion(`1.2.3-${'a'.repeat(80)}`)).toBeNull()
  })

  it('returns null after revoke', async () => {
    const db = await testDb()
    const { token, runner } = (await create(dev)).json()
    await app.inject({ method: 'DELETE', url: `/runners/${runner.id}`, headers: auth(dev) })
    expect(await authenticateRunner(db, `Bearer ${token}`)).toBeNull()
  })

  it('returns null when the owner is no longer staff; admins count as staff', async () => {
    const db = await testDb()
    const { token } = (await create(dev)).json()
    await db.update(people).set({ staffOverride: false }).where(eq(people.id, dev.id))
    expect(await authenticateRunner(db, `Bearer ${token}`)).toBeNull()
    await db.update(people).set({ isAdmin: true }).where(eq(people.id, dev.id))
    expect((await authenticateRunner(db, `Bearer ${token}`))?.owner).toMatchObject({ isStaff: true, isAdmin: true })
  })
})

describe('revoking a runner with running work', () => {
  it('releases its running runs; unassigned AI tasks reopen, assigned tasks stay with their person', async () => {
    const db = await testDb()
    const { runner } = (await create(dev)).json()
    const [proj] = await db.insert(projects).values({ name: 'P' }).returning()
    const templateId = (await latestTemplate(db, 'software-change'))!.id
    const [wi] = await db.insert(workItems).values({ projectId: proj!.id, title: 'w', templateId, ownerId: dev.id }).returning()
    const base = { workItemId: wi!.id, projectId: proj!.id, stepKey: 's', attempt: 1, type: 'ai', role: 'DEV', state: 'in_progress' } as const
    const [aiTask] = await db.insert(tasks).values({ ...base, templateTaskKey: 'a', executor: 'ai' }).returning()
    const [mine] = await db.insert(tasks).values({ ...base, templateTaskKey: 'b', executor: 'human', assigneeId: dev.id }).returning()
    const lease = new Date(Date.now() + 600_000)
    for (const t of [aiTask!, mine!]) {
      await db.insert(agentRuns).values({ taskId: t.id, runnerId: runner.id, ownerId: dev.id, leaseExpiresAt: lease })
    }

    const res = await app.inject({ method: 'DELETE', url: `/runners/${runner.id}`, headers: auth(boss) })
    expect(res.statusCode).toBe(200)
    const runs = await db.select().from(agentRuns)
    expect(runs.map((r) => r.state)).toEqual(['released', 'released'])
    expect(runs.every((r) => r.endedAt !== null)).toBe(true)
    const [a] = await db.select().from(tasks).where(eq(tasks.id, aiTask!.id))
    const [b] = await db.select().from(tasks).where(eq(tasks.id, mine!.id))
    expect(a!.state).toBe('open')
    expect(b).toMatchObject({ state: 'in_progress', assigneeId: dev.id })
    const evs = await db.select().from(events).where(eq(events.type, 'run.released'))
    expect(evs).toHaveLength(2)
    expect(evs.every((e) => e.reason === 'runner_revoked')).toBe(true)
  })
})

describe('/admin/runner-settings', () => {
  it('admin reads and updates; staff get 403; an empty patch is 422', async () => {
    const get = await app.inject({ url: '/admin/runner-settings', headers: auth(boss) })
    expect(get.json()).toEqual({ paused: false, allowPersonalUnattended: false, allowUnsandboxedChecks: false, affinityMinutes: 10, autoFixPipelines: true })
    const patch = await app.inject({ method: 'PATCH', url: '/admin/runner-settings', headers: auth(boss), payload: { paused: true } })
    expect(patch.json()).toEqual({ paused: true, allowPersonalUnattended: false, allowUnsandboxedChecks: false, affinityMinutes: 10, autoFixPipelines: true })
    // D8/D10 (1.44.0): the follow-up affinity window (0–120 minutes) and the automatic pipeline fixes.
    const d8 = await app.inject({ method: 'PATCH', url: '/admin/runner-settings', headers: auth(boss), payload: { affinityMinutes: 0, autoFixPipelines: false } })
    expect(d8.json()).toMatchObject({ affinityMinutes: 0, autoFixPipelines: false })
    expect((await app.inject({ method: 'PATCH', url: '/admin/runner-settings', headers: auth(boss), payload: { affinityMinutes: 121 } })).statusCode).toBe(400)
    const [row] = await (await testDb()).select().from(runnerSettings)
    expect(row!.paused).toBe(true)
    expect((await app.inject({ method: 'PATCH', url: '/admin/runner-settings', headers: auth(boss), payload: {} })).statusCode).toBe(422)
    expect((await app.inject({ url: '/admin/runner-settings', headers: auth(dev) })).statusCode).toBe(403)
    const staffPatch = await app.inject({ method: 'PATCH', url: '/admin/runner-settings', headers: auth(dev), payload: { paused: false } })
    expect(staffPatch.statusCode).toBe(403)
  })
})
