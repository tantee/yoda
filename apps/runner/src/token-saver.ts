import { spawnSync } from 'node:child_process'
import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { chmod, mkdtemp, rm, symlink } from 'node:fs/promises'
import { homedir, tmpdir, userInfo } from 'node:os'
import { delimiter, dirname, isAbsolute, join, sep } from 'node:path'
import { TOKEN_SAVERS, type PinnedTokenSaver, type TokenSaverName } from '@yoda/shared'
import type { RunnerConfig } from './config.js'

/**
 * 1.81.0: a token saver for the runner's agents (docs/design/runner-supervised-approvals.md, part F).
 *
 * 1.80.0 cut the agent off from its owner's Claude Code settings, the hook that put every command through rtk
 * included, so the agent lost rtk's savings. Now the runner brings rtk itself, on its own terms:
 *
 * - It finds the binary once, when it starts (`tokenSaver`: `auto` uses rtk when a trusted one is found, `rtk` asks
 *   for it, `off` never), and pins its real path: never from the agent's PATH, never in a run's folder or the temp
 *   folder, owned by root or the runner's user, not writable by everyone, and `--version` must say it is rtk.
 * - Its supervisor puts the commands its policy allowed through the pinned binary (`rewriteForTokenSaver`); it and
 *   core take only that binary off when they judge a call (`unwrapCommand` with the pinned saver).
 * - The agent's bare `rtk` finds the pinned one (a folder of the runner's first on its PATH), rtk's telemetry is off,
 *   and its savings of the run go to a file of the run's, read back for the task's timeline.
 */

export type TokenSaver = PinnedTokenSaver & { version: string }
export type TokenSaverState = { saver: TokenSaver } | { saver: null; why: string }

/**
 * Where a saver is looked for. Security review of 1.81.0 (L2): the system's package folders first, before the runner's
 * own PATH (a folder an npm or pip package can put an `rtk` in), then the user's tool folders.
 */
const SYSTEM_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']
const USER_DIRS = (home: string) => [join(home, '.cargo', 'bin'), join(home, '.local', 'bin')]
const WELL_KNOWN = (home: string) => [...SYSTEM_DIRS, ...USER_DIRS(home)]

/**
 * Groups a folder or binary may be writable by (security review of 1.81.0, L2): those whose members can become root
 * anyway (wheel; macOS's admin, which owns Homebrew's folders), and the runner user's primary group only when it is
 * the user's own (security re-review R-L2: a Linux user-private group, named after the user, with no other members).
 * A shared primary group, macOS's `staff` above all, which every local user is in, is never trusted.
 */
export const trustedGroups = (gid: number, privateGroup = false): number[] => [0, ...(process.platform === 'darwin' ? [80] : []), ...(privateGroup && gid > 0 ? [gid] : [])]

/** Whether `gid` is `user`'s private group: `/etc/group` names it after the user and lists no other member (never on macOS). */
export function isUserPrivateGroup(gid: number, user: string = safeUser(), groupFile = '/etc/group'): boolean {
  if (process.platform === 'darwin' || gid <= 0 || !user) return false
  let text: string
  try {
    text = readFileSync(groupFile, 'utf8')
  } catch {
    return false
  }
  const rows = text.split('\n').map((l) => l.split(':')).filter((f) => f.length >= 3 && Number(f[2]) === gid)
  return rows.length === 1 && rows[0]![0] === user && (rows[0]![3] ?? '').split(',').every((m) => !m.trim() || m.trim() === user)
}
const safeUser = (): string => {
  try {
    return userInfo().username
  } catch {
    return ''
  }
}

const real = (p: string): string => {
  try {
    return realpathSync.native(p)
  } catch {
    return p
  }
}
const within = (p: string, root: string) => p === root || p.startsWith(root.endsWith(sep) ? root : root + sep)

/**
 * Why the binary at `file` (a real path) cannot be trusted, or null: a regular file, executable, owned by root or the
 * runner's user, not writable by everyone, and so is every folder above it; outside `forbidden` (the run folders, the
 * temp folder).
 */
