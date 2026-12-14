import { createHash } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { BASELINE_LIMITS, isSafeRelPath } from '@yoda/shared'

/**
 * 1.83.0: fetching a skill, agent or plugin from GitHub at a pinned commit (design D2: core fetches it once, runners get
 * the same bytes from core and never install from the internet). Only public repositories on github.com.
 */

export type FetchedFile = { path: string; content: Buffer }
export class SourceError extends Error {
  constructor(readonly code: 'not_found' | 'too_large' | 'unreachable' | 'bad_archive' | 'bad_marketplace', message: string) {
    super(message)
    this.name = 'SourceError'
  }
}

export type SourceDeps = { fetch: typeof fetch; githubApiUrl?: string; codeloadUrl?: string }

export const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')

/** A branch, tag or `HEAD` of `repo`, as its 40-hex commit. A commit is returned as it is. */
export async function resolveCommit(deps: SourceDeps, repo: string, ref: string): Promise<string> {
  if (/^[0-9a-f]{40}$/.test(ref)) return ref
  const api = deps.githubApiUrl ?? 'https://api.github.com'
  let res: Response
  try {
    res = await deps.fetch(`${api}/repos/${repo}/commits/${encodeURIComponent(ref)}`, { headers: { accept: 'application/vnd.github.sha' } })
  } catch {
    throw new SourceError('unreachable', `GitHub could not be reached for ${repo}`)
  }
  if (res.status === 404 || res.status === 422) throw new SourceError('not_found', `${repo}@${ref} was not found`)
  if (!res.ok) throw new SourceError('unreachable', `GitHub answered ${res.status} for ${repo}@${ref}`)
  const sha = (await res.text()).trim()
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new SourceError('unreachable', `GitHub did not name a commit for ${repo}@${ref}`)
  return sha
}

/** Reads a ustar archive (GNU long names and pax `path` records too): regular files only. */
export function untar(buf: Buffer): FetchedFile[] {
  const out: FetchedFile[] = []
  let off = 0
  let longName: string | null = null
  let paxPath: string | null = null
  const str = (b: Buffer) => b.toString('utf8').replace(/\0.*$/s, '')
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512)
    if (h.every((x) => x === 0)) break
    const size = parseInt(str(h.subarray(124, 136)).trim() || '0', 8)
    if (!Number.isFinite(size) || size < 0) throw new SourceError('bad_archive', 'a bad size in the archive')
    const type = String.fromCharCode(h[156] || 48)
    const prefix = str(h.subarray(345, 500))
    const name = paxPath ?? longName ?? (prefix ? `${prefix}/${str(h.subarray(0, 100))}` : str(h.subarray(0, 100)))
    const body = buf.subarray(off + 512, off + 512 + size)
    off += 512 + Math.ceil(size / 512) * 512
    if (type === 'L') {
      longName = str(body)
      continue
    }
    if (type === 'x') {
      const m = /\d+ path=([^\n]*)\n/.exec(body.toString('utf8'))
      paxPath = m ? m[1]! : null
      continue
    }
    if (type === 'g') continue
    longName = null
    paxPath = null
    if (type === '0' || type === '\0' || type === '7') out.push({ path: name, content: Buffer.from(body) })
  }
  return out
}

/**
 * The files under `path` of `repo` at `commit` (`path` '' for the whole repository; a file path for one file), with
 * the folder taken off their paths. Over the limits: `too_large`.
 */
