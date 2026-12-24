import { generateKeyPairSync } from 'node:crypto'
import { bootstrapAad, ed25519OpenSshPrivateKey, openSeal, runnerKeyFingerprint, sealAad, type SealKey } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { SealKeyMismatch, addServerFailKey, addServerKeyGate, removalView, removalWhy, bootstrapSeals, rememberSiteKey, siteKeyChange, outcomeColor, privateKeyProblem, rememberRunnerKeys, rememberSealedTargets, runnerKeyChanges, sealForSite, shortFingerprint, targetChanges } from '../app/utils/infraSsh'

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
    const value = { kind: 'password' as const, password: ['not', 'a', 'real', 'one'].join('-'), targets: [] }
    const seals = await sealForSite([a.key, b.key], id, value)
    expect(seals.map((s) => s.fingerprint)).toEqual([a.key.fingerprint, b.key.fingerprint])
    expect(JSON.stringify(seals)).not.toContain(value.password)
    expect(await openSeal(seals[1]!.blob, b.privateKey, b.key.publicKey, sealAad(id, 'password', b.key.fingerprint))).toEqual(value)
    await expect(openSeal(seals[1]!.blob, a.privateKey, a.key.publicKey, sealAad(id, 'password', a.key.fingerprint))).rejects.toThrow()
    await expect(openSeal(seals[0]!.blob, a.privateKey, a.key.publicKey, sealAad(crypto.randomUUID(), 'password', a.key.fingerprint))).rejects.toThrow()
  })

  it('M1: refuses a key whose fingerprint is not its hash, and seals with the value generation', async () => {
    const a = await runnerKey('a')
    const b = await runnerKey('b')
    const id = crypto.randomUUID()
    const value = { kind: 'password' as const, password: ['x', 'y', 'z', 'w'].join('-'), targets: [{ address: '10.0.0.1', port: 22, user: 'ops', hostKey: 'SHA256:aaaaaaaaaaaaaaaaaaaa' }] }
    // Core pairs runner a's confirmed fingerprint with b's public key: nothing is sealed.
    await expect(sealForSite([{ ...a.key, publicKey: b.key.publicKey }], id, value)).rejects.toBeInstanceOf(SealKeyMismatch)
    const [seal] = await sealForSite([a.key], id, value, 4)
    expect(await openSeal(seal!.blob, a.privateKey, a.key.publicKey, sealAad(id, 'password', a.key.fingerprint, 4))).toEqual(value)
    await expect(openSeal(seal!.blob, a.privateKey, a.key.publicKey, sealAad(id, 'password', a.key.fingerprint, 1))).rejects.toThrow()
  })

  it('M1: remembers the runner keys sealed to per site and reports new or changed ones', async () => {
    const a = await runnerKey('a')
    const b = await runnerKey('b')
    const data = new Map<string, string>()
    const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) }
    // The first seal from this browser: every key is new and must be acknowledged (re-review N7).
    expect(runnerKeyChanges('site', [a.key], store)).toEqual({ known: false, changed: [a.key] })
    expect(runnerKeyChanges('site', [a.key], null)).toEqual({ known: false, changed: [a.key] })
    rememberRunnerKeys('site', [a.key], store)
    expect(runnerKeyChanges('site', [a.key], store)).toEqual({ known: true, changed: [] })
    expect(runnerKeyChanges('site', [{ ...a.key, fingerprint: b.key.fingerprint }, b.key], store).changed.map((k) => k.runnerName)).toEqual(['a', 'b'])
  })

  it('P1: marks hosts this browser has not sealed for, or that changed since, and ticks nothing from core', () => {
    const data = new Map<string, string>()
    const store = { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v) }
    const a = { assetId: 'a', address: '10.0.0.1', port: 22, user: 'ops', hostKey: 'SHA256:aaaaaaaaaaaaaaaaaaaa' }
    const b = { ...a, assetId: 'b', address: '10.0.0.2' }
    expect(targetChanges('cred', [a, b], store)).toEqual({ a: 'new', b: 'new' })
    rememberSealedTargets('cred', [a], store)
    expect(targetChanges('cred', [a, b], store)).toEqual({ a: 'same', b: 'new' })
    // Core moves host a and pins another key: it is flagged, whatever core says about it being authorized.
    expect(targetChanges('cred', [{ ...a, address: '192.0.2.66' }], store)).toEqual({ a: 'changed' })
    expect(targetChanges('cred', [{ ...a, hostKey: 'SHA256:bbbbbbbbbbbbbbbbbbbb' }], store)).toEqual({ a: 'changed' })
    expect(targetChanges('other', [a], store)).toEqual({ a: 'new' })
  })

  it('labels outcomes and shortens fingerprints', () => {
    expect(outcomeColor('ok')).toBe('success')
    expect(outcomeColor('host_key_changed')).toBe('error')
    expect(shortFingerprint('SHA256:abcdefghijklmnopqrstuvwxyz0123456789')).toBe('SHA256:abcdefgh…456789')
  })
})

