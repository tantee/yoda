import { spawnSync } from 'node:child_process'
import { createServer, request, type Server } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// The portal's own error answers (server/error.ts; security review of #286, S1), with the h3 the server ships.
let req = createRequire(import.meta.url)
for (const pkg of ['nuxt', '@nuxt/nitro-server', 'nitropack']) req = createRequire(req.resolve(`${pkg}/package.json`))
const h3 = req('h3') as typeof import('h3')

let portal: Server
let port: number
const logged = vi.spyOn(console, 'error').mockImplementation(() => {})

beforeAll(async () => {
  for (const f of ['getRequestHeader', 'setResponseHeaders', 'setResponseStatus', 'send'] as const) vi.stubGlobal(f, h3[f])
  const errorAnswer = (await import('../server/error')).default
  const app = h3.createApp({
    onError: async (error, event) => {
      await errorAnswer(error, event)
      if (!event.handled) await h3.send(event, 'left to Nuxt')
    },
  })
  app.use(
    h3.defineEventHandler((event) => {
      if (event.path.includes('bug')) throw new Error(`a bug at ${event.path}`)
      throw h3.createError({ statusCode: 502, message: `no answer for ${event.path}`, statusMessage: `Bad ${event.path}` })
    }),
  )
  portal = createServer(h3.toNodeListener(app))
  await new Promise<void>((r) => portal.listen(0, '127.0.0.1', r))
  port = (portal.address() as AddressInfo).port
})
afterAll(async () => {
  vi.unstubAllGlobals()
  logged.mockRestore()
  await new Promise((r) => portal.close(r))
})

const get = (path: string, headers: Record<string, string> = {}) =>
  new Promise<{ status: number; type: string; body: string }>((resolve, reject) => {
    request({ host: '127.0.0.1', port, path, headers }, (rs) => {
      let body = ''
      rs.on('data', (d) => (body += d)).on('end', () => resolve({ status: rs.statusCode!, type: String(rs.headers['content-type']), body }))
    })
      .on('error', reject)
      .end()
  })

describe('portal error answers', () => {
  it('never quote the address, so nothing in it runs when piped into sh', async () => {
    const evil = '$(echo$IFS$9RAN>&2)'
    for (const path of [`/api/s/${evil}`, `/api/%73/${evil}`, `/api/cal/${evil}`, `/_nuxt/${evil}`, `/api/bug/${evil}`]) {
      const x = await get(path, { 'user-agent': 'curl/8.5.0', accept: '*/*' })
      expect(x.status, path).toBe(path.includes('bug') ? 500 : 502)
      expect(x.body, path).not.toMatch(/RAN|IFS/)
      const sh = spawnSync('sh', { input: x.body, encoding: 'utf8' })
      expect(sh.stdout + sh.stderr, path).not.toContain('RAN')
    }
    expect(await get(`/api/s/${'A'.repeat(32)}`)).toEqual({ status: 502, type: 'text/plain; charset=utf-8', body: "# Yoda\necho 'Yoda: no answer right now. Wait a minute, then run the command again.' >&2\nexit 1\n" })
    expect((await get('/api/projects')).body).toBe('{"error":true,"statusCode":502,"statusMessage":"Bad Gateway"}')
  })

  it("leaves a browser's page to Nuxt, and logs a bug without the token", async () => {
    expect((await get('/x', { accept: 'text/html' })).body).toBe('left to Nuxt')
    logged.mockClear()
    await get('/api/s/bug-token')
    expect(logged.mock.calls[0]![0]).toBe('[request error] [GET] /api/s/[redacted]\n')
  })
})
