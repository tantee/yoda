import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ed25519OpenSshPrivateKey,
  ed25519PublicLine,
  FACT_SCHEMAS,
  openSeal,
  parsePublicKeyLine,
  publicKeyFingerprint,
  sealAad,
  sealTo,
  sha256Fingerprint,
  type BundleHost,
  type ReportSshJobInput,
  type SshJob,
} from '@yoda/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { agentKeyFields, AgentError } from '../src/infra/ssh/agent.js'
import { classifyFailure, hostKeyAlgorithms, type SshTools } from '../src/infra/ssh/exec.js'
import { parseContainers, parsePackages, parseServices, parseStorage, parseSystem, parseWeb } from '../src/infra/ssh/facts.js'
import { fileGenerations, generationsPath, memoryGenerations } from '../src/infra/ssh/generations.js'
import { bundleHostProblem, factCommand, runSshJob, sshOnce, sshSetup, type SshJobDeps } from '../src/infra/ssh/jobs.js'
import { loadOrCreateRunnerKey } from '../src/infra/ssh/keys.js'
import { tempDir } from './helpers.js'

/**
 * Server operations over SSH on the runner. Nothing here connects anywhere: `ssh` and `ssh-keyscan` are small local
 * scripts that answer from fixtures and record what they were given.
 */

const ID = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`
let tmp: ReturnType<typeof tempDir>
beforeEach(() => {
  tmp = tempDir()
})
afterEach(() => tmp.remove())

function newKey(comment = 'yoda-ops@site'): { pem: string; line: string } {
  const { privateKey } = generateKeyPairSync('ed25519')
  const jwk = privateKey.export({ format: 'jwk' }) as { d: string; x: string }
  const seed = Buffer.from(jwk.d, 'base64url')
  const pub = Buffer.from(jwk.x, 'base64url')
  return { pem: ed25519OpenSshPrivateKey(seed, pub, comment), line: ed25519PublicLine(pub, comment) }
}

const SYSTEM_OUT = `@@hostname@@
web-01
@@os@@
PRETTY_NAME="Ubuntu 22.04.4 LTS"
ID=ubuntu
VERSION_ID="22.04"
@@kernel@@
5.15.0-105-generic
@@arch@@
x86_64
@@uptime@@
86400.55 12345.00
@@cpus@@
4
@@mem@@
MemTotal:        8040000 kB
@@timesync@@
yes
@@virt@@
kvm
@@end@@`

const PACKAGES_OUT = `@@upgradable@@
Listing...
openssl/jammy-updates,jammy-security 3.0.2-0ubuntu1.15 amd64 [upgradable from: 3.0.2-0ubuntu1.14]
curl/jammy-updates 7.81.0-1ubuntu1.16 amd64 [upgradable from: 7.81.0-1ubuntu1.15]
@@held@@
docker-ce
@@reboot@@
yes
@@rebootpkgs@@
linux-image-5.15.0-106-generic
linux-image-5.15.0-106-generic
@@lastapt@@
Start-Date: 2026-12-01  06:25:01
@@df@@
Filesystem     1048576-blocks  Used Available Capacity Mounted on
/dev/sda1             50000 30000     20000      60% /
/dev/sda2               900   500       400      56% /boot
@@end@@`

describe('fact parsers', () => {
  it('reads the system and package sets into the listed fields only', () => {
    const sys = parseSystem(SYSTEM_OUT)
    expect(sys).toEqual({
      hostname: 'web-01',
      os: { id: 'ubuntu', versionId: '22.04', prettyName: 'Ubuntu 22.04.4 LTS' },
      kernel: '5.15.0-105-generic',
      arch: 'x86_64',
      uptimeSeconds: 86401,
      cpus: 4,
      memoryMb: 7852,
      timeSynced: true,
      virtualization: 'kvm',
    })
    expect(FACT_SCHEMAS.system.parse(sys)).toEqual(sys)
    const pk = parsePackages(PACKAGES_OUT)
    expect(pk).toMatchObject({ upgradable: 2, security: 1, held: ['docker-ce'], rebootRequired: true, rebootPackages: ['linux-image-5.15.0-106-generic'], lastAptAt: '2026-12-01  06:25:01', freeMb: { var: 20000, boot: 400 } })
    expect(pk.list[0]).toEqual({ name: 'openssl', from: '3.0.2-0ubuntu1.14', to: '3.0.2-0ubuntu1.15', security: true })
    expect(FACT_SCHEMAS.packages.safeParse(pk).success).toBe(true)
    // An empty or missing section is not an error: the fields are empty.
    expect(parseSystem('@@end@@')).toMatchObject({ hostname: '', uptimeSeconds: null, cpus: null, timeSynced: null })
  })

  it('reads services, containers (no inspect), storage (cifs passwords hidden) and nginx (secret lines only counted)', () => {
    const sv = parseServices(`@@failed@@
