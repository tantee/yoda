import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { b64Decode, sha256Fingerprint, authorizedKeysLine, ed25519OpenSshPrivateKey, ed25519PublicLine, parseKnownHostsLine, sealAad, sealTo, type BundleHost, type ReportSshJobInput } from '@yoda/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_TOOLS } from '../src/infra/ssh/exec.js'
import { runSshJob, type SshJobDeps } from '../src/infra/ssh/jobs.js'
import { loadOrCreateRunnerKey } from '../src/infra/ssh/keys.js'
import { tempDir } from './helpers.js'

/**
 * Against a real sshd in a throwaway local container on 127.0.0.1 (never a real server): the agent, SSH_ASKPASS, the
 * pinned known_hosts, sudo over stdin and the authorized_keys `from=` restriction. Runs only with YODA_SSHD_TEST=1
 * and docker; a stock alpine container sets itself up.
 */

const enabled = process.env.YODA_SSHD_TEST === '1'
const ID = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`
const NAME = `yoda-sshd-test-${process.pid}`

describe.skipIf(!enabled)('ssh jobs against a local sshd container', () => {
  const tmp = tempDir()
  const password = ['local', 'test', 'only', String(process.pid)].join('-')
  const keyOf = (comment: string) => {
    const { privateKey } = generateKeyPairSync('ed25519')
    const jwk = privateKey.export({ format: 'jwk' }) as { d: string; x: string }
    const seed = Buffer.from(jwk.d, 'base64url')
    const pub = Buffer.from(jwk.x, 'base64url')
    return { pem: ed25519OpenSshPrivateKey(seed, pub, comment), line: ed25519PublicLine(pub, comment) }
  }
  const allowed = keyOf('yoda-ops@test')
  const fenced = keyOf('fenced@test')
  let port = 0
  let hostKey: { algorithm: string; key: string }

  beforeAll(() => {
    const ctx = join(tmp.dir, 'ctx')
    execFileSync('mkdir', ['-p', ctx])
    // Two keys: one allowed from anywhere, one only from an address the test never uses (from= must refuse it).
    writeFileSync(join(ctx, 'authorized_keys'), `${authorizedKeysLine(allowed.line, ['0.0.0.0/0', '::/0'])}\n${authorizedKeysLine(fenced.line, ['203.0.113.7'])}\n`)
    // No image build: a stock alpine sets itself up from a script copied in before it starts.
    writeFileSync(
      join(ctx, 'setup.sh'),
      `set -e
