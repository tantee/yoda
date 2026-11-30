import type { ProxyCertInfo, SettingsTestCheck } from '@yoda/shared'
import { createPrivateKey, X509Certificate, type KeyObject } from 'node:crypto'

/**
 * The organisation's certificate for the public name (files mode), checked before it goes anywhere near the
 * proxy: it parses (PEM, the leaf first, then its chain in order), the key is the leaf's, the leaf names the
 * domain in its subject alternative names (as a browser checks it, never the subject's CN), and it is valid now.
 * Under 30 days left is a warning that passes (`expires_soon`). The texts are normalised: only the PEM blocks are
 * kept, and the key is written back as unencrypted PKCS#8 (Caddy reads no passphrase).
 */
export type CertCheck = {
  ok: boolean
  checks: SettingsTestCheck[]
  info: ProxyCertInfo | null
  /** Normalised PEM texts, when every check passed. */
  certPem?: string
  keyPem?: string
}

const SOON_MS = 30 * 24 * 3600 * 1000
const BLOCK = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+?-----END CERTIFICATE-----/g

const dnOf = (dn: string): string => {
  const parts = Object.fromEntries(
    dn
      .split('\n')
      .map((l) => l.split('='))
      .filter((p) => p.length >= 2)
      .map(([k, ...v]) => [k!.trim(), v.join('=').trim()]),
  ) as Record<string, string>
  const cn = parts.CN ?? ''
  const o = parts.O ?? ''
  return [cn, o && o !== cn ? o : ''].filter(Boolean).join(' · ')
}

export const namesOfAltNames = (alt: string | undefined): string[] =>
  (alt ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.startsWith('DNS:') || s.startsWith('IP Address:'))
    .map((s) => s.replace(/^DNS:|^IP Address:/, ''))

export function certInfo(c: X509Certificate): ProxyCertInfo {
  return {
    subject: dnOf(c.subject),
    issuer: dnOf(c.issuer),
    names: namesOfAltNames(c.subjectAltName),
    validFrom: new Date(c.validFrom).toISOString(),
    validTo: new Date(c.validTo).toISOString(),
    fingerprint256: c.fingerprint256,
  }
}

/** The certificates in a PEM text, in order; [] when there is none or one does not parse. */
export function parseChain(pem: string): X509Certificate[] {
  const blocks = pem.match(BLOCK) ?? []
  try {
    return blocks.map((b) => new X509Certificate(b))
  } catch {
    return []
  }
}

export function checkCertificate(opts: { certPem: string; keyPem: string; domain: string; now: Date }): CertCheck {
  const checks: SettingsTestCheck[] = []
  const t0 = performance.now()
  const ms = () => Math.round(performance.now() - t0)
  const fail = (id: string, code: string): CertCheck => {
    checks.push({ id, ok: false, ms: ms(), code })
    return { ok: false, checks, info }
  }
  let info: ProxyCertInfo | null = null

  const chain = parseChain(opts.certPem)
  if (!chain.length) return fail('certificate', 'not_pem')
  const leaf = chain[0]!
  info = certInfo(leaf)
  for (let i = 0; i + 1 < chain.length; i++) {
    if (!chain[i]!.checkIssued(chain[i + 1]!)) return fail('certificate', 'chain_order')
  }
  checks.push({ id: 'certificate', ok: true, ms: ms(), detail: { certificates: chain.length } })

  // An encrypted key (a passphrase): Caddy cannot read one either.
  if (/-----BEGIN ENCRYPTED PRIVATE KEY-----|Proc-Type:\s*4,ENCRYPTED/.test(opts.keyPem)) return fail('key', 'key_encrypted')
  let key: KeyObject
  try {
    key = createPrivateKey({ key: opts.keyPem, format: 'pem' })
  } catch (err) {
    // An encrypted key without its passphrase is the usual case: Caddy cannot read one either.
    const msg = err instanceof Error ? err.message : ''
    return fail('key', /passphrase|encrypted/i.test(msg) ? 'key_encrypted' : 'key_invalid')
  }
  if (!leaf.checkPrivateKey(key)) return fail('key', 'key_mismatch')
  checks.push({ id: 'key', ok: true, ms: ms() })

  if (!leaf.checkHost(opts.domain, { subject: 'never' })) {
    checks.push({ id: 'names', ok: false, ms: ms(), code: 'name_mismatch', detail: { names: info.names } })
    return { ok: false, checks, info }
  }
  checks.push({ id: 'names', ok: true, ms: ms(), detail: { names: info.names } })

  const now = opts.now.getTime()
  const from = new Date(leaf.validFrom).getTime()
  const to = new Date(leaf.validTo).getTime()
  if (now < from) return fail('expiry', 'not_yet_valid')
  if (now >= to) return fail('expiry', 'expired')
  checks.push({ id: 'expiry', ok: true, ms: ms(), detail: { validTo: info.validTo, ...(to - now < SOON_MS ? { warning: 'expires_soon' } : {}) } })

  return {
    ok: true,
    checks,
    info,
    certPem: `${chain.map((c) => c.toString().trim()).join('\n')}\n`,
    keyPem: String(key.export({ type: 'pkcs8', format: 'pem' })),
  }
}
