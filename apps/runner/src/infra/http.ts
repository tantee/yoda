import { readFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

/** What a collector needs from HTTP: a JSON GET. Tests pass a fake. */
export type GetJson = (url: string, opts: { headers: Record<string, string>; verifyTls: boolean }) => Promise<unknown>

/** The largest answer a collector reads (a big Proxmox cluster is well under this). */
const MAX_BYTES = 8 * 1024 * 1024

/** An HTTP failure without the address or any header (both may be sensitive): status code or a short cause. */
export class CollectError extends Error {
  override name = 'CollectError'
}

/**
 * A JSON GET over node's http(s), so TLS checking can be turned off per source (a Proxmox node with its own
 * certificate) and a private CA can be added (`infra.caFile`). Redirects are not followed.
 */
export function httpGetJson(opts: { timeoutMs: number; caFile?: string }): GetJson {
  const ca = opts.caFile ? readFileSync(opts.caFile) : undefined
  return (url, { headers, verifyTls }) =>
    new Promise((resolve, reject) => {
      const u = new URL(url)
      const secure = u.protocol === 'https:'
      if (!secure && u.protocol !== 'http:') return reject(new CollectError('unsupported address'))
      const req = (secure ? httpsRequest : httpRequest)(
        u,
        { method: 'GET', headers: { accept: 'application/json', ...headers }, timeout: opts.timeoutMs, ...(secure ? { rejectUnauthorized: verifyTls, ...(ca ? { ca } : {}) } : {}) },
        (res) => {
          const chunks: Buffer[] = []
          let size = 0
          res.on('data', (c: Buffer) => {
            size += c.length
            if (size > MAX_BYTES) {
              req.destroy(new CollectError('answer too large'))
              return
            }
            chunks.push(c)
          })
          res.on('end', () => {
            const status = res.statusCode ?? 0
            if (status < 200 || status >= 300) return reject(new CollectError(`HTTP ${status}`))
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
            } catch {
              reject(new CollectError('answer is not JSON'))
            }
          })
          res.on('error', (e) => reject(new CollectError(short(e))))
        },
      )
      req.on('timeout', () => req.destroy(new CollectError('timed out')))
      req.on('error', (e) => reject(e instanceof CollectError ? e : new CollectError(short(e))))
      req.end()
    })
}

/** A cause without addresses: the error code (ECONNREFUSED, CERT_HAS_EXPIRED, …) or a generic word. */
export function short(e: unknown): string {
  if (e instanceof CollectError) return e.message
  const code = (e as { code?: unknown })?.code
  return typeof code === 'string' && /^[A-Z0-9_]+$/.test(code) ? code : 'request failed'
}
