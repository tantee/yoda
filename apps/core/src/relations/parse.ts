import { isPackageName, type ContractKind, type DetectedApiRef, type DetectedDependency, type DetectedPackage, type PackageEcosystem } from '@yoda/shared'
import { parse as parseYaml } from 'yaml'

/**
 * Relation detection, the parsing half (docs/design/2026-12-19-cross-project.md §4.4, D3): plain parsers for the
 * manifests, lock files, codegen and generator configs, config files with API addresses and contract files of a
 * linked repository. No AI, no network, no file access: text in, names out. It runs in a worker thread with a time
 * and heap limit (parse-isolated.ts); the reading half (detect.ts) stays on core.
 *
 * Every pattern here is linear in its input (security review of PR #211, B1, M3): no two quantifiers that can match
 * the same characters next to each other, `[ \t]` instead of `\s` where a match must stay on one line, element and
 * block bodies found with `indexOf` instead of lazy `[\s\S]*?`, and line numbers from one index per file. What a
 * repository says is untrusted (M2): only names that are package names of their ecosystem are kept, and versions,
 * ranges, paths and addresses are clipped.
 */

/** The regex parsers read at most this much of a file (manifests and contracts are far smaller). */
export const PARSE_MAX_CHARS = 256 * 1024
/** Dependencies kept per manifest, packages one repository publishes, API references and names per repository. */
export const MAX_DEPS_PER_MANIFEST = 2000
export const MAX_PUBLISHED_PER_REPO = 50
export const MAX_API_REFS_PER_REPO = 200
export const MAX_API_NAMES = 400
const MAX_URL = 2000
const MAX_VERSION = 64
const MAX_RANGE = 100
const MAX_PATH = 300

export type FileRole = 'npm' | 'npm-lock' | 'pnpm-lock' | 'yarn-lock' | 'pom' | 'gradle' | 'gradle-settings' | 'codegen' | 'generator' | 'env' | 'config' | 'graphql' | 'openapi' | 'proto'
export const LOCK_ROLES: readonly FileRole[] = ['npm-lock', 'pnpm-lock', 'yarn-lock']

/** What a file is to the detection, from its name; null for files it never reads. */
export function fileRole(path: string): FileRole | null {
  const base = path.slice(path.lastIndexOf('/') + 1)
  if (base.length > 200) return null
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

/* ---------- small helpers (all linear) ---------- */

/** No control characters, at most `n` characters. */
export function clip(s: string, n: number): string {
  // eslint-disable-next-line no-control-regex
  const t = s.replace(/[\u0000-\u001f\u007f]/g, ' ')
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

const dirOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '')

/** The 1-based line of a character offset, by binary search over the line starts (one pass to build). */
function lineIndex(text: string): (offset: number) => number {
  const starts = [0]
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1)
  return (offset) => {
    let lo = 0
    let hi = starts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (starts[mid]! <= offset) lo = mid
      else hi = mid - 1
    }
    return lo + 1
  }
}

/** Trailing characters of `set` dropped (a loop, not `[...]+$`, which is quadratic on a long run inside the string). */
function trimEndOf(s: string, set: string): string {
  let end = s.length
  while (end > 0 && set.includes(s[end - 1]!)) end--
  return s.slice(0, end)
}

/** A version as a manifest states it: plain version characters only, else null. */
function version(v: string | null | undefined): string | null {
  if (!v) return null
  const t = v.trim()
  return t.length <= MAX_VERSION && /^[0-9A-Za-z][0-9A-Za-z.+_-]*$/.test(t) ? t : null
}

/* ---------- npm ---------- */

export type NpmManifest = { name: string | null; version: string | null; private: boolean; deps: { name: string; range: string; line: number | null }[] }

