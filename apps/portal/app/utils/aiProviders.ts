import {
  AI_PROVIDER_TYPES,
  AiProviderList,
  PRESET_DISPLAY,
  REASONING_LEVELS,
  providerIdFor,
  providerSpec,
  looksLikeEmbeddingModel,
  splitModelId,
  type AiModelInfo,
  type AiProviderEntry,
  type AiProviderType,
  type AiProviderView,
  type AiRole,
} from '@yoda/shared'
import type { FormValue, SecretDraft, SectionDraft } from './settings'

/**
 * The AI providers card (System settings > AI, and the setup wizard's optional step), 1.8.0: a list of providers
 * (`ai.providers`, edited as one JSON value in the form) with their keys as a patch (`ai.providerKeys`, one
 * write-only draft per provider, `ai.providerKeys:<id>`), and the model of each role as `<provider id>:<model>`.
 * Everything here is pure so it can be tested; CategorySection's generic draft, save, re-auth and test plumbing
 * carries the two values.
 */

export const PROVIDERS_KEY = 'ai.providers'
export const PROVIDER_KEYS_KEY = 'ai.providerKeys'
/** The draft of one provider's key: `ai.providerKeys:<id>`. */
export const keyDraftKey = (id: string) => `${PROVIDER_KEYS_KEY}:${id}`
export const isKeyDraftKey = (k: string) => k.startsWith(`${PROVIDER_KEYS_KEY}:`)
export const keyDraftId = (k: string) => k.slice(PROVIDER_KEYS_KEY.length + 1)

export const ROLE_KEYS = { draft: 'ai.modelDraft', fast: 'ai.modelFast', deep: 'ai.modelDeep', embed: 'ai.embeddingModel' } as const satisfies Record<AiRole, string>
export const ROLES: AiRole[] = ['draft', 'fast', 'deep', 'embed']
/** The pre-1.8.0 slot keys: still there for env, never drawn as fields. */
const LEGACY_FIELD_KEYS = ['ai.anthropicApiKey', 'ai.openaiApiKey', 'ai.openaiBaseUrl', 'ai.openaiPreset', 'ai.customPreset', 'ai.customBaseUrl', 'ai.customApiKey']
/** Every key the card draws itself; any other `ai` key falls back to a plain field. */
export const AI_CARD_KEYS = new Set<string>([PROVIDERS_KEY, PROVIDER_KEYS_KEY, ...LEGACY_FIELD_KEYS, ...Object.values(ROLE_KEYS)])

/** The "Add provider" menu: the hospital's own servers first, then the clouds, `other` last. */
export const ADD_ORDER: readonly AiProviderType[] = ['ollama', 'vllm', 'openai', 'anthropic', 'openrouter', 'typhoon', 'deepseek', 'groq', 'together', 'gemini', 'other']

const str = (v: FormValue | undefined) => (typeof v === 'string' ? v.trim() : '')

/** The entries in the stable field order core sends, so an unedited list compares equal. */
export function canonicalProviders(list: readonly AiProviderEntry[]): AiProviderEntry[] {
  return list.map(e => ({ id: e.id, name: e.name, type: e.type, baseUrl: e.baseUrl ? e.baseUrl : null, enabled: e.enabled, reasoning: e.reasoning ?? 'high' }))
}

export const serializeProviders = (list: readonly AiProviderEntry[]): string => JSON.stringify(canonicalProviders(list))

/** The form's list (a JSON string); a value that does not parse is an empty list. */
export function draftProviders(value: FormValue | undefined): AiProviderEntry[] {
  if (typeof value !== 'string' || !value) return []
  try {
    const raw = JSON.parse(value) as unknown
    if (!Array.isArray(raw)) return []
    return raw
      .filter((e): e is AiProviderEntry => !!e && typeof e === 'object' && typeof (e as AiProviderEntry).id === 'string')
      .map(e => ({ id: e.id, name: String(e.name ?? ''), type: (AI_PROVIDER_TYPES as readonly string[]).includes(e.type) ? e.type : 'other', baseUrl: e.baseUrl || null, enabled: e.enabled !== false, reasoning: (REASONING_LEVELS as readonly string[]).includes(e.reasoning) ? e.reasoning : 'high' }))
  } catch {
    return []
  }
}

/** The list is valid as core will check it (unique ids, names, URLs): null, else the first message. */
export function providersIssue(list: readonly AiProviderEntry[]): string | null {
  const r = AiProviderList.safeParse(canonicalProviders(list))
  return r.success ? null : (r.error.issues[0]?.message ?? 'invalid')
}

