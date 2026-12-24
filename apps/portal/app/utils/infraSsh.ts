import {
  bootstrapAad,
  inspectPrivateKey,
  loginKeyProblem,
  parsePublicKeyLine,
  publicKeyFingerprint,
  runnerKeyFingerprint,
  sealAad,
  sealTo,
  type BootstrapDecision,
  type CredentialKind,
  type CredentialTarget,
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

const TARGETS_KEY = 'yoda.infra.sealedTargets'
type SealedTargetRecord = { assetId: string; address: string; port: number; user: string; hostKey: string }

/**
 * Re-review 2 of #205, P1: the hosts offered for a password come from core, so this browser remembers what it last
 * sealed for each credential. A ticked host that is new to this browser, or whose address, port, user or host key
 * fingerprint differs from what it sealed before, needs the person to compare it with the server first.
 */
export function targetChanges(
  credentialId: string,
  candidates: readonly Pick<CredentialTarget, 'assetId' | 'address' | 'port' | 'user' | 'hostKey'>[],
  store: PinStore | null = pinStore(),
): Record<string, 'same' | 'changed' | 'new'> {
  let before: SealedTargetRecord[] = []
  try {
    before = (JSON.parse(store?.getItem(TARGETS_KEY) ?? '{}') as Record<string, SealedTargetRecord[]>)[credentialId] ?? []
  } catch {
    before = []
  }
  const out: Record<string, 'same' | 'changed' | 'new'> = {}
  for (const c of candidates) {
    const prev = before.find((b) => b.assetId === c.assetId)
    if (!prev) out[c.assetId] = 'new'
    else out[c.assetId] = prev.address.toLowerCase() === c.address.toLowerCase() && prev.port === c.port && prev.user === c.user && prev.hostKey === c.hostKey ? 'same' : 'changed'
  }
  return out
}

export function rememberSealedTargets(credentialId: string, targets: readonly SealedTargetRecord[], store: PinStore | null = pinStore()): void {
  if (!store) return
  let all: Record<string, SealedTargetRecord[]> = {}
  try {
    all = JSON.parse(store.getItem(TARGETS_KEY) ?? '{}') as Record<string, SealedTargetRecord[]>
  } catch {
    all = {}
  }
  all[credentialId] = targets.map(({ assetId, address, port, user, hostKey }) => ({ assetId, address, port, user, hostKey }))
  store.setItem(TARGETS_KEY, JSON.stringify(all))
}

const SITE_KEY_PIN = 'yoda.infra.addServerKeys'
type SiteKeyRecord = { fingerprint: string; from: string[] }
const sameFrom = (a: readonly string[], b: readonly string[]) => a.length === b.length && [...a].sort().join(',') === [...b].sort().join(',')

/**
 * Re-review of #233, R2: the site key and the `from=` list Add server seals come from core. The runner installs only a
 * key it made itself; this browser also remembers, per site and sudo mode, the fingerprint and `from=` list it sealed
 * before. `new` (never sealed here) or `changed` needs the person to compare them (the runner logs the fingerprint of
 * each key it makes; `from=` is the site's runner addresses) before sealing.
 */
export function siteKeyChange(siteId: string, mode: string, now: SiteKeyRecord, store: PinStore | null = pinStore()): 'same' | 'changed' | 'new' {
  let prev: SiteKeyRecord | undefined
  try {
    prev = (JSON.parse(store?.getItem(SITE_KEY_PIN) ?? '{}') as Record<string, SiteKeyRecord>)[`${siteId}/${mode}`]
  } catch {
    prev = undefined
  }
  if (!prev) return 'new'
  return prev.fingerprint === now.fingerprint && sameFrom(prev.from, now.from) ? 'same' : 'changed'
}

export function rememberSiteKey(siteId: string, mode: string, now: SiteKeyRecord, store: PinStore | null = pinStore()): void {
  if (!store) return
  let all: Record<string, SiteKeyRecord> = {}
  try {
    all = JSON.parse(store.getItem(SITE_KEY_PIN) ?? '{}') as Record<string, SiteKeyRecord>
  } catch {
    all = {}
  }
  all[`${siteId}/${mode}`] = { fingerprint: now.fingerprint, from: [...now.from] }
  store.setItem(SITE_KEY_PIN, JSON.stringify(all))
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

/**
 * Add server (1.115.0): an existing account's password, sealed here to every confirmed runner key of the site, for one
 * host only (its address, port, the account and the host key the person just trusted) and with an expiry inside the
 * seal. Sealed under the bootstrap's own AAD (review of #233, M1: it never opens as a vault credential, and opens for
 * this one bootstrap only), with what the person chose here (M2: sudo mode, the site key's fingerprint, the `from=`
 * list), so the runner refuses a job that core changed.
 */
export async function bootstrapSeals(
  keys: readonly SealKey[],
  bootstrapId: string,
  kind: 'password' | 'sudo',
  password: string,
  target: { address: string; port: number; user: string; hostKey: string },
  expiresAt: string,
  decision: BootstrapDecision,
): Promise<SealInput[]> {
  await checkSealKeys(keys)
  const value: SealedValue = { kind, password, targets: [target], expiresAt, bootstrap: { sudoMode: decision.sudoMode, siteKey: decision.siteKey, from: [...decision.from] } }
  return Promise.all(keys.map(async (k) => ({ fingerprint: k.fingerprint, blob: await sealTo(k.publicKey, value, bootstrapAad(bootstrapId, kind, k.fingerprint)) })))
}

/**
 * Add server (1.120.0): which runner keys need a person before a password is sealed to them.
 *
 * - `changed`: this browser sealed to that runner before under another key. Always stops (pair the runner again, or
 *   compare by hand on the Vault page).
 * - `toCompare`: every key this browser has not sealed to for the site, whatever core says about how it was confirmed
 *   (security review of #280, M2: a key added to core's database under a new runner id, marked "pairing", would
 *   otherwise open the password). One tick lists them; `first` when this browser never sealed to the site.
 *
 * Nothing is asked on later servers of the site until it gains a runner key this browser has not seen.
 */
export function addServerKeyGate(siteId: string, keys: readonly SealKey[], store: PinStore | null = pinStore()): { changed: SealKey[]; toCompare: SealKey[]; first: boolean } {
  let seen: Record<string, string> | undefined
  try {
    seen = (JSON.parse(store?.getItem(PIN_KEY) ?? '{}') as Record<string, Record<string, string>>)[siteId]
  } catch {
    seen = undefined
  }
  const known = seen ?? {}
  const changed = keys.filter((k) => known[k.runnerId] && known[k.runnerId] !== k.fingerprint)
  const toCompare = keys.filter((k) => !known[k.runnerId])
  return { changed, toCompare, first: !seen }
}

/** Add server: the plain reason for a failure code (an i18n key under `infra.addServer.fail`). */
export function addServerFailKey(reason: string): string {
  const known = ['too_many_wrong_passwords', 'wrong_password', 'auth_failed', 'passwords_off', 'prompt_refused', 'address_refused', 'refused', 'timeout', 'unreachable', 'sudo_refused', 'script_failed', 'new_login_failed', 'new_sudo_failed', 'expired', 'key_wait_expired', 'runner_old', 'host_key_unconfirmed', 'host_key_changed', 'site_key_unverified', 'sealed_mismatch', 'login_is_ops', 'no_login', 'facts_failed', 'timed_out']
  return known.includes(reason) ? reason : 'failed'
}

/** What the removal of yoda-ops reports while the server page waits (1.120.0). */
export type RemoveView = { status: string; outcome: string | null; keyRemoved: boolean; sudoRemoved: boolean; accountRemoved: boolean; accountRemoving?: boolean }

const REMOVAL_WHY = ['unreachable', 'auth_failed', 'host_key_changed', 'no_login'] as const
/** A removal's outcome code as a key under infra.removeOps.why (an unknown code reads as `failed`). */
export const removalWhy = (o: string | null | undefined) => ((REMOVAL_WHY as readonly string[]).includes(o ?? '') ? o! : 'failed')

/**
 * What the removal came to, as an i18n key under infra.removeOps (security review of #280):
 * - `reason` from core: `not_allowed` (M5, only admins and infra operators take yoda-ops off; whom to ask is shown),
 *   `no_ops`, `host_key`, `runner_old`;
 * - done: `removed` (the account is being removed, S5), `account_kept` (a yoda-ops made by hand), `key_removed`;
 * - failed: `expired` (no runner took it within the hour, M4) or `failed` with why; both can be tried again.
 */
export function removalView(r: { reason: string | null; view: RemoveView | null } | null): { key: string; type: 'info' | 'success' | 'warning' | 'error'; outcome?: string; retry?: boolean } | null {
  if (!r) return null
  if (r.reason) return { key: r.reason, type: r.reason === 'no_ops' ? 'info' : 'warning' }
  const v = r.view
  if (!v || v.status === 'queued' || v.status === 'running') return { key: 'waiting', type: 'info' }
  if (v.status === 'done') {
    if (v.outcome === 'account_kept') return { key: 'account_kept', type: 'success' }
    return v.accountRemoved || v.accountRemoving ? { key: 'removed', type: 'success' } : { key: 'key_removed', type: 'warning' }
  }
  if (v.outcome === 'expired') return { key: 'expired', type: 'error', retry: true }
  return { key: 'failed', type: 'error', outcome: v.outcome ?? '', retry: true }
}
