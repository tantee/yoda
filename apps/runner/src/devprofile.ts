import { DevProfile, type RunTests } from '@yoda/shared'
import { parse } from 'yaml'
import { fileAtRef, filesAtRef, type Workspace } from './git.js'

/** Where the profile may live in a repository, first found wins. */
export const DEV_PROFILE_FILES = ['.yoda/dev.yml', '.yoda/dev.yaml', '.yoda/dev.json'] as const

export type LoadedProfile = { profile: DevProfile | null; source: RunTests['profile']; problem?: string }

/**
 * The repository's dev profile (large projects D11): `.yoda/dev.yml` as it is on the default branch (`base`, e.g.
 * `origin/main`), never the worktree's copy, which the agent could change before the runner runs its commands; else the
 * project's setting from core; else none. A file that does not parse or validate is reported and the setting is used.
 */
export async function loadDevProfile(ws: Pick<Workspace, 'dir' | 'gitDir'>, base: string, fromSettings: DevProfile | null | undefined): Promise<LoadedProfile> {
  // One `ls-tree` finds which of the files exist, so a repository without a profile costs one git call.
  const present = new Set(await filesAtRef(ws, base, '.yoda'))
  for (const path of DEV_PROFILE_FILES) {
    if (!present.has(path)) continue
    const text = await fileAtRef(ws, base, path)
    if (text === null) continue
    try {
      const parsed = DevProfile.safeParse(path.endsWith('.json') ? JSON.parse(text) : parse(text))
      if (parsed.success) return { profile: parsed.data, source: 'repo' }
      return { ...fallback(fromSettings), problem: `${path}: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'} ${i.message}`).join('; ')}` }
    } catch (err) {
      return { ...fallback(fromSettings), problem: `${path}: ${err instanceof Error ? err.message : String(err)}` }
    }
  }
  return fallback(fromSettings)
}

const fallback = (fromSettings: DevProfile | null | undefined): LoadedProfile =>
  fromSettings ? { profile: fromSettings, source: 'settings' } : { profile: null, source: 'none' }

/** Does a changed file fall under one of the profile's UI paths (`dir/**`, `*.vue`, a prefix)? */
export function touchesUi(profile: DevProfile | null, files: string[]): boolean {
  const globs = profile?.ui ?? []
  if (!globs.length) return false
  const res = globs.map(globToRegExp)
  return files.some((f) => res.some((re) => re.test(f)))
}

function globToRegExp(glob: string): RegExp {
  let out = ''
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!
    if (c === '*' && glob[i + 1] === '*') {
      out += '.*'
      i++
      if (glob[i + 1] === '/') i++
    } else if (c === '*') out += '[^/]*'
    else if (c === '?') out += '[^/]'
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  // A plain directory name stands for everything under it.
  return new RegExp(`^${out}${/[*?]/.test(glob) ? '' : '(/.*)?'}$`)
}