/** The first line each JSON key appears on (`"name":` at the start of a line), in one pass. */
function jsonKeyLines(text: string): Map<string, number> {
  const out = new Map<string, number>()
  let line = 0
  let start = 0
  while (start <= text.length) {
    const end = text.indexOf('\n', start)
    const stop = end === -1 ? text.length : end
    line++
    let i = start
    while (i < stop && (text[i] === ' ' || text[i] === '\t')) i++
    if (text[i] === '"') {
      const close = text.indexOf('"', i + 1)
      if (close !== -1 && close < stop && close - i <= PACKAGE_NAME_MAX_KEY) {
        let j = close + 1
        while (j < stop && (text[j] === ' ' || text[j] === '\t')) j++
        if (text[j] === ':') {
          const key = text.slice(i + 1, close)
          if (!out.has(key)) out.set(key, line)
        }
      }
    }
    if (end === -1) break
    start = end + 1
  }
  return out
}
const PACKAGE_NAME_MAX_KEY = 216

export function parsePackageJson(text: string): NpmManifest | null {
  let j: Record<string, unknown>
  try {
    j = JSON.parse(text) as Record<string, unknown>
  } catch {
    return null
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return null
  const lines = jsonKeyLines(text)
  const deps: NpmManifest['deps'] = []
  const seen = new Set<string>()
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const d = j[field]
    if (!d || typeof d !== 'object' || Array.isArray(d)) continue
    for (const [name, range] of Object.entries(d as Record<string, unknown>)) {
      if (deps.length >= MAX_DEPS_PER_MANIFEST) break
      if (typeof range !== 'string' || seen.has(name) || !isPackageName('npm', name)) continue
      seen.add(name)
      deps.push({ name, range: clip(range, MAX_RANGE), line: lines.get(name) ?? null })
    }
  }
  const name = typeof j.name === 'string' && isPackageName('npm', j.name) ? j.name : null
  return { name, version: typeof j.version === 'string' ? version(j.version) : null, private: j.private === true, deps }
}

/**
 * pnpm-lock.yaml without its `packages:` and `snapshots:` sections (re-review of PR #211, N3): the resolved versions
 * per importer are in `importers:` (or, in a single-project lock of pnpm 5/6, the top-level dependency maps), and
 * the package sections are most of a large lock's size. One pass over the line starts.
 */
export function pnpmLockHead(text: string): string {
  let out = ''
  let keep = true
  let from = 0
  for (let start = 0; start < text.length; ) {
    const end = text.indexOf('\n', start)
    const stop = end === -1 ? text.length : end + 1
    const c = text[start]
    if (c !== undefined && c !== ' ' && c !== '\t' && c !== '#' && c !== '\n' && c !== '\r') {
      // A top-level key: the section it opens is kept unless it is a package section.
      const key = text.slice(start, Math.min(stop, start + 20))
      const next = !(key.startsWith('packages:') || key.startsWith('snapshots:'))
      if (next !== keep) {
        if (keep) out += text.slice(from, start)
        else from = start
        keep = next
      }
    }
    start = stop
  }
  return keep ? out + text.slice(from) : out
}

/** A lock file parsed once (N3): every importer's versions are read from it, not from a new parse. */
export type ParsedLock =
  | { role: 'npm-lock'; packages: Record<string, { version?: string }>; dependencies: Record<string, { version?: string }> }
  | { role: 'pnpm-lock'; doc: ({ importers?: Record<string, Record<string, unknown>> } & Record<string, unknown>) | null }
  | { role: 'yarn-lock'; versions: Map<string, string> }

export function parseLock(role: 'npm-lock' | 'pnpm-lock' | 'yarn-lock', text: string): ParsedLock {
  try {
    if (role === 'npm-lock') {
      const j = JSON.parse(text) as { packages?: Record<string, { version?: string }>; dependencies?: Record<string, { version?: string }> }
      return { role, packages: j?.packages ?? {}, dependencies: j?.dependencies ?? {} }
    }
    if (role === 'pnpm-lock') return { role, doc: (parseYaml(pnpmLockHead(text), { maxAliasCount: 100 }) as Extract<ParsedLock, { role: 'pnpm-lock' }>['doc']) ?? null }
    // yarn.lock (classic and berry): a header of `name@range` specs, then a `version` line; no importers.
    const versions = new Map<string, string>()
    let names: string[] = []
    for (const line of text.split('\n')) {
      if (line.length > 4000) {
        names = []
        continue
      }
      if (/^\S/.test(line) && line.trimEnd().endsWith(':')) {
        names = line
          .trimEnd()
          .slice(0, -1)
          .split(',')
          .slice(0, 50)
          .map((s) => {
            let t = s.trim()
            if (t.startsWith('"')) t = t.slice(1)
            if (t.endsWith('"')) t = t.slice(0, -1)
            const at = t.lastIndexOf('@')
            return at > 0 ? t.slice(0, at) : t
          })
          .filter(Boolean)
      } else {
        const m = line.match(/^[ \t]+version:?[ \t]+"?([^"\s]+)"?/)
        if (m && names.length) {
          for (const n of names) {
            const ver = version(m[1])
            if (ver && !versions.has(n) && isPackageName('npm', n)) versions.set(n, ver)
          }
          names = []
        }
      }
    }
    return { role, versions }
  } catch {
    // An unreadable lock file resolves nothing.
    return role === 'npm-lock' ? { role, packages: {}, dependencies: {} } : role === 'pnpm-lock' ? { role, doc: null } : { role, versions: new Map() }
  }
}

