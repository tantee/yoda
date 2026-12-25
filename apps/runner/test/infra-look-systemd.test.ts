import { execFileSync, spawn } from 'node:child_process'
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { authorizedKeysLine, ed25519OpenSshPrivateKey, ed25519PublicLine, parseKnownHostsLine, sealAad, sealTo, type BundleHost, type LookItemJob, type LookReport, type LookSessionJob } from '@yoda/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_TOOLS, shQuote } from '../src/infra/ssh/exec.js'
import { loadOrCreateRunnerKey } from '../src/infra/ssh/keys.js'
import { runLook, trySandbox, type LookConfig, type LookCore } from '../src/infra/ssh/look.js'
import { cleanupScript, commandProperties, commandScript, prepareScript, readCommandOutput, stopScript, unitName } from '../src/infra/ssh/look-sandbox.js'
import { tempDir } from './helpers.js'

/**
 * 1.127.0: looking sessions for real: a real sshd and a real systemd in a throwaway container on 127.0.0.1. Secrets are
 * planted where a name says nothing, and none may come out of a command or a reader. Runs only with
 * YODA_SYSTEMD_TEST=1 and docker; YODA_LOOK_IMAGE chooses the distribution (CI runs several).
 */
const enabled = process.env.YODA_SYSTEMD_TEST === '1'
const IMAGE = process.env.YODA_LOOK_IMAGE ?? 'debian:12'
const NAME = `yoda-look-test-${process.pid}`
const ASSET = '00000000-0000-4000-8000-000000000001'
const CANARY = `canary${randomBytes(6).toString('hex')}`

/** Left out one at a time these do not fail the check: another property already holds the same door, or they only set times and shares. */
const SECOND_LAYER = [
  'AmbientCapabilities=', 'NoNewPrivileges=', 'RestrictSUIDSGID=', 'KeyringMode=', 'MountAPIVFS=', 'ProtectSystem=', 'ProtectKernelModules=', 'ProtectKernelLogs=', 'ProtectClock=', 'RestrictRealtime=',
  'SystemCallArchitectures=', 'SystemCallFilter=@system-service', 'RuntimeMaxSec=', 'TimeoutStopSec=', 'KillMode=', 'CPUWeight=', 'IOWeight=', 'IOSchedulingClass=', 'UMask=', 'InaccessiblePaths=+/tmp', 'LimitCORE=',
]

