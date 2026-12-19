import {
  inspectPrivateKey,
  loginKeyProblem,
  parsePublicKeyLine,
  publicKeyFingerprint,
  runnerKeyFingerprint,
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

/** A runner key whose fingerprint is not the hash of its public key: core (or its database) paired them wrongly. */
export class SealKeyMismatch extends Error {
  constructor(readonly runnerName: string) {
    super('seal_key_mismatch')
  }
}

/** The keys whose fingerprint really is the hash of their public key; throws `SealKeyMismatch` on the first that is not. */
export async function checkSealKeys(keys: readonly SealKey[]): Promise<void> {
  for (const k of keys) {
    if ((await runnerKeyFingerprint(k.publicKey)) !== k.fingerprint) throw new SealKeyMismatch(k.runnerName)
  }
}

/**
 * Seals one value to every key: one sealed copy per confirmed runner key, bound to the credential id, kind and value
 * generation. Each key's fingerprint is recomputed here first (security review of #205, M1): a key that does not hash
 * to the fingerprint the admin confirmed is refused before anything is sealed.
 */
export async function sealForSite(keys: readonly SealKey[], credentialId: string, value: SealedValue, generation = 1): Promise<SealInput[]> {
  await checkSealKeys(keys)
  return Promise.all(keys.map(async (k) => ({ fingerprint: k.fingerprint, blob: await sealTo(k.publicKey, value, sealAad(credentialId, value.kind, k.fingerprint, generation)) })))
}

const PIN_KEY = 'yoda.infra.runnerKeys'
type PinStore = Pick<Storage, 'getItem' | 'setItem'>
const pinStore = (): PinStore | null => (typeof localStorage === 'undefined' ? null : localStorage)

/**
 * The runner fingerprints this browser has sealed to for a site before (public data only). Returns the keys that are
 * new or changed since then, so the dialog can warn, and remembers the current set once the person goes ahead.
 */
export function runnerKeyChanges(siteId: string, keys: readonly SealKey[], store: PinStore | null = pinStore()): { known: boolean; changed: SealKey[] } {
  // A first seal from this browser (or one without storage) compares nothing: every key is new and must be checked
  // against the runner's log before sealing (re-review N7).
  if (!store) return { known: false, changed: [...keys] }
  let all: Record<string, Record<string, string>> = {}
  try {
    all = JSON.parse(store.getItem(PIN_KEY) ?? '{}') as Record<string, Record<string, string>>
  } catch {
    all = {}
  }
  const seen = all[siteId]
  if (!seen) return { known: false, changed: [...keys] }
  return { known: true, changed: keys.filter((k) => seen[k.runnerId] !== k.fingerprint) }
}

export function rememberRunnerKeys(siteId: string, keys: readonly SealKey[], store: PinStore | null = pinStore()): void {
  if (!store) return
  let all: Record<string, Record<string, string>> = {}
  try {
    all = JSON.parse(store.getItem(PIN_KEY) ?? '{}') as Record<string, Record<string, string>>
  } catch {
    all = {}
  }
  all[siteId] = Object.fromEntries(keys.map((k) => [k.runnerId, k.fingerprint]))
  store.setItem(PIN_KEY, JSON.stringify(all))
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
