import type { ContractKind, DetectedApiRef, DetectedDependency, DetectedPackage, DetectedRepo } from '@yoda/shared'
import { parse as parseYaml } from 'yaml'
import { HostError, type CodeHost, type HostRepoRef } from '../code-hosts/host.js'
import { secretLikePath } from '../secretary/repo-tools.js'

/**
 * Relation detection (docs/design/2026-12-19-cross-project.md §4.4, D3): plain parsers for the manifests, lock files,
 * codegen and generator configs, config files with API addresses and contract files of a linked repository. No AI.
 * Only dependency names, versions, addresses and GraphQL type names are kept; secret-looking files are never read
 * (the chat repository tools' list), except the committed `.env` example files, of which only the host names of
 * address-like keys are kept (§4.4 table).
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
const MANIFEST_MAX_BYTES = 512 * 1024
/** Lock files of a large monorepo run to a few megabytes. */
const LOCK_MAX_BYTES = 8 * 1024 * 1024
const CONTRACT_MAX_BYTES = 256 * 1024
const MAX_API_NAMES = 400

export type FileRole = 'npm' | 'npm-lock' | 'pnpm-lock' | 'yarn-lock' | 'pom' | 'gradle' | 'gradle-settings' | 'codegen' | 'generator' | 'env' | 'config' | 'graphql' | 'openapi' | 'proto'

/** What a file is to the detection, from its name; null for files it never reads. */
export function fileRole(path: string): FileRole | null {
  const base = path.slice(path.lastIndexOf('/') + 1)
  const lower = base.toLowerCase()
  if (lower === 'package.json') return 'npm'
  if (lower === 'package-lock.json' || lower === 'npm-shrinkwrap.json') return 'npm-lock'
  if (lower === 'pnpm-lock.yaml') return 'pnpm-lock'
  if (lower === 'yarn.lock') return 'yarn-lock'
  if (lower === 'pom.xml') return 'pom'
  if (lower === 'build.gradle' || lower === 'build.gradle.kts') return 'gradle'
  if (lower === 'settings.gradle' || lower === 'settings.gradle.kts') return 'gradle-settings'
  if (/^codegen\.(ts|js|mjs|cjs|ya?ml|json)$/.test(lower) || /^\.graphqlrc(\.(ya?ml|json|js|ts))?$/.test(lower) || /^graphql\.config\.(ts|js|ya?ml|json)$/.test(lower)) return 'codegen'
  if (lower === 'openapitools.json' || /^buf\.gen\.ya?ml$/.test(lower) || /^orval\.config\.(ts|js|mjs)$/.test(lower) || /^openapi-ts\.config\.(ts|js|mjs)$/.test(lower)) return 'generator'
  if (/^\.env\.(example|sample|template|dist)$/.test(lower)) return 'env'
  if (/^nuxt\.config\.(ts|js|mjs)$/.test(lower) || /^application(-[a-z0-9]+)?\.(ya?ml|properties)$/.test(lower)) return 'config'
  if (/\.(graphqls?|gql)$/.test(lower)) return 'graphql'
  if (/^(openapi|swagger)\.(ya?ml|json)$/.test(lower)) return 'openapi'
  if (lower.endsWith('.proto')) return 'proto'
  return null
}

const lineOf = (text: string, needle: RegExp | string): number | null => {
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    if (typeof needle === 'string' ? lines[i]!.includes(needle) : needle.test(lines[i]!)) return i + 1
  }
  return null
}
const clip = (s: string, n = 160) => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const dirOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '')

/* ---------- npm ---------- */

export type NpmManifest = { name: string | null; version: string | null; private: boolean; deps: { name: string; range: string; line: number | null }[] }

export function parsePackageJson(text: string): NpmManifest | null {
  let j: Record<string, unknown>
  try {
    j = JSON.parse(text) as Record<string, unknown>
  } catch {
    return null
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null
  const deps: NpmManifest['deps'] = []
  const seen = new Set<string>()
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const d = j[field]
    if (!d || typeof d !== 'object' || Array.isArray(d)) continue
    for (const [name, range] of Object.entries(d as Record<string, unknown>)) {
      if (typeof range !== 'string' || seen.has(name) || name.length > 214) continue
      seen.add(name)
      const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      deps.push({ name, range: clip(range, 100), line: lineOf(text, new RegExp(`"${esc}"\\s*:`)) })
    }
  }
  return {
    name: typeof j.name === 'string' ? j.name : null,
    version: typeof j.version === 'string' ? j.version : null,
    private: j.private === true,
    deps,
  }
}