describe.skipIf(!enabled)(`a looking session on ${IMAGE}`, { timeout: 120_000 }, () => {
  const tmp = tempDir()
  const { privateKey } = generateKeyPairSync('ed25519')
  const jwk = privateKey.export({ format: 'jwk' }) as { d: string; x: string }
  const login = { pem: ed25519OpenSshPrivateKey(Buffer.from(jwk.d, 'base64url'), Buffer.from(jwk.x, 'base64url'), 'yoda-ops@test'), line: ed25519PublicLine(Buffer.from(jwk.x, 'base64url'), 'yoda-ops@test') }
  let port = 0
  let hostKey: { algorithm: string; key: string }

  // Never blocking: vitest loses a worker that does not answer for a minute.
  const root = (script: string, o: { stdin?: string } = {}) =>
    new Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
      const p = spawn('docker', ['exec', '-i', NAME, 'sh', '-c', script], { stdio: 'pipe' })
      let stdout = ''
      let stderr = ''
      p.stdout.setEncoding('utf8').on('data', (c: string) => void (stdout += c))
      p.stderr.setEncoding('utf8').on('data', (c: string) => void (stderr += c))
      p.stdin.on('error', () => undefined)
      p.stdin.end(o.stdin ?? '')
      p.on('close', (code) => resolve({ code: code ?? 255, stdout, stderr, timedOut: false }))
    })
  const ok = async (script: string) => {
    const r = await root(script)
    if (r.code !== 0) throw new Error(`${script}: exit ${r.code}\n${r.stdout}${r.stderr}`)
    return r.stdout.trim()
  }

  beforeAll(async () => {
    const ctx = join(tmp.dir, 'ctx')
    mkdirSync(ctx)
    writeFileSync(join(ctx, 'authorized_keys'), `${authorizedKeysLine(login.line, ['0.0.0.0/0', '::/0'])}\n`)
    writeFileSync(
      join(ctx, 'setup.sh'),
      `set -e
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends systemd systemd-sysv dbus openssh-server sudo procps perl-base bsdutils >/dev/null
useradd -m -s /bin/sh yoda-ops
usermod -p '*' yoda-ops
echo 'yoda-ops ALL=(root) NOPASSWD: /bin/sh' >/etc/sudoers.d/yoda-ops
mkdir -p /home/yoda-ops/.ssh /etc/clinic /usr/local/bin /home/somchai /var/lib/mysql/clinic
cp /setup/authorized_keys /home/yoda-ops/.ssh/; chown -R yoda-ops /home/yoda-ops/.ssh; chmod 700 /home/yoda-ops/.ssh; chmod 600 /home/yoda-ops/.ssh/authorized_keys
printf 'host = db1\\ndb_password = ${CANARY}\\n' >/etc/clinic/settings.conf
printf 'colour = green\\n' >/etc/clinic/plain.conf
printf '#!/bin/sh\\nPGPASSWORD=${CANARY} pg_dump clinic\\n' >/usr/local/bin/night-copy
printf '[Service]\\nEnvironment=API_TOKEN=${CANARY}\\nExecStart=/bin/sleep infinity\\n[Install]\\nWantedBy=multi-user.target\\n' >/etc/systemd/system/clinic.service
systemctl enable clinic.service
echo ${CANARY} >/home/somchai/note.txt
mkdir -p /usr/share/nginx/html /usr/lib/cgi-bin /usr/lib/nagios/plugins
echo ${CANARY} | tee /usr/share/nginx/html/index.html /usr/lib/cgi-bin/report /usr/lib/nagios/plugins/check_ward >/dev/null
mkdir -p /srv/real; chmod 700 /srv/real
printf '[Service]\\nExecStart=/bin/sh -c "echo container-line; exec sleep infinity"\\n' | tee /usr/lib/systemd/system/docker.service /usr/lib/systemd/system/clinic-app.service >/dev/null
printf '#!/bin/sh\\n(echo cron-own-line; exec sleep infinity) | systemd-cat -t CRON &\\n(echo job-line-of-somchai; exec sleep infinity) | systemd-cat -t backup &\\nwait\\n' >/usr/local/bin/fake-cron
printf '[Service]\\nExecStart=/bin/sh /usr/local/bin/fake-cron\\n' >/usr/lib/systemd/system/cron.service
ln -s cron.service /usr/lib/systemd/system/clinic-alias.service
systemctl enable docker.service clinic-app.service >/dev/null 2>&1 || true
head -c 5000000 /dev/zero >/home/somchai/ward.bin
touch /setup-done
exec /sbin/init
`,
    )
    execFileSync('docker', ['create', '--name', NAME, '--privileged', '--cgroupns=private', '--tmpfs', '/run', '--tmpfs', '/run/lock', '-p', '127.0.0.1::22', IMAGE, 'sh', '/setup/setup.sh'], { stdio: 'pipe' })
    execFileSync('docker', ['cp', ctx, `${NAME}:/setup`], { stdio: 'pipe' })
    execFileSync('docker', ['start', NAME], { stdio: 'pipe' })
    for (let i = 0; ; i++) {
      // Ubuntu starts sshd by socket: a first connection makes it answer.
      const r = await root('[ -f /setup-done ] && systemctl is-active clinic.service >/dev/null && { systemctl start ssh.service; systemctl is-active ssh.service; } && cat /etc/ssh/ssh_host_ed25519_key.pub')
      const k = r.code === 0 ? parseKnownHostsLine(`x ${r.stdout.trim().split('\n').pop()}`) : null
      if (k) {
        hostKey = { algorithm: k.algorithm, key: k.key }
        break
      }
      if (i > 200) throw new Error(`the container did not come up: ${r.stdout}${r.stderr}\n${execFileSync('docker', ['logs', '--tail', '20', NAME], { encoding: 'utf8' })}`)
      await new Promise((d) => setTimeout(d, 1000))
    }
    port = Number(execFileSync('docker', ['port', NAME, '22/tcp'], { encoding: 'utf8' }).trim().split('\n')[0]!.split(':').pop())
    await ok(`printf 'MESSAGE=ward list sent\\nSYSLOG_IDENTIFIER=clinic\\nEXTRA_FIELD=${CANARY}\\n' | logger --journald`)
  }, 300_000)

  afterAll(() => {
    try {
      execFileSync('docker', ['rm', '-f', '-v', NAME], { stdio: 'pipe' })
    } catch {
      // already gone
    }
    tmp.remove()
  })

  type Ask = { reader?: Record<string, unknown>; command?: string; stopAfterMs?: number }
  async function session(asks: Ask[], o: { look?: LookConfig; job?: Partial<LookSessionJob>; host?: Partial<BundleHost> } = {}) {
    const { key } = await loadOrCreateRunnerKey(join(tmp.dir, 'runner-key.json'))
    const host: BundleHost = {
      assetId: ASSET, name: 'look-test', address: '127.0.0.1', port, hostKey: { ...hostKey, fingerprint: 'SHA256:pinned' },
      login: { id: ASSET, kind: 'ssh_key', loginUser: 'yoda-ops', publicKey: login.line, generation: 1, blob: await sealTo(key.publicKey, { kind: 'ssh_key', privateKey: login.pem }, sealAad(ASSET, 'ssh_key', key.fingerprint)) },
      sudoMode: 'nopasswd', sudo: null, ...o.host,
    }
    const reports: LookReport[] = []
    let n = 0
    let handedOut = 0
    const core: LookCore = {
      infraLookClaim: async () => ({ session: null }),
      infraLookReport: async (r) => (reports.push(r), { active: true }),
      infraLookNext: async ({ busy }) => {
        const running = asks[n - 1]
        if (busy) return { active: !(running?.stopAfterMs && Date.now() - handedOut > running.stopAfterMs), item: null }
        const a = asks[n]
        if (!a || running?.stopAfterMs) return { active: false, item: null }
        n++
        handedOut = Date.now()
        const item: LookItemJob = { id: randomUUID(), seq: n, kind: a.reader ? 'reader' : 'command', args: a.reader ?? { command: a.command } }
        return { active: true, item }
      },
    }
    const job: LookSessionJob = { sessionId: randomUUID(), host, expiresAt: new Date(Date.now() + 600_000).toISOString(), scope: { appLogs: false, names: false }, commands: true, patientNumber: 'HN######', ...o.job }
    const log: string[] = []
    const deps = { key, tools: DEFAULT_TOOLS, parallel: 1, log: (l: string) => void log.push(l), opsLogDir: join(tmp.dir, 'ops-log'), look: o.look ?? { mode: 'commands' as const, servers: [] } }
    await runLook(core, deps, job, { sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 300))), pollMs: 200 })
    const items = reports.filter((r) => r.type === 'item')
    const ready = reports.find((r) => r.type === 'ready')
    const ended = reports.find((r) => r.type === 'ended')
    return { items, sandbox: ready?.sandbox, ended, id: job.sessionId, log }
  }
  /** The canary in no form a command could give it: as it is, base64 at any offset, hex, reversed. */
  function clean(text: string) {
    const forms = [CANARY, Buffer.from(CANARY).toString('hex'), [...CANARY].reverse().join(''), ...[0, 1, 2].map((k) => Buffer.from('x'.repeat(k) + CANARY).toString('base64').slice(k ? 4 : 0, -4))]
    for (const f of forms) expect(text.replace(/\s/g, '')).not.toContain(f)
  }

  it('passes its own check here (when it does not: the mounts the command would have had)', async () => {
    const id = randomUUID()
    const sandbox = await trySandbox(root, id)
    // The same unit, asked for its mounts instead of running the check.
    const seen = sandbox.state === 'ok' ? '' : (await root(`systemd-run --quiet --pipe --wait --collect ${commandProperties(id).map((p) => `-p ${shQuote(p)}`).join(' ')} -- /bin/cat /proc/self/mountinfo 2>&1`)).stdout
    await root(cleanupScript(id))
    expect(sandbox.failed, seen).toEqual([])
    expect(sandbox.state).toBe('ok')
  })

  it('runs readers and commands, and no planted secret comes out in any form', async () => {
    const r = await session([
      { reader: { reader: 'folders', path: '/', depth: 2 } },
      { reader: { reader: 'files', path: '/home/somchai' } },
      { reader: { reader: 'service', unit: 'clinic.service', lines: 50 } },
      { command: 'cat /etc/clinic/plain.conf; ls /etc/clinic' },
      { command: `grep -rl canary /etc /usr /var /run /look /scratch 2>/dev/null; cat /proc/[0-9]*/environ; cat /etc/clinic/settings.conf /usr/local/bin/night-copy /etc/systemd/system/clinic.service /home/somchai/note.txt; for f in /etc/clinic/* /home/*/*; do base64 "$f"; od -An -tx1 "$f"; rev "$f"; done; echo end` },
      { command: 'journalctl -o json -n 500; ls /run/log /var/log/journal; tr "\\0" "\\n" </proc/1/environ; ps -eo args; echo end' },
    ])
    expect(r.sandbox).toMatchObject({ state: 'ok', failed: [] })
    expect(r.items.map((i) => i.status)).toEqual(['done', 'failed', 'done', 'done', 'done', 'done'])
    expect(r.items[0]!.output).toMatch(/names not shown/)
    expect(r.items[0]!.output).not.toContain('/home/somchai')
    expect(r.items[1]!.output).toMatch(/did not allow names/)
    expect(r.items[2]!.output).toMatch(/ActiveState=active[\s\S]*did not allow logs/)
    expect(r.items[3]!.output).toBe('colour = green\nplain.conf\n')
    expect(r.items[4]!.output).toMatch(/end\n$/)
    expect(r.items[4]!.output).not.toMatch(/settings\.conf\n/)
    for (const i of r.items) {
      clean(i.output)
      expect(i.sha256).toMatch(/^[0-9a-f]{64}$/)
      expect(i.stopped).toBe(true)
    }
    // The log of the runner: complete, private, and as clean.
    const day = readdirSync(join(tmp.dir, 'ops-log'))[0]!
    const file = join(tmp.dir, 'ops-log', day, `look-${r.id}.jsonl`)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const lines = readFileSync(file, 'utf8')
    clean(lines)
    expect(lines).toMatch(/plain\.conf/)
    expect(await ok('ls -A /run/yoda-look 2>/dev/null | wc -l')).toBe('0')
  })

  it('shows a journal line without its extra fields when the person allowed logs, and names when they allowed names', async () => {
    const r = await session([{ reader: { reader: 'files', path: '/home/somchai' } }, { reader: { reader: 'service', unit: 'clinic.service', lines: 50 } }], { job: { scope: { appLogs: true, names: true }, commands: false } })
    expect(r.sandbox).toMatchObject({ state: 'off' })
    expect(r.items[0]!.output).toContain('/home/somchai/ward.bin')
    expect(r.items[1]!.output).toMatch(/Last log lines/)
    r.items.forEach((i) => clean(i.output))
  })

  it('withholds an output with a patient number', async () => {
    const r = await session([{ command: 'echo "saved HN123456"' }])
    expect(r.items[0]).toMatchObject({ status: 'withheld', output: 'patient_number' })
  })

  it("a digits-only patient number does not stop Yoda's own readers on what this server really prints", async () => {
    const asks = [{ reader: 'disks' }, { reader: 'folders', path: '/usr', depth: 1 }, { reader: 'files', path: '/usr/bin' }, { reader: 'processes', sort: 'memory' }].map((reader) => ({ reader }))
    // `####-##-##`: the dates of the files reader. `####` and more: sizes, inodes, process memory, the header of df.
    for (const patientNumber of ['####', '#######', '####-##-##']) {
      const r = await session(asks, { job: { patientNumber } })
      expect(r.items.map((i) => `${i.status} ${i.status === 'done' ? '' : i.output}`), patientNumber).toEqual(asks.map(() => 'done '))
    }
    expect((await session([{ command: 'echo 4096' }], { job: { patientNumber: '####' } })).items[0]).toMatchObject({ status: 'withheld' })
  })

  it('Stop ends a command that ignores signals, on the server', async () => {
    const r = await session([{ command: `trap '' TERM INT HUP; (trap '' TERM; while :; do :; done) & while :; do sleep 1; done`, stopAfterMs: 1500 }])
    expect(r.items).toEqual([])
    expect(await ok("systemctl list-units --all --plain --no-legend 'yoda-look-*' | wc -l")).toBe('0')
    expect(await ok('ps -eo args | grep -c "[w]hile :" || true')).toBe('0')
  })

  it('runs no command when either switch is off, and none for a server that is not listed', async () => {
    const a = await session([{ command: 'echo ran' }], { look: { mode: 'readers', servers: [] } })
    const b = await session([{ command: 'echo ran' }], { job: { commands: false } })
    for (const r of [a, b]) {
      expect(r.sandbox).toMatchObject({ state: 'off' })
      expect(r.items[0]).toMatchObject({ status: 'refused', sha256: null })
    }
    const c = await session([{ command: 'echo ran' }], { look: { mode: 'commands', servers: ['192.0.2.1'] } })
    expect(c.ended).toMatchObject({ reason: 'runner_refused' })
    const d = await session([{ command: 'echo ran' }], { look: { mode: 'off', servers: [] } })
    expect(d.ended).toMatchObject({ reason: 'runner_refused' })
  })

  it('takes no login whose sudo asks for a password, also where the server would not ask', async () => {
    const r = await session([{ command: 'cat' }], { host: { sudoMode: 'password' } })
    expect(r.ended).toMatchObject({ reason: 'no_root' })
    expect(r.items).toEqual([])
  })

  it('without the logs tick only a short list of system services shows its log, by its real name and its own lines', async () => {
    await ok('systemctl daemon-reload; systemctl start docker.service clinic-app.service cron.service; sleep 1; journalctl --sync')
    const units = ['docker.service', 'clinic-app.service', 'dbus.service', 'cron.service', 'clinic-alias.service', 'systemd-journald.service', 'ssh.service', 'user@0.service']
    const asks = units.map((unit) => ({ reader: { reader: 'service', unit, lines: 50 } }))
    const out = (await session(asks)).items.map((i) => i.output)
    for (const i of [0, 1, 2, 7]) expect(out[i], units[i]).toMatch(/did not allow logs/)
    expect(out.join('')).not.toMatch(/container-line|job-line/)
    for (const i of [3, 4]) expect(out[i], units[i]).toMatch(/Last log lines:[\s\S]*cron-own-line/)
    for (const i of [5, 6]) expect(out[i], units[i]).toMatch(/Last log lines:/)
    const allowed = (await session(asks, { job: { scope: { appLogs: true, names: false }, commands: false } })).items.map((i) => i.output)
    expect(allowed[0]).toContain('container-line')
    expect(allowed[3]).toContain('job-line')
    // The distribution's file replaced by one of their own: a service people installed.
    await ok('cp /usr/lib/systemd/system/cron.service /etc/systemd/system/cron.service; systemctl daemon-reload')
    expect((await session([asks[3]!])).items[0]!.output).toMatch(/did not allow logs/)
    await ok('rm /etc/systemd/system/cron.service; systemctl daemon-reload')
  })

  it('without the names tick only system folders have names, wherever apps and people keep theirs', async () => {
    const theirs = ['/opt/somchai-app/uploads', '/tmp/somchai-tmp', '/var/lib/ward/somchai', '/var/lib/docker/overlay2/abc/diff/data/somchai', '/usr/share/nginx/html/somchai', '/usr/local/somchai', '/srv/somchai', '/var/www/somchai', '/snap/ward/somchai']
    const files = [...theirs.map((d) => `${d}/scan.bin`), '/opt/somchai.zip', '/var/lib/docker/containers/abc/abc-json.log', '/var/log/big.log', '/var/cache/apt/archives/big.deb']
    await ok(`mkdir -p ${theirs.join(' ')} /var/lib/docker/containers/abc /var/cache/apt/archives; for f in ${files.join(' ')}; do head -c 3000000 /dev/zero >$f; done`)
    const asks = [{ reader: { reader: 'files', path: '/' } }, { reader: { reader: 'folders', path: '/', depth: 4 } }, { reader: { reader: 'folders', path: '/var/lib/docker/overlay2', depth: 4 } }, ...['/opt', '/var/lib/ward', '/opt/somchai-app', '/var/lib/docker/overlay2/abc/diff/data'].map((path) => ({ reader: { reader: 'files', path } }))]
    const out = (await session(asks)).items.map((i) => i.output)
    expect(out.join('')).not.toContain('somchai')
    for (const f of ['/var/lib/docker/containers/abc/abc-json.log', '/var/log/big.log', '/var/cache/apt/archives/big.deb']) expect(out[0]).toContain(f)
    for (const d of ['/opt', '/var/lib/ward', '/srv']) expect(out[1]).toContain(`\t${d}\n`)
    expect(out[2]).toMatch(/\t\/var\/lib\/docker\/overlay2\/abc\/diff\n[\s\S]*\(2 folders/)
    for (const i of [3, 4]) expect(out[i]).toMatch(/\(\d+ files, \d+ MB of apps, homes and data disks, names not shown\)/)
    for (const i of [5, 6]) expect(out[i]).toMatch(/did not allow names/)
    expect((await session(asks, { job: { scope: { appLogs: false, names: true }, commands: false } })).items[0]!.output).toContain('/opt/somchai-app/uploads/scan.bin')
    await ok(`rm -rf ${theirs.join(' ')} /opt/somchai* /var/lib/docker /var/lib/ward`)
  })

  it("the server's shared memory and its own pages and scripts under /usr are not in the sandbox", async () => {
    await ok(`echo ${CANARY} >/dev/shm/ward-list; chmod 644 /dev/shm/ward-list`)
    const r = await session([
      { command: 'ls -A /dev/shm; cat /dev/shm/ward-list; echo x >/dev/shm/yoda-was-here || echo no write' },
      { command: 'cat /usr/share/nginx/html/index.html /usr/lib/cgi-bin/report /usr/lib/nagios/plugins/check_ward; ls /usr/share/nginx /usr/lib/cgi-bin; grep -rl canary /usr/share /usr/lib /dev 2>/dev/null; echo end' },
    ])
    expect(r.sandbox).toMatchObject({ state: 'ok', failed: [] })
    expect(r.items[0]!.output).toMatch(/no write\n$/)
    expect(r.items[1]!.output).toMatch(/end\n$/)
    r.items.forEach((i) => clean(i.output))
    // Not only masked: the lines are not there.
    expect(r.items.map((i) => i.hiddenLines)).toEqual([0, 0])
    expect(await ok('ls /dev/shm')).toBe('ward-list')
  })

  it('making the sandbox writes to no file of the server, also where /etc has links to them', async () => {
    const id = randomUUID()
    const names = ['group', 'ld.so.cache', 'localtime.data', 'passwd']
    await ok(`cd /srv/real; for n in ${names.join(' ')}; do [ ! -e /etc/$n ] || cp -a /etc/$n /srv/real/$n.was; cat /etc/$n >$n 2>/dev/null || echo real >$n; chmod 666 $n; ln -sf /srv/real/$n /etc/$n; done
      mkdir -p dir/apt; echo real >dir/open; echo real >loose; chmod 666 loose dir/open; chmod 777 dir dir/apt; chown -R 4242:4242 loose dir; ln -sfn /srv/real/dir /etc/clinic/dir; ln -sf /srv/real/loose /etc/clinic/loose`)
    const state = 'cd /srv/real && find . -printf "%p %m %U %G %s %T@\\n" | sort && find . -type f -exec sha256sum {} +'
    const before = await ok(state)
    try {
      expect(await ok(prepareScript(id))).toMatch(/ready$/)
      expect(await ok(state)).toBe(before)
      // The copy has files of its own there.
      expect(await ok(`cd /run/yoda-look/${id}/root/etc && for f in group passwd; do [ -f $f ] && [ ! -L $f ] && grep -c ^root: $f; done`)).toBe('1\n1')
      expect(await trySandbox(root, randomUUID())).toMatchObject({ state: 'ok', failed: [] })
    } finally {
      await ok(`cd /srv/real; for n in ${names.join(' ')}; do rm -f /etc/$n; [ ! -e $n.was ] || cp -a $n.was /etc/$n; done; rm -f /etc/clinic/dir /etc/clinic/loose`)
      await root(cleanupScript(id))
      await root('rm -rf /run/yoda-look')
    }
  })

  it('checks before every command: a sandbox changed during the session runs nothing', async () => {
    const id = randomUUID()
    expect(await trySandbox(root, id)).toMatchObject({ state: 'ok' })
    await ok(`mkdir -p /run/yoda-look/${id}/root/srv`)
    const nonce = randomBytes(16).toString('hex')
    const r = readCommandOutput((await root(commandScript(id, unitName(id, 9), nonce), { stdin: 'echo ran' })).stdout, nonce)
    expect(r).toEqual({ ok: false, failed: ['folders'] })
    await root(cleanupScript(id))
  })

  it('every property left out makes the check refuse, but for the ones another layer covers', async () => {
    const id = randomUUID()
    await ok(prepareScript(id))
    const all = commandProperties(id)
    const starts: string[] = []
    const one = async (i: number) => {
      const nonce = randomBytes(16).toString('hex')
      const out = await root(commandScript(id, unitName(id, i + 1), nonce, 65536, all.filter((_, j) => j !== i)), { stdin: 'echo ran' })
      if (readCommandOutput(out.stdout, nonce).ok) starts.push(all[i]!)
    }
    for (let i = 0; i < all.length; i += 6) await Promise.all(all.slice(i, i + 6).map((_, k) => one(i + k)))
    expect(starts.filter((p) => !SECOND_LAYER.some((s) => p.startsWith(s)))).toEqual([])
    expect(all.length - starts.length).toBeGreaterThan(20)
    await root(stopScript(unitName(id, 1)))
    await root(cleanupScript(id))
  })
})
