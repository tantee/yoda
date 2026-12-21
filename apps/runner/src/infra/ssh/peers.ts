import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  PEER_INTRODUCTION_TTL_HOURS,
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
  refuseMac,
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
 *
 * Security review of #234: a peer that was removed (by hand, or because it left the site) is remembered (`removed`), and
 * neither an introduction nor an inviter's list brings it back; only a person (`peers add`) or a new invite does (M1).
 * Introductions are taken once each (`seen`) and only within a day of their making. The service reads the file on
 * every SSH check, so a removal by hand applies at once, whatever core does (M2), and it never holds the file's lock
 * while it talks to core.
 */

export type PeerVia = 'invite' | 'invite_list' | 'introduced' | 'config' | 'hand'
export type Peer = { fingerprint: string; addedAt: string; via: PeerVia; by?: string }
type Invite = { id: string; secret: string; expiresAt: string; usedBy?: string }
type Join = { inviter: string; inviteId: string; secret: string; expiresAt: string; sentAt?: string; madeAt?: string }
/** A peer that was taken out here: not added again by an introduction or a list (M1). */
type Removed = { fingerprint: string; removedAt: string; why: 'hand' | 'left_site' }
/** An introduction this runner (an inviter) still has to send: retried until it goes (N1). */
type Intro = { to: string; joiner: string; inviteId: string; issuedAt: string }
/** An introduction this runner took (or turned down): each is taken once (M1). */
type Seen = { from: string; inviteId: string; joiner: string; at: string }
export type PeerFile = { version: 1; peers: Peer[]; invites: Invite[]; joins: Join[]; removed: Removed[]; intros: Intro[]; seen: Seen[] }

const empty = (): PeerFile => ({ version: 1, peers: [], invites: [], joins: [], removed: [], intros: [], seen: [] })
const REMOVED_MAX = 500
const DAY_MS = 86_400_000
const INTRO_TTL_MS = PEER_INTRODUCTION_TTL_HOURS * 3_600_000
/** An introduction made a little in the future (clocks apart) is still taken. */
const CLOCK_SKEW_MS = 10 * 60_000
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
  // Written by an earlier 1.116.0 build without these.
  raw.removed = Array.isArray(raw.removed) ? raw.removed : []
  raw.intros = Array.isArray(raw.intros) ? raw.intros : []
  raw.seen = Array.isArray(raw.seen) ? raw.seen : []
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
      // Nobody holds it across a network call, so two minutes means the holder is gone.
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

/** Remember that a peer was taken out (a later removal replaces an earlier one). */
function tombstone(f: PeerFile, fingerprint: string, why: Removed['why'], at: string): void {
  f.removed = [...f.removed.filter((r) => r.fingerprint !== fingerprint), { fingerprint, removedAt: at, why }].slice(-REMOVED_MAX)
}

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
    f.joins.push({
      inviter: i.inviter,
      inviteId: i.inviteId,
      secret: b64uEncode(i.secret),
      expiresAt: new Date(now + PEER_INVITE_TTL_MINUTES * 60_000 + JOIN_GRACE_MS).toISOString(),
      madeAt: new Date(now).toISOString(),
    })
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
      // A person adds it: it is no longer one this runner turned away.
      f.removed = f.removed.filter((r) => r.fingerprint !== fingerprint)
      if (has) return false
      if (f.peers.length >= PEERS_MAX) throw new Error(`a runner keeps at most ${PEERS_MAX} peers`)
      f.peers.push({ fingerprint, addedAt: new Date().toISOString(), via: 'hand' })
      return true
    }
    f.peers = f.peers.filter((p) => p.fingerprint !== fingerprint)
    // Remembered even when it was not a peer: no introduction or list brings it in later (M1).
    tombstone(f, fingerprint, 'hand', new Date().toISOString())
    f.intros = f.intros.filter((i) => i.to !== fingerprint && i.joiner !== fingerprint)
    return has
  })
}

export const readPeers = (path: string): PeerFile => {
  const f = readPeerFile(path)
  // Secrets stay in the file.
  return { ...f, invites: f.invites.map((i) => ({ ...i, secret: '…' })), joins: f.joins.map((j) => ({ ...j, secret: '…' })) }
}

