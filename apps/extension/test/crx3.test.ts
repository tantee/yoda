import { spawnSync } from 'node:child_process'
import { createHash, createPublicKey, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { strToU8, zipSync } from 'fflate'
import { afterAll, describe, expect, it } from 'vitest'
import { extensionIdFromPublicKey, OFFICIAL_EXTENSION_ID } from '@yoda/shared'
import { idOfPublicKey, packCrx3, publicKeyB64, verifyCrx3 } from '../scripts/crx3'

const root = fileURLToPath(new URL('..', import.meta.url))
const tsx = join(root, 'node_modules/.bin/tsx')
const cli = join(root, 'scripts/crx3.ts')

// A throwaway key, made here and never written to the repository (only to a 0700 temp directory for the CLI).
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
const spki = new Uint8Array(createPublicKey(privateKey).export({ type: 'spki', format: 'der' }))
const zip = zipSync({ 'manifest.json': strToU8('{"manifest_version":3,"name":"t","version":"1.2.0.1000"}'), 'sw.js': strToU8('const a=1') })

const tmp = mkdtempSync(join(tmpdir(), 'crx3-'))
afterAll(() => rmSync(tmp, { recursive: true, force: true }))

const run = (...args: string[]) => spawnSync(tsx, [cli, ...args], { encoding: 'utf8' })

describe('CRX3 packer and verifier', () => {
  it('pack then verify round-trips the zip and gives extensionIdFromPublicKey(spki)', async () => {
    const crx = packCrx3(zip, pem)
    expect(Buffer.from(crx.subarray(0, 4)).toString('latin1')).toBe('Cr24')
    expect(Buffer.from(crx).readUInt32LE(4)).toBe(3)
    const headerLen = Buffer.from(crx).readUInt32LE(8)
    expect(Buffer.from(crx.subarray(12 + headerLen))).toEqual(Buffer.from(zip))
    const got = verifyCrx3(crx)
    const id = await extensionIdFromPublicKey(spki)
    expect(got.id).toBe(id)
    expect(Buffer.from(got.publicKey)).toEqual(Buffer.from(spki))
    expect(Buffer.from(got.zip)).toEqual(Buffer.from(zip))
    expect(idOfPublicKey(spki)).toBe(id)
  })

  it('publicKeyB64 gives the manifest key format of keys/yoda-reporter.pub', async () => {
    expect(publicKeyB64(pem)).toBe(Buffer.from(spki).toString('base64'))
    // The committed key and the official ID agree (the release checks the CRX against it).
    const committed = readFileSync(join(root, '../../keys/yoda-reporter.pub'), 'utf8').trim()
    expect(idOfPublicKey(Buffer.from(committed, 'base64'))).toBe(OFFICIAL_EXTENSION_ID)
  })

  it('a flipped byte in the zip fails verification', () => {
    const crx = packCrx3(zip, pem)
    const bad = new Uint8Array(crx)
    bad[bad.length - 5]! ^= 0x01
    expect(() => verifyCrx3(bad)).toThrow(/signature/)
  })

  it('a bad magic, version, or ID fails verification', () => {
    const crx = packCrx3(zip, pem)
    const magic = new Uint8Array(crx)
    magic[0] = 0x58
    expect(() => verifyCrx3(magic)).toThrow(/Cr24/)
    const version = new Uint8Array(crx)
    version[4] = 2
    expect(() => verifyCrx3(version)).toThrow(/version/)
    // A header whose crx_id names another key: the signature covers it, so it fails either way.
    const headerLen = Buffer.from(crx).readUInt32LE(8)
    const header = Buffer.from(crx.subarray(12, 12 + headerLen))
    const at = header.lastIndexOf(Buffer.from(idBytes(crx)))
    expect(at).toBeGreaterThan(0)
    const id = new Uint8Array(crx)
    id[12 + at]! ^= 0x01
    expect(() => verifyCrx3(id)).toThrow(/ID|signature/)
    expect(() => verifyCrx3(new Uint8Array(8))).toThrow()
  })

  it('the packer refuses an encrypted or non-RSA key with a clear message', () => {
    const encrypted = privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'throwaway' }).toString()
    expect(() => packCrx3(zip, encrypted)).toThrow(/encrypted/)
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    expect(() => packCrx3(zip, ec)).toThrow(/not an RSA key/)
    expect(() => packCrx3(zip, 'not a key')).toThrow(/private key/)
  })

  it('the CLI packs, prints the IDs and verifies; --expect-id mismatch exits 1', async () => {
    const dir = join(tmp, 'cli')
    spawnSync('mkdir', ['-m', '700', dir])
    const key = join(dir, 'key.pem')
    writeFileSync(key, pem, { mode: 0o600 })
    writeFileSync(join(dir, 'in.zip'), zip)
    const id = await extensionIdFromPublicKey(spki)

    const pub = run('pubkey', key)
    expect(pub.status, pub.stderr).toBe(0)
    expect(pub.stdout.trim()).toBe(Buffer.from(spki).toString('base64'))
    writeFileSync(join(dir, 'key.pub'), `${pub.stdout.trim()}\n`)
    expect(run('id', join(dir, 'key.pub')).stdout.trim()).toBe(id)
    expect(run('official-id').stdout.trim()).toBe(OFFICIAL_EXTENSION_ID)

    const pack = run('pack', join(dir, 'in.zip'), key, join(dir, 'out.crx'))
    expect(pack.status, pack.stderr).toBe(0)
    expect(pack.stdout).toContain(id)
    // The CLI never prints the key.
    expect(pack.stdout + pack.stderr).not.toContain('PRIVATE')

    const ok = run('verify', join(dir, 'out.crx'), '--expect-id', id)
    expect(ok.status, ok.stderr).toBe(0)
    expect(ok.stdout).toContain(`crx3: ${join(dir, 'out.crx')} verified, ID ${id}`)
    const other = 'a'.repeat(32)
    const bad = run('verify', join(dir, 'out.crx'), '--expect-id', other)
    expect(bad.status).toBe(1)
    expect(bad.stderr).toContain(`has ID ${id}, expected ${other}`)
    expect(run('verify', join(dir, 'in.zip')).status).toBe(1)
    expect(run('nonsense').status).toBe(2)
  }, 30_000) // It runs the CLI several times: about 3 s here, over 5 s on a busy CI runner.
})

