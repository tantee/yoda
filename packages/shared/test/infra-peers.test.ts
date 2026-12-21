import { describe, expect, it } from 'vitest'
import {
  PEER_INVITE_PREFIX,
  PeerMessage,
  PollPeersResult,
  SendPeerMessageInput,
  acceptMac,
  b64uEncode,
  decodePeerInvite,
  encodePeerInvite,
  introduceMac,
  refuseMac,
  joinMac,
  keyMatches,
  newPeerInvite,
  pairKey,
  runnerKeyFingerprint,
  sameMac,
  type WebKey,
} from '../src/index.js'

async function runnerKey() {
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as unknown as { publicKey: WebKey; privateKey: WebKey }
  const publicKey = b64uEncode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)))
  return { privateKey: pair.privateKey, publicKey, fingerprint: await runnerKeyFingerprint(publicKey) }
}

describe('the peer invite (1.116.0, design §4.3 a)', () => {
  it('encodes the inviter, an id and a secret, and reads them back; a typing error or a cut invite is refused', async () => {
    const a = await runnerKey()
    const i = newPeerInvite(a.fingerprint)
    const text = await encodePeerInvite(i)
    expect(text.startsWith(PEER_INVITE_PREFIX)).toBe(true)
    expect(text).toMatch(/^YODA-PEER-[A-Za-z0-9_-]{82}$/)
    const back = await decodePeerInvite(`  ${text}\n`)
    expect(back).toEqual({ inviter: a.fingerprint, inviteId: i.inviteId, secret: i.secret })
    // One character changed: the check catches it.
    const at = PEER_INVITE_PREFIX.length + 40
    const typo = text.slice(0, at) + (text[at] === 'A' ? 'B' : 'A') + text.slice(at + 1)
    await expect(decodePeerInvite(typo)).rejects.toThrow(/check/)
    await expect(decodePeerInvite(text.slice(0, -3))).rejects.toThrow(/cut/)
    await expect(decodePeerInvite('SHA256:abc')).rejects.toThrow(/starts with/)
    // Two invites never share an id or a secret.
    const j = newPeerInvite(a.fingerprint)
    expect(j.inviteId).not.toBe(i.inviteId)
    expect(j.secret).not.toEqual(i.secret)
  })

  it('MACs bind the invite, both keys and the peer list; only the holder of the secret makes them', async () => {
    const [a, b, c] = [await runnerKey(), await runnerKey(), await runnerKey()]
    const i = newPeerInvite(a.fingerprint)
    const join = await joinMac(i.secret, i.inviteId, a.fingerprint, b.fingerprint)
    expect(sameMac(join, await joinMac(i.secret, i.inviteId, a.fingerprint, b.fingerprint))).toBe(true)
    expect(sameMac(join, await joinMac(i.secret, i.inviteId, a.fingerprint, c.fingerprint))).toBe(false)
    expect(sameMac(join, await joinMac(crypto.getRandomValues(new Uint8Array(16)), i.inviteId, a.fingerprint, b.fingerprint))).toBe(false)
    const accept = await acceptMac(i.secret, i.inviteId, a.fingerprint, b.fingerprint, [c.fingerprint])
    // The order of the list does not matter; its content does.
    expect(sameMac(accept, await acceptMac(i.secret, i.inviteId, a.fingerprint, b.fingerprint, [c.fingerprint, c.fingerprint]))).toBe(true)
    expect(sameMac(accept, await acceptMac(i.secret, i.inviteId, a.fingerprint, b.fingerprint, []))).toBe(false)
    expect(sameMac(accept, join)).toBe(false)
  })

  it('an introduction is MACd with a key only the two runners derive', async () => {
    const [a, b, c, core] = [await runnerKey(), await runnerKey(), await runnerKey(), await runnerKey()]
    const ac = await pairKey(a.privateKey, c.publicKey)
    expect(await pairKey(c.privateKey, a.publicKey)).toEqual(ac)
    const at = '2026-12-22T00:00:00.000Z'
    const id = '0123456789abcdef'
    const mac = await introduceMac(ac, a.fingerprint, c.fingerprint, b.fingerprint, id, at)
    expect(sameMac(mac, await introduceMac(await pairKey(c.privateKey, a.publicKey), a.fingerprint, c.fingerprint, b.fingerprint, id, at))).toBe(true)
    // Someone with a key of its own (core) cannot make it.
    expect(sameMac(mac, await introduceMac(await pairKey(core.privateKey, c.publicKey), a.fingerprint, c.fingerprint, b.fingerprint, id, at))).toBe(false)
    // It is bound to the invite and the time (M1): neither can be changed on a copy.
    expect(sameMac(mac, await introduceMac(ac, a.fingerprint, c.fingerprint, b.fingerprint, 'fedcba9876543210', at))).toBe(false)
    expect(sameMac(mac, await introduceMac(ac, a.fingerprint, c.fingerprint, b.fingerprint, id, '2026-12-23T00:00:00.000Z'))).toBe(false)
    // A refusal is bound to its code (L3).
    const s = crypto.getRandomValues(new Uint8Array(16))
    expect(sameMac(await refuseMac(s, id, a.fingerprint, b.fingerprint, 'used'), await refuseMac(s, id, a.fingerprint, b.fingerprint, 'expired'))).toBe(false)
    expect(await keyMatches(a.publicKey, a.fingerprint)).toBe(true)
    expect(await keyMatches(core.publicKey, a.fingerprint)).toBe(false)
    expect(await keyMatches('nope', a.fingerprint)).toBe(false)
  })

  it('core relays only these shapes', async () => {
    const a = await runnerKey()
    const mac = 'A'.repeat(43)
    expect(SendPeerMessageInput.parse({ to: a.fingerprint, message: { kind: 'join', inviteId: '0123456789abcdef', mac } })).toBeTruthy()
    expect(() => PeerMessage.parse({ kind: 'join', inviteId: 'xyz', mac })).toThrow()
    expect(() => PeerMessage.parse({ kind: 'accept', inviteId: '0123456789abcdef', peers: ['SHA256:short'], mac })).toThrow()
    expect(() => PeerMessage.parse({ kind: 'refuse', inviteId: '0123456789abcdef', code: 'anything' })).toThrow()
    expect(() => PeerMessage.parse({ kind: 'add', fingerprint: a.fingerprint })).toThrow()
    expect(PollPeersResult.parse({ messages: [], site: null })).toEqual({ messages: [], site: null })
  })
})
