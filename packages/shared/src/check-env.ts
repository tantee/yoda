import { z } from 'zod'

/**
 * 1.87.0: Import for a repository's "environment for checks" (the dev profile's `checkEnv`). Every .env file is masked
 * while a runner works, so the values a build needs are set in Yoda, and the agent sees them: never a secret. The
 * import pre-fills them from the repository's committed example files (or a pasted .env text) as a preview a person
 * ticks and saves. Values that look secret start unticked and blank; nothing is stored until the person saves.
 */

/** Example files a repository commits beside its .env (read as they are). */
export const ENV_EXAMPLE_NAMES = ['.env.example', '.env.sample', '.env.template', '.env.dist'] as const
/** Folders where a repository keeps them besides its root (and one level under `apps/` and `packages/`). */
export const ENV_IMPORT_DIRS = ['config', 'backend', 'frontend', 'server', 'client', 'api', 'web', 'app', 'docker', 'deploy', 'src'] as const
export const ENV_IMPORT_PARENTS = ['apps', 'packages', 'services'] as const

/** An example file's name (any case). */
export const isEnvExampleName = (name: string): boolean => (ENV_EXAMPLE_NAMES as readonly string[]).includes(name.toLowerCase())
/** A real .env file's name (`.env`, `.env.local`, `.env.production`, …; not an example). */
export const isRealEnvName = (name: string): boolean => /^\.env(\.[^/]+)?$/i.test(name) && !isEnvExampleName(name) && !/^\.env\.(defaults?|tmpl|tpl)$/i.test(name)

export type EnvEntry = { name: string; value: string }

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * The settings in a .env text: `NAME=value`, `export NAME=value`; `#` comments (a whole line, or after an unquoted
 * value with a space before it: `COLOR=#fff` keeps its value); single quotes literal, double quotes with `\n`, `\"` and `\\`; a double- or
 * single-quoted value may run over several lines. A later line wins. Lines that are not settings are skipped.
 */
