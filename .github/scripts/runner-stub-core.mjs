// A stand-in for Yoda's core (and the portal's /api) for the runner install end to end (runner-install-e2e.sh):
// pairing with the fixed code ABCD-2345, GET /api/runner/info, and core's MCP tools over Streamable HTTP (JSON
// responses, stateless, as core serves them) with one analyze-repo task on the repo demo/app. It also serves the
// release files under /releases/ from <release root>, so install-runner.sh downloads from here. No dependencies.
//
//   node runner-stub-core.mjs <port> <release root> <state file> <repo clone URL>
//
// The state file gets one line per tool call ("tool <name>"), per pairing ("paired") and per MCP request refused for
// its Accept header ("not acceptable <accept>"), for the script to check.
import { appendFileSync, createReadStream, existsSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, normalize } from 'node:path'

const [port, releaseRoot, stateFile, cloneUrl] = process.argv.slice(2)
// A throwaway token for this stub only (never a real one): yoda_rt_ and 43 characters.
const TOKEN = `yoda_rt_${'e2e'.repeat(14)}x`
const TASK_ID = '00000000-0000-4000-8000-0000000000e1'
const RUNNER = { id: '00000000-0000-4000-8000-0000000000e2', name: 'e2e runner', kind: 'dev-machine', accountType: 'api-key', capabilities: ['analyze-repo'], mode: 'unattended', maxConcurrent: 1 }
let claimed = false
const record = (line) => appendFileSync(stateFile, `${line}\n`)

const lease = () => new Date(Date.now() + 10 * 60_000).toISOString()
const tools = {
  list_available_tasks: () => ({
    tasks: claimed
      ? []
      : [{ taskId: TASK_ID, title: { th: 'งานทดสอบ', en: 'Stub task' }, workItemId: '00000000-0000-4000-8000-0000000000e3', workItemTitle: 'Stub item', projectName: 'Stub', capability: 'analyze-repo', stepKey: 'analyze', priority: 'normal', createdAt: new Date().toISOString() }],
  }),
  claim_task: () => {
    claimed = true
    return { runId: '00000000-0000-4000-8000-0000000000e4', leaseExpiresAt: lease() }
  },
  heartbeat: () => ({ leaseExpiresAt: lease() }),
  get_context_pack: () => ({
    text: '# Work item\n\n**Stub item**\n\nLook at the repository and say what it is.',
    code: { repos: [{ repoId: '00000000-0000-4000-8000-0000000000e5', path: 'demo/app', webUrl: 'https://git.example.invalid/demo/app', defaultBranch: 'main', issueIid: null, issueUrl: null, host: 'git.example.invalid', connection: 'gitlab' }], branch: 'yoda/e2e00001-stub' },
    capability: 'analyze-repo',
  }),
  post_progress: () => ({ entryId: '00000000-0000-4000-8000-0000000000e6' }),
  submit_result: () => ({ outcome: 'accepted' }),
  release_task: () => ({ released: true }),
}

const send = (res, status, body, headers = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(body === undefined ? '' : JSON.stringify(body))
}
const readBody = (req) =>
  new Promise((resolve) => {
    let data = ''
    req.on('data', (c) => (data += c))
    req.on('end', () => resolve(data))
  })

function mcp(msg) {
  if (msg.id === undefined) return undefined // a notification
  const ok = (result) => ({ jsonrpc: '2.0', id: msg.id, result })
  if (msg.method === 'initialize') return ok({ protocolVersion: msg.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'yoda-stub', version: '0' } })
  if (msg.method === 'tools/list') return ok({ tools: Object.keys(tools).map((name) => ({ name, inputSchema: { type: 'object' } })) })
  if (msg.method === 'tools/call') {
    const name = msg.params?.name
    record(`tool ${name}`)
    const fn = tools[name]
    if (!fn) return ok({ isError: true, content: [{ type: 'text', text: JSON.stringify({ code: 'not_found' }) }] })
    return ok({ content: [{ type: 'text', text: JSON.stringify(fn(msg.params?.arguments ?? {})) }] })
  }
  return { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }
}

createServer(async (req, res) => {
  const url = new URL(req.url, 'http://stub')
  if (url.pathname.startsWith('/releases/')) {
    const file = normalize(join(releaseRoot, url.pathname.slice('/releases/'.length)))
    if (!file.startsWith(normalize(releaseRoot)) || !existsSync(file) || !statSync(file).isFile()) return send(res, 404, { error: 'not_found' })
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    return createReadStream(file).pipe(res)
  }
  const authed = req.headers.authorization === `Bearer ${TOKEN}`
  if (url.pathname === '/api/runner-pairing' && req.method === 'POST') {
    const { code } = JSON.parse((await readBody(req)) || '{}')
    if (String(code).toUpperCase().replace(/[\s-]/g, '') !== 'ABCD2345') return send(res, 401, { error: 'invalid_code' })
    record('paired')
    return send(res, 200, { token: TOKEN, coreUrl: null, runner: RUNNER })
  }
  if (url.pathname === '/api/runner/info') {
    if (!authed) return send(res, 401, { error: 'unauthorized' })
    return send(res, 200, { runner: RUNNER, repos: [{ path: 'demo/app', host: 'git.example.invalid', webUrl: 'https://git.example.invalid/demo/app', cloneUrl, projects: ['Stub'] }], serverTime: new Date().toISOString() })
  }
  if (url.pathname === '/api/mcp') {
    if (req.method !== 'POST') return send(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }, { allow: 'POST' })
    if (!authed) return send(res, 401, { jsonrpc: '2.0', error: { code: -32000, message: 'Unauthorized' }, id: null })
    // As core's transport (the SDK's Streamable HTTP server) checks it: a client must accept both.
    const accept = req.headers.accept ?? ''
    if (!accept.includes('application/json') || !accept.includes('text/event-stream')) {
      record(`not acceptable ${accept}`)
      return send(res, 406, { jsonrpc: '2.0', error: { code: -32000, message: 'Not Acceptable: Client must accept both application/json and text/event-stream' }, id: null })
    }
    const msg = JSON.parse(await readBody(req))
    const out = Array.isArray(msg) ? msg.map(mcp).filter(Boolean) : mcp(msg)
    if (out === undefined || (Array.isArray(out) && out.length === 0)) return send(res, 202)
    return send(res, 200, out)
  }
  send(res, 404, { error: 'not_found' })
}).listen(Number(port), '127.0.0.1', () => console.log(`stub core on 127.0.0.1:${port}`))
