import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { olderVersion, type InfraUpdateResult } from '@yoda/shared'
import { z } from 'zod'
import type { Fetch } from './api.js'
import {
  INFRA_SERVICE,
  INFRA_UPDATE_SERVICE,
  INFRA_UPDATE_TIMER,
  readUpdateConfig,
  readUpdateState,
  updateConfigPath,
  updateStatePath,
  type InfraUpdateConfig,
  type InfraUpdateState,
} from './infra-place.js'
import { download, findLatest, LATEST_URL, RELEASE_PUBKEY, releaseBase, UntrustedRelease, UpgradeError, verifiedRelease, VERSION_RE } from './upgrade.js'

/**
 * 1.124.0: the automatic update of the infra runner (`yoda-runner infra-update …`), run by root: from the timer
 * install-runner.sh writes (yoda-runner-infra-update.timer), or by a person (`sudo yoda-runner-infra update`).
 *
 * The infra user holds the sealing key, so it must not be able to replace its own program or decide what root installs.
 * Root therefore reads nothing that user can write: no file of its home, no environment, no log. What decides an update
 * is this root-owned program (with the release key in it), `update.json` beside it (written by the installer), and
 * the signed release. The service is known only through systemd and exit codes:
 *
 * - "is it idle?" root sends the service SIGUSR2; it finishes its job, takes no other, and ends (infra-drain.ts). The process
 *   being gone is the answer. A service that never ends delays the update, up to `IDLE_LIMIT_MS` for each check.
 * - "does the new version work?" the process stays up, and `infra-contact`, run as the infra user, exits 0: that process
 *   reached Yoda. A false "no" brings the previous version back, never another one; a false "yes" keeps the new one.
 *
 * One file is replaced by one rename (and Node.js's binary by another when the release needs a newer one), and a journal
 * tells the next run to put the previous files back if this one is cut off between them. Every file is on the disk (fsync)
 * before the rename that puts it in place, so a power cut leaves the old one or the new one, never an empty one; if
 * the program does not start all the same, update-recover.sh (install-runner.sh) puts the previous one back first.
 *
 * Two trade-offs: Yoda can hold updates up (it gives the turns), and the infra user can lie about contact (a good release is
 * then rolled back). Neither can choose what is installed, and both show in this updater's own log and state.
 */

const MINUTE = 60_000
/** The longest one run waits for the service to be idle (an upgrade of a server may take long). */
export const IDLE_LIMIT_MS = 3 * 60 * MINUTE
/** The service has this long to come up and reach Yoda, and must then stay up for `STEADY_MS`. */
export const HEALTH_LIMIT_MS = 4 * MINUTE
export const STEADY_MS = 15_000
/** A version that did not come up is not tried again by the timer for this long. */
export const BAD_VERSION_MS = 24 * 60 * MINUTE
const SIGNAL_AGAIN_MS = 10 * MINUTE
/** An installer run by a person waits this long for the running job, and this long for a service that says nothing. */
export const PERSON_LIMIT_MS = 60 * MINUTE
export const SILENT_MS = 2 * MINUTE

export const INFRA_UPDATE_USAGE = 'usage: sudo yoda-runner-infra update | sudo yoda-runner-infra auto-update [status|on|off]'

export type Exec = (cmd: string, args: string[], opts?: { user?: InfraUpdateConfig; timeoutMs?: number }) => { status: number; stdout: string }

/** What the service is, as systemd says it. */
type Unit = { active: string; pid: number }

export type InfraUpdateDeps = {
  /** Where the runner is installed: this program's own folder. */
  dir: string
  current: string
  env: NodeJS.ProcessEnv
  say: (line: string) => void
  exec?: Exec
  fetch?: Fetch
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  /** This process's user (0), and the machine's processor, as Node.js names them. */
  uid?: number
  arch?: string
}

/** An environment nothing of the caller's is in. */
const CLEAN_ENV = { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LC_ALL: 'C' }

