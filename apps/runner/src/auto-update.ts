import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir, hostname } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { olderVersion } from '@yoda/shared'
import type { Fetch } from './api.js'
import { ConfigError, readConfigFile, resolveConfig, updateConfigFile, type RunnerConfig } from './config.js'
import { scrub } from './git.js'
import type { Slots } from './loop.js'
import { sleepFor, type Sleep } from './net.js'
import { installedServicePath, LAUNCHD_LABEL, SERVICE_NAME } from './service.js'
import { findLatest, installDir, isInstalledRunner, runUpgrade, storedBaseUrl, type UpgradeDeps } from './upgrade.js'
import { RUNNER_VERSION } from './version.js'

/**
 * 1.117.16: the background service keeps itself up to date. Every few hours it asks for the latest release; when one is
 * newer it waits until nothing runs, holds every task slot, and runs the same verified upgrade as `yoda-runner upgrade`.
 *
 * The installer never restarts the service here: `systemctl restart` (which stops the whole control group) and
 * `launchctl kickstart -k` would kill the installer they were called from. With `--unattended` it only replaces the
 * runner (each file in one rename), and once it is done the service exits with `EXIT_RESTART`. The service manager
 * starts it again after a failure exit, now with the new file. That needs no change to units installed earlier.
 */

/** The exit code after an update: systemd (Restart=on-failure) and launchd (KeepAlive) start the service again. */
export const EXIT_RESTART = 75
export const AUTO_UPDATE_USAGE = 'usage: yoda-runner auto-update [status|on|off]'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const INSTALL_TIMEOUT_MS = 20 * MINUTE

export type AutoUpdateSettings = { on: boolean; hours: number; why: string }

/** `YODA_RUNNER_AUTO_UPDATE`: 1/true/yes/on or 0/false/no/off; anything else does not count. */
export function autoUpdateEnv(env: NodeJS.ProcessEnv): boolean | null {
  const v = (env.YODA_RUNNER_AUTO_UPDATE ?? '').trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(v)) return true
  if (['0', 'false', 'no', 'off'].includes(v)) return false
  return null
}

export function autoUpdateSettings(env: NodeJS.ProcessEnv, cfg: Pick<RunnerConfig, 'autoUpdate' | 'autoUpdateHours'>): AutoUpdateSettings {
  const fromEnv = autoUpdateEnv(env)
  return { on: fromEnv ?? cfg.autoUpdate, hours: cfg.autoUpdateHours, why: fromEnv === null ? '"autoUpdate" in the config' : 'YODA_RUNNER_AUTO_UPDATE' }
}

/** A number in [0, 1) that stays the same for this runner, so runners spread their checks. */
export const spread = (name: string): number => createHash('sha256').update(name).digest().readUInt32BE(0) / 2 ** 32
/** The first check: 3 to 15 minutes after the start. */
export const firstCheckMs = (s: number): number => Math.round((3 + 12 * s) * MINUTE)
/** The next checks: the interval, up to 10% shorter or longer. */
export const intervalMs = (hours: number, s: number): number => Math.round(hours * HOUR * (0.9 + 0.2 * s))

// --- where it can work ---------------------------------------------------------------------------------------------

export type PlaceDeps = {
  env: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  home?: string
  /** The running runner file (default: process.argv[1]). */
  script?: string
  pid?: number
  ppid?: number
  /** This process's control groups (Linux). */
  cgroup?: () => string
  /** `systemctl --user show` of the service's restart settings (Linux). */
  restartPolicy?: () => string
}

/** Why this installation cannot update itself, or null. */
export function installProblem(d: PlaceDeps): string | null {
  if (!isInstalledRunner(d.script ?? process.argv[1] ?? '', d.home ?? homedir())) return 'this runner was not installed by install-runner.sh (update the image or the checkout instead)'
  const test = ['YODA_RELEASE_PUBKEY', 'YODA_RELEASE_BASE_URL'].filter((k) => d.env[k])
  return test.length ? `${test.join(' and ')} in the environment (a test setting)` : null
}

const readCgroup = () => readFileSync('/proc/self/cgroup', 'utf8')
const showRestart = () => spawnSync('systemctl', ['--user', 'show', SERVICE_NAME, '-p', 'Restart', '-p', 'RestartPreventExitStatus'], { encoding: 'utf8', timeout: 10_000 }).stdout ?? ''