/** A name not used yet: `OpenRouter`, then `OpenRouter 2`, ... */
export function uniqueName(base: string, list: readonly AiProviderEntry[]): string {
  const names = new Set(list.map(e => e.name.trim().toLowerCase()))
  if (!names.has(base.toLowerCase())) return base
  for (let i = 2; i < 100; i++) if (!names.has(`${base} ${i}`.toLowerCase())) return `${base} ${i}`
  return `${base} ${Date.now() % 1000}`
}

/** A new provider of a type: named after it (unique), its id from the name, switched on. */
export function newProvider(list: readonly AiProviderEntry[], type: AiProviderType): AiProviderEntry {
  const name = uniqueName(PRESET_DISPLAY[type], list)
  return { id: providerIdFor(name, list.map(e => e.id), type), name, type, baseUrl: null, enabled: true, reasoning: 'high' }
}

/** The id a provider not saved yet gets from its (new) name; unchanged when the name gives no other id. */
export function renamedId(list: readonly AiProviderEntry[], id: string): string {
  const e = list.find(x => x.id === id)
  if (!e || !e.name.trim()) return id
  return providerIdFor(e.name, list.filter(x => x.id !== id).map(x => x.id), e.type)
}

export function updateProvider(list: readonly AiProviderEntry[], id: string, patch: Partial<Omit<AiProviderEntry, 'id'>>): AiProviderEntry[] {
  return list.map(e => (e.id === id ? { ...e, ...patch } : e))
}

/** The roles using a provider in the form. */
export function rolesUsing(values: SectionDraft['values'], id: string): AiRole[] {
  return ROLES.filter(r => roleParts(values[ROLE_KEYS[r]]).provider === id)
}

/** Removing a provider a role uses is refused (pick another provider for the role first). */
export function removeProvider(list: readonly AiProviderEntry[], id: string, values: SectionDraft['values']): { ok: true; list: AiProviderEntry[] } | { ok: false; roles: AiRole[] } {
  const roles = rolesUsing(values, id)
  if (roles.length) return { ok: false, roles }
  return { ok: true, list: list.filter(e => e.id !== id) }
}

/** A secret is there to use: saved (and not being cleared) or typed in. */
export function keyPresent(view: AiProviderView | undefined, draft: SecretDraft | undefined): boolean {
  if (draft?.mode === 'replace' && draft.value.trim()) return true
  if (draft?.mode === 'clear') return false
  return !!view?.key.set
}

export type ProviderState = {
  /** The URL it will talk to (typed, else the type's fixed one). */
  url: string | null
  /** Ready to call: switched on, a URL and, unless the type needs none, a key. */
  ready: boolean
  selfHosted: boolean
  keyNeed: 'required' | 'optional' | 'none'
  /** Saved with another type or URL: its saved key goes with the old endpoint (8.6), so a new one must be typed. */
  endpointMoved: boolean
  /** Not saved yet. */
  isNew: boolean
}

/** What the form says about a provider (draft over saved). */
export function providerState(entry: AiProviderEntry, view: AiProviderView | undefined, keyDraft: SecretDraft | undefined): ProviderState {
  const spec = providerSpec(entry.type)
  const url = entry.baseUrl || spec.baseUrl
  const endpointMoved = !!view && (view.type !== entry.type || (view.baseUrl ?? null) !== (entry.baseUrl ?? null))
  const keyOk = spec.key !== 'required' || (endpointMoved ? keyDraft?.mode === 'replace' && !!keyDraft.value.trim() : keyPresent(view, keyDraft))
  return { url, ready: entry.enabled && !!url && keyOk, selfHosted: spec.selfHosted, keyNeed: spec.key, endpointMoved, isNew: !view }
}

/**
 * The base URL to keep when the type changes: a cloud type has its own (empty field), a self-hosted or `other`
 * type keeps a URL the admin typed but not a cloud type's.
 */
export function baseUrlForType(type: AiProviderType, current: string | null): string | null {
  if (providerSpec(type).baseUrl) return null
  const cur = (current ?? '').trim().replace(/\/+$/, '')
  const cloud = AI_PROVIDER_TYPES.some(t => providerSpec(t).baseUrl === cur)
  return cloud ? null : current || null
}

/** The base URL field is shown: the type has no fixed URL, or one is set anyway. */
export function showBaseUrl(type: AiProviderType, value: string | null): boolean {
  return !providerSpec(type).baseUrl || !!value
}

/** A role's form value as provider id and model (`''` / null when off or unset). */
export function roleParts(value: FormValue | undefined): { provider: string | null; model: string } {
  const v = str(value)
  if (!v || !v.includes(':')) return { provider: null, model: '' }
  const { provider, model } = splitModelId(v)
  return { provider: provider || null, model }
}