export function untrusted(file: string, opts: { uid: number; gid?: number; privateGroup?: boolean; forbidden: string[] }): string | null {
  if (!isAbsolute(file)) return `${file} is not an absolute path`
  for (const f of opts.forbidden.map(real)) if (within(file, f)) return `${file} is inside ${f}, where runs write`
  let st
  try {
    st = statSync(file)
    accessSync(file, constants.X_OK)
  } catch {
    return `${file} is not an executable file`
  }
  if (!st.isFile()) return `${file} is not a file`
  const owned = (s: { uid: number }) => s.uid === 0 || s.uid === opts.uid
  if (!owned(st)) return `${file} belongs to another user (uid ${st.uid})`
  if (st.mode & 0o002) return `${file} is writable by everyone`
  const gid = opts.gid ?? process.getgid?.() ?? -1
  const groups = trustedGroups(gid, opts.privateGroup ?? isUserPrivateGroup(gid))
  const groupOk = (s: { mode: number; gid: number }) => !(s.mode & 0o020) || groups.includes(s.gid)
  if (!groupOk(st)) return `${file} is writable by its group (gid ${st.gid})`
  for (let d = dirname(file); ; d = dirname(d)) {
    const ds = lstatSync(d)
    if (!owned(ds)) return `${d} belongs to another user (uid ${ds.uid})`
    if (ds.mode & 0o002) return `${d} is writable by everyone`
    if (!groupOk(ds)) return `${d} is writable by its group (gid ${ds.gid})`
    if (d === dirname(d)) break
  }
  return null
}

/** The first `name` in the system's package folders, then on the runner's PATH (absolute folders only), then the user's tool folders. */
export function findSaver(name: TokenSaverName, env: NodeJS.ProcessEnv): string | null {
  const dirs = [...SYSTEM_DIRS, ...(env.PATH ?? '').split(delimiter).filter((d) => d && isAbsolute(d)), ...USER_DIRS(env.HOME || homedir())]
  for (const d of new Set(dirs)) {
    const p = join(d, name)
    try {
      accessSync(p, constants.X_OK)
      if (statSync(p).isFile()) return p
    } catch {
      /* not here */
    }
  }
  return null
}

export type ResolveDeps = {
  env?: NodeJS.ProcessEnv
  uid?: number
  gid?: number
  /** Runs `<path> <args>` (`--version`, `--help`) and returns its output (tests); by default with an empty environment, 5 s at most. */
  probe?: (path: string, args: string[]) => string | null
  find?: (name: TokenSaverName, env: NodeJS.ProcessEnv) => string | null
  /** Folders a trusted binary is never in (tests); default the work root and the temp folder. */
  forbidden?: string[]
}

const runProbe = (path: string, args: string[]): string | null => {
  const r = spawnSync(path, args, { env: { PATH: '/usr/bin:/bin' }, cwd: '/', encoding: 'utf8', timeout: 5000 })
  return r.status === 0 ? r.stdout : null
}

/**
 * Finds and pins the runner's token saver (`tokenSaver` in the config). Called once, when the runner starts
 * (`tokenSaverFor` keeps the answer); never reads the agent's PATH or a worktree.
 */
export function resolveTokenSaver(cfg: Pick<RunnerConfig, 'tokenSaver' | 'workRoot'> & { tokenSaverPath?: string | undefined }, deps: ResolveDeps = {}): TokenSaverState {
  if (cfg.tokenSaver === 'off') return { saver: null, why: 'off in the runner config' }
  const name: TokenSaverName = 'rtk'
  const env = deps.env ?? process.env
  // Security review of 1.81.0 (L2): the operator may name the binary (`tokenSaverPath`); it is checked the same way.
  const found = cfg.tokenSaverPath ?? (deps.find ?? findSaver)(name, env)
  if (!found) return { saver: null, why: `no ${name} on the runner's PATH or in ${WELL_KNOWN('~').join(', ')}` }
  const path = real(found)
  if (path.slice(path.lastIndexOf('/') + 1) !== name) return { saver: null, why: `${found} is not named ${name}` }
  const why = untrusted(path, { uid: deps.uid ?? process.getuid?.() ?? -1, gid: deps.gid ?? process.getgid?.() ?? -1, forbidden: deps.forbidden ?? [cfg.workRoot, tmpdir()] })
  if (why) return { saver: null, why: `${found} is not trusted: ${why}` }
  const spec = TOKEN_SAVERS[name]
  const probe = deps.probe ?? runProbe
  const m = spec.version.exec((probe(path, ['--version']) ?? '').trim())
  const help = probe(path, ['--help']) ?? ''
  if (!m || !spec.identity.every((c) => new RegExp(`^\\s+${c}\\s`, 'm').test(help))) return { saver: null, why: `${found} does not say it is ${name} (another program of that name?)` }
  return { saver: { name, path, version: m[1]! } }
}

const resolved = new Map<string, TokenSaverState>()
/** The runner's token saver, found once per process and config (the runner's start). */
export function tokenSaverFor(cfg: Pick<RunnerConfig, 'tokenSaver' | 'workRoot'> & { tokenSaverPath?: string | undefined }, deps?: ResolveDeps): TokenSaverState {
  const key = `${cfg.tokenSaver}\0${cfg.workRoot}\0${cfg.tokenSaverPath ?? ''}`
  let st = resolved.get(key)
  if (!st) {
    st = resolveTokenSaver(cfg, deps)
    resolved.set(key, st)
  }
  return st
}
/** For tests. */
export const forgetTokenSavers = () => resolved.clear()

