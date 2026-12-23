import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  autoUpdateEnv,
  autoUpdateLoop,
  autoUpdateSettings,
  autoUpdateStatus,
  EXIT_RESTART,
  firstCheckMs,
  installProblem,
  installVersion,
  intervalMs,
  processProblem,
  readState,
  serviceUpdater,
  spawnInstaller,
  spread,
  withAutoUpdate,
  writeState,
  type AutoUpdateDeps,
  type AutoUpdateState,
  type InstallResult,
  type PlaceDeps,
} from '../src/auto-update.js'
import { runCommand } from '../src/commands.js'
import { resolveConfig, RunnerConfig } from '../src/config.js'
import { fakeExecutor } from '../src/executors/index.js'
import { infraLoop } from '../src/infra/loop.js'
import { Slots, startLoop, stopOnSignals } from '../src/loop.js'
import { runInstances } from '../src/scheduler.js'
import { formatChecks, runDoctor } from '../src/doctor.js'
import { availableTask, FakeCore } from './fake-core.js'
import { isolateGit, makeOrigin, tempDir, TOKEN } from './helpers.js'

let tmp: ReturnType<typeof tempDir>
let lines: string[]
const log = (l: string) => void lines.push(l)
const lib = () => join(tmp.dir, '.local/lib/yoda-runner')
const script = () => join(lib(), 'yoda-runner.mjs')

beforeEach(() => {
  tmp = tempDir('yoda-auto-update-')
  lines = []
  mkdirSync(lib(), { recursive: true })
  writeFileSync(script(), '')
})
afterEach(() => tmp.remove())

const HOUR = 3_600_000
const tick = () => new Promise<void>((r) => setTimeout(r, 0))

/** The loop with a clock that only its sleeps move; it stops after `checks` sleeps. */
function harness(over: Partial<AutoUpdateDeps> & { checks?: number; versions?: (string | Error)[] } = {}) {
  const stop = new AbortController()
  const slots = over.slots ?? new Slots(2)
  const slept: number[] = []
  const installs: string[] = []
  const saved: AutoUpdateState[] = []
  const versions = over.versions ?? ['1.2.0']
  let clock = Date.UTC(2026, 0, 1)
  let asked = 0
  const deps: AutoUpdateDeps = {
    current: '1.1.0',
    settings: () => ({ on: true, hours: 6, why: '' }),
    slots,
    name: 'host',
    latest: async () => {
      const v = versions[Math.min(asked++, versions.length - 1)]!
      if (v instanceof Error) throw v
      return v
    },
    install: async (v): Promise<InstallResult> => {
      installs.push(v)
      return { ok: true }
    },
    log,
    signal: stop.signal,
    save: (s) => void saved.push(s),
    now: () => clock,
    sleep: async (ms) => {
      slept.push(ms)
      clock += ms
      if (slept.length > (over.checks ?? 1)) stop.abort()
    },
    ...over,
  }
  return { stop, slots, slept, installs, saved, asked: () => asked, run: () => autoUpdateLoop(deps) }
}

describe('the check interval', () => {
  it('spreads runners: 3 to 15 minutes after the start, then the interval give or take 10%', () => {
    expect(firstCheckMs(0)).toBe(3 * 60_000)
    expect(firstCheckMs(0.9999)).toBeLessThan(15 * 60_000 + 1)
    expect(intervalMs(6, 0)).toBe(5.4 * HOUR)
    expect(intervalMs(6, 0.5)).toBe(6 * HOUR)
    // A week is still within what setTimeout can hold.
    expect(intervalMs(168, 0.9999)).toBeLessThan(2 ** 31)
    for (const n of ['a', 'b', 'c']) {
      expect(spread(n)).toBe(spread(n))
      expect(spread(n)).toBeGreaterThanOrEqual(0)
      expect(spread(n)).toBeLessThan(1)
    }
    expect(spread('a')).not.toBe(spread('b'))
  })
})

