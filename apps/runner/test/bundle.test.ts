import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createServer, type Server as HttpServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeFileSync } from 'node:fs'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { tempDir, TOKEN } from './helpers.js'

// The standalone bundle (yoda-runner-<version>.mjs, the release asset install-runner.sh installs) against the
// SDK's own Streamable HTTP server in the mode core serves (stateless, JSON responses), which refuses a POST whose
// Accept lacks application/json or text/event-stream. The source tests (core.test.ts) do not cover what esbuild
// makes of the SDK; this runs the built file the way a staff machine does: `yoda-runner start`.
const root = fileURLToPath(new URL('..', import.meta.url))
const tmp = tempDir('yoda-runner-bundle-')
const accepts: string[] = []
const tools: string[] = []
let http: HttpServer
let url: string
let child: ChildProcess | undefined
let output = ''

beforeAll(async () => {
  execFileSync(process.execPath, ['build.mjs', '--standalone', '--outdir', tmp.dir], { cwd: root, stdio: 'pipe' })
  http = createServer(async (req, res) => {
    if (req.method === 'POST') accepts.push(req.headers.accept ?? '')
    if (req.headers.authorization !== `Bearer ${TOKEN}`) {
      res.writeHead(401, { 'content-type': 'application/json' }).end('{"jsonrpc":"2.0","error":{"code":-32000,"message":"Unauthorized"},"id":null}')
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' }).end()
      return
    }
    const server = new Server({ name: 'fake-core', version: '0.0.0' }, { capabilities: { tools: {} } })
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }))
    server.setRequestHandler(CallToolRequestSchema, async (r) => {
      tools.push(r.params.name)
      return { content: [{ type: 'text' as const, text: JSON.stringify({ tasks: [] }) }] }
    })
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    res.on('close', () => {
      void transport.close()
      void server.close()
    })
    await server.connect(transport)
    await transport.handleRequest(req, res)
  })
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
  url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
}, 60_000)

afterAll(async () => {
  child?.kill('SIGKILL')
  await new Promise<void>((r) => http.close(() => r()))
  tmp.remove()
})

describe('the standalone bundle', () => {
  it('connects to a Streamable HTTP server that checks Accept, and polls for tasks', async () => {
    const config = join(tmp.dir, 'config.json')
    writeFileSync(config, JSON.stringify({ coreUrl: url, token: TOKEN, executor: 'fake', pullCheckImage: false, pollSeconds: 5 }), { mode: 0o600 })
    child = spawn(process.execPath, [join(tmp.dir, 'yoda-runner.mjs'), 'start'], {
      env: { PATH: process.env.PATH, HOME: tmp.dir, YODA_RUNNER_CONFIG: config },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stdout!.on('data', (d) => (output += String(d)))
    child.stderr!.on('data', (d) => (output += String(d)))
    const deadline = Date.now() + 20_000
    while (!tools.includes('list_available_tasks') && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100))

    expect(output).not.toMatch(/cannot reach|Not Acceptable/)
    expect(tools).toContain('list_available_tasks')
    expect(accepts.length).toBeGreaterThan(0)
    for (const a of accepts) expect(a).toBe('application/json, text/event-stream')
  }, 30_000)
})
