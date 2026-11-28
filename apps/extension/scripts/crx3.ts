// The CRX3 packer and verifier (plan decision 9, threat T12): node:crypto and a hand-encoded protobuf for the two
// messages, instead of a dependency in the release signing step. A CRX3 file is
//   "Cr24" | u32le 3 | u32le header length | CrxFileHeader | the zip
//   CrxFileHeader { repeated AsymmetricKeyProof sha256_with_rsa = 2; bytes signed_header_data = 10000; }
//   AsymmetricKeyProof { bytes public_key = 1; bytes signature = 2; }   SignedData { bytes crx_id = 1; }
// signed with RSA PKCS#1 v1.5 SHA-256 over "CRX3 SignedData\x00" | u32le(len(signed_header_data)) |
// signed_header_data | the zip. crx_id is the first 16 bytes of SHA-256 over the SPKI DER, the extension ID.
//
//   tsx scripts/crx3.ts pack <zip> <key.pem> <out.crx>      sign a zip (prints the ID, never the key)
//   tsx scripts/crx3.ts verify <crx> [--expect-id <id>]     check the magic, version, signatures and ID
//   tsx scripts/crx3.ts pubkey <key.pem>                    the manifest `key` (keys/yoda-reporter.pub format)
//   tsx scripts/crx3.ts id <public key file>                the ID of a base64 SPKI (keys/yoda-reporter.pub)
//   tsx scripts/crx3.ts official-id                         OFFICIAL_EXTENSION_ID (exit 1 when there is none)
// Exits 1 on a failed check, 2 on bad usage.
import { createHash, createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { OFFICIAL_EXTENSION_ID } from '@yoda/shared'

const MAGIC = 'Cr24'
const SIGNED_DATA_PREFIX = Buffer.from('CRX3 SignedData\x00', 'latin1')

// --- protobuf, the subset CRX3 needs -------------------------------------------------------------------------------

function varint(n: number): Buffer {
  const out: number[] = []
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80)
    n = Math.floor(n / 128)
  }
  out.push(n)
  return Buffer.from(out)
}

/** A length-delimited field (wire type 2). */
const field = (num: number, bytes: Uint8Array) => Buffer.concat([varint(num * 8 + 2), varint(bytes.length), bytes])

/** The length-delimited fields of a message, by number; other wire types are skipped. */
function fields(buf: Uint8Array): Map<number, Uint8Array[]> {
  const out = new Map<number, Uint8Array[]>()
  let i = 0
  const read = (): number => {
    let n = 0
    let mul = 1
    for (;;) {
      if (i >= buf.length || mul > 2 ** 49) throw new Error('crx3: malformed header (varint)')
      const b = buf[i++]!
      n += (b & 0x7f) * mul
      if (!(b & 0x80)) return n
      mul *= 128
    }
  }
  while (i < buf.length) {
    const tag = read()
    const num = Math.floor(tag / 8)
    switch (tag % 8) {
      case 0: read(); break
      case 1: i += 8; break
      case 5: i += 4; break
      case 2: {
        const len = read()
        if (i + len > buf.length) throw new Error('crx3: malformed header (length)')
        out.set(num, [...(out.get(num) ?? []), buf.subarray(i, i + len)])
        i += len
        break
      }
      default: throw new Error(`crx3: malformed header (wire type ${tag % 8})`)
    }
    if (i > buf.length) throw new Error('crx3: malformed header (truncated)')
  }
  return out
}

// --- keys and IDs --------------------------------------------------------------------------------------------------

/** Chrome's extension ID of a public key: the first 16 bytes of SHA-256 over the SPKI DER, nibbles as a–p. */
export function idOfPublicKey(spkiDer: Uint8Array): string {
  return idOfCrxId(createHash('sha256').update(spkiDer).digest().subarray(0, 16))
}
const idOfCrxId = (crxId: Uint8Array) => [...crxId].map((b) => String.fromCharCode(97 + (b >> 4), 97 + (b & 0x0f))).join('')

function rsaKey(privateKeyPem: string): KeyObject {
  // PKCS#8 "ENCRYPTED PRIVATE KEY", or a traditional PEM with "Proc-Type: 4,ENCRYPTED".
  if (/ENCRYPTED/.test(privateKeyPem)) {
    throw new Error('crx3: the key is encrypted (password protected): give the plain PEM (an unencrypted RSA private key)')
  }
  let key: KeyObject
  try {
    key = createPrivateKey(privateKeyPem)
  } catch {
    throw new Error('crx3: not a PEM private key')
  }
  if (key.asymmetricKeyType !== 'rsa') throw new Error(`crx3: not an RSA key (${key.asymmetricKeyType ?? 'unknown'}): CRX signing here uses RSA 2048 or more`)
  const bits = key.asymmetricKeyDetails?.modulusLength ?? 0
  if (bits < 2048) throw new Error(`crx3: the RSA key has ${bits} bits; use 2048 or more`)
  return key
}

const spkiOf = (key: KeyObject) => new Uint8Array(createPublicKey(key).export({ type: 'spki', format: 'der' }))

/** The manifest `key` of a private key: base64 SPKI DER, the format of keys/yoda-reporter.pub. */
export function publicKeyB64(privateKeyPem: string): string {
  return Buffer.from(spkiOf(rsaKey(privateKeyPem))).toString('base64')
}

const signedPayload = (signedHeaderData: Uint8Array, zip: Uint8Array) => {
  const len = Buffer.alloc(4)
  len.writeUInt32LE(signedHeaderData.length)
  return Buffer.concat([SIGNED_DATA_PREFIX, len, signedHeaderData, zip])
}

