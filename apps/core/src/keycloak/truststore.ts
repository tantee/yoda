import { X509Certificate } from 'node:crypto'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { DirectoryCaView, DirectoryCert } from '@yoda/shared'

/**
 * The built-in Keycloak's extra trust (docs/operations.md, section 4c): the organisation's internal CA for ldaps://
 * and StartTLS to its directory. The `keycloak-truststore` volume is mounted read-write in core
 * (YODA_KEYCLOAK_TRUSTSTORE_DIR) and read-only in Keycloak, whose KC_TRUSTSTORE_PATHS is its `certs/` folder:
 *
 *   certs/yoda-directory-ca-<n>.pem   one certificate each (0644; public, never a key)
 *   state.json                        when the certificates last changed and a restart was last asked for
 *   restart-request                   the time of the last request (Unix seconds); ops/keycloak/start.sh watches it
 *
 * Keycloak reads its truststore at start only: after a change, a restart (Yoda asks through restart-request, or the
 * admin runs the command shown) puts it in use. A TLS test that passes after the change also counts as in use.
 */

export const CA_PREFIX = 'yoda-directory-ca-'
/** How long a restart counts as in progress after the request (Keycloak takes about a minute). */
const RESTART_WINDOW_MS = 3 * 60_000
/**
 * The fewest minutes between two restart requests, whoever asks (security review of 1.88.0, M1): no session, however
 * many admins or tokens, can keep sign-in down. A request is only taken while a change waits for one.
 */
export const RESTART_COOLDOWN_MS = 10 * 60_000
/** A lock left by a process that died while asking is stale after this. */
const LOCK_STALE_MS = 60_000
/** The command for the host, in the install folder (docs/operations.md, section 3: the `dc` alias). */
export const RESTART_COMMAND = 'docker compose --env-file .env --env-file release.env -f docker-compose.yml -f docker-compose.prod.yml restart keycloak'

type State = { changedAt?: string; requestedAt?: string; confirmedAt?: string }

export class TruststoreError extends Error {
  constructor(
    readonly code: 'unavailable' | 'not_pem' | 'private_key' | 'not_ca' | 'expired' | 'too_many' | 'restart_not_needed' | 'restart_cooldown' | 'restart_busy',
    /** For restart_cooldown: seconds until a request is taken again. */
    readonly retryAfter?: number,
  ) {
    super(`truststore: ${code}`)
    this.name = 'TruststoreError'
  }
}

const BLOCK = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+?-----END CERTIFICATE-----/g

const dnLine = (dn: string): string =>
  dn
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join(', ')

export function certOf(c: X509Certificate): DirectoryCert {
  return {
    subject: dnLine(c.subject),
    issuer: dnLine(c.issuer),
    validFrom: new Date(c.validFrom).toISOString(),
    validTo: new Date(c.validTo).toISOString(),
    fingerprint256: c.fingerprint256,
    ca: c.ca,
  }
}

/**
 * The CA certificates in an uploaded PEM text, normalised (one PEM block each), or why not: a key in the text, no
 * certificate, a certificate that is not a CA or has expired. At most 5.
 */
export function parseCaPem(pem: string, now: Date): { pem: string; cert: X509Certificate }[] {
  if (/PRIVATE KEY-----/.test(pem)) throw new TruststoreError('private_key')
  const blocks = pem.match(BLOCK) ?? []
  if (!blocks.length) throw new TruststoreError('not_pem')
  if (blocks.length > 5) throw new TruststoreError('too_many')
  const out: { pem: string; cert: X509Certificate }[] = []
  for (const b of blocks) {
    let cert: X509Certificate
    try {
      cert = new X509Certificate(b)
    } catch {
      throw new TruststoreError('not_pem')
    }
    if (!cert.ca) throw new TruststoreError('not_ca')
    if (new Date(cert.validTo).getTime() <= now.getTime()) throw new TruststoreError('expired')
    out.push({ pem: `${cert.toString().trim()}\n`, cert })
  }
  return out
}

export class Truststore {
  constructor(
    /** The volume's mount point in core; null without the built-in Keycloak. */
    readonly dir: string | null,
    private readonly now: () => Date = () => new Date(),
  ) {}

  get available(): boolean {
    return !!this.dir && existsSync(this.dir) && statSync(this.dir).isDirectory()
  }

  private path(...p: string[]): string {
    if (!this.available) throw new TruststoreError('unavailable')
    return join(this.dir!, ...p)
  }

  private state(): State {
    try {
      const s = JSON.parse(readFileSync(this.path('state.json'), 'utf8')) as State
      return typeof s === 'object' && s ? s : {}
    } catch {
      return {}
    }
  }

