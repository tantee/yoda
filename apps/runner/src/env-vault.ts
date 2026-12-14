import { spawnSync } from 'node:child_process'
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { isEnvFileName, MASK, maskEnvText } from './env-mask.js'

/**
 * The owner's decision on the re-review of PR #170 (R1, R2): masked everywhere. For the whole run, every .env file in
 * the worktree and the round's other checkouts (subfolders and node_modules included, .git not) is its masked copy on
 * disk, so the agent, its sandbox and the repository's checks (install, test, build, codegen, `yoda-check run`) only
 * ever see `NAME=••••`. The real files wait in the runner's vault (`<workRoot>.env-vault/<runId>/`, 0700 folders,
 * 0600 files), outside the work root and every folder a run mounts or reads, and are put back when the run ends,
 * when the process exits, and at the next start after a crash or a kill (the manifest is written before each swap).
 *
 * A .env file git tracks is left as it is (git would see the swap as a change; its values are in the history anyway):
 * the supervisor's rules for it hold (masked reads, git that prints it goes to a person). Values a build needs come
 * from the project's "environment for checks" (visible to the agent, so never a secret): written over the masked copy.
 */

export type VaultEntry = { path: string; stored: string; mode: number; link?: string }
export type EnvSwap = {
  /** The real files now masked (absolute paths). */
  masked: string[]
  /** .env files git tracks, left as they are. */
  tracked: string[]
  /** The names whose values the masked copies hide (for `maskedEnvLikelyCause`). */
  names: string[]
  /** Puts the real files back (idempotent). Paths it could not restore stay in the vault for the next start. */
  restore(): string[]
}

/** The vault: beside the work root (as the baseline cache), outside it and the temp folder. */
export const vaultRoot = (workRoot: string) => `${workRoot.replace(/\/+$/, '')}.env-vault`

const MANIFEST = 'manifest.json'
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

/** A value as a .env line holds it (quoted when it is not a plain word). */
const envValue = (v: string) => (/^[\w./:@,+-]*$/.test(v) ? v : `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`)

/** The masked text with the project's values for checks written over their lines (names it does not have: added). */
export function withCheckValues(masked: string, values: readonly { name: string; value: string }[]): string {
  const ok = values.filter((v) => NAME.test(v.name) && !/[\r\n\0]/.test(v.value))
  if (!ok.length) return masked
  const set = new Set<string>()
  const lines = masked.split('\n').map((line) => {
    const m = /^(\s*)(export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=/.exec(line)
    const v = m && ok.find((x) => x.name === m[3])
    if (!m || !v) return line
    set.add(v.name)
    return `${m[1]}${m[2] ?? ''}${v.name}=${envValue(v.value)}`
  })
  const missing = ok.filter((v) => !set.has(v.name))
  if (!missing.length) return lines.join('\n')
  const body = lines.join('\n').replace(/\n*$/, '\n')
  return `${body}# Yoda: environment for checks\n${missing.map((v) => `${v.name}=${envValue(v.value)}`).join('\n')}\n`
}

/** Writes `data` to `path` whole: a new file beside it, synced, then moved over it (a link at `path` is replaced). */
function writeWhole(path: string, data: Buffer | string, mode: number): void {
  const tmp = join(dirname(path), `.${basename(path)}.yoda-${process.pid}-${Date.now().toString(36)}`)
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

/** Puts back what a run's vault folder holds; returns the paths it could not restore (they stay in the vault). */
export function restoreVault(runDir: string): string[] {
  const entries = readManifest(runDir)
  const left: VaultEntry[] = []
  for (const e of [...entries].reverse()) {
    if (!existsSync(e.stored)) continue
    try {
      // The folder is gone (the worktree removed): nothing to put back.
      if (!existsSync(dirname(e.path))) {
        rmSync(e.stored, { force: true })
        continue
      }
      if (e.link !== undefined) {
        rmSync(e.path, { force: true })
        symlinkSync(e.link, e.path)
      } else writeWhole(e.path, readFileSync(e.stored), e.mode & 0o7777)
      rmSync(e.stored, { force: true })
    } catch {
      left.push(e)
    }
  }
  if (left.length) {
    writeManifest(runDir, left.reverse())
    return left.map((e) => e.path)
  }
  rmSync(runDir, { recursive: true, force: true })
  return []
}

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
    for (const p of left) log(`yoda-runner: could not put back the real .env file ${p} (kept in ${runDir})`)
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
 * manifest, then the masked copy (with `values` written over it) replaces it, keeping its mode. A tracked one is left.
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
        if (inGit?.has(path)) {
          tracked.push(path)
          continue
        }
        const st = lstatSync(path)
        const link = st.isSymbolicLink() ? readlinkSync(path) : undefined
        let text = ''
        try {
          // The runner reads the real file (a link's target too, at most 1 MiB) only to mask it.
          if (statSync(path).size <= 1024 * 1024) text = readFileSync(path, 'utf8')
        } catch {
          text = ''
        }
        const stored = join(runDir, `${entries.length}`)
        if (link === undefined) writeFileSync(stored, readFileSync(path), { mode: 0o600, flag: 'wx' })
        else writeFileSync(stored, '', { mode: 0o600, flag: 'wx' })
        entries.push({ path, stored, mode: link === undefined ? st.mode & 0o7777 : 0o600, ...(link !== undefined ? { link } : {}) })
        // Recorded before the file changes: a crash from here on is undone at the next start.
        writeManifest(runDir, entries)
        const copy = withCheckValues(maskEnvText(text), values ?? [])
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
export const CHECK_ENV_NOTE =
  'การตรวจอาจต้องใช้ค่าใน "ค่าสำหรับการตรวจ" (Environment for checks) ในโปรไฟล์การพัฒนาของ repository: ไฟล์ .env ถูกปิดค่าไว้ระหว่างที่ runner ทำงาน / A check may need a value in Environment for checks (the repository\'s dev profile): .env files are masked while the runner works.'
