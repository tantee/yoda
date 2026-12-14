import { spawnSync } from 'node:child_process'
import { chmodSync, closeSync, constants, existsSync, fchmodSync, fstatSync, ftruncateSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { isEnvFileName, MASK, maskEnvText } from './env-mask.js'

/**
 * The owner's decision on the re-review of PR #170 (R1, R2): masked everywhere. For the whole run, every .env file in
 * the worktree and the round's other checkouts (subfolders and node_modules included, .git not) is its masked copy on
 * disk, so the agent, its sandbox and the repository's checks (install, test, build, codegen, `yoda-check run`) only
 * ever see `NAME=••••`. The real files wait in the runner's vault (`<workRoot>.env-vault/<runId>/`, 0700 folders,
 * 0600 files), outside the work root and every folder a run mounts or reads, and are put back when the run ends,
 * when the process exits, and at the next start after a crash or a kill (the manifest is written before each swap).
 *
 * A .env file git tracks is masked too (security re-review 2, V2), with `git update-index --skip-worktree` so git does
 * not see the swap as a change (undone on restore); git that could print it from history goes to a person. Values a build needs come
 * from the project's "environment for checks" (visible to the agent, so never a secret): written over the masked copy.
 */

export type VaultEntry = {
  path: string
  stored: string
  mode: number
  link?: string
  /**
   * Security re-review 2 of PR #170, V1: the folder the file was found under (the worktree or a checkout) and its
   * parent folder as it was (real path, device, inode). The restore writes only into that same folder, reached with
   * no link below `root`.
   */
  root?: string
  parentReal?: string
  parentDev?: number
  parentIno?: number
  /** V2: a file git tracks, masked with `--skip-worktree` (undone on restore) in `root`. */
  tracked?: boolean
}
export type EnvSwap = {
  /** The real files now masked (absolute paths). */
  masked: string[]
  /** .env files git tracks (masked too, hidden from git with --skip-worktree until they are back). */
  tracked: string[]
  /** The names whose values the masked copies hide (for `maskedEnvLikelyCause`). */
  names: string[]
  /** Puts the real files back (idempotent). Paths it could not restore stay in the vault for the next start. */
  restore(): string[]
}

/** The vault: beside the work root (as the baseline cache), outside it and the temp folder. */
export const vaultRoot = (workRoot: string) => `${workRoot.replace(/\/+$/, '')}.env-vault`

const MANIFEST = 'manifest.json'
/** The largest .env file the runner keeps (a bigger one stops the run); the largest it masks (bigger: masked empty). */
const MAX_KEEP = 16 * 1024 * 1024
const MAX_MASK = 1024 * 1024
/**
 * V6: the temporary name of a file being written beside a .env file. It is a .env name itself (`.env.*`): a crash that
 * leaves one with real content leaves a file the next swap masks and the leftover commit never takes.
 */
export const TEMP_PREFIX = '.env.yoda-tmp-'
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Every .env file (not a template) under `dir`: links not followed, `.git` skipped, node_modules searched. */
export function envFilesForSwap(dir: string, cap = 1_000_000): string[] {
  const out: string[] = []
  const stack = [dir]
  let seen = 0
  while (stack.length) {
    const d = stack.pop()!
    let entries
    try {
      entries = readdirSync(d, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (++seen > cap) throw new Error(`more than ${cap} files under ${dir}: the runner cannot find every .env file to mask`)
      const p = join(d, e.name)
      if (isEnvFileName(e.name) && (e.isFile() || e.isSymbolicLink())) out.push(p)
      else if (e.isDirectory() && e.name !== '.git') stack.push(p)
    }
  }
  return out
}

/** The files git tracks in `dir` (absolute), or null when `dir` is not a work tree git can read. */
function trackedIn(dir: string): Set<string> | null {
  try {
    lstatSync(join(dir, '.git'))
  } catch {
    return null
  }
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', 'ls-files', '-z', '--cached'], { cwd: dir, env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0' }, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 60_000 })
  if (r.status !== 0) throw new Error(`git cannot list the files it tracks in ${dir}`)
  return new Set(r.stdout.split('\0').filter(Boolean).map((p) => join(dir, p)))
}