describe('autoUpdateLoop', () => {
  it('installs a newer release when nothing runs, and keeps the slots held for the restart', async () => {
    const h = harness()
    expect(await h.run()).toBe('1.2.0')
    expect(h.slept).toEqual([firstCheckMs(spread('host'))])
    expect(h.installs).toEqual(['1.2.0'])
    expect(h.slots.tryTake()).toBe(false)
    expect(h.saved.at(-1)!.result).toBe('updated from 1.1.0 to 1.2.0')
  })

  it.each([['the same', '1.1.0'], ['an older', '1.0.9'], ['a pre-release', '1.2.0-rc.1']])('does nothing for %s version, and says so once', async (_n, v) => {
    const h = harness({ versions: [v], checks: 3 })
    expect(await h.run()).toBeNull()
    expect(h.asked()).toBe(3)
    expect(h.installs).toEqual([])
    expect(lines).toHaveLength(1)
    expect(h.slots.free).toBe(2)
  })

  it('waits for the last running task, claims included, and lets none start in between', async () => {
    const h = harness()
    h.slots.tryTake()
    h.slots.tryTake()
    const done = h.run()
    await tick()
    h.slots.give()
    await tick()
    expect(h.installs).toEqual([])
    // Still one running: another may start.
    expect(h.slots.tryTake()).toBe(true)
    h.slots.give()
    h.slots.give()
    // Held in the same step the last one ended.
    expect(h.slots.tryTake()).toBe(false)
    expect(await done).toBe('1.2.0')
    expect(lines[0]).toContain('waiting for the running work to finish (2)')
  })

  it('stops waiting when the service stops, and installs nothing', async () => {
    const h = harness()
    h.slots.tryTake()
    const done = h.run()
    await tick()
    h.stop.abort()
    expect(await done).toBeNull()
    h.slots.give()
    expect(h.installs).toEqual([])
    expect(h.slots.free).toBe(2)
  })

  it('tries again at the next check after a failed check or install, with the slots free meanwhile', async () => {
    const free: number[] = []
    const h = harness({
      versions: [new Error('download failed: https://user:hunter2@m.example.invalid/x'), '1.2.0'],
      checks: 3,
      install: async () => (free.push(1) === 1 ? { ok: false, error: 'signature check FAILED' } : { ok: true }),
    })
    expect(await h.run()).toBe('1.2.0')
    expect(h.slept).toHaveLength(3)
    expect(h.slept[1]).toBe(intervalMs(6, spread('host')))
    expect(lines.join('\n')).toMatch(/the check failed: .*next try in about 6 h/)
    expect(lines.join('\n')).toContain('1.2.0 was not installed: signature check FAILED; still running 1.1.0')
    expect(lines.join('\n')).not.toContain('hunter2')
  })

  it('an install that throws does not end the loop or keep the slots', async () => {
    const h = harness({ checks: 2, install: async () => Promise.reject(new Error('disk full')) })
    expect(await h.run()).toBeNull()
    expect(lines.filter((l) => l.includes('disk full'))).toHaveLength(2)
    expect(h.slots.free).toBe(2)
  })

  it('reads the settings again: off means no check, and off while waiting means no install', async () => {
    const off = harness({ settings: () => ({ on: false, hours: 1, why: '' }), checks: 3 })
    expect(await off.run()).toBeNull()
    expect(off.asked()).toBe(0)
    expect(off.slept[1]).toBe(intervalMs(1, spread('host')))
    let on = true
    const h = harness({ settings: () => ({ on, hours: 6, why: '' }) })
    h.slots.tryTake()
    const done = h.run()
    await tick()
    on = false
    h.slots.give()
    expect(await done).toBeNull()
    expect(h.installs).toEqual([])
    expect(h.slots.free).toBe(2)
  })
})

describe('settings', () => {
  const cfg = (over = {}) => RunnerConfig.parse({ coreUrl: 'https://yoda.example.invalid', token: TOKEN, ...over })
  it('is on every 6 hours by default; 1 to 168 whole hours', () => {
    expect(cfg()).toMatchObject({ autoUpdate: true, autoUpdateHours: 6 })
    expect(cfg({ autoUpdateHours: 168 }).autoUpdateHours).toBe(168)
    for (const autoUpdateHours of [0, 169, 1.5, '6']) expect(() => cfg({ autoUpdateHours })).toThrow()
  })
  it('YODA_RUNNER_AUTO_UPDATE overrides the config; another value does not count', () => {
    expect(autoUpdateSettings({ YODA_RUNNER_AUTO_UPDATE: '0' }, cfg()).on).toBe(false)
    expect(autoUpdateSettings({ YODA_RUNNER_AUTO_UPDATE: '1' }, cfg({ autoUpdate: false })).on).toBe(true)
    expect(autoUpdateEnv({ YODA_RUNNER_AUTO_UPDATE: 'maybe' })).toBeNull()
    expect(autoUpdateSettings({}, cfg({ autoUpdate: false })).on).toBe(false)
  })
})

