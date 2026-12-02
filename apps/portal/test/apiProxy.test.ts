import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// The portal's /api proxy (server/routes/api/[...path].ts) with the h3 that Nuxt's server actually ships (nuxt →
// @nuxt/nitro-server → nitropack → h3), in front of a stand-in for core that checks Accept the way core's MCP
// endpoint does (the SDK's Streamable HTTP transport: 406 unless it lists application/json and text/event-stream).
// h3's proxyRequest drops Accept by itself, so the route must pass it on, or no runner reaches core through /api.
let req = createRequire(import.meta.url)
for (const pkg of ['nuxt', '@nuxt/nitro-server', 'nitropack']) req = createRequire(req.resolve(`${pkg}/package.json`))
const h3 = req('h3') as typeof import('h3')

const seen: { method: string; url: string; headers: IncomingHttpHeaders }[] = []
let core: Server
let portal: Server
let base: string

const listen = (s: Server) => new Promise<string>((r) => s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)))
const close = (s: Server) => new Promise<void>((r) => s.close(() => r()))

beforeAll(async () => {
  core = createServer((rq, rs) => {
    seen.push({ method: rq.method ?? '', url: rq.url ?? '', headers: rq.headers })
    rq.resume()
    const accept = rq.headers.accept ?? ''
    if (rq.url === '/mcp' && rq.method === 'POST' && !(accept.includes('application/json') && accept.includes('text/event-stream'))) {
      rs.writeHead(406, { 'content-type': 'application/json' })
      rs.end('{"jsonrpc":"2.0","error":{"code":-32000,"message":"Not Acceptable: Client must accept both application/json and text/event-stream"},"id":null}')
      return
    }
    rs.writeHead(200, { 'content-type': 'application/json' })
    rs.end('{"ok":true}')
  })
  const coreUrl = await listen(core)

  vi.stubGlobal('defineEventHandler', h3.defineEventHandler)
  vi.stubGlobal('getRequestHeader', h3.getRequestHeader)
  vi.stubGlobal('proxyRequest', h3.proxyRequest)
  vi.stubGlobal('useRuntimeConfig', () => ({ coreUrl: `${coreUrl}/` }))
  const route = (await import('../server/routes/api/[...path]')).default
  const app = h3.createApp()
  app.use(route)
  portal = createServer(h3.toNodeListener(app))
  base = await listen(portal)
})

afterAll(async () => {
  vi.unstubAllGlobals()
  await Promise.all([close(portal), close(core)])
})

const initialize = { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } }

describe('portal /api proxy to core', () => {
  it("passes a runner's MCP Accept header on to core's /mcp", async () => {
    seen.length = 0
    const res = await fetch(`${base}/api/mcp`, {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', authorization: 'Bearer t', 'x-yoda-runner-version': '1.21.2' },
      body: JSON.stringify(initialize),
    })
    expect(res.status).toBe(200)
    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/mcp' })
    expect(seen[0]!.headers.accept).toBe('application/json, text/event-stream')
    expect(seen[0]!.headers.authorization).toBe('Bearer t')
    // The runner's version reaches core (the Runners page's upgrade hint).
    expect(seen[0]!.headers['x-yoda-runner-version']).toBe('1.21.2')
    expect(seen[0]!.headers['x-forwarded-for']).toBe('127.0.0.1')
  })

  it('passes Accept on for the rest of the API, and core still refuses an MCP Accept without text/event-stream', async () => {
    seen.length = 0
    await fetch(`${base}/api/runner/info`, { headers: { accept: 'application/json' } })
    expect(seen[0]).toMatchObject({ url: '/runner/info', headers: { accept: 'application/json' } })
    seen.length = 0
    const res = await fetch(`${base}/api/mcp`, { method: 'POST', headers: { accept: 'application/json' }, body: '{}' })
    expect(res.status).toBe(406)
  })
})