nginx.service loaded failed failed A high performance web server
@@running@@
23
@@enabled@@
40
@@listen@@
tcp LISTEN 0 511 0.0.0.0:443 0.0.0.0:* users:(("nginx",pid=1,fd=6))
tcp LISTEN 0 128 [::]:22 [::]:* users:(("sshd",pid=2,fd=4))
@@end@@`)
    expect(sv).toEqual({
      failed: ['nginx.service'],
      running: 23,
      enabled: 40,
      listening: [
        { proto: 'tcp', address: '0.0.0.0', port: 443, process: 'nginx' },
        { proto: 'tcp', address: '[::]', port: 22, process: 'sshd' },
      ],
    })
    const ct = parseContainers(`@@docker@@
27.1.1
@@composels@@
[{"Name":"pacs","Status":"running(3)","ConfigFiles":"/opt/pacs/docker-compose.yml"}]
@@ps@@
pacs-db-1\tpostgres:16\trunning\tUp 3 days (healthy)\tpacs\tdb
lone\tbusybox\texited\tExited (0) 2 days ago\t\t
@@end@@`)
    expect(ct).toEqual({
      docker: '27.1.1',
      compose: [{ project: 'pacs', configFiles: '/opt/pacs/docker-compose.yml', services: [{ service: 'db', image: 'postgres:16', state: 'running', health: 'healthy' }] }],
      other: [{ name: 'lone', image: 'busybox', state: 'exited' }],
    })
    const st = parseStorage(`@@df@@
Filesystem Type 1048576-blocks Used Available Capacity Mounted on
/dev/sda1 ext4 50000 47000 3000 94% /
//nas/share cifs 100000 10000 90000 10% /mnt/share
@@lsblk@@
NAME="sda" SIZE="53687091200" TYPE="disk" FSTYPE="" MOUNTPOINT=""
NAME="sda1" SIZE="52428800000" TYPE="part" FSTYPE="ext4" MOUNTPOINT="/"
@@fstab@@
UUID=abc / ext4 defaults 0 1
//nas/share /mnt/share cifs username=svc,password=hunter2x,vers=3.0 0 0
@@end@@`)
    expect(st.filesystems[0]).toEqual({ source: '/dev/sda1', target: '/', fstype: 'ext4', sizeMb: 50000, usedMb: 47000, usePercent: 94 })
    expect(st.networkMounts).toBe(1)
    expect(st.blockDevices[1]).toEqual({ name: 'sda1', sizeMb: 50000, type: 'part', fstype: 'ext4', mountpoint: '/' })
    expect(JSON.stringify(st)).not.toContain('hunter2x')
    expect(st.fstab[1]!.options).toBe('username=[hidden],password=[hidden],vers=3.0')
    const web = parseWeb(`@@nginxv@@