const defaultExec: Exec = (cmd, args, opts = {}) => {
  let as = {}
  if (opts.user) {
    const id = (flag: string) => Number(spawnSync('id', [flag, opts.user!.user], { env: CLEAN_ENV, encoding: 'utf8' }).stdout)
    const [uid, gid] = [id('-u'), id('-g')]
    // Never as root: this runs what the infra user may have a hand in.
    if (!Number.isInteger(uid) || !Number.isInteger(gid) || uid <= 0 || gid <= 0) return { status: 127, stdout: '' }
    as = { uid, gid }
  }
  const env = opts.user ? { ...CLEAN_ENV, HOME: opts.user.home, YODA_RUNNER_INFRA: '1' } : CLEAN_ENV
  const r = spawnSync(cmd, args, { encoding: 'utf8', cwd: '/', env, timeout: opts.timeoutMs ?? 90_000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1024 * 1024, killSignal: 'SIGKILL', ...as })
  return { status: r.error ? 127 : (r.status ?? 1), stdout: r.stdout ?? '' }
}

/** Refuses a path another user could change: each part of it must be root's, writable by root only, and no symlink. */
export function assertRootOnly(path: string, uid = 0): void {
  const parts = path.split(sep).filter(Boolean)
  for (let i = parts.length; i >= 0; i--) {
    const p = sep + parts.slice(0, i).join(sep)
    const st = lstatSync(p)
    if (st.isSymbolicLink()) throw new UpgradeError(`${p} is a symlink: refusing to update`)
    if (st.uid !== 0 && st.uid !== uid) throw new UpgradeError(`${p} belongs to uid ${st.uid}, not root: refusing to update`)
    // A sticky folder (/tmp, in tests) lets nobody rename another user's entries.
    if (st.mode & 0o022 && !(st.mode & 0o1000)) throw new UpgradeError(`${p} can be written by others than root: refusing to update`)
  }
}

/** The settings that decide what is installed, when they come from the environment (never taken from there). */
const TEST_SETTINGS = ['YODA_RELEASE_PUBKEY', 'YODA_RELEASE_BASE_URL', 'YODA_LATEST_URL', 'YODA_NODE_DIST', 'YODA_INFRA_ROOT', 'YODA_VERSION', 'NODE_OPTIONS']

const Journal = z.object({ from: z.string(), to: z.string(), node: z.boolean() })
type Journal = z.infer<typeof Journal>

/** Waits until what was written to `path` (a file, or a folder's names) is on the disk. */
function flush(path: string) {
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}
/** `to` becomes `from`, which is on the disk by then, and so is the new name when this returns. */
function replace(from: string, to: string) {
  flush(from)
  renameSync(from, to)
  flush(dirname(to))
}

/** Ends a run with what to record. */
class Outcome extends Error {
  constructor(
    readonly result: InfraUpdateResult,
    readonly detail: string,
    readonly bad?: string,
  ) {
    super(detail)
  }
}

const oneLine = (err: unknown) => (err instanceof Error ? err.message : String(err)).replace(/[\s\p{Cc}]+/gu, ' ').slice(0, 300)

export class InfraUpdater {
  private readonly exec: Exec
  private readonly f: Fetch
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly mjs: string
  private readonly node: string
  private readonly nodeMark: string
  private readonly stage: string
  private readonly staged: string
  private readonly journal: string
  private readonly request: string
  private latest: string | null = null

  constructor(private readonly d: InfraUpdateDeps) {
    this.exec = d.exec ?? defaultExec
    this.f = d.fetch ?? fetch
    this.now = d.now ?? Date.now
    this.sleep = d.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
    this.mjs = join(d.dir, 'yoda-runner.mjs')
    this.node = join(d.dir, 'node', 'bin', 'node')
    this.nodeMark = join(d.dir, 'node', '.yoda-node')
    this.stage = join(d.dir, 'update')
    this.staged = join(this.stage, 'yoda-runner.mjs')
    this.journal = join(d.dir, 'update-journal.json')
    this.request = join(d.dir, 'update-now')
  }

  private log(line: string) {
    this.d.say(`yoda-runner-infra update: ${line}`)
  }
  private save(result: InfraUpdateResult, detail: string, bad?: InfraUpdateState['bad']) {
    const state: InfraUpdateState = { checkedAt: new Date(this.now()).toISOString(), latest: this.latest, result, detail, ...(bad ? { bad } : {}) }
    this.write(updateStatePath(this.d.dir), JSON.stringify(state))
  }
  private write(path: string, text: string) {
    rmSync(`${path}.new`, { force: true })
    writeFileSync(`${path}.new`, `${text}\n`, { mode: 0o644, flag: 'wx' })
    chmodSync(`${path}.new`, 0o644)
    replace(`${path}.new`, path)
  }

