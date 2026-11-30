import { spawnSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadConfig } from '../src/config.js'
import { checkCertificate } from '../src/proxy/certs.js'
import { namesCover } from '../src/proxy/manager.js'
import { HOST_CERT_FILES, RenderError, renderSite, type SiteInput } from '../src/proxy/render.js'

// The site file core writes for the built-in proxy, and the organisation certificate's checks (docs/operations.md,
// section 4b). The certificates are made here with openssl (never committed); those tests skip without it.

const base: SiteInput = { domain: null, certMode: 'internal', acmeEmail: null, certFiles: null, address: '192.0.2.10', hostNames: [], httpsPort: 443 }

describe('renderSite', () => {
  it('adds nothing but its header for the server address alone (the bundle\'s Caddyfile serves it)', () => {
    const text = renderSite(base)
    expect(text).not.toMatch(/^https:/m)
    expect(text).toMatch(/^# Written by Yoda core/)
  })

  it('gives the host names internal certificates, leaving out the address and the public name', () => {
    const text = renderSite({ ...base, hostNames: ['yoda-01', 'yoda-01.example.org', '192.0.2.10', 'portal.example.org'], domain: 'portal.example.org', certMode: 'acme', acmeEmail: 'it@example.org' })
    expect(text).toContain('https://yoda-01:443, https://yoda-01.example.org:443 {\n\timport tls-internal\n\timport yoda-app\n}')
    expect(text).toContain('https://portal.example.org:443 {\n\timport tls-acme it@example.org\n\timport yoda-app\n}')
    expect(text.match(/portal\.example\.org/g)).toHaveLength(1)
  })

  it('names the certificate files for files mode, on the configured port', () => {
    const text = renderSite({ ...base, domain: 'portal.example.org', certMode: 'files', certFiles: { cert: '/etc/caddy/state/certs/ab.crt', key: '/etc/caddy/state/certs/ab.key' }, httpsPort: 8443 })
    expect(text).toContain('https://portal.example.org:8443 {\n\timport tls-files /etc/caddy/state/certs/ab.crt /etc/caddy/state/certs/ab.key\n')
    expect(renderSite({ ...base, domain: 'portal.example.org', certMode: 'files', certFiles: HOST_CERT_FILES })).toContain('import tls-files /etc/caddy/certs/cert.pem /etc/caddy/certs/key.pem')
  })

  it('serves a public name that is the server address from the bundle\'s block only', () => {
    expect(renderSite({ ...base, domain: '192.0.2.10' })).not.toMatch(/^https:/m)
  })

  it('refuses what could break out of its line', () => {
    expect(() => renderSite({ ...base, domain: 'portal.example.org', certMode: 'acme', acmeEmail: 'it@example.org }\n' })).toThrow(RenderError)
    expect(() => renderSite({ ...base, domain: 'portal.example.org', certMode: 'acme', acmeEmail: null })).toThrow(RenderError)
    expect(() => renderSite({ ...base, domain: 'portal.example.org {', certMode: 'internal' })).toThrow(RenderError)
    expect(() => renderSite({ ...base, domain: 'portal.example.org', certMode: 'files', certFiles: { cert: '/x y', key: '/k' } })).toThrow(RenderError)
    expect(renderSite({ ...base, hostNames: ['bad name', 'ok-1'] })).toContain('https://ok-1:443 {')
  })
})

describe('namesCover', () => {
  it('matches a name exactly or by a one-label wildcard', () => {
    expect(namesCover(['portal.example.org'], 'PORTAL.example.org')).toBe(true)
    expect(namesCover(['*.example.org'], 'portal.example.org')).toBe(true)
    expect(namesCover(['*.example.org'], 'a.portal.example.org')).toBe(false)
    expect(namesCover(['other.example.org'], 'portal.example.org')).toBe(false)
  })
})

describe('loadConfig: the built-in proxy\'s host facts', () => {
  const env = { DATABASE_URL: 'postgres://x', S3_ACCESS_KEY: 'a', S3_SECRET_KEY: 'b' }
  it('is off unless YODA_PROXY_ENABLED is true', () => {
    expect(loadConfig({ ...env }).proxy).toBeUndefined()
    expect(loadConfig({ ...env, YODA_PROXY_ENABLED: 'false' }).proxy).toBeUndefined()
  })
  it('reads the address, host names, ports and mounts deploy.sh pinned', () => {
    const p = loadConfig({ ...env, YODA_PROXY_ENABLED: 'true', YODA_PROXY_ADDRESS: '192.0.2.10', YODA_HOST_NAMES: 'Yoda-01,yoda-01.example.org.,localhost,192.0.2.10', YODA_PROXY_HTTPS_PORT: '8443', YODA_PROXY_HTTP_PORT: '', YODA_PROXY_STATE_DIR: '/var/lib/yoda-proxy', YODA_PROXY_ADMIN_SOCKET: '/run/yoda-proxy/admin.sock' }).proxy
    expect(p).toEqual({ httpsPort: 8443, httpPort: 80, address: '192.0.2.10', hostNames: ['yoda-01', 'yoda-01.example.org'], stateDir: '/var/lib/yoda-proxy', adminSocket: '/run/yoda-proxy/admin.sock', invalid: ['YODA_HOST_NAMES'] })
  })
  it('ignores what it cannot use, naming it', () => {
    const p = loadConfig({ ...env, YODA_PROXY_ENABLED: 'true', YODA_PROXY_ADDRESS: 'https://x', YODA_PROXY_HTTPS_PORT: '99999' }).proxy!
    expect(p).toMatchObject({ address: '127.0.0.1', httpsPort: 443, invalid: ['YODA_PROXY_HTTPS_PORT', 'YODA_PROXY_ADDRESS'] })
  })
})

const openssl = spawnSync('openssl', ['version']).status === 0

describe.runIf(openssl)('checkCertificate', () => {
  let dir: string
  const pem = (name: string) => readFileSync(join(dir, name), 'utf8')
  const make = (name: string, args: string[]) => {
    const r = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', ...args, '-keyout', join(dir, `${name}.key`), '-out', join(dir, `${name}.crt`)], { encoding: 'utf8' })
    expect(r.status, r.stderr).toBe(0)
  }
  // "Now" for the checks is taken from the certificate made here, never from the clock: openssl stamps notBefore
  // with the second it runs (fractions dropped), after this file was collected, so a wall-clock `now` taken before
  // the certificates exist was earlier than notBefore whenever key generation crossed a second (CI: not_yet_valid).
  let now: Date

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'yoda-certs-'))
    make('good', ['-subj', '/CN=portal.example.org/O=Example Hospital', '-addext', 'subjectAltName=DNS:portal.example.org'])
    make('wild', ['-subj', '/CN=wild', '-addext', 'subjectAltName=DNS:*.example.org'])
    make('cnonly', ['-subj', '/CN=portal.example.org'])
    const r = spawnSync('openssl', ['pkey', '-in', join(dir, 'good.key'), '-aes256', '-passout', 'pass:secret-for-test', '-out', join(dir, 'enc.key')], { encoding: 'utf8' })
    expect(r.status, r.stderr).toBe(0)
    // An hour into the 30-day validity of every certificate above (made a moment apart): valid, and expiring soon.
    const latest = Math.max(...['good', 'wild', 'cnonly'].map((n) => new Date(new X509Certificate(pem(`${n}.crt`)).validFrom).getTime()))
    now = new Date(latest + 3600_000)
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('passes a certificate for the name with its key, and normalises both', () => {
    const r = checkCertificate({ certPem: `junk before\n${pem('good.crt')}\ntrailing`, keyPem: pem('good.key'), domain: 'portal.example.org', now })
    expect(r.ok).toBe(true)
    expect(r.checks.map((c) => [c.id, c.ok])).toEqual([['certificate', true], ['key', true], ['names', true], ['expiry', true]])
    expect(r.checks.find((c) => c.id === 'expiry')?.detail).toMatchObject({ warning: 'expires_soon' })
    expect(r.info).toMatchObject({ subject: 'portal.example.org · Example Hospital', names: ['portal.example.org'] })
    expect(r.certPem).toMatch(/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----\n$/)
    expect(r.keyPem).toMatch(/^-----BEGIN PRIVATE KEY-----/)
  })

  it('takes a wildcard for one label', () => {
    expect(checkCertificate({ certPem: pem('wild.crt'), keyPem: pem('wild.key'), domain: 'portal.example.org', now }).ok).toBe(true)
  })

  it.each([
    ['not PEM', () => ({ certPem: 'hello', keyPem: pem('good.key') }), 'certificate', 'not_pem'],
    ['a key of another certificate', () => ({ certPem: pem('good.crt'), keyPem: pem('wild.key') }), 'key', 'key_mismatch'],
    ['an encrypted key', () => ({ certPem: pem('good.crt'), keyPem: pem('enc.key') }), 'key', 'key_encrypted'],
    ['no key at all', () => ({ certPem: pem('good.crt'), keyPem: pem('good.crt') }), 'key', 'key_invalid'],
    ['the name in the CN only (browsers read the SANs)', () => ({ certPem: pem('cnonly.crt'), keyPem: pem('cnonly.key') }), 'names', 'name_mismatch'],
    ['a chain out of order', () => ({ certPem: pem('good.crt') + pem('wild.crt'), keyPem: pem('good.key') }), 'certificate', 'chain_order'],
  ])('refuses %s', (_name, input, id, code) => {
    const r = checkCertificate({ ...input(), domain: 'portal.example.org', now })
    expect(r.ok).toBe(false)
    expect(r.checks.at(-1)).toMatchObject({ id, ok: false, code })
    expect(r.certPem).toBeUndefined()
  })

  it('refuses an expired certificate and one not valid yet', () => {
    const later = new Date(now.getTime() + 60 * 86_400_000)
    expect(checkCertificate({ certPem: pem('good.crt'), keyPem: pem('good.key'), domain: 'portal.example.org', now: later }).checks.at(-1)).toMatchObject({ id: 'expiry', code: 'expired' })
    const earlier = new Date(now.getTime() - 2 * 86_400_000)
    expect(checkCertificate({ certPem: pem('good.crt'), keyPem: pem('good.key'), domain: 'portal.example.org', now: earlier }).checks.at(-1)).toMatchObject({ id: 'expiry', code: 'not_yet_valid' })
  })
})
