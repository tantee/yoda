import { b64uEncode, runnerKeyFingerprint, type Me, type PeerMessage, type WebKey } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import { beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { infraOpsAudit, infraPeerMessages, people, runners } from '../src/db/schema.js'
import { pollPeers, sendPeerMessage } from '../src/infra/ssh/peers.js'
import { confirmRunnerKey, createSite, listRunnerKeys, registerRunnerKey } from '../src/infra/ssh/vault.js'
import type { RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { runWork } from '../src/work/context.js'
import { resetDb, testDb, testDeps } from './helpers.js'

/** The peer invite's relay in core (1.116.0, design §4.3 a): shapes and sites only; core cannot make a MAC. */

let deps: AppDeps
let admin: Me

type TestRunner = RunnerCtx & { fp: string; pub: string }

async function runner(name: string, siteId: string | null): Promise<TestRunner> {
  const { hash, prefix } = newRunnerToken()
  const [r] = await deps.db
    .insert(runners)
    .values({ name, kind: 'infra', ownerId: admin.id, accountType: 'api-key', capabilities: ['infra', 'infra-ssh'], mode: 'unattended', maxConcurrent: 1, tokenHash: hash, tokenPrefix: prefix, createdBy: admin.id, version: '1.116.0', lastSeenAt: new Date() })
    .returning()
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as unknown as { publicKey: WebKey }
  const pub = b64uEncode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)))
  const fp = await runnerKeyFingerprint(pub)
  const t: TestRunner = { runner: r!, owner: admin, fp, pub }
  await registerRunnerKey(deps, t, pub)
  if (siteId) await runWork(deps, { id: admin.id, kind: 'person' }, (ctx) => confirmRunnerKey(ctx, t.runner.id, { siteId, fingerprint: fp }))
  return t
}

const mac = 'A'.repeat(43)
const join: PeerMessage = { kind: 'join', inviteId: '0123456789abcdef', mac }
const as = <T>(fn: Parameters<typeof runWork<T>>[2]) => runWork(deps, { id: admin.id, kind: 'person' }, fn)

beforeEach(async () => {
  await resetDb(await testDb())
  deps = await testDeps()
  const [p] = await deps.db.insert(people).values({ keycloakSub: 'sub-admin', username: 'admin', displayName: 'admin', lastSeenStaff: true, isAdmin: true }).returning()
  admin = meFromPerson(p!)
})

describe('peer messages relayed by core (1.116.0)', () => {
  it('passes a message to a confirmed key of the same site, once, with the sender key; lists the site', async () => {
    const siteId = await as((ctx) => createSite(ctx, { name: 'DC-A', note: '', fromAddresses: ['10.20.0.15'] }))
    const [a, b, c] = [await runner('infra-a', siteId), await runner('infra-b', siteId), await runner('infra-c', siteId)]
    await sendPeerMessage(deps, b, { to: a.fp, message: join })
    const r = await pollPeers(deps, a, { peers: [c.fp] })
    expect(r.messages).toEqual([{ id: expect.any(String), from: b.fp, fromPublicKey: b.pub, message: join }])
    expect(r.site!.map((k) => k.runnerName)).toEqual(['infra-b', 'infra-c'])
    expect(r.site!.find((k) => k.fingerprint === c.fp)?.publicKey).toBe(c.pub)
    // Once.
    expect((await pollPeers(deps, a, { peers: [c.fp] })).messages).toEqual([])
    // Audited with codes and fingerprints only.
    const [row] = await deps.db.select().from(infraOpsAudit).where(eq(infraOpsAudit.action, 'infra.peer.join_requested'))
    expect(row!.payload).toMatchObject({ from: b.fp, to: a.fp })
    expect(JSON.stringify(row!.payload)).not.toContain(mac)
    // What A reported shows on the Vault page: it trusts C, not B yet.
    const keys = await listRunnerKeys(deps.db)
    expect(keys.find((k) => k.runnerId === a.runner.id)?.peers).toMatchObject({ count: 1, missing: ['infra-b'] })
    expect(keys.find((k) => k.runnerId === b.runner.id)?.peers).toBeNull()
  })

  it('refuses another site, a pending key, itself, an unknown key, and a flood; a revoked runner is left out', async () => {
    const siteId = await as((ctx) => createSite(ctx, { name: 'DC-A', note: '', fromAddresses: ['10.20.0.15'] }))
    const other = await as((ctx) => createSite(ctx, { name: 'DC-B', note: '', fromAddresses: ['10.30.0.15'] }))
    const [a, b, x, p] = [await runner('infra-a', siteId), await runner('infra-b', siteId), await runner('infra-x', other), await runner('infra-p', null)]
    const reason = (e: unknown) => (e as { body: { reason: string } }).body.reason
    await expect(sendPeerMessage(deps, x, { to: a.fp, message: join })).rejects.toSatisfy((e) => reason(e) === 'peer_not_in_site')
    await expect(sendPeerMessage(deps, a, { to: x.fp, message: join })).rejects.toSatisfy((e) => reason(e) === 'peer_not_in_site')
    await expect(sendPeerMessage(deps, p, { to: a.fp, message: join })).rejects.toSatisfy((e) => reason(e) === 'key_not_confirmed')
    await expect(sendPeerMessage(deps, a, { to: a.fp, message: join })).rejects.toSatisfy((e) => reason(e) === 'self')
    expect(await pollPeers(deps, p, { peers: [] })).toEqual({ messages: [], site: null })
    for (let i = 0; i < 50; i++) await sendPeerMessage(deps, b, { to: a.fp, message: join })
    await expect(sendPeerMessage(deps, b, { to: a.fp, message: join })).rejects.toSatisfy((e) => reason(e) === 'too_many')
    // B is revoked: its waiting messages are not handed over, and it is no longer in the site list.
    await deps.db.update(runners).set({ revokedAt: new Date() }).where(eq(runners.id, b.runner.id))
    expect(await pollPeers(deps, a, { peers: [b.fp] })).toEqual({ messages: [], site: [] })
    expect(await deps.db.select().from(infraPeerMessages)).toEqual([])
  })
})