  // --- systemd ---------------------------------------------------------------------------------------------------------
  private unit(): Unit {
    const r = this.exec('systemctl', ['show', INFRA_SERVICE, '-p', 'ActiveState', '-p', 'MainPID'])
    const active = /^ActiveState=(.*)$/m.exec(r.stdout)?.[1]
    const pid = Number(/^MainPID=(\d+)$/m.exec(r.stdout)?.[1])
    if (r.status !== 0 || !active || !Number.isInteger(pid)) throw new UpgradeError('systemd does not say how yoda-runner-infra is')
    return { active, pid }
  }
  private systemctl(...args: string[]) {
    if (this.exec('systemctl', args).status !== 0) throw new UpgradeError(`systemctl ${args.join(' ')} failed`)
  }
  private timerOn = () => this.exec('systemctl', ['is-enabled', '--quiet', INFRA_UPDATE_TIMER]).status === 0
  /** Whether that process of the service is `version` and has reached Yoda; the infra user's word, as an exit code. */
  private inContact(cfg: InfraUpdateConfig, pid: number, version: string): boolean {
    return this.exec(this.node, [this.mjs, 'infra-contact', String(pid), version], { user: cfg, timeoutMs: 20_000 }).status === 0
  }

  /**
   * Waits until the service is idle and has ended: SIGUSR2 asks it to finish its job, take no other, and exit (it exits
   * with a failure code, so systemd would start it again after 30 s if this updater were gone). Only a process known to be
   * this version and in contact with Yoda is asked: an older one would not know the signal and be cut off by it.
   */
  private async drain(cfg: InfraUpdateConfig, version: string, limitMs: number, wanted = () => true, silentMs = limitMs): Promise<'idle' | 'busy' | 'unwanted' | 'stopped' | 'silent'> {
    const began = this.now()
    const until = began + limitMs
    let asked = { pid: 0, at: 0 }
    for (;;) {
      if (!wanted()) return 'unwanted'
      const { active, pid } = this.unit()
      // Ended by the signal it waits for its restart; inactive, a person stopped it meanwhile.
      if (pid === 0) return active === 'inactive' ? 'stopped' : 'idle'
      if (this.now() >= until) return 'busy'
      if (asked.pid === 0 && this.now() - began >= silentMs) return 'silent'
      if (pid !== asked.pid || this.now() - asked.at >= SIGNAL_AGAIN_MS) {
        if (this.inContact(cfg, pid, version)) {
          this.exec('systemctl', ['kill', '--kill-who=main', '--signal=SIGUSR2', INFRA_SERVICE])
          asked = { pid, at: this.now() }
        }
      }
      await this.sleep(asked.pid === pid ? 1000 : 10_000)
    }
  }

  /** Whether the started service stays up as one process that reaches Yoda. */
  private async healthy(cfg: InfraUpdateConfig, version: string): Promise<boolean> {
    const until = this.now() + HEALTH_LIMIT_MS
    let good = { pid: 0, since: 0 }
    while (this.now() < until) {
      const u = this.unit()
      // Ended for good (systemd starts it again after a crash, not after a refusal to run): no need to wait.
      if (u.pid === 0 && (u.active === 'failed' || u.active === 'inactive')) return false
      if (u.active === 'active' && u.pid > 0 && (u.pid === good.pid || this.inContact(cfg, u.pid, version))) {
        if (u.pid !== good.pid) good = { pid: u.pid, since: this.now() }
        if (this.now() - good.since >= STEADY_MS) return this.inContact(cfg, u.pid, version)
      } else good = { pid: 0, since: 0 }
      await this.sleep(2000)
    }
    return false
  }

  // --- files -----------------------------------------------------------------------------------------------------------
  /** A second name for `path`, so the original can be replaced by one rename and still be put back. */
  private keep(path: string) {
    rmSync(`${path}.previous`, { force: true })
    linkSync(path, `${path}.previous`)
    flush(dirname(path))
  }
  /** Nothing to put back: no previous file, or it is the one in place (kept, and cut off before the swap). */
  private filesBack(): boolean {
    return [this.mjs, this.node, this.nodeMark].every((p) => !existsSync(`${p}.previous`) || (existsSync(p) && statSync(p).ino === statSync(`${p}.previous`).ino))
  }
  private swapIn(nodeMark: string | null) {
    if (nodeMark !== null) {
      replace(`${this.node}.new`, this.node)
      this.write(this.nodeMark, nodeMark)
    }
    replace(this.staged, this.mjs)
  }
  private putBack() {
    // There was no note of which Node.js this is: the new one's must not stay with the old binary.
    if (existsSync(`${this.node}.previous`) && !existsSync(`${this.nodeMark}.previous`)) rmSync(this.nodeMark, { force: true })
    for (const p of [this.mjs, this.node, this.nodeMark]) if (existsSync(`${p}.previous`)) replace(`${p}.previous`, p)
  }
  private clean() {
    // The journal first: without it, a leftover is only a leftover.
    if (existsSync(this.journal)) {
      rmSync(this.journal)
      flush(this.d.dir)
    }
    rmSync(this.stage, { recursive: true, force: true })
    for (const p of [this.mjs, this.node, this.nodeMark]) for (const s of ['.new', '.previous']) rmSync(`${p}${s}`, { force: true })
  }