/** The 16-byte crx_id in a CRX made by packCrx3 (the first 16 bytes of SHA-256 over the key). */
function idBytes(crx: Uint8Array): Uint8Array {
  const id = verifyCrx3(crx).id
  return Uint8Array.from({ length: 16 }, (_, i) => ((id.charCodeAt(2 * i) - 97) << 4) | (id.charCodeAt(2 * i + 1) - 97))
}

describe('CRX3 verifier against other producers', () => {
  it('verifies a CRX that Chrome itself packed (--pack-extension), so the format is not only our own round trip', () => {
    // test/fixtures/chrome-packed.crx: a two-file test extension packed by Chrome with a throwaway key (deleted).
    const crx = new Uint8Array(readFileSync(new URL('./fixtures/chrome-packed.crx', import.meta.url)))
    const r = verifyCrx3(crx)
    expect(r.id).toBe(idOfPublicKey(r.publicKey))
    expect(r.id).toMatch(/^[a-p]{32}$/)
    expect(new TextDecoder().decode(r.zip.subarray(0, 2))).toBe('PK')
  })

  it('refuses another key type in the RSA proof slot, even with a valid signature', () => {
    // Encoded independently of the packer (protobuf length-delimited fields), so a shared encoder bug cannot hide.
    const varint = (n: number) => {
      const out: number[] = []
      while (n > 127) {
        out.push((n & 127) | 128)
        n = Math.floor(n / 128)
      }
      out.push(n)
      return Buffer.from(out)
    }
    const field = (num: number, b: Uint8Array) => Buffer.concat([varint(num * 8 + 2), varint(b.length), b])
    const ec = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const ecSpki = new Uint8Array(createPublicKey(ec.privateKey).export({ type: 'spki', format: 'der' }))
    const signedData = field(1, createHash('sha256').update(ecSpki).digest().subarray(0, 16))
    const len = Buffer.alloc(4)
    len.writeUInt32LE(signedData.length)
    const payload = Buffer.concat([Buffer.from('CRX3 SignedData\x00', 'latin1'), len, signedData, zip])
    const proof = Buffer.concat([field(1, ecSpki), field(2, sign('sha256', payload, ec.privateKey))])
    const header = Buffer.concat([field(2, proof), field(10000, signedData)])
    const head = Buffer.alloc(12)
    head.write('Cr24', 0, 'latin1')
    head.writeUInt32LE(3, 4)
    head.writeUInt32LE(header.length, 8)
    expect(() => verifyCrx3(new Uint8Array(Buffer.concat([head, header, zip])))).toThrow(/not RSA of at least 2048 bits/)
  })
})
