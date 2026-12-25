import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { authorizedKeysLine, ed25519OpenSshPrivateKey, ed25519PublicLine, parseKnownHostsLine, sealAad, sealTo, type BundleHost, OpsStep, type OpsJob, type OpsProgressInput, type ResolvedPlan } from '@yoda/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { DEFAULT_TOOLS } from '../src/infra/ssh/exec.js'
import { loadOrCreateRunnerKey } from '../src/infra/ssh/keys.js'
import { planHash, runOpsJob, type OpsDeps } from '../src/infra/ssh/ops.js'
import { tempDir } from './helpers.js'

/**
 * Server operations phase 2 (1.103.0) and the phase 3 lock-out guard (1.107.0) against a real sshd in a throwaway local Debian container on 127.0.0.1 (never a
 * real server): the dry run and the run of apt steps, a config file written and edited with its backup and diff, and
 * the automatic rollback after a failed config test. Runs only with YODA_SSHD_TEST=1 and docker (CI's infra-sshd job).
 */

const enabled = process.env.YODA_SSHD_TEST === '1'
const ID = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`
const NAME = `yoda-sshd-ops-test-${process.pid}`
const IMAGE = 'debian:12-slim'

describe.skipIf(!enabled)('ops jobs against a local Debian sshd container', () => {
  const tmp = tempDir()
  const { privateKey } = generateKeyPairSync('ed25519')
  const jwk = privateKey.export({ format: 'jwk' }) as { d: string; x: string }
  const login = { pem: ed25519OpenSshPrivateKey(Buffer.from(jwk.d, 'base64url'), Buffer.from(jwk.x, 'base64url'), 'yoda-ops@test'), line: ed25519PublicLine(Buffer.from(jwk.x, 'base64url'), 'yoda-ops@test') }
  let port = 0
  let hostKey: { algorithm: string; key: string }
  const sh = (cmd: string) => execFileSync('docker', ['exec', NAME, 'sh', '-c', cmd], { encoding: 'utf8', stdio: 'pipe' })

  beforeAll(() => {
    const ctx = join(tmp.dir, 'ctx')
    execFileSync('mkdir', ['-p', ctx])
    writeFileSync(join(ctx, 'authorized_keys'), `${authorizedKeysLine(login.line, ['0.0.0.0/0', '::/0'])}\n`)
    writeFileSync(
      join(ctx, 'setup.sh'),
      `set -e