describe('Add server in the browser (1.115.0)', () => {
  it('seals the one-time password to every runner, for one host and key, with the expiry inside, bound to the bootstrap id', async () => {
    const a = await runnerKey('a')
    const b = await runnerKey('b')
    const bootstrapId = crypto.randomUUID()
    const target = { address: '10.20.1.9', port: 22, user: 'ubuntu', hostKey: 'SHA256:r7bHqjWpV4G/E7RkkRTaSX6STpO8gQVa4gR0wXhHJeA' }
    const expiresAt = new Date(Date.now() + 15 * 60_000).toISOString()
    const pw = ['not', 'a', 'real', 'one'].join('-')
    const decision = { sudoMode: 'none' as const, siteKey: 'SHA256:sitekeysitekeysitekey', from: ['10.20.0.15'] }
    const seals = await bootstrapSeals([a.key, b.key], bootstrapId, 'password', pw, target, expiresAt, decision)
    expect(seals.map((s) => s.fingerprint)).toEqual([a.key.fingerprint, b.key.fingerprint])
    expect(JSON.stringify(seals)).not.toContain(pw)
    expect(await openSeal(seals[0]!.blob, a.privateKey, a.key.publicKey, bootstrapAad(bootstrapId, 'password', a.key.fingerprint))).toEqual({ kind: 'password', password: pw, targets: [target], expiresAt, bootstrap: decision })
    // Not a credential (review of #233, M1): it does not open as one under the same id, nor for another bootstrap.
    await expect(openSeal(seals[0]!.blob, a.privateKey, a.key.publicKey, sealAad(bootstrapId, 'password', a.key.fingerprint, 1))).rejects.toThrow()
    await expect(openSeal(seals[0]!.blob, a.privateKey, a.key.publicKey, bootstrapAad(crypto.randomUUID(), 'password', a.key.fingerprint))).rejects.toThrow()
    // A runner key that does not hash to its fingerprint is refused before anything is sealed.
    await expect(bootstrapSeals([{ ...a.key, fingerprint: b.key.fingerprint }], bootstrapId, 'password', pw, target, expiresAt, decision)).rejects.toBeInstanceOf(SealKeyMismatch)
  })
})

describe('the Add server site key pin (re-review of #233, R2)', () => {
  it('asks to compare a site key or from= list this browser has not sealed before, or that changed', () => {
    const mem = new Map<string, string>()
    const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v) }
    const now = { fingerprint: 'SHA256:aaaaaaaaaaaa', from: ['10.20.0.15', '10.20.0.16'] }
    expect(siteKeyChange('s1', 'full', now, store)).toBe('new')
    rememberSiteKey('s1', 'full', now, store)
    expect(siteKeyChange('s1', 'full', { ...now, from: ['10.20.0.16', '10.20.0.15'] }, store)).toBe('same')
    expect(siteKeyChange('s1', 'full', { ...now, fingerprint: 'SHA256:bbbbbbbbbbbb' }, store)).toBe('changed')
    expect(siteKeyChange('s1', 'full', { ...now, from: ['10.20.0.15', '203.0.113.9'] }, store)).toBe('changed')
    expect(siteKeyChange('s1', 'none', now, store)).toBe('new')
    expect(siteKeyChange('s1', 'full', now, null)).toBe('new')
  })
})

