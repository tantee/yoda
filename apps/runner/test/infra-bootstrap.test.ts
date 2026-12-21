import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { chmodSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ed25519OpenSshPrivateKey, ed25519PublicLine, sealAad, sealTo, sha256Fingerprint, type ReportSshJobInput, type SshJob } from '@yoda/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { memoryGenerations } from '../src/infra/ssh/generations.js'
import { runSshJob, type SshJobDeps } from '../src/infra/ssh/jobs.js'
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

type Mode = { root?: boolean; sudoPw?: string; script?: 'ok' | 'fail' | 'silent'; newLogin?: 'ok' | 'denied' | 'nosudo' }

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
user=''; prev=''
for a in "$@"; do [ "$prev" = -l ] && user=$a; prev=$a; done
for last; do :; done
checkpw() { read pw; [ "$pw" = ${JSON.stringify(m.sudoPw ?? '')} ] || { echo 'sudo: incorrect password' >&2; exit 1; }; }
case "$last" in
  'id -u') echo ${m.root ? 0 : 1000};;
  *yoda-bootstrap*)
    ${m.root ? ':' : 'checkpw'}
    echo RAN-SCRIPT >> "$L"
    ${m.script === 'fail' ? "echo '@@created no@@'; echo '@@fail sudoers@@'; exit 1" : m.script === 'silent' ? 'exit 1' : "echo '@@created yes@@'; echo '@@ok@@'"};;
  *yoda-undo*) ${m.root ? ':' : 'checkpw'}; echo RAN-UNDO >> "$L"; echo '@@undone@@';;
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

async function setup(m: Mode, opts: { expiresAt?: string; target?: Partial<{ address: string; port: number; user: string; hostKey: string }>; bootstrapId?: string; keyLine?: string; sudo?: boolean } = {}) {
  const { tools, log } = fakeSsh(m)
  const { key } = await loadOrCreateRunnerKey(join(tmp.dir, `key-${n}.json`))
  const lines: string[] = []
  const generations = memoryGenerations()
  const deps: SshJobDeps = { key, tools, parallel: 1, log: (l) => lines.push(l), generations }
  const bootstrapId = opts.bootstrapId ?? ID(30)
  const targets = [{ address: '10.0.0.5', port: 22, user: 'ubuntu', hostKey: await sha256Fingerprint(Buffer.from(HOST_KEY, 'base64')), ...opts.target }]
  const expiresAt = opts.expiresAt ?? new Date(Date.now() + 10 * 60_000).toISOString()
  const site = newKey()
  const job: Bootstrap = {
    id: ID(20),
    kind: 'bootstrap',
    bootstrapId,
    host: { assetId: ID(1), name: 'web-01', address: '10.0.0.5', port: 22, hostKey: { algorithm: 'ssh-ed25519', key: HOST_KEY, fingerprint: 'SHA256:x' } },
    loginUser: 'ubuntu',
    password: await sealTo(key.publicKey, { kind: 'password', password: PASSWORD, targets, expiresAt }, sealAad(ID(30), 'password', key.fingerprint, 1)),
    sudoPassword: opts.sudo ? await sealTo(key.publicKey, { kind: 'sudo', password: SUDO_PW, targets, expiresAt }, sealAad(ID(30), 'sudo', key.fingerprint, 1)) : null,
    sudoMode: 'full',
    key: { id: ID(40), kind: 'ssh_key', loginUser: 'yoda-ops', publicKey: opts.keyLine ?? site.line, generation: 1, blob: await sealTo(key.publicKey, { kind: 'ssh_key', privateKey: site.pem }, sealAad(ID(40), 'ssh_key', key.fingerprint, 1)) },
    fromAddresses: ['10.20.0.15'],
  }
  return { deps, job, log, lines, generations, site }
}

const run = async (deps: SshJobDeps, job: Bootstrap) => (await runSshJob(deps, job)) as Report

describe('bootstrap (Add server) on the runner', () => {
  it('logs in once with the password, runs its own script under sudo with the password on stdin, checks the new login, and reports codes only', async () => {
    const { deps, job, log, site } = await setup({ sudoPw: PASSWORD, script: 'ok', newLogin: 'ok' })
    const r = await run(deps, job)
    expect(r).toEqual({ jobId: job.id, kind: 'bootstrap', ok: true, outcome: 'ok', step: 'done', created: true })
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
    expect(await run(d.deps, d.job)).toMatchObject({ ok: false, outcome: 'new_sudo_failed' })
  })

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

  it('refuses a site key whose public half is not the one to install', async () => {
    const other = newKey('other')
    const s = await setup({ sudoPw: PASSWORD, script: 'ok' }, { keyLine: other.line })
    expect(await run(s.deps, s.job)).toMatchObject({ ok: false, outcome: 'no_login', step: 'key' })
    execFileSync('true')
    expect(() => readFileSync(s.log, 'utf8')).toThrow()
  })
})
