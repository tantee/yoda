import { describe, expect, it } from 'vitest'
import {
  authorizedKeysLine,
  b64uEncode,
  ed25519OpenSshPrivateKey,
  ed25519PublicLine,
  inspectPrivateKey,
  isSealBlob,
  knownHostsName,
  loginKeyProblem,
  maskValues,
  openSeal,
  PASSWORD_TARGETS_MAX,
  SealedValue,
  targetAllowed,
  parseKnownHostsLine,
  parsePublicKeyLine,
  publicKeyFingerprint,
  runnerKeyFingerprint,
  sealAad,
  sealTo,
  scrubFacts,
} from '../src/infra-ssh.js'

// Public keys only (ssh-keygen output); no private key is ever committed.
const ED_PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMbBjUMjKOkNf4zz1FBr3vvGaOT82AMxoAFK1x/ML6gQ test@x'
const ED_FP = 'SHA256:r7bHqjWpV4G/E7RkkRTaSX6STpO8gQVa4gR0wXhHJeA'

async function runnerKeys() {
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair
  const pub = b64uEncode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)))
  return { pair, pub, fp: await runnerKeyFingerprint(pub) }
}

describe('password targets (re-review N1)', () => {
  const t = { address: 'Web-01.example.test', port: 22, user: 'yoda', hostKey: 'SHA256:aaaaaaaaaaaaaaaaaaaa' }
  it('matches address (any case), port, user and host key fingerprint exactly', () => {
    expect(targetAllowed([t], { ...t, address: 'web-01.EXAMPLE.test' })).toBe(true)
    expect(targetAllowed([t], { ...t, port: 2222 })).toBe(false)
    expect(targetAllowed([t], { ...t, user: 'root' })).toBe(false)
    expect(targetAllowed([t], { ...t, hostKey: 'SHA256:bbbbbbbbbbbbbbbbbbbb' })).toBe(false)
    expect(targetAllowed([], t)).toBe(false)
  })
  it('a password or sudo value always carries its targets; a key does not', () => {
    expect(SealedValue.safeParse({ kind: 'password', password: 'x' }).success).toBe(false)
    expect(SealedValue.safeParse({ kind: 'sudo', password: 'x', targets: [t] }).success).toBe(true)
    expect(SealedValue.parse({ kind: 'ssh_key', privateKey: 'k', targets: [t] })).toEqual({ kind: 'ssh_key', privateKey: 'k' })
  })
  it('the longest allowed host list still fits in a seal core accepts', async () => {
    const a = await runnerKeys()
    const big = { address: 'h'.repeat(253), port: 65535, user: 'u'.repeat(32), hostKey: `SHA256:${'k'.repeat(93)}` }
    const targets = Array.from({ length: PASSWORD_TARGETS_MAX }, () => big)
    const id = crypto.randomUUID()
    const blob = await sealTo(a.pub, SealedValue.parse({ kind: 'password', password: 'p'.repeat(1000), targets }), sealAad(id, 'password', a.fp))
    expect(isSealBlob(blob)).toBe(true)
  })
})

describe('sealing to infra runner keys', () => {
  it('opens only with the right key, credential, kind and runner key', async () => {
    const a = await runnerKeys()
    const b = await runnerKeys()
    const id = crypto.randomUUID()
    const blob = await sealTo(a.pub, { kind: 'password', password: 'correct horse', targets: [] }, sealAad(id, 'password', a.fp))
    expect(isSealBlob(blob)).toBe(true)
    expect(blob).not.toContain('correct')
    expect(await openSeal(blob, a.pair.privateKey, a.pub, sealAad(id, 'password', a.fp))).toEqual({ kind: 'password', password: 'correct horse', targets: [] })
    // Another runner's key, another credential id, another kind: refused.
    await expect(openSeal(blob, b.pair.privateKey, b.pub, sealAad(id, 'password', a.fp))).rejects.toThrow()
    await expect(openSeal(blob, a.pair.privateKey, a.pub, sealAad(crypto.randomUUID(), 'password', a.fp))).rejects.toThrow()
    await expect(openSeal(blob, a.pair.privateKey, a.pub, sealAad(id, 'sudo', a.fp))).rejects.toThrow()
    // Another generation of the same credential (a replaced value put back): refused.
    await expect(openSeal(blob, a.pair.privateKey, a.pub, sealAad(id, 'password', a.fp, 2))).rejects.toThrow()
    expect(sealAad(id, 'password', a.fp)).toBe(sealAad(id, 'password', a.fp, 1))
    // Tampering with the ciphertext.
    const parts = blob.split('.')
    parts[3] = parts[3]!.slice(0, -2) + (parts[3]!.endsWith('AA') ? 'BB' : 'AA')
    await expect(openSeal(parts.join('.'), a.pair.privateKey, a.pub, sealAad(id, 'password', a.fp))).rejects.toThrow()
    expect(isSealBlob('ys1.plain-text')).toBe(false)
    expect(a.fp).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/)
  })
})

