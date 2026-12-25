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
  'SystemCallArchitectures=', 'SystemCallFilter=@system-service', 'RuntimeMaxSec=', 'TimeoutStopSec=', 'KillMode=', 'CPUWeight=', 'IOWeight=', 'IOSchedulingClass=', 'UMask=', 'InaccessiblePaths=', 'LimitCORE=',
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
