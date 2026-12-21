import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { b64Decode, bootstrapSnippet, ed25519OpenSshPrivateKey, ed25519PublicLine, parseKnownHostsLine, sealAad, sealTo, sha256Fingerprint, type BundleHost, type ReportSshJobInput, type SshJob } from '@yoda/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_TOOLS } from '../src/infra/ssh/exec.js'
import { memoryGenerations } from '../src/infra/ssh/generations.js'
import { runSshJob, type SshJobDeps } from '../src/infra/ssh/jobs.js'
import { loadOrCreateRunnerKey } from '../src/infra/ssh/keys.js'
import { tempDir } from './helpers.js'

/**
 * Add server (1.115.0) against a real sshd in throwaway local containers on 127.0.0.1 (never a real server): the
 * one-time password login, the runner's own script as root through sudo (alpine: busybox adduser and chpasswd;
 * debian: useradd and usermod), `from=` with the runner's own address, sudo full and none, the undo when sshd would
 * refuse yoda-ops, and the copy-paste snippet. Runs only with YODA_SSHD_TEST=1 and docker.
 */

const enabled = process.env.YODA_SSHD_TEST === '1'
const ID = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`

const SETUP = {
  'alpine:3.20': `apk add --no-cache openssh-server sudo >/dev/null
ssh-keygen -A
adduser -D -s /bin/sh admin`,
  'debian:12-slim': `export DEBIAN_FRONTEND=noninteractive
apt-get -qq update >/dev/null
apt-get -qq install -y --no-install-recommends openssh-server sudo >/dev/null
mkdir -p /run/sshd
useradd -m -s /bin/sh admin`,
} as const

function keyOf(comment: string) {
  const { privateKey } = generateKeyPairSync('ed25519')
  const jwk = privateKey.export({ format: 'jwk' }) as { d: string; x: string }
  const seed = Buffer.from(jwk.d, 'base64url')
  const pub = Buffer.from(jwk.x, 'base64url')
  return { pem: ed25519OpenSshPrivateKey(seed, pub, comment), line: ed25519PublicLine(pub, comment) }
}

describe.skipIf(!enabled).each(Object.keys(SETUP) as (keyof typeof SETUP)[])('Add server against a local sshd container (%s)', (image) => {
  const tmp = tempDir()
  const NAME = `yoda-bootstrap-test-${image.split(':')[0]}-${process.pid}`
  const password = ['local', 'test', 'only', String(process.pid)].join('-')
  const sh = (cmd: string) => execFileSync('docker', ['exec', NAME, 'sh', '-c', cmd], { encoding: 'utf8', stdio: 'pipe' })
  let port = 0
  let hostKey: { algorithm: string; key: string }
  let deps: SshJobDeps
  const site = keyOf('yoda-ops@dc-a')

  beforeAll(async () => {
    const ctx = join(tmp.dir, 'ctx')
    execFileSync('mkdir', ['-p', ctx])
    writeFileSync(
      join(ctx, 'setup.sh'),
      `set -e
