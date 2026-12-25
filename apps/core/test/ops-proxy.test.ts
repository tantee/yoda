import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parse } from 'yaml'
import { HOST_CERT_FILES, renderSite, type SiteInput } from '../src/proxy/render.js'
import { interpolate } from './prod-compose-env.js'

// ops/proxy/Caddyfile through `caddy validate` in the very image docker-compose.prod.yml pins, for each certificate
// mode (docs/operations.md, section 4b). Needs docker and openssl (the throwaway certificates are made here, never
// committed); skipped without them (the GitLab test job), run on GitHub's CI runners and developer machines.
const root = fileURLToPath(new URL('../../../', import.meta.url))
const has = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: 'utf8' }).status === 0
const docker = process.platform !== 'win32' && has('docker', ['info', '--format', '{{.ServerVersion}}']) && has('openssl', ['version'])
const prod = parse(readFileSync(join(root, 'docker-compose.prod.yml'), 'utf8'), { logLevel: 'error' }) as { services: { proxy: { image: string; command: string[]; environment: Record<string, string> } } }
const image = prod.services.proxy.image
const proxy = prod.services.proxy

describe.runIf(docker)('ops/proxy/Caddyfile validates in the pinned Caddy image, with the site files core writes', () => {
  let dir: string
  const cert = (name: string, cn: string) => {
    const r = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', `/CN=${cn}`, '-addext', `subjectAltName=DNS:${cn}`, '-keyout', join(dir, `${name}-key.pem`), '-out', join(dir, `${name}-cert.pem`)], { encoding: 'utf8' })
    expect(r.status, r.stderr).toBe(0)
  }

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'yoda-caddy-'))
    for (const d of ['state/certs', 'hostcerts', 'sites', 'run']) mkdirSync(join(dir, d), { recursive: true })
    cert('a', 'portal.example.org')
    cert('b', 'other.example.org')
    writeFileSync(join(dir, 'state/certs/good.crt'), readFileSync(join(dir, 'a-cert.pem')))
    writeFileSync(join(dir, 'state/certs/good.key'), readFileSync(join(dir, 'a-key.pem')))
    writeFileSync(join(dir, 'state/certs/bad.key'), readFileSync(join(dir, 'b-key.pem')))
    writeFileSync(join(dir, 'hostcerts/cert.pem'), readFileSync(join(dir, 'a-cert.pem')))
    writeFileSync(join(dir, 'hostcerts/key.pem'), readFileSync(join(dir, 'a-key.pem')))
    expect(has('docker', ['image', 'inspect', image]) || has('docker', ['pull', '-q', image]), `cannot pull ${image}`).toBe(true)
  }, 120_000)

  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  // `env` is the host's .env plus release.env: the container gets what compose makes of it (its defaults, and the
  // empty values it passes, which Caddy's {$NAME:default} does not replace), with the service's mounts. `site` is
  // core's site file (renderSite), or none (a first start).
  const validate = (env: Record<string, string>, site: SiteInput | string | null) => {
    rmSync(join(dir, 'state/site.caddy'), { force: true })
    if (site) writeFileSync(join(dir, 'state/site.caddy'), typeof site === 'string' ? site : renderSite(site))
    const args = ['run', '--rm', '--network', 'none', '-v', `${join(root, 'ops/proxy')}:/etc/caddy/yoda:ro`, '-v', `${join(dir, 'state')}:/etc/caddy/state:ro`, '-v', `${join(dir, 'run')}:/run/yoda-proxy`, '-v', `${join(dir, 'hostcerts')}:/etc/caddy/certs:ro`, '-v', `${join(dir, 'sites')}:/etc/caddy/sites:ro`]
    for (const [k, v] of Object.entries(proxy.environment)) args.push('-e', `${k}=${interpolate(String(v), env)}`)
    const config = proxy.command[proxy.command.indexOf('--config') + 1]!
    args.push(image, 'caddy', 'validate', '--config', config, '--adapter', 'caddyfile')
    const r = spawnSync('docker', args, { encoding: 'utf8' })
    return { ok: r.status === 0, out: `${r.stdout}${r.stderr}` }
  }
  const HOST = { YODA_PROXY_ADDRESS: '192.0.2.10', YODA_HOST_NAMES: 'yoda-01', YODA_PROXY_CA_LABEL: 'yoda-01' }
  const site = (over: Partial<SiteInput>): SiteInput => ({ domain: 'portal.example.org', certMode: 'internal', acmeEmail: null, certFiles: null, address: '192.0.2.10', hostNames: ['yoda-01', 'yoda-01.example.org'], httpsPort: 443, ...over })
  const files = (key = 'good') => ({ cert: '/etc/caddy/state/certs/good.crt', key: `/etc/caddy/state/certs/${key}.key` })

  it.each([
    ['a first start (no site file, nothing pinned: compose\'s defaults)', {}, null],
    ['a first start on the pinned address', HOST, null],
    ['the host names only', HOST, site({ domain: null })],
    ['a public name, internal CA', HOST, site({})],
    ['a public name, uploaded certificate', HOST, site({ certMode: 'files', certFiles: files() })],
    ['a public name, the host\'s proxy/certs (an install from before 1.4.0)', HOST, site({ certMode: 'files', certFiles: HOST_CERT_FILES })],
    ['a public name, Let\'s Encrypt', HOST, site({ certMode: 'acme', acmeEmail: 'it@example.org' })],
    // .env.example ships the line empty: compose then passes Let's Encrypt's directory.
    ['Let\'s Encrypt with an empty YODA_PROXY_ACME_CA', { ...HOST, YODA_PROXY_ACME_CA: '' }, site({ certMode: 'acme', acmeEmail: 'it@example.org' })],
    ['Let\'s Encrypt staging', { ...HOST, YODA_PROXY_ACME_CA: 'https://acme-staging-v02.api.letsencrypt.org/directory' }, site({ certMode: 'acme', acmeEmail: 'it@example.org' })],
    ['other ports', { ...HOST, YODA_PROXY_HTTP_PORT: '8080', YODA_PROXY_HTTPS_PORT: '8443' }, site({ httpsPort: 8443 })],
    ['a host name as the address', { ...HOST, YODA_PROXY_ADDRESS: 'yoda-01.example.org' }, site({ address: 'yoda-01.example.org', hostNames: ['yoda-01'] })],
  ])('accepts %s', (_name, env, s) => {
    const r = validate(env, s)
    expect(r.out).toContain('Valid configuration')
    expect(r.ok, r.out).toBe(true)
  }, 60_000)

  it.each([
    ['an uploaded key that is not the certificate\'s', site({ certMode: 'files', certFiles: files('bad') }), /private key does not match public key/],
    ['certificate files that are not there', site({ certMode: 'files', certFiles: { cert: '/etc/caddy/state/certs/gone.crt', key: '/etc/caddy/state/certs/gone.key' } }), /no such file or directory/],
    ['the public name twice (a site file written by hand)', 'https://portal.example.org:443 {\n\timport tls-internal\n}\nhttps://portal.example.org:443 {\n\timport tls-internal\n}\n', /ambiguous site definition/],
  ])('refuses %s (what core\'s apply would roll back)', (_name, s, message) => {
    const r = validate(HOST, s)
    expect(r.ok, r.out).toBe(false)
    expect(r.out).toMatch(message)
  }, 60_000)
})

