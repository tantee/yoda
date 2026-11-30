import { settingDef, type ProxyCertInfo, type ProxyCertMode, type ProxyHttpsBody, type SettingKey, type SettingsTestCheck } from '@yoda/shared'
import { createHash } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Config } from '../config.js'
import { infoOf, PROXY_HOST, type ProxyProbe } from '../proxy-status.js'
import { SecretsUnavailableError, type SettingActor, type SettingsStore } from '../settings/store.js'
import type { CaddyAdmin } from './caddy.js'
import { certInfo, checkCertificate, parseChain } from './certs.js'
import { HOST_CERT_FILES, PROXY_STATE_MOUNT, renderSite, type SiteInput } from './render.js'

/**
 * The built-in proxy's public name and certificate, set in the app (docs/operations.md, section 4b). Core is the
 * one writer of the proxy's site file (proxy-state volume) and applies it through Caddy's admin API:
 *
 * - check: the form's values without touching anything (locks, the name, the email, the certificate and key, the
 *   name's DNS, the ports Let's Encrypt needs, whether the public URL can follow);
 * - apply: the checks, then the new site file (and certificate files under new names), `POST /load`, and a TLS
 *   handshake to the proxy for the name until it presents the expected certificate. Caddy refusing the
 *   configuration, or the certificate never showing up (Let's Encrypt has 90 s), puts the previous site file back
 *   and loads it again: the proxy runs what it ran before. Only then are the settings saved (and the public URL
 *   set to https://<name>). The server address is in the bundle's Caddyfile and never changes here, so neither a
 *   bad certificate nor a failed apply can take /setup or /recovery off it.
 * - sync (core's start): the site file from the settings in effect (an env value imported from .env, an
 *   upgrade), loaded once the proxy answers; refused, the previous file goes back.
 */
export type ProxyFs = {
  read(path: string): string | null
  write(path: string, text: string, mode: number): void
  remove(path: string): void
  list(dir: string): string[]
}

export const nodeFs: ProxyFs = {
  read(path) {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      return null
    }
  },
  write(path, text, mode) {
    const dir = path.slice(0, path.lastIndexOf('/'))
    mkdirSync(dir, { recursive: true })
    const tmp = `${path}.tmp-${process.pid}`
    writeFileSync(tmp, text, { mode })
    chmodSync(tmp, mode)
    renameSync(tmp, path)
  },
  remove(path) {
    rmSync(path, { force: true })
  },
  list(dir) {
    try {
      return readdirSync(dir)
    } catch {
      return []
    }
  },
}

export type ProxyLog = { info(obj: object, msg: string): void; warn(obj: object, msg: string): void }

export type Resolve = (host: string) => Promise<string[]>
const dnsResolve: Resolve = async (host) => (await lookup(host, { all: true })).map((a) => a.address)

/** The values the proxy runs with, as the settings (or a form) give them. */
export type ProxyWanted = {
  domain: string | null
  certMode: ProxyCertMode
  acmeEmail: string | null
  certPem: string | null
  keyPem: string | null
}

type Checked = {
  ok: boolean
  checks: SettingsTestCheck[]
  certificate: ProxyCertInfo | null
  wanted: ProxyWanted | null
  /** The settings to save after a successful apply (env-set ones left out). */
  changes: { key: SettingKey; value: unknown }[]
}

const SITE = 'site.caddy'
const CERTS = 'certs'
const ACME_WAIT_MS = 90_000
const HANDSHAKE_WAIT_MS = 15_000

/** Whether a certificate's names cover a host (exactly, or a wildcard for one label). */
export function namesCover(names: string[], host: string): boolean {
  const h = host.toLowerCase()
  const wild = h.includes('.') ? `*.${h.slice(h.indexOf('.') + 1)}` : null
  return names.some((n) => {
    const x = n.toLowerCase()
    return x === h || (wild !== null && x === wild)
  })
}

export class ProxyManager {
  readonly proxy: NonNullable<Config['proxy']>
  private readonly admin: CaddyAdmin
  private readonly probe: ProxyProbe
  private readonly fs: ProxyFs
  private readonly log: ProxyLog
  private readonly now: () => Date
  private readonly sleep: (ms: number) => Promise<void>
  private readonly resolve: Resolve
  private readonly waits: { acme: number; handshake: number; step: number }
  private queue: Promise<unknown> = Promise.resolve()
  lastApply: { at: string; ok: boolean; code: string | null } | null = null