/** Polled messages not yet taken, per peers file (re-review of #234, R2). */
const carried = new Map<string, PollPeersResult['messages']>()
const CARRY_MAX = 200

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
 * drop peers that left the site; send the join requests and introductions still waiting. Returns the peers now.
 *
 * Three steps, so that the file's lock is never held while core is asked (M2): the poll (no lock), the changes to the
 * file worked out under the lock (no network), then the sends (no lock), and what was sent noted under the lock.
 */
export async function peerOnce(d: PeerDeps): Promise<string[]> {
  const now = d.now ?? Date.now
  const own = d.key.fingerprint
  const at = () => new Date(now()).toISOString()
  const r: PollPeersResult = await d.core.infraSshPeerPoll({ peers: peerList(d.path) })
  // Messages polled in a round whose file step did not happen (the lock was busy): core has handed them over already,
  // so they are kept here and taken first in the next round (re-review of #234, R2).
  const messages = [...(carried.get(d.path) ?? []), ...r.messages]
  carried.delete(d.path)
  const site = r.site ? new Map(r.site.map((k) => [k.fingerprint, k])) : null
  type Out = { to: string; message: PeerMessage; sentLog?: string; intro?: Intro }
  const out: Out[] = []

  await withPeerFile(d.path, async (f) => {
    const has = (fp: string) => f.peers.some((p) => p.fingerprint === fp)
    const removed = (fp: string) => f.removed.find((x) => x.fingerprint === fp)
    /**
     * `vouchedAt`: when the peer that names the key vouched for it (an introduction's signed time; for an inviter's
     * list, when this runner's own join began).
     */
    const add = (fingerprint: string, via: PeerVia, by?: string, vouchedAt?: number) => {
      if (fingerprint === own || has(fingerprint) || f.peers.length >= PEERS_MAX) return false
      // Through an invite a person on this machine (or on the inviter's) made: a removal here is lifted. A list or an
      // introduction never brings back a key a person took out here (M1). A key dropped because it left the site is
      // taken again from a peer that vouched for it after the drop (re-review of #234, R1: it was confirmed in the site
      // again and joined that peer with a new invite).
      const gone = removed(fingerprint)
      if (via === 'invite') f.removed = f.removed.filter((x) => x.fingerprint !== fingerprint)
      else if (gone && gone.why === 'left_site' && vouchedAt !== undefined && vouchedAt > Date.parse(gone.removedAt)) {
        f.removed = f.removed.filter((x) => x.fingerprint !== fingerprint)
        d.log(`yoda-runner: ssh peers: ${fingerprint} left the site on ${gone.removedAt}; ${by} vouched for it again after that`)
      } else if (gone) {
        d.log(
          `yoda-runner: ssh peers: ${fingerprint} was ${gone.why === 'hand' ? 'removed here by hand' : 'dropped as no longer in the site'} on ${gone.removedAt}; not added again${by ? ` (named by ${by})` : ''}: yoda-runner ssh peers add, or an invite made on this runner, if it should be`,
        )
        return false
      }
      f.peers.push({ fingerprint, addedAt: at(), via, ...(by ? { by } : {}) })
      return true
    }
    const refuse = async (to: string, inviteId: string, code: PeerRefusal, secret?: Uint8Array) => {
      d.log(`yoda-runner: ssh peers: refused the join request of ${to} (${code})`)
      out.push({ to, message: { kind: 'refuse', inviteId, code, ...(secret ? { mac: await refuseMac(secret, inviteId, own, to, code) } : {}) } })
    }

    for (const m of messages) {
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
          out.push({ to: m.from, message: { kind: 'accept', inviteId: inv.id, peers, mac: await acceptMac(secret, inv.id, own, m.from, peers) } })
          continue
        }
        if (inv.usedBy) {
          await refuse(m.from, inv.id, 'used', secret)
          continue
        }
        if (Date.parse(inv.expiresAt) <= now()) {
          await refuse(m.from, inv.id, 'expired', secret)
          continue
        }
        if (!sameMac(msg.mac, await joinMac(secret, inv.id, own, m.from))) {
          // One try per invite: a wrong MAC burns it.
          inv.usedBy = '!bad_mac'
          await refuse(m.from, inv.id, 'bad_mac', secret)
          continue
        }
        // The joiner must be a confirmed runner of this runner's own site, whatever core relays (L2).
        if (site && !site.has(m.from)) {
          // The secret reached a runner of another site: the invite is spent.
          inv.usedBy = '!not_in_site'
          await refuse(m.from, inv.id, 'not_in_site', secret)
          continue
        }
        const already = has(m.from)
        if (!already && f.peers.length >= PEERS_MAX) {
          await refuse(m.from, inv.id, 'full', secret)
          continue
        }
        const others = f.peers.map((p) => p.fingerprint).filter((fp) => fp !== m.from)
        add(m.from, 'invite')
        inv.usedBy = m.from
        out.push({ to: m.from, message: { kind: 'accept', inviteId: inv.id, peers: others, mac: await acceptMac(secret, inv.id, own, m.from, others) } })
        if (already) {
          // A peer already (L2): it gets this runner's list again; nothing new to introduce.
          d.log(`yoda-runner: ssh peers: ${m.from} joined with this runner's invite and was a peer already; it was sent the peers again`)
          continue
        }
        d.log(`yoda-runner: ssh peers: added ${m.from} with this runner's invite; it now seals to it`)
        // Introduce it to this runner's other peers, sent below and again until it goes (N1).
        const issuedAt = at()
        for (const p of others) f.intros.push({ to: p, joiner: m.from, inviteId: inv.id, issuedAt })
      } else if (msg.kind === 'accept') {
        const j = f.joins.find((x) => x.inviter === m.from && x.inviteId === msg.inviteId)
        if (!j) continue
        if (!sameMac(msg.mac, await acceptMac(b64uDecode(j.secret), j.inviteId, m.from, own, msg.peers))) {
          d.log(`yoda-runner: ssh peers: an answer from ${m.from} did not check out; ignored`)
          continue
        }
        add(m.from, 'invite')
        const listed = msg.peers.filter((fp) => fp !== own && (!site || site.has(fp)))
        // The list answers this runner's own join: the inviter vouched for it after the join began.
        const began = j.madeAt ? Date.parse(j.madeAt) : Date.parse(j.expiresAt) - PEER_INVITE_TTL_MINUTES * 60_000 - JOIN_GRACE_MS
        const added = listed.filter((fp) => add(fp, 'invite_list', m.from, began))
        f.joins = f.joins.filter((x) => x !== j)
        d.log(`yoda-runner: ssh peers: joined ${m.from}'s site peers (${1 + added.length}); it seals to them now`)
      } else if (msg.kind === 'refuse') {
        const j = f.joins.find((x) => x.inviter === m.from && x.inviteId === msg.inviteId)
        if (!j) continue
        // Only a refusal the inviter MAC'd ends the join (L3); any other may come from core and is only noted.
        if (!msg.mac || !sameMac(msg.mac, await refuseMac(b64uDecode(j.secret), j.inviteId, m.from, own, msg.code))) {
          d.log(`yoda-runner: ssh peers: a refusal of the invite of ${m.from} (${msg.code}) did not check out (core may have made it); still asking until the invite runs out`)
          continue
        }
        f.joins = f.joins.filter((x) => x !== j)
        d.log(`yoda-runner: ssh peers: ${m.from} refused the invite (${msg.code}); make a new invite there (yoda-runner ssh invite)`)
      } else if (msg.kind === 'introduce') {
        if (!has(m.from) || !(await keyMatches(m.fromPublicKey, m.from))) continue
        if (site && !site.has(msg.joiner)) continue
        if (!sameMac(msg.mac, await introduceMac(await pairKey(d.key.privateKey, m.fromPublicKey), m.from, own, msg.joiner, msg.inviteId, msg.issuedAt))) {
          d.log(`yoda-runner: ssh peers: an introduction from ${m.from} did not check out; ignored`)
          continue
        }
        // Each introduction once, and only within a day of its making: a copy played again later does nothing (M1).
        const made = Date.parse(msg.issuedAt)
        if (!(made > now() - INTRO_TTL_MS && made < now() + CLOCK_SKEW_MS)) {
          d.log(`yoda-runner: ssh peers: an introduction from ${m.from} made ${msg.issuedAt} is too old (or ahead); ignored`)
          continue
        }
        if (f.seen.some((x) => x.from === m.from && x.inviteId === msg.inviteId && x.joiner === msg.joiner)) {
          d.log(`yoda-runner: ssh peers: an introduction from ${m.from} came again; ignored`)
          continue
        }
        f.seen.push({ from: m.from, inviteId: msg.inviteId, joiner: msg.joiner, at: msg.issuedAt })
        if (add(msg.joiner, 'introduced', m.from, made)) d.log(`yoda-runner: ssh peers: added ${msg.joiner}, introduced by ${m.from}`)
      }
    }

    // A key that is no longer confirmed in this runner's site is dropped (core may only narrow), and remembered.
    if (site) {
      const gone = f.peers.filter((p) => !site.has(p.fingerprint))
      if (gone.length) {
        f.peers = f.peers.filter((p) => site.has(p.fingerprint))
        for (const p of gone) tombstone(f, p.fingerprint, 'left_site', at())
        d.log(`yoda-runner: ssh peers: dropped ${gone.map((p) => p.fingerprint).join(', ')}: no longer a runner of this site`)
      }
    }

    // Introductions still to send: to a peer, of a peer, within their day.
    f.intros = f.intros.filter((i) => has(i.to) && has(i.joiner) && Date.parse(i.issuedAt) > now() - INTRO_TTL_MS + 3_600_000)
    for (const i of f.intros) {
      const k = site?.get(i.to)
      if (!k || !(await keyMatches(k.publicKey, i.to))) continue
      const mac = await introduceMac(await pairKey(d.key.privateKey, k.publicKey), own, i.to, i.joiner, i.inviteId, i.issuedAt)
      out.push({ to: i.to, message: { kind: 'introduce', joiner: i.joiner, inviteId: i.inviteId, issuedAt: i.issuedAt, mac }, intro: i })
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
      out.push({ to: j.inviter, message: { kind: 'join', inviteId: j.inviteId, mac: await joinMac(b64uDecode(j.secret), j.inviteId, j.inviter, own) }, ...(j.sentAt ? {} : { sentLog: `yoda-runner: ssh peers: asked ${j.inviter} to join its site's peers` }) })
      j.sentAt = at()
    }
    f.invites = f.invites.filter((i) => Date.parse(i.expiresAt) > now() - DAY_MS)
    f.seen = f.seen.filter((x) => Date.parse(x.at) > now() - INTRO_TTL_MS - DAY_MS)
  }).catch((e: unknown) => {
    // Nothing of this round was written: the messages wait for the next one.
    if (messages.length) carried.set(d.path, messages.slice(-CARRY_MAX))
    throw e
  })

  // The sends, with no lock held.
  const sent: Intro[] = []
  for (const o of out) {
    try {
      await d.core.infraSshPeerSend({ to: o.to, message: o.message })
      if (o.sentLog) d.log(o.sentLog)
      if (o.intro) sent.push(o.intro)
    } catch (e) {
      if (e instanceof McpToolError && (e.code === 'unauthorized' || e.code === 'runner_revoked' || e.code === 'unknown_tool')) throw e
      d.log(`yoda-runner: ssh peers: could not send a ${o.message.kind} to ${o.to} (${e instanceof McpToolError ? e.message : String(e)})${o.intro ? '; sent again at the next check' : ''}`)
    }
  }
  const same = (a: Intro, b: Intro) => a.to === b.to && a.joiner === b.joiner && a.inviteId === b.inviteId
  return withPeerFile(d.path, (f) => {
    if (sent.length) f.intros = f.intros.filter((i) => !sent.some((x) => same(i, x)))
    return f.peers.map((p) => p.fingerprint)
  })
}