/**
 * A role's form value. A provider with no model yet stays chosen as `<id>:` (1.8.1: before, the choice was dropped
 * when the type has no suggestion for the role, e.g. OpenRouter for fast jobs or embeddings); it does not validate,
 * so the form asks for a model before it saves.
 */
export const roleValue = (provider: string | null, model: string): string => (provider ? `${provider}:${model.trim()}` : '')

/** The role has a provider but no model yet. */
export const roleNeedsModel = (value: FormValue | undefined): boolean => {
  const p = roleParts(value)
  return !!p.provider && !p.model.trim()
}

/** Suggested model ids of a type for a role (Anthropic has no embeddings). */
export function suggestedModels(type: AiProviderType, role: AiRole): string[] {
  return [...providerSpec(type).models[role]]
}

/**
 * The model to fill in when a role moves to another provider: the current one if listed there, else the first
 * suggestion. A self-hosted server (Ollama, vLLM) serves only what it lists (1.87.1): there the first suggestion it
 * lists, else its first listed model that suits the role (an embedding model for embeddings, any other for chat).
 */
export function modelAfterProviderChange(type: AiProviderType, role: AiRole, current: string, listed: readonly AiModelInfo[] = []): string {
  if (current && listed.some(m => m.id === current)) return current
  const suggested = suggestedModels(type, role)
  if (providerSpec(type).selfHosted && listed.length) {
    const ids = listed.map(m => m.id)
    const fits = (id: string) => looksLikeEmbeddingModel(id) === (role === 'embed')
    const pick = suggested.find(m => modelListed(listed, m)) ?? ids.find(fits)
    if (pick) return pick
  }
  return suggested[0] ?? ''
}

/**
 * The model modelAfterProviderChange filled in came from the server's list, not from the type's suggestions nor the
 * role's current value (security review of PR #171, L2): the server chose it, so the page says so.
 */
export function filledFromList(type: AiProviderType, role: AiRole, current: string, filled: string): boolean {
  return !!filled && filled !== current && !suggestedModels(type, role).includes(filled)
}

/** Providers a role can pick: every listed one, but not Anthropic types for embeddings (no embeddings API). */
export function roleProviders(list: readonly AiProviderEntry[], role: AiRole): AiProviderEntry[] {
  return list.filter(e => role !== 'embed' || providerSpec(e.type).api !== 'anthropic')
}

/** Short initials for the provider mark (an original monogram, no logos). */
export const PRESET_MARK: Record<AiProviderType, string> = {
  anthropic: 'An',
  openai: 'OA',
  ollama: 'Ol',
  vllm: 'vL',
  typhoon: 'Ty',
  openrouter: 'OR',
  deepseek: 'DS',
  groq: 'Gq',
  together: 'Tg',
  gemini: 'Gm',
  other: '··',
}

// --- The model list --------------------------------------------------------------------------------------------

const fold = (s: string) => s.toLowerCase().normalize('NFKC')

/**
 * Models matching a search, best first: every word of the query must appear somewhere in the id or the display name
 * (substring, any case; `~`, `/`, `:` and `.` are ordinary characters). An exact id comes first, then ids that start
 * with the query, then ids that contain it, then ids with every word, then name-only matches; by id within each.
 */
export function searchModels(models: readonly AiModelInfo[], query: string): AiModelInfo[] {
  const q = fold(query.trim())
  if (!q) return [...models]
  const words = q.split(/\s+/).filter(Boolean)
  const ranked: [number, number, AiModelInfo][] = []
  models.forEach((m, i) => {
    const id = fold(m.id)
    const hay = m.name ? `${id} ${fold(m.name)}` : id
    if (!words.every(w => hay.includes(w))) return
    const rank = id === q ? 0 : id.startsWith(q) ? 1 : id.includes(q) ? 2 : words.every(w => id.includes(w)) ? 3 : 4
    ranked.push([rank, i, m])
  })
  return ranked.sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(r => r[2])
}

/** Whether a typed model id is in the provider's list (null when the list is not known). */
export function modelListed(models: readonly AiModelInfo[] | null | undefined, id: string): boolean | null {
  if (!models || !models.length || !id.trim()) return null
  const v = id.trim()
  // Ollama lists an untagged model as `name:latest`.
  return models.some(m => m.id === v || (!v.includes(':') && m.id === `${v}:latest`))
}

/** A context length as people say it: 8K, 131K, 1M. */
export function formatContext(n: number | undefined): string {
  if (!n) return ''
  if (n >= 1_000_000) return `${+(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M`
  if (n >= 1000) return `${Math.round(n / 1000)}K`
  return String(n)
}

/** Whether a provider type has provider-native reasoning Yoda can turn on (Anthropic, OpenAI; 1.41.0). */
export const reasoningType = (type: AiProviderType): boolean => type === 'anthropic' || type === 'openai'
