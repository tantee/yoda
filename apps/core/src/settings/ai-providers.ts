import {
  AiProviderKeyPatch,
  LEGACY_KEYS,
  LEGACY_PROVIDER_IDS,
  mergeProviders,
  parseProviderKeys,
  providerEndpoint,
  providerReady,
  secretHint,
  settingDef,
  splitModelId,
  type AiProviderEntry,
  type AiProviderView,
  type LegacyAiValues,
  type LegacyProviderId,
  type ResolvedAiProvider,
  type SettingKey,
} from '@yoda/shared'
import { ZodError } from 'zod'
import { BoundSecretInEnvError, SecretsUnavailableError, SettingLockedError, type SettingChange, type SettingsStore } from './store.js'

/**
 * The AI provider list on the server side (1.8.0, shared `ai-providers.ts`): what the settings page shows, how a
 * save of the list and of the key patch becomes setting writes, and the providers a test runs against.
 *
 * A pre-1.8.0 slot keeps its old keys for env: a field set in env wins and is locked; a key set in env also locks
 * the slot's type and URL (the key is bound to them, 8.6). Its stored (not env) old rows are moved into the list
 * and the key map by the first save, which clears them in the same transaction.
 */

export const ROLE_KEYS = { draft: 'ai.modelDraft', fast: 'ai.modelFast', deep: 'ai.modelDeep', embed: 'ai.embeddingModel' } as const
type Role = keyof typeof ROLE_KEYS
const ROLES = Object.keys(ROLE_KEYS) as Role[]

/** Thrown for a save the list refuses (a provider in use, an unknown id): 422 `invalid_settings` with this key. */
export class ProviderSaveError extends Error {
  constructor(
    readonly key: string,
    readonly code: string,
  ) {
    super(code)
  }
}

const legacyKeysOf = (id: LegacyProviderId): SettingKey[] => Object.values(LEGACY_KEYS[id]) as SettingKey[]

function read(s: SettingsStore, key: SettingKey): unknown {
  try {
    return s.get(key)
  } catch (err) {
    if (err instanceof SecretsUnavailableError) return undefined
    throw err
  }
}

/** The slots' values in effect (env, else a stored row). `envOnly`: env values only (what stays after a save). */
export function legacyValues(s: SettingsStore, opts: { envOnly?: boolean } = {}): LegacyAiValues {
  const v = (key: SettingKey) => (opts.envOnly && !s.fromEnv(key) ? undefined : (read(s, key) as never))
  return {
    anthropicApiKey: v('ai.anthropicApiKey'),
    openaiApiKey: v('ai.openaiApiKey'),
    openaiBaseUrl: v('ai.openaiBaseUrl'),
    openaiPreset: v('ai.openaiPreset'),
    customPreset: v('ai.customPreset'),
    customBaseUrl: v('ai.customBaseUrl'),
    customApiKey: v('ai.customApiKey'),
  }
}

/** The saved key map; `unavailable` when it is stored but the master key cannot read it. */
export function savedKeys(s: SettingsStore): { keys: Record<string, string>; unavailable: boolean } {
  try {
    return { keys: parseProviderKeys(s.get('ai.providerKeys')), unavailable: false }
  } catch (err) {
    if (err instanceof SecretsUnavailableError) return { keys: {}, unavailable: true }
    throw err
  }
}

const savedList = (s: SettingsStore) => s.get('ai.providers') as AiProviderEntry[] | undefined

function roleSpecs(s: SettingsStore, over?: Map<SettingKey, unknown>): Record<Role, string | null> {
  const out = {} as Record<Role, string | null>
  for (const r of ROLES) {
    const key = ROLE_KEYS[r]
    const v = over?.has(key) && !s.fromEnv(key) ? over.get(key) : s.get(key)
    out[r] = typeof v === 'string' && v.includes(':') ? v : null
  }
  return out
}

const providerOfSpec = (spec: string | null) => (spec ? splitModelId(spec).provider : null)

/** The providers in effect, from the store. */
export function storeProviders(s: SettingsStore, opts: { anthropicUrl?: string } = {}): ResolvedAiProvider[] {
  const roles = roleSpecs(s)
  return mergeProviders({
    list: savedList(s),
    keys: savedKeys(s).keys,
    legacy: legacyValues(s),
    roleProviders: Object.values(roles).map(providerOfSpec).filter((p): p is string => !!p),
    ...(opts.anthropicUrl ? { anthropicUrl: opts.anthropicUrl } : {}),
  })
}

const toEntry = (p: ResolvedAiProvider): AiProviderEntry => ({ id: p.id, name: p.name, type: p.type, baseUrl: p.baseUrl, enabled: p.enabled, reasoning: p.reasoning })

