import type { ProxyCertMode } from '@yoda/shared'

/**
 * The site file core writes for the built-in proxy (`/etc/caddy/state/site.caddy` in the proxy, the proxy-state
 * volume; docs/operations.md, section 4b). ops/proxy/Caddyfile imports it before its own blocks: the server
 * address, the catch-all and the http redirect stay there, the same on every host, so this file only adds names:
 *
 * - the server's host names, with internal-CA certificates (a browser sends the name, so each needs its own);
 * - the public name, with the certificate mode set in the app.
 *
 * Every value is checked before it gets here (host names, the email address; the certificate paths are core's
 * own), so nothing in it can break out of its line.
 */
export type SiteInput = {
  /** The public name, or null: the server address only. */
  domain: string | null
  certMode: ProxyCertMode
  acmeEmail: string | null
  /** files mode: the certificate and key paths inside the proxy container. */
  certFiles: { cert: string; key: string } | null
  /** The server address (served by ops/proxy/Caddyfile itself) and host names. */
  address: string
  hostNames: string[]
  httpsPort: number
}

/** The paths inside the proxy container. */
export const PROXY_STATE_MOUNT = '/etc/caddy/state'
/** An install made with `install.sh --with-proxy --cert-mode files` before 1.4.0: the host's proxy/certs. */
export const HOST_CERT_FILES = { cert: '/etc/caddy/certs/cert.pem', key: '/etc/caddy/certs/key.pem' } as const

const SAFE_NAME = /^[a-z0-9.-]+$/
const SAFE_EMAIL = /^[^\s{}"@]+@[^\s{}"@]+\.[^\s{}"@]+$/
const SAFE_PATH = /^\/[A-Za-z0-9._/-]+$/

export class RenderError extends Error {
  constructor(readonly code: string) {
    super(code)
    this.name = 'RenderError'
  }
}

/** The block's tls line for the public name. */
function tlsLine(i: SiteInput): string {
  switch (i.certMode) {
    case 'internal':
      return 'import tls-internal'
    case 'files': {
      const f = i.certFiles
      if (!f || !SAFE_PATH.test(f.cert) || !SAFE_PATH.test(f.key)) throw new RenderError('no_certificate')
      return `import tls-files ${f.cert} ${f.key}`
    }
    case 'acme':
      if (!i.acmeEmail || !SAFE_EMAIL.test(i.acmeEmail)) throw new RenderError('no_email')
      return `import tls-acme ${i.acmeEmail}`
  }
}

export function renderSite(i: SiteInput): string {
  const port = i.httpsPort
  const domain = i.domain && i.domain !== i.address ? i.domain : null
  if (domain && !SAFE_NAME.test(domain)) throw new RenderError('bad_domain')
  const hosts = [...new Set(i.hostNames)].filter((h) => SAFE_NAME.test(h) && h !== i.address && h !== domain)
  const out = [
    '# Written by Yoda core (docs/operations.md, section 4b): the public name and certificate set in Network/HTTPS',
    '# and this server\'s host names. Replaced on every apply (edits here are lost); the server address, the catch-all',
    '# and the http redirect are in /etc/caddy/yoda/Caddyfile.',
  ]
  if (hosts.length) {
    out.push('', `${hosts.map((h) => `https://${h}:${port}`).join(', ')} {`, '\timport tls-internal', '\timport yoda-app', '}')
  }
  if (domain) {
    out.push('', `https://${domain}:${port} {`, `\t${tlsLine(i)}`, '\timport yoda-app', '}')
  }
  return `${out.join('\n')}\n`
}
