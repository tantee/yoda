import { b64uEncode, type WebKey } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { infraSites, infraSshJobs, people, runners } from '../src/db/schema.js'
import { takeUpdateTurn } from '../src/runners/infra-update.js'
import { getRunner } from '../src/runners/records.js'
import { VERSION } from '../src/version.js'
import { resetDb, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

// 1.124.0: the automatic update of infra runners. Core gives turns (never two runners of one site at once) and shows state.

let app: FastifyInstance
let admin: Who

const addresses = [{ address: '10.20.0.15', prefix: 24, family: 'IPv4', route: true }]
async function sealingKey(): Promise<string> {
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as unknown as { publicKey: WebKey }
  return b64uEncode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)))
}
/** An infra runner paired into `siteId` (or a site of its own). */
async function infra(name: string, siteId?: string) {
  const payload = { name, kind: 'infra', capabilities: ['infra', 'infra-ssh'], mode: 'unattended', maxConcurrent: 1, workingHours: null, pairing: true, ...(siteId ? { pairingSiteId: siteId } : {}) }
  const made = (await app.inject({ method: 'POST', url: '/runners', headers: auth(admin), payload })).json()
  const paired = (await app.inject({ method: 'POST', url: '/runner-pairing', payload: { code: made.pairing.code, ssh: { publicKey: await sealingKey(), hostname: name, addresses } } })).json()
  return { id: made.runner.id as string, siteId: paired.ssh.siteId as string, token: paired.token as string }
}
const post = (r: { token: string }, url: string, payload?: object, version = '1.124.0') =>
  app.inject({ method: 'POST', url, headers: { authorization: `Bearer ${r.token}`, 'x-yoda-runner-version': version }, ...(payload ? { payload } : {}) })
const turn = async (r: { token: string }) => (await post(r, '/runner/update-turn')).json().go
const state = { auto: 'on', checkedAt: '2026-12-25T01:00:00.000Z', latest: '1.125.0', result: 'waiting' } as const

beforeEach(async () => {
  await resetDb(await testDb())
  app = await makeApp({})
  admin = await login(app, 'admin', { staff: true, name: 'Admin' })
  await (await testDb()).update(people).set({ isAdmin: true }).where(eq(people.id, admin.id))
})
afterEach(() => app.close())

describe('update turns', () => {
  it('gives one runner of a site the turn; the other gets it when the first has started again', async () => {
    const a = await infra('a')
    const b = await infra('b', a.siteId)
    const elsewhere = await infra('c')
    expect(await Promise.all([turn(a), turn(b)]).then((r) => r.filter(Boolean))).toHaveLength(1)
    await post(a, '/runner/update-state', { ...state, started: true })
    await post(b, '/runner/update-state', { ...state, started: true })
    expect(await turn(a)).toBe(true)
    // The same runner keeps its turn; a runner of another site is not held up.
    expect(await turn(a)).toBe(true)
    expect(await turn(b)).toBe(false)
    expect(await turn(elsewhere)).toBe(true)
    // A report that is not a start does not end the turn.
    await post(a, '/runner/update-state', state)
    expect(await turn(b)).toBe(false)
    await post(a, '/runner/update-state', { ...state, started: true })
    expect(await turn(b)).toBe(true)
  })

  it('ends by itself, and with the runner', async () => {
    const db = await testDb()
    const a = await infra('a')
    const b = await infra('b', a.siteId)
    expect(await turn(a)).toBe(true)
    await db.update(runners).set({ updateTurnUntil: new Date(Date.now() - 1000) }).where(eq(runners.id, a.id))
    expect(await turn(b)).toBe(true)
    await db.update(runners).set({ revokedAt: new Date() }).where(eq(runners.id, b.id))
    expect(await turn(a)).toBe(true)
  })

  it('one runner cannot keep the turn: after 3 hours the others go first for an hour, also when it says it started (review of #289, N1)', async () => {
    const a = await infra('a')
    const b = await infra('b', a.siteId)
    const db = await testDb()
    const row = async (id: string) => (await db.select().from(runners).where(eq(runners.id, id)))[0]!
    const t0 = Date.now()
    const at = async (id: string, minutes: number) => takeUpdateTurn(db, await row(id), new Date(t0 + minutes * 60_000))
    for (let m = 0; m < 180; m += 10) expect(await at(a.id, m), `${m}`).toBe(true)
    expect(await at(b.id, 175)).toBe(false)
    await post(a, '/runner/update-state', { ...state, started: true })
    expect(await at(a.id, 180)).toBe(false)
    expect(await at(b.id, 180)).toBe(true)
    // The other is done, and the hour is over: a new turn of its own.
    await post(b, '/runner/update-state', { ...state, started: true })
    expect(await at(a.id, 239)).toBe(false)
    expect(await at(a.id, 240)).toBe(true)
    expect(await at(a.id, 419)).toBe(true)
  })

  it('is for infra runners with their token only', async () => {
    expect((await app.inject({ method: 'POST', url: '/runner/update-turn' })).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url: '/runner/update-turn', headers: auth(admin) })).statusCode).toBe(401)
    const dev = (await app.inject({ method: 'POST', url: '/runners', headers: auth(admin), payload: { name: 'dev', kind: 'dev-machine', accountType: 'org-plan', capabilities: ['code-change'], mode: 'unattended', maxConcurrent: 1, workingHours: null } })).json()
    expect((await post(dev, '/runner/update-turn')).statusCode).toBe(404)
    expect((await post(dev, '/runner/update-state', state)).statusCode).toBe(404)
  })
})

describe('what an infra runner reports and reads', () => {
  it('keeps the reported state for the Runners page, and refuses free text', async () => {
    const a = await infra('a')
    expect((await getRunner(await testDb(), a.id))!.updateState).toBeNull()
    expect((await post(a, '/runner/update-state', { ...state, started: true })).statusCode).toBe(204)
    expect((await getRunner(await testDb(), a.id))!.updateState).toEqual(state)
    for (const bad of [{ ...state, latest: '<b>1</b>' }, { ...state, result: 'see http://evil' }, { ...state, auto: 'maybe' }, {}]) expect((await post(a, '/runner/update-state', bad)).statusCode).toBe(400)
    expect((await getRunner(await testDb(), a.id))!.updateState).toEqual(state)
  })

  it('/runner/info names the site, its from= addresses, the other runners, and counts jobs', async () => {
    const db = await testDb()
    const a = await infra('a')
    const b = await infra('b', a.siteId)
    const other = await infra('c')
    await db.update(infraSites).set({ name: 'DC A' }).where(eq(infraSites.id, a.siteId))
    await db.insert(infraSshJobs).values([
      { kind: 'facts', siteId: a.siteId, status: 'running', runnerId: a.id },
      { kind: 'facts', siteId: a.siteId, status: 'running', runnerId: b.id },
      { kind: 'facts', siteId: a.siteId, status: 'queued' },
      { kind: 'facts', siteId: a.siteId, status: 'queued' },
      { kind: 'facts', siteId: other.siteId, status: 'queued' },
    ])
    const info = async (r: { token: string }) => (await app.inject({ url: '/runner/info', headers: { authorization: `Bearer ${r.token}`, 'x-yoda-runner-version': '1.124.0' } })).json().infra
    await info(b)
    expect(await info(a)).toEqual({ site: { name: 'DC A', fromAddresses: ['10.20.0.15'] }, runners: [{ name: 'b', online: true, version: '1.124.0' }], jobs: { running: 1, waiting: 2 }, coreVersion: VERSION })
  })
})