describe('where it can work', () => {
  const linux = (over: Partial<PlaceDeps> = {}): PlaceDeps => ({
    env: {},
    platform: 'linux',
    home: tmp.dir,
    script: script(),
    cgroup: () => '0::/user.slice/user-1000.slice/user@1000.service/app.slice/yoda-runner.service\n',
    restartPolicy: () => 'Restart=on-failure\nRestartPreventExitStatus=1 2\n',
    ...over,
  })
  it('in the installed service only', () => {
    expect(processProblem(linux())).toBeNull()
    expect(processProblem(linux({ script: '/app/dist/cli.js' }))).toContain('not installed by install-runner.sh')
    expect(processProblem(linux({ cgroup: () => '0::/user.slice/session-3.scope\n' }))).toContain('background service')
    expect(processProblem(linux({ cgroup: () => '0::/system.slice/yoda-runner-infra.service\n' }))).toContain('background service')
    expect(processProblem(linux({ env: { YODA_RELEASE_BASE_URL: 'https://evil.example.invalid' } }))).toContain('YODA_RELEASE_BASE_URL')
    const mac = { ...linux(), platform: 'darwin' as const, ppid: 1 }
    expect(processProblem({ ...mac, env: { XPC_SERVICE_NAME: 'org.yoda.runner' } })).toBeNull()
    expect(processProblem({ ...mac, env: { XPC_SERVICE_NAME: 'org.yoda.runner' }, ppid: 400 })).toContain('background service')
    expect(processProblem(mac)).toContain('background service')
    expect(processProblem({ ...linux(), platform: 'win32' })).toContain('background service')
  })
  it('not when systemd would leave the runner stopped after the update', () => {
    expect(processProblem(linux({ restartPolicy: () => 'Restart=no\n' }))).toContain('would not start the service again')
    expect(processProblem(linux({ restartPolicy: () => 'Restart=on-failure\nRestartPreventExitStatus=1 2 75\n' }))).toContain('would not start the service again')
    expect(processProblem(linux({ restartPolicy: () => '' }))).toContain('would not start the service again')
  })
  it('says once why it is not used, and the runner goes on', () => {
    const cfg = RunnerConfig.parse({ coreUrl: 'https://yoda.example.invalid', token: TOKEN })
    expect(serviceUpdater({ env: {}, instances: [cfg], log, place: linux({ script: '/app/dist/cli.js' }) })).toBeNull()
    expect(lines).toEqual([expect.stringContaining('auto-update: not used: this runner was not installed by install-runner.sh')])
  })
})

describe('status', () => {
  const config = (extra = {}) => {
    const path = join(tmp.dir, 'config.json')
    writeFileSync(path, JSON.stringify({ version: 2, ...extra, instances: [{ name: 'default', coreUrl: 'https://yoda.example.invalid', token: TOKEN }] }))
    return { HOME: tmp.dir, YODA_RUNNER_CONFIG: path } as NodeJS.ProcessEnv
  }
  it('shows on or off and the last check', () => {
    const env = config()
    const cfg = resolveConfig(env).instances[0]!
    const place = { env, platform: 'linux' as const, home: tmp.dir, script: script() }
    expect(autoUpdateStatus(place, cfg)).toContain('no background service is installed')
    const unit = join(tmp.dir, '.config/systemd/user')
    mkdirSync(unit, { recursive: true })
    writeFileSync(join(unit, 'yoda-runner.service'), 'Environment="PATH=/usr/bin"\n')
    expect(autoUpdateStatus(place, cfg)).toBe('on, about every 6 h; not checked yet')
    writeState(tmp.dir, { checkedAt: '2026-12-24T01:02:03.000Z', nextAt: '2026-12-24T07:02:03.000Z', result: 'up to date (latest release: 1.2.0)' })
    expect(autoUpdateStatus(place, cfg)).toBe('on, about every 6 h; last check 2026-12-24 01:02 UTC: up to date (latest release: 1.2.0)')
    writeFileSync(join(lib(), 'auto-update.json'), 'not json')
    expect(readState(tmp.dir)).toBeNull()
  })
  it('`auto-update on|off` changes only that setting; doctor shows it', async () => {
    const env = config({ executor: 'fake', autoUpdateHours: 12 })
    let out = ''
    const io = { env, stdout: (s: string) => void (out += s), stderr: (s: string) => void (out += s), upgrade: { home: tmp.dir, script: script() } }
    expect(await runCommand(['auto-update', 'off'], io)).toBe(0)
    expect(out).toContain('auto-update: off ("autoUpdate" in the config)')
    expect(JSON.parse(readFileSync(env.YODA_RUNNER_CONFIG!, 'utf8'))).toMatchObject({ autoUpdate: false, autoUpdateHours: 12, executor: 'fake', instances: [{ token: TOKEN }] })
    const checks = await runDoctor({ env, fetch: (async () => new Response('{}', { status: 500 })) as typeof fetch, run: () => ({ status: 0, stdout: 'ok', stderr: '' }), gitConfig: async () => [] })
    expect(formatChecks(checks)).toContain('ok    autoUpdate: off')
    expect(await runCommand(['auto-update', 'on'], io)).toBe(0)
    expect(resolveConfig(env).instances[0]!.autoUpdate).toBe(true)
    expect(await runCommand(['auto-update', 'maybe'], io)).toBe(1)
  })
})