/** Resolved versions for one importer (the package.json folder relative to the lock's), by package name. */
export function lockVersionsFor(lock: ParsedLock, importer: string): Map<string, string> {
  if (lock.role === 'yarn-lock') return lock.versions
  const out = new Map<string, string>()
  const set = (name: string, v: string) => {
    const ver = version(v)
    if (ver && !out.has(name) && isPackageName('npm', name)) out.set(name, ver)
  }
  if (lock.role === 'npm-lock') {
    const prefix = importer ? `${importer}/node_modules/` : 'node_modules/'
    // The importer's own node_modules first, then the root's (hoisted).
    for (const [k, v] of Object.entries(lock.packages)) {
      if (typeof v?.version !== 'string') continue
      if (k.startsWith(prefix) && !k.slice(prefix.length).includes('/node_modules/')) set(k.slice(prefix.length), v.version)
    }
    for (const [k, v] of Object.entries(lock.packages)) {
      if (typeof v?.version !== 'string' || !k.startsWith('node_modules/')) continue
      const name = k.slice('node_modules/'.length)
      if (!name.includes('/node_modules/')) set(name, v.version)
    }
    for (const [k, v] of Object.entries(lock.dependencies)) if (typeof v?.version === 'string') set(k, v.version)
    return out
  }
  const y = lock.doc
  const block = y?.importers ? y.importers[importer || '.'] : importer ? undefined : y
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const d = (block as Record<string, unknown> | undefined)?.[field]
    if (!d || typeof d !== 'object') continue
    for (const [name, v] of Object.entries(d as Record<string, unknown>)) {
      const raw = typeof v === 'string' ? v : typeof v === 'object' && v && typeof (v as { version?: unknown }).version === 'string' ? (v as { version: string }).version : null
      if (!raw) continue
      // `2.4.0(vue@3.5.0)` → `2.4.0`; `link:../x` and workspace links have no version.
      const paren = raw.indexOf('(')
      set(name, paren === -1 ? raw : raw.slice(0, paren))
    }
  }
  return out
}

/** Resolved versions from a lock file, by package name; `importer` is the package.json folder relative to the lock's. */
export function lockVersions(role: 'npm-lock' | 'pnpm-lock' | 'yarn-lock', text: string, importer: string): Map<string, string> {
  return lockVersionsFor(parseLock(role, text), importer)
}

/* ---------- XML (Maven) without regex backtracking ---------- */

/** `text` without the parts between `open` and `close` (an unclosed one runs to the end); newlines kept. */
function stripBlocks(text: string, open: string, close: string): string {
  let out = ''
  let from = 0
  for (;;) {
    const a = text.indexOf(open, from)
    if (a === -1) return out + text.slice(from)
    out += text.slice(from, a)
    const b = text.indexOf(close, a + open.length)
    const cut = b === -1 ? text.slice(a) : text.slice(a, b + close.length)
    out += cut.replace(/[^\n]/g, '')
    if (b === -1) return out
    from = b + close.length
  }
}

/** The body of every `<name>…</name>` element (not nested ones of the same name); an unclosed one ends the list. */
function elements(xml: string, name: string, limit = Infinity): string[] {
  const open = `<${name}>`
  const close = `</${name}>`
  const out: string[] = []
  let from = 0
  while (out.length < limit) {
    const a = xml.indexOf(open, from)
    if (a === -1) break
    const b = xml.indexOf(close, a + open.length)
    if (b === -1) break
    out.push(xml.slice(a + open.length, b))
    from = b + close.length
  }
  return out
}