  /** Written beside the volume's root (never inside certs/, which Keycloak reads), then renamed into place. */
  private writeAtomic(file: string, text: string, mode: number): void {
    const tmp = this.path(`.${basename(file)}.tmp`)
    writeFileSync(tmp, text, { mode })
    chmodSync(tmp, mode)
    renameSync(tmp, file)
  }

  private saveState(patch: State): void {
    this.writeAtomic(this.path('state.json'), `${JSON.stringify({ ...this.state(), ...patch })}\n`, 0o644)
  }

  private files(): string[] {
    const dir = this.path('certs')
    if (!existsSync(dir)) return []
    return readdirSync(dir)
      .filter((f) => f.startsWith(CA_PREFIX) && f.endsWith('.pem'))
      .sort()
  }

  /** The certificates Yoda put there (what Keycloak trusts after its next start). */
  certs(): DirectoryCert[] {
    if (!this.available) return []
    const out: DirectoryCert[] = []
    for (const f of this.files()) {
      try {
        out.push(certOf(new X509Certificate(readFileSync(this.path('certs', f)))))
      } catch {
        // A file that no longer parses is skipped (Keycloak would skip it too).
      }
    }
    return out
  }

  view(): DirectoryCaView {
    if (!this.available) return { available: false, certs: [], restart: 'none', changedAt: null, requestedAt: null, command: RESTART_COMMAND }
    const s = this.state()
    const changed = s.changedAt ? Date.parse(s.changedAt) : 0
    const requested = s.requestedAt ? Date.parse(s.requestedAt) : 0
    const confirmed = s.confirmedAt ? Date.parse(s.confirmedAt) : 0
    let restart: DirectoryCaView['restart'] = 'none'
    if (changed && requested < changed && confirmed < changed) restart = 'needed'
    else if (requested >= changed && requested && this.now().getTime() - requested < RESTART_WINDOW_MS && confirmed < requested) restart = 'requested'
    return { available: true, certs: this.certs(), restart, changedAt: s.changedAt ?? null, requestedAt: s.requestedAt ?? null, command: RESTART_COMMAND }
  }

  /** Replaces the certificates with the ones in `pem` (checked by parseCaPem). */
  replace(pem: string): DirectoryCert[] {
    const certs = parseCaPem(pem, this.now())
    const dir = this.path('certs')
    mkdirSync(dir, { recursive: true, mode: 0o755 })
    for (const f of this.files()) rmSync(join(dir, f), { force: true })
    certs.forEach((c, i) => this.writeAtomic(join(dir, `${CA_PREFIX}${i + 1}.pem`), c.pem, 0o644))
    this.saveState({ changedAt: this.now().toISOString() })
    return certs.map((c) => certOf(c.cert))
  }

  /** Removes them; false when there was none. */
  remove(): boolean {
    const files = this.files()
    if (!files.length) return false
    for (const f of files) rmSync(this.path('certs', f), { force: true })
    this.saveState({ changedAt: this.now().toISOString() })
    return true
  }

  /**
   * Asks the keycloak container to restart (ops/keycloak/start.sh watches the file every 5 s). Taken only while a
   * change waits for a restart (`needed`), at most once per RESTART_COOLDOWN_MS across every session, and by one caller
   * at a time (an exclusive lock file, so two requests never both pass the checks).
   */
  requestRestart(): void {
    const lock = this.path('restart.lock')
    try {
      if (existsSync(lock) && this.now().getTime() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { force: true })
      closeSync(openSync(lock, 'wx', 0o600))
    } catch {
      throw new TruststoreError('restart_busy')
    }
    try {
      const now = this.now()
      const last = Date.parse(this.state().requestedAt ?? '')
      if (Number.isFinite(last) && now.getTime() - last < RESTART_COOLDOWN_MS) {
        throw new TruststoreError('restart_cooldown', Math.ceil((last + RESTART_COOLDOWN_MS - now.getTime()) / 1000))
      }
      if (this.view().restart !== 'needed') throw new TruststoreError('restart_not_needed')
      this.writeAtomic(this.path('restart-request'), `${Math.floor(now.getTime() / 1000)}\n`, 0o644)
      this.saveState({ requestedAt: now.toISOString() })
    } finally {
      rmSync(lock, { force: true })
    }
  }

  /** A TLS test passed: Keycloak trusts what is there now. */
  confirm(): void {
    if (!this.available) return
    const s = this.state()
    if (s.changedAt && (!s.confirmedAt || Date.parse(s.confirmedAt) < Date.parse(s.changedAt))) this.saveState({ confirmedAt: this.now().toISOString() })
  }
}