/** A signed release whose installer is `body`, served by a fake fetch. */
function release(version: string, body: string, comment = `yoda release ${version}`) {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const id = randomBytes(8)
  const pub = Buffer.concat([Buffer.from('Ed'), id, publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)]).toString('base64')
  const sums = Buffer.from(`${createHash('sha256').update(body).digest('hex')}  install-runner.sh\n`)
  const sig = sign(null, createHash('blake2b512').update(sums).digest(), privateKey)
  const global = sign(null, Buffer.concat([sig, Buffer.from(comment)]), privateKey)
  const minisig = `untrusted comment: t\n${Buffer.concat([Buffer.from('ED'), id, sig]).toString('base64')}\ntrusted comment: ${comment}\n${global.toString('base64')}\n`
  const files: Record<string, string | Buffer> = { SHA256SUMS: sums, 'SHA256SUMS.minisig': minisig, 'install-runner.sh': body }
  const fetch = (async (url: string | URL | Request) => {
    const f = files[String(url).split('/').at(-1)!]
    return f === undefined ? new Response('', { status: 404 }) : new Response(f)
  }) as typeof globalThis.fetch
  return { env: { ...process.env, YODA_RELEASE_PUBKEY: pub }, fetch, current: '1.1.0', script: script(), home: tmp.dir, allowTestHooks: true }
}

describe('installVersion', () => {
  const signal = () => new AbortController().signal
  it('runs the verified installer with --upgrade --unattended for exactly that version', async () => {
    const seen = join(tmp.dir, 'args')
    expect(await installVersion('1.2.0', signal(), release('1.2.0', `echo "$@" > '${seen}'\n`))).toEqual({ ok: true })
    expect(readFileSync(seen, 'utf8').trim()).toBe('--upgrade --unattended --version 1.2.0 --allow-test-hooks')
  })
  it('runs nothing when the signature is for another version', async () => {
    const seen = join(tmp.dir, 'args')
    const r = await installVersion('1.2.0', signal(), release('1.2.0', `touch '${seen}'\n`, 'yoda release 1.0.0'))
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining('was not signed for release 1.2.0') })
    expect(existsSync(seen)).toBe(false)
  })
  it('says what the installer said last when it fails', async () => {
    expect(await installVersion('1.2.0', signal(), release('1.2.0', 'echo "install-runner: checksum mismatch" >&2; exit 1\n'))).toEqual({ ok: false, error: 'install-runner.sh (exit 1): checksum mismatch' })
  })
  it('a stop or the time limit ends the installer and what it started', async () => {
    const path = join(tmp.dir, 'slow.sh')
    writeFileSync(path, 'sleep 30 & echo "$!"; wait\n')
    for (const how of ['stop', 'limit']) {
      const stop = new AbortController()
      let out = ''
      const code = spawnInstaller(stop.signal, (t) => {
        out += t
        if (how === 'stop') stop.abort()
      }, how === 'limit' ? 500 : undefined)(path, [], process.env)
      expect(await code).not.toBe(0)
      const pid = Number(out.split('\n')[0])
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow())
    }
  })
})