/** `xml` without its `<name>…</name>` elements (an unclosed one is left as it is). */
function withoutElements(xml: string, name: string): string {
  const open = `<${name}>`
  const close = `</${name}>`
  let out = ''
  let from = 0
  for (;;) {
    const a = xml.indexOf(open, from)
    if (a === -1) break
    const b = xml.indexOf(close, a + open.length)
    if (b === -1) break
    out += xml.slice(from, a)
    from = b + close.length
  }
  return out + xml.slice(from)
}

/** The text of the first `<name>text</name>` with no element inside, trimmed (what `<name>([^<]*)</name>` matches). */
function tag(xml: string, name: string): string | null {
  const open = `<${name}>`
  const close = `</${name}>`
  let from = 0
  for (;;) {
    const a = xml.indexOf(open, from)
    if (a === -1) return null
    const lt = xml.indexOf('<', a + open.length)
    if (lt === -1) return null
    const text = xml.startsWith(close, lt) ? xml.slice(a + open.length, lt).trim() : ''
    if (text) return text
    from = lt
  }
}

export type MavenManifest = { coordinate: string | null; version: string | null; library: boolean; deps: { name: string; range: string | null; line: number | null }[] }

export function parsePom(input: string): MavenManifest {
  const text = input.length > PARSE_MAX_CHARS ? input.slice(0, PARSE_MAX_CHARS) : input
  const noComments = stripBlocks(text, '<!--', '-->')
  const parent = elements(noComments, 'parent', 1)[0] ?? ''
  const body = withoutElements(withoutElements(withoutElements(withoutElements(noComments, 'parent'), 'dependencyManagement'), 'build'), 'profiles')
  const ownXml = withoutElements(withoutElements(body, 'dependencies'), 'properties')
  const groupId = tag(ownXml, 'groupId') ?? tag(parent, 'groupId')
  const artifactId = tag(ownXml, 'artifactId')
  const props = new Map<string, string>()
  const propsXml = elements(noComments, 'properties', 1)[0] ?? ''
  // `<name>value</name>` pairs: a bounded name, then a body up to the next `<` (linear: each `<` starts one try).
  for (const m of propsXml.matchAll(/<([A-Za-z0-9_.-]{1,100})>([^<]*)<\/([A-Za-z0-9_.-]{1,100})>/g)) {
    if (m[1] === m[3] && props.size < 500) props.set(m[1]!, m[2]!.trim())
  }
  const resolve = (v: string | null) => (v ? clip(v, 200).replace(/\$\{([^}]{1,100})\}/g, (all, k: string) => props.get(k) ?? (k === 'project.version' ? (tag(ownXml, 'version') ?? all) : all)) : null)
  // Lines of `<artifactId>x</artifactId>` in the file, first one per id, in one pass.
  const lineAt = lineIndex(text)
  const artifactLines = new Map<string, number>()
  for (let a = text.indexOf('<artifactId>'); a !== -1; a = text.indexOf('<artifactId>', a + 1)) {
    const lt = text.indexOf('<', a + 12)
    if (lt === -1) break
    if (text.startsWith('</artifactId>', lt)) {
      const id = text.slice(a + 12, lt).trim()
      if (!artifactLines.has(id)) artifactLines.set(id, lineAt(a))
    }
  }
  const deps: MavenManifest['deps'] = []
  const seen = new Set<string>()
  for (const dep of elements(elements(body, 'dependencies', 1)[0] ?? '', 'dependency', MAX_DEPS_PER_MANIFEST)) {
    const g = tag(dep, 'groupId')
    const a = tag(dep, 'artifactId')
    if (!g || !a) continue
    const name = `${g}:${a}`
    if (seen.has(name) || !isPackageName('maven', name)) continue
    seen.add(name)
    deps.push({ name, range: resolve(tag(dep, 'version')), line: artifactLines.get(a) ?? null })
  }
  const packaging = tag(ownXml, 'packaging') ?? 'jar'
  const coordinate = groupId && artifactId && isPackageName('maven', `${groupId}:${artifactId}`) ? `${groupId}:${artifactId}` : null
  return {
    coordinate,
    version: version(resolve(tag(ownXml, 'version') ?? tag(parent, 'version'))),
    // An application builds a runnable jar (the Spring Boot plugin); a library or a parent pom is published to be used.
    library: !noComments.includes('spring-boot-maven-plugin') && packaging !== 'war',
    deps,
  }
}