/** Resolved versions from a lock file, by package name; `importer` is the package.json folder relative to the lock's. */
export function lockVersions(role: 'npm-lock' | 'pnpm-lock' | 'yarn-lock', text: string, importer: string): Map<string, string> {
  const out = new Map<string, string>()
  try {
    if (role === 'npm-lock') {
      const j = JSON.parse(text) as { packages?: Record<string, { version?: string }>; dependencies?: Record<string, { version?: string }> }
      const prefix = importer ? `${importer}/node_modules/` : 'node_modules/'
      for (const [k, v] of Object.entries(j.packages ?? {})) {
        if (typeof v?.version !== 'string') continue
        // The importer's own node_modules first, then the root's (hoisted).
        if (k.startsWith(prefix) && !k.slice(prefix.length).includes('/node_modules/')) out.set(k.slice(prefix.length), v.version)
      }
      for (const [k, v] of Object.entries(j.packages ?? {})) {
        if (typeof v?.version !== 'string' || !k.startsWith('node_modules/')) continue
        const name = k.slice('node_modules/'.length)
        if (!name.includes('/node_modules/') && !out.has(name)) out.set(name, v.version)
      }
      for (const [k, v] of Object.entries(j.dependencies ?? {})) if (typeof v?.version === 'string' && !out.has(k)) out.set(k, v.version)
    } else if (role === 'pnpm-lock') {
      const y = parseYaml(text, { maxAliasCount: 100 }) as { importers?: Record<string, Record<string, unknown>>; dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> }
      const block = y?.importers ? y.importers[importer || '.'] : importer ? undefined : y
      for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
        const d = (block as Record<string, unknown> | undefined)?.[field]
        if (!d || typeof d !== 'object') continue
        for (const [name, v] of Object.entries(d as Record<string, unknown>)) {
          const raw = typeof v === 'string' ? v : typeof v === 'object' && v && typeof (v as { version?: unknown }).version === 'string' ? (v as { version: string }).version : null
          // `2.4.0(vue@3.5.0)` → `2.4.0`; `link:../x` and workspace links have no version.
          const version = raw?.replace(/\(.*$/, '').trim()
          if (version && /^\d/.test(version)) out.set(name, version)
        }
      }
    } else {
      // yarn.lock (classic and berry): a header of `name@range` specs, then a `version` line.
      let names: string[] = []
      for (const line of text.split('\n')) {
        if (/^\S/.test(line) && line.trimEnd().endsWith(':')) {
          names = line
            .trimEnd()
            .slice(0, -1)
            .split(',')
            .map((s) => s.trim().replace(/^"|"$/g, ''))
            .map((spec) => spec.slice(0, spec.lastIndexOf('@') > 0 ? spec.lastIndexOf('@') : spec.length))
            .filter(Boolean)
        } else {
          const m = line.match(/^\s+version:?\s+"?([^"\s]+)"?/)
          if (m && names.length) {
            for (const n of names) if (!out.has(n)) out.set(n, m[1]!)
            names = []
          }
        }
      }
    }
  } catch {
    // An unreadable lock file resolves nothing.
  }
  return out
}

/* ---------- Maven and Gradle ---------- */

const tag = (xml: string, name: string): string | null => xml.match(new RegExp(`<${name}>\\s*([^<]+?)\\s*</${name}>`))?.[1] ?? null
const strip = (xml: string, name: string) => xml.replace(new RegExp(`<${name}>[\\s\\S]*?</${name}>`, 'g'), '')

export type MavenManifest = { coordinate: string | null; version: string | null; library: boolean; deps: { name: string; range: string | null; line: number | null }[] }