/** The env variable that sets each of a slot's fields; a key in env locks the type and URL too (8.6). */
export function providerLocks(s: SettingsStore, id: string): AiProviderView['locks'] {
  if (!(LEGACY_PROVIDER_IDS as readonly string[]).includes(id)) return {}
  const k = LEGACY_KEYS[id as LegacyProviderId] as { key: SettingKey; baseUrl?: SettingKey; preset?: SettingKey }
  const env = (key: SettingKey | undefined) => (key && s.fromEnv(key) ? settingDef(key).envName : undefined)
  const key = env(k.key)
  const locks: AiProviderView['locks'] = {}
  if (key) locks.key = key
  const type = env(k.preset) ?? (id === 'anthropic' ? undefined : key)
  const baseUrl = env(k.baseUrl) ?? key
  if (type) locks.type = type
  if (baseUrl) locks.baseUrl = baseUrl
  return locks
}

/** The settings page's view of the providers: never a key, only whether one is saved and its hint. */
export function providersView(s: SettingsStore): AiProviderView[] {
  const roles = roleSpecs(s)
  const { unavailable } = savedKeys(s)
  return storeProviders(s).map((p) => {
    const locks = providerLocks(s, p.id)
    const legacyKey = p.legacy ? (LEGACY_KEYS[p.id as LegacyProviderId].key as SettingKey) : null
    // A slot key stored before 1.8.0 that the master key cannot read is unavailable too.
    const legacyUnreadable = legacyKey ? s.info(legacyKey).unavailable : false
    return {
      ...toEntry(p),
      url: p.url,
      key: { set: !!p.apiKey || legacyUnreadable, hint: p.apiKey ? secretHint(p.apiKey) : null, unavailable: !p.apiKey && (unavailable || legacyUnreadable) },
      ready: providerReady(p),
      legacy: p.legacy,
      locks,
      roles: ROLES.filter((r) => providerOfSpec(roles[r]) === p.id),
    }
  })
}

/**
 * The state a save or a test starts from: the providers in effect as list entries, the key map with the slots'
 * stored (not env) keys moved in, and the slots' env values (they keep overriding their providers).
 */
function folded(s: SettingsStore, opts: { anthropicUrl?: string } = {}) {
  const current = storeProviders(s, opts)
  const saved = savedKeys(s)
  const keys = { ...saved.keys }
  for (const p of current) if (p.legacy && p.apiKey && !s.fromEnv(LEGACY_KEYS[p.id as LegacyProviderId].key as SettingKey)) keys[p.id] = p.apiKey
  return { current, entries: current.map(toEntry), keys, envLegacy: legacyValues(s, { envOnly: true }), keysUnavailable: saved.unavailable }
}

/** Env-set slot fields win over the list: an entry for such a slot carries the env values; it cannot be removed. */
function applyEnvLocks(s: SettingsStore, next: AiProviderEntry[], current: ResolvedAiProvider[]): AiProviderEntry[] {
  for (const id of LEGACY_PROVIDER_IDS) {
    const locks = providerLocks(s, id)
    if (Object.keys(locks).length && current.some((p) => p.id === id) && !next.some((e) => e.id === id)) {
      throw new SettingLockedError('ai.providers' as SettingKey, 'env')
    }
  }
  return next.map((e) => {
    const locks = providerLocks(s, e.id)
    const cur = current.find((p) => p.id === e.id)
    if (!cur || (!locks.type && !locks.baseUrl)) return e
    return { ...e, ...(locks.type ? { type: cur.type } : {}), ...(locks.baseUrl ? { baseUrl: cur.baseUrl } : {}) }
  })
}

export type ProviderPlan = {
  /** Writes to add to the save (in the same `apply`). */
  changes: SettingChange[]
  /** Providers whose saved key the save removes (deleted, or the type or URL moved without a new key). */
  clearedKeys: string[]
  /** A key is set, replaced or removed: the save needs a recent sign-in. */
  sensitive: boolean
  /** Providers where a project's own deep model would no longer go where it went (`affectedProviders`). */
  affected: string[]
}

/**
 * Providers a save changes under a project's own deep model (1.91.0, `projects.ai_model_deep`): usable before and
 * not after (removed, switched off, its key or URL gone), or still usable at another endpoint (type or URL moved,
 * re-review R1). A save is refused while a project names one of them.
 */
export function affectedProviders(before: ResolvedAiProvider[], after: ResolvedAiProvider[]): string[] {
  return before
    .filter((p) => {
      if (!providerReady(p)) return false
      const q = after.find((x) => x.id === p.id)
      return !q || !providerReady(q) || providerEndpoint(q) !== providerEndpoint(p)
    })
    .map((p) => p.id)
}