/* ---------- Gradle ---------- */

/** Gradle (Groovy or Kotlin) without `/* */` and `//` comments (not after `:`, as in a URL); newlines kept. One pass. */
function stripGradleComments(text: string): string {
  let out = ''
  let from = 0
  let i = 0
  while (i < text.length) {
    const c = text[i]
    if (c === '/' && text[i + 1] === '*') {
      out += text.slice(from, i)
      const end = text.indexOf('*/', i + 2)
      const cut = end === -1 ? text.slice(i) : text.slice(i, end + 2)
      out += cut.replace(/[^\n]/g, '')
      if (end === -1) return out
      i = from = end + 2
    } else if (c === '/' && text[i + 1] === '/' && text[i - 1] !== ':') {
      out += text.slice(from, i)
      const end = text.indexOf('\n', i)
      if (end === -1) return out
      i = from = end
    } else i++
  }
  return out + text.slice(from)
}

export type GradleManifest = { group: string | null; version: string | null; library: boolean; deps: { name: string; range: string | null; line: number | null }[] }

export function parseGradle(input: string): GradleManifest {
  const text = input.length > PARSE_MAX_CHARS ? input.slice(0, PARSE_MAX_CHARS) : input
  const noComments = stripGradleComments(text)
  const lineAt = lineIndex(noComments)
  const deps: GradleManifest['deps'] = []
  const seen = new Set<string>()
  // One try per configuration keyword: `\s*` then an optional `(` with its own `\s*` (never two runs over the same
  // spaces), bounded names, and a version that stays on its line.
  const re = /\b(?:implementation|api|compileOnly|runtimeOnly|testImplementation|annotationProcessor|kapt|ksp)\s*(?:\(\s*)?["']([A-Za-z0-9_.-]{1,150}):([A-Za-z0-9_.-]{1,150})(?::([^"'@\n]{1,100}))?(?:@[a-z]{1,20})?["']/g
  for (const m of noComments.matchAll(re)) {
    if (deps.length >= MAX_DEPS_PER_MANIFEST) break
    const name = `${m[1]}:${m[2]}`
    if (seen.has(name) || !isPackageName('maven', name)) continue
    seen.add(name)
    deps.push({ name, range: m[3] ? clip(m[3], MAX_RANGE) : null, line: lineAt(m.index) })
  }
  const group = noComments.match(/^[ \t]*group[ \t]*=[ \t]*["']([^"'\n]{1,150})["']/m)?.[1] ?? null
  return {
    group: group && /^[A-Za-z0-9_.-]+$/.test(group) ? group : null,
    version: version(noComments.match(/^[ \t]*version[ \t]*=[ \t]*["']([^"'\n]{1,100})["']/m)?.[1]),
    library: /maven-publish|java-library/.test(noComments),
    deps,
  }
}

export function gradleRootName(settings: string): string | null {
  const text = settings.length > PARSE_MAX_CHARS ? settings.slice(0, PARSE_MAX_CHARS) : settings
  const name = text.match(/rootProject\.name[ \t]*=[ \t]*["']([^"'\n]{1,150})["']/)?.[1] ?? null
  return name && /^[A-Za-z0-9_.-]+$/.test(name) ? name : null
}

/* ---------- API references and contracts ---------- */

const LOCAL_HOSTS = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[?::1\]?|host\.docker\.internal|example\.(com|org|net)|.*\.example\.(com|org|net)|.*\.local|.*\.localhost)$/i

/** An http(s) URL without its user, password, query and fragment; null for a local or unparseable one. */
export function cleanUrl(raw: string, keepPath = true): { value: string; host: string } | null {
  if (raw.length > MAX_URL) return null
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  const host = u.hostname.toLowerCase()
  if (!host || host.length > 253 || LOCAL_HOSTS.test(host) || host.includes('${') || host.includes('{')) return null
  const path = keepPath ? trimEndOf(u.pathname, '/') : ''
  return { value: `${u.protocol}//${u.host}${path}`.slice(0, 300), host }
}