  /** The version of the program in place, as the infra user runs it. */
  private versionInPlace(cfg: InfraUpdateConfig): string {
    return this.exec(this.node, [this.mjs, 'version'], { user: cfg, timeoutMs: 30_000 }).stdout.trim()
  }

  /**
   * Brings the previous version back; false when it does not reach Yoda. Whatever runs and did reach Yoda, the new version or
   * the previous one again, may have a job: it is let finish first, and while it does not end nothing is stopped or changed
   * (the journal stays, so the next check goes on from here).
   */
  private async rollBack(cfg: InfraUpdateConfig, j: Journal): Promise<boolean> {
    const { pid } = this.unit()
    const runs = [j.to, j.from].find((v) => v && pid > 0 && this.inContact(cfg, pid, v))
    if (runs && (await this.drain(cfg, runs, IDLE_LIMIT_MS)) === 'busy') {
      throw new Outcome('busy', `the update to ${j.to || 'a new version'} was not finished; the previous version is put back once ${runs} is free: in ${IDLE_LIMIT_MS / MINUTE / 60} h it was not (a long job?). It is tried again at the next check`)
    }
    this.systemctl('stop', INFRA_SERVICE)
    this.putBack()
    this.exec('systemctl', ['reset-failed', INFRA_SERVICE])
    this.exec('systemctl', ['start', INFRA_SERVICE])
    const ok = await this.healthy(cfg, j.from || this.versionInPlace(cfg))
    this.clean()
    return ok
  }

  /** An update that was cut off (a reboot, a kill) between two files or before the check: the previous version again. */
  private async recover(cfg: InfraUpdateConfig): Promise<void> {
    if (!existsSync(this.journal)) return
    let j: Journal = { from: '', to: '', node: false }
    try {
      j = Journal.parse(JSON.parse(readFileSync(this.journal, 'utf8')))
    } catch {
      // Cut off while it was written (it is flushed before the swap, so this should not be): the files say enough.
      this.log('the journal of an update that was cut off does not read')
    }
    const { current } = this.d
    if (this.filesBack()) {
      // The swap did not begin, or the previous version is back already: nothing to stop, only the service to look at.
      if (this.unit().pid === 0) {
        this.exec('systemctl', ['reset-failed', INFRA_SERVICE])
        this.exec('systemctl', ['start', INFRA_SERVICE])
      }
      const ok = await this.healthy(cfg, current)
      this.clean()
      throw new Outcome(ok ? 'rolled_back' : 'broken', `an update was cut off (a restart?); ${ok ? `${current} is in place and works` : `${current} is in place but does not reach Yoda: sudo journalctl -u yoda-runner-infra`}`)
    }
    if (current === j.to && (await this.healthy(cfg, j.to))) {
      this.clean()
      throw new Outcome('updated', `updated from ${j.from} to ${j.to}`)
    }
    // Without a readable journal the running program is taken for the new one.
    if (!j.to) j = { ...j, to: current }
    const from = j.from || 'the previous version'
    this.log(`the update from ${from} to ${j.to} was cut off: putting ${from} back`)
    const ok = await this.rollBack(cfg, j)
    throw new Outcome(ok ? 'rolled_back' : 'broken', `the update to ${j.to} was cut off (a restart?); ${ok ? `${from} is back and works` : `${from} is back but does not reach Yoda: sudo journalctl -u yoda-runner-infra`}`)
  }