/** Why this process cannot update itself, or null: it must be the installed service, which is started again after exit 75. */
export function processProblem(d: PlaceDeps): string | null {
  const install = installProblem(d)
  if (install) return install
  const outside = 'it does not run as the background service (yoda-runner service install)'
  const platform = d.platform ?? process.platform
  if (platform === 'darwin') return d.env.XPC_SERVICE_NAME === LAUNCHD_LABEL && (d.ppid ?? process.ppid) === 1 ? null : outside
  if (platform !== 'linux') return outside
  try {
    if (!new RegExp(`/${SERVICE_NAME}\\.service$`, 'm').test((d.cgroup ?? readCgroup)())) return outside
    const policy = (d.restartPolicy ?? showRestart)()
    // A drop-in may have changed what install wrote: without a restart, updating would stop the runner for good.
    if (!/^Restart=(on-failure|always)$/m.test(policy) || new RegExp(`^RestartPreventExitStatus=.*\\b${EXIT_RESTART}\\b`, 'm').test(policy)) return `systemd would not start the service again after exit ${EXIT_RESTART} (its Restart settings)`
  } catch {
    return outside
  }
  return null
}

// --- the last check, for doctor and the TUI ------------------------------------------------------------------------

export type AutoUpdateState = { checkedAt: string; nextAt: string; result: string }
export const statePath = (home: string) => join(installDir(home), 'auto-update.json')

export function readState(home: string): AutoUpdateState | null {
  try {
    const s = JSON.parse(readFileSync(statePath(home), 'utf8')) as Partial<AutoUpdateState>
    return [s.checkedAt, s.nextAt, s.result].every((v) => typeof v === 'string') ? (s as AutoUpdateState) : null
  } catch {
    return null
  }
}

export function writeState(home: string, state: AutoUpdateState): void {
  const path = statePath(home)
  writeFileSync(`${path}.new`, `${JSON.stringify(state)}\n`, { mode: 0o600 })
  renameSync(`${path}.new`, path)
}

/** One line: on or off, how often, and the last check. */
export function autoUpdateStatus(d: PlaceDeps, cfg: Pick<RunnerConfig, 'autoUpdate' | 'autoUpdateHours'>): string {
  const home = d.home ?? homedir()
  const s = autoUpdateSettings(d.env, cfg)
  if (!s.on) return `off (${s.why}); update with yoda-runner upgrade`
  const problem = installProblem(d) ?? (installedServicePath(d.platform ?? process.platform, home) === null ? 'no background service is installed (yoda-runner service install)' : null)
  if (problem) return `not used: ${problem}`
  const last = readState(home)
  const at = (iso: string) => iso.slice(0, 16).replace('T', ' ')
  return `on, about every ${s.hours} h; ${last ? `last check ${at(last.checkedAt)} UTC: ${last.result}` : 'not checked yet'}`
}

// --- the loop --------------------------------------------------------------------------------------------------------

export type InstallResult = { ok: true } | { ok: false; error: string }
export type AutoUpdateDeps = {
  current: string
  /** Read again at each check, so a change needs no restart. */
  settings: () => AutoUpdateSettings
  slots: Slots
  /** What this runner is called, for its place in the interval. */
  name: string
  latest: () => Promise<string>
  install: (version: string, signal: AbortSignal) => Promise<InstallResult>
  log: (line: string) => void
  signal: AbortSignal
  save?: (state: AutoUpdateState) => void
  sleep?: Sleep
  now?: () => number
}

