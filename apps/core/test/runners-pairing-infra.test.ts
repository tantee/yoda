import { b64uEncode, RunnerPairSsh, runnerKeyFingerprint, type WebKey } from '@yoda/shared'
import { and, eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { infraOpsAudit, infraRunnerKeys, infraSites, people, runnerChanges, runners } from '../src/db/schema.js'
import { listRunnerKeys, networkOf, registerRunnerKey, routeAddress } from '../src/infra/ssh/vault.js'
import { authenticateRunner } from '../src/runners/records.js'
import { resetDb, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

// 1.114.0, docs/design/2026-12-21-infra-easy-setup.md: pairing carries the infra runner's sealing key (E1), makes a
// site from its network (E2), and one code may also register an infra runner next to a task runner (E3).

let app: FastifyInstance
let admin: Who
let dev: Who
let clock: Date

const infraRunner = { name: 'dc-a-ssh', kind: 'infra', capabilities: ['infra', 'infra-ssh'], mode: 'unattended', maxConcurrent: 1, workingHours: null }
const devRunner = { name: 'build-02', kind: 'dev-machine', accountType: 'org-plan', capabilities: ['code-change'], mode: 'unattended', maxConcurrent: 2, workingHours: null }
const addresses = [
  { address: '10.20.0.15', prefix: 24, family: 'IPv4', route: true },
  { address: '172.17.0.1', prefix: 16, family: 'IPv4' },
  { address: 'fe80::1', prefix: 64, family: 'IPv6' },
]

async function sealingKey(): Promise<{ pub: string; fp: string }> {
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as unknown as { publicKey: WebKey }
  const pub = b64uEncode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)))
  return { pub, fp: await runnerKeyFingerprint(pub) }
}

