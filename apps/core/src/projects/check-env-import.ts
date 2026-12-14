import { ENV_IMPORT_DIRS, ENV_IMPORT_PARENTS, importRows, isEnvExampleName, isRealEnvName, parseEnvText, type CheckEnvImport, type EnvEntry } from '@yoda/shared'
import { HostError, type CodeHost, type HostRepoRef } from '../code-hosts/host.js'

/** At most this many folders listed and files read for one import. */
const MAX_DIRS = 40
const MAX_FILES = 20
const MAX_BYTES = 64 * 1024

/**
 * 1.87.0: Import for the environment for checks. The repository's committed example files (`.env.example`,
 * `.env.sample`, `.env.template`, `.env.dist`) at its default branch, in the root, common folders and one level under
 * `apps/`, `packages/` and `services/`, read through the code host Yoda already uses; a real .env file committed by
 * mistake is read too, so the page can warn about it. Never the runner's files, and nothing goes to the AI. Values
 * that look secret are blanked here (`importRows`): they never leave core. Nothing is stored: the person saves.
 */
export async function checkEnvImport(host: Pick<CodeHost, 'readFile' | 'listDir'>, repo: HostRepoRef, ref: string | null, existing: readonly EnvEntry[]): Promise<CheckEnvImport> {
  if (!ref) return { rows: [], files: [], realFiles: [], problem: 'no_default_branch' }
  const list = async (dir: string) => {
    if (!host.listDir) return dir ? null : { entries: [...['.env.example', '.env.sample', '.env.template', '.env.dist', '.env'].map((p) => ({ path: p, type: 'file' as const }))] }
    try {
      return await host.listDir(repo, dir, ref, 200)
    } catch (err) {
      if (err instanceof HostError && err.code === 'not_found') return null
      throw err
    }
  }
  let failed = false
  const dirs: string[] = ['', ...ENV_IMPORT_DIRS]
  try {
    for (const parent of ENV_IMPORT_PARENTS) {
      const sub = await list(parent)
      for (const e of sub?.entries ?? []) if (e.type === 'dir' && dirs.length < MAX_DIRS) dirs.push(e.path.replace(/^\/+/, ''))
    }
  } catch {
    failed = true
  }
  const candidates: { path: string; real: boolean }[] = []
  for (const dir of dirs.slice(0, MAX_DIRS)) {
    let listed
    try {
      listed = await list(dir)
    } catch {
      failed = true
      continue
    }
    for (const e of listed?.entries ?? []) {
      if (e.type !== 'file') continue
      const path = e.path.replace(/^\/+/, '')
      const base = path.slice(path.lastIndexOf('/') + 1)
      if (isEnvExampleName(base)) candidates.push({ path, real: false })
      else if (isRealEnvName(base)) candidates.push({ path, real: true })
    }
  }
  // Example files first, the root before folders: their values are the ones offered.
  candidates.sort((a, b) => Number(a.real) - Number(b.real) || a.path.split('/').length - b.path.split('/').length || a.path.localeCompare(b.path))
  const found: { source: string; real: boolean; entries: EnvEntry[] }[] = []
  const realFiles: string[] = []
  for (const c of candidates.slice(0, MAX_FILES)) {
    let text: string
    try {
      text = await host.readFile(repo, c.path, ref, MAX_BYTES)
    } catch (err) {
      if (!(err instanceof HostError && (err.code === 'not_found' || err.code === 'bad_request'))) failed = true
      continue
    }
    if (text.includes('\u0000')) continue
    if (c.real) realFiles.push(c.path)
    found.push({ source: c.path, real: c.real, entries: parseEnvText(text) })
  }
  const files = found.map((f) => f.source)
  return { rows: importRows(found, existing), files, realFiles, problem: failed && !files.length ? 'host_unavailable' : null }
}