apk add --no-cache openssh-server sudo >/dev/null
ssh-keygen -A
adduser -D -s /bin/sh yoda-ops && adduser -D -s /bin/sh pwuser
# A key-only account: unlocked without a password (sshd refuses locked accounts).
sed -i 's/^yoda-ops:!/yoda-ops:*/' /etc/shadow
echo "yoda-ops ALL=(root) NOPASSWD: /bin/sh" > /etc/sudoers.d/yoda-ops
echo "pwuser ALL=(root) /bin/sh" > /etc/sudoers.d/pwuser
sed -i 's/^#\\?PasswordAuthentication.*/PasswordAuthentication yes/' /etc/ssh/sshd_config
mkdir -p /home/yoda-ops/.ssh && cp /setup/authorized_keys /home/yoda-ops/.ssh/ && chown -R yoda-ops /home/yoda-ops/.ssh
chmod 700 /home/yoda-ops/.ssh && chmod 600 /home/yoda-ops/.ssh/authorized_keys
echo "pwuser:$(cat /setup/pw)" | chpasswd
rm /setup/pw
exec /usr/sbin/sshd -D -e
`,
    )
    writeFileSync(join(ctx, 'pw'), password)
    execFileSync('docker', ['create', '--name', NAME, '-p', '127.0.0.1::22', 'alpine:3.20', 'sh', '/setup/setup.sh'], { stdio: 'pipe' })
    execFileSync('docker', ['cp', ctx, `${NAME}:/setup`], { stdio: 'pipe' })
    execFileSync('docker', ['start', NAME], { stdio: 'pipe' })
    port = Number(execFileSync('docker', ['port', NAME, '22/tcp'], { encoding: 'utf8' }).trim().split('\n')[0]!.split(':').pop())
    // The pin comes from the container itself (what a person confirms in the portal).
    for (let i = 0; i < 30; i++) {
      try {
        const line = execFileSync('docker', ['exec', NAME, 'cat', '/etc/ssh/ssh_host_ed25519_key.pub'], { encoding: 'utf8', stdio: 'pipe' })
        const k = parseKnownHostsLine(`x ${line}`)!
        hostKey = { algorithm: k.algorithm, key: k.key }
        execFileSync('ssh-keyscan', ['-p', String(port), '127.0.0.1'], { stdio: 'pipe' })
        break
      } catch {
        execFileSync('sleep', ['1'])
      }
    }
  }, 180_000)

  afterAll(() => {
    try {
      execFileSync('docker', ['rm', '-f', NAME], { stdio: 'pipe' })
    } catch {
      // already gone
    }
    tmp.remove()
  })

  async function deps(): Promise<SshJobDeps> {
    const { key } = await loadOrCreateRunnerKey(join(tmp.dir, 'runner-key.json'))
    return { key, tools: DEFAULT_TOOLS, parallel: 2, log: () => undefined }
  }
  async function host(d: SshJobDeps, login: { user: string; key?: { pem: string; line: string }; password?: string }, extra: Partial<BundleHost> = {}): Promise<BundleHost> {
    const fp = d.key.fingerprint
    // A password is sealed for this container only: its address, port, user and pinned host key (re-review N1).
    const targets = [{ address: '127.0.0.1', port, user: login.user, hostKey: await sha256Fingerprint(b64Decode(hostKey.key)) }]
    const value = login.key ? ({ kind: 'ssh_key', privateKey: login.key.pem } as const) : ({ kind: 'password', password: login.password!, targets } as const)
    return {
      assetId: ID(1),
      name: 'sshd-test',
      address: '127.0.0.1',
      port,
      hostKey: { ...hostKey, fingerprint: 'SHA256:pinned' },
      login: { id: ID(10), kind: value.kind, loginUser: login.user, publicKey: login.key?.line ?? null, generation: 1, blob: await sealTo(d.key.publicKey, value, sealAad(ID(10), value.kind, fp)) },
      sudoMode: 'nopasswd',
      sudo: null,
      ...extra,
    }
  }
  type Facts = Extract<ReportSshJobInput, { kind: 'facts' }>

  it('logs in with the key through a per-job agent, reads facts and becomes root with sudo -n', async () => {
    const d = await deps()
    const r = (await runSshJob(d, { id: ID(20), kind: 'facts', sets: ['system', 'storage'], hosts: [await host(d, { user: 'yoda-ops', key: allowed })], skipped: [] })) as Facts
    expect(r.hosts[0]).toMatchObject({ outcome: 'ok' })
    expect((r.hosts[0]!.sets[0]!.facts as { os: { id: string } }).os.id).toBe('alpine')
    expect(JSON.stringify(r)).not.toContain('PRIVATE KEY')
  }, 60_000)

  it('logs in with a password through SSH_ASKPASS and passes the sudo password on stdin', async () => {
    const d = await deps()
    const targets = [{ address: '127.0.0.1', port, user: 'pwuser', hostKey: await sha256Fingerprint(b64Decode(hostKey.key)) }]
    const sudoBlob = await sealTo(d.key.publicKey, { kind: 'sudo', password, targets }, sealAad(ID(11), 'sudo', d.key.fingerprint))
    const h = await host(d, { user: 'pwuser', password }, { sudoMode: 'password', sudo: { id: ID(11), kind: 'sudo', loginUser: null, publicKey: null, generation: 1, blob: sudoBlob } })
    const r = (await runSshJob(d, { id: ID(21), kind: 'facts', sets: ['system', 'storage'], hosts: [h], skipped: [] })) as Facts
    expect(r.hosts[0]).toMatchObject({ outcome: 'ok' })
    expect(JSON.stringify(r)).not.toContain(password)
  }, 60_000)

  it('is refused for a key whose from= does not match, and for a wrong password', async () => {
    const d = await deps()
    const a = (await runSshJob(d, { id: ID(22), kind: 'test_login', hosts: [await host(d, { user: 'yoda-ops', key: fenced })], skipped: [] })) as Facts
    expect(a.hosts[0]).toMatchObject({ outcome: 'auth_failed' })
    const b = (await runSshJob(d, { id: ID(23), kind: 'test_login', hosts: [await host(d, { user: 'pwuser', password: `${password}-wrong` })], skipped: [] })) as Facts
    expect(b.hosts[0]).toMatchObject({ outcome: 'auth_failed' })
  }, 60_000)

  it('stops when the host key is not the pinned one, and scans what the host offers', async () => {
    const d = await deps()
    const other = ed25519PublicLine(new Uint8Array(32).fill(5), '').split(' ')[1]!
    const h = await host(d, { user: 'yoda-ops', key: allowed }, { hostKey: { algorithm: 'ssh-ed25519', key: other, fingerprint: 'SHA256:other' } })
    const r = (await runSshJob(d, { id: ID(24), kind: 'test_login', hosts: [h], skipped: [] })) as Facts
    expect(r.hosts[0]).toMatchObject({ outcome: 'host_key_changed' })
    expect(r.hosts[0]!.seenFingerprint).toMatch(/^SHA256:/)
    // A password sealed for this host is not offered to a host pinned to another key: refused before connecting.
    const p = await host(d, { user: 'pwuser', password }, { hostKey: { algorithm: 'ssh-ed25519', key: other, fingerprint: 'SHA256:other' } })
    const q = (await runSshJob(d, { id: ID(26), kind: 'test_login', hosts: [p], skipped: [] })) as Facts
    expect(q.hosts[0]).toMatchObject({ outcome: 'host_not_authorized' })
    const s = (await runSshJob(d, { id: ID(25), kind: 'scan_host_key', hosts: [{ assetId: ID(1), address: '127.0.0.1', port }] })) as Extract<ReportSshJobInput, { kind: 'scan_host_key' }>
    expect(s.hosts[0]!.keys.map((k) => k.key)).toContain(hostKey.key)
  }, 60_000)
})
