import { readFileSync } from 'node:fs'
import type { Config } from '../config.js'
import type { SettingActor, SettingsStore } from '../settings/store.js'
import { builtinIssuer, builtinJwksUrl, CORE_CLIENT_ID, KeycloakAdmin, KeycloakError, PORTAL_CLIENT_ID, type FetchLike } from './admin.js'

/**
 * Keeps the built-in Keycloak in step with Yoda (docs/operations.md, section 4c). While sign-in uses it (the wizard
 * chose "Built-in Keycloak", so `oidc.jwksUrl` is its internal certs URL), every start, every change of the public
 * URL or the staff group, and every 10 minutes (a missed change, a Keycloak that was down):
 *
 * 1. the realm is reconciled (keycloak/admin.ts): its frontend URL `<public URL>/auth` (so the issuer in tokens is
 *    the one below), the portal client's redirect URIs and web origin, the mappers, the staff group;
 * 2. then `oidc.issuer` follows the public URL (`<public URL>/auth/realms/yoda`), unless env sets it.
 *
 * Each reconcile also copies the portal's fun switch (department_settings.fun_mode) into the realm, for the login
 * theme (docs/design/jedi-touch.md); the admin switch kicks a reconcile at once.
 *
 * In that order: Keycloak answers for the new name first, so Yoda never expects an issuer Keycloak does not issue.
 * Changing the domain in Network/HTTPS therefore needs nothing else; people sign in again (their tokens name the
 * old issuer). A failure is retried after 30 s and shown on the sign-in step and System settings → Sign-in.
 */

export type BuiltinStatus = {
  /** The keycloak profile is on (YODA_KEYCLOAK_ENABLED=true) and core has its client secret. */
  available: boolean
  /** Sign-in uses it. */
  active: boolean
  /** The last reconcile: when, and its error code (null = ok). */
  lastSync: { at: string; ok: boolean; code: string | null; warnings: string[] } | null
  /** The values the wizard and System settings show. */
  issuer: string | null
  adminConsole: string | null
}

/** Sign-in uses the built-in Keycloak: its internal certs URL is the JWKS URL in effect. */
export function builtinActive(config: Pick<Config, 'keycloak' | 'oidcJwksUrl'>): boolean {
  return !!config.keycloak && config.oidcJwksUrl === builtinJwksUrl(config.keycloak.url)
}

/** Core's `yoda-core` client secret (init wrote it into core's own bootstrap directory); null when unreadable. */
export function readClientSecret(file: string, read: (p: string) => string = (p) => readFileSync(p, 'utf8')): string | null {
  try {
    const v = read(file).trim()
    return /^[A-Za-z0-9]{16,256}$/.test(v) ? v : null
  } catch {
    return null
  }
}

const SYSTEM: SettingActor = { personId: null, label: 'system:keycloak', source: 'cli' }

export type SyncLog = { info(msg: string): void; warn(msg: string): void }

export class KeycloakSync {
  private last: BuiltinStatus['lastSync'] = null
  private running: Promise<void> | null = null
  private again = false
  private timer: ReturnType<typeof setTimeout> | null = null
  private debounce: ReturnType<typeof setTimeout> | null = null
  private interval: ReturnType<typeof setInterval> | null = null
  private unsubscribe: (() => void) | null = null
  private seen = ''
  private stopped = false
  /** Reconciles run one after another (the wizard's and the background one never interleave). */
  private chain: Promise<unknown> = Promise.resolve()

  constructor(
    readonly admin: KeycloakAdmin,
    private readonly opts: {
      store: SettingsStore
      config: () => Config
      log?: SyncLog
      intervalMs?: number
      retryMs?: number
      /** The portal's fun switch, copied into the realm for the login theme; a failed read leaves the realm as is. */
      funMode?: () => Promise<boolean>
      /** How long setting changes are gathered before one reconcile (default 250 ms). */
      debounceMs?: number
      now?: () => Date
    },
  ) {}

  static create(
    config: Config,
    store: SettingsStore,
    opts: { fetch?: FetchLike; read?: (p: string) => string; log?: SyncLog; config?: () => Config; funMode?: () => Promise<boolean> } = {},
  ): KeycloakSync | null {
    if (!config.keycloak) return null
    const secret = readClientSecret(config.keycloak.clientSecretFile, opts.read)
    if (!secret) {
      ;(opts.log ?? console).warn(`keycloak: cannot read core's client secret (${config.keycloak.clientSecretFile}): did init run with YODA_KEYCLOAK_ENABLED=true? The built-in Keycloak cannot be configured`)
      return null
    }
    return new KeycloakSync(new KeycloakAdmin(config.keycloak.url, secret, opts.fetch ? { fetch: opts.fetch } : {}), {
      store,
      config: opts.config ?? (() => config),
      ...(opts.log ? { log: opts.log } : {}),
      ...(opts.funMode ? { funMode: opts.funMode } : {}),
    })
  }