export DEBIAN_FRONTEND=noninteractive
apt-get -qq update >/dev/null
apt-get -qq install -y --no-install-recommends openssh-server sudo >/dev/null
useradd -m -s /bin/sh yoda-ops
# A key-only account: unlocked without a password.
usermod -p '*' yoda-ops
echo "yoda-ops ALL=(root) NOPASSWD: /bin/sh" > /etc/sudoers.d/yoda-ops
mkdir -p /home/yoda-ops/.ssh /run/sshd /etc/nginx/conf.d
cp /setup/authorized_keys /home/yoda-ops/.ssh/ && chown -R yoda-ops /home/yoda-ops/.ssh
chmod 700 /home/yoda-ops/.ssh && chmod 600 /home/yoda-ops/.ssh/authorized_keys
printf 'listen 80\\nworkers 2\\n' > /etc/nginx/conf.d/app.conf
exec /usr/sbin/sshd -D -e
`,
    )
    execFileSync('docker', ['create', '--name', NAME, '-p', '127.0.0.1::22', IMAGE, 'sh', '/setup/setup.sh'], { stdio: 'pipe' })
    execFileSync('docker', ['cp', ctx, `${NAME}:/setup`], { stdio: 'pipe' })
    execFileSync('docker', ['start', NAME], { stdio: 'pipe' })
    port = Number(execFileSync('docker', ['port', NAME, '22/tcp'], { encoding: 'utf8' }).trim().split('\n')[0]!.split(':').pop())
    // apt installs openssh first: wait until sshd answers, then pin the key the container made.
    for (let i = 0; i < 150; i++) {
      try {
        const line = sh('cat /etc/ssh/ssh_host_ed25519_key.pub')
        const k = parseKnownHostsLine(`x ${line}`)!
        execFileSync('ssh-keyscan', ['-p', String(port), '127.0.0.1'], { stdio: 'pipe' })
        hostKey = { algorithm: k.algorithm, key: k.key }
        break
      } catch {
        execFileSync('sleep', ['1'])
      }
    }
    if (!hostKey!) throw new Error('sshd did not come up')
  }, 300_000)

  afterAll(() => {
    try {
      execFileSync('docker', ['rm', '-f', NAME], { stdio: 'pipe' })
    } catch {
      // already gone
    }
    tmp.remove()
  })

  async function deps(progress: OpsProgressInput[], extra: Partial<OpsDeps> = {}): Promise<OpsDeps> {
    const { key } = await loadOrCreateRunnerKey(join(tmp.dir, 'runner-key.json'))
    return {
      ...extra,
      key,
      tools: DEFAULT_TOOLS,
      parallel: 2,
      log: () => undefined,
      progress: async (i) => {
        progress.push(i)
        return { active: true }
      },
    }
  }
  async function host(d: OpsDeps): Promise<BundleHost> {
    const value = { kind: 'ssh_key', privateKey: login.pem } as const
    return {
      assetId: ID(1),
      name: 'sshd-ops-test',
      address: '127.0.0.1',
      port,
      hostKey: { ...hostKey, fingerprint: 'SHA256:pinned' },
      login: { id: ID(10), kind: 'ssh_key', loginUser: 'yoda-ops', publicKey: login.line, generation: 1, blob: await sealTo(d.key.publicKey, value, sealAad(ID(10), 'ssh_key', d.key.fingerprint)) },
      sudoMode: 'nopasswd',
      sudo: null,
    }
  }
  // Parsed as core parses the AI's plan, so the defaults (owner, mode, comment) are filled in as in a real job.
  const step = (id: string, kind: string, params: Record<string, unknown> = {}, rollback = 'none-needed') => OpsStep.parse({ id, kind, params, title: id, titleTh: id, why: 'test', rollback })
  function plan(steps: ResolvedPlan['steps'], n: number): ResolvedPlan {
    return {
      planId: ID(80 + n),
      goal: 'test',
      goalTh: 'test',
      siteId: ID(79),
      targets: [ID(1)],
      batches: [[ID(1)]],
      pauseBetween: 'none',
      steps,
      verify: [{ kind: 'no-new-failed-units' }],
      expectedDowntime: { perHost: 'none', total: 'none' },
      notes: '',
      unsure: false,
      risk: 'medium',
      stepRisks: [],
      rule: 'one',
      requesterMayApprove: false,
      ownerNeededFor: [],
      ownerOrAdminNeededFor: [],
      blastRadiusAck: false,
    }
  }
  async function job(kind: 'ops_check' | 'ops_run', p: ResolvedPlan, d: OpsDeps, runN = 1, expect: Record<string, Record<string, string>> = {}): Promise<OpsJob> {
    const hosts = [await host(d)]
    const hash = planHash(p)
    return kind === 'ops_check' ? { id: ID(60 + runN), kind, plan: p, planHash: hash, hosts, skipped: [], production: [] } : { id: ID(60 + runN), kind, runId: ID(70 + runN), batch: 0, plan: p, planHash: hash, hosts, skipped: [], production: [], expect, failBudget: 0 }
  }
  /** A dry run, then the run with what the dry run saw (as core sends it, review of #210 M1). */
  async function dryThenRun(p: ResolvedPlan, runN: number, between?: () => void, extra: Partial<OpsDeps> = {}) {
    const progress: OpsProgressInput[] = []
    const d = await deps(progress, extra)
    const check = await runOpsJob(d, await job('ops_check', p, d, runN))
    const seen: Record<string, string> = {}
    for (const r of [...progress.flatMap((x) => x.steps), ...check.steps]) if (r.expect) seen[r.stepId] = r.expect
    between?.()
    progress.length = 0
    const r = await runOpsJob(d, await job('ops_run', p, d, runN + 10, { [ID(1)]: seen }))
    return { r, all: [...progress.flatMap((x) => x.steps), ...r.steps] }
  }

  const CONF = '/etc/nginx/conf.d/app.conf'
  const NEW_CONF = 'listen 8080\nworkers 4\n'
  const steps = () => [
    step('update', 'apt.update'),
    step('upgrade', 'apt.upgrade'),
    step('write', 'file.write', { path: CONF, content: NEW_CONF }, 'restore-files'),
    step('edit', 'file.edit', { path: CONF, marker: 'limits', block: 'max_body 10m', state: 'present', comment: '#' }, 'restore-files'),
    step('hello', 'command', { command: `cat ${CONF}`, asRoot: false }),
  ]

  it('dry-runs without changing anything: apt on a private copy of the lists, the diff of the file it would write', async () => {
    // An update hook and the package cache must stay untouched by a dry run (re-review of #210, N3).
    sh(`echo 'APT::Update::Post-Invoke { "touch /tmp/yoda-hook-ran"; };' > /etc/apt/apt.conf.d/99yoda-test-hook`)
    const cacheBefore = sh('stat -c %Y /var/cache/apt/pkgcache.bin 2>/dev/null || echo none')
    const progress: OpsProgressInput[] = []
    const d = await deps(progress)
    const r = await runOpsJob(d, await job('ops_check', plan(steps(), 1), d))
    expect(sh('ls /tmp/yoda-hook-ran 2>/dev/null || echo none').trim()).toBe('none')
    expect(sh('stat -c %Y /var/cache/apt/pkgcache.bin 2>/dev/null || echo none')).toBe(cacheBefore)
    sh('rm -f /etc/apt/apt.conf.d/99yoda-test-hook')
    const all = [...progress.flatMap((p) => p.steps), ...r.steps]
    expect(r.hosts[0], JSON.stringify(all.filter((s) => s.status === 'failed'))).toMatchObject({ outcome: 'ok' })
    expect(all.find((s) => s.stepId === 'upgrade')).toMatchObject({ phase: 'check', status: expect.stringMatching(/^(ok|changed)$/), expect: expect.stringMatching(/^install:/) })
    expect(all.find((s) => s.stepId === 'upgrade')!.command).toContain('Dir::State::Lists=')
    const write = all.find((s) => s.stepId === 'write')!
    expect(write.diff).toContain('+listen 8080')
    expect(write.diff).toContain('-listen 80')
    // The edit after the write is diffed against what the write would leave.
    expect(all.find((s) => s.stepId === 'edit')!.diff).toContain('+# BEGIN YODA limits')
    // Nothing written in check mode; the private lists are gone.
    expect(sh(`cat ${CONF}`)).toBe('listen 80\nworkers 2\n')
    expect(sh('ls /var/tmp | grep -c yoda-apt || true').trim()).toBe('0')
    expect(JSON.stringify(r)).not.toContain('PRIVATE KEY')
  }, 600_000)

  it('runs: apt update and exactly the dry run upgrade, the file written and edited after a backup, verified', async () => {
    const { r, all } = await dryThenRun(plan(steps(), 2), 2)
    expect(r.hosts[0], JSON.stringify(all.filter((s) => s.status === 'failed'))).toMatchObject({ outcome: 'ok' })
    expect(all.find((s) => s.stepId === 'update')).toMatchObject({ phase: 'run', status: 'changed', exitCode: 0 })
    expect(all.find((s) => s.stepId === 'upgrade')).toMatchObject({ phase: 'run', status: expect.stringMatching(/^(ok|changed)$/) })
    expect(sh(`cat ${CONF}`)).toBe(`${NEW_CONF}# BEGIN YODA limits\nmax_body 10m\n# END YODA limits\n`)
    // The original was backed up under this run before the first change (O10).
    expect(sh(`cat /var/backups/yoda/${ID(82)}/write/files${CONF}`)).toBe('listen 80\nworkers 2\n')
    expect(all.find((s) => s.stepId === 'hello')!.output).toContain('max_body 10m')
    expect(all.find((s) => s.phase === 'verify')).toMatchObject({ status: 'ok' })
    expect(JSON.stringify(all)).not.toContain('PRIVATE KEY')
  }, 900_000)

  it('stops a host whose file changed after the dry run (base_changed), writing nothing', async () => {
    const p = plan([step('write', 'file.write', { path: CONF, content: 'other\n' }, 'restore-files')], 3)
    const { r } = await dryThenRun(p, 3, () => sh(`echo '# edited by hand' >> ${CONF}`))
    expect(r.hosts[0]).toMatchObject({ outcome: 'base_changed' })
    expect(sh(`tail -n 1 ${CONF}`)).toBe('# edited by hand\n')
  }, 300_000)

  it('refuses a path through a symlinked folder', async () => {
    sh('mkdir -p /etc/cron.d && ln -sfn /etc/cron.d /etc/nginx/sneaky')
    const p = plan([step('write', 'file.write', { path: '/etc/nginx/sneaky/x', content: 'x\n' })], 4)
    const progress: OpsProgressInput[] = []
    const d = await deps(progress)
    const r = await runOpsJob(d, await job('ops_check', p, d, 4))
    const all = [...progress.flatMap((x) => x.steps), ...r.steps]
    expect(all[0]).toMatchObject({ status: 'failed', note: 'refused: the path goes through a symlink' })
    expect(sh('ls /etc/cron.d/x 2>/dev/null || echo none').trim()).toBe('none')
  }, 300_000)

  it('refuses to write in a folder someone else may write to (re-review of #210, N8)', async () => {
    sh('mkdir -p /etc/nginx/loose && chmod 0777 /etc/nginx/loose')
    const p = plan([step('write', 'file.write', { path: '/etc/nginx/loose/x.conf', content: 'server_tokens off;\n' })], 6)
    const { r, all } = await dryThenRun(p, 6)
    expect(r.hosts[0]).toMatchObject({ outcome: 'failed' })
    expect(all.find((s) => s.phase === 'run')!.output).toContain("not root's alone")
    expect(sh('ls /etc/nginx/loose/x.conf 2>/dev/null || echo none').trim()).toBe('none')
    sh('rm -rf /etc/nginx/loose')
  }, 300_000)

  it("an edit leaves a loose file root's without group or other write (re-review 2 of #210, nit 2)", async () => {
    sh("printf 'server_tokens on;\\n' > /etc/nginx/conf.d/loose.conf && chown nobody:nogroup /etc/nginx/conf.d/loose.conf && chmod 6666 /etc/nginx/conf.d/loose.conf")
    const p = plan([step('edit', 'file.edit', { path: '/etc/nginx/conf.d/loose.conf', marker: 'm', block: 'server_tokens off;', state: 'present', comment: '#' }, 'restore-files')], 7)
    const { r, all } = await dryThenRun(p, 7)
    expect(r.hosts[0], JSON.stringify(all.filter((s) => s.status === 'failed'))).toMatchObject({ outcome: 'ok' })
    expect(sh("stat -c '%U %G %a' /etc/nginx/conf.d/loose.conf").trim()).toBe('root nogroup 644')
    expect(sh('cat /etc/nginx/conf.d/loose.conf')).toContain('server_tokens off;')
    sh('rm -f /etc/nginx/conf.d/loose.conf')
  }, 300_000)

  it('puts the files back when the config test after them fails', async () => {
    const before = sh(`cat ${CONF}`)
    // haproxy is not installed: its config test fails, and the run restores the file it wrote.
    const p = plan([step('write', 'file.write', { path: CONF, content: 'broken\n' }, 'restore-files'), step('test', 'config.test', { tool: 'haproxy', file: '/etc/haproxy/haproxy.cfg' })], 5)
    const { r, all } = await dryThenRun(p, 5)
    expect(r.hosts[0]).toMatchObject({ outcome: 'failed' })
    expect(all.find((s) => s.stepId === 'test')).toMatchObject({ status: 'failed' })
    expect(all.find((s) => s.phase === 'rollback')).toMatchObject({ status: 'changed' })
    expect(sh(`cat ${CONF}`)).toBe(before)
  }, 300_000)

  // Phase 3 (1.107.0): sshd changes under the lock-out guard. No systemd here, so the guard is the detached sleeper and
  // sshd is reloaded by its pid file, as on a host without systemd.
  const DROP_IN = '/etc/ssh/sshd_config.d/00-yoda-hardening.conf'

  it('an sshd drop-in that keeps the login working: tested, written, reloaded, the guard cancelled', async () => {
    const p = plan([step('sshd', 'ssh.config', { marker: 'hardening', block: 'MaxAuthTries 4\nX11Forwarding no' })], 8)
    const { r, all } = await dryThenRun(p, 8, undefined, { guardSeconds: 5 })
    expect(r.hosts[0], JSON.stringify(all.filter((s) => s.status === 'failed'))).toMatchObject({ outcome: 'ok' })
    expect(all.find((s) => s.phase === 'run')!.note).toMatch(/a new login works/)
    expect(sh(`cat ${DROP_IN}`)).toContain('MaxAuthTries 4')
    // The guard is gone: no timer left to undo a good change.
    execFileSync('sleep', ['8'])
    expect(sh(`cat ${DROP_IN}`)).toContain('MaxAuthTries 4')
    expect(sh(`ls /var/backups/yoda/${ID(88)}/sshd/guard.sh.pid 2>/dev/null || echo none`).trim()).toBe('none')
  }, 300_000)

  it('an sshd drop-in that locks the login out is undone by the host itself', async () => {
    sh(`rm -f ${DROP_IN}`)
    const p = plan([step('sshd', 'ssh.config', { marker: 'hardening', block: 'AllowUsers nobody' })], 9)
    const { r, all } = await dryThenRun(p, 9, undefined, { guardSeconds: 5 })
    expect(r.hosts[0]).toMatchObject({ outcome: 'failed' })
    expect(all.find((s) => s.phase === 'run')!.note).toMatch(/the lock-out guard put it back/)
    expect(all.find((s) => s.phase === 'rollback')).toMatchObject({ status: 'changed' })
    expect(sh(`ls ${DROP_IN} 2>/dev/null || echo none`).trim()).toBe('none')
    // And the login works again: a fresh dry run of a harmless step reaches the host.
    const progress: OpsProgressInput[] = []
    const d = await deps(progress)
    const again = await runOpsJob(d, await job('ops_check', plan([step('hello', 'command', { command: 'true', asRoot: false })], 10), d, 30))
    expect(again.hosts[0]).toMatchObject({ outcome: 'ok' })
  }, 300_000)

  it('refuses an sshd setting that is not hardening, before anything runs', async () => {
    const p = plan([OpsStep.parse({ id: 'sshd', kind: 'ssh.config', params: { marker: 'x', block: 'AuthorizedKeysCommand /tmp/x' }, title: 'x', titleTh: 'x', why: 'x', rollback: 'none-needed' })], 11)
    const progress: OpsProgressInput[] = []
    const d = await deps(progress)
    const r = await runOpsJob(d, await job('ops_check', p, d, 31))
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/sshd_setting_not_allowed/) })
  }, 300_000)
})