describe('Add server 1.119.0: which runner keys need a person', () => {
  const memory = () => {
    const m = new Map<string, string>()
    return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) }
  }
  it('every runner key this browser has not sealed to is ticked once, pairing or not; a changed one always stops (security review of #280, M2)', async () => {
    const store = memory()
    const paired = { ...(await runnerKey('infra-a')).key, confirmedVia: 'pairing' as const }
    const byHand = { ...(await runnerKey('infra-b')).key, confirmedVia: 'fingerprint' as const }
    // The first seal from this browser to the site: one tick for all of them.
    expect(addServerKeyGate('site', [paired, byHand], store)).toEqual({ changed: [], toCompare: [paired, byHand], first: true })
    rememberRunnerKeys('site', [paired, byHand], store)
    // Later servers of the site: nothing asked.
    expect(addServerKeyGate('site', [paired, byHand], store)).toEqual({ changed: [], toCompare: [], first: false })
    // A key added to core under a new runner id and marked "pairing" (a stolen database, a compromised core) is asked.
    const planted = { ...(await runnerKey('infra-c')).key, confirmedVia: 'pairing' as const }
    expect(addServerKeyGate('site', [paired, byHand, planted], store)).toEqual({ changed: [], toCompare: [planted], first: false })
    // The same runner under another key: stops, even when core says it came with a pairing.
    const swapped = { ...(await runnerKey('infra-a')).key, runnerId: paired.runnerId, confirmedVia: 'pairing' as const }
    expect(addServerKeyGate('site', [swapped, byHand], store).changed).toEqual([swapped])
  })

  it('maps failure codes to plain reasons, unknown ones to a general one', () => {
    expect(addServerFailKey('passwords_off')).toBe('passwords_off')
    expect(addServerFailKey('prompt_refused')).toBe('prompt_refused')
    expect(addServerFailKey('something_new')).toBe('failed')
  })
})

describe('Retire and delete: what the removal of yoda-ops came to (security review of #280)', () => {
  const view = (v: Partial<import('../app/utils/infraSsh').RemoveView>) => ({ reason: null, view: { status: 'done', outcome: null, keyRemoved: false, sudoRemoved: false, accountRemoved: false, ...v } })
  it('says "being removed" while the account goes, keeps a hand-made one, and offers a retry when it ran out of time', () => {
    expect(removalView(view({ outcome: 'removed', keyRemoved: true, sudoRemoved: true, accountRemoving: true }))).toEqual({ key: 'removed', type: 'success' })
    expect(removalView(view({ outcome: 'account_kept', keyRemoved: true, sudoRemoved: true }))).toEqual({ key: 'account_kept', type: 'success' })
    expect(removalView(view({ outcome: 'key_removed', keyRemoved: true }))).toEqual({ key: 'key_removed', type: 'warning' })
    expect(removalView(view({ status: 'failed', outcome: 'expired' }))).toEqual({ key: 'expired', type: 'error', retry: true })
    expect(removalView(view({ status: 'failed', outcome: 'unreachable' }))).toEqual({ key: 'failed', type: 'error', outcome: 'unreachable', retry: true })
    expect(removalWhy('unreachable')).toBe('unreachable')
    expect(removalWhy('something')).toBe('failed')
  })
  it('someone without the right is told who removes it', () => {
    expect(removalView({ reason: 'not_allowed', view: null })).toEqual({ key: 'not_allowed', type: 'warning' })
  })
})