/** As the runner's status shows it: `rtk 0.37.1 (/opt/…/rtk)` or `off (why)`. */
export const describeTokenSaver = (st: TokenSaverState) => (st.saver ? `${st.saver.name} ${st.saver.version} (${st.saver.path})` : `off (${st.why})`)

/**
 * The saver for one run: the pinned one if its file is still the trusted file it was (a package upgrade may remove
 * it; the runner says so and the run goes without), else null.
 */
export function saverForRun(st: TokenSaverState, cfg: Pick<RunnerConfig, 'workRoot'>, log: (l: string) => void): TokenSaver | null {
  if (!st.saver) return null
  const why = existsSync(st.saver.path) ? untrusted(st.saver.path, { uid: process.getuid?.() ?? -1, gid: process.getgid?.() ?? -1, forbidden: [cfg.workRoot, tmpdir()] }) : `${st.saver.path} is gone`
  if (why) {
    log(`token saver: not used in this run: ${why} (restart the runner to find it again)`)
    return null
  }
  return st.saver
}

/**
 * The agent's environment for the saver: its own variables dropped (an owner's `RTK_TRUST_PROJECT_FILTERS` would
 * apply filters the agent wrote), no telemetry, and its savings record in `db`, a file of the run's.
 */
export function saverEnv(env: NodeJS.ProcessEnv, saver: PinnedTokenSaver | null, db: string | null): NodeJS.ProcessEnv {
  const out = { ...env }
  for (const spec of Object.values(TOKEN_SAVERS)) for (const k of Object.keys(out)) if (k.startsWith(spec.envPrefix)) delete out[k]
  if (!saver) return out
  const spec = TOKEN_SAVERS[saver.name]
  Object.assign(out, spec.env)
  // Security review of 1.81.0 (L5): rtk keeps no raw output of failed commands under the owner's HOME (tee), and reads
  // no filters.toml of the owner's or the repository's: the agent sees what rtk's built-in filters print.
  Object.assign(out, spec.isolate)
  if (db) out[spec.dbEnv] = db
  return out
}

/**
 * A private folder (0700) with `<name>` linked to the pinned binary, for the front of the agent's PATH: the agent's
 * bare `rtk` (or its owner's hook, with `agentSettings: "user"`) is the pinned one, never another on the PATH.
 */
export async function installSaverLink(saver: PinnedTokenSaver): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'yoda-runner-saver-'))
  await chmod(dir, 0o700)
  await symlink(saver.path, join(dir, saver.name))
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) }
}

/** What the saver saved in a run (its own record in `db`); null when it cannot be read. */
export function readSavings(saver: TokenSaver, db: string): { name: TokenSaverName; version: string; commands: number; inputTokens: number; savedTokens: number } | null {
  if (!existsSync(db)) return null
  const spec = TOKEN_SAVERS[saver.name]
  const r = spawnSync(saver.path, [...spec.gainArgs], { env: { PATH: '/usr/bin:/bin', HOME: dirname(db), [spec.dbEnv]: db, ...spec.env }, cwd: dirname(db), encoding: 'utf8', timeout: 10_000 })
  if (r.status !== 0) return null
  try {
    const s = (JSON.parse(r.stdout) as { summary?: Record<string, unknown> }).summary ?? {}
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(Math.round(v), 1e12) : 0)
    return { name: saver.name, version: saver.version, commands: Math.min(n(s.total_commands), 10_000_000), inputTokens: n(s.total_input), savedTokens: n(s.total_saved) }
  } catch {
    return null
  }
}

/**
 * The runner's status line for its token saver: `rtk 0.37.1 (/…/rtk)` when its code runs use one, else `off (why)`.
 * Only a supervised Claude Code run uses it (the supervisor judges and rewrites the calls).
 */
export function tokenSaverStatus(cfg: Pick<RunnerConfig, 'tokenSaver' | 'workRoot' | 'supervise' | 'executor'> & { tokenSaverPath?: string | undefined }, deps?: ResolveDeps): { level: 'ok' | 'warn'; detail: string } {
  if (cfg.tokenSaver !== 'off' && (!cfg.supervise || cfg.executor !== 'claude')) return { level: cfg.tokenSaver === 'rtk' ? 'warn' : 'ok', detail: `off (only a supervised Claude Code run uses one: "supervise": true, "executor": "claude")` }
  const st = tokenSaverFor(cfg, deps)
  return { level: !st.saver && cfg.tokenSaver === 'rtk' ? 'warn' : 'ok', detail: describeTokenSaver(st) }
}