describe('OpenSSH keys', () => {
  it('parses public key lines and computes the fingerprint ssh-keygen prints', async () => {
    const k = parsePublicKeyLine(ED_PUB)!
    expect(k.type).toBe('ssh-ed25519')
    expect(k.comment).toBe('test@x')
    expect(await publicKeyFingerprint(k)).toBe(ED_FP)
    expect(loginKeyProblem(k)).toBeNull()
    expect(parsePublicKeyLine(`from="10.0.0.1" ${ED_PUB}`)?.base64).toBe(k.base64)
    expect(parsePublicKeyLine('ssh-ed25519 not-base64!')).toBeNull()
    // The blob's own type must match the line's.
    expect(parsePublicKeyLine(ED_PUB.replace('ssh-ed25519 AAAA', 'ssh-rsa AAAA'))).toBeNull()
  })

  it('writes an ed25519 key ssh can read, and reads back its public half without the secret', async () => {
    const seed = crypto.getRandomValues(new Uint8Array(32))
    const pub = crypto.getRandomValues(new Uint8Array(32))
    const pem = ed25519OpenSshPrivateKey(seed, pub, 'yoda-ops@site-a')
    expect(pem).toMatch(/^-----BEGIN OPENSSH PRIVATE KEY-----\n/)
    const info = inspectPrivateKey(pem)
    expect(info).toEqual({ format: 'openssh', encrypted: false, publicKey: ed25519PublicLine(pub, '') })
    expect(inspectPrivateKey('-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nxx\n-----END RSA PRIVATE KEY-----')).toMatchObject({ format: 'pem', encrypted: true })
    expect(inspectPrivateKey('hello')).toMatchObject({ format: 'unknown' })
  })

  it('builds authorized_keys and known_hosts lines', () => {
    expect(authorizedKeysLine(ED_PUB, ['10.20.0.15', '10.20.0.16'])).toBe(`restrict,from="10.20.0.15,10.20.0.16" ${ED_PUB}`)
    expect(authorizedKeysLine(ED_PUB, [])).toBe(`restrict ${ED_PUB}`)
    expect(knownHostsName('Web-01', 22)).toBe('web-01')
    expect(knownHostsName('10.0.0.5', 2222)).toBe('[10.0.0.5]:2222')
    const kh = parseKnownHostsLine('web-01,10.0.0.5 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMbBjUMjKOkNf4zz1FBr3vvGaOT82AMxoAFK1x/ML6gQ')
    expect(kh).toMatchObject({ hosts: ['web-01', '10.0.0.5'], hashed: false, algorithm: 'ssh-ed25519' })
    expect(parseKnownHostsLine('|1|abc=|def= ssh-ed25519 AAAA')).toMatchObject({ hashed: true, hosts: [] })
    expect(parseKnownHostsLine('@revoked * ssh-ed25519 AAAA')).toBeNull()
    expect(parseKnownHostsLine('# comment')).toBeNull()
  })
})

describe('masking', () => {
  it('masks a secret in every form and hides strings that still look like secrets', () => {
    const secret = 's3cret-Pa55'
    expect(maskValues(`a ${secret} b ${btoa(secret)} c ${encodeURIComponent(secret)}`, [secret])).not.toContain('s3cret')
    const { clean, hidden } = scrubFacts({ os: 'Ubuntu 22.04', note: `pw is ${secret}`, list: ['ok', 'password=hunter22'] }, [secret])
    expect(clean).toEqual({ os: 'Ubuntu 22.04', note: '[hidden]', list: ['ok', '[hidden]'] })
    expect(hidden).toEqual(['note', 'list[1]'])
  })
})
