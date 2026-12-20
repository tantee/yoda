/**
 * The web server config line filter of server operations (re-review 2 of #210, R1 and R2).
 *
 * A file step under /etc/nginx, /etc/caddy, /etc/haproxy, /etc/apache2 or /etc/httpd is read the way the server reads
 * it, with a small tokenizer per server: quoted words (a quoted directive name counts), backslash escapes, `#` as a
 * comment only where the server takes it as one, Apache's case-insensitive names and line continuations. Then a few
 * directives are checked: the paths a server's root process opens (log, pid, cache, temp, socket, key and include
 * paths), the user it runs its workers as, and the folders it serves. Paths are normalised (`..` resolved, a relative
 * path against the server's own folder) before the check.
 *
 * Defence in depth: every web server config write is already high risk, with two approvers who read the content. The
 * filter does not understand every module; it refuses the known ways for one config line to make root write or read
 * a file outside the server's own folders.
 */

export type WebFlavor = 'nginx' | 'caddy' | 'apache' | 'haproxy'

/** Which server reads a file, from its folder (`null`: not a web server config folder). */
export function webFlavor(path: string): WebFlavor | null {
  if (path.startsWith('/etc/nginx/')) return 'nginx'
  if (path.startsWith('/etc/caddy/')) return 'caddy'
  if (path.startsWith('/etc/haproxy/')) return 'haproxy'
  if (path.startsWith('/etc/apache2/') || path.startsWith('/etc/httpd/')) return 'apache'
  return null
}

// ---------------------------------------------------------------------------------------------------------------
// Tokenizer
// ---------------------------------------------------------------------------------------------------------------

type Opts = {
  /** A newline ends a statement (Caddy, Apache, HAProxy); in nginx it is only a space. */
  newlineEnds: boolean
  /** `;`, `{` and `}` end a word and a statement wherever they stand (nginx). */
  punctuation: boolean
  /** A word that is only `{` or `}` ends a statement (Caddy). */
  braceWords: boolean
  /** `#` is a comment only as the first word of a line (Apache); otherwise at the start of any word. */
  commentAtLineStart: boolean
  /** The characters that open a quoted word. */
  quotes: string
}

const OPTS: Record<WebFlavor, Opts> = {
  nginx: { newlineEnds: false, punctuation: true, braceWords: false, commentAtLineStart: false, quotes: `"'` },
  caddy: { newlineEnds: true, punctuation: false, braceWords: true, commentAtLineStart: false, quotes: '"`' },
  apache: { newlineEnds: true, punctuation: false, braceWords: false, commentAtLineStart: true, quotes: `"'` },
  haproxy: { newlineEnds: true, punctuation: false, braceWords: false, commentAtLineStart: false, quotes: `"'` },
}