  constructor(opts: {
    proxy: NonNullable<Config['proxy']>
    admin: CaddyAdmin
    probe: ProxyProbe
    fs?: ProxyFs
    log?: ProxyLog
    now?: () => Date
    sleep?: (ms: number) => Promise<void>
    resolve?: Resolve
    waits?: Partial<{ acme: number; handshake: number; step: number }>
  }) {
    this.proxy = opts.proxy
    this.admin = opts.admin
    this.probe = opts.probe
    this.fs = opts.fs ?? nodeFs
    this.log = opts.log ?? { info: (o, m) => console.log(m, o), warn: (o, m) => console.warn(m, o) }
    this.now = opts.now ?? (() => new Date())
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
    this.resolve = opts.resolve ?? dnsResolve
    this.waits = { acme: ACME_WAIT_MS, handshake: HANDSHAKE_WAIT_MS, step: 2000, ...opts.waits }
  }

  /** The internal CA's public root (PEM), or null. */
  rootCertificate(): Promise<string | null> {
    return this.proxy.adminSocket ? this.admin.rootCertificate() : Promise.resolve(null)
  }

  /** Core can write the site file and reach the admin API (both volumes mounted). */
  get canApply(): boolean {
    return !!this.proxy.stateDir && !!this.proxy.adminSocket
  }

