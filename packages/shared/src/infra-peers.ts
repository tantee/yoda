import { z } from 'zod'
import { b64Decode, b64Encode, b64uDecode, b64uEncode, runnerKeyFingerprint, type WebKey } from './infra-ssh.js'

/**
 * The peer invite (1.116.0, docs/design/2026-12-21-infra-easy-setup.md §4.3 a, E5): how a second (or later) runner of a
 * site comes to be trusted by the runners already there, without anyone typing a fingerprint.
 *
 * On a runner already in the site, `yoda-runner ssh invite` makes a one-time invite: its own key's fingerprint, an id and
 * a random 128-bit secret, made and kept on that machine, valid 30 minutes. The new runner (its installer, or
 * `yoda-runner ssh join`) sends core a join request with a MAC made from the secret; core relays it to the inviting
 * runner, which checks the MAC, adds the new key to its peers and answers with its own list of peers, MAC'd the same
 * way. The new runner trusts the inviter and that list. The inviter then introduces the new key to each of its other
 * peers, MAC'd with a key only the two runners can derive (X25519 between their own keys). Core relays every message
 * but never sees a secret or a private key, so it cannot forge a peer; it may only remove peers (a runner drops a peer
 * that is no longer a confirmed key of its site).
 */

export const PEER_INVITE_PREFIX = 'YODA-PEER-'
/** How long an invite may wait for its join request. */
export const PEER_INVITE_TTL_MINUTES = 30
/** Runners older than this do not know the peer messages. */
export const PEER_RUNNER_VERSION = '1.116.0'
/** A runner keeps at most this many peers (as `infra.sshPeers` did). */
export const PEERS_MAX = 20

export const RunnerFingerprint = z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/, 'a runner key fingerprint (SHA256:…)')
const InviteId = z.string().regex(/^[0-9a-f]{16}$/)
const Mac = z.string().regex(/^[A-Za-z0-9_-]{43}$/)

/** What an invite carries; the secret never leaves the two machines. */
export type PeerInvite = { inviter: string; inviteId: string; secret: Uint8Array }

const INVITE_VERSION = 1
const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')
const unhex = (s: string) => new Uint8Array((s.match(/../g) ?? []).map((x) => parseInt(x, 16)))
const utf8 = (text: string) => new TextEncoder().encode(text)

async function digest(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>))
}

/** A new invite for this runner's key: a random id and secret. */
export function newPeerInvite(inviter: string): PeerInvite {
  RunnerFingerprint.parse(inviter)
  return { inviter, inviteId: hex(crypto.getRandomValues(new Uint8Array(8))), secret: crypto.getRandomValues(new Uint8Array(16)) }
}

/** `YODA-PEER-…`: version, the inviter's fingerprint, the id, the secret and a short check against typing errors. */
export async function encodePeerInvite(i: PeerInvite): Promise<string> {
  const fp = b64Decode(`${i.inviter.slice('SHA256:'.length)}=`)
  if (fp.length !== 32 || i.secret.length !== 16) throw new Error('not a peer invite')
  const body = new Uint8Array([INVITE_VERSION, ...fp, ...unhex(i.inviteId), ...i.secret])
  const check = (await digest(body)).slice(0, 4)
  return `${PEER_INVITE_PREFIX}${b64uEncode(new Uint8Array([...body, ...check]))}`
}

/** Reads an invite; throws with a short reason on anything else (a typing error, another version). */
export async function decodePeerInvite(text: string): Promise<PeerInvite> {
  const t = text.trim()
  if (!t.startsWith(PEER_INVITE_PREFIX)) throw new Error(`a peer invite starts with ${PEER_INVITE_PREFIX}`)
  const rest = t.slice(PEER_INVITE_PREFIX.length)
  if (!/^[A-Za-z0-9_-]{82}$/.test(rest)) throw new Error('the peer invite is cut or has extra characters')
  const raw = b64uDecode(rest)
  if (raw.length !== 61) throw new Error('the peer invite is cut or has extra characters')
  const body = raw.slice(0, 57)
  const check = (await digest(body)).slice(0, 4)
  if (!check.every((b, n) => b === raw[57 + n])) throw new Error('the peer invite does not check out (a typing error?)')
  if (body[0] !== INVITE_VERSION) throw new Error('a peer invite of another version: upgrade this runner')
  return { inviter: `SHA256:${b64Encode(body.slice(1, 33)).replace(/=+$/, '')}`, inviteId: hex(body.slice(33, 41)), secret: body.slice(41, 57) }
}