describe('with the poll loops', () => {
  const taskId = '00000000-0000-4000-8000-000000000001'
  const cfg = (clone: string) =>
    RunnerConfig.parse({ coreUrl: 'https://a.example.invalid', token: TOKEN, executor: 'fake', pullCheckImage: false, workRoot: join(tmp.dir, 'work'), repos: { 'group/demo': { clonePath: clone } } })
  const quick = (_ms: number, signal?: AbortSignal) => new Promise<void>((r) => (signal?.aborted ? r() : setTimeout(r, 5)))

  it('an update found while a task runs waits for its result, then the runner exits for the restart', async () => {
    isolateGit(tmp.dir)
    const { clone } = makeOrigin(tmp.dir)
    const core = new FakeCore()
    core.tasks = [availableTask(taskId)]
    const client = await core.connect()
    const stop = new AbortController()
    let started!: () => void
    const running = new Promise<void>((r) => (started = r))
    let submittedAtInstall = -1
    const code = await withAutoUpdate({
      slots: new Slots(1),
      stop,
      log,
      updater: (slots, signal) =>
        autoUpdateLoop({
          current: '1.1.0',
          settings: () => ({ on: true, hours: 6, why: '' }),
          slots,
          name: 'x',
          latest: async () => '1.2.0',
          install: async () => {
            submittedAtInstall = core.named('submit_result').length
            // A task that arrives now is left for after the restart.
            core.tasks = [availableTask('00000000-0000-4000-8000-000000000002')]
            await new Promise((r) => setTimeout(r, 50))
            return { ok: true }
          },
          log,
          signal,
          sleep: () => running,
        }),
      work: (slots, signal) =>
        runInstances({
          instances: [cfg(clone)],
          maxConcurrent: 1,
          connect: async () => client,
          executor: () =>
            fakeExecutor(async () => {
              started()
              await new Promise((r) => setTimeout(r, 50))
              return { ok: true, summary: 'done', needsHuman: false }
            }),
          log,
          signal,
          slots,
          sleep: quick,
        }),
    })
    expect(code).toBe(EXIT_RESTART)
    expect(submittedAtInstall).toBe(1)
    expect(core.named('claim_task')).toHaveLength(1)
    expect(core.named('release_task')).toHaveLength(0)
  })

  it('SIGTERM while it waits stops both with exit 0, and the loops ending first stop the updater', async () => {
    const { EventEmitter } = await import('node:events')
    const wait = (signal: AbortSignal) => new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }))
    const updater = async (_s: Slots, signal: AbortSignal) => (await wait(signal), null)
    const stop = new AbortController()
    const proc = new EventEmitter()
    stopOnSignals(stop, proc)
    setTimeout(() => proc.emit('SIGTERM'), 5)
    expect(await withAutoUpdate({ slots: new Slots(1), stop, log, updater, work: async (_s, signal) => (await wait(signal), 0) })).toBe(0)
    expect(await withAutoUpdate({ slots: new Slots(1), stop: new AbortController(), log, updater, work: async () => 1 })).toBe(1)
    // An updater that breaks leaves the runner working.
    expect(await withAutoUpdate({ slots: new Slots(1), stop: new AbortController(), log, updater: async () => Promise.reject(new Error('boom')), work: async () => 0 })).toBe(0)
    expect(lines.at(-1)).toContain('auto-update: stopped: boom')
  })

  it('runs core still holds are not given up when they are found during an install', async () => {
    const slots = new Slots(1)
    await slots.hold()
    const stop = new AbortController()
    const myRuns = vi.fn(async () => ({ runs: [] }))
    let polls = 0
    const core = { myRuns, listAvailableTasks: async () => ({ tasks: [] }) }
    await startLoop({
      cfg: cfg(tmp.dir),
      core: core as never,
      executor: fakeExecutor(),
      log,
      slots,
      signal: stop.signal,
      sleep: async () => {
        if (++polls === 1) slots.release()
        if (polls === 3) stop.abort()
      },
    })
    // Asked again once the slots were free, then no more.
    expect(myRuns).toHaveBeenCalledTimes(2)
  })

  it('an infra runner\u2019s round counts as running, and none starts while an update is installed', async () => {
    const slots = new Slots(1)
    const stop = new AbortController()
    let rounds = 0
    let polls = 0
    const core = {
      infraListSources: async () => {
        rounds++
        expect(slots.busy).toBe(1)
        return { sources: [] }
      },
    }
    let clock = 0
    await infraLoop({
      cfg: cfg(tmp.dir),
      core: core as never,
      collectors: {} as never,
      log,
      signal: stop.signal,
      slots,
      now: () => (clock += HOUR),
      sleep: async () => {
        polls++
        expect(slots.busy).toBe(0)
        if (polls === 1) await slots.hold()
        else stop.abort()
      },
    })
    expect(polls).toBe(2)
    expect(rounds).toBe(1)
  })

  it('installProblem names what stands in the way', () => {
    expect(installProblem({ env: {}, home: tmp.dir, script: script() })).toBeNull()
  })
})
