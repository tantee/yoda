import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { bootstrapAad, ed25519OpenSshPrivateKey, ed25519PublicLine, parsePublicKeyLine, publicKeyFingerprint, sealAad, sealTo, sha256Fingerprint, type BootstrapDecision, type ReportSshJobInput, type SshJob } from '@yoda/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { memoryGenerations } from '../src/infra/ssh/generations.js'
import { open, runSshJob, type SshJobDeps } from '../src/infra/ssh/jobs.js'
import { loadOrCreateRunnerKey } from '../src/infra/ssh/keys.js'
import { tempDir } from './helpers.js'

/**
 * Add server's bootstrap on the runner (1.115.0). `ssh` is a local script that plays the server and logs what it was
 * given; nothing connects anywhere. The real thing runs against a throwaway sshd container in infra-bootstrap-sshd.
 */

const ID = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`
type Bootstrap = Extract<SshJob, { kind: 'bootstrap' }>
type Report = Extract<ReportSshJobInput, { kind: 'bootstrap' }>

let tmp: ReturnType<typeof tempDir>
beforeEach(() => {
  tmp = tempDir()
})
afterEach(() => tmp.remove())

type Mode = { down?: string[]; root?: boolean; sudoPw?: string; script?: 'ok' | 'fail' | 'silent' | 'reused'; newLogin?: 'ok' | 'denied' | 'nosudo'; undo?: 'fail' }

let n = 0
function fakeSsh(m: Mode): { tools: SshJobDeps['tools']; log: string } {
  n++
  const log = join(tmp.dir, `ssh-${n}.log`)
  const ssh = join(tmp.dir, `fake-ssh-${n}`)
  writeFileSync(
    ssh,
    `#!/bin/sh
L=${JSON.stringify(log)}
for a in "$@"; do printf '%s\\n' "$a" >> "$L"; done
echo ---- >> "$L"
user=''; prev=''; host=''
for a in "$@"; do [ "$prev" = -l ] && user=$a; [ "$prev" = -- ] && host=$a; prev=$a; done
case " ${(m.down ?? []).join(' ')} " in *" $host "*) echo "ssh: connect to host $host port 22: Connection refused" >&2; exit 255;; esac
for last; do :; done
checkpw() { read pw; [ "$pw" = ${JSON.stringify(m.sudoPw ?? '')} ] || { echo 'sudo: incorrect password' >&2; exit 1; }; }
case "$last" in
  'id -u') echo ${m.root ? 0 : 1000};;
  *yoda-bootstrap*)
    ${m.root ? ':' : 'checkpw'}
    echo RAN-SCRIPT >> "$L"
    ${m.script === 'fail' ? "echo '@@created no@@'; echo '@@fail sudoers@@'; exit 1" : m.script === 'silent' ? 'exit 1' : m.script === 'reused' ? "echo '@@created no@@'; echo '@@ok@@'" : "echo '@@created yes@@'; echo '@@ok@@'"};;
  *yoda-undo*) ${m.root ? ':' : 'checkpw'}; echo RAN-UNDO >> "$L"; ${m.undo === 'fail' ? "echo '@@fail userdel@@'" : "echo '@@undone@@'"};;
  *@@finished@@*) ${m.root ? ':' : 'checkpw'}; echo RAN-FINISH >> "$L"; echo '@@finished@@';;
  *sudo\\ -S*) checkpw;;
  'sudo -n /bin/sh -c true') ${m.newLogin === 'nosudo' ? 'exit 1' : 'exit 0'};;
  '/bin/sh -c true') [ "$user" = yoda-ops ] && ${m.newLogin === 'denied' ? "{ echo 'yoda-ops@x: Permission denied (publickey).' >&2; exit 255; }" : 'exit 0'}; exit 0;;
  *) exit 0;;