${SETUP[image]}
echo "admin:$(cat /setup/pw)" | chpasswd
rm /setup/pw
echo "admin ALL=(ALL) ALL" > /etc/sudoers.d/admin
sed -i 's/^#\\?PasswordAuthentication.*/PasswordAuthentication yes/' /etc/ssh/sshd_config
grep -q '^PasswordAuthentication yes' /etc/ssh/sshd_config || echo 'PasswordAuthentication yes' >> /etc/ssh/sshd_config
exec /usr/sbin/sshd -D -e
`,
    )
    writeFileSync(join(ctx, 'pw'), password)
    execFileSync('docker', ['create', '--name', NAME, '-p', '127.0.0.1::22', image, 'sh', '/setup/setup.sh'], { stdio: 'pipe' })
    execFileSync('docker', ['cp', ctx, `${NAME}:/setup`], { stdio: 'pipe' })
    execFileSync('docker', ['start', NAME], { stdio: 'pipe' })
    port = Number(execFileSync('docker', ['port', NAME, '22/tcp'], { encoding: 'utf8' }).trim().split('\n')[0]!.split(':').pop())
    for (let i = 0; i < 150; i++) {
      try {
        const line = sh('cat /etc/ssh/ssh_host_ed25519_key.pub')
        execFileSync('ssh-keyscan', ['-p', String(port), '127.0.0.1'], { stdio: 'pipe' })
        const k = parseKnownHostsLine(`x ${line}`)!
        hostKey = { algorithm: k.algorithm, key: k.key }
        break
      } catch {
        execFileSync('sleep', ['1'])
      }
    }
    if (!hostKey!) throw new Error('sshd did not come up')
    const { key } = await loadOrCreateRunnerKey(join(tmp.dir, 'runner-key.json'))
    deps = { key, tools: DEFAULT_TOOLS, parallel: 1, log: () => undefined, generations: memoryGenerations() }
  }, 300_000)

  afterAll(() => {
    try {
      execFileSync('docker', ['rm', '-f', NAME], { stdio: 'pipe' })
    } catch {
      // already gone
    }
    tmp.remove()
  })

  let n = 50
  async function job(sudoMode: 'none' | 'full', opts: { password?: string } = {}): Promise<Extract<SshJob, { kind: 'bootstrap' }>> {
    const bootstrapId = ID(n++)
    const targets = [{ address: '127.0.0.1', port, user: 'admin', hostKey: await sha256Fingerprint(b64Decode(hostKey.key)) }]
    const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString()
    return {
      id: ID(n++),
      kind: 'bootstrap',
      bootstrapId,
      host: { assetId: ID(1), name: 'sshd-test', address: '127.0.0.1', port, hostKey: { ...hostKey, fingerprint: 'SHA256:pinned' } },
      loginUser: 'admin',
      password: await sealTo(deps.key.publicKey, { kind: 'password', password: opts.password ?? password, targets, expiresAt }, sealAad(bootstrapId, 'password', deps.key.fingerprint, 1)),
      sudoPassword: null,
      sudoMode,
      key: { id: ID(40), kind: 'ssh_key', loginUser: 'yoda-ops', publicKey: site.line, generation: 1, blob: await sealTo(deps.key.publicKey, { kind: 'ssh_key', privateKey: site.pem }, sealAad(ID(40), 'ssh_key', deps.key.fingerprint, 1)) },
      // An address the test never connects from: only the runner's own address (added by the script) lets it in.
      fromAddresses: ['203.0.113.7'],
    }
  }
  const run = async (j: Extract<SshJob, { kind: 'bootstrap' }>) => (await runSshJob(deps, j)) as Extract<ReportSshJobInput, { kind: 'bootstrap' }>
  const exists = (user: string) => {
    try {
      sh(`id ${user}`)
      return true
    } catch {
      return false
    }
  }
  const opsHost = (): BundleHost => ({
    assetId: ID(1),
    name: 'sshd-test',
    address: '127.0.0.1',
    port,
    hostKey: { ...hostKey, fingerprint: 'SHA256:pinned' },
    login: { id: ID(40), kind: 'ssh_key', loginUser: 'yoda-ops', publicKey: site.line, generation: 1, blob: '' },
    sudoMode: 'nopasswd',
    sudo: null,
  })

  it('undoes everything when sshd would not let yoda-ops in, and refuses a wrong password', async () => {
    sh(`echo 'AllowUsers admin' >> /etc/ssh/sshd_config`)
    try {
      const r = await run(await job('full'))
      expect(r).toMatchObject({ ok: false, outcome: 'script_failed', step: 'script:sshd_allowusers', created: true })
      expect(exists('yoda-ops')).toBe(false)
      expect(sh('ls /etc/sudoers.d')).not.toContain('yoda-ops')
    } finally {
      sh(`sed -i '/^AllowUsers admin$/d' /etc/ssh/sshd_config`)
    }
    expect(await run(await job('full', { password: `${password}-wrong` }))).toMatchObject({ ok: false, outcome: 'auth_failed', step: 'login' })
  }, 120_000)

  it('makes yoda-ops with sudo full from the one-time password; the key works only from the runner address', async () => {
    const r = await run(await job('full'))
    expect(r).toEqual(expect.objectContaining({ ok: true, outcome: 'ok', created: true }))
    const ak = sh('cat /home/yoda-ops/.ssh/authorized_keys')
    expect(ak.trim().split('\n')).toHaveLength(1)
    expect(ak).toMatch(new RegExp(`^restrict,from="203\\.0\\.113\\.7,[0-9a-f.:]+" ${site.line.replace(/[+/.]/g, '\\$&')}`))
    expect(sh('stat -c %a /home/yoda-ops/.ssh /home/yoda-ops/.ssh/authorized_keys')).toBe('700\n600\n')
    expect(sh('cat /etc/sudoers.d/yoda-ops')).toBe('yoda-ops ALL=(ALL) NOPASSWD: ALL\n')
    expect(sh('ls -a /etc/sudoers.d')).not.toContain('.yoda-ops.bak')
    // No usable password on the new account.
    expect(sh(`awk -F: '$1 == "yoda-ops" { print $2 }' /etc/shadow`).trim()).toBe('*')
    // A fact run with the new login as root.
    const sealed = await sealTo(deps.key.publicKey, { kind: 'ssh_key', privateKey: site.pem }, sealAad(ID(40), 'ssh_key', deps.key.fingerprint, 1))
    const f = (await runSshJob(deps, { id: ID(90), kind: 'facts', sets: ['system', 'storage'], hosts: [{ ...opsHost(), login: { ...opsHost().login, blob: sealed } }], skipped: [] })) as Extract<ReportSshJobInput, { kind: 'facts' }>
    expect(f.hosts[0]).toMatchObject({ outcome: 'ok' })
  }, 120_000)

  it('runs again to sudo none: same account, one key line, sudoers gone', async () => {
    const r = await run(await job('none'))
    expect(r).toMatchObject({ ok: true, outcome: 'ok', created: false })
    expect(sh('cat /home/yoda-ops/.ssh/authorized_keys').trim().split('\n')).toHaveLength(1)
    expect(sh('ls -a /etc/sudoers.d')).not.toMatch(/(^|\n)yoda-ops\n|\.yoda-ops\.bak/)
  }, 120_000)

  it('the snippet a person pastes into a root shell does the same (from= is the site list only)', () => {
    const own = keyOf('yoda-ops@dc-b')
    const snippet = bootstrapSnippet({ mode: 'full', fromAddresses: ['10.20.0.15', '10.20.0.16'], publicKey: own.line })
    const out = execFileSync('docker', ['exec', '-i', NAME, 'sh'], { input: snippet, encoding: 'utf8', stdio: 'pipe' })
    expect(out).toContain('@@ok@@')
    const ak = sh('cat /home/yoda-ops/.ssh/authorized_keys')
    expect(ak).toContain(`restrict,from="10.20.0.15,10.20.0.16" ${own.line}`)
    // The earlier key line stays (another key); running it twice keeps one line per key.
    expect(ak).toContain(site.line)
    execFileSync('docker', ['exec', '-i', NAME, 'sh'], { input: snippet, encoding: 'utf8', stdio: 'pipe' })
    expect(sh('cat /home/yoda-ops/.ssh/authorized_keys').trim().split('\n')).toHaveLength(2)
    expect(sh('cat /etc/sudoers.d/yoda-ops')).toBe('yoda-ops ALL=(ALL) NOPASSWD: ALL\n')
  }, 60_000)
})