/** `\"`, `\'` and `\\` stand for the character; any other backslash stays (and fails the plain path check). */
const unescape = (w: string) => w.replace(/\\(["'`\\])/g, '$1')

/** The statements of a config: each a list of words, quotes taken off. */
export function configStatements(text: string, flavor: WebFlavor): string[][] {
  const o = OPTS[flavor]
  const out: string[][] = []
  let cur: string[] = []
  let lineStart = true
  const end = () => {
    if (cur.length) out.push(cur)
    cur = []
  }
  const n = text.length
  let i = 0
  while (i < n) {
    const c = text[i]!
    if (c === '\n') {
      if (o.newlineEnds) end()
      lineStart = true
      i++
      continue
    }
    if (c === ' ' || c === '\t' || c === '\r' || c === '\f' || c === '\v') {
      i++
      continue
    }
    if (o.punctuation && (c === ';' || c === '{' || c === '}')) {
      end()
      lineStart = false
      i++
      continue
    }
    if (c === '#' && (!o.commentAtLineStart || lineStart)) {
      while (i < n && text[i] !== '\n') i++
      continue
    }
    lineStart = false
    let w = ''
    if (o.quotes.includes(c)) {
      // A quoted word, up to the same quote not escaped; newlines and punctuation inside are part of it.
      i++
      while (i < n && text[i] !== c) {
        if (text[i] === '\\' && i + 1 < n && c !== '`') {
          w += text[i]! + text[i + 1]!
          i += 2
        } else w += text[i++]!
      }
      i++
    } else {
      while (i < n) {
        const d = text[i]!
        if (d === ' ' || d === '\t' || d === '\r' || d === '\n' || d === '\f' || d === '\v') break
        if (o.punctuation && (d === ';' || d === '}')) break
        // nginx: `{` ends a word unless it opens a `${name}` variable, which runs to its `}`.
        if (o.punctuation && d === '{') {
          if (!w.endsWith('$')) break
          const close = text.indexOf('}', i)
          const stop = close < 0 ? n : close + 1
          w += text.slice(i, stop)
          i = stop
          continue
        }
        if (d === '\\' && i + 1 < n && text[i + 1] !== '\n') {
          w += d + text[i + 1]!
          i += 2
          continue
        }
        w += d
        i++
      }
      if (o.braceWords && (w === '{' || w === '}')) {
        end()
        continue
      }
    }
    cur.push(unescape(w))
  }
  end()
  return out
}

// ---------------------------------------------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------------------------------------------

const SERVER = '(nginx|caddy|apache2|httpd|haproxy)'
/** Log, pid, cache, temp and socket paths: the server's own runtime folders (not all of /run: re-review 2, R1). */
const RUNTIME_DIRS = new RegExp(`^/((var/log|var/cache|var/lib|run|var/run)/${SERVER}(/|$)|(run|var/run)/${SERVER}\\.pid$|etc/(apache2|httpd)/(logs|run)/)`)
/** Folders a site may be served from: the packaged web roots, or a site's own folder under /var/www, /srv or /opt. */
const SERVE_DIRS = /^\/(var\/www|usr\/share\/(nginx|caddy|apache2|httpd)|srv\/[^/]+|opt\/[^/]+)(\/|$)/
const KEY_DIRS = new RegExp(`^/etc/(${SERVER.slice(1, -1)}|ssl|letsencrypt|pki/tls)/`)
const INCLUDE_DIRS = new RegExp(`^/(etc/${SERVER}/|usr/share/nginx/modules/)`)
/** A path a server opens: letters, digits and `._@+-/` only (no variables, placeholders, pipes or escapes). */
const PLAIN = /^[A-Za-z0-9._@+/-]+$/
const GLOB = /^[A-Za-z0-9._@+/*?[\]-]+$/

/** The path with `.`, `..` and repeated slashes resolved; a relative path is taken against `base`. */
export function normalisePath(p: string, base: string): string {
  const parts: string[] = []
  for (const seg of (p.startsWith('/') ? p : `${base}/${p}`).split('/')) {
    if (seg === '' || seg === '.') continue
    if (seg === '..') parts.pop()
    else parts.push(seg)
  }
  return `/${parts.join('/')}`
}

/** The folder relative paths in a file are read against. */
function baseOf(flavor: WebFlavor, file: string): string {
  if (flavor === 'apache') return file.startsWith('/etc/httpd/') ? '/etc/httpd' : '/etc/apache2'
  if (flavor === 'caddy') return file.startsWith('/etc/caddy/') ? file.slice(0, file.lastIndexOf('/')) : '/etc/caddy'
  if (flavor === 'haproxy') return '/etc/haproxy'
  return '/etc/nginx'
}

// ---------------------------------------------------------------------------------------------------------------
// Directive checks
// ---------------------------------------------------------------------------------------------------------------

const RUNTIME_HINT = 'log, pid, cache, temp and socket paths stay under /var/log/<server>/, /var/cache/<server>/, /var/lib/<server>/ or /run/<server>/'
const SERVE_HINT = "serve a site's own folder (/var/www, /usr/share/<server>, /srv/<site>, /opt/<site>)"
const KEY_HINT = 'keys and password files stay under /etc/<server>, /etc/ssl, /etc/letsencrypt or /etc/pki/tls'
const INCLUDE_HINT = 'only files in the web server folders'

/** Log destinations that are not files. */
const NOT_A_FILE = /^(off|stderr|stdout|discard|syslog|\/dev\/(stderr|stdout|null))$|^(syslog|memory):/

const NGINX_KEYS = /^([a-z]+_)?ssl_(certificate|certificate_key|password_file|trusted_certificate|client_certificate|crl|stapling_file|session_ticket_key|dhparam)$/
const APACHE_KEYS = new Set([
  'sslcertificatefile', 'sslcertificatekeyfile', 'sslcertificatechainfile', 'sslcacertificatefile', 'sslcarevocationfile',
  'sslproxymachinecertificatefile', 'sslproxycacertificatefile', 'authuserfile', 'authgroupfile', 'authdbmuserfile',
  'authdbmgroupfile',
])
const APACHE_LOGS = new Set(['errorlog', 'customlog', 'transferlog', 'scriptlog', 'globallog', 'forensiclog', 'pidfile', 'scoreboardfile'])

/** Users and groups the workers may not run as: root, and groups that read secrets or the disk or become root. */
const PRIVILEGED = new Set(['root', '0', '#0', 'shadow', 'sudo', 'wheel', 'adm', 'disk', 'docker', 'lxd', 'systemd-journal'])

function checkStatement(flavor: WebFlavor, file: string, words: string[]): string | null {
  const raw = words[0]!
  const name = flavor === 'apache' ? raw.toLowerCase() : raw
  const args = words.slice(1)
  const base = baseOf(flavor, file)
  const runtime = (v: string | undefined, label = name): string | null => {
    if (v === undefined || NOT_A_FILE.test(v)) return null
    if (!PLAIN.test(v) || !RUNTIME_DIRS.test(normalisePath(v, base))) return `${label} ${v}: ${RUNTIME_HINT}`
    return null
  }
  const serve = (v: string | undefined, label = name): string | null => {
    if (v === undefined) return null
    if (!PLAIN.test(v) || !v.startsWith('/') || !SERVE_DIRS.test(normalisePath(v, base))) return `${label} ${v}: ${SERVE_HINT}`
    return null
  }
  const key = (v: string | undefined, label = name): string | null => {
    if (v === undefined) return null
    if (!PLAIN.test(v) || !KEY_DIRS.test(normalisePath(v, base))) return `${label} ${v}: ${KEY_HINT}`
    return null
  }
  const include = (v: string | undefined, label = name): string | null => {
    if (v === undefined) return null
    if (!GLOB.test(v) || !INCLUDE_DIRS.test(normalisePath(v, base))) return `${label} ${v}: ${INCLUDE_HINT}`
    return null
  }
  const first = (...checks: (string | null)[]) => checks.find((c) => c !== null) ?? null

  // The user the workers run as, in every server: never root, in any argument (`user www-data root` is group root).
  if (['user', 'group', 'uid', 'gid', 'suexecusergroup'].includes(flavor === 'apache' ? name : raw.toLowerCase())) {
    const bad = args.find((v) => PRIVILEGED.has(v.toLowerCase()))
    if (bad !== undefined) return `${raw} ${args.join(' ')}: the workers keep the packaged user, not root or a group that reads secrets`
  }
  if (/\{\$/.test(raw)) return `${raw}: no placeholders in directive names`

  switch (flavor) {
    case 'nginx':
      if (name === 'access_log' || name === 'error_log' || name === 'pid' || name === 'lock_file') return runtime(args[0])
      if (/^[a-z_]+_(temp|cache)_path$/.test(name)) return runtime(args[0])
      if (/^[a-z]+_store$/.test(name)) return args[0] === 'on' || args[0] === 'off' || !runtime(args[0]) ? null : serve(args[0])
      if (name === 'root' || name === 'alias') return serve(args[0])
      if (name === 'include') return include(args[0])
      if (NGINX_KEYS.test(name) || name === 'auth_basic_user_file') return key(args[0])
      return null
    case 'caddy':
      if (name === 'root') {
        // `root [matcher] <path>`: a matcher is `*`, `@name` or a request path (re-review 2, R2).
        if (args.length > 2) return `root ${args.join(' ')}: one matcher and one folder`
        if (args.length === 2 && !(args[0] === '*' || args[0]!.startsWith('@') || args[0]!.startsWith('/'))) return `root ${args.join(' ')}: the matcher is *, @name or a path`
        return serve(args[args.length - 1])
      }
      if (name === 'output' && args[0] === 'file') return runtime(args[1], 'output file')
      if (name === 'import') return /^[A-Za-z0-9_-]+$/.test(args[0] ?? '') ? null : include(args[0])
      if (name === 'tls') return first(...args.filter((a) => a.includes('/')).map((a) => key(a)))
      if (name === 'trusted_ca_cert_file' || name === 'trusted_leaf_cert_file') return key(args[0])
      return null
    case 'apache':
      if (APACHE_LOGS.has(name)) {
        if (args[0]?.startsWith('|')) return `${raw} ${args[0]}: piped logs run a program as root`
        return runtime(args[0], raw)
      }
      if (name === 'documentroot') return serve(args[0], raw)
      if (name === 'alias' || name === 'scriptalias' || name === 'aliasmatch' || name === 'scriptaliasmatch') return serve(args[args.length - 1], raw)
      if (name === 'include' || name === 'includeoptional') return include(args[0], raw)
      if (name === 'serverroot') return args[0] === '/etc/apache2' || args[0] === '/etc/httpd' ? null : `${raw} ${args[0] ?? ''}: the server root stays /etc/apache2 or /etc/httpd`
      if (name === 'sslpassphrasedialog') return args[0] === 'builtin' ? null : `${raw} ${args[0] ?? ''}: only builtin (anything else runs a program as root)`
      if (APACHE_KEYS.has(name)) return key(args[0], raw)
      return null
    case 'haproxy':
      if (name === 'pidfile') return runtime(args[0])
      if (name === 'stats' && args[0] === 'socket') {
        const addr = args[1] ?? ''
        return addr.startsWith('/') || addr.startsWith('unix@') ? runtime(addr.replace(/^unix@/, ''), 'stats socket') : null
      }
      if (name.startsWith('lua-')) return `${name}: Lua runs code as root when HAProxy starts`
      return null
  }
}

/** Every problem in a config, in order (the same line twice is two problems). */
export function configDirectiveProblems(text: string, path = ''): string[] {
  const one = webFlavor(path)
  const flavors: WebFlavor[] = one ? [one] : ['nginx', 'caddy', 'apache', 'haproxy']
  const out: string[] = []
  for (const flavor of flavors) {
    // Apache joins a line ending in a backslash with the next before it reads it. Caddy is read both ways, so a
    // continuation it may take cannot hide a directive.
    const texts = flavor === 'apache' ? [text.replace(/\\\r?\n/g, '')] : flavor === 'caddy' ? [text, text.replace(/\\\r?\n/g, '')] : [text]
    // Each problem as many times as the reading that finds it most often.
    const most = new Map<string, number>()
    for (const t of texts) {
      const count = new Map<string, number>()
      for (const words of configStatements(t, flavor)) {
        const p = checkStatement(flavor, path, words)
        if (p) count.set(p, (count.get(p) ?? 0) + 1)
      }
      for (const [p, c] of count) most.set(p, Math.max(most.get(p) ?? 0, c))
    }
    for (const [p, c] of most) for (let k = 0; k < c; k++) out.push(p)
  }
  return out
}

/** The first problem in a config, or `null`. */
export function configDirectiveProblem(text: string, path = ''): string | null {
  return configDirectiveProblems(text, path)[0] ?? null
}

/**
 * The first problem in `after` that `before` did not have: a step may edit a file that already holds lines the filter
 * would refuse (a packaged config), but may not add one, however it splits it across steps.
 */
export function newConfigDirectiveProblem(before: string, after: string, path: string): string | null {
  const old = configDirectiveProblems(before, path)
  for (const p of configDirectiveProblems(after, path)) {
    const i = old.indexOf(p)
    if (i >= 0) old.splice(i, 1)
    else return p
  }
  return null
}

/** Files a plan may not write at all, whatever the content (R2: Caddy JSON config is not read by the filter). */
export function configPathProblem(path: string): string | null {
  // Shell, not config: every apachectl (and the server's start) sources envvars as root (security review of #214, B1).
  if (/^\/etc\/apache2\/(envvars|magic)$/.test(path)) return `${path}: a shell or data file of Apache, not config, is not written by plans`
  if (path.startsWith('/etc/caddy/') && /\.json$/i.test(path)) return `${path}: Caddy JSON config is not written by plans (Caddyfiles only)`
  return null
}

/** `file.edit`: the text with the block between the YODA markers put in (at the end when new) or taken out. */
export function blockEdit(text: string, marker: string, block: string, state: 'present' | 'absent', comment: string): string {
  const begin = `${comment} BEGIN YODA ${marker}`
  const end = `${comment} END YODA ${marker}`
  const lines = text.split('\n')
  const b = lines.indexOf(begin)
  const e = b >= 0 ? lines.indexOf(end, b + 1) : -1
  const body = block.replace(/\n+$/, '').split('\n')
  if (b >= 0 && e >= 0) {
    const replaced = state === 'present' ? [begin, ...body, end] : []
    return [...lines.slice(0, b), ...replaced, ...lines.slice(e + 1)].join('\n')
  }
  if (state === 'absent') return text
  const trailing = text.endsWith('\n') || text === ''
  const base = trailing ? text : `${text}\n`
  return `${base}${[begin, ...body, end].join('\n')}\n`
}
