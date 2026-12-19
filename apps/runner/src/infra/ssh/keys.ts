import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { b64uDecode, b64uEncode, runnerKeyFingerprint, type WebKey } from '@yoda/shared'

/**
 * This infra runner's own X25519 key pair (docs/design/2026-12-19-infra-ssh-operations.md §4.2): made here on first
 * start, the private half kept in a 0600 file and never sent anywhere. Core gets the public half; an admin confirms
 * its fingerprint. Credentials are sealed to it.
 */
export type RunnerKey = { privateKey: WebKey; publicKey: string; fingerprint: string }

type KeyFile = { version: 1; publicKey: string; privateKey: string }

export async function loadOrCreateRunnerKey(path: string): Promise<{ key: RunnerKey; created: boolean }> {
  if (existsSync(path)) {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as KeyFile
    if (raw.version !== 1 || typeof raw.publicKey !== 'string' || typeof raw.privateKey !== 'string') throw new Error(`${path} is not a Yoda runner key file`)
    const privateKey = await crypto.subtle.importKey('pkcs8', b64uDecode(raw.privateKey) as Uint8Array<ArrayBuffer>, { name: 'X25519' }, false, ['deriveBits'])
    return { key: { privateKey, publicKey: raw.publicKey, fingerprint: await runnerKeyFingerprint(raw.publicKey) }, created: false }
  }
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as unknown as { publicKey: WebKey; privateKey: WebKey }
  const publicKey = b64uEncode(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)))
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey))
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify({ version: 1, publicKey, privateKey: b64uEncode(pkcs8) } satisfies KeyFile), { mode: 0o600, flag: 'wx' })
  chmodSync(tmp, 0o600)
  renameSync(tmp, path)
  pkcs8.fill(0)
  const privateKey = await crypto.subtle.importKey('pkcs8', b64uDecode(JSON.parse(readFileSync(path, 'utf8')).privateKey) as Uint8Array<ArrayBuffer>, { name: 'X25519' }, false, ['deriveBits'])
  return { key: { privateKey, publicKey, fingerprint: await runnerKeyFingerprint(publicKey) }, created: true }
}
