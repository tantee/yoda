import type { ProxyCertInfo, ProxyStatus } from '@yoda/shared'
import { isIP } from 'node:net'
import { connect, type PeerCertificate } from 'node:tls'
import type { Config } from './config.js'
import { namesOfAltNames } from './proxy/certs.js'
import type { ProxyManager } from './proxy/manager.js'
import type { SettingsStore } from './settings/store.js'

/**
 * The built-in HTTPS proxy as core sees it, for the setup wizard and System settings → Network/HTTPS
 * (docs/operations.md, section 4b). Core opens a TLS handshake to the `proxy` service on the compose network for the configured name and
 * reads the certificate it presents: the same public facts any browser sees (subject, issuer, names, validity,
 * fingerprint). It never reads the proxy's files: its volume holds the internal CA's private key and is mounted in
 * the proxy only. The handshake does not check the chain (an internal CA is not in core's trust store); nothing is
 * sent over it.
 */
export type ProxyProbe = (target: { host: string; port: number; servername?: string; timeoutMs: number }) => Promise<
  { ok: true; cert: PeerCertificate } | { ok: false; error: string }
>

/** The `proxy` service on the compose network. */
export const PROXY_HOST = 'proxy'

export const tlsProbe: ProxyProbe = ({ host, port, servername, timeoutMs }) =>
  new Promise((resolve) => {
    let done = false
    const finish = (r: Awaited<ReturnType<ProxyProbe>>) => {
      if (done) return
      done = true
      socket.destroy()
      resolve(r)
    }
    // rejectUnauthorized: false: the card reports the certificate, it does not trust it (an internal CA's root is
    // on the staff PCs, not in core's store). ALPN http/1.1 only; no request is written.
    const socket = connect({ host, port, ...(servername ? { servername } : {}), rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] })
    socket.setTimeout(timeoutMs, () => finish({ ok: false, error: 'timeout' }))
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate()
      finish(cert && Object.keys(cert).length > 0 ? { ok: true, cert } : { ok: false, error: 'tls_failed' })
    })
    socket.once('error', (err: NodeJS.ErrnoException) => {
      const code = err.code === 'ECONNREFUSED' ? 'refused' : err.code === 'ENOTFOUND' || err.code === 'EAI_AGAIN' ? 'not_found' : 'tls_failed'
      finish({ ok: false, error: code })
    })
  })

/** The proxy settings that .env can set (then imported and locked in the app). */
const PROXY_ENV_KEYS = ['proxy.domain', 'proxy.certMode', 'proxy.acmeEmail'] as const

export async function proxyStatus(
  config: Config,
  opts: { store?: SettingsStore; manager?: ProxyManager | null; probe?: ProxyProbe; timeoutMs?: number } = {},
): Promise<ProxyStatus> {
  const hops = config.trustedProxyHops ?? 1
  const p = config.proxy
  const off: ProxyStatus = {
    enabled: false,
    domain: null,
    certMode: null,
    publicUrl: null,
    address: null,
    serverUrl: null,
    hostNames: [],
    acmeEmail: null,
    locked: [],
    uploaded: null,
    hostFiles: false,
    trustedProxyHops: hops,
    reachable: null,
    error: null,
    invalid: [],
    certificate: null,
    serverCertificate: null,
    lastApply: null,
  }
  if (!p) return off
  const probe = opts.probe ?? tlsProbe
  const timeoutMs = opts.timeoutMs ?? 3000
  const store = opts.store
  const get = (k: (typeof PROXY_ENV_KEYS)[number]) => (store ? (store.info(k).value as string | undefined) : undefined) ?? null
  const domain = get('proxy.domain')
  const certMode = (get('proxy.certMode') as ProxyStatus['certMode']) ?? 'internal'
  const port = p.httpsPort === 443 ? '' : `:${p.httpsPort}`
  const host = (h: string) => (isIP(h) === 6 ? `[${h}]` : h)
  const uploaded = store && opts.manager ? opts.manager.uploaded(store) : null
  const base: ProxyStatus = {
    ...off,
    enabled: true,
    domain,
    certMode,
    publicUrl: domain ? `https://${host(domain)}${port}` : null,
    address: p.address,
    serverUrl: `https://${host(p.address)}${port}`,
    hostNames: p.hostNames,
    acmeEmail: get('proxy.acmeEmail'),
    locked: store ? PROXY_ENV_KEYS.filter((k) => store.info(k).source === 'env').map((k) => store.info(k).envName ?? k) : [],
    uploaded,
    hostFiles: certMode === 'files' && !uploaded,
    invalid: p.invalid,
    lastApply: opts.manager?.lastApply ?? null,
  }
  const look = async (servername: string | undefined) => {
    const r = await probe({ host: PROXY_HOST, port: p.httpsPort, ...(servername ? { servername } : {}), timeoutMs })
    return r.ok ? { ok: true as const, info: infoOf(r.cert) } : r
  }
  // SNI carries host names only (RFC 6066): for an address the proxy picks the server address's certificate.
  const server = await look(isIP(p.address) ? undefined : p.address)
  const serverCertificate = server.ok ? server.info : null
  if (!domain) return { ...base, reachable: server.ok, error: server.ok ? null : server.error, serverCertificate }
  const r = await look(domain)
  if (!r.ok) return { ...base, reachable: false, error: r.error, serverCertificate }
  return { ...base, reachable: true, error: null, certificate: r.info, serverCertificate }
}

const nameOf = (dn: PeerCertificate['subject'] | undefined): string => {
  if (!dn) return ''
  const pick = (v: string | string[] | undefined) => (Array.isArray(v) ? v.join(', ') : (v ?? ''))
  const cn = pick(dn.CN)
  const o = pick(dn.O)
  return [cn, o && o !== cn ? o : ''].filter(Boolean).join(' · ')
}

const iso = (s: string | undefined): string => {
  const d = s ? new Date(s) : null
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : ''
}

export function infoOf(c: PeerCertificate): ProxyCertInfo {
  return {
    subject: nameOf(c.subject),
    issuer: nameOf(c.issuer),
    names: namesOfAltNames(c.subjectaltname),
    validFrom: iso(c.valid_from),
    validTo: iso(c.valid_to),
    fingerprint256: c.fingerprint256 ?? '',
  }
}
