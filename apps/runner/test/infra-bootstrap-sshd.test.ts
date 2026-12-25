import { execFileSync, spawnSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { BOOTSTRAP_UNDO_SCRIPT, OPS_USER, REMOVE_OPS_KEY_ONLY, REMOVE_OPS_SCRIPT, b64Decode, opsCommands, bootstrapAad, bootstrapSnippet, ed25519OpenSshPrivateKey, ed25519PublicLine, parseKnownHostsLine, parsePublicKeyLine, publicKeyFingerprint, sealAad, sealTo, sha256Fingerprint, type BundleHost, type ReportSshJobInput, type SshJob } from '@yoda/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_TOOLS, probeAuthMethods, scanHostKeys } from '../src/infra/ssh/exec.js'
import { memoryGenerations } from '../src/infra/ssh/generations.js'
import { runSshJob, type SshJobDeps } from '../src/infra/ssh/jobs.js'
import { loadOrCreateRunnerKey } from '../src/infra/ssh/keys.js'
import { tempDir } from './helpers.js'

/**
 * Add server (1.115.0) against a real sshd in throwaway local containers on 127.0.0.1 (never a real server): the
 * one-time password login, the runner's own script as root through sudo (alpine: busybox adduser and chpasswd;
 * debian: useradd and usermod), `from=` with the runner's own address, sudo full and none, the undo when sshd would
 * refuse yoda-ops, and the copy-paste snippet. Re-check of #233, N-A: an existing yoda-ops that Yoda did not make is
 * refused untouched (even one made by hand again with the old uid); the one an earlier run made is used again and put
 * back as it was when the setup fails. uid 0 is refused; root never writes through the account's own links; sudo none
 * refuses an account with sudo granted elsewhere; the snippet run by yoda-ops itself is refused (N-B). Runs only with
 * YODA_SSHD_TEST=1 and docker.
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
    // /home on a tmpfs: it has birth times (overlayfs reports none), so the F1/R4 birth-time checks run where stat has %W.
    execFileSync('docker', ['create', '--name', NAME, '--tmpfs', '/home:mode=755', '--tmpfs', '/full:size=256k,mode=755', '-p', '127.0.0.1::22', image, 'sh', '/setup/setup.sh'], { stdio: 'pipe' })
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
    // The container listens on this machine: the loopback refusal (re-check A9) is the one thing these tests turn off.
    deps = { key, tools: DEFAULT_TOOLS, parallel: 1, log: () => undefined, generations: memoryGenerations(), addressRefused: () => false }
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
  /** Only the record that Yoda made yoda-ops is left in the state folder (no run's own record). */
  const onlyRecord = () => sh(`ls -A ${STATE}`).trim() === 'account.made' && sh(`stat -c %u ${STATE}/account.made`).trim() === '0'
  const byHand = image.startsWith('debian') ? 'useradd -m -s /bin/sh yoda-ops' : 'adduser -D -s /bin/sh yoda-ops'
  const removeOps = 'userdel -r yoda-ops 2>/dev/null || deluser --remove-home yoda-ops'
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
    // 1.120.0: a wrong password is said as such (the server offers passwords), with the methods it offered.
    expect(await run(await job('full', { password: `${password}-wrong` }))).toMatchObject({ ok: false, outcome: 'wrong_password', step: 'login', authMethods: expect.arrayContaining(['password']) })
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
    expect(onlyRecord()).toBe(true)
    expect(sh(`cat ${STATE}/account.made`)).toMatch(new RegExp(`^${sh('id -u yoda-ops').trim()} [0-9]+ (-|[0-9]+) /home/yoda-ops\n$`))
  }, 120_000)

  it('the account an earlier run made is not used again once it has a password (final check of #233, F1)', async () => {
    expect(shadowOf('yoda-ops')).toBe('*')
    sh(`echo 'yoda-ops:${password}-other' | chpasswd`)
    const set = shadowOf('yoda-ops')
    expect(await run(await job('full'))).toMatchObject({ ok: false, step: 'script:exists' })
    expect(shadowOf('yoda-ops')).toBe(set)
    // Locked again as the wizard left it: used again (next test).
    sh(`usermod -p '*' yoda-ops 2>/dev/null || echo 'yoda-ops:*' | chpasswd -e`)
    expect(shadowOf('yoda-ops')).toBe('*')
  }, 120_000)

  it('runs again to sudo none: the account an earlier run made is used again, one key line, sudoers gone', async () => {
    // A record written by 1.115.0 (uid, inode, home: no birth time) is taken, and written again with it (review of #234, N2).
    const four = sh(`cat ${STATE}/account.made`)
    sh(`awk '{ print $1, $2, $4 }' ${STATE}/account.made > /tmp/yoda-r && cat /tmp/yoda-r > ${STATE}/account.made && rm -f /tmp/yoda-r`)
    expect(sh(`cat ${STATE}/account.made`).trim().split(' ')).toHaveLength(3)
    // R4 (re-review of #234): where the home has a birth time, a 3-field record older than the home is not taken (the
    // home was made again after the record); without one (busybox stat, overlayfs) the inode decides, as before.
    if (image.startsWith('debian')) expect(four.split(' ')[2]).toMatch(/^[0-9]+$/)
    if (four.split(' ')[2] !== '-') {
      sh(`touch -d '2000-01-01 00:00:00' ${STATE}/account.made`)
      expect(await run(await job('none'))).toMatchObject({ ok: false, step: 'script:exists' })
      sh(`touch ${STATE}/account.made`)
    }
    const r = await run(await job('none'))
    expect(r).toMatchObject({ ok: true, outcome: 'ok', created: false })
    expect(sh(`cat ${STATE}/account.made`)).toBe(four)
    expect(sh('cat /home/yoda-ops/.ssh/authorized_keys').trim().split('\n')).toHaveLength(1)
    expect(sh('ls -a /etc/sudoers.d')).not.toMatch(/(^|\n)yoda-ops\n|\.yoda-ops\.bak/)
    expect(onlyRecord()).toBe(true)
  }, 120_000)

  it('the account an earlier run made is put back as it was when the setup fails', async () => {
    const other = keyOf('someone-else')
    execFileSync('docker', ['exec', '-u', 'yoda-ops', NAME, 'sh', '-c', `printf '%s\\n' '${other.line}' >> ~/.ssh/authorized_keys`])
    const before = sh('cat /home/yoda-ops/.ssh/authorized_keys')
    expect(before.trim().split('\n')).toHaveLength(2)
    const r = await withAllowUsersAdmin(async () => run(await job('full')))
    expect(r).toMatchObject({ ok: false, step: 'script:sshd_allowusers', created: false })
    expect(sh('cat /home/yoda-ops/.ssh/authorized_keys')).toBe(before)
    expect(shadowOf('yoda-ops')).toBe('*')
    expect(sh('ls /etc/sudoers.d')).not.toContain('yoda-ops')
    expect(exists('yoda-ops')).toBe(true)
    expect(onlyRecord()).toBe(true)
    // Now for real: only the site key.
    expect(await run(await job('full'))).toMatchObject({ ok: true, created: false })
    expect(sh('cat /home/yoda-ops/.ssh/authorized_keys').trim().split('\n')).toEqual([expect.stringContaining(site.line)])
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
    expect(onlyRecord()).toBe(true)
    sh(`rm -rf ${home}/.ssh`)
  }, 120_000)

  it('the snippet run through sudo by yoda-ops itself is refused (re-check of #233, N-B)', () => {
    expect(sh('cat /etc/sudoers.d/yoda-ops')).toBe('yoda-ops ALL=(ALL) NOPASSWD: ALL\n')
    const snippet = bootstrapSnippet({ mode: 'full', fromAddresses: ['10.20.0.15'], publicKey: site.line })
    const r = spawnSync('docker', ['exec', '-i', '-u', 'yoda-ops', NAME, 'sudo', '-n', 'sh'], { input: snippet, encoding: 'utf8' })
    expect(r.stdout).toBe('@@fail self@@\n')
    expect(onlyRecord()).toBe(true)
  }, 60_000)

  it('refuses a yoda-ops that Yoda did not make, untouched, even one made by hand again with the old uid (re-check of #233, N-A)', async () => {
    const oldUid = sh('id -u yoda-ops').trim()
    sh(removeOps)
    // Made by hand (the old runbook), with a password, a key and sudo of its own; its owner leaves a setuid copy of sh.
    sh(`${byHand} && echo 'yoda-ops:${password}-other' | chpasswd && echo 'yoda-ops ALL=(ALL) ALL' > /etc/sudoers.d/yoda-ops && chmod 440 /etc/sudoers.d/yoda-ops`)
    const other = keyOf('old-runbook')
    execFileSync('docker', ['exec', '-u', 'yoda-ops', NAME, 'sh', '-c', `mkdir -m 700 -p ~/.ssh && printf '%s\\n' '${other.line}' > ~/.ssh/authorized_keys && cp /bin/sh /tmp/.p && chmod 4755 /tmp/.p`])
    // The same uid as the account Yoda made (the record's uid matches; its home does not).
    expect(sh('id -u yoda-ops').trim()).toBe(oldUid)
    const hash = shadowOf('yoda-ops')
    const ak = sh('cat /home/yoda-ops/.ssh/authorized_keys')
    const sudoers = sh('cat /etc/sudoers.d/yoda-ops')
    const record = sh(`cat ${STATE}/account.made`)
    const untouched = () => {
      expect(shadowOf('yoda-ops')).toBe(hash)
      expect(sh('cat /home/yoda-ops/.ssh/authorized_keys')).toBe(ak)
      expect(sh('cat /etc/sudoers.d/yoda-ops')).toBe(sudoers)
      expect(sh(`cat ${STATE}/account.made`)).toBe(record)
      expect(sh(`ls -A ${STATE}`).trim()).toBe('account.made')
    }
    for (const mode of ['full', 'none'] as const) {
      const r = await run(await job(mode))
      expect(r).toMatchObject({ ok: false, outcome: 'script_failed', step: 'script:exists' })
      expect(r.created).toBeUndefined()
      untouched()
    }
    // The snippet refuses it too.
    const snippet = bootstrapSnippet({ mode: 'full', fromAddresses: ['10.20.0.15'], publicKey: site.line })
    const out = spawnSync('docker', ['exec', '-i', NAME, 'sh'], { input: snippet, encoding: 'utf8' })
    expect([out.status, out.stdout]).toEqual([1, '@@fail exists@@\n'])
    untouched()
    // With no record at all, too.
    sh(`rm -f ${STATE}/account.made && rmdir ${STATE}`)
    expect(await run(await job('full'))).toMatchObject({ ok: false, step: 'script:exists' })
    expect(gone(STATE)).toBe(true)
    // Once the admin removes it, the wizard makes its own again.
    sh(`${removeOps}; rm -f /etc/sudoers.d/yoda-ops /tmp/.p`)
    expect(await run(await job('full'))).toMatchObject({ ok: true, created: true })
    expect(onlyRecord()).toBe(true)
  }, 180_000)

  it('the snippet a person pastes into a root shell does the same (from= is the site list only)', () => {
    const own = keyOf('yoda-ops@dc-b')
    const snippet = bootstrapSnippet({ mode: 'full', fromAddresses: ['10.20.0.15', '10.20.0.16'], publicKey: own.line })
    const out = execFileSync('docker', ['exec', '-i', NAME, 'sh'], { input: snippet, encoding: 'utf8', stdio: 'pipe' })
    expect(out).toContain('@@ok@@')
    const ak = sh('cat /home/yoda-ops/.ssh/authorized_keys')
    expect(ak).toContain(`restrict,from="10.20.0.15,10.20.0.16" ${own.line}`)
    // The account the wizard made is used again with only this key; running it twice keeps one line.
    expect(ak).not.toContain(site.line)
    execFileSync('docker', ['exec', '-i', NAME, 'sh'], { input: snippet, encoding: 'utf8', stdio: 'pipe' })
    expect(sh('cat /home/yoda-ops/.ssh/authorized_keys').trim().split('\n')).toHaveLength(1)
    expect(sh('cat /etc/sudoers.d/yoda-ops')).toBe('yoda-ops ALL=(ALL) NOPASSWD: ALL\n')
    expect(onlyRecord()).toBe(true)
  }, 60_000)
  // --- 1.120.0 -------------------------------------------------------------------------------------------------------
  const sshdSet = (lines: string[]) => {
    // First value wins in sshd_config: on top, marked, then sshd reads it again.
    for (const l of [...lines].reverse()) sh(`sed -i '1i ${l} # yoda-test' /etc/ssh/sshd_config`)
    sh('kill -HUP 1')
    execFileSync('sleep', ['1'])
  }
  const sshdReset = () => {
    sh(`sed -i '/# yoda-test$/d' /etc/ssh/sshd_config && kill -HUP 1`)
    execFileSync('sleep', ['1'])
  }
  const sealedSite = () => sealTo(deps.key.publicKey, { kind: 'ssh_key', privateKey: site.pem }, sealAad(ID(40), 'ssh_key', deps.key.fingerprint, 1))
  /** The address this runner reaches the container from (as sshd sees it), from the from= list the script wrote. */
  let client = ''

  it('reads the login methods with no credential, and keeps the scan as it was', async () => {
    const { keys } = await scanHostKeys('127.0.0.1', port, DEFAULT_TOOLS)
    expect(keys.length).toBeGreaterThan(0)
    expect(await probeAuthMethods('127.0.0.1', port, 'admin', keys, DEFAULT_TOOLS)).toEqual(expect.arrayContaining(['publickey', 'password']))
    const r = (await runSshJob(deps, { id: ID(91), kind: 'scan_host_key', hosts: [{ assetId: ID(1), address: '127.0.0.1', port, probeUser: 'admin' }] })) as Extract<ReportSshJobInput, { kind: 'scan_host_key' }>
    expect(r.hosts[0]).toMatchObject({ authMethods: expect.arrayContaining(['password']) })
    // A key that is not the server's: the probe does not get past the host key.
    expect(await probeAuthMethods('127.0.0.1', port, 'admin', [{ algorithm: 'ssh-ed25519', key: keyOf('not-the-host').line.split(' ')[1]!, fingerprint: 'x' }], DEFAULT_TOOLS)).toBeNull()
  }, 60_000)

  it('a server with passwords off says so (not "wrong password"), and the probe shows it', async () => {
    sshdSet(['PasswordAuthentication no', 'KbdInteractiveAuthentication no'])
    try {
      const { keys } = await scanHostKeys('127.0.0.1', port, DEFAULT_TOOLS)
      expect(await probeAuthMethods('127.0.0.1', port, 'admin', keys, DEFAULT_TOOLS)).toEqual(['publickey'])
      expect(await run(await job('full'))).toMatchObject({ ok: false, outcome: 'passwords_off', step: 'login', authMethods: ['publickey'] })
    } finally {
      sshdReset()
    }
  }, 60_000)

  it.runIf(image.startsWith('debian'))('keyboard-interactive with one plain password question gets the password (the runner moves to it by itself)', async () => {
    sshdSet(['PasswordAuthentication no', 'KbdInteractiveAuthentication yes', 'UsePAM yes'])
    try {
      const { keys } = await scanHostKeys('127.0.0.1', port, DEFAULT_TOOLS)
      expect(await probeAuthMethods('127.0.0.1', port, 'admin', keys, DEFAULT_TOOLS)).toEqual(expect.arrayContaining(['keyboard-interactive']))
      const j = await job('full')
      expect(await run(j)).toMatchObject({ ok: true, outcome: 'ok', checks: { newLogin: true, sudo: true, restricted: true } })
      // A wrong one is still a wrong password.
      expect(await run({ ...(await job('full', { password: `${password}-wrong` })), authMethod: 'keyboard-interactive' })).toMatchObject({ ok: false, outcome: 'wrong_password' })
    } finally {
      sshdReset()
    }
  }, 120_000)

  it.runIf(image.startsWith('debian'))('keyboard-interactive asking something else (an expired password) is not answered, and the question is reported', async () => {
    sshdSet(['PasswordAuthentication no', 'KbdInteractiveAuthentication yes', 'UsePAM yes'])
    sh('chage -d 0 admin')
    try {
      const r = await run({ ...(await job('full')), authMethod: 'keyboard-interactive' })
      expect(r).toMatchObject({ ok: false, outcome: 'prompt_refused', step: 'login' })
      expect(r.prompt).toMatch(/password/i)
      expect(r.prompt).not.toMatch(/^password:$/i)
    } finally {
      sh('chage -d "$(date +%Y-%m-%d)" admin')
      sshdReset()
    }
  }, 120_000)

  it('Yoda checks its own work, and a wrong password then the right one works (retry is safe to repeat)', async () => {
    expect(await run(await job('full', { password: `${password}-wrong` }))).toMatchObject({ ok: false, outcome: 'wrong_password' })
    const r = await run(await job('full'))
    expect(r).toMatchObject({ ok: true, outcome: 'ok', checks: { newLogin: true, sudo: true, restricted: true } })
    client = /from="203\.0\.113\.7,([0-9a-f.:]+)"/.exec(sh('cat /home/yoda-ops/.ssh/authorized_keys'))![1]!
    const f = (await runSshJob(deps, { id: ID(92), kind: 'facts', sets: ['system'], hosts: [{ ...opsHost(), login: { ...opsHost().login, blob: await sealedSite() } }], skipped: [], selfCheck: true })) as Extract<ReportSshJobInput, { kind: 'facts' }>
    expect(f.hosts[0]).toMatchObject({ outcome: 'ok', selfCheck: { account: true, sudo: true, restricted: true } })
  }, 180_000)

  it('key-only: the command run on the server (twice) makes yoda-ops; the login check and the self-check pass; removal takes it off', async () => {
    sh(`${removeOps}; rm -rf ${STATE}; rm -f /etc/sudoers.d/yoda-ops`)
    sshdSet(['PasswordAuthentication no', 'KbdInteractiveAuthentication no'])
    try {
      const cmd = opsCommands({ mode: 'full', fromAddresses: [client], publicKey: site.line, address: '127.0.0.1', port, user: 'admin' })
      expect(cmd.onServer).not.toMatch(/PRIVATE KEY/)
      // In a root session the person already has (sudo is there and lets root in without a password).
      for (let i = 0; i < 2; i++) expect(execFileSync('docker', ['exec', '-i', NAME, 'sh'], { input: cmd.onServer, encoding: 'utf8', stdio: 'pipe' })).toContain('@@ok@@')
      expect(sh('cat /home/yoda-ops/.ssh/authorized_keys').trim().split('\n')).toEqual([`restrict,from="${client}" ${site.line.split(' ').slice(0, 2).join(' ')} yoda-ops`])
      const login = { ...opsHost(), login: { ...opsHost().login, blob: await sealedSite() } }
      const t = (await runSshJob(deps, { id: ID(93), kind: 'test_login', hosts: [login], skipped: [] })) as Extract<ReportSshJobInput, { kind: 'test_login' }>
      expect(t.hosts[0]).toMatchObject({ outcome: 'ok' })
      const f = (await runSshJob(deps, { id: ID(94), kind: 'facts', sets: ['system'], hosts: [login], skipped: [], selfCheck: true })) as Extract<ReportSshJobInput, { kind: 'facts' }>
      expect(f.hosts[0]).toMatchObject({ outcome: 'ok', selfCheck: { account: true, sudo: true, restricted: true } })

      // Retire or delete: yoda-ops, its sudo and its key come off. A process still running as yoda-ops is stopped
      // (security review of #280, S5), and the report says "being removed", not "removed", while it runs.
      const uid = sh(`id -u ${OPS_USER}`).trim()
      execFileSync('docker', ['exec', '-d', '-u', OPS_USER, NAME, 'sleep', '600'])
      const procsOf = () => Number(sh(`n=0; for p in /proc/[0-9]*; do [ "$(stat -c %u $p 2>/dev/null)" = ${uid} ] && n=$((n+1)); done; echo $n`).trim())
      expect(procsOf()).toBeGreaterThan(0)
      const rm = (await runSshJob(deps, { id: ID(95), kind: 'remove_ops', host: login })) as Extract<ReportSshJobInput, { kind: 'remove_ops' }>
      expect(rm).toMatchObject({ ok: true, outcome: 'removed', keyRemoved: true, sudoRemoved: true, accountRemoved: false, accountRemoving: true })
      let left = true
      for (let i = 0; i < 30 && left; i++) {
        execFileSync('sleep', ['1'])
        left = exists(OPS_USER)
      }
      expect(left).toBe(false)
      expect(procsOf()).toBe(0)
      expect(sh('ls /tmp').trim().split('\n').filter((f) => f.startsWith('yoda-ops-remove'))).toEqual([])
      expect(sh('ls /etc/sudoers.d')).not.toContain(OPS_USER)
      // Gone: a second removal cannot log in, and says so.
      expect(await runSshJob(deps, { id: ID(96), kind: 'remove_ops', host: login })).toMatchObject({ ok: false, outcome: 'auth_failed' })
    } finally {
      sshdReset()
    }
  }, 180_000)

  it('a yoda-ops made by hand keeps its account and home; only the sudo file and the site key line come off (S5)', async () => {
    sh(`${removeOps}; rm -rf ${STATE}; rm -f /etc/sudoers.d/yoda-ops`)
    const own = keyOf('their-own')
    // A password of its own (a locked account takes no key logins on Alpine's sshd).
    sh(`${byHand} && echo 'yoda-ops:${password}-other' | chpasswd && echo 'yoda-ops ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/yoda-ops && chmod 440 /etc/sudoers.d/yoda-ops`)
    execFileSync('docker', ['exec', '-u', OPS_USER, NAME, 'sh', '-c', `mkdir -m 700 -p ~/.ssh && printf '%s\\n%s\\n' '${own.line}' 'restrict,from="${client}" ${site.line}' > ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys && echo mine > ~/keep.txt`])
    const login = { ...opsHost(), login: { ...opsHost().login, blob: await sealedSite() } }
    const rm = (await runSshJob(deps, { id: ID(97), kind: 'remove_ops', host: login })) as Extract<ReportSshJobInput, { kind: 'remove_ops' }>
    expect(rm).toMatchObject({ ok: true, outcome: 'account_kept', keyRemoved: true, sudoRemoved: true, accountRemoved: false, accountRemoving: false })
    execFileSync('sleep', ['5'])
    expect(exists(OPS_USER)).toBe(true)
    expect(sh('cat /home/yoda-ops/keep.txt')).toBe('mine\n')
    expect(sh('cat /home/yoda-ops/.ssh/authorized_keys')).toBe(`${own.line}\n`)
    expect(sh('ls /etc/sudoers.d')).not.toContain(OPS_USER)
    sh(`${removeOps}`)
  }, 120_000)

  it('the site key line comes off only when it really can: a full disk, a .ssh it cannot write, umask 002 (re-check A2)', () => {
    sh(`${removeOps}; rm -rf ${STATE} /full/*; rm -f /etc/sudoers.d/yoda-ops`)
    const own = keyOf('their-own')
    const blob = site.line.split(' ')[1]!
    const lines = `${own.line}\nrestrict ${site.line}\n`
    const home = '/full/yoda-ops'
    const make = image.startsWith('debian') ? `useradd -m -d ${home} -s /bin/sh yoda-ops` : `adduser -D -h ${home} -s /bin/sh yoda-ops`
    sh(`${make} && echo 'yoda-ops ALL=(ALL) NOPASSWD: ALL' > /etc/sudoers.d/yoda-ops && chmod 440 /etc/sudoers.d/yoda-ops`)
    const reset = () => {
      sh(`rm -f /full/fill; chmod 700 ${home}/.ssh 2>/dev/null; true`)
      execFileSync('docker', ['exec', '-i', '-u', OPS_USER, NAME, 'sh', '-c', 'mkdir -m 700 -p ~/.ssh && cat > ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys'], { input: lines })
      sh('echo "yoda-ops ALL=(ALL) NOPASSWD: ALL" > /etc/sudoers.d/yoda-ops && chmod 440 /etc/sudoers.d/yoda-ops')
    }
    const ak = () => sh(`cat ${home}/.ssh/authorized_keys`)
    const fill = () => sh('dd if=/dev/zero of=/full/fill bs=1k count=1024 2>/dev/null; true')
    const root = (umask = '022') => spawnSync('docker', ['exec', '-i', NAME, 'sh', '-c', `umask ${umask}; exec sh -s -- ${blob}`], { input: REMOVE_OPS_SCRIPT, encoding: 'utf8' }).stdout
    const self = (umask = '022') => spawnSync('docker', ['exec', '-i', '-u', OPS_USER, NAME, 'sh', '-c', `umask ${umask}; exec sh -s -- ${blob}`], { input: REMOVE_OPS_KEY_ONLY, encoding: 'utf8' }).stdout
    try {
      // A full disk: nothing is lost, and nothing says it went.
      reset()
      fill()
      let out = root()
      expect(out).not.toContain('@@ok@@')
      expect(out).not.toContain('@@key_removed@@')
      expect(ak()).toBe(lines)
      reset()
      fill()
      expect(self()).not.toContain('@@key_removed@@')
      expect(ak()).toBe(lines)
      // A .ssh folder the account cannot write: the same.
      reset()
      sh(`chmod 500 ${home}/.ssh`)
      out = root()
      expect(out).not.toContain('@@ok@@')
      expect(out).not.toContain('@@key_removed@@')
      expect(sh(`cat ${home}/.ssh/authorized_keys`)).toBe(lines)
      // umask 002: the file written back is still the account's alone.
      reset()
      out = root('002')
      expect(out).toContain('@@account_kept@@\n@@ok@@')
      expect(ak()).toBe(`${own.line}\n`)
      expect(sh(`stat -c %a ${home}/.ssh/authorized_keys`).trim()).toBe('600')
      reset()
      expect(self('002')).toContain('@@key_removed@@')
      expect(ak()).toBe(`${own.line}\n`)
      expect(sh(`stat -c %a ${home}/.ssh/authorized_keys`).trim()).toBe('600')
    } finally {
      sh(`rm -f /full/fill; ${removeOps}; rm -rf /full/*; rm -f /etc/sudoers.d/yoda-ops`)
    }
  }, 120_000)

  it('key-only from the person\'s own computer: their own key, sudo asking for their password on the terminal', async () => {
    sh(`${removeOps}; rm -rf ${STATE}; rm -f /etc/sudoers.d/yoda-ops`)
    const own = keyOf('person@laptop')
    sh(`mkdir -p /home/admin/.ssh && echo '${own.line}' > /home/admin/.ssh/authorized_keys && chown -R admin /home/admin/.ssh && chmod 700 /home/admin/.ssh && chmod 600 /home/admin/.ssh/authorized_keys`)
    const home = join(tmp.dir, 'person')
    execFileSync('mkdir', ['-p', join(home, 'bin')])
    writeFileSync(join(home, 'id'), own.pem, { mode: 0o600 })
    // The person's ssh, with this test's own key and known_hosts only (never the Mac user's ~/.ssh).
    writeFileSync(join(home, 'bin', 'ssh'), `#!/bin/sh\nexec /usr/bin/ssh -F /dev/null -o UserKnownHostsFile=${join(home, 'known')} -o StrictHostKeyChecking=no -o IdentitiesOnly=yes -o IdentityAgent=none -i ${join(home, 'id')} "$@"\n`, { mode: 0o700 })
    const cmd = opsCommands({ mode: 'full', fromAddresses: [client], publicKey: site.line, address: '127.0.0.1', port, user: 'admin' }).fromComputer
    // A terminal for sudo's question: python's pty answers it with the person's password once asked.
    const driver = `import os,pty,sys,select
pid,fd=pty.fork()
if pid==0:
    os.execvp('sh',['sh','-c',sys.stdin.read() if False else os.environ['CMD']])
out=b'';sent=False
while True:
    r,_,_=select.select([fd],[],[],60)
    if not r: break
    try: d=os.read(fd,4096)
    except OSError: break
    if not d: break
    out+=d
    if not sent and b'assword' in out.split(b'@@')[-1][-200:]:
        os.write(fd,(os.environ['PW']+'\\n').encode()); sent=True
sys.stdout.write(out.decode('utf8','replace'))
`
    const res = spawnSync('python3', ['-c', driver], { env: { PATH: `${join(home, 'bin')}:/usr/bin:/bin`, HOME: home, CMD: cmd, PW: password }, encoding: 'utf8', timeout: 120_000 })
    expect(res.stdout).toContain('@@ok@@')
    expect(sh('cat /home/yoda-ops/.ssh/authorized_keys').trim()).toBe(`restrict,from="${client}" ${site.line.split(' ').slice(0, 2).join(' ')} yoda-ops`)
    expect(sh('ls -a /home/admin')).not.toContain('.yoda-ops-setup.sh')
  }, 180_000)
})