/**
 * A save that sets only the pre-1.8.0 slot settings (`ai.openaiApiKey`, `ai.customBaseUrl`, ...; an API client from
 * before 1.8.0): the providers it changes under a project's deep model, as `affectedProviders` (re-review R2).
 */
export function slotSaveAffected(s: SettingsStore, values: Map<SettingKey, unknown>): string[] {
  const slotKeys = LEGACY_PROVIDER_IDS.flatMap((id) => legacyKeysOf(id)).filter((k) => values.has(k))
  if (!slotKeys.length) return []
  const legacy: Record<string, unknown> = { ...legacyValues(s) }
  for (const k of slotKeys) legacy[k.replace(/^ai\./, '')] = values.get(k) ?? undefined
  const roles = Object.values(roleSpecs(s, values)).map(providerOfSpec).filter((p): p is string => !!p)
  const after = mergeProviders({ list: savedList(s), keys: savedKeys(s).keys, legacy: legacy as LegacyAiValues, roleProviders: roles })
  return affectedProviders(storeProviders(s), after)
}

/**
 * A save of `ai.providers` (the whole list, as the form has it) and/or a key patch (`{ id: key | null }`) as
 * setting writes: the list, the key map (keys of removed providers dropped; a key whose type or URL changed
 * dropped unless the patch sets it), and the clearing of the slots' stored old rows (moved into the two).
 * Roles must name providers still listed. Env-set slot fields are refused or kept, as for any env setting.
 */
export function planProviderSave(
  s: SettingsStore,
  values: Map<SettingKey, unknown>,
  patch: AiProviderKeyPatch | undefined,
  versions: Record<string, number> = {},
): ProviderPlan | null {
  const hasList = values.has('ai.providers')
  const patchIds = Object.keys(patch ?? {})
  if (!hasList && !patchIds.length) {
    // Roles alone: they must still name a listed provider (or a slot this save sets, an API client before 1.8.0).
    const slotsSet = LEGACY_PROVIDER_IDS.filter((id) => legacyKeysOf(id).some((k) => values.get(k) != null))
    checkRoles(s, values, [...storeProviders(s).map((p) => p.id), ...slotsSet])
    return null
  }
  const f = folded(s)
  const listValue = hasList ? values.get('ai.providers') : f.entries
  if (listValue === null) throw new ProviderSaveError('ai.providers', 'required')
  const next = applyEnvLocks(s, listValue as AiProviderEntry[], f.current)
  const ids = new Set(next.map((e) => e.id))
  checkRoles(s, values, [...ids])

  const keys = { ...f.keys }
  const cleared: string[] = []
  // Removed providers take their keys with them.
  for (const p of f.current) {
    if (ids.has(p.id)) continue
    if (keys[p.id]) cleared.push(p.id)
    delete keys[p.id]
  }
  // A key is bound to its endpoint (8.6): a new type or URL drops it, unless the patch brings one.
  const after = mergeProviders({ list: next, keys, legacy: f.envLegacy })
  for (const p of after) {
    const before = f.current.find((c) => c.id === p.id)
    if (!before || providerEndpoint(before) === providerEndpoint(p) || patchIds.includes(p.id)) continue
    if (providerLocks(s, p.id).key) throw new BoundSecretInEnvError('ai.providers', LEGACY_KEYS[p.id as LegacyProviderId].key)
    if (keys[p.id]) {
      cleared.push(p.id)
      delete keys[p.id]
    }
  }
  for (const [id, v] of Object.entries(patch ?? {})) {
    if (!ids.has(id)) throw new ProviderSaveError('ai.providerKeys', 'unknown_provider')
    if (providerLocks(s, id).key) throw new SettingLockedError(LEGACY_KEYS[id as LegacyProviderId].key as SettingKey, 'env')
    if (v === null) delete keys[id]
    else keys[id] = v
  }
  if ((patchIds.length || cleared.length || JSON.stringify(keys) !== JSON.stringify(f.keys)) && f.keysUnavailable) {
    throw new SecretsUnavailableError('ai.providerKeys' as SettingKey, null)
  }

  const changes: SettingChange[] = []
  const version = (key: string) => (versions[key] !== undefined ? { expectedVersion: versions[key] } : {})
  changes.push({ key: 'ai.providers', value: next, ...version('ai.providers') })
  const savedMap = savedKeys(s).keys
  const sorted = (o: Record<string, string>) => JSON.stringify(Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b))))
  if (sorted(keys) !== sorted(savedMap) || (s.info('ai.providerKeys').isSet && !Object.keys(keys).length)) {
    changes.push({ key: 'ai.providerKeys', value: Object.keys(keys).length ? sorted(keys) : null, ...version('ai.providerKeys') })
  }
  // The slots' stored rows now live in the list and the map. A slot whose key is in env keeps its rows: its
  // endpoint cannot move (8.6), and clearing it would be refused.
  for (const id of LEGACY_PROVIDER_IDS) {
    if (providerLocks(s, id).key) continue
    for (const key of legacyKeysOf(id)) {
      if (!s.fromEnv(key) && s.info(key).source === 'db') changes.push({ key, value: null })
    }
  }
  const affected = affectedProviders(f.current, mergeProviders({ list: next, keys, legacy: f.envLegacy }))
  return { changes, clearedKeys: [...new Set(cleared)], sensitive: patchIds.length > 0 || cleared.length > 0, affected }
}

