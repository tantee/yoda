// The other side of infra-update-systemd.test.ts, inside its container and on 127.0.0.1 only: a stand-in for Yoda (the
// pairing, /runner/* and MCP answers an infra runner needs), a release server, a nodejs.org, and a port that takes SSH
// connections and never answers. `/srv/ctl.json` steers it, `/srv/requests.log` says what was asked.
import { appendFileSync, createReadStream, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createServer as tcp } from 'node:net'

const ctl = () => JSON.parse(readFileSync('/srv/ctl.json', 'utf8'))
const log = (l) => appendFileSync('/srv/requests.log', `${l}\n`)
const ID = '00000000-0000-4000-8000-000000000001'
const runner = { id: ID, name: 'dc-a-ssh', kind: 'infra', capabilities: ['infra', 'infra-ssh'], mode: 'unattended', maxConcurrent: 1, accountType: 'org-plan' }

function tool(name) {
  switch (name) {
    case 'infra_list_sources':
      return { sources: [] }
    case 'infra_ssh_register_key':
      return { fingerprint: 'SHA256:test', status: 'confirmed', siteId: ID }
    case 'infra_ssh_claim': {
      // One job that takes a while: the host keys of servers that never answer (ssh-keyscan, 10 s and more each).
      if (!existsSync('/srv/job')) return { job: null }
      const hosts = Number(readFileSync('/srv/job', 'utf8'))
      writeFileSync('/srv/job', '0')
      if (!hosts) return { job: null }
      log('job given')
      return { job: { id: ID, kind: 'scan_host_key', hosts: Array.from({ length: hosts }, () => ({ assetId: ID, address: '127.0.0.1', port: 2222 })) } }
    }
    case 'report_infra_ssh_job':
      log('job reported')
      return { status: 'succeeded' }
    default:
      return null
  }
}

const body = async (req) => {
  let s = ''
  for await (const c of req) s += c
  return s ? JSON.parse(s) : {}
}

createServer(async (req, res) => {
  const json = (status, b) => res.writeHead(status, { 'content-type': 'application/json' }).end(b === undefined ? undefined : JSON.stringify(b))
  const path = req.url.split('?')[0]
  if (path.startsWith('/rel/') || path.startsWith('/node/')) {
    log(`GET ${path}`)
    const file = `/srv${path}`
    if (path.includes('..') || !existsSync(file)) return json(404, {})
    res.writeHead(200)
    return createReadStream(file).pipe(res)
  }
  if (path === '/latest') return res.writeHead(302, { location: `http://127.0.0.1:8080/releases/tag/v${ctl().latest}` }).end()
  const b = req.method === 'POST' ? await body(req) : {}
  const version = req.headers['x-yoda-runner-version'] ?? '?'
  if (path === '/api/runner-pairing/info') return json(200, { runner: { name: runner.name, kind: 'infra', capabilities: runner.capabilities }, infra: { allowed: false, used: false }, siteName: 'dc-a', expiresAt: '2099-01-01T00:00:00Z' })
  // DEV ONLY: a placeholder token.
  if (path === '/api/runner-pairing') return json(200, { token: 'yoda_rt_TESTONLYnotarealtoken0000000000000000000', coreUrl: 'http://127.0.0.1:8080/api', runner, ssh: { fingerprint: 'SHA256:test', status: 'confirmed', siteId: ID, siteName: 'dc-a', siteCreated: false } })
  if (path === '/api/runner/info') {
    const infra = { site: { name: 'dc-a', fromAddresses: ['192.0.2.10/32'] }, runners: [{ name: 'dc-a-ssh-2', online: true, version }], jobs: { running: 0, waiting: 0 } }
    return json(200, { runner, repos: [], serverTime: new Date().toISOString(), infra })
  }
  if (path === '/api/runner/update-turn') {
    const go = ctl().turn !== false
    log(`turn ${go}`)
    return json(200, { go })
  }
  if (path === '/api/runner/update-state') {
    log(`state ${JSON.stringify(b)}`)
    return res.writeHead(204).end()
  }
  if (path === '/api/mcp') {
    if (req.method !== 'POST') return json(405, {})
    if (b.id === undefined) return res.writeHead(202).end()
    const reply = (result) => json(200, { jsonrpc: '2.0', id: b.id, result })
    if (b.method === 'initialize') return reply({ protocolVersion: b.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } })
    if (b.method === 'tools/list') return reply({ tools: ['infra_list_sources', 'report_infra_snapshot'].map((name) => ({ name, inputSchema: { type: 'object' } })) })
    if (b.method === 'tools/call') {
      const out = tool(b.params.name)
      log(`mcp ${version} ${b.params.name}`)
      if (out) return reply({ content: [{ type: 'text', text: JSON.stringify(out) }] })
    }
    return json(200, { jsonrpc: '2.0', id: b.id, error: { code: -32602, message: 'unknown tool' } })
  }
  json(404, {})
}).listen(8080, '127.0.0.1')
tcp((s) => s.on('error', () => {})).listen(2222, '127.0.0.1')