nginx version: nginx/1.24.0
@@nginxt@@
ok
@@nginxT@@
# configuration file /etc/nginx/nginx.conf:
http {
  server_tokens off;
  ssl_protocols TLSv1.2 TLSv1.3;
  server {
    listen 443 ssl;
    server_name pacs.example.test www.example.test;
    ssl_certificate_key /etc/ssl/private/k.pem;
    auth_basic_user_file /etc/nginx/htpasswd;
    add_header Strict-Transport-Security "max-age=63072000";
    location / { proxy_set_header Authorization "Basic c2VjcmV0"; }
  }
}
@@end@@`)
    expect(web).toMatchObject({ server: 'nginx', version: '1.24.0', configTest: 'ok', hiddenLines: 3 })
    expect(web.sites).toEqual([{ serverNames: ['pacs.example.test', 'www.example.test'], listen: ['443 ssl'], tls: true }])
    expect(web.settings).toMatchObject({ server_tokens: ['off'], ssl_protocols: ['TLSv1.2 TLSv1.3'], add_header: ['Strict-Transport-Security'] })
    expect(JSON.stringify(web)).not.toMatch(/c2VjcmV0|htpasswd|k\.pem/)
    for (const [set, v] of [['services', sv], ['containers', ct], ['storage', st], ['web', web]] as const) expect(FACT_SCHEMAS[set].safeParse(v).success).toBe(true)
  })
})

describe('commands and keys', () => {
  it('runs become sets under sudo as the sudo mode says, and the rest as the login', () => {
    expect(factCommand('system', 'nopasswd', false)!.command).toMatch(/^\/bin\/sh -c 'LC_ALL=C;/)
    expect(factCommand('services', 'nopasswd', false)!.command).toMatch(/^sudo -n \/bin\/sh -c /)
    expect(factCommand('services', 'password', true)).toMatchObject({ withPassword: true })
    expect(factCommand('services', 'password', true)!.command).toMatch(/^sudo -S -p '' \/bin\/sh -c /)
    expect(factCommand('services', 'root', false)!.command).toMatch(/^\/bin\/sh -c /)
    expect(factCommand('web', 'none', false)!.command).toMatch(/^\/bin\/sh -c /)
    expect(hostKeyAlgorithms('ssh-rsa')).toBe('rsa-sha2-512,rsa-sha2-256,ssh-rsa')
    expect(hostKeyAlgorithms('ssh-ed25519')).toBe('ssh-ed25519')
  })

  it('reads an OpenSSH key for the agent and refuses other formats', () => {
    const { pem } = newKey()
    const fields = agentKeyFields(pem)
    expect(new TextDecoder().decode(fields.subarray(4, 15))).toBe('ssh-ed25519')
    expect(() => agentKeyFields('-----BEGIN RSA PRIVATE KEY-----\nAAAA\n-----END RSA PRIVATE KEY-----')).toThrow(AgentError)
  })

  it('classifies ssh failures without forwarding the message', () => {
    expect(classifyFailure({ code: 255, stdout: '', stderr: 'Host key verification failed.', timedOut: false })).toBe('host_key_changed')
    expect(classifyFailure({ code: 255, stdout: '', stderr: 'yoda-ops@10.0.0.5: Permission denied (publickey).', timedOut: false })).toBe('auth_failed')
    expect(classifyFailure({ code: 255, stdout: '', stderr: 'ssh: connect to host 10.0.0.5 port 22: Connection refused', timedOut: false })).toBe('unreachable')
    expect(classifyFailure({ code: 1, stdout: '', stderr: '', timedOut: false })).toBe('failed')
  })

  it('makes the sealing key once, in a 0600 file, and registers it with core', async () => {
    const file = join(tmp.dir, 'k', 'infra-ssh.key.json')
    const a = await loadOrCreateRunnerKey(file)
    expect(a.created).toBe(true)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const b = await loadOrCreateRunnerKey(file)
    expect(b.created).toBe(false)
    expect(b.key.fingerprint).toBe(a.key.fingerprint)
    const lines: string[] = []
    const sent: unknown[] = []
    await sshSetup({ infraSshRegisterKey: async (i) => (sent.push(i), { fingerprint: a.key.fingerprint, status: 'pending', siteId: null }) }, file, (l) => lines.push(l))
    expect(sent).toEqual([{ publicKey: a.key.publicKey }])
    expect(lines.join('\n')).toContain(a.key.fingerprint)
    expect(readFileSync(file, 'utf8')).not.toContain('BEGIN')
  })
})

/** Local stand-ins for ssh and ssh-keyscan: they answer from fixtures and log their arguments; nothing leaves the machine. */
function fakeTools(mode: 'ok' | 'changed' | 'denied', sudoPw = ''): { tools: SshTools; log: string } {
  const log = join(tmp.dir, 'ssh.log')
  const ssh = join(tmp.dir, 'fake-ssh')
  const fixtures = join(tmp.dir, 'fixtures')
  execFileSync('mkdir', ['-p', fixtures])
  writeFileSync(join(fixtures, 'system'), SYSTEM_OUT)
  writeFileSync(join(fixtures, 'packages'), PACKAGES_OUT)
  writeFileSync(
    ssh,
    `#!/bin/sh
for a in "$@"; do printf '%s\\n' "$a" >> ${JSON.stringify(log)}; done
for a in "$@"; do case "$a" in UserKnownHostsFile=*) cat "\${a#UserKnownHostsFile=}" >> ${JSON.stringify(log)};; esac; done
echo ---- >> ${JSON.stringify(log)}
${mode === 'changed' ? 'echo "Host key verification failed." >&2; exit 255' : mode === 'denied' ? 'echo "x@y: Permission denied (publickey)." >&2; exit 255' : ''}
for last; do :; done
case "$last" in
  *@@hostname@@*) cat ${JSON.stringify(join(fixtures, 'system'))};;
  *sudo\\ -S*) read pw; [ "$pw" = ${JSON.stringify(sudoPw)} ] && echo '@@failed@@' && echo '@@end@@' || { echo 'sudo: incorrect password' >&2; exit 1; };;
  *sudo\\ -n*) echo 'sudo: a password is required' >&2; exit 1;;
  *@@upgradable@@*) cat ${JSON.stringify(join(fixtures, 'packages'))};;
  *) exit 0;;
esac
`,
  )
  chmodSync(ssh, 0o755)
  const keyscan = join(tmp.dir, 'fake-keyscan')
  const other = ed25519PublicLine(new Uint8Array(32).fill(9), '').trim()
  writeFileSync(keyscan, `#!/bin/sh\necho "# comment"\necho "10.0.0.5 ${other}"\n`)
  chmodSync(keyscan, 0o755)
  return { tools: { ssh, keyscan, agent: 'ssh-agent' }, log }
}

