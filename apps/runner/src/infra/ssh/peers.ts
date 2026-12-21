import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  PEER_INVITE_TTL_MINUTES,
  PEERS_MAX,
  RunnerFingerprint,
  acceptMac,
  b64uDecode,
  b64uEncode,
  decodePeerInvite,
  encodePeerInvite,
  introduceMac,
  joinMac,
  keyMatches,
  newPeerInvite,
  pairKey,
  sameMac,
  type PeerMessage,
  type PeerRefusal,
  type PollPeersResult,
} from '@yoda/shared'
import { McpToolError, type CoreClient } from '../../core.js'
import type { RunnerKey } from './keys.js'

/**
 * This runner's peers (1.116.0, the peer invite, design §4.3 a): the other runner keys of its site it seals generated
 * keys and re-seals to, besides its own. They live in a 0600 file next to the sealing key, `infra-ssh-<instance>.peers.json`,
 * with the invites this runner made and the invites it was given to join with (both hold secrets). A peer is added only
 * through something core cannot forge: an invite's MAC, an introduction MAC'd by a peer, or a person on this machine
 * (`yoda-runner ssh peers add`). Core can only make a runner drop a peer (one that is no longer a confirmed key of the
 * site), never add one. `infra.sshPeers` in the config is read once, into the file.
 */

export type PeerVia = 'invite' | 'invite_list' | 'introduced' | 'config' | 'hand'
export type Peer = { fingerprint: string; addedAt: string; via: PeerVia; by?: string }
type Invite = { id: string; secret: string; expiresAt: string; usedBy?: string }
type Join = { inviter: string; inviteId: string; secret: string; expiresAt: string; sentAt?: string }
export type PeerFile = { version: 1; peers: Peer[]; invites: Invite[]; joins: Join[] }

const empty = (): PeerFile => ({ version: 1, peers: [], invites: [], joins: [] })
const RESEND_MS = 5 * 60_000
/** A join waits a little longer than the invite, for an inviter that answers late. */
const JOIN_GRACE_MS = 10 * 60_000
const OPEN_INVITES_MAX = 5

export const peersPath = (keyFile: string, instance: string) => join(dirname(keyFile), `infra-ssh-${instance}.peers.json`)

function readPeerFile(path: string): PeerFile {
  if (!existsSync(path)) return empty()
  const raw = JSON.parse(readFileSync(path, 'utf8')) as PeerFile
  if (raw.version !== 1 || !Array.isArray(raw.peers) || !Array.isArray(raw.invites) || !Array.isArray(raw.joins)) throw new Error(`${path} is not a Yoda peers file`)
  // Anything that is not a fingerprint is left out (a hand edit gone wrong never widens anything).
  raw.peers = raw.peers.filter((p) => RunnerFingerprint.safeParse(p.fingerprint).success).slice(0, PEERS_MAX)
  return raw
}

function writePeerFile(path: string, f: PeerFile): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, `${JSON.stringify(f, null, 2)}\n`, { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
}

