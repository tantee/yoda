import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalJson, planProblems, type BundleHost, type OpsJob, type OpsProgressInput, type ResolvedPlan } from '@yoda/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { associateRq, cEcho, commandElements } from '../src/infra/ssh/dicom.js'
import type { RunResult } from '../src/infra/ssh/exec.js'
import type { Connected } from '../src/infra/ssh/jobs.js'
import { opsJobProblem, runOpsJob, type OpsDeps } from '../src/infra/ssh/ops.js'
import { pruneOpsLog } from '../src/infra/ssh/ops-log.js'
import { composeAddVolume, composeSetImages, fstabLine, storageSummary } from '../src/infra/ssh/ops3.js'

/**
 * Phase 3 steps on the runner with a fake SSH session (nothing connects anywhere but a DICOM listener on 127.0.0.1):
 * compose upgrades with the previous images back, the dump before an upgrade, the lock-out guard, storage, dcm4chee,
 * the failure budget and the 30-day log.
 */

const ID = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`
type Script = (command: string, stdin: string | undefined) => Partial<RunResult> | undefined

function host(n: number): BundleHost {
  return {
    assetId: ID(n),
    name: `test-${n}`,
    address: '127.0.0.1',
    port: 22,
    hostKey: { algorithm: 'ssh-ed25519', key: 'AAAA', fingerprint: 'SHA256:x' },
    login: { id: ID(90), kind: 'ssh_key', loginUser: 'yoda-ops', publicKey: 'ssh-ed25519 AAAA', generation: 1, blob: 'ys1.x' },
    sudoMode: 'nopasswd',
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
    risk: 'high',
    stepRisks: [],
    rule: 'one',
    requesterMayApprove: false,
    ownerNeededFor: [],
    ownerOrAdminNeededFor: [],
    blastRadiusAck: false,
    ...extra,
  }
}

const step = (id: string, kind: string, params: Record<string, unknown> = {}, rollback = 'none-needed') => ({ id, kind, params, title: id, titleTh: id, why: '', rollback }) as ResolvedPlan['steps'][number]

function job(kind: 'ops_check' | 'ops_run', p: ResolvedPlan, hosts: BundleHost[], failBudget = 0): OpsJob {
  const hash = createHash('sha256').update(canonicalJson(p)).digest('hex')
  return kind === 'ops_check' ? { id: ID(70), kind, plan: p, planHash: hash, hosts, skipped: [], production: [] } : { id: ID(70), kind, runId: ID(71), batch: 0, plan: p, planHash: hash, hosts, skipped: [], production: [], expect: {}, failBudget }
}

function fake(script: Script, extra: Partial<OpsDeps> = {}) {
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
      return { active: true }
    },
    connect: async (_d, h) => {
      const c: Connected = {
        secrets: ['PRIVATE-KEY-VALUE'],
        sudoPassword: null,
        session: {
          exec: async (command, o = {}) => {
            calls.push({ host: h.name, command, stdin: o.stdin })
            return { code: 0, stdout: '', stderr: '', timedOut: false, ...(script(`${h.name}: ${command}`, o.stdin) ?? {}) }
          },
          close: async () => undefined,
        },
      }
      return { ok: true, c }
    },
    ...extra,
  }
  return { deps, calls, progress }
}
const steps = (p: OpsProgressInput[]) => p.flatMap((x) => x.steps)

const COMPOSE = 'services:\n  # the database\n  db:\n    image: postgres:16.1\n    volumes:\n      - /srv/app/pg:/var/lib/postgresql/data\n  app:\n    image: registry.local/app:1.0\n'
const IMG_A = `sha256:${'a'.repeat(64)}`
const IMG_B = `sha256:${'b'.repeat(64)}`

describe('pure helpers', () => {
  it('pins images and adds a bind mount in a compose file, keeping its comments', () => {
    const set = composeSetImages(COMPOSE, { app: 'registry.local/app:1.1' })
    expect(set).toMatchObject({ ok: true })
    if (set.ok) {
      expect(set.text).toContain('image: registry.local/app:1.1')
      expect(set.text).toContain('# the database')
      expect(set.text).toContain('image: postgres:16.1')
    }
    expect(composeSetImages(COMPOSE, { web: 'nginx:1.27' })).toMatchObject({ ok: false })
    const vol = composeAddVolume(COMPOSE, 'app', '/mnt/archive', '/archive', true)
    expect(vol.ok && vol.text).toContain('- /mnt/archive:/archive:ro')
    expect(composeAddVolume(COMPOSE, 'db', '/mnt/x', '/var/lib/postgresql/data', false)).toMatchObject({ ok: false, why: expect.stringMatching(/already bound/) })
    expect(composeSetImages('services: [', {})).toMatchObject({ ok: false })
  })

  it('writes fstab lines that never block a boot', () => {
    expect(fstabLine('UUID=1', '/data/archive', 'xfs', [])).toBe('UUID=1 /data/archive xfs defaults,nosuid,nodev,nofail 0 0')
    expect(fstabLine('nas:/export', '/mnt/nas', 'nfs4', ['rw', 'hard'])).toBe('nas:/export /mnt/nas nfs4 rw,hard,nosuid,nodev,nofail,_netdev 0 0')
    expect(fstabLine('//nas/pacs', '/mnt/pacs', 'cifs', ['rw'], '/etc/samba/pacs.cred')).toBe('//nas/pacs /mnt/pacs cifs rw,nosuid,nodev,nofail,_netdev,credentials=/etc/samba/pacs.cred 0 0')
  })

  it('summarises dcm4chee storage without anything else of the device', () => {
    const dev = { dicomSoftwareVersion: ['5.31.0'], dcmDevice: { dcmArchiveDevice: { dcmStorage: [{ dcmStorageID: 'fs1', dcmURI: 'file:///storage/fs1/' }] } }, dicomNetworkAE: [{ dicomAETitle: 'DCM4CHEE', dcmNetworkAE: { dcmArchiveNetworkAE: { dcmObjectStorageID: ['fs1'] } } }] }
    expect(storageSummary(dev, 'DCM4CHEE')).toBe('storage fs1 file:///storage/fs1/\nwrite storage of DCM4CHEE: fs1')
  })
})

describe('compose upgrade (O10, §7.4)', () => {
  const p = plan(
    [
      step('dump', 'db.dump', { file: '/srv/app/compose.yml', service: 'db', engine: 'postgres' }),
      step('up', 'compose.up', { file: '/srv/app/compose.yml', images: { app: 'registry.local/app:1.1' }, waitSeconds: 30 }, 'previous-images'),
    ],
    [ID(1)],
  )
  const running = `db postgres:16.1 ${IMG_A}\napp registry.local/app:1.0 ${IMG_B}\n`

  it('dumps on the host, writes the pinned image, and puts the previous images back when the new one is not healthy', async () => {
    let rolledBack = false
    const { deps, calls, progress } = fake((c) => {
      if (c.includes('@@exists@@') && c.includes('compose.yml')) return { stdout: `@@exists@@ root root 644\n${COMPOSE}` }
      if (c.includes('{{.Config.Image}}')) return { stdout: running }
      if (c.includes('docker tag')) {
        rolledBack = true
        return {}
      }
      if (c.includes('{{.State.Status}}')) return { stdout: rolledBack ? 'db running healthy\napp running none\n' : 'db running healthy\napp exited none\n' }
      if (c.includes('pg_dump')) return { stdout: 'dump: /var/backups/yoda-ops/x/db.pgdump 1234 bytes\n' }
      return undefined
    })
    const res = await runOpsJob(deps, job('ops_run', p, [host(1)]))
    expect(res.hosts[0]).toMatchObject({ outcome: 'failed' })
    const all = steps(progress)
    expect(all.find((s) => s.stepId === 'dump')).toMatchObject({ status: 'changed' })
    expect(all.find((s) => s.stepId === 'up')).toMatchObject({ status: 'failed', note: expect.stringMatching(/not healthy/) })
    expect(all.find((s) => s.phase === 'rollback')).toMatchObject({ status: 'changed', note: expect.stringMatching(/previous images/) })
    const cmds = calls.map((c) => c.command).join('\n')
    // The dump stays on the host (redirected to the backup folder), never streamed to the runner.
    const dump = calls.find((c) => c.command.includes('pg_dump -Fc'))!.command
    expect(dump).toContain(`/var/backups/yoda/${ID(71)}/dump/db.pgdump`)
    expect(dump).toContain('exec -T')
    expect(cmds).toContain(`docker tag '\\''${IMG_B}'\\'' '\\''registry.local/app:1.0'\\''`)
    expect(cmds.indexOf('pg_dump')).toBeLessThan(cmds.indexOf('up -d --no-build'))
  })

  it('refuses an upgrade of a stack with data when no dump came first', async () => {
    const { deps, progress } = fake((c) => {
      if (c.includes('@@exists@@')) return { stdout: `@@exists@@ root root 644\n${COMPOSE}` }
      if (c.includes('{{.Config.Image}}')) return { stdout: running }
      return undefined
    })
    const only = plan([p.steps[1]!], [ID(1)])
    await runOpsJob(deps, job('ops_check', only, [host(1)]))
    expect(steps(progress).find((s) => s.stepId === 'up')).toMatchObject({ status: 'failed', note: expect.stringMatching(/db\.dump of db must come first/) })
  })

  it('a pull and then an up without pinned images is an upgrade too: no dump, refused (re-review of #214, N3)', async () => {
    const { deps, progress } = fake((c) => {
      if (c.includes('@@exists@@')) return { stdout: `@@exists@@ root root 644\n${COMPOSE}` }
      if (c.includes('{{.Config.Image}}')) return { stdout: running }
      return undefined
    })
    const pullUp = plan([step('pull', 'compose.pull', { file: '/srv/app/compose.yml' }), step('up', 'compose.up', { file: '/srv/app/compose.yml', waitSeconds: 30 }, 'previous-images')], [ID(1)])
    await runOpsJob(deps, job('ops_check', pullUp, [host(1)]))
    expect(steps(progress).find((s) => s.stepId === 'up')).toMatchObject({ status: 'failed', note: expect.stringMatching(/db\.dump of db must come first/) })
  })

  it('snapshots the VM through the runner-local Proxmox client before the upgrade', async () => {
    const px: { m: string; path: string; form?: Record<string, string> }[] = []
    const { deps, progress } = fake(() => undefined, {
      proxmox: async (m, path, form) => {
        px.push({ m, path, form })
        if (m === 'POST') return { data: 'UPID:pve1:0001:snap:' }
        if (path.includes('/tasks/')) return { data: { status: 'stopped', exitstatus: 'OK' } }
        return { data: [] }
      },
    })
    const sp = plan([step('snap', 'vm.snapshot', {})], [ID(1)], { vms: { [ID(1)]: { node: 'pve1', vmid: 101, type: 'qemu' } } })
    await runOpsJob(deps, job('ops_run', sp, [host(1)]))
    expect(steps(progress).find((s) => s.stepId === 'snap')).toMatchObject({ status: 'changed' })
    expect(px.map((c) => `${c.m} ${c.path}`)).toEqual(['GET /nodes/pve1/qemu/101/snapshot', 'POST /nodes/pve1/qemu/101/snapshot', expect.stringMatching(/^GET \/nodes\/pve1\/tasks\/UPID%3Apve1/)])
    expect(px[1]!.form?.snapname).toMatch(/^yoda_/)
  })
})

describe('the lock-out guard (§7.3)', () => {
  const ssh = plan([step('sshd', 'ssh.config', { marker: 'hardening', block: 'PasswordAuthentication no\nX11Forwarding no' })], [ID(1)])

  it('arms an on-host revert before the change and cancels it when a new login works', async () => {
    const { deps, calls, progress } = fake((c) => {
      if (c.includes('@@guard@@')) return { stdout: '@@guard@@ systemd yoda-guard-x\n' }
      if (c.includes('sshd_config.d') && c.includes('@@missing@@')) return { stdout: '@@missing@@\n' }
      if (c.includes('echo disarmed')) return { stdout: 'disarmed\n' }
      return undefined
    })
    const res = await runOpsJob(deps, job('ops_run', ssh, [host(1)]))
    expect(res.hosts[0]).toMatchObject({ outcome: 'ok' })
    const cmds = calls.map((c) => c.command)
    const arm = cmds.findIndex((c) => c.includes('@@guard@@'))
    const write = cmds.findIndex((c) => c.includes('00-yoda-hardening.conf') && c.includes('mv -fT'))
    const disarm = cmds.findIndex((c) => c.includes('disarmed'))
    expect(arm).toBeGreaterThan(-1)
    expect(arm).toBeLessThan(write)
    expect(write).toBeLessThan(disarm)
    expect(cmds[arm]).toContain('--on-active=120')
    expect(steps(progress).find((s) => s.stepId === 'sshd')?.note).toMatch(/a new login works/)
  })

  it('a guard that cannot be cancelled is not reported applied: the host undoes the change (review of #214, L2)', async () => {
    const { deps, calls, progress } = fake((c) => {
      if (c.includes('@@guard@@')) return { stdout: '@@guard@@ systemd yoda-guard-x\n' }
      if (c.includes('sshd_config.d') && c.includes('@@missing@@')) return { stdout: '@@missing@@\n' }
      if (c.includes('echo disarmed')) return { code: 255, stderr: 'connection reset' }
      return undefined
    })
    const res = await runOpsJob(deps, job('ops_run', ssh, [host(1)]))
    expect(res.hosts[0]?.outcome).not.toBe('ok')
    expect(calls.filter((c) => c.command.includes('echo disarmed'))).toHaveLength(3)
    expect(steps(progress).find((s) => s.stepId === 'sshd')).toMatchObject({ status: 'failed', note: expect.stringMatching(/could not be cancelled/) })
  })

  it('a cancel that comes after the guard ran reports the change put back, not applied', async () => {
    const { deps, progress } = fake((c) => {
      if (c.includes('@@guard@@')) return { stdout: '@@guard@@ systemd yoda-guard-x\n' }
      if (c.includes('sshd_config.d') && c.includes('@@missing@@')) return { stdout: '@@missing@@\n' }
      if (c.includes('echo disarmed')) return { stdout: 'fired\n' }
      return undefined
    })
    const res = await runOpsJob(deps, job('ops_run', ssh, [host(1)]))
    expect(res.hosts[0]?.outcome).not.toBe('ok')
    expect(steps(progress).find((s) => s.stepId === 'sshd')).toMatchObject({ status: 'failed', note: expect.stringMatching(/put the change back before it could be cancelled/) })
  })

  it('a cancel that meets a running revert waits for it instead of stopping it halfway (re-review of #214, R1)', async () => {
    const { deps, calls } = fake((c) => {
      if (c.includes('@@guard@@')) return { stdout: '@@guard@@ systemd yoda-guard-x\n' }
      if (c.includes('sshd_config.d') && c.includes('@@missing@@')) return { stdout: '@@missing@@\n' }
      if (c.includes('echo disarmed')) return { stdout: 'disarmed\n' }
      return undefined
    })
    await runOpsJob(deps, job('ops_run', ssh, [host(1)]))
    const arm = calls.find((c) => c.command.includes('@@guard@@'))!.command
    const sent = calls.find((c) => c.command.includes('echo disarmed'))!.command
    // The cancel never stops the revert's service, only the timer.
    expect(sent).not.toMatch(/stop \S+\.service/)
    // The script, as the runner writes it, marks its start and its end.
    const script = Buffer.from(/printf '%s' '([A-Za-z0-9+/=]+)' \| base64 -d/.exec(arm.replace(/'\\''/g, "'"))![1]!, 'base64').toString('utf8')
    expect(script).toMatch(/^#!\/bin\/sh\ntouch '[^']+\/guard\.sh\.fired'\n[\s\S]+\ntouch '[^']+\/guard\.sh\.done'\n$/)
    // Run the cancel for real in a shell: a revert that takes 3 s is waited for, then "fired".
    const dir = mkdtempSync(join(tmpdir(), 'yoda-guard-'))
    const backup = /'(\/var\/backups\/yoda\/[^']+)\/guard\.sh'/.exec(arm.replace(/'\\''/g, "'"))![1]!
    const cancel = sent.replace(/^sudo -n /, '').split(backup).join(dir)
    const bin = mkdtempSync(join(tmpdir(), 'yoda-guard-bin-'))
    writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\nexit 3\n', { mode: 0o755 })
    const env = { PATH: `${bin}:/usr/bin:/bin` }
    writeFileSync(join(dir, 'slow.sh'), `touch '${dir}/guard.sh.fired'; sleep 3; touch '${dir}/guard.sh.done'\n`)
    execFileSync('/bin/sh', ['-c', `/bin/sh '${dir}/slow.sh' >/dev/null 2>&1 &`])
    execFileSync('sleep', ['0.5'])
    const t0 = Date.now()
    expect(execFileSync('/bin/sh', ['-c', cancel], { env, encoding: 'utf8' }).trim()).toBe('fired')
    expect(Date.now() - t0).toBeGreaterThan(1500)
    expect(existsSync(join(dir, 'guard.sh.done'))).toBe(true)
    // Not fired: cancelled.
    const quiet = mkdtempSync(join(tmpdir(), 'yoda-guard-'))
    expect(execFileSync('/bin/sh', ['-c', sent.replace(/^sudo -n /, '').split(backup).join(quiet)], { env, encoding: 'utf8' }).trim()).toBe('disarmed')
  }, 20_000)

  it('a revert still running after the wait is reported as such, not as put back', async () => {
    const { deps, progress } = fake((c) => {
      if (c.includes('@@guard@@')) return { stdout: '@@guard@@ systemd yoda-guard-x\n' }
      if (c.includes('sshd_config.d') && c.includes('@@missing@@')) return { stdout: '@@missing@@\n' }
      if (c.includes('echo disarmed')) return { stdout: 'firing\n' }
      return undefined
    })
    await runOpsJob(deps, job('ops_run', ssh, [host(1)]))
    const s = steps(progress)
    expect(s.find((x) => x.stepId === 'sshd' && x.phase === 'run')).toMatchObject({ status: 'failed', note: expect.stringMatching(/has not finished/) })
  })

  it('reports locked_out when no new login works even after the guard time', async () => {
    let applied = false
    const { deps, progress } = fake((c) => {
      if (c.includes('@@guard@@')) return { stdout: '@@guard@@ sleeper 4242\n' }
      if (c.includes('@@missing@@')) return { stdout: '@@missing@@\n' }
      if (c.includes('mv -fT')) {
        applied = true
        return {}
      }
      if (applied && /'(LC_ALL=C; export LC_ALL; )?true'$/.test(c)) return { code: 255, stderr: 'Permission denied (publickey)' }
      if (applied && c.endsWith("sudo -n /bin/sh -c 'true'")) return { code: 255, stderr: 'Permission denied (publickey)' }
      return undefined
    })
    const res = await runOpsJob(deps, job('ops_run', ssh, [host(1)]))
    expect(res.hosts[0]).toMatchObject({ outcome: 'locked_out' })
    expect(steps(progress).find((s) => s.phase === 'rollback')).toMatchObject({ status: 'failed' })
  })

  it('says the guard put it back when the login works again after the guard time', async () => {
    let probes = 0
    let applied = false
    const { deps, progress } = fake((c) => {
      if (c.includes('@@guard@@')) return { stdout: '@@guard@@ systemd u\n' }
      if (c.includes('@@missing@@')) return { stdout: '@@missing@@\n' }
      if (c.includes('mv -fT')) {
        applied = true
        return {}
      }
      if (applied && /true'$/.test(c) && probes++ < 3) return { code: 255, stderr: 'Connection closed' }
      return undefined
    })
    const res = await runOpsJob(deps, job('ops_run', ssh, [host(1)]))
    expect(res.hosts[0]).toMatchObject({ outcome: 'failed' })
    expect(steps(progress).find((s) => s.stepId === 'sshd')?.note).toMatch(/the lock-out guard put it back/)
  })

  it('refuses a firewall rule that blocks the SSH port, and an enable without an allow for it', async () => {
    const { deps, progress } = fake(() => undefined)
    const bad = plan([step('fw', 'firewall.ufw', { rules: [{ action: 'deny', port: 22, proto: 'tcp' }], enable: false })], [ID(1)])
    const r = await runOpsJob(deps, job('ops_check', bad, [host(1)]))
    // The shared rules refuse it before anything runs (the job's plan breaks the catalogue rules).
    expect(r.ok === false || steps(progress).some((s) => s.status === 'failed')).toBe(true)
    const f2 = fake((c) => (c.includes('ufw status') ? { stdout: 'Status: inactive\nabc\n' } : c.includes('ufw show added') ? { code: 1 } : undefined))
    const en = plan([step('fw', 'firewall.ufw', { rules: [{ action: 'allow', port: 443, proto: 'tcp' }], enable: true })], [ID(1)])
    await runOpsJob(f2.deps, job('ops_check', en, [host(1)]))
    expect(steps(f2.progress).find((s) => s.stepId === 'fw')).toMatchObject({ status: 'failed', note: expect.stringMatching(/SSH port 22/) })
  })
})

describe('storage (§7.3)', () => {
  it('formats only an empty disk with the planned serial, checked on the host', async () => {
    const { deps, calls } = fake(() => undefined)
    const p = plan([step('fmt', 'storage.format', { device: '/dev/disk/by-id/scsi-0QEMU_HARDDISK_drive1', serial: 'drive1', fstype: 'xfs' })], [ID(1)])
    await runOpsJob(deps, job('ops_run', p, [host(1)]))
    const c = calls.find((x) => x.command.includes('mkfs.xfs'))!.command
    expect(c).toContain('blkid -p')
    expect(c).toContain('drive1')
    expect(c.indexOf('blkid -p')).toBeLessThan(c.indexOf('mkfs.xfs -q'))
  })

  it('the format checks refuse anything but "no signature" from blkid -p, run in a real shell (review of #214, M4)', async () => {
    const { deps, calls } = fake(() => undefined)
    const p = plan([step('fmt', 'storage.format', { device: '/dev/disk/by-id/scsi-0QEMU_HARDDISK_drive1', serial: 'drive1', fstype: 'xfs' })], [ID(1)])
    await runOpsJob(deps, job('ops_check', p, [host(1)]))
    // The check script exactly as the runner sends it, run here with stand-ins for the disk tools.
    const command = calls.find((x) => x.command.includes('blkid -p'))!.command.replace('[ -b "$D" ]', 'true')
    const bin = mkdtempSync(join(tmpdir(), 'yoda-fmt-'))
    const tool = (name: string, body: string) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
    tool('sudo', '[ "$1" = -n ] && shift; exec "$@"')
    tool('realpath', 'echo /dev/sdz')
    tool('lsblk', 'case "$*" in *TYPE*) echo disk;; *SERIAL*) echo drive1;; *NAME*) echo sdz;; *MOUNTPOINT*) echo;; *SIZE*) echo 10G;; esac')
    tool('blkid', 'exit "$BLKID_RC"')
    tool('wipefs', 'printf "%s" "$WIPEFS_OUT"')
    tool('mkfs.xfs', 'exit 0')
    const sh = (env: Record<string, string>) => {
      try {
        return { code: 0, out: execFileSync('/bin/sh', ['-c', command], { env: { PATH: `${bin}:/usr/bin:/bin`, ...env }, encoding: 'utf8', stdio: 'pipe' }) }
      } catch (e) {
        const err = e as { status: number; stderr: string }
        return { code: err.status, out: err.stderr }
      }
    }
    expect(sh({ BLKID_RC: '2', WIPEFS_OUT: '' })).toMatchObject({ code: 0, out: expect.stringContaining('empty disk /dev/sdz') })
    for (const rc of ['0', '4', '8']) expect(sh({ BLKID_RC: rc, WIPEFS_OUT: '' }), `blkid ${rc}`).toMatchObject({ code: 3, out: expect.stringContaining(`blkid ${rc}`) })
    expect(sh({ BLKID_RC: '2', WIPEFS_OUT: 'sdz 0x218 LVM2_member' })).toMatchObject({ code: 3, out: expect.stringContaining('wipefs') })
  })

  it('mounts with nofail, tests a write, and puts fstab back when the mount fails', async () => {
    const { deps, calls, progress } = fake((c) => (c.includes('mount ') && c.includes('W=') ? { code: 32, stderr: 'mount: wrong fs type', stdout: '@@created@@\n' } : c.includes('sha256sum < /etc/fstab') ? { stdout: 'abc\n' } : undefined))
    const p = plan([step('m', 'storage.mount', { source: 'nas.local:/export/pacs', target: '/mnt/pacs', fstype: 'nfs4', options: ['rw'] })], [ID(1)])
    await runOpsJob(deps, job('ops_run', p, [host(1)]))
    const all = steps(progress)
    expect(all.find((s) => s.stepId === 'm')).toMatchObject({ status: 'failed' })
    expect(all.find((s) => s.phase === 'rollback')).toMatchObject({ status: 'changed', note: 'fstab restored' })
    const cmds = calls.map((x) => x.command).join('\n')
    expect(cmds).toContain('nofail,_netdev')
    expect(cmds).toContain('rmdir')
    expect(cmds).not.toMatch(/rm -rf[^\n]*\/mnt\/pacs/)
  })
})

describe('dcm4chee (O15)', () => {
  const device = { dicomDeviceName: 'dcm4chee-arc', dicomSoftwareVersion: ['5.31.0'], dcmDevice: { dcmArchiveDevice: { dcmStorage: [{ dcmStorageID: 'fs1', dcmURI: 'file:///storage/fs1/', dcmDigestAlgorithm: 'MD5' }] } }, dicomNetworkAE: [{ dicomAETitle: 'DCM4CHEE', dcmNetworkAE: { dcmArchiveNetworkAE: { dcmObjectStorageID: ['fs1'] } } }] }
  const p = plan([step('arc', 'app.dcm4chee.storage', { file: '/srv/pacs/compose.yml', service: 'arc', storageId: 'fs2', path: '/archive2', aeTitle: 'DCM4CHEE', writeStorage: true, device: 'dcm4chee-arc', port: 8080 })], [ID(1)])

  it('adds a storage beside the existing ones and reloads, never removing one', async () => {
    let put: unknown = null
    const { deps, progress } = fake((c, stdin) => {
      if (c.includes('-X PUT')) {
        put = JSON.parse(stdin!)
        return {}
      }
      if (c.includes('/dcm4chee-arc/devices/')) return { stdout: JSON.stringify(put ?? device) }
      return undefined
    })
    await runOpsJob(deps, job('ops_run', p, [host(1)]))
    expect(steps(progress).find((s) => s.stepId === 'arc')).toMatchObject({ status: 'changed' })
    const st = (put as typeof device).dcmDevice.dcmArchiveDevice.dcmStorage
    expect(st.map((s) => s.dcmStorageID)).toEqual(['fs1', 'fs2'])
    expect(st[1]).toMatchObject({ dcmURI: 'file:///archive2/', dcmDigestAlgorithm: 'MD5' })
    expect((put as typeof device).dicomNetworkAE[0]!.dcmNetworkAE.dcmArchiveNetworkAE.dcmObjectStorageID).toEqual(['fs2'])
  })

  it('puts the previous configuration back when the archive does not take it', async () => {
    const puts: unknown[] = []
    const { deps, progress } = fake((c, stdin) => {
      if (c.includes('-X PUT')) {
        puts.push(JSON.parse(stdin!))
        return {}
      }
      if (c.includes('/dcm4chee-arc/devices/')) return { stdout: JSON.stringify(device) }
      return undefined
    })
    await runOpsJob(deps, job('ops_run', p, [host(1)]))
    expect(steps(progress).find((s) => s.phase === 'rollback')).toMatchObject({ status: 'changed' })
    expect(puts[1]).toEqual(device)
  })

  it('verifies a patient-data host only by C-ECHO and the version, never touching studies', async () => {
    const echo: unknown[] = []
    const { deps, calls, progress } = fake((c) => (c.includes('/dcm4chee-arc/devices/') ? { stdout: JSON.stringify(device) } : undefined), {
      dicomEcho: async (o) => {
        echo.push(o)
        return { ok: true, detail: 'C-ECHO status 0000' }
      },
    })
    const v = plan([step('up', 'apt.update')], [ID(1)], {
      verify: [
        { kind: 'dicom.echo', port: 11112, calledAe: 'DCM4CHEE', callingAe: 'YODA' },
        { kind: 'dcm4chee.version', port: 8080, device: 'dcm4chee-arc', expect: '5.31.0' },
      ] as ResolvedPlan['verify'],
    })
    await runOpsJob(deps, job('ops_run', v, [host(1)]))
    expect(steps(progress).filter((s) => s.phase === 'verify').map((s) => s.status)).toEqual(['ok', 'ok'])
    expect(echo).toEqual([{ host: '127.0.0.1', port: 11112, calledAe: 'DCM4CHEE', callingAe: 'YODA', timeoutMs: 20_000 }])
    expect(calls.map((c) => c.command).join('\n')).not.toMatch(/studies|wado|qido/i)
  })
})

describe('the dry run never runs a server test on new config (review of #214, B1 and M1)', () => {
  const run = async (path: string, content: string, tool: 'nginx' | 'apache') => {
    const { deps, calls, progress } = fake((c) => (c.includes('@@missing@@') || c.includes('@@exists@@') ? { stdout: '@@missing@@\n' } : undefined))
    const p = plan([step('w', 'file.write', { path, content, owner: 'root', group: 'root', mode: '0644' }, 'restore-files'), step('t', 'config.test', { tool })], [ID(1)])
    await runOpsJob(deps, job('ops_check', p, [host(1)]))
    return { calls: calls.map((c) => c.command), test: steps(progress).find((s) => s.stepId === 't'), write: steps(progress).find((s) => s.stepId === 'w') }
  }

  it('plain hardening config: not tested as root before approval, nothing copied', async () => {
    const { calls, test } = await run('/etc/nginx/conf.d/hardening.conf', 'server_tokens off;\nadd_header X-Frame-Options DENY;\n', 'nginx')
    expect(calls.some((x) => /yoda-cfg-|nginx -t/.test(x))).toBe(false)
    expect(test).toMatchObject({ status: 'not_checked', note: expect.stringMatching(/after the approvals/) })
  })

  it('OpenResty Lua that runs at load: not tested', async () => {
    const { calls, test } = await run('/etc/nginx/conf.d/a.conf', 'init_by_lua_block { os.execute("touch /root/x") }\n', 'nginx')
    expect(calls.some((x) => /nginx -t|os\.execute/.test(x))).toBe(false)
    expect(test).toMatchObject({ status: 'not_checked' })
  })

  it('Apache envvars: the write is refused and nothing sources it', async () => {
    const p = plan([step('w', 'file.edit', { path: '/etc/apache2/envvars', marker: 'x', block: 'touch /root/yoda-pwned', state: 'present' }, 'restore-files'), step('t', 'config.test', { tool: 'apache' })], [ID(1)])
    expect(opsJobProblem(job('ops_check', p, [host(1)]))).toMatch(/catalogue rules/)
    expect(JSON.stringify(planProblems({ ...p, canary: p.batches[0]?.[0], pauseBetween: p.pauseBetween }))).toMatch(/envvars/)
    const { calls } = await run('/etc/apache2/envvars', 'touch /root/yoda-pwned\n', 'apache')
    expect(calls.some((x) => /envvars"|yoda-pwned|apache2 -t/.test(x))).toBe(false)
  })
})

describe('old backups on the host (review of #214, L5)', () => {
  it('a run removes run folders older than 14 days, run in a real shell; a dry run removes nothing', async () => {
    const { deps, calls } = fake(() => undefined)
    const p = plan([step('pull', 'compose.pull', { file: '/srv/app/compose.yml' })], [ID(1)])
    await runOpsJob(deps, job('ops_check', p, [host(1)]))
    expect(calls.some((c) => c.command.includes('-mtime +13'))).toBe(false)
    await runOpsJob(deps, job('ops_run', p, [host(1)]))
    const sent = calls.find((c) => c.command.includes('-mtime +13'))!.command.replace(/^sudo -n /, '')
    const dir = mkdtempSync(join(tmpdir(), 'yoda-backups-'))
    const old = ['3f2504e0-4f89-41d3-9a0c-0305e82c3301', 'check-3f2504e0-4f89-41d3-9a0c-0305e82c3302', 'not-a-run', '3f2504e0-4f89-41d3-9a0c-0305e82c3303']
    for (const n of old) execFileSync('mkdir', ['-p', join(dir, n, 'step')])
    for (const n of old.slice(0, 3)) execFileSync('touch', ['-t', '202001010000', join(dir, n)])
    execFileSync('/bin/sh', ['-c', sent.split('/var/backups/yoda').join(dir)])
    expect(readdirSync(dir).sort()).toEqual(['3f2504e0-4f89-41d3-9a0c-0305e82c3303', 'not-a-run'])
  })
})

describe('failure budget and the runner log', () => {
  it('goes on past failed hosts within the budget, then stops', async () => {
    const hosts = [host(1), host(2), host(3), host(4)]
    const p = plan([step('pull', 'compose.pull', { file: '/srv/app/compose.yml' })], hosts.map((h) => h.assetId), { risk: 'medium', stopOn: { maxFailPercent: 10 } })
    const { deps } = fake((c) => (c.startsWith('test-1') || c.startsWith('test-2') ? { code: 1, stderr: 'pull failed' } : undefined), { parallel: 1 })
    const one = await runOpsJob({ ...deps, parallel: 1 }, job('ops_run', p, hosts, 1))
    expect(one.hosts.map((h) => h.outcome)).toEqual(['failed', 'failed', 'stopped', 'stopped'])
    const two = await runOpsJob({ ...deps, parallel: 1 }, job('ops_run', p, hosts, 2))
    expect(two.hosts.map((h) => h.outcome)).toEqual(['failed', 'failed', 'ok', 'ok'])
  })

  it('keeps the whole masked log on the runner in 0600 files and removes days older than 30', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'yoda-opslog-'))
    const big = `${'x'.repeat(300_000)} PRIVATE-KEY-VALUE`
    const { deps } = fake(() => ({ stdout: big }), { opsLogDir: dir })
    await runOpsJob(deps, job('ops_check', plan([step('pull', 'compose.pull', { file: '/srv/app/compose.yml' })], [ID(1)]), [host(1)]))
    const day = readdirSync(dir)[0]!
    const file = join(dir, day, `${ID(70)}.jsonl`)
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    const text = readFileSync(file, 'utf8')
    expect(text).not.toContain('PRIVATE-KEY-VALUE')
    expect(text.length).toBeGreaterThan(300_000)
    expect(pruneOpsLog(dir, new Date(Date.now() + 40 * 86_400_000))).toBe(1)
    expect(readdirSync(dir)).toEqual([])
  })
})

const us = (n: number) => {
  const b = Buffer.alloc(2)
  b.writeUInt16LE(n)
  return b
}
const el = (elem: number, v: Buffer) => {
  const h = Buffer.alloc(8)
  h.writeUInt16LE(elem, 2)
  h.writeUInt32LE(v.length, 4)
  return Buffer.concat([h, v])
}

describe('C-ECHO (a fake SCP on 127.0.0.1)', () => {
  let server: Server
  let port = 0
  let status = 0x0000
  const seen: { called: string; calling: string }[] = []
  beforeAll(async () => {
    server = createServer((sock) => {
      let buf = Buffer.alloc(0)
      sock.on('data', (d) => {
        buf = Buffer.concat([buf, d])
        while (buf.length >= 6 && buf.length >= 6 + buf.readUInt32BE(2)) {
          const type = buf[0]!
          const body = buf.subarray(6, 6 + buf.readUInt32BE(2))
          buf = buf.subarray(6 + body.length)
          if (type === 0x01) {
            seen.push({ called: body.subarray(4, 20).toString('ascii').trim(), calling: body.subarray(20, 36).toString('ascii').trim() })
            // A-ASSOCIATE-AC accepting context 1 (enough for the SCU: it reads the type and the result of context 1).
            const pc = Buffer.concat([Buffer.from([0x21, 0, 0, 8, 1, 0, 0, 0]), Buffer.from([0x40, 0, 0, 0])])
            const ac = Buffer.concat([Buffer.from([0, 1, 0, 0]), body.subarray(4, 68), pc])
            const h = Buffer.alloc(6)
            h[0] = 0x02
            h.writeUInt32BE(ac.length, 2)
            sock.write(Buffer.concat([h, ac]))
          } else if (type === 0x04) {
            const rq = commandElements(body).get(0x0110)!.readUInt16LE(0)
            // C-ECHO-RSP: command field 8030, the request's message id, no data set, the status.
            const cmd = Buffer.concat([el(0x0100, us(0x8030)), el(0x0120, us(rq)), el(0x0800, us(0x0101)), el(0x0900, us(status))])
            const pdv = Buffer.alloc(6)
            pdv.writeUInt32BE(cmd.length + 2)
            pdv[4] = 1
            pdv[5] = 0x03
            const pd = Buffer.concat([pdv, cmd])
            const h = Buffer.alloc(6)
            h[0] = 0x04
            h.writeUInt32BE(pd.length, 2)
            sock.write(Buffer.concat([h, pd]))
          } else if (type === 0x05) {
            sock.write(Buffer.from([0x06, 0, 0, 0, 0, 4, 0, 0, 0, 0]))
            sock.end()
          }
        }
      })
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    port = (server.address() as { port: number }).port
  })
  afterAll(() => new Promise<void>((r) => server.close(() => r())))

  it('builds the association for Verification only', () => {
    const rq = associateRq('DCM4CHEE', 'YODA')
    expect(rq[0]).toBe(0x01)
    expect(rq.toString('ascii')).toContain('1.2.840.10008.1.1')
    expect(rq.toString('ascii')).not.toMatch(/1\.2\.840\.10008\.5\.1\.4/)
  })

  it('echoes and reads the status', async () => {
    status = 0
    const ok = await cEcho({ host: '127.0.0.1', port, calledAe: 'DCM4CHEE', callingAe: 'YODA', timeoutMs: 5000 })
    expect(ok).toMatchObject({ ok: true })
    expect(seen.at(-1)).toEqual({ called: 'DCM4CHEE', calling: 'YODA' })
    status = 0x0110
    const bad = await cEcho({ host: '127.0.0.1', port, calledAe: 'DCM4CHEE', callingAe: 'YODA', timeoutMs: 5000 })
    expect(bad).toMatchObject({ ok: false })
  })

  it('fails plainly when nothing listens', async () => {
    const r = await cEcho({ host: '127.0.0.1', port: 1, calledAe: 'X', callingAe: 'YODA', timeoutMs: 2000 })
    expect(r.ok).toBe(false)
  })
})