async function sealed(fp: { publicKey: string; fingerprint: string }, id: string, value: Parameters<typeof sealTo>[1], generation = 1) {
  return sealTo(fp.publicKey, value, sealAad(id, value.kind, fp.fingerprint, generation))
}

const TARGET_A = { address: '10.0.0.9', port: 22, user: 'ops', hostKey: 'SHA256:aaaaaaaaaaaaaaaaaaaa' }

describe('ssh jobs', () => {
  async function setup(mode: 'ok' | 'changed' | 'denied') {
    const { key } = await loadOrCreateRunnerKey(join(tmp.dir, 'key.json'))
    const sudoPw = ['sudo', 'pw', 'x'].join('-')
    const { tools, log } = fakeTools(mode, sudoPw)
    const lines: string[] = []
    const deps: SshJobDeps = { key, tools, parallel: 2, log: (l) => lines.push(l) }
    const password = ['pw', 'only', 'in', 'memory'].join('-')
    const hostKey = ed25519PublicLine(new Uint8Array(32).fill(3), '').split(' ')[1]!
    // What a vault manager sealed the passwords for (re-review N1).
    const target = { address: '10.0.0.5', port: 2222, user: 'yoda-ops', hostKey: await sha256Fingerprint(Buffer.from(hostKey, 'base64')) }
    const host: BundleHost = {
      assetId: ID(1),
      name: 'web-01',
      address: '10.0.0.5',
      port: 2222,
      hostKey: { algorithm: 'ssh-ed25519', key: hostKey, fingerprint: 'SHA256:x' },
      login: { id: ID(10), kind: 'password', loginUser: 'yoda-ops', publicKey: null, generation: 1, blob: await sealed(key, ID(10), { kind: 'password', password, targets: [target] }) },
      sudoMode: 'password',
      sudo: { id: ID(11), kind: 'sudo', loginUser: null, publicKey: null, generation: 1, blob: await sealed(key, ID(11), { kind: 'sudo', password: sudoPw, targets: [target] }) },
    }
    return { key, deps, host, log, password, sudoPw, target, lines }
  }

  it('runs a fact run with a password login and sudo password over stdin; values never reach the arguments or the report', async () => {
    const { deps, host, log, password, sudoPw } = await setup('ok')
    {
      const job: SshJob = { id: ID(20), kind: 'facts', sets: ['system', 'packages', 'services'], hosts: [host], skipped: [{ assetId: ID(2), outcome: 'host_key_unconfirmed' }] }
      const report = (await runSshJob(deps, job)) as Extract<ReportSshJobInput, { kind: 'facts' }>
      expect(report.ok).toBe(true)
      const [h, skipped] = report.hosts
      expect(skipped).toEqual({ assetId: ID(2), outcome: 'host_key_unconfirmed', sets: [] })
      expect(h!.outcome).toBe('ok')
      expect(h!.sets.map((s) => [s.set, s.ok])).toEqual([['system', true], ['packages', true], ['services', true]])
      expect((h!.sets[0]!.facts as { hostname: string }).hostname).toBe('web-01')
      const args = readFileSync(log, 'utf8')
      expect(args).toContain('StrictHostKeyChecking=yes')
      expect(args).toContain('HostKeyAlgorithms=ssh-ed25519')
      expect(args).toContain('PreferredAuthentications=password')
      expect(args).toContain(`[10.0.0.5]:2222 ssh-ed25519 ${host.hostKey.key}`)
      expect(args).toContain('-F\n/dev/null')
      expect(args).not.toContain(password)
      expect(args.replace(/\[ "\$pw" = .*\]/, '')).not.toContain(sudoPw)
      expect(JSON.stringify(report)).not.toContain(password)
      // The job's folder (known_hosts, askpass, socket) is gone afterwards.
      const dir = /UserKnownHostsFile=(.*)\/known_hosts/.exec(args)![1]!
      expect(existsSync(dir)).toBe(false)
    }
  })

  it('reports a set that needs sudo as failed when sudo refuses, and the rest still runs', async () => {
    const { deps, host } = await setup('ok')
    const r = (await runSshJob(deps, { id: ID(21), kind: 'facts', sets: ['system', 'services'], hosts: [{ ...host, sudoMode: 'nopasswd', sudo: null }], skipped: [] })) as Extract<ReportSshJobInput, { kind: 'facts' }>
    expect(r.hosts[0]).toMatchObject({ outcome: 'partial' })
    expect(r.hosts[0]!.sets[1]).toEqual({ set: 'services', ok: false, error: 'sudo refused' })
  })

  it('stops at a changed host key, reports what the host shows now, and at a refused login', async () => {
    const a = await setup('changed')
    const r = (await runSshJob(a.deps, { id: ID(22), kind: 'test_login', hosts: [a.host], skipped: [] })) as Extract<ReportSshJobInput, { kind: 'test_login' }>
    expect(r.hosts[0]).toMatchObject({ outcome: 'host_key_changed', sets: [] })
    expect(r.hosts[0]!.seenFingerprint).toBe(await publicKeyFingerprint(parsePublicKeyLine(ed25519PublicLine(new Uint8Array(32).fill(9), ''))!))
    // Only the login check ran: no fact command was sent.
    expect(readFileSync(a.log, 'utf8')).not.toContain('@@')
    tmp.remove()
    tmp = tempDir()
    const b = await setup('denied')
    const d = (await runSshJob(b.deps, { id: ID(23), kind: 'test_login', hosts: [b.host], skipped: [] })) as Extract<ReportSshJobInput, { kind: 'test_login' }>
    expect(d.hosts[0]).toMatchObject({ outcome: 'auth_failed' })
  })

  it('says no_login when a seal was not made for this runner', async () => {
    const { deps, host } = await setup('ok')
    const other = await loadOrCreateRunnerKey(join(tmp.dir, 'other.json'))
    const bad = { ...host, login: { ...host.login, blob: await sealed(other.key, ID(10), { kind: 'password', password: 'x-y-z-w', targets: [] }) } }
    const r = (await runSshJob(deps, { id: ID(24), kind: 'test_login', hosts: [bad], skipped: [] })) as Extract<ReportSshJobInput, { kind: 'test_login' }>
    expect(r.hosts[0]).toMatchObject({ outcome: 'no_login' })
  })

  it('N1: uses a password only on the host, port, user and host key it was sealed for, and drops a sudo password sealed for another', async () => {
    const { key, deps, host, log, password, sudoPw, target, lines } = await setup('ok')
    const run = async (h: BundleHost, n: number) =>
      ((await runSshJob(deps, { id: ID(n), kind: 'facts', sets: ['system', 'services'], hosts: [h], skipped: [] })) as Extract<ReportSshJobInput, { kind: 'facts' }>).hosts[0]!
    const otherKey = ed25519PublicLine(new Uint8Array(32).fill(4), '').split(' ')[1]!
    // Core points the host elsewhere, at another port, another user or another pinned key: nothing is sent anywhere.
    for (const [i, h] of [
      { ...host, address: '192.0.2.66' },
      { ...host, port: 22 },
      { ...host, login: { ...host.login, loginUser: 'root' } },
      { ...host, hostKey: { ...host.hostKey, key: otherKey } },
    ].entries()) {
      expect(await run(h, 50 + i)).toMatchObject({ outcome: 'host_not_authorized', sets: [] })
    }
    expect(existsSync(log)).toBe(false)
    expect(lines.filter((l) => l.includes('not sealed for this host')).length).toBe(4)
    // A sudo password sealed for another host is not used: the run reads without it.
    const elsewhere = { ...target, address: '10.0.0.6' }
    const sudo = { ...host.sudo!, blob: await sealed(key, ID(11), { kind: 'sudo', password: sudoPw, targets: [elsewhere] }) }
    const r = await run({ ...host, sudo }, 60)
    expect(r.outcome).toBe('partial')
    expect(r.sets[1]).toMatchObject({ set: 'services', ok: false })
    const args = readFileSync(log, 'utf8')
    expect(args).not.toContain('sudo -S')
    expect(args).not.toContain(password)
  })

  it('P2: refuses a seal older than a generation it has already used, also after a restart', async () => {
    const { key, deps, host, password, target, lines } = await setup('ok')
    const file = generationsPath(join(tmp.dir, 'infra-ssh-x.key.json'))
    expect(file).toBe(join(tmp.dir, 'infra-ssh-x.generations.json'))
    const withMarks = { ...deps, generations: fileGenerations(file) }
    const at = async (g: number, targets: (typeof target)[]) => ({ ...host, sudo: null, sudoMode: 'none' as const, login: { ...host.login, generation: g, blob: await sealed(key, ID(10), { kind: 'password', password, targets }, g) } })
    const run = async (d: SshJobDeps, h: BundleHost, n: number) => ((await runSshJob(d, { id: ID(n), kind: 'test_login', hosts: [h], skipped: [] })) as Extract<ReportSshJobInput, { kind: 'test_login' }>).hosts[0]!
    // Generation 2 (a wider list, say) is used; then the manager narrows it in generation 3.
    expect((await run(withMarks, await at(2, [target]), 70)).outcome).toBe('ok')
    expect((await run(withMarks, await at(3, [target]), 71)).outcome).toBe('ok')
    // Core serves the generation 2 seal again: refused, here and after a restart (the mark is in a 0600 file).
    expect(await run(withMarks, await at(2, [target]), 72)).toMatchObject({ outcome: 'no_login', error: 'an older or different copy of the credential than this runner has used' })
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(await run({ ...deps, generations: fileGenerations(file) }, await at(2, [target]), 73)).toMatchObject({ outcome: 'no_login' })
    expect(lines.some((l) => l.includes('generation 2: this runner already used generation 3'))).toBe(true)
    // A re-seal of an older copy is refused as well.
    const mem = memoryGenerations({ [ID(31)]: 4 })
    const blob = await sealed(key, ID(31), { kind: 'password', password: 'p-q-r-s', targets: [] }, 3)
    const rs = (await runSshJob({ ...deps, generations: mem }, { id: ID(74), kind: 'reseal', credentials: [{ id: ID(31), kind: 'password', loginUser: 'ops', publicKey: null, generation: 3, blob }], recipients: [{ publicKey: key.publicKey, fingerprint: key.fingerprint }] })) as Extract<ReportSshJobInput, { kind: 'reseal' }>
    expect(rs).toMatchObject({ ok: false, credentials: [] })
    // The keys this runner made (re-review of #233, R2) are kept in the same file, next to the marks.
    fileGenerations(file).recordMade(ID(41), 2, 'SHA256:madehere')
    const again = fileGenerations(file)
    expect(again.made(ID(41))).toEqual({ generation: 2, fingerprint: 'SHA256:madehere' })
    expect(again.seen(ID(10)).generation).toBe(3)
    expect(again.made(ID(42))).toBeNull()
  })

  it('Q1: refuses another value under a generation it has already used; a re-seal of the same value passes', async () => {
    const { key, deps, host, password, target, lines } = await setup('ok')
    const file = join(tmp.dir, 'q1.generations.json')
    const withMarks = { ...deps, generations: fileGenerations(file) }
    const wide = [target, { ...target, address: '10.0.0.99' }]
    const at = async (g: number, targets: (typeof target)[]) => ({ ...host, sudo: null, sudoMode: 'none' as const, login: { ...host.login, generation: g, blob: await sealed(key, ID(10), { kind: 'password', password, targets }, g) } })
    const run = async (d: SshJobDeps, h: BundleHost, n: number) => ((await runSshJob(d, { id: ID(n), kind: 'test_login', hosts: [h], skipped: [] })) as Extract<ReportSshJobInput, { kind: 'test_login' }>).hosts[0]!
    // The narrowed list is used at generation 5 (core had moved its number down so the browser sealed at 5)...
    expect((await run(withMarks, await at(5, [target]), 75)).outcome).toBe('ok')
    // ...and the wide list core kept, also at 5, is refused, here and after a restart.
    expect(await run(withMarks, await at(5, wide), 76)).toMatchObject({ outcome: 'no_login', error: 'an older or different copy of the credential than this runner has used' })
    expect(await run({ ...deps, generations: fileGenerations(file) }, await at(5, wide), 77)).toMatchObject({ outcome: 'no_login' })
    expect(lines.some((l) => l.includes('another value than the one this runner used under that generation'))).toBe(true)
    // The same value sealed again (a re-seal for another runner, or this one) still opens.
    expect((await run(withMarks, await at(5, [target]), 78)).outcome).toBe('ok')
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ version: 2, seen: { [ID(10)]: { generation: 5 } } })
    // A 1.101.0 file (generation numbers only) is read, and the first value seen at that generation becomes the mark.
    const old = join(tmp.dir, 'old.generations.json')
    writeFileSync(old, JSON.stringify({ version: 1, seen: { [ID(10)]: 5 } }), { mode: 0o600 })
    const upgraded = { ...deps, generations: fileGenerations(old) }
    expect((await run(upgraded, await at(4, [target]), 79)).outcome).toBe('no_login')
    expect((await run(upgraded, await at(5, [target]), 80)).outcome).toBe('ok')
    expect((await run(upgraded, await at(5, wide), 81)).outcome).toBe('no_login')
  })

  it('P3: refuses a host whose pinned key, algorithm or address core sent malformed, before opening anything', async () => {
    const { deps, host, log } = await setup('ok')
    const rsaShaped = ed25519PublicLine(new Uint8Array(32).fill(3), '').split(' ')[1]!
    const bad = [
      { ...host, hostKey: { ...host.hostKey, algorithm: 'ssh-ed25519\n[evil]:22 ssh-ed25519' } },
      { ...host, hostKey: { ...host.hostKey, algorithm: 'ssh-rsa', key: rsaShaped } },
      { ...host, hostKey: { ...host.hostKey, key: `${host.hostKey.key}\nx` } },
      { ...host, hostKey: { ...host.hostKey, key: 'AAAA!!!!' } },
      { ...host, address: '-oProxyCommand=sh' },
      { ...host, address: '10.0.0.5 evil' },
      { ...host, port: 0 },
    ]
    for (const [i, h] of bad.entries()) {
      expect(bundleHostProblem(h)).not.toBeNull()
      const r = (await runSshJob(deps, { id: ID(80 + i), kind: 'test_login', hosts: [h], skipped: [] })) as Extract<ReportSshJobInput, { kind: 'test_login' }>
      expect(r.hosts[0]).toMatchObject({ outcome: 'host_key_unconfirmed' })
    }
    expect(bundleHostProblem(host)).toBeNull()
    expect(bundleHostProblem({ ...host, address: 'fe80::1' })).toBeNull()
    expect(existsSync(log)).toBe(false)
    const scan = (await runSshJob(deps, { id: ID(90), kind: 'scan_host_key', hosts: [{ assetId: ID(1), address: '-oX', port: 22 }] })) as Extract<ReportSshJobInput, { kind: 'scan_host_key' }>
    expect(scan.hosts[0]).toMatchObject({ keys: [], error: 'the address is not a plain host name or IP address' })
  })

  it('generates an ed25519 key sealed to every recipient, and re-seals what it holds', async () => {
    const { key, deps: base } = await setup('ok')
    const other = (await loadOrCreateRunnerKey(join(tmp.dir, 'other.json'))).key
    const third = (await loadOrCreateRunnerKey(join(tmp.dir, 'third.json'))).key
    // The site's other runners, as the operator listed them in infra.sshPeers (B2).
    const deps = { ...base, peers: [other.fingerprint, third.fingerprint] }
    const recipients = [key, other].map((k) => ({ publicKey: k.publicKey, fingerprint: k.fingerprint }))
    const g = (await runSshJob(deps, { id: ID(25), kind: 'generate_key', credentialId: ID(30), generation: 1, comment: 'yoda-ops@site-a', recipients })) as Extract<ReportSshJobInput, { kind: 'generate_key' }>
    expect(g.ok).toBe(true)
    expect(g.publicKey).toMatch(/^ssh-ed25519 \S+ yoda-ops@site-a$/)
    expect(g.seals!.map((s) => s.fingerprint)).toEqual([key.fingerprint, other.fingerprint])
    const opened = await openSeal(g.seals![1]!.blob, other.privateKey, other.publicKey, sealAad(ID(30), 'ssh_key', other.fingerprint))
    expect(opened.kind).toBe('ssh_key')
    const pem = (opened as { privateKey: string }).privateKey
    // ssh-keygen (local, no network) derives the same public line from the generated private key.
    const f = join(tmp.dir, 'gen')
    writeFileSync(f, pem, { mode: 0o600 })
    expect(execFileSync('ssh-keygen', ['-y', '-f', f], { encoding: 'utf8' }).trim().split(' ').slice(0, 2)).toEqual(g.publicKey!.split(' ').slice(0, 2))
    expect(JSON.stringify(g)).not.toContain('PRIVATE KEY')

    const blob = await sealed(key, ID(31), { kind: 'password', password: 'p-q-r-s', targets: [TARGET_A] }, 3)
    const rs = (await runSshJob(deps, {
      id: ID(26),
      kind: 'reseal',
      credentials: [{ id: ID(31), kind: 'password', loginUser: 'ops', publicKey: null, generation: 3, blob }],
      recipients: [{ publicKey: third.publicKey, fingerprint: third.fingerprint }],
    })) as Extract<ReportSshJobInput, { kind: 'reseal' }>
    expect(rs.ok).toBe(true)
    // The new seal keeps the credential's generation (L1).
    const v = await openSeal(rs.credentials[0]!.seals[0]!.blob, third.privateKey, third.publicKey, sealAad(ID(31), 'password', third.fingerprint, 3))
    // The hosts it was sealed for travel with it.
    expect(v).toEqual({ kind: 'password', password: 'p-q-r-s', targets: [TARGET_A] })
  })

  it('B2: seals only to its own key and infra.sshPeers, and only when each fingerprint is the hash of its key', async () => {
    const { key, deps } = await setup('ok')
    const peer = (await loadOrCreateRunnerKey(join(tmp.dir, 'peer.json'))).key
    const intruder = (await loadOrCreateRunnerKey(join(tmp.dir, 'intruder.json'))).key
    const withPeer = { ...deps, peers: [peer.fingerprint] }
    const gen = (recipients: { publicKey: string; fingerprint: string }[], d: SshJobDeps = withPeer) =>
      runSshJob(d, { id: ID(40), kind: 'generate_key', credentialId: ID(41), generation: 1, comment: 'c', recipients }) as Promise<Extract<ReportSshJobInput, { kind: 'generate_key' }>>
    const self = { publicKey: key.publicKey, fingerprint: key.fingerprint }
    // A key core added that no operator listed: refused, nothing sealed.
    const r1 = await gen([self, { publicKey: intruder.publicKey, fingerprint: intruder.fingerprint }])
    expect(r1).toMatchObject({ ok: false, error: `recipient ${intruder.fingerprint} is not in infra.sshPeers` })
    expect(r1.seals).toBeUndefined()
    // A listed fingerprint paired with another key: refused.
    expect(await gen([self, { publicKey: intruder.publicKey, fingerprint: peer.fingerprint }])).toMatchObject({ ok: false, error: 'recipient fingerprint does not match its key' })
    // Without peers configured, only its own key.
    expect(await gen([self, { publicKey: peer.publicKey, fingerprint: peer.fingerprint }], deps)).toMatchObject({ ok: false })
    expect(await gen([self, { publicKey: peer.publicKey, fingerprint: peer.fingerprint }])).toMatchObject({ ok: true })
    // Re-seal to a key nobody listed: refused before anything is opened.
    const blob = await sealed(key, ID(42), { kind: 'password', password: 'p-q-r-s', targets: [] })
    const rs = (await runSshJob(withPeer, { id: ID(43), kind: 'reseal', credentials: [{ id: ID(42), kind: 'password', loginUser: 'ops', publicKey: null, generation: 1, blob }], recipients: [{ publicKey: intruder.publicKey, fingerprint: intruder.fingerprint }] })) as Extract<ReportSshJobInput, { kind: 'reseal' }>
    expect(rs).toMatchObject({ ok: false, credentials: [] })
    expect(JSON.stringify(rs)).not.toContain('ys1.')
  })

  it('L1: a seal of another generation does not open', async () => {
    const { deps, host } = await setup('ok')
    const stale = { ...host, login: { ...host.login, generation: 2 } }
    const r = (await runSshJob(deps, { id: ID(44), kind: 'test_login', hosts: [stale], skipped: [] })) as Extract<ReportSshJobInput, { kind: 'test_login' }>
    expect(r.hosts[0]).toMatchObject({ outcome: 'no_login' })
  })

  it('L7: stops before the next host once core says the job no longer stands', async () => {
    const { deps, host } = await setup('ok')
    let calls = 0
    const stillActive = async () => ++calls === 1
    const hosts = [host, { ...host, assetId: ID(3) }, { ...host, assetId: ID(4) }]
    const r = (await runSshJob({ ...deps, parallel: 1, stillActive }, { id: ID(45), kind: 'test_login', hosts, skipped: [] })) as Extract<ReportSshJobInput, { kind: 'test_login' }>
    expect(r.hosts.map((h) => h.outcome)).toEqual(['ok', 'skipped', 'skipped'])
    expect(calls).toBe(2)
  })

  it('scans host keys and claims, runs and reports jobs until there are none', async () => {
    const { deps } = await setup('ok')
    const jobs: SshJob[] = [{ id: ID(27), kind: 'scan_host_key', hosts: [{ assetId: ID(1), address: '10.0.0.5', port: 22 }] }]
    const reports: ReportSshJobInput[] = []
    const n = await sshOnce({ infraSshClaim: async () => ({ job: jobs.shift() ?? null }), infraSshJobActive: async () => ({ active: true }), reportInfraSshJob: async (r) => (reports.push(r), { status: 'done' }) }, deps)
    expect(n).toBe(1)
    expect(reports[0]).toMatchObject({ kind: 'scan_host_key', ok: true, hosts: [{ assetId: ID(1), keys: [{ algorithm: 'ssh-ed25519' }] }] })
  })

  it('N5: a report core refuses is logged and the next job still runs', async () => {
    const { deps, lines } = await setup('ok')
    const scan = (n: number): SshJob => ({ id: ID(n), kind: 'scan_host_key', hosts: [{ assetId: ID(1), address: '10.0.0.5', port: 22 }] })
    const jobs = [scan(28), scan(29)]
    let first = true
    const n = await sshOnce(
      {
        infraSshClaim: async () => ({ job: jobs.shift() ?? null }),
        infraSshJobActive: async () => ({ active: true }),
        reportInfraSshJob: async () => {
          if (first) {
            first = false
            throw new Error('job not running')
          }
          return { status: 'done' }
        },
      },
      deps,
    )
    expect(n).toBe(2)
    expect(lines).toEqual(expect.arrayContaining(['yoda-runner: ssh job scan_host_key: report not accepted (job not running)', 'yoda-runner: ssh job scan_host_key: done']))
  })
})