/** Read, change and write the file under a lock (the service and `yoda-runner ssh …` both write it). */
export async function withPeerFile<T>(path: string, fn: (f: PeerFile) => Promise<T> | T, sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<T> {
  const lock = `${path}.lock`
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  for (let i = 0; ; i++) {
    try {
      closeSync(openSync(lock, 'wx', 0o600))
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      // A lock left by a process that died.
      const st = statSync(lock, { throwIfNoEntry: false })
      if (st && Date.now() - st.mtimeMs > 120_000) unlinkSync(lock)
      else if (i >= 100) throw new Error(`${lock} is held by another yoda-runner; try again`)
      else await sleep(100)
    }
  }
  try {
    const f = readPeerFile(path)
    const out = await fn(f)
    writePeerFile(path, f)
    return out
  } finally {
    try {
      unlinkSync(lock)
    } catch {
      // gone already
    }
  }
}

export const peerList = (path: string): string[] => readPeerFile(path).peers.map((p) => p.fingerprint)

/**
 * At start: the peers to seal to. The first time, `infra.sshPeers` from the config moves into the file (once); later,
 * config entries the file does not hold are named in the log and not used.
 */
export async function loadPeers(path: string, configPeers: readonly string[], log: (l: string) => void): Promise<string[]> {
  if (!existsSync(path)) {
    await withPeerFile(path, (f) => {
      const at = new Date().toISOString()
      f.peers = [...new Set(configPeers)].slice(0, PEERS_MAX).map((fingerprint) => ({ fingerprint, addedAt: at, via: 'config' as const }))
    })
    if (configPeers.length) log(`yoda-runner: ssh peers: moved infra.sshPeers (${configPeers.length}) into ${path}; take them out of the config (yoda-runner ssh peers lists them)`)
  }
  const list = peerList(path)
  const ignored = configPeers.filter((p) => !list.includes(p))
  if (ignored.length) log(`yoda-runner: ssh peers: infra.sshPeers is read only once; ${ignored.join(', ')} is not in ${path} and is not used (yoda-runner ssh peers add, or an invite)`)
  return list
}

/** `yoda-runner ssh invite`: a one-time invite for a new runner of this site, valid 30 minutes. */
export async function makeInvite(path: string, key: Pick<RunnerKey, 'fingerprint'>, now = Date.now()): Promise<{ invite: string; expiresAt: string }> {
  const i = newPeerInvite(key.fingerprint)
  const expiresAt = new Date(now + PEER_INVITE_TTL_MINUTES * 60_000).toISOString()
  await withPeerFile(path, (f) => {
    f.invites = f.invites.filter((x) => Date.parse(x.expiresAt) > now && !x.usedBy)
    if (f.invites.length >= OPEN_INVITES_MAX) throw new Error(`${OPEN_INVITES_MAX} invites are open already; wait for them to be used or to expire (30 minutes)`)
    f.invites.push({ id: i.inviteId, secret: b64uEncode(i.secret), expiresAt })
  })
  return { invite: await encodePeerInvite(i), expiresAt }
}

/** `yoda-runner ssh join`: keep an invite; the runner sends the join request at its next SSH check. */
export async function addJoin(path: string, key: Pick<RunnerKey, 'fingerprint'>, text: string, now = Date.now()): Promise<{ inviter: string }> {
  const i = await decodePeerInvite(text)
  if (i.inviter === key.fingerprint) throw new Error('this invite was made on this runner: paste it on the new runner')
  await withPeerFile(path, (f) => {
    f.joins = f.joins.filter((j) => Date.parse(j.expiresAt) > now && j.inviteId !== i.inviteId)
    f.joins.push({ inviter: i.inviter, inviteId: i.inviteId, secret: b64uEncode(i.secret), expiresAt: new Date(now + PEER_INVITE_TTL_MINUTES * 60_000 + JOIN_GRACE_MS).toISOString() })
  })
  return { inviter: i.inviter }
}

/** `yoda-runner ssh peers add|remove`: a person on this machine (the hand-kept path). */
export async function editPeers(path: string, op: 'add' | 'remove', fingerprint: string, own: string): Promise<boolean> {
  RunnerFingerprint.parse(fingerprint)
  if (fingerprint === own) throw new Error("that is this runner's own key")
  return withPeerFile(path, (f) => {
    const has = f.peers.some((p) => p.fingerprint === fingerprint)
    if (op === 'add') {
      if (has) return false
      if (f.peers.length >= PEERS_MAX) throw new Error(`a runner keeps at most ${PEERS_MAX} peers`)
      f.peers.push({ fingerprint, addedAt: new Date().toISOString(), via: 'hand' })
      return true
    }
    f.peers = f.peers.filter((p) => p.fingerprint !== fingerprint)
    return has
  })
}

export const readPeers = (path: string): PeerFile => {
  const f = readPeerFile(path)
  // Secrets stay in the file.
  return { ...f, invites: f.invites.map((i) => ({ ...i, secret: '…' })), joins: f.joins.map((j) => ({ ...j, secret: '…' })) }
}

export type PeerDeps = {
  core: Pick<CoreClient, 'infraSshPeerPoll' | 'infraSshPeerSend'>
  key: RunnerKey
  path: string
  log: (l: string) => void
  now?: () => number
}

/**
 * One round of the peer invite, in the infra loop: report the peers and take the messages core holds for this runner;
 * answer join requests for this runner's invites, take answers to its own joins and introductions from its peers;
 * drop peers that left the site; send the join requests still waiting. Returns the peers now.
 */
export async function peerOnce(d: PeerDeps): Promise<string[]> {
  const now = d.now ?? Date.now
  const own = d.key.fingerprint
  return withPeerFile(d.path, async (f) => {
    const at = () => new Date(now()).toISOString()
    const has = (fp: string) => f.peers.some((p) => p.fingerprint === fp)
    const add = (fingerprint: string, via: PeerVia, by?: string) => {
      if (fingerprint === own || has(fingerprint) || f.peers.length >= PEERS_MAX) return false
      f.peers.push({ fingerprint, addedAt: at(), via, ...(by ? { by } : {}) })
      return true
    }
    const r: PollPeersResult = await d.core.infraSshPeerPoll({ peers: f.peers.map((p) => p.fingerprint) })
    const site = r.site ? new Map(r.site.map((k) => [k.fingerprint, k])) : null
    const send = async (to: string, message: PeerMessage) => {
      try {
        await d.core.infraSshPeerSend({ to, message })
        return true
      } catch (e) {
        d.log(`yoda-runner: ssh peers: could not send a ${message.kind} to ${to} (${e instanceof McpToolError ? e.message : String(e)})`)
        return false
      }
    }
    const refuse = (to: string, inviteId: string, code: PeerRefusal) => {
      d.log(`yoda-runner: ssh peers: refused the join request of ${to} (${code})`)
      return send(to, { kind: 'refuse', inviteId, code })
    }

    for (const m of r.messages) {
      const msg = m.message
      if (msg.kind === 'join') {
        const inv = f.invites.find((i) => i.id === msg.inviteId)
        if (!inv) {
          await refuse(m.from, msg.inviteId, 'unknown_invite')
          continue
        }
        const secret = b64uDecode(inv.secret)
        if (inv.usedBy && inv.usedBy === m.from && has(m.from)) {
          // The same runner asked again (it missed the answer): answer again.
          const peers = f.peers.map((p) => p.fingerprint).filter((fp) => fp !== m.from)
          await send(m.from, { kind: 'accept', inviteId: inv.id, peers, mac: await acceptMac(secret, inv.id, own, m.from, peers) })
          continue
        }
        if (inv.usedBy) {
          await refuse(m.from, inv.id, 'used')
          continue
        }
        if (Date.parse(inv.expiresAt) <= now()) {
          await refuse(m.from, inv.id, 'expired')
          continue
        }
        if (!sameMac(msg.mac, await joinMac(secret, inv.id, own, m.from))) {
          // One try per invite: a wrong MAC burns it.
          inv.usedBy = '!bad_mac'
          await refuse(m.from, inv.id, 'bad_mac')
          continue
        }
        if (!has(m.from) && f.peers.length >= PEERS_MAX) {
          await refuse(m.from, inv.id, 'full')
          continue
        }
        const others = f.peers.map((p) => p.fingerprint)
        add(m.from, 'invite')
        inv.usedBy = m.from
        d.log(`yoda-runner: ssh peers: added ${m.from} with this runner's invite; it now seals to it`)
        await send(m.from, { kind: 'accept', inviteId: inv.id, peers: others, mac: await acceptMac(secret, inv.id, own, m.from, others) })
        // Introduce it to this runner's other peers, with a key only the two of us derive.
        for (const p of others) {
          const k = site?.get(p)
          if (!k || !(await keyMatches(k.publicKey, p))) continue
          await send(p, { kind: 'introduce', joiner: m.from, mac: await introduceMac(await pairKey(d.key.privateKey, k.publicKey), own, p, m.from) })
        }
      } else if (msg.kind === 'accept') {
        const j = f.joins.find((x) => x.inviter === m.from && x.inviteId === msg.inviteId)
        if (!j) continue
        if (!sameMac(msg.mac, await acceptMac(b64uDecode(j.secret), j.inviteId, m.from, own, msg.peers))) {
          d.log(`yoda-runner: ssh peers: an answer from ${m.from} did not check out; ignored`)
          continue
        }
        add(m.from, 'invite')
        const listed = msg.peers.filter((fp) => fp !== own && (!site || site.has(fp)))
        for (const fp of listed) add(fp, 'invite_list', m.from)
        f.joins = f.joins.filter((x) => x !== j)
        d.log(`yoda-runner: ssh peers: joined ${m.from}'s site peers (${1 + listed.length}); it seals to them now`)
      } else if (msg.kind === 'refuse') {
        const j = f.joins.find((x) => x.inviter === m.from && x.inviteId === msg.inviteId)
        if (!j) continue
        f.joins = f.joins.filter((x) => x !== j)
        d.log(`yoda-runner: ssh peers: ${m.from} refused the invite (${msg.code}); make a new invite there (yoda-runner ssh invite)`)
      } else if (msg.kind === 'introduce') {
        if (!has(m.from) || !(await keyMatches(m.fromPublicKey, m.from))) continue
        if (site && !site.has(msg.joiner)) continue
        if (!sameMac(msg.mac, await introduceMac(await pairKey(d.key.privateKey, m.fromPublicKey), m.from, own, msg.joiner))) {
          d.log(`yoda-runner: ssh peers: an introduction from ${m.from} did not check out; ignored`)
          continue
        }
        if (add(msg.joiner, 'introduced', m.from)) d.log(`yoda-runner: ssh peers: added ${msg.joiner}, introduced by ${m.from}`)
      }
    }

    // A key that is no longer confirmed in this runner's site is dropped (core may only narrow).
    if (site) {
      const gone = f.peers.filter((p) => !site.has(p.fingerprint))
      if (gone.length) {
        f.peers = f.peers.filter((p) => site.has(p.fingerprint))
        d.log(`yoda-runner: ssh peers: dropped ${gone.map((p) => p.fingerprint).join(', ')}: no longer a runner of this site`)
      }
    }

    // Join requests still to send (again after a while, when no answer came).
    for (const j of [...f.joins]) {
      if (Date.parse(j.expiresAt) <= now()) {
        f.joins = f.joins.filter((x) => x !== j)
        d.log(`yoda-runner: ssh peers: the invite of ${j.inviter} got no answer in time; make a new one there (yoda-runner ssh invite)`)
        continue
      }
      if (j.sentAt && now() - Date.parse(j.sentAt) < RESEND_MS) continue
      if (site && !site.has(j.inviter)) {
        if (!j.sentAt) d.log(`yoda-runner: ssh peers: the inviter ${j.inviter} is not a confirmed runner of this runner's site; pair this runner with a code for that site`)
        j.sentAt = at()
        continue
      }
      if (await send(j.inviter, { kind: 'join', inviteId: j.inviteId, mac: await joinMac(b64uDecode(j.secret), j.inviteId, j.inviter, own) })) {
        if (!j.sentAt) d.log(`yoda-runner: ssh peers: asked ${j.inviter} to join its site's peers`)
      }
      j.sentAt = at()
    }
    f.invites = f.invites.filter((i) => Date.parse(i.expiresAt) > now() - 86_400_000)
    return f.peers.map((p) => p.fingerprint)
  })
}