  /** One apply or sync at a time (in this process). */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn)
    this.queue = run.catch(() => undefined)
    return run
  }

  private path(...parts: string[]): string {
    return join(this.proxy.stateDir!, ...parts)
  }

  /** The values in effect (env first, then the database). A key the master key cannot open reads as none. */
  wanted(store: SettingsStore): ProxyWanted {
    const get = <K extends SettingKey>(k: K) => {
      try {
        return store.get(k)
      } catch (err) {
        if (err instanceof SecretsUnavailableError) return undefined
        throw err
      }
    }
    return {
      domain: (get('proxy.domain') as string | undefined) ?? null,
      certMode: (get('proxy.certMode') as ProxyCertMode | undefined) ?? 'internal',
      acmeEmail: (get('proxy.acmeEmail') as string | undefined) ?? null,
      certPem: (get('proxy.certPem') as string | undefined) ?? null,
      keyPem: (get('proxy.keyPem') as string | undefined) ?? null,
    }
  }

  /** The stored organisation certificate's public facts. */
  uploaded(store: SettingsStore): ProxyCertInfo | null {
    const pem = this.wanted(store).certPem
    const leaf = pem ? parseChain(pem)[0] : undefined
    return leaf ? certInfo(leaf) : null
  }

  publicUrlFor(domain: string): string {
    return `https://${domain}${this.proxy.httpsPort === 443 ? '' : `:${this.proxy.httpsPort}`}`
  }

  /** The site file for these values, and the certificate files it needs (name -> text). */
  private plan(w: ProxyWanted): { text: string; files: Map<string, { text: string; mode: number }> } {
    const files = new Map<string, { text: string; mode: number }>()
    let certFiles: SiteInput['certFiles'] = null
    if (w.certMode === 'files') {
      if (w.certPem && w.keyPem) {
        const id = createHash('sha256').update(w.certPem).update('\0').update(w.keyPem).digest('hex').slice(0, 16)
        files.set(`${id}.crt`, { text: w.certPem, mode: 0o644 })
        files.set(`${id}.key`, { text: w.keyPem, mode: 0o600 })
        certFiles = { cert: `${PROXY_STATE_MOUNT}/${CERTS}/${id}.crt`, key: `${PROXY_STATE_MOUNT}/${CERTS}/${id}.key` }
      } else {
        certFiles = HOST_CERT_FILES
      }
    }
    const text = renderSite({
      domain: w.domain,
      certMode: w.domain ? w.certMode : 'internal',
      acmeEmail: w.acmeEmail,
      certFiles,
      address: this.proxy.address,
      hostNames: this.proxy.hostNames,
      httpsPort: this.proxy.httpsPort,
    })
    return { text, files }
  }

  /** Writes the plan; returns what was there, to put back. */
  private write(p: ReturnType<ProxyManager['plan']>): string | null {
    const prev = this.fs.read(this.path(SITE))
    for (const [name, f] of p.files) this.fs.write(this.path(CERTS, name), f.text, f.mode)
    this.fs.write(this.path(SITE), p.text, 0o644)
    return prev
  }

  private restore(prev: string | null): void {
    if (prev === null) this.fs.remove(this.path(SITE))
    else this.fs.write(this.path(SITE), prev, 0o644)
  }

  /** Certificate files the site file no longer names. */
  private prune(): void {
    const site = this.fs.read(this.path(SITE)) ?? ''
    for (const name of this.fs.list(this.path(CERTS))) {
      if (!site.includes(`/${CERTS}/${name}`)) this.fs.remove(this.path(CERTS, name))
    }
  }

  /**
   * Core's start: the site file from the settings in effect, loaded once the proxy answers (it may start after
   * core). Runs in the background; never throws.
   */
  sync(store: SettingsStore, opts: { tries?: number } = {}): Promise<void> {
    if (!this.canApply) return Promise.resolve()
    return this.serial(async () => {
      let prev: string | null = null
      let changed = false
      try {
        const w = this.wanted(store)
        // A stored certificate whose key cannot be opened (no master key): keep the file the proxy runs.
        if (w.certMode === 'files' && w.certPem && !w.keyPem) {
          this.log.warn({}, 'proxy: the organisation certificate\'s key cannot be read (master key); the proxy keeps its configuration')
          return
        }
        const p = this.plan(w)
        const cur = this.fs.read(this.path(SITE))
        if (cur !== p.text) {
          prev = this.write(p)
          changed = true
        }
      } catch (err) {
        this.log.warn({ err: err instanceof Error ? err.message : 'error' }, 'proxy: cannot write the site file')
        this.lastApply = { at: this.now().toISOString(), ok: false, code: 'write_failed' }
        return
      }
      const tries = opts.tries ?? 60
      for (let i = 0; i < tries; i++) {
        const r = await this.admin.load()
        if (r.ok) {
          this.log.info({ changed }, 'proxy: configuration applied')
          this.lastApply = { at: this.now().toISOString(), ok: true, code: null }
          this.prune()
          return
        }
        if (r.code === 'refused') {
          this.log.warn({ message: r.message }, 'proxy: the proxy refused the configuration from the settings')
          if (changed) {
            this.restore(prev)
            await this.admin.load()
          }
          this.lastApply = { at: this.now().toISOString(), ok: false, code: 'refused' }
          return
        }
        await this.sleep(5000)
      }
      // Never answered: the file stays; the proxy reads it when it starts.
      this.lastApply = { at: this.now().toISOString(), ok: false, code: 'unreachable' }
    })
  }

  /** The form's values, checked; nothing is written. */
  async check(store: SettingsStore, body: ProxyHttpsBody): Promise<Checked> {
    const checks: SettingsTestCheck[] = []
    const t0 = performance.now()
    const ms = () => Math.round(performance.now() - t0)
    const out = (certificate: ProxyCertInfo | null = null): Checked => ({ ok: false, checks, certificate, wanted: null, changes: [] })
    const fail = (id: string, code: string, detail?: SettingsTestCheck['detail']) => {
      checks.push({ id, ok: false, ms: ms(), code, ...(detail ? { detail } : {}) })
      return out()
    }

    const rawDomain = (body.domain ?? '').trim().toLowerCase().replace(/\.$/, '')
    let domain: string | null = null
    if (rawDomain) {
      const parsed = settingDef('proxy.domain').schema.safeParse(rawDomain)
      if (!parsed.success) return fail('domain', 'bad_domain')
      domain = parsed.data as string
      if (domain === this.proxy.address && body.certMode !== 'internal') return fail('domain', 'domain_is_address')
    }
    const mode = body.certMode
    if (mode !== 'internal' && !domain) return fail('domain', 'domain_required')
    checks.push({ id: 'domain', ok: true, ms: ms(), ...(domain ? { detail: { domain } } : {}) })

    const email = body.acmeEmail?.trim() || null
    const values: { key: SettingKey; value: string | null }[] = [
      { key: 'proxy.domain', value: domain },
      { key: 'proxy.certMode', value: mode },
      { key: 'proxy.acmeEmail', value: mode === 'acme' ? email : (this.wanted(store).acmeEmail ?? null) },
    ]
    // .env wins: a form that changes a value set there is refused, naming the line.
    for (const v of values) {
      const info = store.info(v.key)
      if (info.source === 'env' && (info.value ?? null) !== v.value) return fail('locked', 'locked', { name: info.envName ?? v.key })
    }

    if (mode === 'acme') {
      if (!email || !settingDef('proxy.acmeEmail').schema.safeParse(email).success) return fail('email', email ? 'bad_email' : 'email_required')
      checks.push({ id: 'email', ok: true, ms: ms() })
      if (this.proxy.httpPort !== 80 || this.proxy.httpsPort !== 443) return fail('ports', 'acme_ports', { http: this.proxy.httpPort, https: this.proxy.httpsPort })
      checks.push({ id: 'ports', ok: true, ms: ms() })
    }

    // The name's DNS, as core sees it (the same resolvers as the host): Let's Encrypt needs it; for the others a
    // name staff cannot resolve yet is a warning.
    if (domain) {
      let addresses: string[] = []
      try {
        addresses = await Promise.race([this.resolve(domain), this.sleep(3000).then(() => [] as string[])])
      } catch {
        addresses = []
      }
      if (addresses.length) checks.push({ id: 'dns', ok: true, ms: ms(), detail: { addresses } })
      else if (mode === 'acme') return fail('dns', 'not_resolved')
      else checks.push({ id: 'dns', ok: true, ms: ms(), detail: { warning: 'not_resolved' } })
    }

    const stored = this.wanted(store)
    let certPem: string | null = null
    let keyPem: string | null = null
    let certificate: ProxyCertInfo | null = null
    if (mode === 'files') {
      const given = !!(body.certPem?.trim() || body.keyPem?.trim())
      if (given && !(body.certPem?.trim() && body.keyPem?.trim())) return fail('certificate', 'certificate_and_key')
      const pair = given ? { cert: body.certPem!, key: body.keyPem! } : stored.certPem && stored.keyPem ? { cert: stored.certPem, key: stored.keyPem } : null
      if (pair) {
        const c = checkCertificate({ certPem: pair.cert, keyPem: pair.key, domain: domain!, now: this.now() })
        checks.push(...c.checks)
        certificate = c.info
        if (!c.ok) return out(certificate)
        certPem = c.certPem!
        keyPem = c.keyPem!
      } else if (stored.certPem) {
        // Stored, but its key cannot be opened (no master key).
        return fail('key', 'key_unavailable')
      } else if (store.info('proxy.certMode').source === 'env') {
        // An install from before 1.4.0: proxy/certs on the host, which core never reads (deploy.sh checks them).
        checks.push({ id: 'certificate', ok: true, ms: ms(), detail: { source: 'host' } })
      } else {
        return fail('certificate', 'no_certificate')
      }
    }

    const changes: { key: SettingKey; value: unknown }[] = []
    for (const v of values) if (store.info(v.key).source !== 'env') changes.push(v)
    if (mode === 'files' && certPem && keyPem) {
      changes.push({ key: 'proxy.certPem', value: certPem }, { key: 'proxy.keyPem', value: keyPem })
    }
    // The public URL follows the name (D8: https).
    if (domain) {
      const url = this.publicUrlFor(domain)
      const info = store.info('org.publicUrl')
      if (info.source === 'env') {
        if (info.value !== url) return fail('public_url', 'public_url_locked', { name: info.envName ?? 'PORTAL_URL', url })
      } else if (!(info.source === 'db' && info.value === url)) {
        changes.push({ key: 'org.publicUrl', value: url })
      }
      checks.push({ id: 'public_url', ok: true, ms: ms(), detail: { url } })
    }

    return {
      ok: true,
      checks,
      certificate,
      wanted: { domain, certMode: mode, acmeEmail: mode === 'acme' ? email : stored.acmeEmail, certPem: mode === 'files' ? certPem : null, keyPem: mode === 'files' ? keyPem : null },
      changes,
    }
  }

  /** The certificate the proxy presents for a name (or the server address), or why not. */
  async presented(domain: string | null): Promise<{ ok: true; info: ProxyCertInfo } | { ok: false; error: string }> {
    const r = await this.probe({ host: PROXY_HOST, port: this.proxy.httpsPort, ...(domain ? { servername: domain } : {}), timeoutMs: 3000 })
    return r.ok ? { ok: true, info: infoOf(r.cert) } : r
  }

  /** Waits until the proxy presents what the apply should give the name. */
  private async handshake(w: ProxyWanted, expectFingerprint: string | null): Promise<{ ok: boolean; info: ProxyCertInfo | null; code: string | null }> {
    const limit = w.domain && w.certMode === 'acme' ? this.waits.acme : this.waits.handshake
    const started = Date.now()
    let internalIssuer: string | null = null
    let last: { info: ProxyCertInfo | null; code: string } = { info: null, code: 'no_answer' }
    for (;;) {
      const r = await this.presented(w.domain)
      if (r.ok) {
        const info = r.info
        let good = !w.domain || namesCover(info.names, w.domain)
        if (good && expectFingerprint) good = info.fingerprint256 === expectFingerprint
        if (good && w.domain && w.certMode === 'acme') {
          // Let's Encrypt's, not the internal CA's (which the catch-all would present meanwhile).
          if (internalIssuer === null) {
            const s = await this.presented(null)
            internalIssuer = s.ok ? s.info.issuer : ''
          }
          good = info.issuer !== internalIssuer
        }
        if (good) return { ok: true, info, code: null }
        last = { info, code: 'wrong_certificate' }
      } else {
        last = { info: null, code: r.error }
      }
      if (Date.now() - started >= limit) return { ok: false, info: last.info, code: last.code }
      await this.sleep(this.waits.step)
    }
  }

  /** Check, write, load, verify; rolled back on any failure. The settings are saved only after it worked. */
  apply(store: SettingsStore, body: ProxyHttpsBody, actor: SettingActor): Promise<{ ok: boolean; applied: boolean; rolledBack: boolean; checks: SettingsTestCheck[]; certificate: ProxyCertInfo | null }> {
    return this.serial(async () => {
      const c = await this.check(store, body)
      if (!c.ok || !c.wanted) return { ok: false, applied: false, rolledBack: false, checks: c.checks, certificate: c.certificate }
      const checks = [...c.checks]
      const at = () => this.now().toISOString()
      if (!this.canApply) {
        checks.push({ id: 'proxy', ok: false, ms: 0, code: 'not_mounted' })
        return { ok: false, applied: false, rolledBack: false, checks, certificate: c.certificate }
      }
      const plan = this.plan(c.wanted)
      const prev = this.write(plan)
      const t0 = performance.now()
      const loaded = await this.admin.load()
      if (!loaded.ok) {
        this.log.warn({ code: loaded.code, message: loaded.message }, 'proxy: apply refused, previous configuration kept')
        this.restore(prev)
        checks.push({ id: 'proxy', ok: false, ms: Math.round(performance.now() - t0), code: loaded.code })
        this.lastApply = { at: at(), ok: false, code: loaded.code }
        this.prune()
        return { ok: false, applied: false, rolledBack: true, checks, certificate: c.certificate }
      }
      checks.push({ id: 'proxy', ok: true, ms: Math.round(performance.now() - t0) })
      const t1 = performance.now()
      const hs = await this.handshake(c.wanted, c.wanted.certMode === 'files' && c.certificate ? c.certificate.fingerprint256 : null)
      if (!hs.ok) {
        this.log.warn({ code: hs.code }, 'proxy: the new certificate did not answer; rolling back')
        this.restore(prev)
        await this.admin.load()
        this.prune()
        checks.push({ id: 'handshake', ok: false, ms: Math.round(performance.now() - t1), code: hs.code ?? 'failed' })
        this.lastApply = { at: at(), ok: false, code: hs.code }
        return { ok: false, applied: false, rolledBack: true, checks, certificate: hs.info ?? c.certificate }
      }
      checks.push({ id: 'handshake', ok: true, ms: Math.round(performance.now() - t1) })
      try {
        if (c.changes.length) await store.apply(c.changes.map((x) => ({ key: x.key, value: x.value })), actor, { proxy: true })
      } catch (err) {
        // The settings did not take (a lock or a race): the proxy goes back to what the settings say.
        this.restore(prev)
        await this.admin.load()
        this.prune()
        this.lastApply = { at: at(), ok: false, code: 'save_failed' }
        throw err
      }
      this.prune()
      this.lastApply = { at: at(), ok: true, code: null }
      return { ok: true, applied: true, rolledBack: false, checks, certificate: hs.info }
    })
  }
}