// The body caps on a running proxy (plan A13, Review Focus 2): the pinned Caddy image with the bundle's
// Caddyfile (internal certificates), in front of a second Caddy aliased `portal` that answers 200.
describe.runIf(docker && has('curl', ['--version']))('the running proxy caps request bodies by path', () => {
  const tag = `yoda-caps-${process.pid}-${Date.now()}`
  let dir: string
  let port = ''
  const run = (args: string[]) => spawnSync('docker', args, { encoding: 'utf8' })
  const post = (path: string, file: string) => {
    const r = spawnSync('curl', ['-sk', '--max-time', '120', '--resolve', `portal.example.org:${port}:127.0.0.1`, '-o', '/dev/null', '-w', '%{http_code}', '-H', 'content-type: application/octet-stream', '--data-binary', `@${file}`, `https://portal.example.org:${port}${path}`], { encoding: 'utf8' })
    return r.stdout.trim()
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'yoda-caps-'))
    for (const d of ['certs', 'sites', 'state', 'run']) mkdirSync(join(dir, d))
    for (const [name, mib] of [['40', 40], ['60', 60]] as const) writeFileSync(join(dir, `${name}.bin`), Buffer.alloc(mib * 1024 * 1024, 120))
    expect(has('docker', ['image', 'inspect', image]) || has('docker', ['pull', '-q', image]), `cannot pull ${image}`).toBe(true)
    expect(run(['network', 'create', tag]).status).toBe(0)
    // The stand-in portal reads the whole body (as the real one does): the proxy's cap trips only while it is read.
    writeFileSync(join(dir, 'Portalfile'), ':3000 {\n\trespond "{http.request.body}" 200\n}\n')
    const portal = run(['run', '-d', '--rm', '--name', `${tag}-portal`, '--network', tag, '--network-alias', 'portal', '-v', `${join(dir, 'Portalfile')}:/etc/caddy/Portalfile:ro`, image, 'caddy', 'run', '--config', '/etc/caddy/Portalfile', '--adapter', 'caddyfile'])
    expect(portal.status, portal.stderr).toBe(0)
    // The public name as core writes it after an apply (internal CA).
    writeFileSync(join(dir, 'state/site.caddy'), renderSite({ domain: 'portal.example.org', certMode: 'internal', acmeEmail: null, certFiles: null, address: '127.0.0.1', hostNames: [], httpsPort: 443 }))
    const env = { YODA_PROXY_ADDRESS: '127.0.0.1', YODA_PROXY_CA_LABEL: 'test', YODA_PROXY_ACME_CA: 'https://acme-v02.api.letsencrypt.org/directory', YODA_PROXY_HTTP_PORT: '80', YODA_PROXY_HTTPS_PORT: '443' }
    const args = ['run', '-d', '--rm', '--name', `${tag}-proxy`, '--network', tag, '-p', '127.0.0.1::443', '-v', `${join(root, 'ops/proxy')}:/etc/caddy/yoda:ro`, '-v', `${join(dir, 'state')}:/etc/caddy/state:ro`, '-v', `${join(dir, 'run')}:/run/yoda-proxy`, '-v', `${join(dir, 'certs')}:/etc/caddy/certs:ro`, '-v', `${join(dir, 'sites')}:/etc/caddy/sites:ro`]
    for (const [k, v] of Object.entries(env)) args.push('-e', `${k}=${v}`)
    args.push(image, ...proxy.command)
    const p = run(args)
    expect(p.status, p.stderr).toBe(0)
    port = run(['port', `${tag}-proxy`, '443/tcp']).stdout.trim().split(':').pop() ?? ''
    expect(port).toMatch(/^\d+$/)
    // Ready once a small request gets through (the internal certificate is issued on start).
    for (let i = 0; i < 60; i++) {
      const r = spawnSync('curl', ['-sk', '--max-time', '5', '--resolve', `portal.example.org:${port}:127.0.0.1`, '-o', '/dev/null', '-w', '%{http_code}', `https://portal.example.org:${port}/api/health`], { encoding: 'utf8' })
      if (r.stdout.trim() === '200') return
      await new Promise((res) => setTimeout(res, 1000))
    }
    throw new Error(`proxy not ready: ${run(['logs', `${tag}-proxy`]).stderr.slice(-2000)}`)
  }, 180_000)

  afterAll(() => {
    run(['rm', '-f', `${tag}-proxy`, `${tag}-portal`])
    run(['network', 'rm', tag])
    rmSync(dir, { recursive: true, force: true })
  })

  it('a 40 MiB POST to /api/extension/defects passes the proxy (200)', () => {
    expect(post('/api/extension/defects', join(dir, '40.bin'))).toBe('200')
  }, 150_000)

  it('a 40 MiB POST to /api/projects/x/attachments gets 413', () => {
    expect(post('/api/projects/x/attachments', join(dir, '40.bin'))).toBe('413')
  }, 150_000)

  it('a 60 MiB POST to the defects path gets 413', () => {
    expect(post('/api/extension/defects', join(dir, '60.bin'))).toBe('413')
  }, 150_000)

  // 1.123.0: what the setup script's short address serves runs as root; its token must not stay in the proxy's log.
  it('an error is logged without the token in the address', () => {
    run(['rm', '-f', `${tag}-portal`])
    const token = 'Ab-_'.repeat(8)
    const get = (path: string) => spawnSync('curl', ['-sk', '--max-time', '20', '--resolve', `portal.example.org:${port}:127.0.0.1`, '-o', '/dev/null', '-w', '%{http_code}', '-e', `https://portal.example.org/api/s/${token}`, `https://portal.example.org:${port}${path}`], { encoding: 'utf8' }).stdout.trim()
    for (const path of [`/api/s/${token}`, `/api/%73/${token}`, `/api/cal/${token}.ics`, `/api/outside/handback/${token}`, `/api/s%2F${token}`, `/api/s//${token}`, `/api/s/x/${token}`, `/api/c%61l/${token}.ics`]) expect(get(path), path).toBe('502')
    const log = run(['logs', `${tag}-proxy`])
    expect(`${log.stdout}${log.stderr}`).toContain('/s/[redacted]')
    expect(`${log.stdout}${log.stderr}`).not.toContain(token)
  }, 90_000)
})
