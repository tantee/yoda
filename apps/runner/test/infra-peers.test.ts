import { readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PEER_INVITE_TTL_MINUTES, b64uEncode, decodePeerInvite, joinMac, type PeerMessage, type PollPeersResult } from '@yoda/shared'
import { afterEach, describe, expect, it } from 'vitest'
import { McpToolError } from '../src/core.js'
import { loadOrCreateRunnerKey, type RunnerKey } from '../src/infra/ssh/keys.js'
import { addJoin, editPeers, loadPeers, makeInvite, peerList, peerOnce, readPeers, withPeerFile } from '../src/infra/ssh/peers.js'
import { runSshCommand } from '../src/ssh-peers-cli.js'
import { infraLoop } from '../src/infra/loop.js'
import type { SshJobDeps } from '../src/infra/ssh/jobs.js'
import { tempDir } from './helpers.js'

/**
 * The peer invite (1.116.0, design §4.3 a) between runners in this process, with a fake core that relays like the real
 * one (same site only, each message once) and can also be made to lie: it never gets a peer in.
 */

type Box = { from: string; fromPublicKey: string; message: PeerMessage }

class Relay {
  site = new Map<string, { key: RunnerKey; name: string }>()
  boxes = new Map<string, Box[]>()
  sent: { from: string; to: string; message: PeerMessage }[] = []
  reported = new Map<string, string[]>()
  join(key: RunnerKey, name: string) {
    this.site.set(key.fingerprint, { key, name })
  }
  client(key: RunnerKey) {
    return {
      infraSshPeerSend: async (i: { to: string; message: PeerMessage }) => {
        if (!this.site.has(key.fingerprint) || !this.site.has(i.to)) throw new McpToolError('peer_refused', 'peer_not_in_site')
        this.sent.push({ from: key.fingerprint, to: i.to, message: i.message })
        this.deliver(key, i.to, i.message)
        return { id: crypto.randomUUID() }
      },
      infraSshPeerPoll: async (i: { peers: string[] }): Promise<PollPeersResult> => {
        this.reported.set(key.fingerprint, i.peers)
        const messages = (this.boxes.get(key.fingerprint) ?? []).map((b) => ({ id: crypto.randomUUID(), ...b }))
        this.boxes.set(key.fingerprint, [])
        if (!this.site.has(key.fingerprint)) return { messages: [], site: null }
        return { messages, site: [...this.site.values()].filter((s) => s.key.fingerprint !== key.fingerprint).map((s) => ({ fingerprint: s.key.fingerprint, publicKey: s.key.publicKey, runnerName: s.name })) }
      },
    }
  }
  /** What a core taken over could do: put any message in any box, from any key it names. */
  deliver(from: Pick<RunnerKey, 'fingerprint' | 'publicKey'>, to: string, message: PeerMessage) {
    const list = this.boxes.get(to) ?? []
    list.push({ from: from.fingerprint, fromPublicKey: from.publicKey, message })
    this.boxes.set(to, list)
  }
}

const dirs: { remove(): void }[] = []
afterEach(() => dirs.splice(0).forEach((d) => d.remove()))

async function runner(name: string) {
  const t = tempDir()
  dirs.push(t)
  const { key } = await loadOrCreateRunnerKey(join(t.dir, `infra-ssh-${name}.key.json`))
  const path = join(t.dir, `infra-ssh-${name}.peers.json`)
  const lines: string[] = []
  return { name, key, path, dir: t.dir, lines, log: (l: string) => lines.push(l) }
}

type R = Awaited<ReturnType<typeof runner>>
const round = (relay: Relay, r: R, now?: () => number) => peerOnce({ core: relay.client(r.key), key: r.key, path: r.path, log: r.log, now })

