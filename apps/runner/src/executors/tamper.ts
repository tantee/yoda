import { createHash } from 'node:crypto'
import { chmodSync, closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { ENV_SCAN_LIMIT, envFilesUnder } from '../env-mask.js'
import type { ExecutorResult } from './types.js'

/**
 * Re-review of PR #236, B1-R (defence in depth): what no agent of a run may change, looked at after every agent turn
 * and when the run ends, whatever the gate decided (Codex and OpenCode alike):
 * - the worktree's git config and hooks, and the files that point git elsewhere (`HEAD`, `commondir`, `gitdir`,
 *   `objects/info/alternates`, `info/attributes`, `.gitmodules`);
 * - its .env files;
 * - places outside the folders the agent may write: the runner's own folder (`~/.config/yoda-runner`), the agent's
 *   home settings, the runner user's shell and git settings.
 *
 * Re-review 2, M1: compared by content (SHA-256 of every file, of every watched folder's listing), never by size,
 * time or inode, which a command can put back. A change stops the run; git's files are put back as they were, so the
 * runner's own git calls never run what the agent planted.
 */

type Entry = { sig: string; content?: Buffer; mode?: number; restore: boolean }

/** Files up to this size are kept to be put back; every file is hashed whatever its size. */
const MAX_KEEP = 1 << 20

function hashFile(p: string): string | null {
  let fd = -1
  try {
    fd = openSync(p, 'r')
    const h = createHash('sha256')
    const buf = Buffer.allocUnsafe(1 << 16)
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null)
      if (n <= 0) break
      h.update(buf.subarray(0, n))
    }
    return h.digest('hex')
  } catch {
    return null
  } finally {
    if (fd >= 0) closeSync(fd)
  }
}

/** A folder's listing: its names and their kinds, sorted, hashed. */
function hashListing(p: string): string {
  try {
    const names = readdirSync(p, { withFileTypes: true }).map((e) => `${e.isDirectory() ? 'd' : e.isSymbolicLink() ? 'l' : e.isFile() ? 'f' : 'o'}:${e.name}`)
    return createHash('sha256').update(names.sort().join('\0')).digest('hex')
  } catch {
    return 'unreadable'
  }
}

/** `listing`: a folder's signature is its listing (a watched folder); else a folder is only a folder. */
function sigOf(p: string, listing: boolean): { sig: string; content?: Buffer; mode?: number; readableFile?: boolean } {
  let st
  try {
    st = lstatSync(p)
  } catch {
    return { sig: '-' }
  }
  const mode = st.mode & 0o7777
  if (st.isSymbolicLink()) {
    let to = ''
    try {
      to = readlinkSync(p)
    } catch {
      /* gone meanwhile */
    }
    return { sig: `l:${to}` }
  }
  if (st.isDirectory()) return { sig: `d:${mode}:${listing ? hashListing(p) : ''}` }
  if (!st.isFile()) return { sig: `o:${st.mode}` }
  let content: Buffer | undefined
  if (st.size <= MAX_KEEP) {
    try {
      content = readFileSync(p)
    } catch {
      /* unreadable: hashed below or not at all */
    }
  }
  const hash = content ? createHash('sha256').update(content).digest('hex') : hashFile(p)
  return { sig: `f:${mode}:${hash ?? 'unreadable'}`, ...(content ? { content } : {}), mode, readableFile: hash !== null }
}

/** The git folders of a worktree: its own (`.git`, or what a `.git` file points to) and the common one. */
export function gitDirsOf(worktree: string): string[] {
  const dot = join(worktree, '.git')
  try {
    const st = lstatSync(dot)
    if (st.isDirectory()) return [dot]
    if (!st.isFile()) return []
    const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dot, 'utf8'))
    if (!m) return []
    const own = resolve(worktree, m[1]!.trim())
    const out = [own]
    try {
      const c = readFileSync(join(own, 'commondir'), 'utf8').trim()
      if (c) out.push(isAbsolute(c) ? c : resolve(own, c))
    } catch {
      /* not a linked worktree */
    }
    return out
  } catch {
    return []
  }
}

const listed = (dir: string): string[] => {
  try {
    return readdirSync(dir).map((n) => join(dir, n))
  } catch {
    return []
  }
}

export type ProtectedWatch = {
  /** A failed baseline or recheck stops the run even if no known path changed. */
  readonly envProblem: string | null
  /** The paths changed since the snapshot (added, removed or changed). */
  changed(): string[]
  /** Puts back what can be put back (git's files): the paths it restored or removed. */
  restore(paths: string[]): string[]
}

type WatchOptions = { worktree: string; envRoots: string[]; outside: string[] }