  /** The Node.js the release was made for, when it is not the one here: its pinned checksum is in the signed installer. */
  private async stageNode(cfg: InfraUpdateConfig, installer: string): Promise<string | null> {
    const arch = { x64: 'x64', arm64: 'arm64' }[this.d.arch ?? process.arch]
    const version = /^NODE_VERSION='(\d+\.\d+\.\d+)'$/m.exec(installer)?.[1]
    if (!arch || !version) throw new UpgradeError('the release does not say which Node.js it needs')
    const name = `node-v${version}-linux-${arch}`
    if (existsSync(this.nodeMark) && readFileSync(this.nodeMark, 'utf8').trim() === name) return null
    const dist = cfg.test?.nodeDist
    const base = `${dist ?? 'https://nodejs.org/dist'}/v${version}/`
    // A test machine's own Node.js download has its checksum beside it.
    const want = dist
      ? (await download(this.f, `${base}SHASUMS256.txt`)).toString('utf8').split('\n').map((l) => l.trim().split(/\s+/)).find(([, n]) => n === `${name}.tar.gz`)?.[0]
      : new RegExp(`^NODE_SHA256_${arch.toUpperCase()}='([0-9a-f]{64})'$`, 'm').exec(installer)?.[1]
    if (!want) throw new UpgradeError(`the release names no checksum for ${name}`)
    const tar = await download(this.f, `${base}${name}.tar.gz`, { timeoutMs: 15 * MINUTE })
    if (createHash('sha256').update(tar).digest('hex') !== want) throw new UntrustedRelease(`checksum mismatch for ${name}.tar.gz: nothing was changed`)
    writeFileSync(join(this.stage, 'node.tar.gz'), tar, { mode: 0o600 })
    // Only the binary: the infra runner uses nothing else of Node.js.
    if (this.exec('tar', ['-xzf', join(this.stage, 'node.tar.gz'), '-C', this.stage, '--strip-components', '2', '--no-same-owner', `${name}/bin/node`], { timeoutMs: 5 * MINUTE }).status !== 0) throw new UpgradeError('could not unpack Node.js')
    const bin = join(this.stage, 'node')
    if (!lstatSync(bin).isFile()) throw new UpgradeError(`${name}.tar.gz holds no bin/node`)
    chmodSync(bin, 0o755)
    // Next to the one it replaces, so it is on the same file system and gets the same SELinux type.
    writeFileSync(`${this.node}.new`, readFileSync(bin), { mode: 0o755, flag: 'wx' })
    chmodSync(`${this.node}.new`, 0o755)
    return name
  }

