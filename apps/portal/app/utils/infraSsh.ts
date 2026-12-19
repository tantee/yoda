import {
  inspectPrivateKey,
  loginKeyProblem,
  parsePublicKeyLine,
  publicKeyFingerprint,
  sealAad,
  sealTo,
  type CredentialKind,
  type SealedValue,
  type SealInput,
  type SealKey,
  type SshJobView,
} from '@yoda/shared'

/**
 * Server operations over SSH in the browser (1.101.0): the import dialog seals a value here, to every confirmed runner
 * key of the site, before anything is sent; core only ever sees the sealed copies. Nothing here keeps the value.
 */

/** Why a pasted private key cannot be imported (an i18n key under `infra.vault.import.problem`), or null. */
export async function privateKeyProblem(text: string): Promise<{ problem: string | null; publicKey: string | null; fingerprint: string | null }> {
  const info = inspectPrivateKey(text)
  if (info.format === 'unknown') return { problem: 'notKey', publicKey: null, fingerprint: null }
  if (info.format === 'pem') return { problem: 'pem', publicKey: null, fingerprint: null }
  if (info.encrypted) return { problem: 'encrypted', publicKey: null, fingerprint: null }
  const parsed = info.publicKey ? parsePublicKeyLine(info.publicKey) : null
  if (!parsed) return { problem: 'notKey', publicKey: null, fingerprint: null }
  const weak = loginKeyProblem(parsed)
  if (weak) return { problem: weak === 'rsa_too_short' ? 'rsaShort' : 'keyType', publicKey: null, fingerprint: null }
  return { problem: null, publicKey: info.publicKey, fingerprint: await publicKeyFingerprint(parsed) }
}

/** Seals one value to every key: one sealed copy per confirmed runner key, bound to the credential id and kind. */
export async function sealForSite(keys: readonly SealKey[], credentialId: string, value: SealedValue): Promise<SealInput[]> {
  return Promise.all(keys.map(async (k) => ({ fingerprint: k.fingerprint, blob: await sealTo(k.publicKey, value, sealAad(credentialId, value.kind, k.fingerprint)) })))
}

export const CREDENTIAL_ICONS: Record<CredentialKind, string> = { ssh_key: 'mdi-key-variant', password: 'mdi-form-textbox-password', sudo: 'mdi-shield-key-outline' }

/** A job is over: nothing more to poll. */
export const jobDone = (j: Pick<SshJobView, 'status'>) => j.status === 'done' || j.status === 'failed' || j.status === 'cancelled'

/** Host outcomes that are good, need a look, or stop the host. */
export function outcomeColor(outcome: string | null): string {
  if (outcome === 'ok') return 'success'
  if (outcome === 'partial' || outcome === 'skipped' || outcome === null) return 'warning'
  return 'error'
}

/** `SHA256:abc…xyz` for a narrow column, the whole fingerprint in the title. */
export function shortFingerprint(fp: string | null | undefined): string {
  if (!fp) return ''
  return fp.length > 24 ? `${fp.slice(0, 15)}…${fp.slice(-6)}` : fp
}
