import type { DetectedRepo } from '@yoda/shared'
import { HostError, type CodeHost, type HostRepoRef } from '../code-hosts/host.js'
import { secretLikePath } from '../secretary/repo-tools.js'
import { analyzeRepoIsolated, ParseRefused } from './parse-isolated.js'
import { fileRole, LOCK_ROLES, type AnalyzeInput, type FileRole, type RepoFindings } from './parse.js'

export { apiRefs, cleanUrl, fileRole, graphqlNames, gradleRootName, lockVersions, parseGradle, parsePackageJson, parsePom, urlsIn, type FileRole } from './parse.js'

/**
 * Relation detection, the reading half (docs/design/2026-12-19-cross-project.md §4.4, D3): which files of a linked
 * repository to read, read within limits, then parsed in a worker thread (parse.ts, parse-isolated.ts). Only
 * dependency names, versions, addresses and GraphQL type names are kept; secret-looking files are never read (the
 * chat repository tools' list), except the committed `.env` example files, of which only the host names of
 * address-like keys are kept (§4.4 table).
 *
 * Limits (security review of PR #211, M3): 60 files, of which at most 10 lock files and 15 GraphQL files; 8 MB a lock
 * file, 512 KB a package.json, 256 KB any other file; 16 MB read per repository in all; 90 seconds of reading.
 */

/** Folders never walked: dependencies, build output, tests and documentation. */
const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'target', 'out', '.nuxt', '.output', '.next', 'vendor', 'coverage', '.gradle', '.idea', '.vscode',
  'test', 'tests', '__tests__', 'e2e', 'fixtures', '__fixtures__', 'docs', 'doc', 'public', 'static', 'assets', '.github', '.gitlab', '.yarn', 'tmp',
])
/** How deep the walk goes (root = 0), how many folders it lists and files it reads per repository. */
export const SCAN_MAX_DEPTH = 5
export const SCAN_MAX_DIRS = 80
export const SCAN_MAX_FILES = 60
export const SCAN_MAX_LOCKS = 10
export const SCAN_MAX_GRAPHQL = 15
/** Bytes read per repository in all, and how long the reading may take. */
export const SCAN_MAX_BYTES = 16 * 1024 * 1024
export const SCAN_READ_MS = 90_000
const NPM_MAX_BYTES = 512 * 1024
const OTHER_MAX_BYTES = 256 * 1024
/** Lock files of a large monorepo run to a few megabytes. */
const LOCK_MAX_BYTES = 8 * 1024 * 1024

/* ---------- one repository ---------- */

export type ScanHost = Pick<CodeHost, 'readFile'> & Partial<Pick<CodeHost, 'listDir'>>

/** Root files read when the host cannot list folders. */
const ROOT_FALLBACK = ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'codegen.ts', 'codegen.yml', '.graphqlrc', '.graphqlrc.yml', '.env.example', 'nuxt.config.ts']

/** The files of a repository the detection reads, by walking its folders (bounded); and whether the walk was cut. */
export async function findFiles(host: ScanHost, repo: HostRepoRef, ref: string): Promise<{ files: string[]; cut: boolean }> {
  if (!host.listDir) return { files: ROOT_FALLBACK, cut: true }
  const files: string[] = []
  const queue: { dir: string; depth: number }[] = [{ dir: '', depth: 0 }]
  let listed = 0
  let cut = false
  while (queue.length) {
    const { dir, depth } = queue.shift()!
    if (listed >= SCAN_MAX_DIRS) {
      cut = true
      break
    }
    listed++
    let res
    try {
      res = await host.listDir(repo, dir, ref, 200)
    } catch (err) {
      if (err instanceof HostError && err.code === 'not_found') continue
      throw err
    }
    if (res.truncated) cut = true
    for (const e of res.entries) {
      const path = e.path.replace(/^\/+/, '')
      const base = path.slice(path.lastIndexOf('/') + 1)
      if (e.type === 'dir') {
        if (depth + 1 <= SCAN_MAX_DEPTH && !SKIP_DIRS.has(base.toLowerCase()) && !base.startsWith('.')) queue.push({ dir: path, depth: depth + 1 })
      } else if (fileRole(path)) files.push(path)
    }
  }
  return { files, cut }
}

/** The order files are read in (manifests before contracts), so the file cap drops contracts first. */
const ROLE_ORDER: FileRole[] = ['npm', 'pom', 'gradle', 'gradle-settings', 'codegen', 'generator', 'env', 'config', 'pnpm-lock', 'npm-lock', 'yarn-lock', 'graphql', 'openapi', 'proto']

