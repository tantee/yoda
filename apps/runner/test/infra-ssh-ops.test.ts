import { createHash } from 'node:crypto'
import { canonicalJson, type BundleHost, type OpsJob, type OpsProgressInput, type OpsStepResult, type ResolvedPlan } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import type { RunResult } from '../src/infra/ssh/exec.js'
import type { Connected } from '../src/infra/ssh/jobs.js'
import { aptCounts, aptListsDir, becomeCommand, blockEdit, editMeta, maskOutput, opsJobProblem, parseAptPlan, planHash, runOpsJob, unifiedDiff, type OpsDeps } from '../src/infra/ssh/ops.js'

/**
 * The phase 2 executor on the runner, with a fake SSH session (nothing connects anywhere): every command is rendered
 * here from the typed steps; outputs are masked; stop on first failure, the automatic file rollback, reboots one at a
 * time, a person's stop. The real ssh path runs against a local sshd container in infra-ssh-ops-sshd.test.ts.
 */

const ID = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`
const SUDO_PW = ['sudo', 'pw', 'local', 'only'].join('-')

type Script = (command: string, stdin: string | undefined) => Partial<RunResult> | undefined

function host(n: number, sudoMode: BundleHost['sudoMode'] = 'nopasswd'): BundleHost {
  return {
    assetId: ID(n),
    name: `test-${n}`,
    address: `10.0.0.${n}`,
    port: 22,
    hostKey: { algorithm: 'ssh-ed25519', key: 'AAAA', fingerprint: 'SHA256:x' },
    login: { id: ID(90), kind: 'ssh_key', loginUser: 'yoda-ops', publicKey: 'ssh-ed25519 AAAA', generation: 1, blob: 'ys1.x' },
    sudoMode,
    sudo: null,
  }
}

function plan(steps: ResolvedPlan['steps'], targets: string[], extra: Partial<ResolvedPlan> = {}): ResolvedPlan {
  return {
    planId: ID(80),
    goal: 'g',
    goalTh: 'g',
    siteId: ID(81),
    targets,
    batches: [targets],
    pauseBetween: 'none',
    steps,
    verify: [],
    expectedDowntime: { perHost: '', total: '' },
    notes: '',
    unsure: false,
    risk: 'medium',
    stepRisks: [],
    rule: 'one',
    requesterMayApprove: false,
    ownerNeededFor: [],
    ownerOrAdminNeededFor: [],
    blastRadiusAck: false,
    ...extra,
  }
}

const step = (id: string, kind: string, params: Record<string, unknown> = {}) => ({ id, kind, params, title: id, titleTh: id, why: '', rollback: 'none-needed' }) as ResolvedPlan['steps'][number]

function job(kind: 'ops_check' | 'ops_run', p: ResolvedPlan, hosts: BundleHost[], expect: Record<string, Record<string, string>> = {}): OpsJob {
  const hash = createHash('sha256').update(canonicalJson(p)).digest('hex')
  return kind === 'ops_check' ? { id: ID(70), kind, plan: p, planHash: hash, hosts, skipped: [], production: [] } : { id: ID(70), kind, runId: ID(71), batch: 0, plan: p, planHash: hash, hosts, skipped: [], production: [], expect, failBudget: 0 }
}
const sha = (t: string) => createHash('sha256').update(t).digest('hex')

/** Deps whose connection is a fake session answering from `script`; records every command per host. */
function fake(script: Script, opts: { sudoPassword?: string; progress?: (i: OpsProgressInput) => { active: boolean } } = {}) {
  const calls: { host: string; command: string; stdin?: string }[] = []
  const progress: OpsProgressInput[] = []
  const deps: OpsDeps = {
    key: {} as never,
    tools: { ssh: 'ssh', keyscan: 'ssh-keyscan', agent: 'ssh-agent' },
    parallel: 5,
    log: () => undefined,
    sleep: async () => undefined,
    rebootWaitMs: 1000,
    progress: async (i) => {
      progress.push(i)
      return opts.progress?.(i) ?? { active: true }
    },
    connect: async (_d, h) => {
      const c: Connected = {
        secrets: ['PRIVATE-KEY-VALUE', ...(opts.sudoPassword ? [opts.sudoPassword] : [])],
        sudoPassword: opts.sudoPassword ?? null,
        session: {
          exec: async (command, o = {}) => {
            calls.push({ host: h.name, command, stdin: o.stdin })
            await new Promise((r) => setTimeout(r, 1))
            return { code: 0, stdout: '', stderr: '', timedOut: false, ...(script(`${h.name}: ${command}`, o.stdin) ?? {}) }
          },
          close: async () => undefined,
        },
      }
      return { ok: true, c }
    },
  }
  return { deps, calls, progress }
}

const allSteps = (p: OpsProgressInput[], extra: OpsStepResult[] = []) => [...p.flatMap((x) => x.steps), ...extra]

describe('pure helpers', () => {
  it('edits a marked block, diffs with secret lines hidden, masks values and their encodings', () => {
    const base = 'server {\n  listen 80;\n}\n'
    const added = blockEdit(base, 'hardening', 'server_tokens off;', 'present', '#')
    expect(added).toBe('server {\n  listen 80;\n}\n# BEGIN YODA hardening\nserver_tokens off;\n# END YODA hardening\n')
    expect(blockEdit(added, 'hardening', 'server_tokens off;\nadd_header X-Frame-Options DENY;', 'present', '#')).toContain('add_header X-Frame-Options DENY;\n# END YODA hardening')
    expect(blockEdit(added, 'hardening', '', 'absent', '#')).toBe(base)
    const diff = unifiedDiff('/etc/x.conf', 'a\nb\npassword secretvalue\nc\n', 'a\nb\npassword secretvalue\nd\n')
    expect(diff).toContain('-c')
    expect(diff).toContain('+d')
    expect(diff).not.toContain('secretvalue')
    expect(unifiedDiff('/x', 'same', 'same')).toBe('')
    const pw = 'Hunter2-Hunter2'
    const out = maskOutput(`ok ${pw} ${Buffer.from(pw).toString('base64')}\nAKIAIOSFODNN7EXAMPLE`, [pw])
    expect(out).not.toContain(pw)
    expect(out).not.toContain(Buffer.from(pw).toString('base64'))
    expect(out).toContain('[hidden: looks like a secret]')
    expect(aptCounts('3 upgraded, 1 newly installed, 0 to remove and 2 not upgraded.')).toEqual({ upgraded: 3, installed: 1, removed: 0 })
  })

  it('becomes root without ever putting the sudo password on a command line', () => {
    expect(becomeCommand({ sudoMode: 'nopasswd', login: { loginUser: 'yoda-ops' } } as BundleHost, 'id', false)!.command).toMatch(/^sudo -n \/bin\/sh -c /)
    expect(becomeCommand({ sudoMode: 'password', login: { loginUser: 'yoda-ops' } } as BundleHost, 'id', true)).toMatchObject({ command: expect.stringMatching(/^sudo -S -p '' /), stdinPassword: true })
    expect(becomeCommand({ sudoMode: 'none', login: { loginUser: 'yoda-ops' } } as BundleHost, 'id', false)).toBeNull()
    expect(becomeCommand({ sudoMode: 'none', login: { loginUser: 'root' } } as BundleHost, 'id', false)!.command).toMatch(/^\/bin\/sh -c /)
  })

  it('refuses a job whose plan does not match its hash, or that breaks the catalogue rules', () => {
    const p = plan([step('up', 'apt.update')], [ID(1)])
    const ok = job('ops_check', p, [host(1)])
    expect(opsJobProblem(ok)).toBeNull()
    expect(planHash(p)).toBe(ok.planHash)
    expect(opsJobProblem({ ...ok, plan: { ...p, steps: [step('up', 'apt.full-upgrade')] } })).toMatch(/hash/)
    const bad = plan([step('x', 'command', { command: 'cat /etc/shadow', asRoot: true })], [ID(1)])
    expect(opsJobProblem(job('ops_check', bad, [host(1)]))).toMatch(/catalogue rules \(command_refused\)/)
  })
})

describe('dry run (check mode)', () => {
  it('simulates apt, diffs files without writing them, and marks what a dry run cannot check', async () => {
    const p = plan(
      [
        step('update', 'apt.update'),
        step('upgrade', 'apt.upgrade'),
        step('conf', 'file.write', { path: '/etc/nginx/conf.d/yoda.conf', content: 'server_tokens off;\n', owner: 'root', group: 'root', mode: '0644' }),
        step('free', 'command', { command: 'echo hi', asRoot: true }),
      ],
      [ID(1)],
    )
    const { deps, calls, progress } = fake((c) => {
      if (c.includes('apt-get -s')) return { stdout: 'Inst openssl [3.0.2] (3.0.3 Ubuntu)\nInst libc6 [2.35] (2.36 Ubuntu)\n2 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.\n' }
      if (c.includes('@@exists@@')) return { stdout: '@@exists@@ root root 644\nserver_tokens on;\n' }
      return undefined
    })
    const report = await runOpsJob(deps, job('ops_check', p, [host(1)]))
    expect(report.hosts).toEqual([{ assetId: ID(1), outcome: 'ok' }])
    const steps = allSteps(progress, report.steps)
    expect(steps.map((s) => [s.stepId, s.phase, s.status])).toEqual([
      ['update', 'check', 'ok'],
      ['upgrade', 'check', 'changed'],
      ['conf', 'check', 'changed'],
      ['free', 'check', 'not_checked'],
    ])
    expect(steps.find((s) => s.stepId === 'upgrade')!.note).toBe('2 to upgrade: libc6=2.36 openssl=3.0.3')
    // What the run must find: the exact packages, the file's pre-image (review of #210, M1).
    expect(steps.find((s) => s.stepId === 'upgrade')!.expect).toBe('install:libc6=2.36 openssl=3.0.3;remove:')
    expect(steps.find((s) => s.stepId === 'conf')!.expect).toBe(`sha256:${sha('server_tokens on;\n')} root root 644`)
    expect(steps.find((s) => s.stepId === 'conf')!.diff).toContain('+server_tokens off;')
    // Nothing was changed: no real apt, no write, no free command.
    const all = calls.map((c) => c.command).join('\n')
    expect(all).not.toMatch(/apt-get -q -o DPkg::Lock::Timeout=120 update|base64 -d|echo hi/)
    expect(all).toContain('sudo -n /bin/sh -c')
  })
})

describe('a batch (run mode)', () => {
  it('stops on the first failure: the other host finishes its current step and starts nothing new', async () => {
    const p = plan([step('update', 'apt.update'), step('upgrade', 'apt.upgrade'), step('again', 'apt.update')], [ID(1), ID(2)])
    let slow = 0
    const { deps, calls } = fake((c) => {
      if (c.startsWith('test-1') && c.includes(' update')) return { code: 100, stderr: 'E: Could not get lock /var/lib/dpkg/lock-frontend' }
      if (c.startsWith('test-2') && c.includes(' update')) slow++
      return undefined
    })
    const report = await runOpsJob(deps, job('ops_run', p, [host(1), host(2)]))
    expect(report.hosts.find((h) => h.assetId === ID(1))).toMatchObject({ outcome: 'failed', error: expect.stringContaining('update') })
    expect(report.hosts.find((h) => h.assetId === ID(2))).toMatchObject({ outcome: 'stopped' })
    expect(slow).toBe(1)
    expect(calls.filter((c) => c.host === 'test-2' && c.command.includes('upgrade'))).toEqual([])
  })

  it('a failed config test after a file change puts the file back and reloads nothing new', async () => {
    const p = plan(
      [
        step('conf', 'file.edit', { path: '/etc/nginx/nginx.conf', marker: 'hardening', block: 'server_tokens off;', state: 'present', comment: '#' }),
        step('test', 'config.test', { tool: 'nginx' }),
        step('reload', 'service.reload', { unit: 'nginx' }),
      ],
      [ID(1)],
    )
    const { deps, calls, progress } = fake((c) => {
      if (c.includes('@@exists@@')) return { stdout: '@@exists@@ root root 644\nhttp {\n}\n' }
      if (c.includes('nginx -t')) return { code: 1, stdout: 'nginx: [emerg] unknown directive' }
      return undefined
    })
    const report = await runOpsJob(deps, job('ops_run', p, [host(1)], { [ID(1)]: { conf: `sha256:${sha('http {\n}\n')} root root 644` } }))
    expect(report.hosts[0]).toMatchObject({ outcome: 'failed' })
    const steps = allSteps(progress, report.steps)
    expect(steps.map((s) => [s.stepId, s.phase, s.status])).toEqual([
      ['conf', 'run', 'changed'],
      ['test', 'run', 'failed'],
      ['rollback', 'rollback', 'changed'],
    ])
    const commands = calls.map((c) => c.command).join('\n')
    // The write checked the file had not changed since it was read, backed it up, and the rollback copied it back.
    expect(commands).toContain('sha256sum')
    expect(commands).toContain('/var/backups/yoda/')
    expect(commands).toMatch(/cp -a -- .*\/var\/backups\/yoda\/.*\/etc\/nginx\/nginx.conf.*\/etc\/nginx\/nginx.conf/)
    expect(commands).not.toContain('systemctl reload')
  })

  it('reboots one host at a time and waits for a new boot id', async () => {
    const p = plan([step('boot', 'reboot')], [ID(1), ID(2)], { risk: 'high' })
    let rebooting = 0
    let most = 0
    const boots = new Map<string, number>()
    const { deps, progress } = fake((c) => {
      const h = c.slice(0, c.indexOf(':'))
      if (c.includes('boot_id')) return { stdout: `boot-${boots.get(h) ?? 0}\n` }
      if (c.includes('systemctl reboot')) {
        rebooting++
        most = Math.max(most, rebooting)
        boots.set(h, (boots.get(h) ?? 0) + 1)
        setTimeout(() => rebooting--, 0)
      }
      return undefined
    })
    const report = await runOpsJob(deps, job('ops_run', p, [host(1), host(2)]))
    expect(report.hosts.map((h) => h.outcome)).toEqual(['ok', 'ok'])
    expect(most).toBe(1)
    expect(allSteps(progress).map((s) => s.note)).toEqual(['back after reboot', 'back after reboot'])
  })

  it('a host that does not come back from a reboot fails the batch', async () => {
    const { deps } = fake((c) => (c.includes('boot_id') ? { stdout: 'same\n' } : undefined))
    const report = await runOpsJob(deps, job('ops_run', plan([step('boot', 'reboot')], [ID(1)]), [host(1)]))
    expect(report.hosts[0]).toMatchObject({ outcome: 'not_back' })
  })

  it("a person's stop is heard before the next step", async () => {
    const p = plan([step('a', 'apt.update'), step('b', 'apt.upgrade')], [ID(1)])
    let n = 0
    const { deps, calls } = fake(() => undefined, { progress: () => ({ active: ++n < 2 }) })
    const report = await runOpsJob(deps, job('ops_run', p, [host(1)]))
    expect(report.hosts[0]).toMatchObject({ outcome: 'stopped', error: 'stopped by a person' })
    expect(calls.some((c) => c.command.includes('upgrade'))).toBe(false)
  })

  it('masks the sudo password and the key wherever they show up, and sends the sudo password only on stdin', async () => {
    const p = plan([step('free', 'command', { command: 'echo done', asRoot: true })], [ID(1)])
    const { deps, calls, progress } = fake(() => ({ stdout: `done ${SUDO_PW} PRIVATE-KEY-VALUE` }), { sudoPassword: SUDO_PW })
    await runOpsJob(deps, job('ops_run', p, [host(1, 'password')]))
    const out = allSteps(progress)[0]!.output
    expect(out).not.toContain(SUDO_PW)
    expect(out).not.toContain('PRIVATE-KEY-VALUE')
    expect(calls.every((c) => !c.command.includes(SUDO_PW))).toBe(true)
    expect(calls.find((c) => c.command.includes('echo done'))!.stdin).toBe(`${SUDO_PW}\n`)
  })

  it('review of #210 M1: a file or the packages that moved since the dry run stop the host (base_changed)', async () => {
    const p = plan([step('conf', 'file.write', { path: '/etc/nginx/conf.d/a.conf', content: 'new\n', owner: 'root', group: 'root', mode: '0644' })], [ID(1)])
    const { deps, calls } = fake((c) => (c.includes('@@exists@@') ? { stdout: '@@exists@@ root root 644\nchanged by someone\n' } : undefined))
    const r = await runOpsJob(deps, job('ops_run', p, [host(1)], { [ID(1)]: { conf: `sha256:${sha('old\n')} root root 644` } }))
    expect(r.hosts[0]).toMatchObject({ outcome: 'base_changed' })
    expect(calls.some((c) => c.command.includes('base64 -d'))).toBe(false)

    const up = plan([step('upgrade', 'apt.upgrade')], [ID(1)])
    const sim = 'Inst openssl [3.0.2] (3.0.3 Debian)\nInst linux-image-amd64 [6.1.1] (6.1.2 Debian)\n'
    const a = fake((c) => (c.includes('apt-get -s') ? { stdout: sim } : undefined))
    const ra = await runOpsJob(a.deps, job('ops_run', up, [host(1)], { [ID(1)]: { upgrade: 'install:openssl=3.0.3;remove:' } }))
    expect(ra.hosts[0]).toMatchObject({ outcome: 'base_changed' })
    expect(a.calls.some((c) => c.command.includes('-y'))).toBe(false)
    // As in the dry run: exactly those versions are installed.
    const b = fake((c) => (c.includes('apt-get -s') ? { stdout: 'Inst openssl [3.0.2] (3.0.3 Debian)\n' } : undefined))
    const rb = await runOpsJob(b.deps, job('ops_run', up, [host(1)], { [ID(1)]: { upgrade: 'install:openssl=3.0.3;remove:' } }))
    expect(rb.hosts[0]).toMatchObject({ outcome: 'ok' })
    expect(b.calls.map((c) => c.command).find((c) => c.includes(' -y '))).toMatch(/install --only-upgrade .*openssl=3\.0\.3/)
  })

  it('re-review of #210: apt expectations are package lists only; the check changes no apt state; writes re-check the folder (N3, N8, nit)', async () => {
    expect(parseAptPlan('install:openssl=3.0.3 libc6:amd64=2.36-9;remove:old')).toEqual({ install: ['openssl=3.0.3', 'libc6:amd64=2.36-9'], remove: ['old'] })
    for (const bad of ['install:-oDpkg::Pre-Invoke::=id;remove:', 'install:openssl;remove:', 'install:;remove:-y', 'install:a=1 $(id)=2;remove:']) expect(parseAptPlan(bad), bad).toBeNull()
    const up = plan([step('upgrade', 'apt.upgrade')], [ID(1)])
    const a = fake(() => undefined)
    const ra = await runOpsJob(a.deps, job('ops_run', up, [host(1)], { [ID(1)]: { upgrade: 'install:-oDpkg::Pre-Invoke::=id;remove:' } }))
    expect(ra.hosts[0]).toMatchObject({ outcome: 'base_changed' })
    expect(a.calls.some((c) => c.command.includes('apt-get'))).toBe(false)

    const check = plan([step('update', 'apt.update'), step('upgrade', 'apt.upgrade')], [ID(1)])
    const b = fake((c) => (c.includes('mkdir -m 700 -- "$L"') ? { stdout: '@@lists@@ /var/tmp/yoda-apt-0123456789abcdef\n' } : undefined))
    await runOpsJob(b.deps, job('ops_check', check, [host(1)]))
    const update = b.calls.map((c) => c.command).find((c) => /L=\/var\/tmp\/yoda-apt-[0-9a-f]{16}; mkdir -m 700 -- "\$L"/.test(c))!
    expect(update).toContain('#clear APT::Update::Post-Invoke;')
    expect(update).toContain('-o Dir::Cache::pkgcache= -o Dir::Cache::srcpkgcache=')
    expect(update).toMatch(/find \/var\/tmp -maxdepth 1 -name .*yoda-apt-\*.* -type d -mtime \+0/)
    const sim = b.calls.map((c) => c.command).find((c) => c.includes('apt-get -s'))!
    expect(sim).toMatch(/-c .*\/var\/tmp\/yoda-apt-0123456789abcdef\/apt\.conf/)
    expect(sim).toContain('-o Dir::Cache::pkgcache=')

    const w = plan([step('conf', 'file.write', { path: '/etc/nginx/conf.d/a.conf', content: 'x\n', owner: 'root', group: 'root', mode: '0644' })], [ID(1)])
    const c = fake((cmd) => (cmd.includes('@@exists@@') ? { stdout: '@@missing@@\n' } : undefined))
    await runOpsJob(c.deps, job('ops_run', w, [host(1)], { [ID(1)]: { conf: 'missing' } }))
    const script = c.calls.map((x) => x.command).find((x) => x.includes('base64 -d'))!
    expect(script).toContain('mv -fT --')
    expect(script).toMatch(/W=.*\/etc\/nginx/)
    expect(script).toContain('-perm /022')
  })

  it('the dry run\'s private apt lists never make its commands look like a secret (flaky infra-sshd on main)', async () => {
    // mktemp's mixed-case names looked like a key to secretLine about half the time, and the whole simulated
    // upgrade command was then hidden. The runner's own names are lowercase hex: never masked, whatever they are.
    const names = new Set(Array.from({ length: 20_000 }, aptListsDir))
    expect(names.size).toBe(20_000)
    for (const L of names) {
      expect(L).toMatch(/^\/var\/tmp\/yoda-apt-[0-9a-f]{16}$/)
      const line = `apt-get -s -q -c '${L}/apt.conf' -o Dir::State::Lists='${L}/lists' upgrade`
      expect(maskOutput(line, []), line).toBe(line)
    }
    // And through a whole dry run: the update step's name comes back and the upgrade step's command shows it.
    for (let i = 0; i < 200; i++) {
      const check = plan([step('update', 'apt.update'), step('upgrade', 'apt.upgrade')], [ID(1)])
      const f = fake((c) => {
        const m = /L=(\/var\/tmp\/yoda-apt-[0-9a-f]{16}); mkdir -m 700/.exec(c)
        return m ? { stdout: `@@lists@@ ${m[1]}\n` } : undefined
      })
      const r = await runOpsJob(f.deps, job('ops_check', check, [host(1)]))
      const upgrade = [...f.progress.flatMap((p) => p.steps), ...r.steps].find((s) => s.stepId === 'upgrade')!
      expect(upgrade.command).toMatch(/Dir::State::Lists='\/var\/tmp\/yoda-apt-[0-9a-f]{16}\/lists'/)
    }
  })

  it('review of #210 B2: a path through a symlink is refused on the host', async () => {
    const p = plan([step('conf', 'file.write', { path: '/etc/nginx/conf.d/a.conf', content: 'x\n', owner: 'root', group: 'root', mode: '0644' })], [ID(1)])
    const { deps, progress } = fake((c) => (c.includes('realpath -m') ? { code: 4, stderr: 'the path goes through a symlink' } : undefined))
    const r = await runOpsJob(deps, job('ops_check', p, [host(1)]))
    expect(r.hosts[0]).toMatchObject({ outcome: 'failed' })
    expect(allSteps(progress, r.steps)[0]).toMatchObject({ status: 'failed', note: 'refused: the path goes through a symlink' })
  })

  it('review of #210 M1: in a dry run, a later step on the same file sees what the earlier one would write', async () => {
    const p = plan(
      [
        step('w', 'file.write', { path: '/etc/nginx/conf.d/a.conf', content: 'a\n', owner: 'root', group: 'root', mode: '0644' }),
        step('e', 'file.edit', { path: '/etc/nginx/conf.d/a.conf', marker: 'm', block: 'b', state: 'present', comment: '#' }),
      ],
      [ID(1)],
    )
    const { deps, progress } = fake((c) => (c.includes('@@exists@@') ? { stdout: '@@exists@@ root root 644\nold\n' } : undefined))
    const r = await runOpsJob(deps, job('ops_check', p, [host(1)]))
    const e = allSteps(progress, r.steps).find((s) => s.stepId === 'e')!
    expect(e.expect).toBe(`sha256:${sha('a\n')} root root 644`)
    expect(e.diff).toContain('+# BEGIN YODA m')
    expect(e.diff).not.toContain('old')
  })

  it('re-review 2 of #210 R1: the runner checks the file as it ends up, not only the block', async () => {
    const edit = (block: string) => plan([step('e', 'file.edit', { path: '/etc/nginx/conf.d/a.conf', marker: 'm', block, state: 'present', comment: '#' })], [ID(1)])
    // The host's file holds the first half of a directive; the block on its own looks harmless.
    const split = fake((c) => (c.includes('@@exists@@') ? { stdout: '@@exists@@ root root 644\naccess_log\n# BEGIN YODA m\n# END YODA m\n' } : undefined))
    const r = await runOpsJob(split.deps, job('ops_check', edit('/etc/cron.d/x c;'), [host(1)]))
    expect(r.hosts[0]).toMatchObject({ outcome: 'failed' })
    expect(allSteps(split.progress, r.steps)[0]).toMatchObject({ status: 'failed', note: 'config line not allowed', output: expect.stringContaining('/etc/cron.d/x') })
    // A packaged line the filter would refuse is not the step's: an edit around it goes through.
    const pkg = fake((c) => (c.includes('@@exists@@') ? { stdout: '@@exists@@ root root 644\nproxy_store /data/www$uri;\n' } : undefined))
    const ok = await runOpsJob(pkg.deps, job('ops_check', edit('server_tokens off;'), [host(1)]))
    expect(allSteps(pkg.progress, ok.steps)[0]).toMatchObject({ status: 'changed' })
    // Caddy JSON config is refused on the runner too (the plan check runs there).
    const json = plan([step('w', 'file.write', { path: '/etc/caddy/caddy.json', content: '{}', owner: 'root', group: 'root', mode: '0644' })], [ID(1)])
    expect(await runOpsJob(fake(() => undefined).deps, job('ops_check', json, [host(1)]))).toMatchObject({ ok: false, error: expect.stringContaining('config_directive_not_allowed') })
  })

  it("re-review 2 of #210 nit 2: an edit leaves the file root's, without group or other write", async () => {
    expect(editMeta('www-data www-data 666')).toBe('root www-data 644')
    expect(editMeta('root root 6775')).toBe('root root 755')
    expect(editMeta('root root 644')).toBe('root root 644')
    const p = plan([step('e', 'file.edit', { path: '/etc/nginx/conf.d/a.conf', marker: 'm', block: 'server_tokens off;', state: 'present', comment: '#' })], [ID(1)])
    const loose = '@@exists@@ www-data www-data 666\nhttp {\n}\n'
    const check = fake((c) => (c.includes('@@exists@@') ? { stdout: loose } : undefined))
    const dry = await runOpsJob(check.deps, job('ops_check', p, [host(1)]))
    expect(allSteps(check.progress, dry.steps)[0]).toMatchObject({ status: 'changed', expect: `sha256:${sha('http {\n}\n')} www-data www-data 666` })
    const run = fake((c) => (c.includes('@@exists@@') ? { stdout: loose } : undefined))
    await runOpsJob(run.deps, job('ops_run', p, [host(1)], { [ID(1)]: { e: `sha256:${sha('http {\n}\n')} www-data www-data 666` } }))
    const write = run.calls.map((c) => c.command).find((c) => c.includes('mv -fT'))!
    expect(write).toContain('chown root')
    expect(write).toContain('u-s,g-s,go-w')
  })

  it('refuses a free command on the runner too, and protected paths', async () => {
    const bad = plan([step('w', 'file.write', { path: '/etc/sudoers', content: 'x', owner: 'root', group: 'root', mode: '0440' })], [ID(1)])
    const { deps } = fake(() => undefined)
    const r = await runOpsJob(deps, job('ops_run', bad, [host(1)]))
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('protected_path') })
  })
})
