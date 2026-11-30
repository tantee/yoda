import { request } from 'node:http'

/**
 * Caddy's admin API, over the proxy's unix socket (the proxy-admin volume, mounted in the proxy and in core only;
 * never a TCP port). Core uses two calls:
 *
 * - `POST /load` with `import /etc/caddy/yoda/Caddyfile` as a Caddyfile: Caddy adapts the bundle's Caddyfile and
 *   the site file core wrote, on its own file system, and swaps the configuration atomically. A configuration it
 *   cannot load (a missing file, a key that is not the certificate's) is refused and the running one stays.
 * - `GET /pki/ca/local`: the internal CA's root certificate (public), for the staff PCs.
 */
export type CaddyAdmin = {
  load(): Promise<{ ok: true } | { ok: false; code: 'unreachable' | 'refused'; message: string }>
  rootCertificate(): Promise<string | null>
}

/** The bundle's Caddyfile inside the proxy container (docker-compose.prod.yml mounts ops/proxy there). */
export const PROXY_CADDYFILE = '/etc/caddy/yoda/Caddyfile'

type Raw = { status: number; body: string } | { status: 0; error: string }

function call(socketPath: string, method: 'GET' | 'POST', path: string, body: string | null, timeoutMs: number): Promise<Raw> {
  return new Promise((resolve) => {
    const req = request(
      {
        socketPath,
        method,
        path,
        // The admin API checks Host on a TCP listener only; a unix socket has none to check.
        headers: { host: 'localhost', ...(body !== null ? { 'content-type': 'text/caddyfile', 'content-length': Buffer.byteLength(body) } : {}) },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (c: Buffer) => {
          size += c.length
          // A configuration error is short; never hold more than 64 KiB of an answer.
          if (size <= 65_536) chunks.push(c)
        })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
        res.on('error', (err) => resolve({ status: 0, error: err.message }))
      },
    )
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', (err: NodeJS.ErrnoException) => resolve({ status: 0, error: err.code ?? err.message }))
    if (body !== null) req.write(body)
    req.end()
  })
}

/** Caddy's error text, without the paths it names (only for core's log, never sent to a browser). */
const errorText = (body: string): string => {
  try {
    const parsed = JSON.parse(body) as { error?: unknown }
    if (typeof parsed.error === 'string') return parsed.error.slice(0, 500)
  } catch {
    // not JSON
  }
  return body.slice(0, 500)
}

export function caddyAdmin(socketPath: string, timeoutMs = 30_000): CaddyAdmin {
  return {
    async load() {
      const r = await call(socketPath, 'POST', '/load', `import ${PROXY_CADDYFILE}\n`, timeoutMs)
      if (!('body' in r)) return { ok: false, code: 'unreachable', message: r.error }
      if (r.status >= 200 && r.status < 300) return { ok: true }
      return { ok: false, code: 'refused', message: errorText(r.body) }
    },
    async rootCertificate() {
      const r = await call(socketPath, 'GET', '/pki/ca/local', null, 5000)
      if (!('body' in r) || r.status !== 200) return null
      try {
        const ca = JSON.parse(r.body) as { root_certificate?: unknown }
        return typeof ca.root_certificate === 'string' && ca.root_certificate.includes('BEGIN CERTIFICATE') ? ca.root_certificate : null
      } catch {
        return null
      }
    },
  }
}
