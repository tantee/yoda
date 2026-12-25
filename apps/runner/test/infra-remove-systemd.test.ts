import { execFileSync, spawn } from 'node:child_process'
import { asideFolder, parseSeen, type BundleHost, type OpsHostResult, type OpsJob, type OpsStepResult, type ResolvedPlan } from '@yoda/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { RunResult } from '../src/infra/ssh/exec.js'
import { programLine } from '../src/infra/ssh/ops-remove.js'
import { planHash, runOpsJob, type OpsDeps } from '../src/infra/ssh/ops.js'

/**
 * 1.128.0: removing what a plan lists, for real: a throwaway container with its own systemd and its own Docker. Between the
 * dry run and the run things change, and what changed must stay. Runs only with YODA_SYSTEMD_TEST=1 and docker;
 * YODA_LOOK_IMAGE chooses the distribution.
 */
const enabled = process.env.YODA_SYSTEMD_TEST === '1'
const IMAGE = process.env.YODA_LOOK_IMAGE ?? 'debian:12'
const NAME = `yoda-remove-test-${process.pid}`
const ASSET = '00000000-0000-4000-8000-000000000001'
const RUN = '12345678-0000-4000-8000-000000000071'
const DAY = 86_400

const exec = (command: string, stdin?: string) =>
  new Promise<RunResult>((resolve) => {
    const p = spawn('docker', ['exec', '-i', NAME, 'sh', '-c', command], { stdio: 'pipe' })
    let stdout = ''
    let stderr = ''
    p.stdout.setEncoding('utf8').on('data', (c: string) => void (stdout += c))
    p.stderr.setEncoding('utf8').on('data', (c: string) => void (stderr += c))
    p.stdin.on('error', () => undefined)
    p.stdin.end(stdin ?? '')
    p.on('close', (code) => resolve({ code: code ?? 255, stdout, stderr, timedOut: false }))
  })
const ok = async (script: string) => {
  const r = await exec(script)
  if (r.code !== 0) throw new Error(`${script}: exit ${r.code}\n${r.stdout}${r.stderr}`)
  return r.stdout.trim()
}
const there = async (path: string) => (await exec(`[ -e '${path}' ]`)).code === 0

const host: BundleHost = {
  assetId: ASSET, name: 'remove-test', address: '127.0.0.1', port: 22, hostKey: { algorithm: 'ssh-ed25519', key: 'AAAA', fingerprint: 'SHA256:x' },
  login: { id: ASSET, kind: 'ssh_key', loginUser: 'root', publicKey: 'ssh-ed25519 AAAA', generation: 1, blob: 'ys1.x' }, sudoMode: 'root', sudo: null,
}
/** Changes the scripts of a run on their way to the server: how a connection that breaks off half way is played. */
let running = false
let onTheWay: ((command: string) => string) | null = null
const deps: OpsDeps = {
  key: {} as never, tools: { ssh: 'ssh', keyscan: 'ssh-keyscan', agent: 'ssh-agent' }, parallel: 1, log: () => undefined,
  connect: async () => ({ ok: true, c: { session: { exec: (command: string, o?: { stdin?: string }) => exec(running && onTheWay ? onTheWay(command) : command, o?.stdin), close: async () => undefined }, secrets: [], sudoPassword: null } as never }),
}
type Raw = { kind: string; params: Record<string, unknown> }
function plan(steps: Raw[], o: Partial<ResolvedPlan>): ResolvedPlan {
  return {
    planId: '00000000-0000-4000-8000-000000000080', goal: 'g', goalTh: 'g', siteId: '00000000-0000-4000-8000-000000000081', targets: [ASSET], batches: [[ASSET]], pauseBetween: 'none',
    steps: steps.map((s, i) => ({ id: `s${i + 1}`, title: 't', titleTh: 't', why: '', rollback: 'none-needed', ...s })) as unknown as ResolvedPlan['steps'],
    verify: [], expectedDowntime: { perHost: '', total: '' }, notes: '', unsure: false, risk: 'high', stepRisks: [], rule: 'two', requesterMayApprove: false, ownerNeededFor: [], ownerOrAdminNeededFor: [], blastRadiusAck: false,
    origin: { kind: 'look', sessionId: '00000000-0000-4000-8000-000000000082' }, production: [], ...o,
  } as ResolvedPlan
}
type Out = { error?: string; host: OpsHostResult | undefined; steps: OpsStepResult[] }
async function go(kind: 'ops_check' | 'ops_run', p: ResolvedPlan, expected: Record<string, string> = {}, production: string[] = []): Promise<Out> {
  const base = { id: '00000000-0000-4000-8000-000000000070', plan: p, planHash: planHash(p), hosts: [host], skipped: [], production }
  running = kind === 'ops_run'
  const r = await runOpsJob(deps, (kind === 'ops_check' ? { ...base, kind } : { ...base, kind, runId: RUN, batch: 0, expect: { [ASSET]: expected }, failBudget: 0 }) as OpsJob)
  return { error: r.error, host: r.hosts[0], steps: r.steps }
}
/** Dry run, then whatever happens in between, then the run. */
async function both(steps: Raw[], between: () => Promise<unknown> = async () => undefined, o: Partial<ResolvedPlan> = {}) {
  const p = plan(steps, o)
  const check = await go('ops_check', p)
  expect(check.error, JSON.stringify(check)).toBeUndefined()
  expect(check.host?.outcome, JSON.stringify(check.steps)).toBe('ok')
  await between()
  const run = await go('ops_run', p, Object.fromEntries(check.steps.flatMap((s) => (s.expect ? [[s.stepId, s.expect]] : []))))
  return { check, run }
}
const checkOnly = async (step: Raw, o: Partial<ResolvedPlan> = {}) => (await go('ops_check', plan([step], o))).steps[0]!