export function parsePom(text: string): MavenManifest {
  const noComments = text.replace(/<!--[\s\S]*?-->/g, '')
  const parent = noComments.match(/<parent>([\s\S]*?)<\/parent>/)?.[1] ?? ''
  const body = strip(strip(strip(strip(noComments, 'parent'), 'dependencyManagement'), 'build'), 'profiles')
  const ownXml = strip(strip(body, 'dependencies'), 'properties')
  const groupId = tag(ownXml, 'groupId') ?? tag(parent, 'groupId')
  const artifactId = tag(ownXml, 'artifactId')
  const props = new Map<string, string>()
  for (const m of (noComments.match(/<properties>([\s\S]*?)<\/properties>/)?.[1] ?? '').matchAll(/<([A-Za-z0-9_.-]+)>\s*([^<]*?)\s*<\/\1>/g)) props.set(m[1]!, m[2]!)
  const resolve = (v: string | null) => (v ? v.replace(/\$\{([^}]+)\}/g, (all, k: string) => props.get(k) ?? (k === 'project.version' ? (tag(ownXml, 'version') ?? all) : all)) : null)
  const deps: MavenManifest['deps'] = []
  for (const m of (body.match(/<dependencies>([\s\S]*?)<\/dependencies>/)?.[1] ?? '').matchAll(/<dependency>([\s\S]*?)<\/dependency>/g)) {
    const g = tag(m[1]!, 'groupId')
    const a = tag(m[1]!, 'artifactId')
    if (!g || !a) continue
    deps.push({ name: `${g}:${a}`, range: resolve(tag(m[1]!, 'version')), line: lineOf(text, `<artifactId>${a}</artifactId>`) })
  }
  const packaging = tag(ownXml, 'packaging') ?? 'jar'
  return {
    coordinate: groupId && artifactId ? `${groupId}:${artifactId}` : null,
    version: resolve(tag(ownXml, 'version') ?? tag(parent, 'version')),
    // An application builds a runnable jar (the Spring Boot plugin); a library or a parent pom is published to be used.
    library: !/spring-boot-maven-plugin/.test(noComments) && packaging !== 'war',
    deps,
  }
}

export type GradleManifest = { group: string | null; version: string | null; library: boolean; deps: { name: string; range: string | null; line: number | null }[] }

export function parseGradle(text: string): GradleManifest {
  const noComments = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')
  const deps: GradleManifest['deps'] = []
  const seen = new Set<string>()
  const re = /\b(?:implementation|api|compileOnly|runtimeOnly|testImplementation|annotationProcessor|kapt|ksp)\s*\(?\s*["']([A-Za-z0-9_.-]+):([A-Za-z0-9_.-]+)(?::([^"'@]+))?(?:@[a-z]+)?["']/g
  for (const m of noComments.matchAll(re)) {
    const name = `${m[1]}:${m[2]}`
    if (seen.has(name)) continue
    seen.add(name)
    deps.push({ name, range: m[3] ?? null, line: lineOf(text, `${m[1]}:${m[2]}`) })
  }
  return {
    group: noComments.match(/^\s*group\s*=\s*["']([^"']+)["']/m)?.[1] ?? null,
    version: noComments.match(/^\s*version\s*=\s*["']([^"']+)["']/m)?.[1] ?? null,
    library: /maven-publish|java-library|`java-library`/.test(noComments),
    deps,
  }
}

export function gradleRootName(settings: string): string | null {
  return settings.match(/rootProject\.name\s*=\s*["']([^"']+)["']/)?.[1] ?? null
}

/* ---------- API references and contracts ---------- */

const LOCAL_HOSTS = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?|host\.docker\.internal|example\.(com|org|net)|.*\.example\.(com|org|net)|.*\.local|.*\.localhost)$/i

/** An http(s) URL without its user, password, query and fragment; null for a local or unparseable one. */
export function cleanUrl(raw: string, keepPath = true): { value: string; host: string } | null {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  const host = u.hostname.toLowerCase()
  if (!host || LOCAL_HOSTS.test(host) || host.includes('${') || host.includes('{')) return null
  const path = keepPath ? u.pathname.replace(/\/+$/, '') : ''
  return { value: `${u.protocol}//${u.host}${path}`.slice(0, 300), host }
}

/** `git@host:group/repo(.git)` and `ssh://git@host/group/repo` as an https URL of the repository. */
function gitUrl(raw: string): { value: string; host: string } | null {
  const m = raw.match(/^git@([A-Za-z0-9.-]+):([A-Za-z0-9._/-]+?)(?:\.git)?$/) ?? raw.match(/^(?:git\+)?ssh:\/\/git@([A-Za-z0-9.-]+)(?::\d+)?\/([A-Za-z0-9._/-]+?)(?:\.git)?$/)
  if (!m) return null
  return cleanUrl(`https://${m[1]}/${m[2]}`)
}