/** Every role names a listed provider; a provider a role still uses cannot be removed. */
function checkRoles(s: SettingsStore, values: Map<SettingKey, unknown>, ids: string[]): void {
  const roles = roleSpecs(s, values)
  const known = new Set(ids)
  for (const r of ROLES) {
    const p = providerOfSpec(roles[r])
    if (!p || known.has(p)) continue
    const changed = values.has(ROLE_KEYS[r])
    throw new ProviderSaveError(changed ? ROLE_KEYS[r] : 'ai.providers', changed ? 'unknown_provider' : 'provider_in_use')
  }
}

/** A key patch from a save or test body (`changes['ai.providerKeys']`), validated; undefined when absent. */
export function takeKeyPatch(changes: Record<string, unknown>): AiProviderKeyPatch | undefined {
  if (!Object.hasOwn(changes, 'ai.providerKeys')) return undefined
  const raw = changes['ai.providerKeys']
  delete changes['ai.providerKeys']
  const parsed = AiProviderKeyPatch.safeParse(raw)
  if (!parsed.success) throw new ZodError([{ code: 'custom', path: ['ai.providerKeys'], message: 'must be a map of provider id to key' }])
  return parsed.data
}

/**
 * The providers a test runs against: the draft list over the saved one, the saved keys (never sent to an
 * endpoint the draft moved: such a provider needs its key typed again, 8.6) and the typed keys. `draftEndpoint`
 * names the providers whose server the admin chose in the draft (new, or a new type or URL): only booleans come
 * back from those.
 */
export function draftProviders(
  s: SettingsStore,
  values: Map<SettingKey, unknown>,
  patch: AiProviderKeyPatch | undefined,
  opts: { anthropicUrl?: string } = {},
): { providers: ResolvedAiProvider[]; draftEndpoint: Set<string> } {
  const f = folded(s, opts)
  const listValue = values.has('ai.providers') ? values.get('ai.providers') : undefined
  const next = listValue ? applyEnvLocks(s, listValue as AiProviderEntry[], f.current) : f.entries
  const keys = { ...f.keys }
  // Draft values of the slots' old keys (an API client from before 1.8.0) override their providers too.
  const draftLegacy: LegacyAiValues = {}
  const typed = new Map<string, string>()
  for (const id of LEGACY_PROVIDER_IDS) {
    const k = LEGACY_KEYS[id] as { key: SettingKey; baseUrl?: SettingKey; preset?: SettingKey }
    const field = (key: SettingKey | undefined) => (key && values.has(key) ? values.get(key) : undefined)
    const key = field(k.key)
    if (typeof key === 'string') typed.set(id, key)
    if (id === 'anthropic') {
      if (typeof key === 'string') draftLegacy.anthropicApiKey = key
      continue
    }
    const [url, preset] = [field(k.baseUrl), field(k.preset)]
    if (id === 'openai') Object.assign(draftLegacy, { ...(typeof key === 'string' ? { openaiApiKey: key } : {}), ...(typeof url === 'string' ? { openaiBaseUrl: url } : {}), ...(typeof preset === 'string' ? { openaiPreset: preset } : {}) })
    else Object.assign(draftLegacy, { ...(typeof key === 'string' ? { customApiKey: key } : {}), ...(typeof url === 'string' ? { customBaseUrl: url } : {}), ...(typeof preset === 'string' ? { customPreset: preset } : {}) })
  }
  const providers = mergeProviders({ list: next, keys, legacy: { ...f.envLegacy, ...draftLegacy }, ...(opts.anthropicUrl ? { anthropicUrl: opts.anthropicUrl } : {}) })
  const draftEndpoint = new Set<string>()
  for (const p of providers) {
    const before = f.current.find((c) => c.id === p.id)
    if (before && providerEndpoint(before) === providerEndpoint(p)) continue
    draftEndpoint.add(p.id)
    if (!providerLocks(s, p.id).key) p.apiKey = undefined
  }
  for (const [id, v] of [...typed, ...Object.entries(patch ?? {})]) {
    const p = providers.find((x) => x.id === id)
    if (p && v) p.apiKey = v
  }
  return { providers, draftEndpoint }
}