const message = (err: unknown) => scrub(err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').slice(0, 300)

/**
 * Checks and updates until `signal` aborts (null), or until a new version is installed: its number, with every slot still
 * held, for the caller to restart. A failure is logged and tried again at the next check.
 */
export async function autoUpdateLoop(d: AutoUpdateDeps): Promise<string | null> {
  const sleep = d.sleep ?? sleepFor
  const now = d.now ?? Date.now
  const place = spread(d.name)
  const log = (l: string) => d.log(`yoda-runner: auto-update: ${l}`)
  let quiet = false
  let wait = firstCheckMs(place)
  for (;;) {
    await sleep(wait, d.signal)
    if (d.signal.aborted) return null
    const { on, hours } = d.settings()
    wait = intervalMs(hours, place)
    if (!on) continue
    const retry = `next try in about ${hours} h`
    const checked = now()
    const save = (result: string) => {
      try {
        d.save?.({ checkedAt: new Date(checked).toISOString(), nextAt: new Date(now() + wait).toISOString(), result })
      } catch {
        // Only shown by doctor.
      }
    }
    let version: string
    try {
      version = await d.latest()
    } catch (err) {
      if (d.signal.aborted) return null
      log(`the check failed: ${message(err)}; ${retry}`)
      save(`failed: ${message(err)}`)
      continue
    }
    if (version.includes('-') || !olderVersion(d.current, version)) {
      if (!quiet) log(`${d.current} is up to date (latest release: ${version})`)
      quiet = true
      save(`up to date (latest release: ${version})`)
      continue
    }
    if (d.slots.busy > 0) {
      log(`version ${version} is available; waiting for the running work to finish (${d.slots.busy})`)
      save(`version ${version} is available, waiting for the running work to finish`)
    }
    if (!(await d.slots.hold(d.signal))) return null
    // The wait may have been long: it may have been turned off meanwhile.
    if (!d.settings().on) {
      d.slots.release()
      continue
    }
    log(`installing version ${version} (this is ${d.current}); no new task starts meanwhile`)
    const r = await d.install(version, d.signal).catch((err: unknown): InstallResult => ({ ok: false, error: message(err) }))
    if (r.ok) {
      save(`updated from ${d.current} to ${version}`)
      log(`version ${version} is installed; restarting the service (exit ${EXIT_RESTART}; the service manager starts it again within about 30 s)`)
      return version
    }
    d.slots.release()
    if (d.signal.aborted) return null
    log(`version ${version} was not installed: ${message(r.error)}; still running ${d.current}, ${retry}`)
    save(`version ${version} was not installed: ${message(r.error)}`)
  }
}

/** Runs install-runner.sh in its own process group, without a terminal; a stop or the time limit ends the whole group. */
export function spawnInstaller(signal: AbortSignal, onOutput: (text: string) => void, timeoutMs = INSTALL_TIMEOUT_MS): NonNullable<UpgradeDeps['runInstaller']> {
  return (script, args, env) =>
    new Promise((resolve) => {
      if (signal.aborted) return resolve(130)
      const child = spawn('sh', [script, ...args], { stdio: ['ignore', 'pipe', 'pipe'], env, detached: true })
      const kill = (sig: NodeJS.Signals) => {
        try {
          if (child.pid) process.kill(-child.pid, sig)
        } catch {
          // Already gone.
        }
      }
      let hard: NodeJS.Timeout | undefined
      const stop = () => {
        kill('SIGTERM')
        hard ??= setTimeout(() => kill('SIGKILL'), 5_000)
      }
      const timer = setTimeout(() => {
        onOutput(`\nit took longer than ${Math.round(timeoutMs / MINUTE)} minutes\n`)
        stop()
      }, timeoutMs)
      signal.addEventListener('abort', stop, { once: true })
      const done = (code: number) => {
        clearTimeout(timer)
        clearTimeout(hard)
        signal.removeEventListener('abort', stop)
        resolve(code)
      }
      child.stdout.setEncoding('utf8').on('data', onOutput)
      child.stderr.setEncoding('utf8').on('data', onOutput)
      child.on('error', () => done(127))
      child.on('close', (code) => done(code ?? 1))
    })
}

export type InstallDeps = Pick<UpgradeDeps, 'env' | 'fetch' | 'current' | 'script' | 'home' | 'runInstaller'> & { allowTestHooks?: boolean }

/** The verified upgrade (upgrade.ts) to `version`, its output kept to say what went wrong. */
export async function installVersion(version: string, signal: AbortSignal, d: InstallDeps): Promise<InstallResult> {
  const said: string[] = []
  let output = ''
  // The service's own Node.js first: the installer checks the new runner with the Node.js that will run it.
  const env = { ...d.env, PATH: [dirname(process.execPath), d.env.PATH].filter(Boolean).join(delimiter) }
  const code = await runUpgrade(
    { version, unattended: true, allowTestHooks: d.allowTestHooks },
    {
      env,
      say: (l) => void said.push(l),
      fetch: d.fetch,
      current: d.current,
      script: d.script,
      home: d.home,
      runInstaller: d.runInstaller ?? spawnInstaller(signal, (t) => (output = (output + t).slice(-8000))),
    },
  )
  if (code === 0) return { ok: true }
  const last = output.split('\n').map((l) => l.trim()).filter(Boolean).at(-1)
  return { ok: false, error: (last ? `install-runner.sh (exit ${code}): ${last.replace(/^install-runner: /, '')}` : (said.at(-1) ?? `exit ${code}`)).replace(/^yoda-runner: /, '') }
}

/** The updater of `yoda-runner start`, or null (said once) where it cannot work. */
export function serviceUpdater(o: { env: NodeJS.ProcessEnv; instances: RunnerConfig[]; log: (l: string) => void; fetch?: Fetch; place?: PlaceDeps }): ((slots: Slots, signal: AbortSignal) => Promise<string | null>) | null {
  const place = { ...o.place, env: o.env }
  let settings = autoUpdateSettings(o.env, o.instances[0]!)
  const problem = processProblem(place)
  if (problem) {
    o.log(`yoda-runner: auto-update: not used: ${problem}`)
    return null
  }
  o.log(`yoda-runner: auto-update: ${settings.on ? `on, about every ${settings.hours} h, when nothing runs (yoda-runner auto-update off)` : `off (${settings.why})`}`)
  const home = place.home ?? homedir()
  return (slots, signal) =>
    autoUpdateLoop({
      current: RUNNER_VERSION,
      settings: () => {
        try {
          const cfg = resolveConfig(o.env).instances[0]
          if (cfg) settings = autoUpdateSettings(o.env, cfg)
        } catch {
          // A config being edited: the last good settings stand.
        }
        return settings
      },
      slots,
      name: [hostname(), home, ...o.instances.map((i) => `${i.name} ${i.coreUrl}`)].join('\n'),
      latest: () => findLatest(o.fetch ?? fetch, storedBaseUrl(home)),
      install: (version, stop) => installVersion(version, stop, { env: o.env, fetch: o.fetch, current: RUNNER_VERSION, script: place.script, home }),
      log: o.log,
      signal,
      save: (s) => writeState(home, s),
    })
}

/**
 * Runs `work` (the poll loops) with the updater beside it. An installed update stops the loops, which have nothing running,
 * and returns `EXIT_RESTART`; when the loops end first, the updater and its installer are stopped before this returns.
 */
export async function withAutoUpdate(o: {
  slots: Slots
  stop: AbortController
  updater: ReturnType<typeof serviceUpdater>
  work: (slots: Slots, signal: AbortSignal) => Promise<number>
  log: (l: string) => void
}): Promise<number> {
  const ended = new AbortController()
  const update = o.updater
    ? o.updater(o.slots, AbortSignal.any([o.stop.signal, ended.signal])).then(
        (v) => {
          if (v) o.stop.abort()
          return v
        },
        (err: unknown) => {
          o.slots.release()
          o.log(`yoda-runner: auto-update: stopped: ${message(err)}`)
          return null
        },
      )
    : Promise.resolve(null)
  let code: number
  try {
    code = await o.work(o.slots, o.stop.signal)
  } finally {
    ended.abort()
    await update
  }
  return (await update) ? EXIT_RESTART : code
}

/** `yoda-runner auto-update [status|on|off]`: returns the exit code. */
export function runAutoUpdateCommand(args: string[], d: PlaceDeps & { out: (l: string) => void; say: (l: string) => void }): number {
  const [action = 'status', ...extra] = args
  if (extra.length || !['status', 'on', 'off'].includes(action)) {
    d.say(AUTO_UPDATE_USAGE)
    return 1
  }
  const configured = () => {
    const cfg = resolveConfig(d.env, readConfigFile(d.env)).instances[0]
    if (!cfg) throw new ConfigError('no Yoda instance configured: run yoda-runner setup first')
    return cfg
  }
  try {
    configured()
    if (action !== 'status') {
      updateConfigFile(d.env, (file, path) => {
        file.autoUpdate = action === 'on'
        resolveConfig(d.env, { path, exists: true, legacy: false, file })
      })
      d.say(`yoda-runner: auto-update turned ${action}; a running service reads it before its next check, no restart needed`)
      if (autoUpdateEnv(d.env) !== null) d.say('yoda-runner: YODA_RUNNER_AUTO_UPDATE is set here and overrides the config')
    }
    d.out(`auto-update: ${autoUpdateStatus(d, configured())}`)
    return 0
  } catch (err) {
    if (!(err instanceof ConfigError)) throw err
    d.say(`yoda-runner: ${err.message}`)
    return 1
  }
}
