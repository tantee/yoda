import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'

/**
 * Work across projects phase C (core 1.112.0, docs/design/2026-12-19-cross-project.md §7.1, D7): the contract files of
 * projects this project uses (an active relation), sent by core in the pack. Core reads them through the other
 * project's code host connection (its contract globs only, secret-looking files never, secrets masked), so this run
 * never gets that project's repository. They are written read-only beside the worktree, like an upstream checkout.
 */
export type XpContracts = {
  projectId: string
  projectName: string
  relation: string
  repos: { repoPath: string; ref: string; files: { path: string; content: string }[]; missing: string[] }[]
}

const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'x'

/** A relative path that stays inside `root` (no absolute paths, no `..`, no NUL), else null. */
export function safeJoin(root: string, path: string): string | null {
  if (!path || path.includes('\0') || path.startsWith('/') || path.split(/[\\/]/).some((p) => p === '..')) return null
  const full = resolve(root, path)
  return full.startsWith(resolve(root) + sep) ? full : null
}

/** Writes each project's repositories into `<root>/<project>--<repo>/`, read-only. Returns one entry per repository. */
export async function writeXpContracts(
  root: string,
  contracts: XpContracts[],
): Promise<{ label: string; dir: string; ref: string; from: string; files: string[]; missing: string[] }[]> {
  const out: { label: string; dir: string; ref: string; from: string; files: string[]; missing: string[] }[] = []
  for (const c of contracts) {
    for (const r of c.repos) {
      const dir = join(root, `${slug(c.projectName)}--${slug(r.repoPath)}`)
      await mkdir(dir, { recursive: true })
      const files: string[] = []
      const missing = [...r.missing]
      for (const f of r.files) {
        const target = safeJoin(dir, f.path)
        if (!target) {
          missing.push(f.path)
          continue
        }
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, f.content, { mode: 0o444 })
        files.push(f.path)
      }
      out.push({
        label: `${c.projectName} / ${r.repoPath}`,
        dir,
        ref: r.ref,
        from: `the contract files project ${c.projectName} publishes (${c.relation.replace('_', ' ')}); not its repository`,
        files,
        missing,
      })
    }
  }
  return out
}