/** Every http(s) or git URL in a config file, with its line. */
export function urlsIn(text: string): { url: string; line: number }[] {
  const out: { url: string; line: number }[] = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    for (const m of lines[i]!.matchAll(/(?:https?:\/\/|git@|git\+ssh:\/\/|ssh:\/\/git@)[^\s"'`<>),;]+/g)) out.push({ url: m[0].replace(/[.,]+$/, ''), line: i + 1 })
  }
  return out
}

/** API references in a codegen, generator or config file (no secrets: hosts and paths only, never a query). */
export function apiRefs(role: 'codegen' | 'generator' | 'env' | 'config', path: string, text: string): DetectedApiRef[] {
  const out: DetectedApiRef[] = []
  const seen = new Set<string>()
  const push = (kind: DetectedApiRef['kind'], c: { value: string; host: string } | null, line: number | null) => {
    if (!c || seen.has(c.value)) return
    seen.add(c.value)
    out.push({ kind, value: c.value, host: c.host, path, line })
  }
  if (role === 'env') {
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i]!.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*["']?([^"'\s#]+)/)
      if (!m || !/(URL|URI|HOST|ENDPOINT|BASE|API|SERVER|GRAPHQL)/i.test(m[1]!)) continue
      // Only the scheme and host of an address: a value with a path or a query may carry more than an address.
      push('base_url', cleanUrl(m[2]!, false), i + 1)
    }
    return out
  }
  for (const { url, line } of urlsIn(text)) {
    const c = url.startsWith('http') ? cleanUrl(url, role !== 'config') : gitUrl(url)
    push(role === 'config' ? 'base_url' : role, c, line)
  }
  return out
}

/** Type names a GraphQL schema defines (`type`, `input`, `enum`, `interface`, `union`, `scalar`, and `extend type`). */
export function graphqlNames(text: string): string[] {
  const out = new Set<string>()
  for (const m of text.replace(/#.*$/gm, '').matchAll(/^\s*(?:extend\s+)?(?:type|input|enum|interface|union|scalar)\s+([A-Za-z_][A-Za-z0-9_]*)/gm)) {
    if (!['Query', 'Mutation', 'Subscription'].includes(m[1]!)) out.add(m[1]!)
  }
  // Root fields name the operations people ask about ("allergyAlerts").
  for (const block of text.matchAll(/(?:extend\s+)?type\s+(?:Query|Mutation|Subscription)\s*\{([\s\S]*?)\}/g)) {
    for (const f of block[1]!.matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*[(:]/gm)) out.add(f[1]!)
  }
  return [...out]
}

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

/** Looks at one repository: what it publishes, what it uses, the APIs it points at and the contracts it holds. */
export async function scanRepo(host: ScanHost, input: ScanRepoInput): Promise<DetectedRepo> {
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
  const texts = new Map<string, string>()
  const contracts = { graphql: 0 }
  for (const path of candidates) {
    if (texts.size >= SCAN_MAX_FILES) break
    const role = fileRole(path)!
    if (role === 'openapi' || role === 'proto') {
      // Their presence is the fact: never read.
      texts.set(path, '')
      continue
    }
    if (role === 'graphql' && ++contracts.graphql > 15) continue
    const max = role.endsWith('lock') ? LOCK_MAX_BYTES : role === 'graphql' ? CONTRACT_MAX_BYTES : MANIFEST_MAX_BYTES
    try {
      const text = await host.readFile(input.repo, path, input.ref, max)
      if (!text.includes('\u0000')) texts.set(path, text)
    } catch (err) {
      if (!(err instanceof HostError && (err.code === 'not_found' || err.code === 'bad_request'))) {
        if (!texts.size) return { ...base, problem: 'host_unavailable' }
      }
    }
  }
  const out = { ...base, files: [...texts.keys()] }
  const kinds = new Set<ContractKind>()
  const names = new Set<string>()
  // Lock files by folder, nearest first when a package.json resolves its versions.
  const locks = [...texts.keys()].filter((p) => ['npm-lock', 'pnpm-lock', 'yarn-lock'].includes(fileRole(p)!))
  const lockFor = (dir: string): Map<string, string> => {
    for (let d: string | null = dir; d !== null; d = d ? dirOf(d) : null) {
      const lock = locks.find((p) => dirOf(p) === d)
      if (lock) {
        const rel = d ? dir.slice(d.length).replace(/^\//, '') : dir
        return lockVersions(fileRole(lock) as 'npm-lock' | 'pnpm-lock' | 'yarn-lock', texts.get(lock)!, rel)
      }
      if (!d) break
    }
    return new Map()
  }
  const settingsName = new Map<string, string>()
  for (const [path, text] of texts) if (fileRole(path) === 'gradle-settings') {
    const n = gradleRootName(text)
    if (n) settingsName.set(dirOf(path), n)
  }
  const ownNames = new Set<string>()
  for (const [path, text] of texts) {
    const role = fileRole(path)!
    if (role === 'npm') {
      const m = parsePackageJson(text)
      if (!m) continue
      if (m.name) ownNames.add(m.name)
      if (m.name && !m.private) out.published.push({ ecosystem: 'npm', name: m.name, version: m.version, path })
      const resolved = m.deps.length ? lockFor(dirOf(path)) : new Map<string, string>()
      for (const d of m.deps) {
        // Workspace links point inside the repository: not another project's package.
        if (/^(workspace:|link:|file:|portal:)/.test(d.range)) continue
        out.uses.push({ ecosystem: 'npm', name: d.name, range: d.range, resolved: resolved.get(d.name) ?? null, path, line: d.line })
      }
    } else if (role === 'pom') {
      const m = parsePom(text)
      if (m.coordinate) ownNames.add(m.coordinate)
      if (m.coordinate && m.library) out.published.push({ ecosystem: 'maven', name: m.coordinate, version: m.version, path })
      for (const d of m.deps) out.uses.push({ ecosystem: 'maven', name: d.name, range: d.range, resolved: d.range && /^\d/.test(d.range) ? d.range : null, path, line: d.line })
    } else if (role === 'gradle') {
      const m = parseGradle(text)
      const artifact = settingsName.get(dirOf(path)) ?? (dirOf(path).split('/').pop() || input.repoPath.split('/').pop() || null)
      const coord = m.group && artifact ? `${m.group}:${artifact}` : null
      if (coord) ownNames.add(coord)
      if (coord && m.library) out.published.push({ ecosystem: 'maven', name: coord, version: m.version, path })
      for (const d of m.deps) out.uses.push({ ecosystem: 'maven', name: d.name, range: d.range, resolved: d.range && /^\d/.test(d.range) ? d.range : null, path, line: d.line })
    } else if (role === 'codegen' || role === 'generator' || role === 'env' || role === 'config') {
      out.apiRefs.push(...apiRefs(role, path, text))
    } else if (role === 'graphql') {
      kinds.add('graphql')
      for (const n of graphqlNames(text)) if (names.size < MAX_API_NAMES) names.add(n)
    } else if (role === 'openapi') kinds.add('openapi')
    else if (role === 'proto') kinds.add('grpc')
  }
  // A monorepo's own packages depend on each other: those are not uses of another project.
  out.uses = dedupeUses(out.uses.filter((u) => !ownNames.has(u.name)))
  out.published = dedupePublished(out.published)
  out.apiKinds = [...kinds].sort()
  out.apiNames = [...names].sort()
  if (found.cut && !out.published.length && !out.uses.length) out.problem = 'partly_read'
  return out
}

function dedupeUses(uses: DetectedDependency[]): DetectedDependency[] {
  const by = new Map<string, DetectedDependency>()
  for (const u of uses) {
    const k = `${u.ecosystem}|${u.name}|${u.path}`
    if (!by.has(k)) by.set(k, u)
  }
  return [...by.values()]
}

function dedupePublished(list: DetectedPackage[]): DetectedPackage[] {
  const by = new Map<string, DetectedPackage>()
  for (const p of list) if (!by.has(`${p.ecosystem}|${p.name}`)) by.set(`${p.ecosystem}|${p.name}`, p)
  return [...by.values()]
}

/** True when a push changed a file the detection reads (a manifest, lock file, codegen config, contract): look again. */
export function touchesRelationFiles(paths: readonly string[]): boolean {
  return paths.some((p) => fileRole(p) !== null)
}
