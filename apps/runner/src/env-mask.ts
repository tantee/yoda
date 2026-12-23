import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, opendirSync, openSync, readdirSync, readSync, renameSync, writeFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, join } from 'node:path'

/**
 * 1.87.0: a runner agent reads a .env file masked (docs/design/runner-supervised-approvals.md, "Masked .env reads").
 *
 * The owner's decision: reading `.env` or `.env.*` is not a person's call. The agent reads a copy in the run's private
 * folder (`maskDir`, 0700) with the setting names and every value masked (`NAME=••••`), except a short list of plainly
 * non-secret names (NODE_ENV, PORT, HOST, *_URL, *_SCHEMA*, …) whose value has no credentials in it. Comments and any
 * line that is not `NAME=value` are masked too. `.env.example` and `.env.sample` are read as they are. The real file
 * is read only by the runner, so its secrets never reach the agent, core's AI, the task page or the logs.
 */

/** A .env file's name: `.env`, `.env.local`, `.env.production`, … (any case). */
const ENV_NAME = /^\.env(\.[^/]+)?$/i
/** The templates a repository keeps beside it, read as they are. */
const ENV_TEMPLATE = /^\.env\.(example|sample)$/i

/** A .env file whose values are masked (not `.env.example` / `.env.sample`). */
export const isEnvFileName = (name: string): boolean => ENV_NAME.test(name) && !ENV_TEMPLATE.test(name)
/** `.env.example` / `.env.sample`. */
export const isEnvTemplateName = (name: string): boolean => ENV_TEMPLATE.test(name)

/** Names whose value may stay visible (only when the value has no credentials in it). */
const PLAIN_NAME = /^(NODE_ENV|APP_ENV|ENV|ENVIRONMENT|PORT|HOST|HOSTNAME|TZ|LOG_LEVEL|[A-Z0-9_]*_(URL|URI|HOST|PORT|ENV)|[A-Z0-9_]*SCHEMA[A-Z0-9_]*)$/i
/** …unless the name itself says it holds a secret (`AUTH_URL`, `SECRET_SCHEMA_URL`). */
const SECRET_NAME = /(SECRET|TOKEN|PASS|PWD|KEY|AUTH|CREDENTIAL|PRIVATE|SIGNATURE|SALT|COOKIE|SESSION|CERT|DSN)/i

export const MASK = '••••'

/** A value with no credentials in it: no `user:pass@` or `user@` in a URL, no `token=`/`key=`, no long base64 or hex. */
export function plainValue(raw: string): boolean {
  let v = raw.trim()
  const q = v[0]
  if (q === '"' || q === "'") {
    if (v.length < 2 || v[v.length - 1] !== q || v.slice(1, -1).includes(q)) return false
    v = v.slice(1, -1)
  }
  if (v.length > 200 || /[\r\n\\$`]/.test(v)) return false
  if (/:\/\/[^/?#\s]*@/.test(v) || /[^\s:/@]+:[^\s/@]+@/.test(v)) return false
  if (/(^|[?&;,\s#])[\w.-]*(token|key|secret|password|passwd|pwd|pass|auth|sig|signature|credential|session|code)[\w.-]*=/i.test(v)) return false
  if (/[A-Za-z0-9+=_-]{32,}/.test(v)) return false
  for (const run of v.match(/[A-Za-z0-9+=_-]{20,}/g) ?? []) if (/\d/.test(run) || (/[a-z]/.test(run) && /[A-Z]/.test(run))) return false
  if (/[0-9a-fA-F]{16,}/.test(v)) return false
  return true
}

const LINE = /^(\s*)(export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)(\s*=\s*)(.*)$/

/** A .env file's text, masked: the names kept, every value masked but plainly non-secret ones. */
export function maskEnvText(text: string): string {
  const out: string[] = []
  // Inside a quoted value that runs over several lines: every line of it is masked.
  let open: string | null = null
  for (const line of text.split('\n')) {
    if (open) {
      out.push(MASK)
      if (closes(line, open)) open = null
      continue
    }
    if (!line.trim()) {
      out.push(line)
      continue
    }
    if (line.trim().startsWith('#')) {
      out.push(`#${MASK}`)
      continue
    }
    const m = LINE.exec(line)
    if (!m) {
      out.push(MASK)
      continue
    }
    const [, lead = '', exp = '', name = '', eq = '', value = ''] = m
    const v = value.trim()
    if ((v[0] === '"' || v[0] === "'") && !closes(v.slice(1), v[0])) open = v[0]
    if (!v) out.push(`${lead}${exp}${name}${eq.trimEnd()}`)
    // Security review of PR #170, L3: a shown value without its comment (`PORT=3000 # old db pass: …`).
    else if (!open && PLAIN_NAME.test(name) && !SECRET_NAME.test(name) && plainValue(stripComment(v)) && !/[#\s]/.test(stripComment(v).replace(/^(["'])[\s\S]*\1$/, 'x'))) out.push(`${lead}${exp}${name}=${stripComment(v)}`)
    else out.push(`${lead}${exp}${name}=${MASK}`)
  }
  return out.join('\n')
}

/** Does the rest of a quoted value close its quote (an unescaped one)? */
function closes(rest: string, q: string): boolean {
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '\\' && q === '"') i++
    else if (rest[i] === q) return true
  }
  return false
}

