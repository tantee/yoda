import { execFileSync, spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BOOTSTRAP_UNDO_SCRIPT, b64Decode, bootstrapAad, bootstrapSnippet, ed25519OpenSshPrivateKey, ed25519PublicLine, parseKnownHostsLine, parsePublicKeyLine, publicKeyFingerprint, sealAad, sealTo, sha256Fingerprint, type BundleHost, type ReportSshJobInput, type SshJob } from '@yoda/shared'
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
 * refuse yoda-ops, and the copy-paste snippet. Review of #233: an existing yoda-ops is reset (password locked, keys
 * replaced) and put back as it was when the setup fails; uid 0 is refused; root never writes through the account's
 * own links; sudo none refuses an account with sudo granted elsewhere. Runs only with YODA_SSHD_TEST=1 and docker.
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
    const fromAddresses = ['203.0.113.7']
    const bootstrap = { sudoMode, siteKey: await publicKeyFingerprint(parsePublicKeyLine(site.line)!), from: fromAddresses }
    deps.generations!.recordMade(ID(40), 1, bootstrap.siteKey)
    return {
      id: ID(n++),
      kind: 'bootstrap',
      bootstrapId,
      host: { assetId: ID(1), name: 'sshd-test', address: '127.0.0.1', port, hostKey: { ...hostKey, fingerprint: 'SHA256:pinned' } },
      loginUser: 'admin',
      password: await sealTo(deps.key.publicKey, { kind: 'password', password: opts.password ?? password, targets, expiresAt, bootstrap }, bootstrapAad(bootstrapId, 'password', deps.key.fingerprint)),
      sudoPassword: null,
      sudoMode,
      key: { id: ID(40), kind: 'ssh_key', loginUser: 'yoda-ops', publicKey: site.line, generation: 1, blob: await sealTo(deps.key.publicKey, { kind: 'ssh_key', privateKey: site.pem }, sealAad(ID(40), 'ssh_key', deps.key.fingerprint, 1)) },
      // An address the test never connects from: only the runner's own address (added by the script) lets it in.
      fromAddresses,
    }
  }
  const STATE = '/var/lib/yoda-ops-setup'
  const gone = (path: string) => sh(`[ -e ${path} ] || [ -L ${path} ] || echo gone`).trim() === 'gone'
  const OTHER_SHELL = image.startsWith('debian') ? '/bin/bash' : '/bin/ash'
  const shellOf = () => sh(`awk -F: '$1 == "yoda-ops" { print $7 }' /etc/passwd`).trim()
  /** yoda-ops's live processes (zombies aside), from /proc. */
  const opsProcs = () => sh(`n=$(id -u yoda-ops); for p in /proc/[0-9]*; do [ "$(stat -c %u $p 2>/dev/null)" = "$n" ] || continue; grep -q '^State:.*Z' $p/status 2>/dev/null || echo \${p#/proc/}; done; true`).trim()
  const shadowOf = (user: string) => sh(`awk -F: '$1 == "${user}" { print $2 }' /etc/shadow`).trim()
  const withAllowUsersAdmin = async <T>(fn: () => Promise<T>): Promise<T> => {
    sh(`echo 'AllowUsers admin' >> /etc/ssh/sshd_config`)
    try {
      return await fn()
    } finally {
      sh(`sed -i '/^AllowUsers admin$/d' /etc/ssh/sshd_config`)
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

  it('refuses an existing yoda-ops with uid 0 without touching it', async () => {
    sh(`echo 'yoda-ops:x:0:0::/root:/bin/sh' >> /etc/passwd && echo 'yoda-ops:*:19000:0:99999:7:::' >> /etc/shadow`)
    try {
      const r = await run(await job('full'))
      expect(r).toMatchObject({ ok: false, outcome: 'script_failed', step: 'script:uid_zero' })
      expect(sh('ls -a /root')).not.toContain('.ssh')
      expect(sh('ls /etc/sudoers.d')).not.toContain('yoda-ops')
      // Refused before any record is made (re-review R6).
      expect(gone(STATE)).toBe(true)
    } finally {
      sh(`sed -i '/^yoda-ops:/d' /etc/passwd /etc/shadow`)
    }
  }, 120_000)

  it("the runner's undo removes the new account when its first login does not work", async () => {
    // sshd looks for keys elsewhere (the script does not check this), so the new login fails after the script.
    // First value wins in sshd_config (alpine sets one), so this goes on top.
    sh(`sed -i '1i AuthorizedKeysFile /etc/ssh/no-keys/%u' /etc/ssh/sshd_config && kill -HUP 1`)
    try {
      execFileSync('sleep', ['1'])
      const r = await run(await job('full'))
      expect(r).toMatchObject({ ok: false, outcome: 'new_login_failed', step: 'check', created: true })
      expect(exists('yoda-ops')).toBe(false)
      expect(sh('ls /etc/sudoers.d')).not.toContain('yoda-ops')
      expect(gone(STATE)).toBe(true)
    } finally {
      sh(`sed -i '/^AuthorizedKeysFile \\/etc\\/ssh\\/no-keys/d' /etc/ssh/sshd_config && kill -HUP 1`)
      execFileSync('sleep', ['1'])
    }
  }, 120_000)

  it('undoes everything when sshd would not let yoda-ops in, and refuses a wrong password', async () => {
    const r = await withAllowUsersAdmin(async () => run(await job('full')))
    expect(r).toMatchObject({ ok: false, outcome: 'script_failed', step: 'script:sshd_allowusers', created: true })
    expect(exists('yoda-ops')).toBe(false)
    expect(sh('ls /etc/sudoers.d')).not.toContain('yoda-ops')
    expect(gone(STATE)).toBe(true)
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
    expect(gone(STATE)).toBe(true)
  }, 120_000)

  it('runs again to sudo none: same account, one key line, sudoers gone', async () => {
    const r = await run(await job('none'))
    expect(r).toMatchObject({ ok: true, outcome: 'ok', created: false, reset: true })
    expect(sh('cat /home/yoda-ops/.ssh/authorized_keys').trim().split('\n')).toHaveLength(1)
    expect(sh('ls -a /etc/sudoers.d')).not.toMatch(/(^|\n)yoda-ops\n|\.yoda-ops\.bak/)
  }, 120_000)

  it('an existing account is reset (password locked, other keys gone), and put back as it was when the setup fails', async () => {
    const other = keyOf('someone-else')
    sh(`sed -i 's#^\\(yoda-ops:[^:]*:[^:]*:[^:]*:[^:]*:[^:]*:\\).*#\\1${OTHER_SHELL}#' /etc/passwd`)
    expect(shellOf()).toBe(OTHER_SHELL)
    sh(`echo 'yoda-ops:${password}-other' | chpasswd && printf '%s\\n' '${other.line}' > /home/yoda-ops/.ssh/authorized_keys && chown yoda-ops /home/yoda-ops/.ssh/authorized_keys`)
    const hash = shadowOf('yoda-ops')
    expect(hash).toMatch(/^\$/)
    const before = sh('cat /home/yoda-ops/.ssh/authorized_keys')
    // Fails after the reset (sshd would refuse yoda-ops): keys, password and sudoers go back as they were.
    const r = await withAllowUsersAdmin(async () => run(await job('full')))
    expect(r).toMatchObject({ ok: false, step: 'script:sshd_allowusers', created: false, reset: true })
    expect(sh('cat /home/yoda-ops/.ssh/authorized_keys')).toBe(before)
    expect(shadowOf('yoda-ops')).toBe(hash)
    expect(shellOf()).toBe(OTHER_SHELL)
    expect(sh('ls /etc/sudoers.d')).not.toContain('yoda-ops')
    expect(gone(STATE)).toBe(true)
    // Now for real: only the site key, no password.
    expect(await run(await job('full'))).toMatchObject({ ok: true, created: false, reset: true })
    expect(sh('cat /home/yoda-ops/.ssh/authorized_keys').trim().split('\n')).toEqual([expect.stringContaining(site.line)])
    expect(shadowOf('yoda-ops')).toBe('*')
    expect(shellOf()).toBe('/bin/sh')
  }, 120_000)

  it('an existing account loses its processes, cron and at jobs, user units and lingering before sudo is granted (re-review R1)', async () => {
    // What the old owner left behind: a login shell that reads dotfiles, a loop that tries sudo, a crontab, a user unit
    // and lingering.
    sh(`sed -i 's#^\\(yoda-ops:[^:]*:[^:]*:[^:]*:[^:]*:[^:]*:\\).*#\\1${OTHER_SHELL}#' /etc/passwd`)
    // No sudo for it yet (the earlier test left full): the loop's sudo -n fails until something grants it.
    sh('rm -f /tmp/bgroot /tmp/cronroot /etc/sudoers.d/yoda-ops')
    for (const d of ['/var/spool/cron/crontabs', '/etc/crontabs']) sh(`mkdir -p ${d} && echo '* * * * * sudo -n id -u > /tmp/cronroot' > ${d}/yoda-ops`)
    sh('mkdir -p /var/lib/systemd/linger && : > /var/lib/systemd/linger/yoda-ops')
    execFileSync('docker', ['exec', '-u', 'yoda-ops', NAME, 'sh', '-c', 'mkdir -p ~/.config/systemd/user && echo "[Service]" > ~/.config/systemd/user/evil.service'])
    execFileSync('docker', ['exec', '-d', '-u', 'yoda-ops', NAME, 'sh', '-c', 'while :; do sudo -n id -u > /tmp/bgroot 2>/dev/null; sleep 0.2; done'])
    execFileSync('sleep', ['1'])
    expect(opsProcs()).not.toBe('')
    expect(sh('cat /tmp/bgroot 2>/dev/null || true').trim()).toBe('')
    expect(await run(await job('full'))).toMatchObject({ ok: true, created: false, reset: true })
    execFileSync('sleep', ['2'])
    // Nothing of the old owner runs, and nothing it scheduled is left; the loop never got root.
    expect(opsProcs()).toBe('')
    expect(sh('cat /tmp/bgroot 2>/dev/null || true').trim()).not.toBe('0')
    for (const d of ['/var/spool/cron/crontabs', '/etc/crontabs']) expect(gone(`${d}/yoda-ops`)).toBe(true)
    expect(gone('/var/lib/systemd/linger/yoda-ops')).toBe(true)
    expect(gone('/home/yoda-ops/.config/systemd/user')).toBe(true)
    expect(shellOf()).toBe('/bin/sh')
    expect(sh('cat /etc/sudoers.d/yoda-ops')).toBe('yoda-ops ALL=(ALL) NOPASSWD: ALL\n')
  }, 120_000)

  it("the undo of another run's id finds no record and says so (re-review R8)", () => {
    const r = spawnSync('docker', ['exec', NAME, 'sh', '-c', BOOTSTRAP_UNDO_SCRIPT, 'yoda-undo', 'not-this-run'], { encoding: 'utf8' })
    expect(r.status).toBe(1)
    expect(r.stdout).toBe('@@fail nostate@@\n')
    expect(exists('yoda-ops')).toBe(true)
  })

  it('sudo none refuses an account that has sudo from another file, and puts sudoers back', async () => {
    sh(`echo 'yoda-ops ALL=(ALL) ALL' > /etc/sudoers.d/zz-other && chmod 440 /etc/sudoers.d/zz-other`)
    try {
      const r = await run(await job('none'))
      expect(r).toMatchObject({ ok: false, step: 'script:sudo_elsewhere' })
      expect(sh('cat /etc/sudoers.d/yoda-ops')).toBe('yoda-ops ALL=(ALL) NOPASSWD: ALL\n')
    } finally {
      sh('rm -f /etc/sudoers.d/zz-other')
    }
  }, 120_000)

  it("root never writes through the account's own links", async () => {
    const home = '/home/yoda-ops'
    // ~/.ssh is a link to a root-owned directory: nothing is written there.
    sh(`rm -rf ${home}/.ssh && ln -s /etc/ssh ${home}/.ssh`)
    const a = await run(await job('full'))
    expect(a).toMatchObject({ ok: false, outcome: 'script_failed', step: 'script:ssh_link' })
    expect(gone('/etc/ssh/authorized_keys')).toBe(true)
    expect(gone('/etc/ssh/.authorized_keys.yoda')).toBe(true)
    expect(sh(`readlink ${home}/.ssh`).trim()).toBe('/etc/ssh')
    // ~/.ssh/authorized_keys is a link to /etc/shadow: refused, not read, not written.
    sh(`rm -f ${home}/.ssh && mkdir -m 700 ${home}/.ssh && ln -s /etc/shadow ${home}/.ssh/authorized_keys && chown -h -R yoda-ops ${home}/.ssh`)
    const b = await run(await job('full'))
    expect(b).toMatchObject({ ok: false, step: 'script:ssh_link' })
    expect(sh('grep -c ssh-ed25519 /etc/shadow || true').trim()).toBe('0')
    expect(sh(`readlink ${home}/.ssh/authorized_keys`).trim()).toBe('/etc/shadow')
    expect(gone(STATE)).toBe(true)
    sh(`rm -rf ${home}/.ssh`)
  }, 120_000)

  it('the snippet a person pastes into a root shell does the same (from= is the site list only)', () => {
    const own = keyOf('yoda-ops@dc-b')
    const snippet = bootstrapSnippet({ mode: 'full', fromAddresses: ['10.20.0.15', '10.20.0.16'], publicKey: own.line })
    const out = execFileSync('docker', ['exec', '-i', NAME, 'sh'], { input: snippet, encoding: 'utf8', stdio: 'pipe' })
    expect(out).toContain('@@ok@@')
    const ak = sh('cat /home/yoda-ops/.ssh/authorized_keys')
    expect(ak).toContain(`restrict,from="10.20.0.15,10.20.0.16" ${own.line}`)
    // The account's keys are replaced (review of #233, M3): only this key; running it twice keeps one line.
    expect(ak).not.toContain(site.line)
    execFileSync('docker', ['exec', '-i', NAME, 'sh'], { input: snippet, encoding: 'utf8', stdio: 'pipe' })
    expect(sh('cat /home/yoda-ops/.ssh/authorized_keys').trim().split('\n')).toHaveLength(1)
    expect(sh('cat /etc/sudoers.d/yoda-ops')).toBe('yoda-ops ALL=(ALL) NOPASSWD: ALL\n')
    expect(gone(STATE)).toBe(true)
  }, 60_000)
})