/** `git@host:group/repo(.git)` and `ssh://git@host/group/repo` as an https URL of the repository. */
function gitUrl(raw: string): { value: string; host: string } | null {
  if (raw.length > MAX_URL) return null
  const m = raw.match(/^git@([A-Za-z0-9.-]+):([A-Za-z0-9._/-]+?)(?:\.git)?$/) ?? raw.match(/^(?:git\+)?ssh:\/\/git@([A-Za-z0-9.-]+)(?::\d+)?\/([A-Za-z0-9._/-]+?)(?:\.git)?$/)
  if (!m) return null
  return cleanUrl(`https://${m[1]}/${m[2]}`)
}

/** Every http(s) or git URL in a config file, with its line. */
export function urlsIn(input: string): { url: string; line: number }[] {
  const text = input.length > PARSE_MAX_CHARS ? input.slice(0, PARSE_MAX_CHARS) : input
  const out: { url: string; line: number }[] = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length && out.length < 1000; i++) {
    for (const m of lines[i]!.matchAll(/(?:https?:\/\/|git@|git\+ssh:\/\/|ssh:\/\/git@)[^\s"'`<>),;]{1,2000}/g)) out.push({ url: trimEndOf(m[0], '.,'), line: i + 1 })
  }
  return out
}

/** API references in a codegen, generator or config file (no secrets: hosts and paths only, never a query). */
export function apiRefs(role: 'codegen' | 'generator' | 'env' | 'config', path: string, input: string): DetectedApiRef[] {
  const text = input.length > PARSE_MAX_CHARS ? input.slice(0, PARSE_MAX_CHARS) : input
  const out: DetectedApiRef[] = []
  const seen = new Set<string>()
  const where = clip(path, MAX_PATH)
  const push = (kind: DetectedApiRef['kind'], c: { value: string; host: string } | null, line: number | null) => {
    if (!c || seen.has(c.value) || out.length >= MAX_API_REFS_PER_REPO) return
    seen.add(c.value)
    out.push({ kind, value: c.value, host: c.host, path: where, line })
  }
  if (role === 'env') {
    const lines = text.split('\n')
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i]!.match(/^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]{0,100})[ \t]*=[ \t]*["']?([^"'\s#]{1,2000})/)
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
export function graphqlNames(input: string): string[] {
  const text = (input.length > PARSE_MAX_CHARS ? input.slice(0, PARSE_MAX_CHARS) : input).replace(/#[^\n]*/g, '')
  const out = new Set<string>()
  for (const m of text.matchAll(/^[ \t]*(?:extend[ \t]+)?(?:type|input|enum|interface|union|scalar)[ \t]+([A-Za-z_][A-Za-z0-9_]{0,100})/gm)) {
    if (out.size >= MAX_API_NAMES) break
    if (!['Query', 'Mutation', 'Subscription'].includes(m[1]!)) out.add(m[1]!)
  }
  // Root fields name the operations people ask about ("allergyAlerts"): the body of each root type up to its `}`.
  const root = /\btype[ \t]+(?:Query|Mutation|Subscription)\b[^{}\n]{0,200}\{/g
  for (let m = root.exec(text); m; m = root.exec(text)) {
    const open = m.index + m[0].length
    const close = text.indexOf('}', open)
    if (close === -1) break
    for (const f of text.slice(open, close).matchAll(/^[ \t]*([A-Za-z_][A-Za-z0-9_]{0,100})[ \t]*[(:]/gm)) {
      if (out.size >= MAX_API_NAMES) break
      out.add(f[1]!)
    }
    root.lastIndex = close + 1
  }
  return [...out]
}

/* ---------- one repository's files ---------- */

/** What a repository's files say (DetectedRepo without its identity). */
export type RepoFindings = {
  published: DetectedPackage[]
  uses: DetectedDependency[]
  apiRefs: DetectedApiRef[]
  apiKinds: ContractKind[]
  apiNames: string[]
}

export type AnalyzeInput = {
  /** The files read, in reading order; openapi and proto files with empty text (their presence is the fact). */
  files: { path: string; text: string }[]
  /** The repository's path (`group/repo`): a Gradle project's artifact when nothing else names it. */
  repoPath: string
}

/** Parses one repository's files. Pure; runs in the worker (parse-worker.ts) or, in tests, in-process. */
export function analyzeRepo(input: AnalyzeInput): RepoFindings {
  const out: RepoFindings = { published: [], uses: [], apiRefs: [], apiKinds: [], apiNames: [] }
  const texts = new Map(input.files.map((f) => [f.path, f.text]))
  const kinds = new Set<ContractKind>()
  const names = new Set<string>()
  // Lock files by folder, nearest first when a package.json resolves its versions (parsed once each).
  const locks = [...texts.keys()].filter((p) => LOCK_ROLES.includes(fileRole(p)!))
  // Each lock file is parsed once, then read per importer (N3).
  const parsed = new Map<string, ParsedLock>()
  const lockFor = (dir: string): Map<string, string> => {
    for (let d: string | null = dir; d !== null; d = d ? dirOf(d) : null) {
      const lock = locks.find((p) => dirOf(p) === d)
      if (lock) {
        const rel = d ? dir.slice(d.length).replace(/^\//, '') : dir
        if (!parsed.has(lock)) parsed.set(lock, parseLock(fileRole(lock) as 'npm-lock' | 'pnpm-lock' | 'yarn-lock', texts.get(lock)!))
        return lockVersionsFor(parsed.get(lock)!, rel)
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
  const publish = (ecosystem: PackageEcosystem, name: string, v: string | null, path: string) => {
    if (out.published.length < MAX_PUBLISHED_PER_REPO && isPackageName(ecosystem, name)) out.published.push({ ecosystem, name, version: version(v), path: clip(path, MAX_PATH) })
  }
  const use = (d: DetectedDependency) => {
    if (out.uses.length < MAX_DEPS_PER_MANIFEST * 5 && isPackageName(d.ecosystem, d.name)) out.uses.push({ ...d, range: d.range === null ? null : clip(d.range, MAX_RANGE), resolved: version(d.resolved), path: clip(d.path, MAX_PATH) })
  }
  for (const [path, text] of texts) {
    const role = fileRole(path)!
    if (role === 'npm') {
      const m = parsePackageJson(text)
      if (!m) continue
      if (m.name) ownNames.add(m.name)
      if (m.name && !m.private) publish('npm', m.name, m.version, path)
      const resolved = m.deps.length ? lockFor(dirOf(path)) : new Map<string, string>()
      for (const d of m.deps) {
        // Workspace links point inside the repository: not another project's package.
        if (/^(workspace:|link:|file:|portal:)/.test(d.range)) continue
        use({ ecosystem: 'npm', name: d.name, range: d.range, resolved: resolved.get(d.name) ?? null, path, line: d.line })
      }
    } else if (role === 'pom') {
      const m = parsePom(text)
      if (m.coordinate) ownNames.add(m.coordinate)
      if (m.coordinate && m.library) publish('maven', m.coordinate, m.version, path)
      for (const d of m.deps) use({ ecosystem: 'maven', name: d.name, range: d.range, resolved: d.range && /^\d/.test(d.range) ? d.range : null, path, line: d.line })
    } else if (role === 'gradle') {
      const m = parseGradle(text)
      const artifact = settingsName.get(dirOf(path)) ?? (dirOf(path).split('/').pop() || input.repoPath.split('/').pop() || null)
      const coord = m.group && artifact ? `${m.group}:${artifact}` : null
      if (coord) ownNames.add(coord)
      if (coord && m.library) publish('maven', coord, m.version, path)
      for (const d of m.deps) use({ ecosystem: 'maven', name: d.name, range: d.range, resolved: d.range && /^\d/.test(d.range) ? d.range : null, path, line: d.line })
    } else if (role === 'codegen' || role === 'generator' || role === 'env' || role === 'config') {
      for (const r of apiRefs(role, path, text)) if (out.apiRefs.length < MAX_API_REFS_PER_REPO) out.apiRefs.push(r)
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