export function watchProtected(o: WatchOptions): ProtectedWatch {
  const gitDirs = gitDirsOf(o.worktree)
  const hooksDirs = gitDirs.map((g) => join(g, 'hooks'))
  // Git's own files, restored on a change.
  const gitFiles = (): [string, boolean][] => [
    [join(o.worktree, '.git'), false],
    [join(o.worktree, '.gitmodules'), false],
    ...gitDirs.flatMap((g): [string, boolean][] => [
      ...['HEAD', 'config', 'config.worktree', 'commondir', 'gitdir', join('info', 'attributes'), join('objects', 'info', 'alternates')].map((f): [string, boolean] => [join(g, f), false]),
      [join(g, 'hooks'), true],
      ...listed(join(g, 'hooks')).map((f): [string, boolean] => [f, true]),
    ]),
  ]
  let envProblem: string | null = null
  // Keep checking the last known files if a later scan fails. Git restoration must still run in that case.
  const envFiles = new Map<string, string[]>()
  // A watched folder outside: its listing, and the content of what it holds (not deeper: an agent's home writes its
  // own sessions below).
  const outside = (): [string, boolean][] => o.outside.flatMap((p): [string, boolean][] => [[p, true], ...(isDir(p) ? listed(p).map((c): [string, boolean] => [c, false]) : [])])
  const take = (): Map<string, Entry> => {
    const m = new Map<string, Entry>()
    for (const [p, l] of gitFiles()) m.set(p, { ...sigOf(p, l), restore: true })
    for (const root of o.envRoots) {
      const files = envFilesUnder(root)
      if (files === null) envProblem ??= `the runner could not check every .env file under ${root} (unreadable folder or more than ${ENV_SCAN_LIMIT} entries)`
      else envFiles.set(root, files)
    }
    for (const files of envFiles.values()) {
      for (const p of files) {
        const { sig, readableFile } = sigOf(p, false)
        if (!readableFile) envProblem ??= `the runner could not check a .env file at ${p}`
        m.set(p, { sig, restore: false })
      }
    }
    for (const [p, l] of outside()) if (!m.has(p)) m.set(p, { ...sigOf(p, l), restore: false })
    return m
  }
  const before = take()
  return {
    get envProblem() {
      return envProblem
    },
    changed() {
      const now = take()
      const out: string[] = []
      for (const [p, e] of now) if ((before.get(p)?.sig ?? '-') !== e.sig) out.push(p)
      for (const [p, e] of before) if (!now.has(p) && e.sig !== '-') out.push(p)
      return [...new Set(out)]
    },
    restore(paths) {
      const done: string[] = []
      for (const p of paths) {
        const was = before.get(p)
        const isGit = was?.restore || hooksDirs.some((h) => p.startsWith(h + '/'))
        if (!isGit) continue
        try {
          if (!was || was.sig === '-') {
            rmSync(p, { recursive: true, force: true })
            done.push(p)
          } else if (was.content) {
            rmSync(p, { recursive: true, force: true })
            writeFileSync(p, was.content)
            if (was.mode !== undefined) chmodSync(p, was.mode)
            done.push(p)
          }
        } catch {
          /* reported as changed either way */
        }
      }
      return done
    },
  }
}

const isDir = (p: string): boolean => {
  try {
    return lstatSync(p).isDirectory()
  } catch {
    return false
  }
}

/** The runner user's files an agent never changes (re-review 2, L3): its own folder, shell, git and login settings. */
export const runnerUserFiles = (home: string): string[] =>
  ['.config/yoda-runner', '.gitconfig', '.config/git', '.ssh/authorized_keys', '.ssh/config', '.ssh/rc', '.bashrc', '.bash_profile', '.bash_login', '.profile', '.zshrc', '.zprofile', '.zshenv', '.zlogin', '.npmrc', '.local/bin', '.config/systemd/user', 'Library/LaunchAgents'].map((f) => join(home, f))

/** A watch failure is local to the runner. No agent has asked Core to park the run on a question. */
export function watchRun(agent: string, stop: AbortController, options: WatchOptions) {
  const watch = watchProtected(options)
  const scanFailure = `${agent} could not verify .env protection. Check read permissions and reduce the entry count if needed. The limit is ${ENV_SCAN_LIMIT} per root, including subfolders.`
  const preflight: ExecutorResult | null = watch.envProblem
    ? { ok: false, needsHuman: false, summary: `${agent} could not be started: ${watch.envProblem}`, protectionFailure: scanFailure }
    : null
  const changed = new Set<string>()
  const inspect = () => {
    for (const path of watch.changed()) changed.add(path)
    return changed.size > 0 || !!watch.envProblem
  }
  return {
    preflight,
    onTurn() {
      if (!stop.signal.aborted && inspect()) stop.abort()
    },
    finish(denied: readonly string[]): ExecutorResult | null {
      // Always rescan after process exit. A SIGTERM handler can flush further edits or undo earlier ones.
      if (!inspect()) return null
      const paths = [...changed]
      const back = watch.restore(paths)
      const shown = paths.slice(0, 10).join(', ')
      const changes = paths.length ? `it changed what no agent may change (${shown}${paths.length > 10 ? ', …' : ''})` : null
      const why = [changes, watch.envProblem].filter(Boolean).join(' and ')
      const review = 'Check the worktree before it is used again.'
      return {
        ok: false,
        needsHuman: false,
        summary: `${agent} was stopped: ${why}${back.length ? `; the runner put back git's files (${back.length})` : ''}. ${review}`,
        protectionFailure: [watch.envProblem && scanFailure, changes && `${agent} changed protected files. ${review}`].filter(Boolean).join(' '),
        ...(denied.length ? { denied: [...denied] } : {}),
      }
    },
  }
}
