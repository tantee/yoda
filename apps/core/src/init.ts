import { randomBytes } from 'node:crypto'
import { chmodSync, chownSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The one-shot `init` service (installer proposal §3.2, spike R3): fills the `yoda-bootstrap` volume before
 * postgres, rustfs, migrate, core and backup start. Layout (init runs as root):
 *
 *   <dir>                          0750 root:10500
 *     postgres-password            0640 root:10500  postgres (POSTGRES_PASSWORD_FILE, read as root)
 *     s3-access-key, s3-secret-key 0640 root:10500  rustfs (RUSTFS_*_FILE, group_add 10500)
 *     bootstrap.env                0640 root:10500  core, migrate, backup: DATABASE_URL and S3_* (no master key)
 *     core/                        0700 1000:1000   core only
 *       master-key                 0600 1000:1000
 *       keycloak-client-secret     0600 1000:1000   the built-in Keycloak only: core's `yoda-core` client
 *     keycloak/                    0750 root:10500  the built-in Keycloak only (YODA_KEYCLOAK_ENABLED=true)
 *       db-password                0640 root:10500  migrate sets the `keycloak` database role's password from it
 *       admin-password             0600 root:root   the master realm's first admin (init copies it, below)
 *
 * With the built-in Keycloak, init also fills its own volume (`keycloak-bootstrap`, docs/operations.md section 4c),
 * which only the keycloak container mounts (read-only): its database password, the master realm's first admin and
 * the realm import that creates the `yoda` realm with core's service account. Keycloak runs as uid 1000 like core,
 * so it never mounts this volume (core/ holds the master key).
 *
 *   <keycloak dir>                 0700 1000:0
 *     db-password, admin-password  0400 1000:0
 *     yoda-realm.json              0400 1000:0      the realm and the `yoda-core` client with its secret
 *
 * Per value: env set → written to the file (env wins; existing `.env` installs flow through unchanged); file
 * exists → kept; neither → generated. An env value that replaces a different stored one keeps the old value in
 * `<file>.prev`, so a mistyped .env value never destroys the only copy of a key. A second, different replacement
 * is refused while `<file>.prev` holds a third value (it would be lost); swapping back to the `.prev` value is
 * allowed (both stay). bootstrap.env is derived again on every run. It refuses (exit 1) when the Postgres data
 * directory already holds a database but its password is unknown. Never prints a value. The install id lives in
 * the database (`setup_state.install_id`), not here.
 */

export const BOOTSTRAP_GID = 10500
/** The `node` user of the core image. */
export const CORE_UID = 1000

const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'

/** Random characters from A-Z a-z 0-9 (no quoting needed in a URL or a shell), without modulo bias. */
export function randomAlnum(length: number, bytes: (n: number) => Buffer = randomBytes): string {
  let out = ''
  while (out.length < length) {
    for (const b of bytes(length * 2)) {
      // 248 = 62 * 4: values at or above it would favour the first characters.
      if (b < 248 && out.length < length) out += ALNUM[b % 62]
    }
  }
  return out
}

export type InitOptions = {
  /** The bootstrap volume (`/var/lib/yoda`). */
  dir: string
  /** The Postgres data volume mounted read-only (`/probe/pgdata`); absent = no check. */
  pgdata?: string
  env: NodeJS.ProcessEnv
  /** Ownership changes; a no-op unless running as root (tests record the calls). */
  chown?: (path: string, uid: number, gid: number) => void
  log?: (line: string) => void
  random?: { alnum(n: number): string; key(): string }
  /** The built-in proxy's state directory (the proxy-state volume), given to core's user; absent = skipped. */
  proxyStateDir?: string
  /** The built-in Keycloak's volume (keycloak-bootstrap); filled only with YODA_KEYCLOAK_ENABLED=true. */
  keycloakDir?: string
  /** The keycloak-truststore volume (the directory's internal CA), given to core's user; absent = skipped. */
  keycloakTruststoreDir?: string
}

/** The keycloak image's user (uid 1000, group root, as its files are). */
export const KEYCLOAK_UID = 1000

/** The service-account client core configures the `yoda` realm with (keycloak/admin.ts). */
export const KEYCLOAK_CORE_CLIENT = 'yoda-core'
export const KEYCLOAK_REALM = 'yoda'
/** The master realm's first admin (temporary in Keycloak's terms: the docs say to replace it). */
export const KEYCLOAK_ADMIN_USER = 'yoda-admin'
/** What core may do in the `yoda` realm: its users, groups, clients and settings; never another realm. */
export const KEYCLOAK_CORE_ROLES = ['manage-realm', 'manage-users', 'manage-clients', 'view-realm', 'view-users', 'view-clients', 'query-users', 'query-groups', 'query-clients']

/**
 * The realm import Keycloak reads on its first start (`--import-realm`; an existing realm is never imported again):
 * only the realm and core's service-account client, with the roles it needs to manage this one realm. Everything
 * else (the portal's client, groups, mappers, policies, URLs) core applies through the admin API, idempotently, on
 * every start and whenever the public URL changes (keycloak/sync.ts), so an upgrade can change it.
 */
export function keycloakRealmImport(clientSecret: string): string {
  return `${JSON.stringify(
    {
      realm: KEYCLOAK_REALM,
      enabled: true,
      sslRequired: 'external',
      registrationAllowed: false,
      bruteForceProtected: true,
      clients: [
        {
          clientId: KEYCLOAK_CORE_CLIENT,
          name: 'Yoda core (configures this realm; do not delete)',
          enabled: true,
          protocol: 'openid-connect',
          publicClient: false,
          clientAuthenticatorType: 'client-secret',
          secret: clientSecret,
          serviceAccountsEnabled: true,
          standardFlowEnabled: false,
          implicitFlowEnabled: false,
          directAccessGrantsEnabled: false,
          frontchannelLogout: false,
          // Only the roles below reach its tokens (no full scope), and the admin API's audience (Keycloak 26.8 checks
          // it: `kc-admin-api`).
          fullScopeAllowed: false,
          defaultClientScopes: ['kc-admin-api', 'roles', 'basic', 'service_account'],
          optionalClientScopes: [],
        },
      ],
      clientScopeMappings: { 'realm-management': [{ client: KEYCLOAK_CORE_CLIENT, roles: KEYCLOAK_CORE_ROLES }] },
      users: [
        {
          username: `service-account-${KEYCLOAK_CORE_CLIENT}`,
          enabled: true,
          serviceAccountClientId: KEYCLOAK_CORE_CLIENT,
          clientRoles: { 'realm-management': KEYCLOAK_CORE_ROLES },
        },
      ],
    },
    null,
    2,
  )}\n`
}

export class InitRefusedError extends Error {}

type Secret = { file: string; envName: string; generate: () => string; uid: number; gid: number; mode: number }

const defaultChown = (path: string, uid: number, gid: number) => {
  if (process.getuid?.() === 0) chownSync(path, uid, gid)
}

/** The path's type without following a link: null when it does not exist. */
function kind(path: string): 'file' | 'dir' | 'other' | null {
  try {
    const st = lstatSync(path)
    return st.isFile() ? 'file' : st.isDirectory() ? 'dir' : 'other'
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') return null
    throw err
  }
}

/** A target must be a regular file (or absent): a symlink could point the root-run init anywhere. */
function checkFile(path: string, name: string): void {
  const k = kind(path)
  if (k !== null && k !== 'file') throw new InitRefusedError(`init: ${name} is not a regular file; remove it and run init again`)
}

function checkDir(path: string, name: string): void {
  const k = kind(path)
  if (k !== null && k !== 'dir') throw new InitRefusedError(`init: ${name} is not a directory; remove it and run init again`)
}

/** A stored single-line value, trimmed; null when absent or empty. More than one line is refused. */
function readValue(path: string, name: string): string | null {
  checkFile(path, name)
  if (kind(path) === null) return null
  const v = readFileSync(path, 'utf8').trim()
  if (/[\r\n]/.test(v)) throw new InitRefusedError(`init: ${name} holds more than one line; fix or remove it`)
  return v || null
}

function fsyncDir(dir: string): void {
  try {
    const fd = openSync(dir, 'r')
    try {
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
  } catch {
    // Not every platform syncs a directory; the rename is still atomic.
  }
}

/**
 * Atomic, durable write: a temp file with the mode and owner set, flushed, renamed over the target, then the
 * directory flushed, so a power cut leaves the old value or the new one, never an empty file.
 */
function writeValue(path: string, value: string, mode: number, own: (p: string) => void): void {
  const tmp = `${path}.tmp`
  rmSync(tmp, { force: true })
  const fd = openSync(tmp, 'wx', mode)
  try {
    writeSync(fd, value)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  chmodSync(tmp, mode)
  own(tmp)
  renameSync(tmp, path)
  fsyncDir(dirname(path))
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$|^[A-Za-z0-9_-]+$/

/** The master key as core reads it (settings/crypto.ts loadMasterKey): base64 or base64url of 32 bytes. */
export function validMasterKey(raw: string): boolean {
  if (!BASE64.test(raw)) return false
  return Buffer.from(raw, raw.includes('-') || raw.includes('_') ? 'base64url' : 'base64').length === 32
}

export function runInit(opts: InitOptions): { generated: string[]; fromEnv: string[]; kept: string[] } {
  const { dir, env } = opts
  const chown = opts.chown ?? defaultChown
  const log = opts.log ?? ((l: string) => console.log(l))
  const random = opts.random ?? { alnum: (n: number) => randomAlnum(n), key: () => randomBytes(32).toString('base64') }
  const core = join(dir, 'core')
  const result = { generated: [] as string[], fromEnv: [] as string[], kept: [] as string[] }

  // 3.3: a database whose password nobody knows. Generating one would lock core out of it for good.
  checkDir(dir, dir)
  checkDir(core, 'core/')
  const pgPasswordFile = join(dir, 'postgres-password')
  if (opts.pgdata && kind(join(opts.pgdata, 'PG_VERSION')) !== null && !env.POSTGRES_PASSWORD?.trim() && !readValue(pgPasswordFile, 'postgres-password')) {
    throw new InitRefusedError(
      'init: an existing database was found but its password is unknown (the bootstrap volume is new or lost). Put POSTGRES_PASSWORD, ' +
        'S3_ACCESS_KEY, S3_SECRET_KEY and YODA_MASTER_KEY from section 3 of your recovery kit in .env and deploy again; without a kit, ' +
        'reset the Postgres password (docs/operations.md, section 4a, "Lost bootstrap volume")',
    )
  }

  for (const [k, v] of Object.entries(env)) {
    if (['POSTGRES_PASSWORD', 'S3_ACCESS_KEY', 'S3_SECRET_KEY', 'YODA_MASTER_KEY', 'POSTGRES_USER', 'POSTGRES_DB'].includes(k) && v && /[\r\n]/.test(v)) {
      throw new InitRefusedError(`init: ${k} must be a single line`)
    }
  }
  const envKey = env.YODA_MASTER_KEY?.trim()
  if (envKey && !validMasterKey(envKey)) {
    throw new InitRefusedError('init: YODA_MASTER_KEY must be base64 of 32 bytes (e.g. `openssl rand -base64 32`)')
  }

  mkdirSync(dir, { recursive: true })
  chmodSync(dir, 0o750)
  chown(dir, 0, BOOTSTRAP_GID)
  mkdirSync(core, { recursive: true })
  chmodSync(core, 0o700)
  chown(core, CORE_UID, CORE_UID)

  const shared = { uid: 0, gid: BOOTSTRAP_GID, mode: 0o640 }
  const secrets: Secret[] = [
    { file: 'postgres-password', envName: 'POSTGRES_PASSWORD', generate: () => random.alnum(32), ...shared },
    { file: 's3-access-key', envName: 'S3_ACCESS_KEY', generate: () => random.alnum(20), ...shared },
    { file: 's3-secret-key', envName: 'S3_SECRET_KEY', generate: () => random.alnum(40), ...shared },
    { file: 'core/master-key', envName: 'YODA_MASTER_KEY', generate: () => random.key(), uid: CORE_UID, gid: CORE_UID, mode: 0o600 },
  ]
  // The built-in Keycloak's values: generated only when it is on (never from env), and kept when it is turned off.
  const keycloak = env.YODA_KEYCLOAK_ENABLED?.trim() === 'true'
  if (keycloak) {
    checkDir(join(dir, 'keycloak'), 'keycloak/')
    mkdirSync(join(dir, 'keycloak'), { recursive: true })
    chmodSync(join(dir, 'keycloak'), 0o750)
    chown(join(dir, 'keycloak'), 0, BOOTSTRAP_GID)
    secrets.push(
      { file: 'keycloak/db-password', envName: '', generate: () => random.alnum(32), ...shared },
      { file: 'keycloak/admin-password', envName: '', generate: () => random.alnum(24), uid: 0, gid: 0, mode: 0o600 },
      { file: 'core/keycloak-client-secret', envName: '', generate: () => random.alnum(40), uid: CORE_UID, gid: CORE_UID, mode: 0o600 },
    )
  }
  // Before anything is written: a .prev that holds a third value is never overwritten (that would destroy it);
  // going back to the .prev value swaps the two, so both stay.
  for (const s of secrets) {
    const path = join(dir, s.file)
    checkFile(`${path}.prev`, `${s.file}.prev`)
    const current = readValue(path, s.file)
    const fromEnv = s.envName ? env[s.envName]?.trim() : undefined
    const prev = readValue(`${path}.prev`, `${s.file}.prev`)
    if (fromEnv && current && current !== fromEnv && prev && prev !== current && prev !== fromEnv) {
      throw new InitRefusedError(
        `init: ${s.envName} would replace ${s.file}, but ${s.file}.prev already keeps an earlier replaced value. Check which value is right; ` +
          `once ${s.file}.prev is no longer needed (for the master key: after yoda-admin rotate-master-key --finish, and when no backup needs it), remove it and deploy again`,
      )
    }
  }
  const values: Record<string, string> = {}
  for (const s of secrets) {
    const path = join(dir, s.file)
    const own = (p: string) => chown(p, s.uid, s.gid)
    checkFile(`${path}.prev`, `${s.file}.prev`)
    const current = readValue(path, s.file)
    const fromEnv = s.envName ? env[s.envName]?.trim() : undefined
    if (fromEnv) {
      if (current && current !== fromEnv) {
        // Keep what is being replaced: a wrong .env value must not destroy the only copy (checked above).
        writeValue(`${path}.prev`, current, s.mode, own)
        log(`init: ${s.file} replaced by ${s.envName}; the previous value is kept in ${s.file}.prev`)
      }
      if (current !== fromEnv) writeValue(path, fromEnv, s.mode, own)
      values[s.envName || s.file] = fromEnv
      result.fromEnv.push(s.file)
      log(`init: ${s.file} from ${s.envName}`)
    } else if (current) {
      values[s.envName || s.file] = current
      result.kept.push(s.file)
    } else {
      values[s.envName || s.file] = s.generate()
      writeValue(path, values[s.envName || s.file]!, s.mode, own)
      result.generated.push(s.file)
      log(`init: generated ${s.file}`)
    }
    // Repair modes and owners on every run (a restored volume, a hand edit).
    chmodSync(path, s.mode)
    own(path)
  }

  // Derived again on every run, so a changed POSTGRES_USER / POSTGRES_DB or env value applies.
  const user = env.POSTGRES_USER || 'yoda'
  const db = env.POSTGRES_DB || 'yoda'
  const url = `postgres://${encodeURIComponent(user)}:${encodeURIComponent(values.POSTGRES_PASSWORD!)}@postgres:5432/${encodeURIComponent(db)}`
  const lines = [
    '# Written by the init service on every start; do not edit (set the values in .env instead).',
    `DATABASE_URL=${url}`,
    `S3_ACCESS_KEY=${values.S3_ACCESS_KEY}`,
    `S3_SECRET_KEY=${values.S3_SECRET_KEY}`,
    '',
  ]
  checkFile(join(dir, 'bootstrap.env'), 'bootstrap.env')
  writeValue(join(dir, 'bootstrap.env'), lines.join('\n'), 0o640, (p) => chown(p, 0, BOOTSTRAP_GID))
  log('init: bootstrap volume ready')
  if (opts.proxyStateDir) prepareProxyState(opts.proxyStateDir, chown)
  if (opts.keycloakTruststoreDir) prepareKeycloakTruststore(opts.keycloakTruststoreDir, chown)
  if (keycloak && opts.keycloakDir) {
    writeKeycloakDir(opts.keycloakDir, {
      dbPassword: values['keycloak/db-password']!,
      adminPassword: values['keycloak/admin-password']!,
      clientSecret: values['core/keycloak-client-secret']!,
    }, chown)
    log('init: keycloak volume ready')
  }
  return result
}

/**
 * The built-in Keycloak's own volume, written again on every run from the bootstrap volume's values (the source of
 * truth, backed up with the recovery kit's volume): only what the keycloak container needs, owned by its user.
 */
export function writeKeycloakDir(
  path: string,
  v: { dbPassword: string; adminPassword: string; clientSecret: string },
  chown: (path: string, uid: number, gid: number) => void = defaultChown,
): void {
  checkDir(path, path)
  mkdirSync(path, { recursive: true })
  chmodSync(path, 0o700)
  chown(path, KEYCLOAK_UID, 0)
  const own = (p: string) => chown(p, KEYCLOAK_UID, 0)
  for (const [name, value] of [
    ['db-password', v.dbPassword],
    ['admin-password', v.adminPassword],
    ['yoda-realm.json', keycloakRealmImport(v.clientSecret)],
  ] as const) {
    const file = join(path, name)
    checkFile(file, name)
    writeValue(file, value, 0o400, own)
    chmodSync(file, 0o400)
    own(file)
  }
}

/**
 * The built-in proxy's state directory (the proxy-state volume, docs/operations.md section 4b): core's user writes
 * the proxy's site file and the organisation's certificate there, and the proxy reads it. Docker creates the volume
 * as root when the proxy mounts it first (deploy.sh's `caddy validate` run), so it is handed to core's user here,
 * on every run. 0755: the proxy reads as root; the key files core writes are 0600.
 */
export function prepareProxyState(path: string, chown: (path: string, uid: number, gid: number) => void = defaultChown): void {
  const k = kind(path)
  if (k !== null && k !== 'dir') throw new InitRefusedError(`init: ${path} is not a directory`)
  mkdirSync(path, { recursive: true })
  chmodSync(path, 0o755)
  chown(path, CORE_UID, CORE_UID)
}

/**
 * The built-in Keycloak's truststore volume (keycloak-truststore, docs/operations.md section 4c): core's user writes
 * the directory's internal CA into `certs/` (KC_TRUSTSTORE_PATHS) and the restart request, Keycloak reads them
 * (read-only). Made on every run, also without the built-in Keycloak (the folder is simply empty), so Keycloak always
 * finds `certs/`. 0755: Keycloak reads as its own user; the files hold public certificates only.
 */
export function prepareKeycloakTruststore(path: string, chown: (path: string, uid: number, gid: number) => void = defaultChown): void {
  checkDir(path, path)
  mkdirSync(path, { recursive: true })
  chmodSync(path, 0o755)
  chown(path, CORE_UID, CORE_UID)
  const certs = join(path, 'certs')
  checkDir(certs, 'certs/')
  mkdirSync(certs, { recursive: true })
  chmodSync(certs, 0o755)
  chown(certs, CORE_UID, CORE_UID)
}

// Entry: `node dist/init.js` (the compose `init` service, as root).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    runInit({
      dir: process.env.YODA_BOOTSTRAP_DIR || '/var/lib/yoda',
      pgdata: process.env.YODA_PGDATA_PROBE || '/probe/pgdata',
      env: process.env,
      ...(process.env.YODA_PROXY_STATE_DIR ? { proxyStateDir: process.env.YODA_PROXY_STATE_DIR } : {}),
      ...(process.env.YODA_KEYCLOAK_STATE_DIR ? { keycloakDir: process.env.YODA_KEYCLOAK_STATE_DIR } : {}),
      ...(process.env.YODA_KEYCLOAK_TRUSTSTORE_DIR ? { keycloakTruststoreDir: process.env.YODA_KEYCLOAK_TRUSTSTORE_DIR } : {}),
    })
  } catch (err) {
    console.error(err instanceof InitRefusedError ? err.message : `init: failed (${(err as { code?: string }).code ?? (err as Error).name})`)
    process.exit(1)
  }
}