/** An unquoted value without its trailing ` # comment`. */
const stripComment = (v: string) => {
  const q = v[0]
  if (q !== '"' && q !== "'") return v.replace(/\s+#.*$/, '')
  // A quoted value: up to its closing quote (what follows is a comment or nothing).
  for (let i = 1; i < v.length; i++) {
    if (v[i] === '\\' && q === '"') i++
    else if (v[i] === q) return v.slice(0, i + 1)
  }
  return v
}

/** The masked copy's path for a real file: a folder per file (by its path's hash), the name without its dot. */
export function maskedCopyPath(maskDir: string, real: string): string {
  const id = createHash('sha256').update(real).digest('hex').slice(0, 16)
  return join(maskDir, id, basename(real).replace(/^\.+/, '') || 'env')
}

/** At most this much of a .env file is read; a larger one is masked whole. */
const MAX_BYTES = 1024 * 1024

/**
 * Is `real` (links already resolved) a regular file now? Only those are masked; a missing file, a folder (a Python
 * virtualenv named `.env`) or anything else keeps the policy's own rule for credential files.
 */
export function regularFile(real: string): boolean {
  try {
    return lstatSync(real).isFile()
  } catch {
    return false
  }
}

/**
 * Writes the masked copy of `real` at `to` (`plain`: a template, copied as it is). The file is opened without following
 * a link (one put in its place after the policy looked is not read), must be a regular file, and is read up to 1 MiB.
 * The copy is written whole and then moved into place, so a reader never sees half of it.
 */
export function writeMaskedCopy(real: string, to: string, plain = false): void {
  let text: string
  let fd = -1
  try {
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const st = fstatSync(fd)
    if (!st.isFile()) text = `#${MASK} (not a regular file)`
    else if (st.size > MAX_BYTES) text = `#${MASK} (larger than 1 MiB: masked whole)`
    else {
      const buf = Buffer.alloc(st.size)
      let got = 0
      while (got < buf.length) {
        const n = readSync(fd, buf, got, buf.length - got, got)
        if (!n) break
        got += n
      }
      const raw = buf.subarray(0, got).toString('utf8')
      text = plain ? raw : maskEnvText(raw)
    }
  } catch {
    text = `#${MASK} (could not be read)`
  } finally {
    if (fd >= 0) closeSync(fd)
  }
  const dir = join(to, '..')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmp = `${to}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, text, { mode: 0o600 })
  renameSync(tmp, to)
}

/**
 * Is there a .env file (or a template: their names are excluded the same way) under `dir`, for a recursive search
 * (grep -r, rg)? Links are not followed (neither tool follows them while it walks), `.git` and `node_modules` are
 * skipped (`nodeModules`: searched too). Past `cap` entries the answer is yes: the search then excludes .env files
 * whether or not there is one.
 */
export function envFileUnder(dir: string, cap = 20_000, nodeModules = false, except?: ReadonlySet<string>): boolean {
  const stack = [dir]
  let seen = 0
  while (stack.length) {
    const d = stack.pop()!
    let entries
    try {
      entries = readdirSync(d, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (++seen > cap) return true
      // (`except`: the files the runner masked are not counted, nor templates.)
      if (ENV_NAME.test(e.name) && !(except && (except.has(join(d, e.name)) || ENV_TEMPLATE.test(e.name)))) return true
      if (e.isDirectory() && e.name !== '.git' && (nodeModules || e.name !== 'node_modules')) stack.push(join(d, e.name))
    }
  }
  return false
}

export const ENV_SCAN_LIMIT = 50_000

/**
 * Security review of PR #170, B1: the .env files (not templates) under `dir` that are plain files, as the sandbox sees
 * them: links are not followed, `.git` and `node_modules` are skipped. Null if the scan is incomplete (past `cap`
 * entries or a directory could not be read). Read in batches so even a single huge directory stays bounded.
 */
export function envFilesUnder(dir: string, cap = ENV_SCAN_LIMIT): string[] | null {
  const out: string[] = []
  const stack = [dir]
  let seen = 0
  while (stack.length) {
    const d = stack.pop()!
    try {
      const entries = opendirSync(d)
      try {
        for (let e = entries.readSync(); e; e = entries.readSync()) {
          if (++seen > cap) return null
          if (e.isFile() && isEnvFileName(e.name)) out.push(join(d, e.name))
          else if (e.isDirectory() && e.name !== '.git' && e.name !== 'node_modules') stack.push(join(d, e.name))
        }
      } finally {
        entries.closeSync()
      }
    } catch {
      return null
    }
  }
  return out
}

/**
 * Security review of PR #188 (L3): `envFileUnder` without blocking the runner: the same walk (links not followed,
 * `.git` skipped, `node_modules` when asked, `except` and templates not counted), awaiting each folder's listing.
 * Past `cap` entries the answer is yes.
 */
export async function envFileUnderAsync(dir: string, cap = 20_000, nodeModules = false, except?: ReadonlySet<string>, stop?: () => boolean): Promise<boolean> {
  const stack = [dir]
  let seen = 0
  while (stack.length) {
    // A stopped scan finds "one" (the caller fails closed).
    if (stop?.()) return true
    const d = stack.pop()!
    let entries
    try {
      entries = await readdir(d, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      if (++seen > cap) return true
      if (ENV_NAME.test(e.name) && !(except && (except.has(join(d, e.name)) || ENV_TEMPLATE.test(e.name)))) return true
      if (e.isDirectory() && e.name !== '.git' && (nodeModules || e.name !== 'node_modules')) stack.push(join(d, e.name))
    }
  }
  return false
}
