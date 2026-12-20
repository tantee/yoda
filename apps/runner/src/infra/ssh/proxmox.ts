import { readFileSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { CollectError } from '../http.js'
import type { ProxmoxClient } from './jobs.js'

const MAX_BYTES = 1024 * 1024

/**
 * The Proxmox VE API for `vm.snapshot` (O10): an API token of this runner (`infra.proxmoxSnapshot.credential`, a
 * name in `infra.credentials`, pinned to the cluster's host) with VM.Snapshot on the VMs and Sys.Audit for the task
 * status. Only `/nodes/…/snapshot` and `/nodes/…/tasks/…/status` are called; never a delete or a rollback.
 */
export function proxmoxClient(opts: { url: string; token: () => string; verifyTls: boolean; caFile?: string; timeoutMs?: number }): ProxmoxClient {
  const ca = opts.caFile ? readFileSync(opts.caFile) : undefined
  const base = opts.url.replace(/\/+$/, '')
  return (method, path, form) =>
    new Promise((resolve, reject) => {
      if (!/^\/nodes\/[A-Za-z0-9._-]+\/((qemu|lxc)\/\d+\/snapshot|tasks\/[A-Za-z0-9:%._@-]+\/status)$/.test(path)) return reject(new CollectError('not a snapshot call'))
      if (method === 'POST' && !path.endsWith('/snapshot')) return reject(new CollectError('not a snapshot call'))
      const u = new URL(`${base}/api2/json${path}`)
      if (u.protocol !== 'https:') return reject(new CollectError('Proxmox is only called over HTTPS'))
      const data = form ? Buffer.from(new URLSearchParams(form).toString()) : undefined
      const req = httpsRequest(
        u,
        {
          method,
          headers: { accept: 'application/json', authorization: `PVEAPIToken=${opts.token()}`, ...(data ? { 'content-type': 'application/x-www-form-urlencoded', 'content-length': String(data.length) } : {}) },
          timeout: opts.timeoutMs ?? 60_000,
          rejectUnauthorized: opts.verifyTls,
          ...(ca ? { ca } : {}),
        },
        (res) => {
          const chunks: Buffer[] = []
          let size = 0
          res.on('data', (c: Buffer) => {
            size += c.length
            if (size > MAX_BYTES) return void req.destroy(new CollectError('answer too large'))
            chunks.push(c)
          })
          res.on('end', () => {
            const status = res.statusCode ?? 0
            if (status < 200 || status >= 300) return reject(new CollectError(`HTTP ${status}`))
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
            } catch {
              reject(new CollectError('not JSON'))
            }
          })
        },
      )
      req.on('timeout', () => req.destroy(new CollectError('timed out')))
      req.on('error', (e) => reject(e instanceof CollectError ? e : new CollectError('unreachable')))
      if (data) req.write(data)
      req.end()
    })
}