export async function fetchTree(deps: SourceDeps, repo: string, commit: string, path: string): Promise<FetchedFile[]> {
  const base = deps.codeloadUrl ?? 'https://codeload.github.com'
  let res: Response
  try {
    res = await deps.fetch(`${base}/${repo}/tar.gz/${commit}`)
  } catch {
    throw new SourceError('unreachable', `GitHub could not be reached for ${repo}`)
  }
  if (res.status === 404) throw new SourceError('not_found', `${repo}@${commit.slice(0, 8)} was not found`)
  if (!res.ok) throw new SourceError('unreachable', `GitHub answered ${res.status} for ${repo}`)
  let tar: Buffer
  try {
    tar = gunzipSync(Buffer.from(await res.arrayBuffer()), { maxOutputLength: 512 * 1024 * 1024 })
  } catch {
    throw new SourceError('bad_archive', `the archive of ${repo} could not be read`)
  }
  const want = path.replace(/^\/+|\/+$/g, '')
  const files: FetchedFile[] = []
  let bytes = 0
  for (const f of untar(tar)) {
    // GitHub's archives have one top folder (`<repo>-<sha>/`).
    const rel = f.path.split('/').slice(1).join('/')
    let inner: string
    if (!want) inner = rel
    else if (rel === want) inner = want.split('/').pop()!
    else if (rel.startsWith(want + '/')) inner = rel.slice(want.length + 1)
    else continue
    if (!inner || !isSafeRelPath(inner)) continue
    if (f.content.length > BASELINE_LIMITS.fileBytes) throw new SourceError('too_large', `${inner} is larger than ${BASELINE_LIMITS.fileBytes} bytes`)
    bytes += f.content.length
    files.push({ path: inner, content: f.content })
    if (files.length > BASELINE_LIMITS.itemFiles || bytes > BASELINE_LIMITS.itemBytes) throw new SourceError('too_large', `${repo}/${want} is larger than an item may be`)
  }
  if (!files.length) throw new SourceError('not_found', `${repo}@${commit.slice(0, 8)} has nothing at ${want || '/'}`)
  return files
}

/** A plugin's entry in a marketplace: where its files are, and the fields a non-strict entry adds to its manifest. */
export type MarketplacePlugin = { repo: string; commit: string | null; ref: string | null; path: string; entry: Record<string, unknown> }

/** Finds `name` in `repo`'s `.claude-plugin/marketplace.json` at `commit`. */
export async function marketplacePlugin(deps: SourceDeps, repo: string, commit: string, name: string): Promise<MarketplacePlugin> {
  const [file] = await fetchTree(deps, repo, commit, '.claude-plugin/marketplace.json')
  let doc: { plugins?: unknown }
  try {
    doc = JSON.parse(file!.content.toString('utf8')) as { plugins?: unknown }
  } catch {
    throw new SourceError('bad_marketplace', `${repo}'s marketplace.json is not JSON`)
  }
  const entry = (Array.isArray(doc.plugins) ? doc.plugins : []).find((p): p is Record<string, unknown> => !!p && typeof p === 'object' && (p as { name?: unknown }).name === name)
  if (!entry) throw new SourceError('not_found', `${repo}'s marketplace has no plugin "${name}"`)
  const src = entry.source
  if (typeof src === 'string') {
    const path = src.replace(/^\.\//, '').replace(/\/+$/, '')
    if (path && !isSafeRelPath(path)) throw new SourceError('bad_marketplace', `the plugin "${name}" has a bad path`)
    return { repo, commit, ref: null, path, entry }
  }
  if (src && typeof src === 'object') {
    const s = src as Record<string, unknown>
    const url = typeof s.url === 'string' ? s.url : null
    const gh = typeof s.repo === 'string' ? s.repo : url ? /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(\.git)?\/?$/.exec(url)?.[1] ?? null : null
    if (!gh) throw new SourceError('bad_marketplace', `the plugin "${name}" is not on GitHub`)
    const sha = typeof s.sha === 'string' && /^[0-9a-f]{40}$/.test(s.sha) ? s.sha : null
    const ref = typeof s.ref === 'string' ? s.ref : null
    const path = typeof s.path === 'string' ? s.path.replace(/^\.\//, '').replace(/\/+$/, '') : ''
    return { repo: gh, commit: sha, ref, path, entry }
  }
  throw new SourceError('bad_marketplace', `the plugin "${name}" has no source`)
}