// --- pack and verify -----------------------------------------------------------------------------------------------

export function packCrx3(zip: Uint8Array, privateKeyPem: string): Uint8Array {
  const key = rsaKey(privateKeyPem)
  const spki = spkiOf(key)
  const crxId = createHash('sha256').update(spki).digest().subarray(0, 16)
  const signedHeaderData = field(1, crxId)
  const signature = sign('sha256', signedPayload(signedHeaderData, zip), key)
  const header = Buffer.concat([field(2, Buffer.concat([field(1, spki), field(2, signature)])), field(10000, signedHeaderData)])
  const head = Buffer.alloc(12)
  head.write(MAGIC, 0, 'latin1')
  head.writeUInt32LE(3, 4)
  head.writeUInt32LE(header.length, 8)
  return new Uint8Array(Buffer.concat([head, header, zip]))
}

/** The ID, public key and zip of a CRX3 whose every RSA proof verifies and whose crx_id is one of its keys. */
export function verifyCrx3(crx: Uint8Array): { id: string; publicKey: Uint8Array; zip: Uint8Array } {
  const buf = Buffer.from(crx.buffer, crx.byteOffset, crx.byteLength)
  if (buf.length < 12 || buf.subarray(0, 4).toString('latin1') !== MAGIC) throw new Error('crx3: not a CRX (no Cr24 magic)')
  const version = buf.readUInt32LE(4)
  if (version !== 3) throw new Error(`crx3: CRX version ${version}, not 3`)
  const headerLen = buf.readUInt32LE(8)
  if (12 + headerLen > buf.length) throw new Error('crx3: the header runs past the end of the file')
  const header = fields(buf.subarray(12, 12 + headerLen))
  const zip = buf.subarray(12 + headerLen)
  if (header.has(3)) throw new Error('crx3: ECDSA proofs are not supported here')
  const signedHeaderData = header.get(10000)
  if (signedHeaderData?.length !== 1) throw new Error('crx3: no signed header data')
  const crxId = fields(signedHeaderData[0]!).get(1)
  if (crxId?.length !== 1 || crxId[0]!.length !== 16) throw new Error('crx3: no 16-byte crx_id in the signed header data')
  const id = idOfCrxId(crxId[0]!)
  const proofs = header.get(2) ?? []
  if (!proofs.length) throw new Error('crx3: no RSA proof')
  const payload = signedPayload(signedHeaderData[0]!, zip)
  let publicKey: Uint8Array | null = null
  for (const proof of proofs) {
    const p = fields(proof)
    const spki = p.get(1)?.[0]
    const signature = p.get(2)?.[0]
    if (!spki || !signature) throw new Error('crx3: an RSA proof without a key or a signature')
    let ok = false
    try {
      const key = createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' })
      // The sha256_with_rsa slot holds RSA keys only, and no weak ones (another key type here is a forgery attempt).
      if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new Error('crx3: the proof key is not RSA of at least 2048 bits')
      ok = verify('sha256', payload, key, signature)
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('crx3:')) throw e
      ok = false
    }
    if (!ok) throw new Error('crx3: a signature does not verify (the file was changed, or signed with another key)')
    if (idOfPublicKey(spki) === id) publicKey = new Uint8Array(spki)
  }
  if (!publicKey) throw new Error(`crx3: no proof's key gives the declared ID ${id}`)
  return { id, publicKey, zip: new Uint8Array(zip) }
}

// --- CLI -----------------------------------------------------------------------------------------------------------

function main(argv: string[]): number {
  const [cmd, ...args] = argv
  const usage = () => {
    console.error('usage: crx3.ts pack <zip> <key.pem> <out.crx> | verify <crx> [--expect-id <id>] | pubkey <key.pem> | id <public key file> | official-id')
    return 2
  }
  try {
    switch (cmd) {
      case 'pack': {
        if (args.length !== 3) return usage()
        const [zipPath, keyPath, out] = args as [string, string, string]
        const crx = packCrx3(readFileSync(zipPath), readFileSync(keyPath, 'utf8'))
        writeFileSync(out, crx)
        console.log(`crx3: ${out} packed, ID ${verifyCrx3(crx).id}`)
        return 0
      }
      case 'verify': {
        const expect = args[1] === '--expect-id' ? args[2] : undefined
        if (!(args.length === 1 || (args.length === 3 && expect))) return usage()
        const { id } = verifyCrx3(readFileSync(args[0]!))
        if (expect && id !== expect) {
          console.error(`crx3: ${args[0]} has ID ${id}, expected ${expect}`)
          return 1
        }
        console.log(`crx3: ${args[0]} verified, ID ${id}`)
        return 0
      }
      case 'pubkey':
        if (args.length !== 1) return usage()
        console.log(publicKeyB64(readFileSync(args[0]!, 'utf8')))
        return 0
      case 'id':
        if (args.length !== 1) return usage()
        console.log(idOfPublicKey(Buffer.from(readFileSync(args[0]!, 'utf8').trim(), 'base64')))
        return 0
      case 'official-id':
        if (args.length || !OFFICIAL_EXTENSION_ID) {
          if (!OFFICIAL_EXTENSION_ID) console.error('crx3: OFFICIAL_EXTENSION_ID is null (no keys/yoda-reporter.pub)')
          return args.length ? usage() : 1
        }
        console.log(OFFICIAL_EXTENSION_ID)
        return 0
      default:
        return usage()
    }
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e))
    return 1
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exit(main(process.argv.slice(2)))
