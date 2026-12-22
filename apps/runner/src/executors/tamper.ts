import { chmodSync, lstatSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { envFilesUnder } from '../env-mask.js'

/**
 * Re-review of PR #236, B1-R (defence in depth): what no agent of a run may change, looked at after every Codex turn
 * and when it ends, whatever the gate decided: the worktree's git config and hooks (and the files that point git
 * elsewhere), its .env files, and places outside the folders Codex's sandbox may write (the runner's Codex home, the
 * runner user's shell and git settings, the runner's own folder). A change stops the run; git's config and hooks are
 * put back as they were, so the runner's own git calls never run what the agent planted.
 */

type Entry = { sig: string; content?: Buffer; mode?: number; restore: boolean }

const MAX_KEEP = 1 << 20

function sigOf(p: string): { sig: string; content?: Buffer; mode?: number } {
  let st
  try {
    st = lstatSync(p)
  } catch {
    return { sig: '-' }
  }
  if (st.isSymbolicLink()) {
    let to = ''
    try {
      to = readlinkSync(p)
    } catch {
      /* gone meanwhile */
    }
    return { sig: `l:${to}` }
  }
  if (st.isDirectory()) return { sig: `d:${st.mode}` }
  let content: Buffer | undefined
  if (st.isFile() && st.size <= MAX_KEEP) {
    try {
      content = readFileSync(p)
    } catch {
      /* unreadable: the signature still tells a change */
    }
  }
  return { sig: `f:${st.size}:${st.mtimeMs}:${st.ino}:${st.mode}:${content ? content.toString('base64').length : ''}`, ...(content ? { content } : {}), mode: st.mode & 0o7777 }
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
  /** The paths changed since the snapshot (added, removed or changed). */
  changed(): string[]
  /** Puts back what can be put back (git config and hooks): the paths it restored or removed. */
  restore(paths: string[]): string[]
}

export function watchProtected(o: { worktree: string; envRoots: string[]; outside: string[] }): ProtectedWatch {
  const gitDirs = gitDirsOf(o.worktree)
  // Git's own files, restored on a change.
  const gitFiles = (): string[] => [
    join(o.worktree, '.git'),
    ...gitDirs.flatMap((g) => [join(g, 'config'), join(g, 'config.worktree'), join(g, 'commondir'), join(g, 'gitdir'), join(g, 'info', 'attributes'), join(g, 'hooks'), ...listed(join(g, 'hooks'))]),
  ]
  const envFiles = (): string[] => o.envRoots.flatMap((r) => envFilesUnder(r) ?? [])
  const outside = (): string[] => o.outside.flatMap((p) => [p, ...(lstatSafeDir(p) ? listed(p) : [])])
  const take = (): Map<string, Entry> => {
    const m = new Map<string, Entry>()
    for (const p of gitFiles()) m.set(p, { ...sigOf(p), restore: true })
    for (const p of envFiles()) m.set(p, { ...sigOf(p), restore: false })
    for (const p of outside()) m.set(p, { ...sigOf(p), restore: false })
    return m
  }
  const before = take()
  return {
    changed() {
      const now = take()
      const out: string[] = []
      for (const [p, e] of now) if ((before.get(p)?.sig ?? '-') !== e.sig) out.push(p)
      for (const [p, e] of before) if (!now.has(p) && e.sig !== '-' && sigOf(p).sig !== e.sig) out.push(p)
      return [...new Set(out)]
    },
    restore(paths) {
      const done: string[] = []
      const hooksDirs = gitDirs.map((g) => join(g, 'hooks'))
      for (const p of paths) {
        const was = before.get(p)
        const isGit = was?.restore || hooksDirs.some((h) => p.startsWith(h + '/'))
        if (!isGit) continue
        try {
          if (!was || was.sig === '-') {
            rmSync(p, { recursive: true, force: true })
            done.push(p)
          } else if (was.content) {
            rmSync(p, { force: true })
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

const lstatSafeDir = (p: string): boolean => {
  try {
    return lstatSync(p).isDirectory()
  } catch {
    return false
  }
}
