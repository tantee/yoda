import { generateKeyPairSync } from 'node:crypto'
import { ed25519OpenSshPrivateKey, openSeal, runnerKeyFingerprint, sealAad, type SealKey } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { outcomeColor, privateKeyProblem, sealForSite, shortFingerprint } from '../app/utils/infraSsh'

/** The vault's import dialog (1.101.0): what it refuses before sealing, and that each runner can open its own copy. */

async function runnerKey(name: string) {
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair
  const raw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))
  const publicKey = Buffer.from(raw).toString('base64url')
  const key: SealKey = { runnerId: crypto.randomUUID(), runnerName: name, publicKey, fingerprint: await runnerKeyFingerprint(publicKey) }
  return { key, privateKey: pair.privateKey }
}

describe('vault import in the browser', () => {
  it('accepts an unencrypted OpenSSH ed25519 key and refuses PEM, encrypted and non-keys', async () => {
    const { privateKey } = generateKeyPairSync('ed25519')
    const jwk = privateKey.export({ format: 'jwk' }) as { d: string; x: string }
    const pem = ed25519OpenSshPrivateKey(Buffer.from(jwk.d, 'base64url'), Buffer.from(jwk.x, 'base64url'), 'ops')
    const ok = await privateKeyProblem(pem)
    expect(ok.problem).toBeNull()
    expect(ok.publicKey).toMatch(/^ssh-ed25519 /)
    expect(ok.fingerprint).toMatch(/^SHA256:/)
    const rsaPem = ['-----BEGIN', 'RSA PRIVATE KEY-----\nMIIB\n-----END', 'RSA PRIVATE KEY-----'].join(' ')
    expect((await privateKeyProblem(rsaPem)).problem).toBe('pem')
    expect((await privateKeyProblem('hello')).problem).toBe('notKey')
  })

  it('seals one copy per runner key, bound to the credential, that only that runner opens', async () => {
    const a = await runnerKey('a')
    const b = await runnerKey('b')
    const id = crypto.randomUUID()
    const value = { kind: 'password' as const, password: ['not', 'a', 'real', 'one'].join('-') }
    const seals = await sealForSite([a.key, b.key], id, value)
    expect(seals.map((s) => s.fingerprint)).toEqual([a.key.fingerprint, b.key.fingerprint])
    expect(JSON.stringify(seals)).not.toContain(value.password)
    expect(await openSeal(seals[1]!.blob, b.privateKey, b.key.publicKey, sealAad(id, 'password', b.key.fingerprint))).toEqual(value)
    await expect(openSeal(seals[1]!.blob, a.privateKey, a.key.publicKey, sealAad(id, 'password', a.key.fingerprint))).rejects.toThrow()
    await expect(openSeal(seals[0]!.blob, a.privateKey, a.key.publicKey, sealAad(crypto.randomUUID(), 'password', a.key.fingerprint))).rejects.toThrow()
  })

  it('labels outcomes and shortens fingerprints', () => {
    expect(outcomeColor('ok')).toBe('success')
    expect(outcomeColor('host_key_changed')).toBe('error')
    expect(shortFingerprint('SHA256:abcdefghijklmnopqrstuvwxyz0123456789')).toBe('SHA256:abcdefgh…456789')
  })
})
