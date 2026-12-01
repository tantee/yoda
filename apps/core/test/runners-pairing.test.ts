import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { projectMembers, projectRepos, projects, runnerPairings, runners } from '../src/db/schema.js'
import { hashCode, newPairingCode, normalizeCode, PAIRING_TTL_MS } from '../src/runners/pairing.js'
import { authenticateRunner } from '../src/runners/records.js'
import { hashToken } from '../src/runners/tokens.js'
import { resetDb, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

let app: FastifyInstance
let dev: Who
let dev2: Who
let clock: Date

const devRunner = {
  name: 'my laptop',
  kind: 'dev-machine',
  accountType: 'org-plan',
  capabilities: ['code-change'],
  mode: 'unattended',
  maxConcurrent: 2,
  workingHours: null,
}

const create = (who: Who, payload: Record<string, unknown> = { ...devRunner, pairing: true }) =>
  app.inject({ method: 'POST', url: '/runners', headers: auth(who), payload })
const pair = (code: string, ip = '203.0.113.7') =>
  app.inject({ method: 'POST', url: '/runner-pairing', payload: { code }, remoteAddress: ip })

beforeEach(async () => {
  await resetDb(await testDb())
  clock = new Date()
  app = await makeApp({ now: () => clock })
  dev = await login(app, 'dev', { staff: true, name: 'Dev One' })
  dev2 = await login(app, 'dev2', { staff: true })
})
afterEach(() => app.close())

describe('pairing codes', () => {
  it('look like ABCD-1234, skip look-alike characters, and normalize as typed', () => {
    const { code, hash } = newPairingCode()
    expect(code).toMatch(/^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/)
    expect(hash).toBe(hashCode(code.replace('-', '')))
    expect(normalizeCode(' abcd-efgh ')).toBe('ABCDEFGH')
    expect(normalizeCode('abcd efgh')).toBe('ABCDEFGH')
    expect(normalizeCode('ABCD-EFG0')).toBeNull()
    expect(normalizeCode('ABC')).toBeNull()
  })
})

describe('POST /runners with pairing', () => {
  it('shows a pairing code instead of the token; redeeming it gives the machine its token once', async () => {
    const res = await create(dev)
    expect(res.statusCode).toBe(201)
    const body = res.json()
    expect(body.token).toBeUndefined()
    expect(body.pairing.code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/)
    expect(Date.parse(body.pairing.expiresAt) - clock.getTime()).toBe(PAIRING_TTL_MS)
    const db = await testDb()
    const [stored] = await db.select().from(runnerPairings)
    expect(stored!.codeHash).not.toContain(body.pairing.code)

    const paired = await pair(body.pairing.code.toLowerCase())
    expect(paired.statusCode).toBe(200)
    expect(paired.headers['cache-control']).toBe('no-store')
    const p = paired.json()
    expect(p.token).toMatch(/^yoda_rt_/)
    expect(p.coreUrl).toBeNull()
    expect(p.runner).toEqual({ id: body.runner.id, name: 'my laptop', kind: 'dev-machine', accountType: 'org-plan', capabilities: ['code-change'], mode: 'unattended', maxConcurrent: 2 })
    expect((await authenticateRunner(db, `Bearer ${p.token}`))?.runner.id).toBe(body.runner.id)
    const [row] = await db.select().from(runners)
    expect(row!.tokenHash).toBe(hashToken(p.token))

    // Once only.
    expect((await pair(body.pairing.code)).statusCode).toBe(401)
  })

  it('refuses an expired code, an unknown code and a revoked runner alike (401 invalid_code)', async () => {
    const a = (await create(dev)).json()
    clock = new Date(clock.getTime() + PAIRING_TTL_MS + 1000)
    const expired = await pair(a.pairing.code)
    expect(expired.statusCode).toBe(401)
    expect(expired.json()).toEqual({ error: 'invalid_code' })
    expect((await pair('ZZZZ-ZZZZ')).statusCode).toBe(401)
    expect((await pair('not a code')).statusCode).toBe(401)

    const b = (await create(dev)).json()
    await app.inject({ method: 'DELETE', url: `/runners/${b.runner.id}`, headers: auth(dev) })
    expect((await pair(b.pairing.code)).statusCode).toBe(401)
  })

  it('a new code for an existing runner replaces the open one, and redeeming it replaces the token', async () => {
    const { runner, token } = (await create(dev, devRunner)).json()
    expect(token).toMatch(/^yoda_rt_/)
    const url = `/runners/${runner.id}/pairing`
    expect((await app.inject({ method: 'POST', url, headers: auth(dev2) })).statusCode).toBe(404)
    const first = (await app.inject({ method: 'POST', url, headers: auth(dev) })).json().pairing.code
    const second = (await app.inject({ method: 'POST', url, headers: auth(dev) })).json().pairing.code
    expect((await pair(first)).statusCode).toBe(401)
    const p = (await pair(second)).json()
    const db = await testDb()
    expect(await authenticateRunner(db, `Bearer ${token}`)).toBeNull()
    expect((await authenticateRunner(db, `Bearer ${p.token}`))?.runner.id).toBe(runner.id)

    await app.inject({ method: 'DELETE', url: `/runners/${runner.id}`, headers: auth(dev) })
    expect((await app.inject({ method: 'POST', url, headers: auth(dev) })).statusCode).toBe(409)
  })

  it('limits failed codes per address', async () => {
    for (let i = 0; i < 10; i++) expect((await pair('ZZZZ-ZZZZ')).statusCode).toBe(401)
    const limited = await pair('ZZZZ-ZZZZ')
    expect(limited.statusCode).toBe(429)
    expect(limited.headers['retry-after']).toBeDefined()
    // Even the right code waits now; another address does not.
    const { pairing } = (await create(dev)).json()
    expect((await pair(pairing.code)).statusCode).toBe(429)
    expect((await pair(pairing.code, '203.0.113.8')).statusCode).toBe(200)
  })

  it('hands out RUNNER_CORE_URL when set', async () => {
    await app.close()
    const base = await makeApp({ now: () => clock })
    app = await makeApp({ config: { ...base.deps.config, runnerCoreUrl: 'https://yoda-core.example.org' }, now: () => clock })
    await base.close()
    dev = await login(app, 'dev', { staff: true })
    const { pairing } = (await create(dev)).json()
    expect((await pair(pairing.code)).json().coreUrl).toBe('https://yoda-core.example.org')
  })
})

describe('GET /runner/info', () => {
  it('needs the runner token, and lists the repos of the active AI projects its owner sees, with core\'s clock', async () => {
    const db = await testDb()
    const { runner, token } = (await create(dev, devRunner)).json()
    const [mine, other, archived, noAi] = await db
      .insert(projects)
      .values([{ name: 'Mine' }, { name: 'Other' }, { name: 'Old', status: 'archived' }, { name: 'Quiet', noAi: true }])
      .returning()
    for (const p of [mine!, archived!, noAi!]) await db.insert(projectMembers).values({ projectId: p.id, personId: dev.id, roles: ['DEV'] })
    const repo = (projectId: string, id: number, path: string) => ({ projectId, gitlabProjectId: id, pathWithNamespace: path, webUrl: `https://gitlab.example.org/${path}` })
    await db.insert(projectRepos).values([
      repo(mine!.id, 1, 'group/app'),
      repo(other!.id, 2, 'group/secret'),
      repo(archived!.id, 3, 'group/old'),
      repo(noAi!.id, 4, 'group/quiet'),
    ])

    expect((await app.inject({ url: '/runner/info' })).statusCode).toBe(401)
    expect((await app.inject({ url: '/runner/info', headers: auth(dev) })).statusCode).toBe(401)
    const res = await app.inject({ url: '/runner/info', headers: { authorization: `Bearer ${token}` } })
    expect(res.statusCode).toBe(200)
    const info = res.json()
    expect(info.runner).toMatchObject({ id: runner.id, name: 'my laptop', mode: 'unattended' })
    expect(info.repos).toEqual([
      { path: 'group/app', host: 'gitlab.example.org', webUrl: 'https://gitlab.example.org/group/app', cloneUrl: 'https://gitlab.example.org/group/app.git', projects: ['Mine'] },
    ])
    expect(Math.abs(Date.parse(info.serverTime) - Date.now())).toBeLessThan(10_000)
  })
})