  private async check(cfg: InfraUpdateConfig, byHand: boolean): Promise<Outcome> {
    await this.recover(cfg)
    const { current } = this.d
    const before = readUpdateState(this.d.dir)
    const baseUrl = cfg.baseUrl ?? ''
    try {
      this.latest = await findLatest(this.f, baseUrl, cfg.test?.latestUrl ?? LATEST_URL)
    } catch (err) {
      return new Outcome('check_failed', `could not look for a new release: ${oneLine(err)}`)
    }
    const to = this.latest
    if (to === current) return new Outcome('current', `${current} is the latest release`)
    if (!VERSION_RE.test(current)) return new Outcome('refused', `this is a build without a release number (${current}): install a release with install-runner.sh`)
    if (olderVersion(to, current)) return new Outcome('current', `the latest release (${to}) is older than this one (${current}): an update never goes back${baseUrl ? `; the mirror ${baseUrl} is behind` : ''}`)
    if (to.includes('-')) return new Outcome('current', `${to} is a pre-release: not installed by itself`)
    if (!byHand && before?.bad?.version === to && this.now() - Date.parse(before.bad.at) < BAD_VERSION_MS) {
      return new Outcome(before.result === 'failed' ? 'failed' : 'rolled_back', `${to} did not work here at ${before.bad.at.slice(0, 16).replace('T', ' ')} UTC and is tried again a day later (or now: sudo yoda-runner-infra update); still ${current}`)
    }
    const stopped = new Outcome('stopped', `${to} is available, but the service is stopped: it is not updated until someone starts it (sudo systemctl start yoda-runner-infra)`)
    if (this.unit().active === 'inactive') return stopped

    this.log(`version ${to} is available (this is ${current}): downloading and checking it`)
    this.clean()
    mkdirSync(this.stage)
    // The infra user runs the new program from here once, to see that it starts.
    chmodSync(this.stage, 0o755)
    const file = await verifiedRelease(this.f, releaseBase(baseUrl, to), to, cfg.test?.pubkey ?? RELEASE_PUBKEY)
    const installer = (await file('install-runner.sh')).toString('utf8')
    writeFileSync(this.staged, await file(`yoda-runner-${to}.mjs`), { mode: 0o644, flag: 'wx' })
    chmodSync(this.staged, 0o644)
    const nodeMark = await this.stageNode(cfg, installer)
    // As the infra user, never as root: the new program must start and say its version.
    const said = this.exec(nodeMark ? `${this.node}.new` : this.node, [this.staged, 'version'], { user: cfg, timeoutMs: 30_000 })
    if (said.status !== 0 || said.stdout.trim() !== to) return new Outcome('failed', `${to} does not start on this machine: nothing was replaced; still ${current}`, to)

    this.save('waiting', `${to} is ready; waiting until no job runs and no other runner of the site is updating`, before?.bad)
    this.log(`${to} is checked; waiting until no job runs and no other runner of the site is updating (a running job is never interrupted)`)
    const idle = await this.drain(cfg, current, IDLE_LIMIT_MS, () => byHand || this.timerOn())
    if (idle === 'stopped') return stopped
    if (idle === 'unwanted') return new Outcome('current', `${to} is available; auto-update was turned off meanwhile`)
    if (idle === 'busy') {
      return new Outcome('busy', `${to} was not installed: in ${IDLE_LIMIT_MS / MINUTE / 60} h the runner did not become free (a long job, another runner of the site updating, or no contact with Yoda). It is tried again at the next check; if this stays, look at sudo journalctl -u yoda-runner-infra`)
    }
    // The journal first: cut off from here on, the next check sees to it that the service runs.
    const j: Journal = { from: current, to, node: nodeMark !== null }
    this.write(this.journal, JSON.stringify(j))
    this.systemctl('stop', INFRA_SERVICE)
    this.keep(this.mjs)
    if (j.node) {
      this.keep(this.node)
      if (existsSync(this.nodeMark)) this.keep(this.nodeMark)
    }
    this.log(`installing ${to}`)
    let why = 'did not stay up and reach Yoda'
    try {
      this.swapIn(nodeMark)
      this.exec('systemctl', ['reset-failed', INFRA_SERVICE])
      this.exec('systemctl', ['start', INFRA_SERVICE])
      if (await this.healthy(cfg, to)) {
        this.clean()
        return new Outcome('updated', `updated from ${current} to ${to}`)
      }
    } catch (err) {
      why = oneLine(err)
    }
    this.log(`${to} ${why}: putting ${current} back`)
    const back = await this.rollBack(cfg, j)
    return new Outcome(
      back ? 'rolled_back' : 'broken',
      `${to} ${why}; ${back ? `${current} is back and works` : `${current} is back but does not reach Yoda either: sudo journalctl -u yoda-runner-infra`}`,
      to,
    )
  }

  /** One check, and the update when there is one. Returns the exit code of the service (0 unless a person must look). */
  async run(): Promise<number> {
    const { dir, env } = this.d
    const uid = this.d.uid ?? process.getuid?.() ?? -1
    if (uid !== 0 && !this.d.exec) {
      this.log('only root runs this: sudo yoda-runner-infra update')
      return 1
    }
    try {
      for (const p of [this.mjs, this.node, updateConfigPath(dir)]) assertRootOnly(p, uid)
    } catch (err) {
      // Nothing is written either: the folder is not root's alone.
      this.log(oneLine(err))
      return 1
    }
    const byHand = existsSync(this.request)
    rmSync(this.request, { force: true })
    let out: Outcome
    try {
      const set = TEST_SETTINGS.filter((k) => env[k])
      if (set.length) throw new Outcome('refused', `refusing ${set.join(', ')} from the environment: what root installs is never decided there`)
      const cfg = readUpdateConfig(dir)
      if (!cfg) throw new Outcome('refused', `${updateConfigPath(dir)} does not read: run install-runner.sh again`)
      out = await this.check(cfg, byHand)
    } catch (err) {
      out = err instanceof Outcome ? err : new Outcome(err instanceof UntrustedRelease ? 'refused' : 'failed', oneLine(err))
    }
    if (!existsSync(this.journal)) this.clean()
    const known = readUpdateState(dir)?.bad
    const bad = out.bad ? { version: out.bad, at: new Date(this.now()).toISOString() } : out.result === 'updated' ? undefined : known
    this.save(out.result, out.detail, bad)
    this.log(out.detail)
    return ['current', 'updated', 'waiting', 'stopped'].includes(out.result) ? 0 : 1
  }