export function parseEnvText(text: string): EnvEntry[] {
  const out = new Map<string, string>()
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$/.exec(lines[i]!)
    if (!m) continue
    const name = m[1]!
    let rest = m[2]!
    let value: string
    const q = rest[0]
    if (q === '"' || q === "'") {
      // The closing quote, maybe on a later line.
      let body = rest.slice(1)
      let end = closingQuote(body, q)
      while (end < 0 && i + 1 < lines.length) {
        i++
        body += `\n${lines[i]}`
        end = closingQuote(body, q)
      }
      if (end < 0) continue
      value = body.slice(0, end)
      if (q === '"') value = value.replace(/\\(n|r|t|"|\\)/g, (_, c: string) => ({ n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' })[c]!)
    } else {
      rest = rest.replace(/\s#.*$/, '')
      value = rest.trim()
    }
    if (NAME.test(name)) {
      out.delete(name)
      out.set(name, value)
    }
  }
  return [...out].map(([name, value]) => ({ name, value }))
}

function closingQuote(body: string, q: string): number {
  for (let i = 0; i < body.length; i++) {
    if (q === '"' && body[i] === '\\') {
      i++
      continue
    }
    if (body[i] === q) return i
  }
  return -1
}

/** A name that says it holds a secret. */
/** A name of a plainly non-secret setting: a mode, a port, a host, a flag, a level, a time zone. */
const PLAIN_NAME = /^(NODE_ENV|APP_ENV|RAILS_ENV|RACK_ENV|FLASK_ENV|DJANGO_SETTINGS_MODULE|SPRING_PROFILES_ACTIVE|ENV|ENVIRONMENT|MODE|DEBUG|TZ|LANG|LOCALE|LOG_LEVEL|LOGLEVEL|PORT|HOST|HOSTNAME|[A-Z0-9_]*_(PORT|HOST|HOSTNAME|ENV|MODE|LEVEL|TIMEOUT|LIMIT|COUNT|SIZE|TTL|ENABLED|DISABLED|DEBUG|LOCALE|REGION|ZONE|URL|URI|PATH|DIR|NAME|VERSION)|(ENABLE|DISABLE|FEATURE|FF|USE|ALLOW)_[A-Z0-9_]*)$/i
/**
 * A secret's name. Re-review 3 of PR #170, L4: words that are secrets wherever they appear (`DB_PASSWORD`,
 * `GITHUB_TOKEN`, `APISECRET`), and short words that count only as a whole part of the name (`DB_PW`, `ADMIN_PIN`,
 * `JWT_SIGNING`: not `SIGNUP_ENABLED`, `DESIGN_SYSTEM`, `ASSIGNEE_GROUP` or `PINNED`) and not in a plain setting's name.
 */
const SECRET_WORD = /(PASSWORD|PASSWD|PASSPHRASE|SECRET|TOKEN|APIKEY|PRIVATE|CREDENTIAL|BEARER|WEBHOOK|ENCRYPT|CIPHER|HMAC|COOKIE)/i
const SECRET_PART = /^(KEYS?|PWD|PASS|PW|PIN|OTP|TOTP|DSN|AUTH|OAUTH|SIGN|SIGNING|SIGNATURE|SALT|SESSION|CERT|SEED|CREDS?)$/i
const nameParts = (name: string): string[] => name.split(/[^A-Za-z0-9]+|(?<=[a-z])(?=[A-Z])/).filter(Boolean)
const secretName = (name: string): boolean => SECRET_WORD.test(name) || /[A-Z]KEYS?$/i.test(name) || (!PLAIN_NAME.test(name) && nameParts(name).some((p) => SECRET_PART.test(p)))

/** A value that is plainly a setting: a URL (credentials and token parameters are caught first), a version, a release. */
const SETTING_VALUE = /^([a-z][a-z0-9+.-]*:\/\/\S+|v?\d+(\.\d+)+([-+][\w.-]+)?|(v|release|rel|build|r)[-_.]?\d[\w.-]*)$/i

/** A value with credentials or that looks random (a key, a token, a hash). */
export function secretValue(value: string): boolean {
  const v = value.trim()
  if (!v) return false
  if (/:\/\/[^/?#\s]*@/.test(v) || /[^\s:/@]+:[^\s/@]+@/.test(v)) return true
  if (/(^|[?&;,\s])[\w.-]*(token|key|secret|password|passwd|pwd|pass|auth|sig|signature|credential|session)[\w.-]*=/i.test(v)) return true
  if (/-----BEGIN [A-Z ]*(PRIVATE KEY|CERTIFICATE)/.test(v)) return true
  if (/^(sk|pk|rk|ghp|gho|ghs|glpat|xox[abpr]|AKIA|AIza|ya29)[_-]?[A-Za-z0-9]/.test(v)) return true
  if (/[A-Za-z0-9+/=_-]{32,}/.test(v)) return true
  for (const run of v.match(/[A-Za-z0-9+/=_-]{16,}/g) ?? []) if (/\d/.test(run) && /[A-Za-z]/.test(run) && !/^[a-z]+([-_][a-z]+)*$/.test(run)) return true
  if (/[0-9a-fA-F]{24,}/.test(v)) return true
  return false
}

/** A setting that looks secret: by its name or its value. A plainly non-secret name with a plain value is not. */
export function secretLooking(name: string, value: string): boolean {
  if (secretName(name)) return true
  if (secretValue(value)) return true
  // Security re-review 2 of PR #170, V5: short secrets (`Zq7Xw2Vt9Ks4`, `Hello123World`): 8 or more characters with
  // letters and digits, under a name that is not plainly a setting.
  // Re-review 3, L4: not a setting's value either: a URL without credentials (those are caught above), a version or a
  // release (`v1.2.3`, `release-2024`), nor any value under an id's name (`BUILD_ID`).
  if (!PLAIN_NAME.test(name) && !SETTING_VALUE.test(value.trim()) && !/(^|_)IDS?$/i.test(name) && value.trim().length >= 8 && /[A-Za-z]/.test(value) && /\d/.test(value)) return true
  if (/[\r\n]/.test(value)) return true
  return false
}

/** A plainly non-secret setting (it starts ticked with its value). */
export const plainSetting = (name: string, value: string): boolean => !secretLooking(name, value) && (PLAIN_NAME.test(name) || /^(true|false|yes|no|on|off|\d{1,6}|[a-z][a-z0-9_-]{0,30})$/i.test(value.trim()) || value.trim() === '')

export const CheckEnvImportRow = z.object({
  name: z.string(),
  /** Blank when it looks secret or comes from a real .env file (the value never leaves core then), or has none. */
  value: z.string(),
  /** Ticked to start with. */
  checked: z.boolean(),
  /** Looks secret: unticked, blank, and the row says the value will be visible to the AI. */
  secret: z.boolean(),
  /** From a real .env file committed by mistake. */
  fromReal: z.boolean(),
  /** new: not set yet; changed: set to another value; same: set to this value. */
  status: z.enum(['new', 'changed', 'same']),
  /** The value set now (for `changed` and `same`). */
  current: z.string().nullable(),
  /** The files it came from (`pasted` for a pasted text). */
  sources: z.array(z.string()),
})
export type CheckEnvImportRow = z.infer<typeof CheckEnvImportRow>

export const CheckEnvImport = z.object({
  rows: z.array(CheckEnvImportRow),
  /** The files read (repository path). */
  files: z.array(z.string()),
  /** Real .env files the repository commits: a warning. */
  realFiles: z.array(z.string()),
  /** The repository has no default branch, or its host could not be read. */
  problem: z.enum(['no_default_branch', 'host_unavailable']).nullable(),
})
export type CheckEnvImport = z.infer<typeof CheckEnvImport>

/**
 * The preview rows from what was found (files in order: a later file does not replace an earlier one's value) against
 * what is set. A secret-looking value is blank and unticked; a plain one is ticked unless it would change a value
 * already set (kept as it is until the person ticks it); one from a real .env file is never ticked to start with.
 */
export function importRows(found: readonly { source: string; real: boolean; entries: readonly EnvEntry[] }[], existing: readonly EnvEntry[]): CheckEnvImportRow[] {
  const set = new Map(existing.map((e) => [e.name, e.value]))
  const rows = new Map<string, CheckEnvImportRow>()
  for (const f of found) {
    for (const e of f.entries) {
      const known = rows.get(e.name)
      if (known) {
        if (!known.sources.includes(f.source)) known.sources.push(f.source)
        if (f.real && !known.fromReal) {
          known.fromReal = true
          known.checked = false
        }
        continue
      }
      const secret = secretLooking(e.name, e.value)
      // V5: a real .env file committed by mistake gives names only; no value of it leaves core.
      const value = secret || f.real ? '' : e.value
      const current = set.has(e.name) ? set.get(e.name)! : null
      // (A secret-looking one is not compared: its value is not shown.)
      const status = current === null ? 'new' : secret || current === value ? 'same' : 'changed'
      rows.set(e.name, {
        name: e.name,
        value,
        checked: !secret && !f.real && status === 'new' && plainSetting(e.name, e.value),
        secret,
        fromReal: f.real,
        status,
        current,
        sources: [f.source],
      })
    }
  }
  return [...rows.values()]
}

/** The setting after the ticked rows: what is set stays, a ticked row sets its name (in place, or added at the end). */
export function mergeCheckEnv(existing: readonly EnvEntry[], ticked: readonly EnvEntry[]): EnvEntry[] {
  const out = existing.map((e) => ({ ...e }))
  for (const t of ticked) {
    // V6: one line, and never a single quote with `$`, a backquote, a backslash or a double quote (the schema's rule).
    if (!NAME.test(t.name) || /[\r\n\0]/.test(t.value) || (t.value.includes("'") && /[$`\\"]/.test(t.value))) continue
    const at = out.findIndex((e) => e.name === t.name)
    if (at >= 0) out[at] = { name: t.name, value: t.value }
    else out.push({ name: t.name, value: t.value })
  }
  return out
}