esac
`,
  )
  chmodSync(ssh, 0o755)
  return { tools: { ssh, keyscan: 'false', agent: 'ssh-agent' }, log }
}

function newKey(comment = 'yoda-ops@dc-a'): { pem: string; line: string } {
  const { privateKey } = generateKeyPairSync('ed25519')
  const jwk = privateKey.export({ format: 'jwk' }) as { d: string; x: string }
  const seed = Buffer.from(jwk.d, 'base64url')
  const pub = Buffer.from(jwk.x, 'base64url')
  return { pem: ed25519OpenSshPrivateKey(seed, pub, comment), line: ed25519PublicLine(pub, comment) }
}

const PASSWORD = ['once', 'only', 'pw'].join('-')
const SUDO_PW = ['sudo', 'once', 'pw'].join('-')
const HOST_KEY = ed25519PublicLine(new Uint8Array(32).fill(3), '').split(' ')[1]!

type Opts = { expiresAt?: string; target?: Partial<{ address: string; port: number; user: string; hostKey: string }>; bootstrapId?: string; keyLine?: string; sudo?: boolean; decision?: Partial<BootstrapDecision> | null; aad?: 'vault'; notMadeHere?: boolean }

async function setup(m: Mode, opts: Opts = {}) {
  const { tools, log } = fakeSsh(m)
  const { key } = await loadOrCreateRunnerKey(join(tmp.dir, `key-${n}.json`))
  const lines: string[] = []
  const generations = memoryGenerations()
  const deps: SshJobDeps = { key, tools, parallel: 1, log: (l) => lines.push(l), generations }
  const bootstrapId = opts.bootstrapId ?? ID(30)
  const targets = [{ address: '10.0.0.5', port: 22, user: 'ubuntu', hostKey: await sha256Fingerprint(Buffer.from(HOST_KEY, 'base64')), ...opts.target }]
  const expiresAt = opts.expiresAt ?? new Date(Date.now() + 10 * 60_000).toISOString()
  const site = newKey()
  const keyLine = opts.keyLine ?? site.line
  const siteKey = await publicKeyFingerprint(parsePublicKeyLine(keyLine)!)
  const bootstrap = opts.decision === null ? {} : { bootstrap: { sudoMode: 'full' as const, siteKey, from: ['10.20.0.15'], ...opts.decision } }
  // The site key, as if this runner had made it (re-review of #233, R2).
  if (!opts.notMadeHere) generations.recordMade(ID(40), 1, siteKey)
  const aad = (kind: 'password' | 'sudo') => (opts.aad === 'vault' ? sealAad(ID(30), kind, key.fingerprint, 1) : bootstrapAad(ID(30), kind, key.fingerprint))
  const job: Bootstrap = {
    id: ID(20),
    kind: 'bootstrap',
    bootstrapId,
    host: { assetId: ID(1), name: 'web-01', address: '10.0.0.5', port: 22, hostKey: { algorithm: 'ssh-ed25519', key: HOST_KEY, fingerprint: 'SHA256:x' } },
    loginUser: 'ubuntu',
    password: await sealTo(key.publicKey, { kind: 'password', password: PASSWORD, targets, expiresAt, ...bootstrap }, aad('password')),
    sudoPassword: opts.sudo ? await sealTo(key.publicKey, { kind: 'sudo', password: SUDO_PW, targets, expiresAt, ...bootstrap }, aad('sudo')) : null,
    sudoMode: 'full',
    key: { id: ID(40), kind: 'ssh_key', loginUser: 'yoda-ops', publicKey: keyLine, generation: 1, blob: await sealTo(key.publicKey, { kind: 'ssh_key', privateKey: site.pem }, sealAad(ID(40), 'ssh_key', key.fingerprint, 1)) },
    fromAddresses: ['10.20.0.15'],
  }
  return { deps, job, log, lines, generations, site }
}

const run = async (deps: SshJobDeps, job: Bootstrap) => (await runSshJob(deps, job)) as Report

describe('bootstrap (Add server) on the runner', () => {
  it('logs in once with the password, runs its own script under sudo with the password on stdin, checks the new login, and reports codes only', async () => {
    const { deps, job, log, site } = await setup({ sudoPw: PASSWORD, script: 'ok', newLogin: 'ok' })
    const r = await run(deps, job)
    expect(r).toEqual({ jobId: job.id, kind: 'bootstrap', ok: true, outcome: 'ok', step: 'done', created: true, checks: expect.objectContaining({ newLogin: true }) })
    const args = readFileSync(log, 'utf8')
    expect(args).toContain('RAN-SCRIPT')
    expect(args).toContain('RAN-FINISH')
    expect(args).not.toContain('RAN-UNDO')
    expect(args).toContain('StrictHostKeyChecking=yes')
    expect(args).toContain('PreferredAuthentications=password')
    // The new login: the site key through the agent, as yoda-ops.
    expect(args).toContain('PreferredAuthentications=publickey')
    expect(args).toMatch(/-l\nyoda-ops\n/)
    // The script gets the mode, the from list and the public key as arguments; never the password.
    expect(args).toContain("'full' '10.20.0.15' '" + site.line + "'")
    expect(args).not.toContain(PASSWORD)
    expect(JSON.stringify(r)).not.toContain(PASSWORD)
    // Review of #233, N1: root's script reads nothing from stdin (sudo took the password); `keep` leaves the state for
    // the runner's own undo or finish.
    expect(args).toContain(`exec /bin/sh -c "$0" yoda-bootstrap "$@" </dev/null`)
    expect(args).toMatch(/"\$c" keep "\$4"/)
    // The run id names root's record of the run (re-review R8): the bootstrap id, for the script and the finish.
    expect(args.split(job.bootstrapId).length).toBeGreaterThanOrEqual(3)
  })

  it('installs only a site key this runner made itself (re-review of #233, R2)', async () => {
    // Core made a key pair, sealed it to this runner, and the browser sealed its fingerprint: still refused.
    const s = await setup({ sudoPw: PASSWORD, script: 'ok', newLogin: 'ok' }, { notMadeHere: true })
    expect(await run(s.deps, s.job)).toMatchObject({ ok: false, outcome: 'site_key_unverified', step: 'key' })
    expect(() => readFileSync(s.log, 'utf8')).toThrow()
    expect(s.lines.join('\n')).toContain('was not made by this runner')
    // Made here, but under another generation (a rotation this runner did not make): refused.
    const g = await setup({ sudoPw: PASSWORD, script: 'ok', newLogin: 'ok' })
    expect(await run(g.deps, { ...g.job, key: { ...g.job.key, generation: 2 } })).toMatchObject({ ok: false, outcome: 'site_key_unverified' })
  })

  it('remembers the keys it generates, and logs their fingerprint', async () => {
    const { key } = await loadOrCreateRunnerKey(join(tmp.dir, 'gen-key.json'))
    const generations = memoryGenerations()
    const lines: string[] = []
    const deps: SshJobDeps = { key, tools: fakeSsh({}).tools, parallel: 1, log: (l) => lines.push(l), generations }
    const r = (await runSshJob(deps, { id: ID(21), kind: 'generate_key', credentialId: ID(41), generation: 3, comment: 'yoda-ops@dc-a', recipients: [{ fingerprint: key.fingerprint, publicKey: key.publicKey }] })) as Extract<ReportSshJobInput, { kind: 'generate_key' }>
    expect(r.ok).toBe(true)
    const fp = await publicKeyFingerprint(parsePublicKeyLine(r.publicKey!)!)
    expect(generations.made(ID(41))).toEqual({ generation: 3, fingerprint: fp })
    expect(lines.join('\n')).toContain(fp)
  })

  it('reports the yoda-ops an earlier run made, used again (re-check of #233, N-A)', async () => {
    const { deps, job } = await setup({ sudoPw: PASSWORD, script: 'reused', newLogin: 'ok' })
    expect(await run(deps, job)).toEqual({ jobId: job.id, kind: 'bootstrap', ok: true, outcome: 'ok', step: 'done', created: false, checks: expect.objectContaining({ newLogin: true }) })
  })

  it('refuses yoda-ops itself as the login, before anything is opened (re-check of #233, N-B)', async () => {
    const s = await setup({ sudoPw: PASSWORD, script: 'ok', newLogin: 'ok' })
    expect(await run(s.deps, { ...s.job, loginUser: 'yoda-ops' })).toMatchObject({ ok: false, outcome: 'login_is_ops', step: 'check' })
    expect(() => readFileSync(s.log, 'utf8')).toThrow()
    expect(s.generations.seen(ID(30)).generation).toBe(0)
  })

  it('refuses a job that is not what was sealed in the browser: sudo mode, site key, from= (review of #233, M2)', async () => {
    const cases: Array<[Opts, Partial<Bootstrap>]> = [
      [{ decision: { sudoMode: 'none' } }, {}],
      [{}, { sudoMode: 'none' }],
      [{ decision: { siteKey: 'SHA256:anotherkeyanotherkeyanotherkey' } }, {}],
      [{}, { fromAddresses: ['10.20.0.15', '10.99.0.1'] }],
      [{ decision: { from: ['10.20.0.15', '10.20.0.16'] } }, {}],
      [{ decision: null }, {}],
    ]
    for (const [opts, change] of cases) {
      const s = await setup({ sudoPw: PASSWORD, script: 'ok', newLogin: 'ok' }, opts)
      expect(await run(s.deps, { ...s.job, ...change })).toMatchObject({ ok: false, outcome: 'sealed_mismatch', step: 'open' })
      expect(() => readFileSync(s.log, 'utf8')).toThrow()
      // Refused before it counts as used.
      expect(s.generations.seen(ID(30)).generation).toBe(0)
    }
    // A sudo seal with its own (other) decision is refused too.
    const s = await setup({ sudoPw: SUDO_PW, script: 'ok', newLogin: 'ok' }, { sudo: true })
    const other = await setup({}, { sudo: true, decision: { sudoMode: 'none' } })
    expect(await run(s.deps, { ...s.job, sudoPassword: other.job.sudoPassword })).toMatchObject({ ok: false })
    // The same order of from= addresses does not matter.
    const r = await setup({ sudoPw: PASSWORD, script: 'ok', newLogin: 'ok' }, { decision: { from: ['10.20.0.16', '10.20.0.15'] } })
    expect(await run(r.deps, { ...r.job, fromAddresses: ['10.20.0.15', '10.20.0.16'] })).toMatchObject({ ok: true })
  })

  it('keeps the one-time password and vault credentials apart (review of #233, M1)', async () => {
    // A bootstrap password sealed under a vault credential's AAD does not open as a bootstrap.
    const v = await setup({ sudoPw: PASSWORD, script: 'ok', newLogin: 'ok' }, { aad: 'vault' })
    expect(await run(v.deps, v.job)).toMatchObject({ ok: false, outcome: 'no_login' })
    // A bootstrap seal does not open as a vault credential under the same id.
    const b = await setup({})
    await expect(open(b.deps, { id: ID(30), kind: 'password', generation: 1, blob: b.job.password })).rejects.toThrow()
    // A vault credential carrying one-time fields is refused, even under the credential's own AAD.
    const expiresAt = new Date(Date.now() + 60_000).toISOString()
    for (const extra of [{ expiresAt }, { bootstrap: { sudoMode: 'full' as const, siteKey: 'SHA256:xxxxxxxxxxxx', from: ['10.0.0.1'] } }]) {
      const blob = await sealTo(b.deps.key.publicKey, { kind: 'password', password: PASSWORD, targets: [], ...extra }, sealAad(ID(50), 'password', b.deps.key.fingerprint, 1))
      await expect(open(b.deps, { id: ID(50), kind: 'password', generation: 1, blob })).rejects.toThrow(/one-time/)
    }
    const plain = await sealTo(b.deps.key.publicKey, { kind: 'password', password: PASSWORD, targets: [] }, sealAad(ID(51), 'password', b.deps.key.fingerprint, 1))
    expect(await open(b.deps, { id: ID(51), kind: 'password', generation: 1, blob: plain })).toMatchObject({ password: PASSWORD })
  })

  it('a separate sudo password goes to sudo; a wrong one stops before the script', async () => {
    const a = await setup({ sudoPw: SUDO_PW, script: 'ok', newLogin: 'ok' }, { sudo: true })
    expect(await run(a.deps, a.job)).toMatchObject({ ok: true, outcome: 'ok' })
    const b = await setup({ sudoPw: SUDO_PW, script: 'ok' })
    expect(await run(b.deps, b.job)).toMatchObject({ ok: false, outcome: 'sudo_refused', step: 'sudo' })
    expect(readFileSync(b.log, 'utf8')).not.toContain('RAN-SCRIPT')
  })

  it('as root no sudo is used', async () => {
    const { deps, job, log } = await setup({ root: true, script: 'ok', newLogin: 'ok' })
    expect(await run(deps, job)).toMatchObject({ ok: true })
    expect(readFileSync(log, 'utf8')).not.toContain('sudo -S')
  })

  it('a failed script is reported by its code; a new login that does not work is undone', async () => {
    const a = await setup({ sudoPw: PASSWORD, script: 'fail' })
    expect(await run(a.deps, a.job)).toMatchObject({ ok: false, outcome: 'script_failed', step: 'script:sudoers', created: false })
    const b = await setup({ sudoPw: PASSWORD, script: 'silent' })
    expect(await run(b.deps, b.job)).toMatchObject({ ok: false, outcome: 'script_failed', step: 'script' })
    expect(readFileSync(b.log, 'utf8')).toContain('RAN-UNDO')
    const c = await setup({ sudoPw: PASSWORD, script: 'ok', newLogin: 'denied' })
    expect(await run(c.deps, c.job)).toMatchObject({ ok: false, outcome: 'new_login_failed', created: true })
    expect(readFileSync(c.log, 'utf8')).toContain('RAN-UNDO')
    expect(readFileSync(c.log, 'utf8')).not.toContain('RAN-FINISH')
    const d = await setup({ sudoPw: PASSWORD, script: 'ok', newLogin: 'nosudo' })
    expect(await run(d.deps, d.job)).toMatchObject({ ok: false, outcome: 'new_sudo_failed', step: 'check' })
    // Review of #233, L3: an undo that could not remove the account says so.
    const e = await setup({ sudoPw: PASSWORD, script: 'ok', newLogin: 'denied', undo: 'fail' })
    expect(await run(e.deps, e.job)).toMatchObject({ ok: false, outcome: 'new_login_failed', step: 'check:undo_failed' })
    expect(e.lines.join('\n')).toContain('the undo did not finish')
    // Re-check of #233, N-D: five fake ssh runs; slow on a busy CI shard.
  }, 30_000)

  it('refuses before connecting: an expired password, another host or key, another bootstrap id, a second use, a wide from=', async () => {
    const expired = await setup({}, { expiresAt: new Date(Date.now() - 1000).toISOString() })
    expect(await run(expired.deps, expired.job)).toMatchObject({ ok: false, outcome: 'expired' })
    const far = await setup({}, { expiresAt: new Date(Date.now() + 3 * 3600_000).toISOString() })
    expect(await run(far.deps, far.job)).toMatchObject({ ok: false, outcome: 'expired' })
    const otherKey = await setup({}, { target: { hostKey: 'SHA256:someotherkeysomeotherkey' } })
    expect(await run(otherKey.deps, otherKey.job)).toMatchObject({ ok: false, outcome: 'host_not_authorized' })
    const otherUser = await setup({}, { target: { user: 'root' } })
    expect(await run(otherUser.deps, otherUser.job)).toMatchObject({ ok: false, outcome: 'host_not_authorized' })
    // Core sent the seal under another bootstrap id: it does not open.
    const moved = await setup({})
    expect(await run(moved.deps, { ...moved.job, bootstrapId: ID(31) })).toMatchObject({ ok: false, outcome: 'no_login' })
    const wide = await setup({})
    expect(await run(wide.deps, { ...wide.job, fromAddresses: ['0.0.0.0/0'] })).toMatchObject({ ok: false, outcome: 'failed', step: 'check' })
    for (const s of [expired, far, otherKey, otherUser, moved, wide]) expect(() => readFileSync(s.log, 'utf8')).toThrow()

    const once = await setup({ sudoPw: PASSWORD, script: 'ok', newLogin: 'ok' })
    expect(await run(once.deps, once.job)).toMatchObject({ ok: true })
    expect(await run(once.deps, once.job)).toMatchObject({ ok: false, outcome: 'already_used' })
  })

  it('resolves the name itself, refuses loopback and link-local answers, and connects to the address it checked (re-check A9)', async () => {
    const named = (address: string, answers: string[]) => async () => {
      const s = await setup({ sudoPw: PASSWORD, script: 'ok', newLogin: 'ok' }, { target: { address } })
      const asked: string[] = []
      s.deps.resolve = async (name) => (asked.push(name), answers)
      return { ...s, job: { ...s.job, host: { ...s.job.host, address } }, asked }
    }
    // A name that resolves to this machine (or partly): refused before the password is opened or anything connects.
    for (const answers of [['127.0.0.1'], ['10.0.0.8', '127.0.0.53'], ['169.254.169.254'], ['::1'], ['::ffff:127.0.0.1']]) {
      const s = await named('db.hospital.test', answers)()
      expect(await run(s.deps, s.job), answers.join()).toMatchObject({ ok: false, outcome: 'address_refused', step: 'check' })
      expect(s.asked).toEqual(['db.hospital.test'])
      expect(() => readFileSync(s.log, 'utf8')).toThrow()
      expect(s.generations.seen(s.job.bootstrapId).generation ?? 0).toBe(0)
    }
    // Forms of 127.0.0.1 that are not plain IP addresses are refused as written, whatever a resolver says.
    for (const address of ['127.1', '0x7f000001', '2130706433']) {
      const s = await named(address, ['10.0.0.9'])()
      expect(await run(s.deps, s.job), address).toMatchObject({ ok: false, outcome: 'address_refused' })
    }
    // A name that does not resolve.
    const none = await named('gone.hospital.test', [])()
    expect(await run(none.deps, none.job)).toMatchObject({ ok: false, outcome: 'unreachable', step: 'check' })
    // A private address is fine; ssh connects to the checked address, never to the name, and matches the pin by alias.
    const ok = await named('db.hospital.test', ['10.0.0.7', '10.0.0.8'])()
    expect(await run(ok.deps, ok.job)).toMatchObject({ ok: true })
    const args = readFileSync(ok.log, 'utf8')
    expect(args).toMatch(/--\n10\.0\.0\.7\n/)
    expect(args).not.toContain('db.hospital.test')
    expect(args).toContain('HostKeyAlias=yoda-checked-host')
    expect(ok.asked).toEqual(['db.hospital.test'])
  })

  it('Add server\'s scan goes only to a checked address (re-check A9)', async () => {
    const log = join(tmp.dir, 'keyscan.log')
    const keyscan = join(tmp.dir, 'fake-keyscan')
    writeFileSync(keyscan, `#!/bin/sh\nfor last; do :; done\necho "$last" >> ${JSON.stringify(log)}\n`)
    chmodSync(keyscan, 0o755)
    const { key } = await loadOrCreateRunnerKey(join(tmp.dir, 'scan-key.json'))
    const deps: SshJobDeps = { key, tools: { ssh: 'false', keyscan, agent: 'ssh-agent' }, parallel: 1, log: () => undefined, resolve: async (name) => (name === 'self.hospital.test' ? ['127.0.0.1'] : ['10.0.0.7']) }
    const scan = (address: string, probeUser?: string) => runSshJob(deps, { id: ID(21), kind: 'scan_host_key', hosts: [{ assetId: ID(1), address, port: 22, ...(probeUser ? { probeUser } : {}) }] }) as Promise<Extract<ReportSshJobInput, { kind: 'scan_host_key' }>>
    expect((await scan('self.hospital.test', 'admin')).hosts[0]).toMatchObject({ keys: [], error: 'address_refused' })
    expect((await scan('0x7f000001', 'admin')).hosts[0]).toMatchObject({ error: 'address_refused' })
    expect(() => readFileSync(log, 'utf8')).toThrow()
    await scan('db.hospital.test', 'admin')
    expect(readFileSync(log, 'utf8')).toBe('10.0.0.7\n')
  })

  it('1.121.1: a scan with no account name is checked too, when the job is marked', async () => {
    const log = join(tmp.dir, 'keyscan-mark.log')
    const keyscan = join(tmp.dir, 'fake-keyscan-mark')
    writeFileSync(keyscan, `#!/bin/sh\nfor last; do :; done\necho "$last" >> ${JSON.stringify(log)}\n`)
    chmodSync(keyscan, 0o755)
    const { key } = await loadOrCreateRunnerKey(join(tmp.dir, 'mark-key.json'))
    const deps: SshJobDeps = { key, tools: { ssh: 'false', keyscan, agent: 'ssh-agent' }, parallel: 1, log: () => undefined, resolve: async () => ['127.0.0.1'] }
    const r = (await runSshJob(deps, { id: ID(22), kind: 'scan_host_key', hosts: [{ assetId: ID(1), address: 'self.hospital.test', port: 22, checkAddress: true }, { assetId: ID(2), address: '127.0.0.1', port: 22, checkAddress: true }] })) as Extract<ReportSshJobInput, { kind: 'scan_host_key' }>
    expect(r.hosts.map((h) => h.error)).toEqual(['address_refused', 'address_refused'])
    expect(() => readFileSync(log, 'utf8')).toThrow()
  })

  it('1.121.1: the next checked address is tried when the first does not answer, with no second lookup', async () => {
    // The scan: the first address gives no key, the second does.
    const log = join(tmp.dir, 'keyscan-next.log')
    const keyscan = join(tmp.dir, 'fake-keyscan-next')
    writeFileSync(keyscan, `#!/bin/sh\nfor last; do :; done\necho "$last" >> ${JSON.stringify(log)}\n[ "$last" = 10.0.0.8 ] && echo "$last ssh-ed25519 ${HOST_KEY}"\nexit 0\n`)
    chmodSync(keyscan, 0o755)
    const { key } = await loadOrCreateRunnerKey(join(tmp.dir, 'next-key.json'))
    let lookups = 0
    const deps: SshJobDeps = { key, tools: { ssh: 'false', keyscan, agent: 'ssh-agent' }, parallel: 1, log: () => undefined, resolve: async () => (lookups++, ['10.0.0.7', '10.0.0.8']) }
    const r = (await runSshJob(deps, { id: ID(23), kind: 'scan_host_key', hosts: [{ assetId: ID(1), address: 'db.hospital.test', port: 22, checkAddress: true }] })) as Extract<ReportSshJobInput, { kind: 'scan_host_key' }>
    expect(r.hosts[0]!.keys).toHaveLength(1)
    expect(readFileSync(log, 'utf8')).toBe('10.0.0.7\n10.0.0.8\n')
    expect(lookups).toBe(1)

    // The bootstrap: nothing answers at 10.0.0.7, so it logs in at 10.0.0.8 and stays there.
    const s = await setup({ sudoPw: PASSWORD, script: 'ok', newLogin: 'ok', down: ['10.0.0.7'] }, { target: { address: 'db.hospital.test' } })
    let asked = 0
    s.deps.resolve = async () => (asked++, ['10.0.0.7', '10.0.0.8'])
    const job = { ...s.job, host: { ...s.job.host, address: 'db.hospital.test' } }
    expect(await run(s.deps, job)).toMatchObject({ ok: true })
    expect(asked).toBe(1)
    const args = readFileSync(s.log, 'utf8')
    expect(args.match(/--\n10\.0\.0\.7\n/g)).toHaveLength(1)
    expect(args).toMatch(/--\n10\.0\.0\.8\nid -u/)
    expect(args).toContain('RAN-FINISH')
    // A wrong password is not tried again at the next address.
    const w = await setup({ sudoPw: PASSWORD, script: 'ok', newLogin: 'ok' }, { target: { address: 'db.hospital.test' } })
    w.deps.resolve = async () => ['10.0.0.7', '10.0.0.8']
    w.deps.tools = { ...w.deps.tools, ssh: join(tmp.dir, 'deny-ssh') }
    writeFileSync(w.deps.tools.ssh, `#!/bin/sh\necho x >> ${JSON.stringify(w.log)}\necho 'u@h: Permission denied (password).' >&2\nexit 255\n`)
    chmodSync(w.deps.tools.ssh, 0o755)
    expect(await run(w.deps, { ...w.job, host: { ...w.job.host, address: 'db.hospital.test' } })).toMatchObject({ ok: false, outcome: 'wrong_password' })
    expect(readFileSync(w.log, 'utf8')).toBe('x\n')
  })

  it('refuses a site key whose public half is not the one to install', async () => {
    const other = newKey('other')
    const s = await setup({ sudoPw: PASSWORD, script: 'ok' }, { keyLine: other.line })
    expect(await run(s.deps, s.job)).toMatchObject({ ok: false, outcome: 'no_login', step: 'key' })
    execFileSync('true')
    expect(() => readFileSync(s.log, 'utf8')).toThrow()
  })
})