  /**
   * `infra-update drain VERSION`, for install-runner.sh: the service, which runs VERSION, finishes its job, takes no other and
   * ends. 0: it has; 3: still busy after an hour (it ends by itself when the job does); 4: it cannot be asked.
   */
  async drained(version: string): Promise<number> {
    const cfg = readUpdateConfig(this.d.dir)
    if (!cfg || !VERSION_RE.test(version)) return 4
    this.log('waiting until no server operation runs, an hour at most (a running one is never interrupted)')
    const r = await this.drain(cfg, version, PERSON_LIMIT_MS, undefined, SILENT_MS)
    return r === 'busy' ? 3 : r === 'silent' ? 4 : 0
  }

  /** `sudo yoda-runner-infra update`: asks the update service to run now, and follows it until it is done. */
  async runNow(): Promise<number> {
    const { dir } = this.d
    if (!existsSync(updateConfigPath(dir))) {
      this.log('this install has no updater: run install-runner.sh again on this machine')
      return 1
    }
    const busy = () => /^ActiveState=(activating|active|deactivating)$/m.test(this.exec('systemctl', ['show', INFRA_UPDATE_SERVICE, '-p', 'ActiveState']).stdout)
    const began = this.now()
    const state = () => {
      const s = readUpdateState(dir)
      return s && Date.parse(s.checkedAt) >= began - 1000 ? s : null
    }
    if (busy()) this.log('a check is already under way: following it')
    else {
      this.write(this.request, 'now')
      this.exec('systemctl', ['reset-failed', INFRA_UPDATE_SERVICE])
      this.systemctl('start', '--no-block', INFRA_UPDATE_SERVICE)
      this.log('looking for a new release (Ctrl+C stops only this display, not the update)')
    }
    let shown = ''
    const show = (s: InfraUpdateState | null) => {
      if (s && s.detail !== shown) this.log((shown = s.detail))
    }
    await this.sleep(1000)
    while (busy()) {
      show(state())
      await this.sleep(1000)
    }
    const end = state() ?? readUpdateState(dir)
    show(end)
    if (!end) this.log('the check left no result: sudo journalctl -u yoda-runner-infra-update')
    return end && ['current', 'updated'].includes(end.result) ? 0 : 1
  }

  /** `sudo yoda-runner-infra auto-update on|off`: the timer is the setting. */
  auto(on: boolean): number {
    if (!existsSync(updateConfigPath(this.d.dir))) {
      this.log('this install has no update timer: run install-runner.sh again on this machine')
      return 1
    }
    if (this.exec('systemctl', [on ? 'enable' : 'disable', '--now', INFRA_UPDATE_TIMER]).status !== 0) {
      this.log(`systemctl ${on ? 'enable' : 'disable'} ${INFRA_UPDATE_TIMER} failed`)
      return 1
    }
    this.log(on ? 'automatic updates are on: a check about every 6 hours, installed when no job runs' : 'automatic updates are off; update by hand: sudo yoda-runner-infra update')
    return 0
  }
}

/** `yoda-runner infra-update run|now|on|off|drain VERSION`, as root (the timer's service, the yoda-runner-infra command, the installer). */
export async function runInfraUpdate(args: string[], d: Omit<InfraUpdateDeps, 'dir'> & { dir?: string }): Promise<number> {
  const u = new InfraUpdater({ ...d, dir: d.dir ?? dirname(realpathSync(process.argv[1] ?? '')) })
  const [action, ...extra] = args
  if (extra.length !== (action === 'drain' ? 1 : 0) || !['run', 'now', 'on', 'off', 'drain'].includes(action ?? '')) {
    d.say(INFRA_UPDATE_USAGE)
    return 1
  }
  if ((d.uid ?? process.getuid?.()) !== 0 && !d.exec) {
    d.say(`yoda-runner-infra: this needs root: sudo yoda-runner-infra ${action === 'on' || action === 'off' ? `auto-update ${action}` : 'update'}`)
    return 1
  }
  try {
    if (action === 'drain') return await u.drained(extra[0]!)
    return action === 'run' ? await u.run() : action === 'now' ? await u.runNow() : u.auto(action === 'on')
  } catch (err) {
    d.say(`yoda-runner-infra: ${oneLine(err)}`)
    return 1
  }
}