async function hmac(key: Uint8Array, text: string): Promise<string> {
  const k = await crypto.subtle.importKey('raw', key as Uint8Array<ArrayBuffer>, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return b64uEncode(new Uint8Array(await crypto.subtle.sign('HMAC', k, utf8(text) as Uint8Array<ArrayBuffer>)))
}

/** Constant-time comparison of two MACs. */
export function sameMac(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let d = 0
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return d === 0
}

const sorted = (fps: readonly string[]) => [...new Set(fps)].sort().join(',')

/** The new runner's join request: it holds the invite's secret. */
export const joinMac = (secret: Uint8Array, inviteId: string, inviter: string, joiner: string) => hmac(secret, `yoda-peer|join|v1|${inviteId}|${inviter}|${joiner}`)

/** The inviter's answer: the new key was added, and these are the inviter's other peers. */
export const acceptMac = (secret: Uint8Array, inviteId: string, inviter: string, joiner: string, peers: readonly string[]) =>
  hmac(secret, `yoda-peer|accept|v1|${inviteId}|${inviter}|${joiner}|${sorted(peers)}`)

/**
 * The key two runners share without core (X25519 between their own keys, hashed with a label of its own: the sealing
 * keys are used here for a MAC only, never to open anything).
 */
export async function pairKey(ownPrivateKey: WebKey, otherPublicKey: string): Promise<Uint8Array> {
  const raw = b64uDecode(otherPublicKey)
  if (raw.length !== 32) throw new Error('not an X25519 public key')
  const pub = await crypto.subtle.importKey('raw', raw as Uint8Array<ArrayBuffer>, { name: 'X25519' }, false, [])
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'X25519', public: pub } as never, ownPrivateKey, 256))
  try {
    return await digest(new Uint8Array([...utf8('yoda-peer-pair-v1|'), ...shared]))
  } finally {
    shared.fill(0)
  }
}

/**
 * A refusal of a join request, MAC'd with the invite's secret where the inviter has it (security review of #234, L3):
 * the joiner drops its pending join only on a refusal that checks out; any other is logged and the join waits on.
 */
export const refuseMac = (secret: Uint8Array, inviteId: string, inviter: string, joiner: string, code: string) =>
  hmac(secret, `yoda-peer|refuse|v1|${inviteId}|${inviter}|${joiner}|${code}`)

/** How long an introduction is good for: the receiver takes each one once, within this time of its making. */
export const PEER_INTRODUCTION_TTL_HOURS = 24

/**
 * An introduction: peer `from` vouches for `joiner` to peer `to`. It names the invite the joiner used and when it was
 * made (security review of #234, M1), so a copy kept by core cannot be played again later: the receiver takes each
 * (from, invite) once, only within a day, and never for a key a person removed there.
 */
export const introduceMac = (key: Uint8Array, from: string, to: string, joiner: string, inviteId: string, issuedAt: string) =>
  hmac(key, `yoda-peer|introduce|v2|${from}|${to}|${joiner}|${inviteId}|${issuedAt}`)

/** That a public key is the one a fingerprint names. */
export const keyMatches = async (publicKey: string, fingerprint: string) => (await runnerKeyFingerprint(publicKey).catch(() => '')) === fingerprint

// ---------------------------------------------------------------------------------------------------------------
// What core relays (it checks shapes and the site; it cannot check a MAC)
// ---------------------------------------------------------------------------------------------------------------

export const PeerRefusal = z.enum(['unknown_invite', 'expired', 'used', 'bad_mac', 'full', 'self', 'not_in_site'])
export type PeerRefusal = z.infer<typeof PeerRefusal>

export const PeerMessage = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('join'), inviteId: InviteId, mac: Mac }),
  z.object({ kind: z.literal('accept'), inviteId: InviteId, peers: z.array(RunnerFingerprint).max(PEERS_MAX), mac: Mac }),
  z.object({ kind: z.literal('refuse'), inviteId: InviteId, code: PeerRefusal, mac: Mac.optional() }),
  z.object({ kind: z.literal('introduce'), joiner: RunnerFingerprint, inviteId: InviteId, issuedAt: z.string().datetime(), mac: Mac }),
])
export type PeerMessage = z.infer<typeof PeerMessage>

/** `infra_ssh_peer_send`: a message to another runner key of the same site. */
export const SendPeerMessageInput = z.object({ to: RunnerFingerprint, message: PeerMessage })
export type SendPeerMessageInput = z.infer<typeof SendPeerMessageInput>

/** `infra_ssh_peer_poll`: this runner's peers now (shown on the Vault page), and what waits for it. */
export const PollPeersInput = z.object({ peers: z.array(RunnerFingerprint).max(PEERS_MAX) })
export type PollPeersInput = z.infer<typeof PollPeersInput>

export const SitePeerKey = z.object({ fingerprint: RunnerFingerprint, publicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/), runnerName: z.string() })
export type SitePeerKey = z.infer<typeof SitePeerKey>

export const PollPeersResult = z.object({
  messages: z.array(z.object({ id: z.string().uuid(), from: RunnerFingerprint, fromPublicKey: z.string(), message: PeerMessage })),
  /** The other confirmed runner keys of this runner's site; null when its own key is not confirmed in a site. */
  site: z.array(SitePeerKey).nullable(),
})
export type PollPeersResult = z.infer<typeof PollPeersResult>