describe('the peer invite on the runner (1.116.0)', () => {
  it('a new runner joins with an invite: both trust each other, and the inviter introduces it to its other peer', async () => {
    const [a, b, c] = [await runner('a'), await runner('b'), await runner('c')]
    const relay = new Relay()
    for (const r of [a, b, c]) relay.join(r.key, r.name)
    // A and C trust each other already (an earlier invite, or the old config list).
    await loadPeers(a.path, [c.key.fingerprint], a.log)
    await loadPeers(c.path, [a.key.fingerprint], c.log)
    await loadPeers(b.path, [], b.log)
    expect(a.lines.join('\n')).toContain('moved infra.sshPeers (1)')

    const { invite } = await makeInvite(a.path, a.key)
    expect((await decodePeerInvite(invite)).inviter).toBe(a.key.fingerprint)
    // The secret is in A's file only (0600), never in what core relays.
    expect(statSync(a.path).mode & 0o777).toBe(0o600)
    await addJoin(b.path, b.key, invite)

    await round(relay, b) // B asks
    await round(relay, a) // A checks, adds B, answers, introduces B to C
    await round(relay, b) // B takes the answer
    await round(relay, c) // C takes the introduction
    expect(peerList(a.path).sort()).toEqual([b.key.fingerprint, c.key.fingerprint].sort())
    expect(peerList(b.path).sort()).toEqual([a.key.fingerprint, c.key.fingerprint].sort())
    expect(peerList(c.path).sort()).toEqual([a.key.fingerprint, b.key.fingerprint].sort())
    expect(b.lines.join('\n')).toContain('joined')
    expect(c.lines.join('\n')).toContain(`introduced by ${a.key.fingerprint}`)
    // Nothing core saw holds the secret.
    const secret = b64uEncode((await decodePeerInvite(invite)).secret)
    expect(JSON.stringify(relay.sent)).not.toContain(secret)
    expect(JSON.stringify(relay.sent)).not.toContain(invite)
    // The pending join is gone; peers are reported to core for the Vault page.
    expect(JSON.parse(readFileSync(b.path, 'utf8')).joins).toEqual([])
    await round(relay, a)
    expect(relay.reported.get(a.key.fingerprint)?.length).toBe(2)

    // The invite is used: another runner with it is refused.
    const d = await runner('d')
    relay.join(d.key, 'd')
    await addJoin(d.path, d.key, invite)
    await round(relay, d)
    await round(relay, a)
    await round(relay, d)
    expect(peerList(a.path)).not.toContain(d.key.fingerprint)
    expect(d.lines.join('\n')).toContain('refused the invite (used)')
  })

  it('a core taken over cannot get a key in: no join without the secret, no forged answer, no forged introduction', async () => {
    const [a, b, c, evil] = [await runner('a'), await runner('b'), await runner('c'), await runner('evil')]
    const relay = new Relay()
    for (const r of [a, b, c, evil]) relay.join(r.key, r.name)
    for (const r of [a, b, c]) await loadPeers(r.path, [], r.log)
    await editPeers(a.path, 'add', c.key.fingerprint, a.key.fingerprint)
    await editPeers(c.path, 'add', a.key.fingerprint, c.key.fingerprint)
    const { invite } = await makeInvite(a.path, a.key)
    const inviteId = (await decodePeerInvite(invite)).inviteId
    const mac = 'A'.repeat(43)

    // A join for A's invite with a made-up MAC: refused, and the invite is burnt.
    relay.deliver(evil.key, a.key.fingerprint, { kind: 'join', inviteId, mac })
    await round(relay, a)
    expect(peerList(a.path)).toEqual([c.key.fingerprint])
    expect(a.lines.join('\n')).toContain('(bad_mac)')

    // B joined with the invite after all (burnt): refused too.
    await addJoin(b.path, b.key, invite)
    await round(relay, b)
    await round(relay, a)
    expect(peerList(a.path)).toEqual([c.key.fingerprint])

    // An answer to B's join that A never made, listing the evil key.
    const { invite: second } = await makeInvite(a.path, a.key)
    await addJoin(b.path, b.key, second)
    relay.deliver(a.key, b.key.fingerprint, { kind: 'accept', inviteId: (await decodePeerInvite(second)).inviteId, peers: [evil.key.fingerprint], mac })
    await round(relay, b)
    expect(peerList(b.path)).toEqual([])
    expect(b.lines.join('\n')).toContain('did not check out')

    // An introduction "from A" to C of the evil key: core cannot make A's MAC.
    relay.deliver(a.key, c.key.fingerprint, { kind: 'introduce', joiner: evil.key.fingerprint, inviteId, issuedAt: new Date().toISOString(), mac })
    // …nor pass its own key off as A's.
    relay.deliver({ fingerprint: a.key.fingerprint, publicKey: evil.key.publicKey }, c.key.fingerprint, { kind: 'introduce', joiner: evil.key.fingerprint, inviteId, issuedAt: new Date().toISOString(), mac })
    // An introduction from a key C does not trust is not looked at.
    relay.deliver(evil.key, c.key.fingerprint, { kind: 'introduce', joiner: evil.key.fingerprint, inviteId, issuedAt: new Date().toISOString(), mac })
    await round(relay, c)
    expect(peerList(c.path)).toEqual([a.key.fingerprint])
  })

  it('an expired invite is refused; a runner that leaves the site is dropped (core may only narrow)', async () => {
    const [a, b] = [await runner('a'), await runner('b')]
    const relay = new Relay()
    for (const r of [a, b]) relay.join(r.key, r.name)
    for (const r of [a, b]) await loadPeers(r.path, [], r.log)
    const t0 = Date.now()
    const { invite } = await makeInvite(a.path, a.key, t0)
    await addJoin(b.path, b.key, invite, t0)
    const late = () => t0 + (PEER_INVITE_TTL_MINUTES + 1) * 60_000
    await round(relay, b, late)
    await round(relay, a, late)
    await round(relay, b, late)
    expect(peerList(a.path)).toEqual([])
    expect(b.lines.join('\n')).toContain('(expired)')

    await editPeers(a.path, 'add', b.key.fingerprint, a.key.fingerprint)
    relay.site.delete(b.key.fingerprint)
    expect(await round(relay, a)).toEqual([])
    expect(a.lines.join('\n')).toContain('no longer a runner of this site')
    // With its own key not confirmed in a site (site: null), nothing is dropped.
    await editPeers(a.path, 'add', b.key.fingerprint, a.key.fingerprint)
    relay.site.delete(a.key.fingerprint)
    expect(await round(relay, a)).toEqual([b.key.fingerprint])
  })

  it('the config list moves into the file once; a later config entry is named, not used', async () => {
    const [a, b, c] = [await runner('a'), await runner('b'), await runner('c')]
    expect(await loadPeers(a.path, [b.key.fingerprint], a.log)).toEqual([b.key.fingerprint])
    expect(await loadPeers(a.path, [b.key.fingerprint, c.key.fingerprint], a.log)).toEqual([b.key.fingerprint])
    expect(a.lines.join('\n')).toContain(`${c.key.fingerprint} is not in`)
    // A hand edit that is not a fingerprint is left out.
    const f = JSON.parse(readFileSync(a.path, 'utf8'))
    f.peers.push({ fingerprint: 'SHA256:not-a-key', addedAt: '', via: 'hand' })
    writeFileSync(a.path, JSON.stringify(f))
    expect(peerList(a.path)).toEqual([b.key.fingerprint])
    await expect(editPeers(a.path, 'add', a.key.fingerprint, a.key.fingerprint)).rejects.toThrow(/own key/)
    await expect(addJoin(a.path, a.key, (await makeInvite(a.path, a.key)).invite)).rejects.toThrow(/made on this runner/)
  })

  it('yoda-runner ssh invite | join - | peers, as the SSH runner of the config', async () => {
    const [a, b] = [await runner('a'), await runner('b')]
    const cfg = (r: R) => {
      const p = join(r.dir, 'config.json')
      writeFileSync(p, JSON.stringify({ version: 2, instances: [{ name: r.name, coreUrl: 'https://yoda.example.test', token: 'yoda_rt_test' }], infra: { ssh: true, sshKeyFile: join(r.dir, `infra-ssh-${r.name}.key.json`) } }))
      return { YODA_RUNNER_CONFIG: p, HOME: r.dir }
    }
    const io = (env: NodeJS.ProcessEnv, stdin = '') => {
      const out: string[] = []
      const say: string[] = []
      return { out, say, d: { env, out: (l: string) => out.push(l), say: (l: string) => say.push(l), readStdin: async () => stdin } }
    }
    const ia = io(cfg(a))
    const rc = await runSshCommand(['invite'], undefined, ia.d)
    expect(rc).toBe(0)
    expect(ia.out[0]).toMatch(/^YODA-PEER-/)
    const ib = io(cfg(b), `${ia.out[0]}\n`)
    expect(await runSshCommand(['join', '-'], undefined, ib.d)).toBe(0)
    expect(ib.say.join('\n')).toContain(a.key.fingerprint)
    const list = io(cfg(b))
    expect(await runSshCommand(['peers'], undefined, list.d)).toBe(0)
    expect(list.say.join('\n')).toContain(`waiting to join ${a.key.fingerprint}`)
    // The list shows no secret.
    expect(list.say.join('\n') + list.out.join('\n')).not.toMatch(/secret/)
    expect(await runSshCommand(['peers', 'add', a.key.fingerprint], undefined, io(cfg(b)).d)).toBe(0)
    expect(peerList(b.path)).toEqual([a.key.fingerprint])
    expect(await runSshCommand(['peers', 'remove', a.key.fingerprint], undefined, io(cfg(b)).d)).toBe(0)
    expect(peerList(b.path)).toEqual([])
    // L1: the invite on the command line is refused, with what to do; nothing is kept.
    const inline = io(cfg(b))
    expect(await runSshCommand(['join', ia.out[0]!], undefined, inline.d)).toBe(1)
    expect(inline.say.join('\n')).toContain('never taken from the command line')
    expect(readPeers(b.path).joins).toHaveLength(1)
    // With no argument it is read from stdin (a terminal asks for it).
    const { invite: again } = await makeInvite(a.path, a.key)
    expect(await runSshCommand(['join'], undefined, io(cfg(b), again).d)).toBe(0)
    expect(readPeers(b.path).joins).toHaveLength(2)
    const bad = io(cfg(b), 'YODA-PEER-nonsense')
    expect(await runSshCommand(['join', '-'], undefined, bad.d)).toBe(1)
    expect(await runSshCommand(['what'], undefined, io(cfg(b)).d)).toBe(1)
  })

  it('M1: a copy of an introduction played again does nothing; a key removed by hand stays out until a person adds it', async () => {
    const [a, b, c] = [await runner('a'), await runner('b'), await runner('c')]
    const relay = new Relay()
    for (const r of [a, b, c]) relay.join(r.key, r.name)
    for (const r of [a, b, c]) await loadPeers(r.path, [], r.log)
    await editPeers(a.path, 'add', b.key.fingerprint, a.key.fingerprint)
    await editPeers(b.path, 'add', a.key.fingerprint, b.key.fingerprint)
    // C joins with B's invite; B introduces C to A.
    const { invite } = await makeInvite(b.path, b.key)
    await addJoin(c.path, c.key, invite)
    for (const r of [c, b, c, a]) await round(relay, r)
    expect(peerList(a.path).sort()).toEqual([b.key.fingerprint, c.key.fingerprint].sort())
    const intro = relay.sent.find((x) => x.message.kind === 'introduce' && x.to === a.key.fingerprint)!
    expect(intro).toBeTruthy()

    // The same introduction again (core kept a copy): taken once only.
    relay.deliver(b.key, a.key.fingerprint, intro.message)
    await round(relay, a)
    expect(a.lines.join('\n')).toContain('came again')

    // Removed by hand, then the copy again: C stays out.
    await editPeers(a.path, 'remove', c.key.fingerprint, a.key.fingerprint)
    const f = JSON.parse(readFileSync(a.path, 'utf8'))
    f.seen = []
    writeFileSync(a.path, JSON.stringify(f))
    relay.deliver(b.key, a.key.fingerprint, intro.message)
    await round(relay, a)
    expect(peerList(a.path)).toEqual([b.key.fingerprint])
    expect(a.lines.join('\n')).toContain('was removed here')

    // A copy a day later is too old, even with nothing else in the way.
    await editPeers(a.path, 'add', c.key.fingerprint, a.key.fingerprint)
    await editPeers(a.path, 'remove', c.key.fingerprint, a.key.fingerprint)
    const g = JSON.parse(readFileSync(a.path, 'utf8'))
    g.removed = []
    g.seen = []
    writeFileSync(a.path, JSON.stringify(g))
    relay.deliver(b.key, a.key.fingerprint, intro.message)
    await round(relay, a, () => Date.now() + 25 * 3_600_000)
    expect(peerList(a.path)).toEqual([b.key.fingerprint])
    expect(a.lines.join('\n')).toContain('too old')

    // Nor does an inviter's list bring back a key removed here.
    await editPeers(a.path, 'remove', c.key.fingerprint, a.key.fingerprint)
    const { invite: second } = await makeInvite(b.path, b.key)
    await editPeers(b.path, 'remove', a.key.fingerprint, b.key.fingerprint)
    await addJoin(a.path, a.key, second)
    for (const r of [a, b, a]) await round(relay, r)
    expect(peerList(a.path)).toEqual([b.key.fingerprint])
    // A person adds it back: in again.
    await editPeers(a.path, 'add', c.key.fingerprint, a.key.fingerprint)
    expect(peerList(a.path).sort()).toEqual([b.key.fingerprint, c.key.fingerprint].sort())
    // A new invite from A to C lifts a removal too.
    await editPeers(a.path, 'remove', c.key.fingerprint, a.key.fingerprint)
    const { invite: third } = await makeInvite(a.path, a.key)
    await addJoin(c.path, c.key, third)
    for (const r of [c, a]) await round(relay, r)
    expect(peerList(a.path)).toContain(c.key.fingerprint)
  })

  it('M2: the file lock is not held while core is asked, so a removal by hand during a round is kept', async () => {
    const [a, b] = [await runner('a'), await runner('b')]
    const relay = new Relay()
    for (const r of [a, b]) relay.join(r.key, r.name)
    await loadPeers(a.path, [b.key.fingerprint], a.log)
    const client = relay.client(a.key)
    let removed = false
    const core = {
      ...client,
      infraSshPeerPoll: async (i: { peers: string[] }) => {
        // A person runs yoda-runner ssh peers remove while the runner waits for core.
        removed = await editPeers(a.path, 'remove', b.key.fingerprint, a.key.fingerprint)
        return client.infraSshPeerPoll(i)
      },
    }
    expect(await peerOnce({ core, key: a.key, path: a.path, log: a.log })).toEqual([])
    expect(removed).toBe(true)
    expect(peerList(a.path)).toEqual([])
    // And a round whose poll fails leaves the file as the person left it (the loop reads it before each SSH check).
    await editPeers(a.path, 'add', b.key.fingerprint, a.key.fingerprint)
    await editPeers(a.path, 'remove', b.key.fingerprint, a.key.fingerprint)
    await expect(peerOnce({ core: { ...client, infraSshPeerPoll: async () => { throw new McpToolError('unknown_tool', 'no such tool') } }, key: a.key, path: a.path, log: a.log })).rejects.toThrow()
    expect(peerList(a.path)).toEqual([])
    await withPeerFile(a.path, () => undefined) // the lock is free
  })

  it('M2: the infra loop seals to what the file says before each SSH check, even when core fails the peer round', async () => {
    const [a, b] = [await runner('a'), await runner('b')]
    await loadPeers(a.path, [b.key.fingerprint], a.log)
    const ssh = { key: a.key, peers: [b.key.fingerprint], peersFile: a.path, log: a.log } as unknown as SshJobDeps
    await editPeers(a.path, 'remove', b.key.fingerprint, a.key.fingerprint)
    const seen: (readonly string[] | undefined)[] = []
    const ac = new AbortController()
    const core = {
      infraListSources: async () => ({ sources: [] }),
      infraSshPeerPoll: async () => {
        throw new McpToolError('internal', 'core is away')
      },
      infraSshClaim: async () => {
        seen.push(ssh.peers)
        return { job: null }
      },
    }
    const cfg = { name: 'a', infra: { ssh: true } }
    await infraLoop({ cfg: cfg as never, core: core as never, collectors: {} as never, ssh, log: a.log, sleep: async () => ac.abort(), signal: ac.signal })
    expect(seen).toEqual([[]])
    expect(a.lines.join('\n')).toContain('ssh peers failed')
  })

  it('L2, L3, N1: a joiner from another site is refused; an unchecked refusal does not end a join; introductions are sent again', async () => {
    const [a, b, c, x] = [await runner('a'), await runner('b'), await runner('c'), await runner('x')]
    const relay = new Relay()
    for (const r of [a, b, c]) relay.join(r.key, r.name)
    for (const r of [a, b, c, x]) await loadPeers(r.path, [], r.log)
    // L2: a core taken over relays a join with the right MAC from a runner of another site (X holds the invite).
    const { invite } = await makeInvite(a.path, a.key)
    const i = await decodePeerInvite(invite)
    relay.deliver(x.key, a.key.fingerprint, { kind: 'join', inviteId: i.inviteId, mac: await joinMac(i.secret, i.inviteId, a.key.fingerprint, x.key.fingerprint) })
    await round(relay, a)
    expect(peerList(a.path)).toEqual([])
    expect(a.lines.join('\n')).toContain('(not_in_site)')

    // L3: a refusal core made up (no MAC) leaves B's join waiting; A's own (MAC'd) refusal ends it.
    await addJoin(b.path, b.key, invite)
    relay.deliver(a.key, b.key.fingerprint, { kind: 'refuse', inviteId: i.inviteId, code: 'expired' })
    await round(relay, b)
    expect(readPeers(b.path).joins).toHaveLength(1)
    expect(b.lines.join('\n')).toContain('did not check out')
    // The invite is spent (it reached another site); A's answer to B says so, MAC'd, and that ends B's join.
    await round(relay, a)
    await round(relay, b)
    expect(readPeers(b.path).joins).toEqual([])
    expect(b.lines.join('\n')).toContain('refused the invite (used)')
    expect(peerList(b.path)).toEqual([])

    // N1: B is introduced to C; the first send fails (core away), the next round sends it.
    await editPeers(a.path, 'add', c.key.fingerprint, a.key.fingerprint)
    await editPeers(c.path, 'add', a.key.fingerprint, c.key.fingerprint)
    const { invite: second } = await makeInvite(a.path, a.key)
    const d = await runner('d')
    relay.join(d.key, 'd')
    await loadPeers(d.path, [], d.log)
    await addJoin(d.path, d.key, second)
    await round(relay, d)
    const client = relay.client(a.key)
    let fail = true
    const flaky = {
      ...client,
      infraSshPeerSend: async (m: { to: string; message: PeerMessage }) => {
        if (fail && m.message.kind === 'introduce') throw new McpToolError('internal', 'core is away')
        return client.infraSshPeerSend(m)
      },
    }
    await peerOnce({ core: flaky, key: a.key, path: a.path, log: a.log })
    expect(a.lines.join('\n')).toContain('sent again at the next check')
    await round(relay, c)
    expect(peerList(c.path)).not.toContain(d.key.fingerprint)
    fail = false
    await peerOnce({ core: flaky, key: a.key, path: a.path, log: a.log })
    await round(relay, c)
    expect(peerList(c.path)).toContain(d.key.fingerprint)
    expect(JSON.parse(readFileSync(a.path, 'utf8')).intros).toEqual([])
  })

  it('R1 (re-review): a key back in the site after a drop is taken from a peer that vouched for it after the drop; a hand removal stays', async () => {
    const [a, b, c] = [await runner('a'), await runner('b'), await runner('c')]
    const relay = new Relay()
    for (const r of [a, b, c]) relay.join(r.key, r.name)
    for (const r of [a, b, c]) await loadPeers(r.path, [], r.log)
    for (const [x, y] of [[a, b], [a, c], [b, a], [b, c], [c, a], [c, b]] as const) await editPeers(x.path, 'add', y.key.fingerprint, x.key.fingerprint)
    // C's key is removed in the Vault: A and B drop it (left_site).
    relay.site.delete(c.key.fingerprint)
    await round(relay, a)
    await round(relay, b)
    expect(peerList(b.path)).toEqual([a.key.fingerprint])
    // On C, B was dropped earlier too (say C had seen B leave); its own join later lists B again.
    const cf = JSON.parse(readFileSync(c.path, 'utf8'))
    cf.peers = cf.peers.filter((p: { fingerprint: string }) => p.fingerprint !== b.key.fingerprint)
    cf.removed = [{ fingerprint: b.key.fingerprint, removedAt: new Date(Date.now() - 60_000).toISOString(), why: 'left_site' }]
    writeFileSync(c.path, JSON.stringify(cf))
    await new Promise((r) => setTimeout(r, 5))
    // The key is confirmed again; the admin makes an invite on A only.
    relay.join(c.key, 'c')
    await editPeers(c.path, 'remove', a.key.fingerprint, c.key.fingerprint)
    const { invite } = await makeInvite(a.path, a.key)
    await addJoin(c.path, c.key, invite)
    for (const r of [c, a, c, b]) await round(relay, r)
    expect(peerList(a.path)).toContain(c.key.fingerprint)
    expect(peerList(b.path).sort()).toEqual([a.key.fingerprint, c.key.fingerprint].sort())
    expect(b.lines.join('\n')).toContain('vouched for it again after that')
    expect(peerList(c.path).sort()).toEqual([a.key.fingerprint, b.key.fingerprint].sort())

    // A removal by hand stays, even against an introduction made after it.
    await editPeers(b.path, 'remove', c.key.fingerprint, b.key.fingerprint)
    await editPeers(a.path, 'remove', c.key.fingerprint, a.key.fingerprint)
    await new Promise((r) => setTimeout(r, 5))
    const { invite: again } = await makeInvite(a.path, a.key)
    await addJoin(c.path, c.key, again)
    for (const r of [c, a, c, b]) await round(relay, r)
    expect(peerList(a.path)).toContain(c.key.fingerprint)
    expect(peerList(b.path)).toEqual([a.key.fingerprint])
    expect(b.lines.join('\n')).toContain('removed here by hand')
  })

  it('R2 (re-review): messages polled in a round whose file step fails are taken in the next round', async () => {
    const [a, b] = [await runner('a'), await runner('b')]
    const relay = new Relay()
    for (const r of [a, b]) relay.join(r.key, r.name)
    for (const r of [a, b]) await loadPeers(r.path, [], r.log)
    const { invite } = await makeInvite(a.path, a.key)
    await addJoin(b.path, b.key, invite)
    await round(relay, b) // B's join waits for A
    const client = relay.client(a.key)
    const good = readFileSync(a.path, 'utf8')
    // The file step fails after core handed the messages over (here the file is unreadable for that moment).
    const broken = {
      ...client,
      infraSshPeerPoll: async (i: { peers: string[] }) => {
        const r = await client.infraSshPeerPoll(i)
        writeFileSync(a.path, '{ not json')
        return r
      },
    }
    await expect(peerOnce({ core: broken, key: a.key, path: a.path, log: a.log })).rejects.toThrow()
    expect(relay.boxes.get(a.key.fingerprint)).toEqual([])
    writeFileSync(a.path, good)
    await round(relay, a)
    expect(peerList(a.path)).toEqual([b.key.fingerprint])
  })
})