describe.skipIf(!enabled)(`removing what a plan lists, on ${IMAGE}`, { timeout: 120_000 }, () => {
  beforeAll(async () => {
    execFileSync('docker', ['run', '-d', '--name', NAME, '--privileged', '--cgroupns=private', '--tmpfs', '/run', '--tmpfs', '/run/lock', '-v', '/var/lib/docker', '-v', '/var/lib/containerd', IMAGE, 'sh', '-c', `set -e
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends systemd systemd-sysv dbus procps perl-base bsdutils python3-minimal systemd-journal-remote docker.io iptables hello cowsay tree $(apt-cache show docker-cli >/dev/null 2>&1 && echo docker-cli) >/dev/null
touch /setup-done
exec /sbin/init`], { stdio: 'pipe' })
    for (let i = 0; ; i++) {
      if ((await exec('[ -f /setup-done ] && docker info >/dev/null 2>&1')).code === 0) break
      if (i > 240) throw new Error(`the container did not come up:\n${execFileSync('docker', ['logs', '--tail', '20', NAME], { encoding: 'utf8' })}\n${(await exec('systemctl status docker --no-pager; journalctl -u docker -n 20 --no-pager')).stdout}`)
      await new Promise((d) => setTimeout(d, 1000))
    }
  }, 300_000)
  afterAll(() => {
    try {
      execFileSync('docker', ['rm', '-f', '-v', NAME], { stdio: 'pipe' })
    } catch {
      // already gone
    }
  })

  describe('files', () => {
    it('removes the listed ones and leaves each that grew, was replaced, became a link, is open or is gone', async () => {
      const F = ['plain', 'grew', 'replaced', 'link', 'open', 'gone', 'hard'].map((n) => `/opt/files/${n}.log`)
      await ok(`mkdir -p /opt/files /opt/other; cd /opt/files; for n in plain grew replaced link open gone hard; do head -c 200000 /dev/zero >$n.log; done; echo keep >/opt/other/keep; echo not-listed >/opt/files/other.log`)
      const { check, run } = await both([{ kind: 'remove.files', params: { paths: F } }], () =>
        ok(`cd /opt/files; echo more >>grew.log
cp -p replaced.log r2; mv r2 replaced.log
rm link.log; ln -s /opt/other/keep link.log
rm gone.log; ln hard.log /opt/other/hard
nohup sh -c 'exec sleep 300 <open.log' >/dev/null 2>&1 & sleep 1`),
      )
      const seen = parseSeen(check.steps[0]!.expect)
      expect(seen?.items).toHaveLength(7)
      expect(seen!.what === 'files' && seen!.items[0]!.bytes).toBeGreaterThanOrEqual(200_000)
      const s = run.steps[0]!
      expect(run.host?.outcome).toBe('ok')
      expect(s).toMatchObject({ status: 'changed', space: { removed: 1, aside: false } })
      expect(Object.fromEntries(s.space!.skipped.map((k) => [k.item.slice(11), k.why]))).toEqual({ 'grew.log': 'changed', 'replaced.log': 'changed', 'link.log': 'link', 'open.log': 'in_use', 'gone.log': 'gone', 'hard.log': 'link' })
      expect(s.space!.freed).toBe(seen!.what === 'files' ? seen!.items[0]!.bytes : -1)
      expect(await ok('cd /opt/files; ls')).toBe('grew.log\nhard.log\nlink.log\nopen.log\nother.log\nreplaced.log')
      expect(await ok('cat /opt/other/keep')).toBe('keep')
    })

    it('a file changed in place keeping its size and time is not the same file', async () => {
      await ok(`mkdir -p /opt/same; printf aaaa >/opt/same/f; touch -d '2024-01-01' /opt/same/f`)
      const { run } = await both([{ kind: 'remove.files', params: { paths: ['/opt/same/f'] } }], () => ok(`printf bbbb >/opt/same/f; touch -d '2024-01-01' /opt/same/f`))
      expect(run.steps[0]).toMatchObject({ status: 'skipped', space: { removed: 0, freed: 0, skipped: [{ why: 'changed' }] } })
      expect(await ok('cat /opt/same/f')).toBe('bbbb')
    })

    it('a folder on the way that became a link, or that others write in, stops it', async () => {
      await ok('mkdir -p /opt/way/a /opt/way/b /opt/loose; echo x >/opt/way/a/f; echo y >/opt/way/b/f; echo z >/opt/loose/f; chmod 777 /opt/loose')
      const { run } = await both([{ kind: 'remove.files', params: { paths: ['/opt/way/a/f'] } }], () => ok('mv /opt/way/a /opt/way/c; ln -s /opt/way/b /opt/way/a'))
      expect(run.steps[0]!.space!.skipped).toEqual([{ item: '/opt/way/a/f', why: 'link' }])
      expect(await there('/opt/way/b/f')).toBe(true)
      const c = await checkOnly({ kind: 'remove.files', params: { paths: ['/opt/loose/f'] } })
      expect(c).toMatchObject({ status: 'failed', space: { skipped: [{ why: 'not_allowed' }] } })
    })

    it('says part way what went and what nobody knows, when the connection breaks off', async () => {
      const F = ['a', 'b', 'c'].map((n) => `/opt/cut/${n}.txt`)
      await ok('mkdir -p /opt/cut; cd /opt/cut; for n in a b c; do echo x >$n.txt; done')
      onTheWay = (c) => c.replace('\none 2 ', () => '\nrm -f /opt/cut/c.txt; kill -9 $$\none 2 ')
      const { run } = await both([{ kind: 'remove.files', params: { paths: F } }], async () => undefined).finally(() => (onTheWay = null))
      expect(run.host?.outcome).toBe('failed')
      expect(run.steps[0]).toMatchObject({ status: 'failed', changed: true, note: 'stopped part way: some may be gone (2 removed, 1 not known)', space: { removed: 2, unsure: true, skipped: [{ item: F[2], why: 'unknown' }] } })
      expect(run.steps[0]!.space!.freed).toBeGreaterThan(0)
    })

    it('measures the free space of every disk the files are on, each once', async () => {
      await ok('mkdir -p /srv/d1 /srv/d2; mount -t tmpfs -o size=64m one /srv/d1; mount -t tmpfs -o size=64m one /srv/d2; mkdir /srv/d1/x /srv/d2/x; chmod 755 /srv/d1 /srv/d2; head -c 8000000 /dev/zero >/srv/d1/x/a; head -c 8000000 /dev/zero >/srv/d1/x/b; head -c 8000000 /dev/zero >/srv/d2/x/c')
      const { run } = await both([{ kind: 'remove.files', params: { paths: ['/srv/d1/x/a', '/srv/d1/x/b', '/srv/d2/x/c'] } }])
      const s = run.steps[0]!.space!
      expect(s.removed).toBe(3)
      expect(s.after! - s.before!).toBe(s.freed)
      await ok('umount /srv/d1 /srv/d2')
    })

    it('a run without what the dry run saw removes nothing', async () => {
      await ok('mkdir -p /opt/noexp; echo x >/opt/noexp/f')
      const r = await go('ops_run', plan([{ kind: 'remove.files', params: { paths: ['/opt/noexp/f'] } }], {}))
      expect(r.host?.outcome).toBe('base_changed')
      expect(await there('/opt/noexp/f')).toBe(true)
    })

    it('on production the runner itself refuses a sign-in log', async () => {
      const r = await go('ops_check', plan([{ kind: 'remove.files', params: { paths: ['/var/log/auth.log.1'] } }], { production: [ASSET] }))
      expect(r.error).toMatch(/sign_in_log_on_production/)
      expect(r.steps).toEqual([])
    })
  })

  describe('the journal', () => {
    const make = () => ok(`M=$(cat /etc/machine-id); J=/var/log/journal/$M; mkdir -p $J
N=$(date +%s)
one() { : >/tmp/x; for d in $2 $3; do printf '__CURSOR=s=%032d;i=1;b=%032d;m=1;t=1;x=1\\n__REALTIME_TIMESTAMP=%s000000\\n__MONOTONIC_TIMESTAMP=1000\\n_BOOT_ID=%s\\nMESSAGE=hello\\nPRIORITY=6\\n\\n' 1 1 $((N - d * ${DAY})) "$(tr -d - </proc/sys/kernel/random/uuid)" >>/tmp/x; done
  R=$(ls /usr/lib/systemd/systemd-journal-remote /lib/systemd/systemd-journal-remote 2>/dev/null | head -n 1); $R -o /tmp/$1.journal /tmp/x >/dev/null 2>&1; mv /tmp/$1.journal "$J/$1.journal"; touch -d "@$((N - $3 * ${DAY}))" "$J/$1.journal"; }
rm -f $J/*@*; one system@old1 300 200; one system@old2 190 100; one system@straddle 95 80; one system@young 40 30; one system@lying 60 50; touch -d "@$((N - 400 * ${DAY}))" $J/system@lying.journal; ls $J`)
    it('removes only whole archived files whose last entry is old enough, by what is in them', async () => {
      await make()
      const { check, run } = await both([{ kind: 'journal.trim', params: { keepDays: 90 } }], undefined, { production: [ASSET] })
      const seen = parseSeen(check.steps[0]!.expect)
      expect(seen?.what).toBe('journal')
      expect((seen!.items as { path: string }[]).map((i) => i.path.replace(/.*\//, ''))).toEqual(['system@old1.journal', 'system@old2.journal'])
      const kept = seen!.what === 'journal' ? seen!.keptFrom! : 0
      expect(Math.round((Date.now() / 1000 - kept) / DAY)).toBe(95)
      expect(run.steps[0]!.space).toMatchObject({ removed: 2, skipped: [] })
      const left = await ok('cd /var/log/journal/*/ && ls | grep @')
      expect(left.split('\n')).toEqual(['system@lying.journal', 'system@straddle.journal', 'system@young.journal'])
    })
    it('refuses fewer than 90 days on production, and a list that names a younger file at the run', async () => {
      const r = await go('ops_check', plan([{ kind: 'journal.trim', params: { keepDays: 89 } }], { production: [ASSET] }))
      expect(r.error).toMatch(/journal_too_young_on_production/)
      await make()
      const p = plan([{ kind: 'journal.trim', params: { keepDays: 20 } }], {})
      const c = await go('ops_check', p)
      expect(parseSeen(c.steps[0]!.expect)?.items).toHaveLength(5)
      const strict = plan([{ kind: 'journal.trim', params: { keepDays: 90 } }], { production: [ASSET] })
      const run = await go('ops_run', strict, { s1: c.steps[0]!.expect! })
      expect(run.host?.outcome).toBe('base_changed')
      expect(await ok('cd /var/log/journal/*/ && ls | grep -c @')).toBe('5')
    })
    it('nothing old: nothing to do', async () => {
      const c = await checkOnly({ kind: 'journal.trim', params: { keepDays: 3000 } })
      expect(c).toMatchObject({ status: 'ok', changed: false, expect: null })
    })
  })

  describe('folders', () => {
    const P = '/srv/app/old'
    const fresh = () => ok(`rm -rf /srv/app; mkdir -p ${P}/sub; cd ${P}; printf aaaa >sub/f; head -c 300000 /dev/zero >big; ln -s sub/f l; touch -d 2024-01-01 sub/f`)
    const step = (now: boolean): Raw => ({ kind: 'remove.folder', params: { path: P, now } })

    it('moves it aside, says nothing is free yet, and puts it back or deletes it', async () => {
      await fresh()
      const { check, run } = await both([step(false)])
      const seen = parseSeen(check.steps[0]!.expect)!
      const item = seen.what === 'folder' ? seen.items[0]! : null
      expect(run.steps[0]!.space).toMatchObject({ removed: 1, freed: 0, aside: true })
      const at = `${asideFolder(P, RUN, 's1')}/old`
      expect(await there(P)).toBe(false)
      expect(await ok(`stat -c %a ${asideFolder(P, RUN, 's1')}; cat ${at}/sub/f`)).toBe('700\naaaa')
      const finish = (action: string) => ({ kind: 'aside.finish', params: { from: P, at, hash: item!.hash, entries: item!.entries, action } })
      const back = await both([finish('restore')], undefined, { origin: { kind: 'aside', asideId: RUN } })
      expect(back.run.host?.outcome).toBe('ok')
      expect(await ok(`cat ${P}/sub/f; ls -A /srv/app`)).toBe('aaaaold')
      await both([step(false)])
      const del = await both([finish('delete')], undefined, { origin: { kind: 'aside', asideId: RUN } })
      expect(del.run.steps[0]!.space).toMatchObject({ removed: 1, aside: false })
      expect(del.run.steps[0]!.space!.freed).toBeGreaterThan(290_000)
      expect(await ok('ls -A /srv/app')).toBe('')
    })

    describe('with logs in it', () => {
      const ASIDE = { origin: { kind: 'aside', asideId: RUN } } as Partial<ResolvedPlan>
      const PROD = { production: [ASSET] }
      const withLogs = () => ok(`rm -rf /srv/app; mkdir -p ${P}/logs/web1 ${P}/logs/audit; cd ${P}; echo a >logs/web1/auth.log; echo b >logs/web1/access.log; echo c >logs/audit/2024.txt; echo d >logs/web1/old.log; echo e >readme; touch -d 2024-01-01 logs/web1/auth.log logs/web1/old.log logs/audit/2024.txt`)
      const finish = (action: string, hash: string | null = 'f'.repeat(64)): Raw => ({ kind: 'aside.finish', params: { from: P, at: `${asideFolder(P, RUN, 's1')}/old`, hash, entries: 1, action } })

      it('names them elsewhere, counts them all, and takes it when approved', async () => {
        await withLogs()
        const { check, run } = await both([step(true)])
        const seen = parseSeen(check.steps[0]!.expect)!
        expect(seen.what === 'folder' && seen.items[0]).toMatchObject({ signIn: { count: 2 }, young: { count: 1, names: [`${P}/logs/web1/access.log`] } })
        expect(seen.what === 'folder' && [...seen.items[0]!.signIn.names].sort()).toEqual([`${P}/logs/audit/2024.txt`, `${P}/logs/web1/auth.log`])
        expect(run.steps[0]!.space).toMatchObject({ removed: 1 })
      })

      it.each([true, false])('on production refuses it in the dry run and again at the run (now: %s)', async (now) => {
        await withLogs()
        const c = await checkOnly(step(now), PROD)
        expect(c).toMatchObject({ status: 'failed', expect: null, note: expect.stringContaining('stay on a production server'), space: { skipped: [{ item: P, why: 'sign_in_log' }] } })
        // The dry run was made before the server became production: the run alone must refuse it, however it hears of it.
        const p = plan([step(now)], {})
        const check = await go('ops_check', p)
        const seen = { s1: check.steps[0]!.expect! }
        const run = await go('ops_run', p, seen, [ASSET])
        expect(run.steps[0]).toMatchObject({ status: 'skipped', space: { removed: 0, skipped: [{ why: 'sign_in_log' }] } })
        expect(await ok(`cat ${P}/logs/web1/auth.log; ls -A /srv/app`)).toBe('a\nold')
      })

      it('moved aside before, on production it can be put back but not deleted', async () => {
        await withLogs()
        const { check } = await both([step(false)])
        const seen = parseSeen(check.steps[0]!.expect)!
        const hash = seen.what === 'folder' ? seen.items[0]!.hash : ''
        const c = await checkOnly(finish('delete', hash), { ...ASIDE, ...PROD })
        expect(c).toMatchObject({ status: 'failed', space: { skipped: [{ why: 'sign_in_log' }] } })
        const p = plan([finish('delete', hash)], ASIDE)
        const before = await go('ops_check', p)
        const found = parseSeen(before.steps[0]!.expect)!
        expect(found.what === 'folder' && found.items[0]!.signIn.count).toBe(2)
        expect((await go('ops_run', p, { s1: before.steps[0]!.expect! }, [ASSET])).steps[0]).toMatchObject({ space: { removed: 0, skipped: [{ why: 'sign_in_log' }] } })
        expect((await both([finish('restore', hash)], undefined, { ...ASIDE, ...PROD })).run.host?.outcome).toBe('ok')
        expect(await ok(`cat ${P}/logs/web1/auth.log`)).toBe('a')
      })

      it('one without such logs goes on production too', async () => {
        await fresh()
        expect((await both([step(true)], undefined, PROD)).run.steps[0]!.space).toMatchObject({ removed: 1 })
      })

      it.each([['at once', true], ['from its place aside', false]])('a delete that broke off %s is not certain, and can be finished', async (_n, now) => {
        await fresh()
        const half = (c: string) => c.replace('rm -rf --one-file-system -- "./$N"', () => 'rm -f -- "./$N/big"; kill -9 $$')
        let run
        if (now) {
          onTheWay = half
          run = (await both([step(true)]).finally(() => (onTheWay = null))).run
        } else {
          const { check } = await both([step(false)])
          const seen = parseSeen(check.steps[0]!.expect)!
          onTheWay = half
          run = (await both([finish('delete', seen.what === 'folder' ? seen.items[0]!.hash : '')], undefined, ASIDE).finally(() => (onTheWay = null))).run
        }
        expect(run.host?.outcome).toBe('failed')
        expect(run.steps[0]).toMatchObject({ status: 'failed', note: 'stopped part way: some may be gone', space: { removed: 0, freed: 0, unsure: true, skipped: [{ why: 'unknown' }] } })
        // Its list no longer fits what was moved; a plan without one lists what is left and deletes just that.
        expect((await checkOnly(finish('delete'), ASIDE)).space!.skipped[0]!.why).toBe('changed')
        const changed = await both([finish('delete', null)], () => ok(`touch ${asideFolder(P, RUN, 's1')}/old/new`), ASIDE)
        expect(changed.run.steps[0]!.space!.skipped[0]!.why).toBe('changed')
        const left = await both([finish('delete', null)], undefined, ASIDE)
        const seen = parseSeen(left.check.steps[0]!.expect)!
        expect(seen.what === 'folder' && seen.items[0]!.entries).toBe(4)
        expect(left.run.steps[0]!.space).toMatchObject({ removed: 1, unsure: false })
        expect(await ok('ls -A /srv/app')).toBe('')
      })

      it('a connection that never came up says nothing happened; one lost without a word says nobody knows', async () => {
        await fresh()
        onTheWay = (c) => (c.includes('mkdir -m 700') ? `echo 'ssh: connect to host 127.0.0.1 port 22: Connection refused' >&2; exit 255` : c)
        expect((await both([step(true)]).finally(() => (onTheWay = null))).run.steps[0]!.space).toBeNull()
        onTheWay = (c) => (c.includes('mkdir -m 700') ? 'exit 255' : c)
        expect((await both([step(true)]).finally(() => (onTheWay = null))).run.steps[0]!.space).toMatchObject({ unsure: true })
      })
    })

    it('says it was put back only when it was; otherwise it is not certain and still where it waits', async () => {
      const meanwhile = (more: string) => (c: string) => c.replace('[ "$(list "$A/$N"', () => `touch "$A/$N/new"; ${more}[ "$(list "$A/$N"`)
      await fresh()
      onTheWay = meanwhile('')
      const back = (await both([step(true)]).finally(() => (onTheWay = null))).run.steps[0]!
      expect(back.space).toMatchObject({ unsure: false, skipped: [{ why: 'changed' }] })
      expect(await ok(`ls -A /srv/app; ls ${P}/new`)).toBe(`old\n${P}/new`)
      await fresh()
      onTheWay = meanwhile('mkdir "./$N"; ')
      const stuck = (await both([step(true)]).finally(() => (onTheWay = null))).run.steps[0]!
      expect(stuck).toMatchObject({ status: 'failed', output: expect.stringContaining('could not be put back'), space: { removed: 0, unsure: true, skipped: [{ why: 'unknown' }] } })
      expect(await there(`${asideFolder(P, RUN, 's1')}/old/sub/f`)).toBe(true)
    })

    it('takes a large one: its own reading does not count as use', async () => {
      await fresh()
      await ok(`cd ${P}; for d in $(seq 1 40); do mkdir d$d; (cd d$d; seq 1 1000 | xargs touch); done`)
      const { run } = await both([step(true)])
      expect(run.steps[0]!.space).toMatchObject({ removed: 1, skipped: [] })
    })

    it('counts a file with a name outside the folder as giving nothing back', async () => {
      await fresh()
      await ok(`ln ${P}/big /srv/app/big-too; ln ${P}/sub/f ${P}/sub/f2`)
      const c = await checkOnly(step(true))
      const seen = parseSeen(c.expect)!
      expect(seen.what === 'folder' && seen.items[0]!.bytes).toBeLessThan(100_000)
      expect(seen.what === 'folder' && seen.items[0]!.bytes).toBeGreaterThanOrEqual(4096)
    })

    it('deletes at once only when the plan says so', async () => {
      await fresh()
      const { run } = await both([step(true)])
      expect(run.steps[0]!.space).toMatchObject({ removed: 1, aside: false })
      expect(await ok('ls -A /srv/app')).toBe('')
    })

    it.each([
      ['other contents with the same count, size and time', `printf bbbb >${P}/sub/f; touch -d 2024-01-01 ${P}/sub/f`, 'changed'],
      ['one more file', `touch ${P}/new`, 'changed'],
      ['a file open in it', `nohup sh -c 'exec sleep 300 <${P}/big' >/dev/null 2>&1 & sleep 1`, 'in_use'],
      ['a program working in it', `cd ${P}/sub; nohup sleep 300 >/dev/null 2>&1 & sleep 1`, 'in_use'],
      ['a disk mounted in it', `mount -t tmpfs none ${P}/sub`, 'not_allowed'],
      ['the folder replaced by a link', `mv ${P} /srv/app/real; ln -s /srv/app/real ${P}`, 'link'],
      ['a service that names it', `printf '[Service]\\nExecStart=${P}/run\\n' >/etc/systemd/system/zz.service`, 'referenced'],
      ['a compose file that names it by a relative path', `printf 'services:\\n  a:\\n    volumes: ["./old/sub:/data"]\\n' >/srv/app/docker-compose.yml`, 'referenced'],
      ['a link beside it that leads into it', `ln -s old/sub /srv/app/current`, 'referenced'],
    ])('stays with %s', async (_n, change, why) => {
      await fresh()
      const { run } = await both([step(true)], () => ok(change))
      expect(run.steps[0]).toMatchObject({ space: { removed: 0, freed: 0, skipped: [{ item: P, why }] } })
      expect(await ok(`ls -A ${P}/ | grep -c .`)).not.toBe('0')
      await ok(`umount ${P}/sub 2>/dev/null; rm -f /etc/systemd/system/zz.service; for p in $(pgrep -x sleep); do kill $p; done; true`)
    }, 60_000)

    it('a stopped container that uses it keeps it', async () => {
      await fresh()
      await ok(`docker create --name keeps -v ${P}/sub:/data $(printf x >/tmp/y; tar -C /tmp -c y | docker import - scratchy:1) /y >/dev/null`)
      const c = await checkOnly(step(true))
      expect(c).toMatchObject({ status: 'failed', space: { skipped: [{ why: 'referenced' }] } })
      await ok('docker rm keeps; docker rmi scratchy:1')
    })

    it.each([['a database', 'touch data.ibd'], ['a checkout', 'mkdir .git'], ['a backup', 'touch ward.sql.gz']])('refuses one with %s in it', async (_n, make) => {
      await fresh()
      await ok(`cd ${P}/sub; ${make}`)
      expect(await checkOnly(step(false))).toMatchObject({ status: 'failed', space: { skipped: [{ why: 'not_allowed' }] } })
    })
  })

  describe('Docker images', () => {
    const image = (tag: string, kb: number) => ok(`rm -rf /tmp/i; mkdir /tmp/i; head -c ${kb}000 /dev/urandom >/tmp/i/f; tar -C /tmp/i -c f | docker import - ${tag}`)
    it('removes by id what no container and no compose file uses, and leaves one that got another name or a container', async () => {
      const [a, b, c, d, e] = [await image('gone:1', 3000), await image('renamed:1', 100), await image('taken:1', 100), await image('named:1', 100), await image('scratch:0', 50)]
      await ok('docker rmi --no-prune scratch:0 >/dev/null; true')
      const { check, run } = await both([{ kind: 'remove.images', params: { ids: [a, b, c, d] } }], () =>
        ok(`docker tag renamed:1 renamed:2; docker create taken:1 /f >/dev/null; mkdir -p /opt/stack; printf 'services:\\n  w:\\n    image: "named:1" # web\\n' >/opt/stack/docker-compose.yml`),
      )
      const seen = parseSeen(check.steps[0]!.expect)!
      expect(seen.what === 'images' && seen.items[0]).toMatchObject({ id: a, tags: ['gone:1'] })
      const bytes = seen.what === 'images' ? seen.items[0]!.bytes : 0
      expect(bytes).toBeGreaterThan(2_900_000)
      expect(run.steps[0]!.space).toMatchObject({ removed: 1, freed: bytes, skipped: [{ item: 'renamed:1', why: 'changed' }, { item: 'taken:1', why: 'in_use' }, { item: 'named:1', why: 'referenced' }] })
      const left = await ok('docker images --no-trunc --format "{{.ID}}"')
      expect(left).not.toContain(a)
      for (const i of [b, c, d]) expect(left).toContain(i)
      expect(e).toMatch(/^sha256:/)
    })
  })

  describe('packages', () => {
    it('removes exactly the named ones; one that others need is refused with their names', async () => {
      await ok('apt-get update -qq; apt-get install -y -qq tree hello >/dev/null')
      const { check, run } = await both([{ kind: 'remove.packages', params: { packages: ['hello', 'tree'] } }])
      const seen = parseSeen(check.steps[0]!.expect)!
      expect(seen.what === 'packages' && seen.items.map((i) => [i.name, i.version.length > 0, i.bytes > 0])).toEqual([['hello', true, true], ['tree', true, true]])
      expect(run.steps[0]!.space).toMatchObject({ removed: 2, skipped: [] })
      expect((await exec('command -v tree || command -v hello')).code).not.toBe(0)
      const perl = await checkOnly({ kind: 'remove.packages', params: { packages: ['libtext-charwidth-perl'] } })
      expect(perl.status, JSON.stringify(perl)).toBe('failed')
    })
  })

  describe('a program', () => {
    it('is not tried in the dry run, gets its arguments as they are, no input and an empty environment', async () => {
      await ok('mkdir -p /opt/prog')
      const step: Raw = { kind: 'program', params: { program: 'mkdir', args: ['/opt/prog/a'], asRoot: true, back: null } }
      const c = await checkOnly(step)
      expect(c).toMatchObject({ status: 'not_checked', exitCode: null, output: '' })
      expect(await there('/opt/prog/a')).toBe(false)
      const r = await go('ops_run', plan([step], {}))
      expect(r.steps[0]).toMatchObject({ status: 'changed', exitCode: 0, command: 'mkdir /opt/prog/a' })
      expect(await there('/opt/prog/a')).toBe(true)
      expect((await ok(programLine({ program: 'printenv', args: [] }))).split('\n').sort()).toEqual(['HOME=/', 'LC_ALL=C', 'PATH=/usr/sbin:/usr/bin:/sbin:/bin'])
    })
    it('one with a shell or a wildcard never reaches the server', async () => {
      for (const params of [{ program: 'sh', args: ['-c', 'id'] }, { program: 'gzip', args: ['/opt/*'] }]) {
        const r = await go('ops_run', plan([{ kind: 'program', params: { asRoot: true, back: null, ...params } }], {}))
        expect(r.error).toMatch(/program_refused/)
      }
    })
  })
})