/** git in a work tree, safe settings; throws when it fails. */
function gitIn(dir: string, args: string[]): void {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v
  const r = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], { cwd: dir, env: { ...env, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', timeout: 60_000 })
  if (r.status !== 0) throw new Error(`git ${args[0]} failed in ${dir}: ${(r.stderr || '').trim().slice(0, 200)}`)
}

/**
 * A value as a .env line holds it. V6: never in double quotes (a shell that sources the file would run `$(…)` and
 * backquotes there): a plain word as it is, anything else in single quotes. A value with a single quote and `$`, a
 * backquote or a backslash cannot be written safely and is left out (the schema refuses it too).
 */
export const envValue = (v: string): string | null => {
  if (/^[\w./:@,+-]*$/.test(v)) return v
  if (!v.includes("'")) return `'${v}'`
  if (/[$`\\"]/.test(v)) return null
  return `"${v}"`
}

/** A regular file's bytes, opened without following a link and without blocking (null: not a regular file). */
function readRegular(path: string): Buffer | null {
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch {
    return null
  }
  try {
    const st = fstatSync(fd)
    if (!st.isFile()) return null
    if (st.size > MAX_KEEP) throw new Error(`${path} is larger than ${MAX_KEEP} bytes: the runner does not mask it`)
    const buf = Buffer.alloc(st.size)
    let at = 0
    while (at < buf.length) {
      const n = readSync(fd, buf, at, buf.length - at, at)
      if (n <= 0) break
      at += n
    }
    return buf.subarray(0, at)
  } finally {
    closeSync(fd)
  }
}

/** The masked text with the project's values for checks written over their lines (names it does not have: added). */
export function withCheckValues(masked: string, values: readonly { name: string; value: string }[]): string {
  const ok = values.filter((v) => NAME.test(v.name) && !/[\r\n\0]/.test(v.value) && envValue(v.value) !== null)
  if (!ok.length) return masked
  const set = new Set<string>()
  const lines = masked.split('\n').map((line) => {
    const m = /^(\s*)(export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=/.exec(line)
    const v = m && ok.find((x) => x.name === m[3])
    if (!m || !v) return line
    set.add(v.name)
    return `${m[1]}${m[2] ?? ''}${v.name}=${envValue(v.value)!}`
  })
  const missing = ok.filter((v) => !set.has(v.name))
  if (!missing.length) return lines.join('\n')
  const body = lines.join('\n').replace(/\n*$/, '\n')
  return `${body}# Yoda: environment for checks\n${missing.map((v) => `${v.name}=${envValue(v.value)!}`).join('\n')}\n`
}

/**
 * Writes `data` to `path` whole: a new file beside it (a .env name, created new: never through a link), synced, then
 * moved over it (a link at `path` itself is replaced, not followed).
 */
function writeWhole(path: string, data: Buffer | string, mode: number): void {
  const tmp = join(dirname(path), `${TEMP_PREFIX}${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
  const fd = openSync(tmp, 'wx', mode)
  try {
    writeSync(fd, typeof data === 'string' ? Buffer.from(data) : data)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  chmodSync(tmp, mode)
  renameSync(tmp, path)
}

function readManifest(runDir: string): VaultEntry[] {
  try {
    const m = JSON.parse(readFileSync(join(runDir, MANIFEST), 'utf8')) as { entries?: VaultEntry[] }
    return Array.isArray(m.entries) ? m.entries : []
  } catch {
    return []
  }
}

function writeManifest(runDir: string, entries: VaultEntry[]): void {
  writeWhole(join(runDir, MANIFEST), JSON.stringify({ entries }), 0o600)
}

/**
 * V1: why the real file cannot be written back where it was, or null. Every folder from the scanned root down to the
 * file's parent must still be a folder, not a link, and the parent must be the same folder (real path, device, inode)
 * as at the swap: an agent that moved a folder away and put a link in its place gets nothing written through it.
 */
function unsafeParent(e: VaultEntry): string | null {
  const parent = dirname(e.path)
  if (!e.root || e.parentReal === undefined) return 'the vault entry has no record of its folder'
  const rel = relative(e.root, parent)
  if (rel.startsWith('..') || isAbsolute(rel)) return 'the file is outside the folder it was found in'
  let at = e.root
  for (const part of rel ? rel.split(sep) : []) {
    at = join(at, part)
    let st
    try {
      st = lstatSync(at)
    } catch {
      return `${at} is gone`
    }
    if (st.isSymbolicLink()) return `${at} is now a link`
    if (!st.isDirectory()) return `${at} is no longer a folder`
  }
  try {
    const st = statSync(parent)
    if (realpathSync(parent) !== e.parentReal || st.dev !== e.parentDev || st.ino !== e.parentIno) return `${parent} is not the folder it was`
  } catch {
    return `${parent} is gone`
  }
  return null
}

/**
 * Re-review 3 of PR #170, L2: the real file written back so that a folder swapped for a link at any moment gets no
 * real value through it. The new file is made empty (a .env name, created new), and is checked to be the file the
 * path now names inside the recorded folder before the real text goes in, again before it is moved over the masked
 * copy, and once more after. A check that fails empties the file through its descriptor (wherever it is by then) and
 * keeps the vault copy. What is left is the instant between the last check and the move.
 */
/** Tests only: called at each step of `putBack`, to swap a folder at that moment. */
let raceAt: ((step: 'opened' | 'written' | 'moved') => void) | null = null
export const setRestoreRace = (fn: typeof raceAt): void => {
  raceAt = fn
}

function putBack(e: VaultEntry, data: Buffer): void {
  const tmp = join(dirname(e.path), `${TEMP_PREFIX}${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
  const mode = e.mode & 0o7777
  const fd = openSync(tmp, 'wx', mode)
  const mine = fstatSync(fd)
  const here = (p: string): string | null => {
    const why = unsafeParent(e)
    if (why) return why
    const st = lstatOrNull(p)
    return st && st.dev === mine.dev && st.ino === mine.ino ? null : `${p} is not the file the runner wrote`
  }
  let placed = false
  try {
    raceAt?.('opened')
    let why = here(tmp)
    if (why) throw new Error(why)
    writeSync(fd, data)
    fsyncSync(fd)
    fchmodSync(fd, mode)
    raceAt?.('written')
    why = here(tmp)
    if (why) throw new Error(why)
    renameSync(tmp, e.path)
    placed = true
    raceAt?.('moved')
    why = here(e.path)
    if (why) throw new Error(why)
  } catch (err) {
    // Wherever the new file went, it no longer holds the real text; one still beside the masked copy is removed.
    try {
      ftruncateSync(fd, 0)
      fsyncSync(fd)
    } catch {
      // (the descriptor is still open: this does not fail in practice)
    }
    if (!placed) rmSync(tmp, { force: true })
    throw err
  } finally {
    closeSync(fd)
  }
}

/** Temporary files a crash left beside a .env file (their content may be real): removed once the folder is checked. */
function removeTemps(dir: string): void {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return
  }
  for (const n of names) {
    if (!n.startsWith(TEMP_PREFIX)) continue
    try {
      if (lstatSync(join(dir, n)).isFile()) unlinkSync(join(dir, n))
    } catch {
      // (gone meanwhile)
    }
  }
}

/**
 * Puts back what a run's vault folder holds; returns why each file it could not put back was kept (they stay in the
 * vault, and the next start tries again). V3: a file whose folder the agent removed is kept, not deleted; only when the
 * whole scanned folder is gone (the runner removed the worktree) is the copy dropped.
 */
export function restoreVault(runDir: string): string[] {
  const entries = readManifest(runDir)
  const left: { e: VaultEntry; why: string }[] = []
  for (const e of [...entries].reverse()) {
    if (!existsSync(e.stored)) continue
    try {
      if (e.root && !lexists(e.root)) {
        rmSync(e.stored, { force: true })
        continue
      }
      const why = unsafeParent(e)
      if (why) {
        left.push({ e, why })
        continue
      }
      removeTemps(dirname(e.path))
      if (e.link !== undefined) {
        const st = lstatOrNull(e.path)
        if (st && st.isDirectory()) throw new Error(`${e.path} is now a folder`)
        if (st) unlinkSync(e.path)
        symlinkSync(e.link, e.path)
      } else putBack(e, readFileSync(e.stored))
      if (e.tracked && e.root) gitIn(e.root, ['update-index', '--no-skip-worktree', '--', relative(e.root, e.path)])
      rmSync(e.stored, { force: true })
    } catch (err) {
      left.push({ e, why: err instanceof Error ? err.message : String(err) })
    }
  }
  if (left.length) {
    writeManifest(runDir, left.map((l) => l.e).reverse())
    return left.map((l) => `${l.e.path} (${l.why})`)
  }
  rmSync(runDir, { recursive: true, force: true })
  return []
}

const lstatOrNull = (p: string) => {
  try {
    return lstatSync(p)
  } catch {
    return null
  }
}
const lexists = (p: string) => lstatOrNull(p) !== null

/** At the runner's start: every run's real .env files a crash or a kill left in the vault, put back. */
export function restoreAllVaults(root: string, log: (line: string) => void = () => undefined): number {
  let entries: string[]
  try {
    entries = readdirSync(root)
  } catch {
    return 0
  }
  let n = 0
  for (const name of entries) {
    const runDir = join(root, name)
    const count = readManifest(runDir).length
    if (!count && !existsSync(join(runDir, MANIFEST))) continue
    const left = restoreVault(runDir)
    n += count - left.length
    for (const p of left) log(`yoda-runner: did not put back the real .env file ${p}; it stays in ${runDir}`)
  }
  return n
}

const live = new Set<EnvSwap>()
let hooked = false
/** The process exits (a stop, an error): the real files go back first. A kill (SIGKILL) is caught at the next start. */
function hookExit(): void {
  if (hooked) return
  hooked = true
  process.on('exit', () => {
    for (const s of live) s.restore()
  })
}

/**
 * Masks every .env file under `dirs` for a run: the real file is copied to the vault (0600) and recorded in the
 * manifest, then the masked copy (with `values` written over it) replaces it, keeping its mode. A tracked one too.
 */
export function swapInEnvFiles(o: { dirs: readonly { dir: string; values?: readonly { name: string; value: string }[] }[]; root: string; runId: string }): EnvSwap {
  mkdirSync(o.root, { recursive: true, mode: 0o700 })
  chmodSync(o.root, 0o700)
  const runDir = join(o.root, o.runId.replace(/[^A-Za-z0-9_.-]/g, '-'))
  // A run continued after a crash: its real files go back first, then are masked again.
  if (existsSync(runDir)) restoreVault(runDir)
  mkdirSync(runDir, { recursive: true, mode: 0o700 })
  chmodSync(runDir, 0o700)
  const entries: VaultEntry[] = []
  const masked: string[] = []
  const tracked: string[] = []
  const names = new Set<string>()
  let done = false
  const swap: EnvSwap = {
    masked,
    tracked,
    get names() {
      return [...names]
    },
    restore() {
      if (done) return []
      done = true
      live.delete(swap)
      return restoreVault(runDir)
    },
  }
  live.add(swap)
  hookExit()
  try {
    const seenDirs = new Set<string>()
    for (const { dir, values } of o.dirs) {
      if (seenDirs.has(dir)) continue
      seenDirs.add(dir)
      const files = envFilesForSwap(dir)
      if (!files.length) continue
      const inGit = trackedIn(dir)
      for (const path of files) {
        // V6: a temporary file a crash left (its content may be real; the vault still holds the file it was for).
        if (basename(path).startsWith(TEMP_PREFIX)) {
          rmSync(path, { force: true })
          continue
        }
        // V2: a file git tracks is masked too; git is told not to look at it (`--skip-worktree`) until it is back.
        const isTracked = !!inGit?.has(path)
        const st = lstatSync(path)
        const link = st.isSymbolicLink() ? readlinkSync(path) : undefined
        // V4: never through a link (its target is not read: the masked copy is empty), never a FIFO or a device.
        const real = link === undefined ? readRegular(path) : Buffer.alloc(0)
        if (real === null) continue
        const parent = dirname(path)
        const pst = statSync(parent)
        const stored = join(runDir, `${entries.length}`)
        writeFileSync(stored, real, { mode: 0o600, flag: 'wx' })
        entries.push({ path, stored, mode: link === undefined ? st.mode & 0o7777 : 0o600, ...(link !== undefined ? { link } : {}), root: dir, parentReal: realpathSync(parent), parentDev: pst.dev, parentIno: pst.ino, ...(isTracked ? { tracked: true } : {}) })
        // Recorded before the file changes: a crash from here on is undone at the next start.
        writeManifest(runDir, entries)
        if (isTracked) {
          gitIn(dir, ['update-index', '--skip-worktree', '--', relative(dir, path)])
          tracked.push(path)
        }
        const copy = withCheckValues(real.length <= MAX_MASK ? maskEnvText(real.toString('utf8')) : '', values ?? [])
        for (const m of copy.matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/gm)) if (m[2]!.includes(MASK)) names.add(m[1]!)
        writeWhole(path, copy, link === undefined ? st.mode & 0o777 : 0o600)
        masked.push(path)
      }
    }
  } catch (err) {
    swap.restore()
    throw err
  }
  return swap
}

/**
 * A failed check's output that points at a masked .env file: the mask itself, a masked name, or the usual words of a
 * missing or wrong setting. The task page then says a check may need a value in the environment for checks.
 */
export function maskedEnvLikelyCause(output: string, names: readonly string[]): boolean {
  if (output.includes(MASK)) return true
  if (names.some((n) => n.length >= 3 && new RegExp(`(^|[^A-Za-z0-9_])${n.replace(/[.]/g, '\\.')}([^A-Za-z0-9_]|$)`).test(output))) return true
  return /\.env\b|dotenv|environment variable|env var|is not set|is required|is not defined|missing (required )?(config|setting|variable|key)|invalid url|authentication failed|unauthori[sz]ed|invalid (api[ _-]?)?key|ECONNREFUSED/i.test(output)
}

/** The task page's note when a check failed and a masked .env file is a likely cause. */
/**
 * Re-review 3 of PR #170, L1: a repository that commits a .env file (in its index, or in any commit it holds). Its
 * values sit in git's objects, which the run's checks can read: masking the file on disk does not hide them. Shown on
 * the task page, in the team's language and English, as the other notes are.
 */
export const committedEnvNote = (paths: readonly string[]): string => {
  const list = paths.slice(0, 5).join(', ') + (paths.length > 5 ? ` (+${paths.length - 5})` : '')
  return `repository นี้ commit ไฟล์ .env ไว้ (${list}) ค่าในไฟล์อยู่ในประวัติของ git ซึ่งการตรวจของงานอ่านได้: ควรเปลี่ยนค่าเหล่านั้น (rotate) และลบไฟล์ออกจาก repository / This repository commits .env values (${list}): they are in git's history, which the run's checks can read. Rotate them and remove the file from the repository.`
}

export const CHECK_ENV_NOTE =
  'การตรวจอาจต้องใช้ค่าใน "ค่าสำหรับการตรวจ" (Environment for checks) ในโปรไฟล์การพัฒนาของ repository: ไฟล์ .env ถูกปิดค่าไว้ระหว่างที่ runner ทำงาน / A check may need a value in Environment for checks (the repository\'s dev profile): .env files are masked while the runner works.'