  private get log(): SyncLog {
    return this.opts.log ?? { info: (m) => console.log(m), warn: (m) => console.warn(m) }
  }

  private now(): Date {
    return this.opts.now?.() ?? new Date()
  }

  status(): BuiltinStatus {
    const c = this.opts.config()
    const active = builtinActive(c)
    return {
      available: true,
      active,
      lastSync: this.last,
      issuer: active ? builtinIssuer(c.portalUrl) : null,
      adminConsole: `${new URL(c.portalUrl).origin}/auth/admin/`,
    }
  }

  /** Subscribes to setting changes and starts the periodic reconcile. */
  start(): void {
    if (this.unsubscribe || this.stopped) return
    // A save reloads its keys one by one, each a change: wait for the last before looking.
    this.unsubscribe = this.opts.store.onChange(() => {
      if (this.debounce) clearTimeout(this.debounce)
      this.debounce = setTimeout(() => {
        this.debounce = null
        const c = this.opts.config()
        const key = `${builtinActive(c)}|${c.portalUrl}|${c.staffGroup}`
        if (key !== this.seen) this.kick()
      }, this.opts.debounceMs ?? 250)
      this.debounce.unref?.()
    })
    this.interval = setInterval(() => this.kick(), this.opts.intervalMs ?? 600_000)
    this.interval.unref?.()
    this.kick()
  }

  stop(): void {
    this.stopped = true
    this.unsubscribe?.()
    this.unsubscribe = null
    if (this.interval) clearInterval(this.interval)
    if (this.timer) clearTimeout(this.timer)
    if (this.debounce) clearTimeout(this.debounce)
  }

  /** Runs a reconcile now (one at a time; a request during one runs once more after it). */
  kick(): void {
    if (this.stopped) return
    if (this.running) {
      this.again = true
      return
    }
    this.running = this.run()
      .catch(() => {})
      .finally(() => {
        this.running = null
        if (this.again) {
          this.again = false
          this.kick()
        }
      })
  }

  /** Waits for the reconcile in progress, if any (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.running) await this.running
  }

  /**
   * One reconcile while sign-in uses the built-in Keycloak, then the issuer. Throws the KeycloakError (also kept in
   * `lastSync`); a failure is retried after `retryMs`.
   */
  async run(): Promise<void> {
    const c = this.opts.config()
    this.seen = `${builtinActive(c)}|${c.portalUrl}|${c.staffGroup}`
    if (!builtinActive(c)) return
    try {
      await this.reconcileNow(c.portalUrl, c.staffGroup)
    } catch (err) {
      if (!this.stopped) {
        if (this.timer) clearTimeout(this.timer)
        this.timer = setTimeout(() => this.kick(), this.opts.retryMs ?? 30_000)
        this.timer.unref?.()
      }
      throw err
    }
  }

  /** Reconciles for `publicUrl`, then points `oidc.issuer` at it (the setup wizard calls this directly). */
  async reconcileNow(publicUrl: string, staffGroup: string): Promise<{ changed: string[]; warnings: string[] }> {
    const next = this.chain.then(() => this.reconcileOnce(publicUrl, staffGroup))
    this.chain = next.catch(() => {})
    return next
  }

  private async reconcileOnce(publicUrl: string, staffGroup: string): Promise<{ changed: string[]; warnings: string[] }> {
    try {
      const funMode = this.opts.funMode ? await this.opts.funMode().catch(() => undefined) : undefined
      const r = await this.admin.reconcile({ publicUrl, staffGroup, ...(funMode !== undefined ? { funMode } : {}) })
      const issuer = builtinIssuer(new URL(publicUrl).origin)
      const store = this.opts.store
      if (!store.fromEnv('oidc.issuer') && store.get('oidc.issuer') !== issuer) {
        await store.apply([{ key: 'oidc.issuer', value: issuer }], SYSTEM)
        r.changed.push('issuer')
      }
      if (r.changed.length) this.log.info(`keycloak: realm updated (${r.changed.join(', ')})`)
      if (r.warnings.length && JSON.stringify(this.last?.warnings ?? []) !== JSON.stringify(r.warnings)) this.log.warn(`keycloak: realm warnings (${r.warnings.join(', ')})`)
      this.last = { at: this.now().toISOString(), ok: true, code: null, warnings: r.warnings }
      return r
    } catch (err) {
      const code = err instanceof KeycloakError ? err.code : 'failed'
      if (this.last?.code !== code) this.log.warn(`keycloak: the built-in Keycloak could not be updated (${code}); retrying`)
      this.last = { at: this.now().toISOString(), ok: false, code, warnings: this.last?.warnings ?? [] }
      throw err
    }
  }
}

export { CORE_CLIENT_ID, PORTAL_CLIENT_ID }