export type ScanRepoInput = { repoId: string; repoPath: string; webUrl: string; hostKey: string; ref: string | null; repo: HostRepoRef }
export type ScanOptions = {
  /** The job's signal: an expired or stopped job stops reading. */
  signal?: AbortSignal
  /** Parses the files (the worker by default). */
  analyze?: (input: AnalyzeInput) => Promise<RepoFindings>
  /** Reading time limit (tests). */
  readMs?: number
}

const maxBytes = (role: FileRole) => (LOCK_ROLES.includes(role) ? LOCK_MAX_BYTES : role === 'npm' ? NPM_MAX_BYTES : OTHER_MAX_BYTES)

/** Looks at one repository: what it publishes, what it uses, the APIs it points at and the contracts it holds. */
export async function scanRepo(host: ScanHost, input: ScanRepoInput, opts: ScanOptions = {}): Promise<DetectedRepo> {
  const base: DetectedRepo = { repoId: input.repoId, repoPath: input.repoPath, hostKey: input.hostKey, webUrl: input.webUrl, published: [], uses: [], apiRefs: [], apiKinds: [], apiNames: [], files: [], problem: null }
  if (!input.ref) return { ...base, problem: 'no_default_branch' }
  let found
  try {
    found = await findFiles(host, input.repo, input.ref)
  } catch {
    return { ...base, problem: 'host_unavailable' }
  }
  const candidates = found.files
    .filter((p) => fileRole(p) === 'env' || !secretLikePath(p))
    .sort((a, b) => ROLE_ORDER.indexOf(fileRole(a)!) - ROLE_ORDER.indexOf(fileRole(b)!) || a.split('/').length - b.split('/').length || a.localeCompare(b))
  const files: { path: string; text: string }[] = []
  const count = { locks: 0, graphql: 0, bytes: 0 }
  let cut = found.cut
  const deadline = Date.now() + (opts.readMs ?? SCAN_READ_MS)
  for (const path of candidates) {
    if (files.length >= SCAN_MAX_FILES) break
    if (opts.signal?.aborted || Date.now() > deadline || count.bytes >= SCAN_MAX_BYTES) {
      cut = true
      break
    }
    const role = fileRole(path)!
    if (role === 'openapi' || role === 'proto') {
      // Their presence is the fact: never read.
      files.push({ path, text: '' })
      continue
    }
    if (role === 'graphql' && ++count.graphql > SCAN_MAX_GRAPHQL) continue
    if (LOCK_ROLES.includes(role) && ++count.locks > SCAN_MAX_LOCKS) continue
    const max = Math.min(maxBytes(role), SCAN_MAX_BYTES - count.bytes)
    try {
      const text = await host.readFile(input.repo, path, input.ref, max)
      if (text.includes('\u0000') || text.length > max) continue
      count.bytes += text.length
      files.push({ path, text })
    } catch (err) {
      if (!(err instanceof HostError && (err.code === 'not_found' || err.code === 'bad_request'))) {
        if (!files.length) return { ...base, problem: 'host_unavailable' }
      }
    }
  }
  const out: DetectedRepo = { ...base, files: files.map((f) => f.path) }
  const analyze = opts.analyze ?? ((i: AnalyzeInput) => analyzeRepoIsolated(i, { signal: opts.signal }))
  const why = (err: unknown) => (err instanceof ParseRefused ? err.message : 'parse_failed')
  const isLock = (f: { path: string }) => LOCK_ROLES.includes(fileRole(f.path)!)
  if (!files.some(isLock)) {
    try {
      Object.assign(out, await analyze({ files, repoPath: input.repoPath }))
    } catch (err) {
      return { ...out, problem: why(err) }
    }
  } else {
    // The manifests first, without the lock files (re-review of PR #211, N3): a lock file too large or too slow to
    // parse then costs only the resolved versions, not what the repository publishes and uses.
    let withoutLocks: RepoFindings
    try {
      withoutLocks = await analyze({ files: files.filter((f) => !isLock(f)), repoPath: input.repoPath })
    } catch (err) {
      return { ...out, problem: why(err) }
    }
    try {
      Object.assign(out, await analyze({ files, repoPath: input.repoPath }))
    } catch (err) {
      if (why(err) === 'parse_stopped') return { ...out, problem: 'parse_stopped' }
      Object.assign(out, withoutLocks, { problem: 'lock_skipped' })
    }
  }
  if (cut && !out.published.length && !out.uses.length) out.problem = 'partly_read'
  return out
}

/**
 * A push's look waits this long (security review of PR #211, L3): with one look running and one queued per project
 * (`stately`), a burst of pushes (a dependency bot) is one look, not one per push, and the code host's request budget
 * is spent once.
 */
export const RELATIONS_SCAN_DEBOUNCE_SECONDS = 600

/** True when a push changed a file the detection reads (a manifest, lock file, codegen config, contract): look again. */
export function touchesRelationFiles(paths: readonly string[]): boolean {
  return paths.some((p) => fileRole(p) !== null)
}