const create = (who: Who, payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/runners', headers: auth(who), payload })
const pair = (payload: Record<string, unknown>, ip = '203.0.113.7') => app.inject({ method: 'POST', url: '/runner-pairing', payload, remoteAddress: ip })
const info = (code: string) => app.inject({ method: 'POST', url: '/runner-pairing/info', payload: { code }, remoteAddress: '203.0.113.9' })
const ssh = (pub: string, extra: Record<string, unknown> = {}) => ({ publicKey: pub, hostname: 'dc-a-ssh.example.org', addresses, ...extra })

beforeEach(async () => {
  await resetDb(await testDb())
  clock = new Date()
  app = await makeApp({ now: () => clock })
  admin = await login(app, 'admin', { staff: true, name: 'Admin' })
  await (await testDb()).update(people).set({ isAdmin: true }).where(eq(people.id, admin.id))
  dev = await login(app, 'dev', { staff: true, name: 'Dev One' })
})
afterEach(() => app.close())

describe('networks for site names (E2)', () => {
  it('names the network an address is in, and picks the address that reaches core', () => {
    expect(networkOf({ address: '10.20.0.15', prefix: 24, family: 'IPv4' })).toBe('10.20.0.0/24')
    expect(networkOf({ address: '172.16.33.9', prefix: 12, family: 'IPv4' })).toBe('172.16.0.0/12')
    expect(networkOf({ address: '192.168.1.7', prefix: 32, family: 'IPv4' })).toBe('192.168.1.7/32')
    expect(networkOf({ address: 'fd00:1:2:3::5', prefix: 64, family: 'IPv6' })).toBe('fd00:1:2:3::/64')
    expect(networkOf({ address: '2001:db8::1', prefix: 32, family: 'IPv6' })).toBe('2001:db8::/32')
    expect(networkOf({ address: '300.1.1.1', prefix: 24, family: 'IPv4' })).toBeNull()
    expect(routeAddress(addresses as never)?.address).toBe('10.20.0.15')
    expect(routeAddress([{ address: 'fe80::1', prefix: 64, family: 'IPv6' }, { address: '10.1.1.1', prefix: 8, family: 'IPv4' }])?.address).toBe('10.1.1.1')
    expect(routeAddress([{ address: '169.254.3.3', prefix: 16, family: 'IPv4', route: true }])).toBeNull()
  })
})

describe('an infra runner paired with its sealing key (E1, E2)', () => {
  it('confirms the key with the code an admin made, in a new site named after its network, with from= filled in', async () => {
    const made = (await create(admin, { ...infraRunner, pairing: true })).json()
    const key = await sealingKey()
    const i = (await info(made.pairing.code)).json()
    expect(i).toMatchObject({ runner: { name: 'dc-a-ssh', kind: 'infra', capabilities: ['infra', 'infra-ssh'] }, infra: { allowed: false, used: false }, siteName: null })
    const res = await pair({ code: made.pairing.code, ssh: ssh(key.pub) })
    expect(res.statusCode, res.body).toBe(200)
    const p = res.json()
    expect(p.ssh).toMatchObject({ fingerprint: key.fp, status: 'confirmed', siteName: '10.20.0.0/24', siteCreated: true })
    const db = await testDb()
    const [site] = await db.select().from(infraSites)
    expect(site).toMatchObject({ name: '10.20.0.0/24', fromAddresses: ['10.20.0.15'], createdBy: admin.id })
    const [k] = await db.select().from(infraRunnerKeys)
    expect(k).toMatchObject({ runnerId: made.runner.id, fingerprint: key.fp, status: 'confirmed', siteId: site!.id, confirmedBy: admin.id, confirmedVia: 'pairing' })
    const actions = (await db.select().from(infraOpsAudit)).map((a) => a.action).sort()
    expect(actions).toEqual(['infra.runner_key.paired', 'infra.site.created'])
    expect((await listRunnerKeys(db))[0]).toMatchObject({ status: 'confirmed', confirmedVia: 'pairing', confirmedByName: 'Admin', siteName: '10.20.0.0/24' })

    // On start the runner registers the same key: it stays confirmed.
    const rc = await authenticateRunner(db, `Bearer ${p.token}`)
    const deps = app.deps
    expect(await registerRunnerKey(deps, rc!, key.pub)).toEqual({ fingerprint: key.fp, status: 'confirmed', siteId: site!.id })
    // A different key through the runner token alone stays pending (the manual confirmation or a new code).
    const other = await sealingKey()
    expect(await registerRunnerKey(deps, rc!, other.pub)).toMatchObject({ fingerprint: other.fp, status: 'pending', siteId: null })
  })

  it('never joins an existing site by itself: a second runner on the same network gets its own, unless the code names one', async () => {
    const first = (await create(admin, { ...infraRunner, pairing: true })).json()
    await pair({ code: first.pairing.code, ssh: ssh((await sealingKey()).pub) })
    const second = (await create(admin, { ...infraRunner, name: 'dc-a-ssh-2', pairing: true })).json()
    const p2 = (await pair({ code: second.pairing.code, ssh: ssh((await sealingKey()).pub) })).json()
    expect(p2.ssh).toMatchObject({ siteName: '10.20.0.0/24 (2)', siteCreated: true })

    const db = await testDb()
    const [dcA] = await db.select().from(infraSites).where(eq(infraSites.name, '10.20.0.0/24'))
    const third = (await create(admin, { ...infraRunner, name: 'dc-a-ssh-3', pairing: true, pairingSiteId: dcA!.id })).json()
    expect((await info(third.pairing.code)).json().siteName).toBe('10.20.0.0/24')
    const p3 = (await pair({ code: third.pairing.code, ssh: ssh((await sealingKey()).pub) })).json()
    expect(p3.ssh).toMatchObject({ siteId: dcA!.id, siteName: '10.20.0.0/24', siteCreated: false, status: 'confirmed' })
    expect(await db.select().from(infraSites)).toHaveLength(2)
  })

  it('a runner paired again with a new key keeps its site; the same key confirmed elsewhere stays where it is', async () => {
    const made = (await create(admin, { ...infraRunner, pairing: true })).json()
    const p1 = (await pair({ code: made.pairing.code, ssh: ssh((await sealingKey()).pub) })).json()
    const again = (await app.inject({ method: 'POST', url: `/runners/${made.runner.id}/pairing`, headers: auth(admin), payload: {} })).json()
    const key2 = await sealingKey()
    const p2 = (await pair({ code: again.pairing.code, ssh: ssh(key2.pub) })).json()
    expect(p2.ssh).toMatchObject({ fingerprint: key2.fp, status: 'confirmed', siteId: p1.ssh.siteId, siteCreated: false })
    const db = await testDb()
    const audit = await db.select().from(infraOpsAudit).where(eq(infraOpsAudit.action, 'infra.runner_key.paired'))
    expect(audit.at(-1)!.payload).toMatchObject({ fingerprint: key2.fp, previousSiteId: p1.ssh.siteId })
    // The same key, a code naming another site: it does not move.
    const [other] = await db.insert(infraSites).values({ name: 'DMZ' }).returning()
    const third = (await app.inject({ method: 'POST', url: `/runners/${made.runner.id}/pairing`, headers: auth(admin), payload: { siteId: other!.id } })).json()
    const p3 = (await pair({ code: third.pairing.code, ssh: ssh(key2.pub) })).json()
    expect(p3.ssh).toMatchObject({ status: 'confirmed', siteId: p1.ssh.siteId, reason: 'key_in_other_site' })
  })

  it('leaves the key pending when the code was not made by an admin, or the runner lacks infra-ssh', async () => {
    const owned = (await create(admin, { ...infraRunner, ownerId: dev.id })).json()
    const code = (await app.inject({ method: 'POST', url: `/runners/${owned.runner.id}/pairing`, headers: auth(dev), payload: {} })).json().pairing.code
    const p = (await pair({ code, ssh: ssh((await sealingKey()).pub) })).json()
    expect(p.ssh).toMatchObject({ status: 'pending', siteId: null, siteCreated: false, reason: 'not_admin' })
    const noSsh = (await create(admin, { ...infraRunner, name: 'collector', capabilities: ['infra'], pairing: true })).json()
    const q = (await pair({ code: noSsh.pairing.code, ssh: ssh((await sealingKey()).pub) })).json()
    expect(q.ssh).toMatchObject({ status: 'pending', reason: 'not_infra_ssh' })
    const db = await testDb()
    expect(await db.select().from(infraSites)).toHaveLength(0)
    expect((await db.select().from(infraRunnerKeys)).map((k) => k.status)).toEqual(['pending', 'pending'])
  })

  it('makes no site without an address for its from=: the key waits for an admin, unless the code names a site (review L2)', async () => {
    const made = (await create(admin, { ...infraRunner, pairing: true })).json()
    const linkLocalOnly = [{ address: 'fe80::1', prefix: 64, family: 'IPv6' }]
    const p = (await pair({ code: made.pairing.code, ssh: ssh((await sealingKey()).pub, { addresses: linkLocalOnly }) })).json()
    expect(p.ssh).toMatchObject({ status: 'pending', siteId: null, siteCreated: false, reason: 'no_address' })
    const db = await testDb()
    expect(await db.select().from(infraSites)).toHaveLength(0)
    const [site] = await db.insert(infraSites).values({ name: 'DC A', fromAddresses: ['10.20.0.0/24'] }).returning()
    const named = (await create(admin, { ...infraRunner, name: 'dc-a-2', pairing: true, pairingSiteId: site!.id })).json()
    const q = (await pair({ code: named.pairing.code, ssh: ssh((await sealingKey()).pub, { addresses: [] }) })).json()
    expect(q.ssh).toMatchObject({ status: 'confirmed', siteId: site!.id, siteCreated: false })
    // A host name keeps only the characters a host name has.
    expect(RunnerPairSsh.parse({ publicKey: 'a'.repeat(43), hostname: 'dc-a\n\u001b[31m.example org' }).hostname).toBe('dc-a31m.exampleorg')
  })

  it('a confirmed key always has a site: the case of re-review N2 cannot be stored', async () => {
    const made = (await create(admin, { ...infraRunner, pairing: true })).json()
    const key = await sealingKey()
    const row = { runnerId: made.runner.id, publicKey: key.pub, fingerprint: key.fp, status: 'confirmed', siteId: null, confirmedBy: admin.id, confirmedAt: new Date(), confirmedVia: 'fingerprint' }
    await expect((await testDb()).insert(infraRunnerKeys).values(row)).rejects.toThrow()
  })

  it('ignores a key sent with the code of a runner that is not an infra runner', async () => {
    const made = (await create(dev, { ...devRunner, pairing: true })).json()
    const p = (await pair({ code: made.pairing.code, ssh: ssh((await sealingKey()).pub) })).json()
    expect(p.ssh).toBeUndefined()
    expect(await (await testDb()).select().from(infraRunnerKeys)).toHaveLength(0)
  })
})

describe('one code, a task runner and an infra runner (E3)', () => {
  it('registers the infra runner the code allows once, owned by the admin who made the code, with its key confirmed', async () => {
    const made = (await create(admin, { ...devRunner, ownerId: dev.id, pairing: true, pairingInfra: true, pairingInfraApply: true })).json()
    expect(made.pairing).toMatchObject({ infra: true, infraApply: true })
    expect((await info(made.pairing.code)).json()).toMatchObject({ runner: { kind: 'dev-machine' }, infra: { allowed: true, used: false, apply: true } })

    const task = await pair({ code: made.pairing.code })
    expect(task.statusCode).toBe(200)
    // The code still answers for the infra runner it allows.
    expect((await info(made.pairing.code)).json()).toMatchObject({ infra: { allowed: true, used: false } })
    const key = await sealingKey()
    const res = await pair({ code: made.pairing.code, role: 'infra', infra: { apply: true }, ssh: ssh(key.pub) })
    expect(res.statusCode, res.body).toBe(200)
    const p = res.json()
    expect(p.runner).toMatchObject({ name: 'build-02-infra', kind: 'infra', capabilities: ['infra', 'infra-ssh', 'infra-apply'], mode: 'unattended', maxConcurrent: 1 })
    expect(p.ssh).toMatchObject({ fingerprint: key.fp, status: 'confirmed', siteName: '10.20.0.0/24', siteCreated: true })
    const db = await testDb()
    const [row] = await db.select().from(runners).where(eq(runners.id, p.runner.id))
    // Not the task runner's owner (staff): they could otherwise change the infra runner.
    // No account type (1.116.3: it runs no AI); runners older than 1.116.3 still get one in what they parse.
    expect(row).toMatchObject({ ownerId: admin.id, createdBy: admin.id, accountType: null })
    expect(p.runner.accountType).toBe('api-key')
    expect((await authenticateRunner(db, `Bearer ${p.token}`))?.runner.id).toBe(p.runner.id)
    const [change] = await db.select().from(runnerChanges).where(and(eq(runnerChanges.runnerId, p.runner.id), eq(runnerChanges.action, 'created')))
    expect(change!.actorId).toBe(admin.id)

    // Used up: no second infra runner, no second task pairing, nothing to show.
    expect((await pair({ code: made.pairing.code, role: 'infra', ssh: ssh((await sealingKey()).pub) })).statusCode).toBe(401)
    expect((await pair({ code: made.pairing.code })).statusCode).toBe(401)
    expect((await info(made.pairing.code)).statusCode).toBe(401)
  })

  it('the infra runner may come first; without infra-apply asked it gets infra and infra-ssh only; names do not clash', async () => {
    await create(admin, { ...devRunner, name: 'build-02-infra' })
    const made = (await create(admin, { ...devRunner, ownerId: dev.id, pairing: true, pairingInfra: true })).json()
    const p = (await pair({ code: made.pairing.code, role: 'infra', ssh: ssh((await sealingKey()).pub) })).json()
    expect(p.runner).toMatchObject({ name: 'build-02-infra-2', capabilities: ['infra', 'infra-ssh'] })
    expect((await info(made.pairing.code)).json().infra.apply).toBe(false)
    expect((await info(made.pairing.code)).json()).toMatchObject({ infra: { allowed: true, used: true } })
    expect((await pair({ code: made.pairing.code })).statusCode).toBe(200)
  })

  it('refuses an infra runner the code does not allow, one without a key, and one whose maker is no longer an admin', async () => {
    const plain = (await create(admin, { ...devRunner, pairing: true })).json()
    expect((await pair({ code: plain.pairing.code, role: 'infra', ssh: ssh((await sealingKey()).pub) })).statusCode).toBe(401)
    const made = (await create(admin, { ...devRunner, name: 'b2', pairing: true, pairingInfra: true })).json()
    const noKey = await pair({ code: made.pairing.code, role: 'infra' })
    expect(noKey.statusCode).toBe(400)
    expect(noKey.json().reason).toBe('ssh_key_required')
    await (await testDb()).update(people).set({ isAdmin: false }).where(eq(people.id, admin.id))
    expect((await pair({ code: made.pairing.code, role: 'infra', ssh: ssh((await sealingKey()).pub) })).statusCode).toBe(401)
    expect(await (await testDb()).select().from(runners).where(eq(runners.kind, 'infra'))).toHaveLength(0)
  })

  it('only admins make codes that add an infra runner or name a site; the options need pairing and a real site', async () => {
    expect((await create(dev, { ...devRunner, pairing: true, pairingInfra: true })).statusCode).toBe(403)
    const mine = (await create(dev, { ...devRunner, pairing: true })).json()
    const url = `/runners/${mine.runner.id}/pairing`
    expect((await app.inject({ method: 'POST', url, headers: auth(dev), payload: { infra: true } })).statusCode).toBe(403)
    expect((await app.inject({ method: 'POST', url, headers: auth(admin), payload: { infra: true } })).json().pairing.infra).toBe(true)
    const infraOne = await create(admin, { ...infraRunner, pairing: true, pairingInfra: true })
    expect(infraOne.statusCode).toBe(400)
    expect(infraOne.json().reason).toBe('infra_runner_needs_no_companion')
    expect((await create(admin, { ...devRunner, pairingInfra: true })).json().reason).toBe('pairing_options_without_pairing')
    expect((await create(admin, { ...infraRunner, pairing: true, pairingSiteId: '00000000-0000-4000-8000-000000000000' })).statusCode).toBe(404)
  })

  it('infra-apply is the code\'s ceiling: asking for it with a code that does not allow it gives none (review M1)', async () => {
    const made = (await create(admin, { ...devRunner, ownerId: dev.id, pairing: true, pairingInfra: true })).json()
    expect(made.pairing.infraApply).toBeUndefined()
    const p = (await pair({ code: made.pairing.code, role: 'infra', infra: { apply: true }, ssh: ssh((await sealingKey()).pub) })).json()
    expect(p.runner.capabilities).toEqual(['infra', 'infra-ssh'])
    // The ceiling needs the infra runner, and an admin.
    expect((await create(admin, { ...devRunner, name: 'b3', pairing: true, pairingInfraApply: true })).json().reason).toBe('infra_apply_without_infra')
    const mine = (await create(dev, { ...devRunner, name: 'b4', pairing: true })).json()
    const url = `/runners/${mine.runner.id}/pairing`
    expect((await app.inject({ method: 'POST', url, headers: auth(dev), payload: { infra: true, infraApply: true } })).statusCode).toBe(403)
  })

  it('only an admin adds or removes the server operations abilities of a runner, even its owner (review M1)', async () => {
    const owned = (await create(admin, { ...infraRunner, ownerId: dev.id })).json()
    const url = `/runners/${owned.runner.id}`
    const add = await app.inject({ method: 'PATCH', url, headers: auth(dev), payload: { capabilities: ['infra', 'infra-ssh', 'infra-apply'] } })
    expect(add.statusCode).toBe(403)
    expect((await app.inject({ method: 'PATCH', url, headers: auth(dev), payload: { capabilities: ['infra'] } })).statusCode).toBe(403)
    // The owner still changes the rest, and the same abilities are no change.
    expect((await app.inject({ method: 'PATCH', url, headers: auth(dev), payload: { name: 'renamed', capabilities: ['infra-ssh', 'infra'] } })).statusCode).toBe(200)
    const ok = await app.inject({ method: 'PATCH', url, headers: auth(admin), payload: { capabilities: ['infra', 'infra-ssh', 'infra-apply'] } })
    expect(ok.statusCode, ok.body).toBe(200)
    expect(ok.json().capabilities).toEqual(['infra', 'infra-ssh', 'infra-apply'])
  })

  it('Pair again cancels the infra half of a code whose task half was used (review M2)', async () => {
    const made = (await create(admin, { ...devRunner, pairing: true, pairingInfra: true })).json()
    expect((await pair({ code: made.pairing.code })).statusCode).toBe(200)
    const again = await app.inject({ method: 'POST', url: `/runners/${made.runner.id}/pairing`, headers: auth(admin), payload: {} })
    expect(again.statusCode).toBe(200)
    expect((await info(made.pairing.code)).statusCode).toBe(401)
    expect((await pair({ code: made.pairing.code, role: 'infra', ssh: ssh((await sealingKey()).pub) })).statusCode).toBe(401)
    expect(await (await testDb()).select().from(runners).where(eq(runners.kind, 'infra'))).toHaveLength(0)
  })

  it('counts a wrong code at /runner-pairing/info as a failed attempt', async () => {
    for (let i = 0; i < 10; i++) expect((await info('ZZZZ-ZZZZ')).statusCode).toBe(401)
    expect((await info('ZZZZ-ZZZZ')).statusCode).toBe(429)
  })
})
