import { z } from 'zod'
import { ReasoningLevel } from '../chat-agent.js'
import { AI_PRESETS, AI_PRESET_IDS, ANTHROPIC_PRESET, effectivePreset, type AiPresetId, type AiRole } from './ai-presets.js'

/**
 * AI providers as a list (Admin > System settings > AI, 1.8.0). Before 1.8.0 there were three fixed slots, each
 * with its own settings keys (`ai.anthropicApiKey`; `ai.openai*`; `ai.custom*`). Now `ai.providers` holds a list
 * of providers, each with a stable `id`, a name, a type (Anthropic or one of the OpenAI-compatible presets), an
 * optional base URL and an on/off switch; their API keys are one encrypted secret, `ai.providerKeys` (a JSON map
 * `id → key`, write-only like every secret). A role's model is `<provider id>:<model>`.
 *
 * The three slots live on as providers with the reserved ids `anthropic`, `openai` and `custom`, so role values
 * saved before 1.8.0 (`custom:bge-m3`) and env variables (`ANTHROPIC_API_KEY`, `OPENAI_BASE_URL`,
 * `AI_CUSTOM_API_KEY`, ...) keep working. A slot's old keys win over the list for that provider while they are
 * set (env, or a row imported from env): that is how an env value stays locked, and how an imported env value
 * stays in force after the variable is removed. Saving the list from the UI moves the stored (not env) slot values
 * into the list and the key map, and clears the old rows (`planProviderSave` in core).
 *
 * Without an `ai.providers` row (an install before 1.8.0, or a fresh one) the list is derived from the slots, as
 * 1.7.2 showed them: nothing is migrated until the admin saves.
 */

export const AI_PROVIDER_TYPES = ['anthropic', ...AI_PRESET_IDS] as const
export const AiProviderType = z.enum(AI_PROVIDER_TYPES)
export type AiProviderType = z.infer<typeof AiProviderType>

/** The provider ids the pre-1.8.0 slots keep (their env variables and saved role values use them). */
export const LEGACY_PROVIDER_IDS = ['anthropic', 'openai', 'custom'] as const
export type LegacyProviderId = (typeof LEGACY_PROVIDER_IDS)[number]
export const isLegacyProviderId = (id: string): id is LegacyProviderId => (LEGACY_PROVIDER_IDS as readonly string[]).includes(id)

/** A provider id: lower case letters, digits and `-`, as in `local-llama`; it prefixes the role models. */
export const AI_PROVIDER_ID_RE = /^[a-z][a-z0-9-]{0,31}$/
export const AI_PROVIDERS_MAX = 30
export const AI_PROVIDER_NAME_MAX = 60
/** An API key's longest accepted length (some gateways issue long JWTs). */
export const AI_PROVIDER_KEY_MAX = 4096

const trimSlash = (s: string) => s.replace(/\/+$/, '')

export const AiProviderEntry = z.object({
  id: z.string().regex(AI_PROVIDER_ID_RE, 'must be a provider id (a-z, 0-9, -)'),
  name: z.string().trim().min(1).max(AI_PROVIDER_NAME_MAX),
  type: AiProviderType,
  /** Null: the type's fixed URL (cloud presets, Anthropic). Self-hosted and `other` need one to be usable. */
  baseUrl: z.preprocess((v) => (v === '' ? null : v), z.string().url().transform(trimSlash).nullable()).default(null),
  enabled: z.boolean().default(true),
  /**
   * The most provider-native reasoning ("thinking") its models may use (1.41.0): Anthropic extended / adaptive
   * thinking, OpenAI reasoning effort. `off` never asks for it; models and types without it ignore the setting.
   */
  reasoning: ReasoningLevel.default('high'),
})
export type AiProviderEntry = z.output<typeof AiProviderEntry>

/** The slots' types: `anthropic` is Anthropic, `openai` and `custom` are OpenAI-compatible. */
function legacyTypeIssue(e: AiProviderEntry): string | null {
  if (e.id === 'anthropic' && e.type !== 'anthropic') return 'the anthropic provider must be of type anthropic'
  if ((e.id === 'openai' || e.id === 'custom') && e.type === 'anthropic') return `the ${e.id} provider must be OpenAI-compatible`
  return null
}

/** The `ai.providers` setting: unique ids, at most 30 (the env string form is JSON). */
export const AiProviderList = z.preprocess(
  (v) => {
    if (typeof v !== 'string') return v
    try {
      return JSON.parse(v)
    } catch {
      return v
    }
  },
  z
    .array(AiProviderEntry)
    .max(AI_PROVIDERS_MAX)
    .superRefine((list, ctx) => {
      const seen = new Set<string>()
      list.forEach((e, i) => {
        if (seen.has(e.id)) ctx.addIssue({ code: 'custom', path: [i, 'id'], message: 'duplicate provider id' })
        seen.add(e.id)
        const issue = legacyTypeIssue(e)
        if (issue) ctx.addIssue({ code: 'custom', path: [i, 'type'], message: issue })
      })
    }),
)

/** A key patch of a save: the provider's new key, or null to remove it. */
export const AiProviderKeyPatch = z.record(z.string().regex(AI_PROVIDER_ID_RE), z.string().trim().min(1).max(AI_PROVIDER_KEY_MAX).nullable())
export type AiProviderKeyPatch = z.infer<typeof AiProviderKeyPatch>

/** What a provider type needs and does: the fixed URL, the key, whether it runs in the hospital, the API. */
export type AiProviderSpec = {
  type: AiProviderType
  api: 'anthropic' | 'openai'
  baseUrl: string | null
  urlExample: string
  key: 'required' | 'optional' | 'none'
  selfHosted: boolean
  sendsDimensions: boolean
  /** Chat messages may carry images. */
  images: boolean
  tokenParam: 'max_completion_tokens' | 'max_tokens'
  models: Record<AiRole, readonly string[]>
  keyUrl?: string
  docsUrl: string
}

export const ANTHROPIC_BASE_URL = 'https://api.anthropic.com'

export function providerSpec(type: AiProviderType): AiProviderSpec {
  if (type === 'anthropic') {
    return {
      type,
      api: 'anthropic',
      baseUrl: ANTHROPIC_BASE_URL,
      urlExample: ANTHROPIC_BASE_URL,
      key: 'required',
      selfHosted: false,
      sendsDimensions: false,
      images: true,
      tokenParam: 'max_tokens',
      models: ANTHROPIC_PRESET.models,
      keyUrl: ANTHROPIC_PRESET.keyUrl,
      docsUrl: ANTHROPIC_PRESET.docsUrl,
    }
  }
  return { type, api: 'openai', ...AI_PRESETS[type] }
}

/** The pre-1.8.0 slot settings, as core's Config (or the store) has them: env, else a stored row. */
export type LegacyAiValues = {
  anthropicApiKey?: string
  openaiApiKey?: string
  openaiBaseUrl?: string
  openaiPreset?: AiPresetId
  customPreset?: AiPresetId
  customBaseUrl?: string
  customApiKey?: string
}

/** The settings key behind each slot field. */
export const LEGACY_KEYS = {
  anthropic: { key: 'ai.anthropicApiKey' },
  openai: { key: 'ai.openaiApiKey', baseUrl: 'ai.openaiBaseUrl', preset: 'ai.openaiPreset' },
  custom: { key: 'ai.customApiKey', baseUrl: 'ai.customBaseUrl', preset: 'ai.customPreset' },
} as const satisfies Record<LegacyProviderId, { key: string; baseUrl?: string; preset?: string }>

/** A provider with everything resolved: the URL it talks to and its key (core only; never sent to the portal). */
export type ResolvedAiProvider = AiProviderEntry & {
  /** The URL calls go to: the typed base URL, else the type's fixed one; null when it needs one and has none. */
  url: string | null
  apiKey: string | undefined
  /** One of the pre-1.8.0 slots (its old keys may still set its fields). */
  legacy: boolean
}

function legacySlot(id: LegacyProviderId, v: LegacyAiValues): { type?: AiProviderType; baseUrl?: string; key?: string; any: boolean } {
  if (id === 'anthropic') return { key: v.anthropicApiKey, any: !!v.anthropicApiKey }
  const [preset, baseUrl, key] = id === 'openai' ? [v.openaiPreset, v.openaiBaseUrl, v.openaiApiKey] : [v.customPreset, v.customBaseUrl, v.customApiKey]
  return { type: preset, baseUrl, key, any: !!(preset || baseUrl || key) }
}

/** The name a provider gets when nobody named it: its type's name (`OpenRouter`). */
export const PRESET_DISPLAY: Record<AiProviderType, string> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  ollama: 'Ollama',
  vllm: 'vLLM',
  typhoon: 'Typhoon',
  openrouter: 'OpenRouter',
  deepseek: 'DeepSeek',
  groq: 'Groq',
  together: 'Together AI',
  gemini: 'Gemini',
  other: 'OpenAI-compatible',
}

/** A slot as 1.7.2 had it, as a list entry (its type inferred from the URL when no preset was chosen). */
function legacyEntry(id: LegacyProviderId, v: LegacyAiValues): AiProviderEntry {
  if (id === 'anthropic') return { id, name: 'Anthropic', type: 'anthropic', baseUrl: null, enabled: true, reasoning: 'high' }
  const s = legacySlot(id, v)
  const type = effectivePreset(s.type, s.baseUrl)
  return { id, name: PRESET_DISPLAY[type], type, baseUrl: s.baseUrl ?? null, enabled: true, reasoning: 'high' }
}

/**
 * The provider list in effect. `list` is the saved `ai.providers` (undefined before the first save: then the
 * slots, as 1.7.2 showed them: Anthropic always, `openai` and `custom` when any of their values is set or a role
 * uses them). `keys` is the decrypted `ai.providerKeys` map. A slot's old values override its entry's fields;
 * a slot set in env (or imported from it) but missing from the list is added, so an env value is never dropped.
 */
export function mergeProviders(opts: {
  list: readonly AiProviderEntry[] | undefined
  keys?: Readonly<Record<string, string>>
  legacy: LegacyAiValues
  /** Provider ids the roles name (a 1.7.2 role on an empty slot still shows the slot). */
  roleProviders?: readonly string[]
  /** The Anthropic API base (tests point it at a fake). */
  anthropicUrl?: string
}): ResolvedAiProvider[] {
  const { legacy } = opts
  const keys = opts.keys ?? {}
  const used = new Set(opts.roleProviders ?? [])
  let entries: AiProviderEntry[]
  if (opts.list === undefined) {
    entries = LEGACY_PROVIDER_IDS.filter((id) => id === 'anthropic' || legacySlot(id, legacy).any || used.has(id)).map((id) => legacyEntry(id, legacy))
  } else {
    entries = opts.list.map((e) => ({ ...e }))
    for (const id of LEGACY_PROVIDER_IDS) if (!entries.some((e) => e.id === id) && legacySlot(id, legacy).any) entries.push(legacyEntry(id, legacy))
  }
  return entries.map((e) => {
    let { type, baseUrl } = e
    let apiKey: string | undefined = keys[e.id]
    const legacyId = isLegacyProviderId(e.id)
    if (legacyId) {
      const s = legacySlot(e.id as LegacyProviderId, legacy)
      if (s.key) apiKey = s.key
      if (e.id !== 'anthropic') {
        if (s.baseUrl) baseUrl = s.baseUrl.replace(/\/+$/, '')
        // A chosen preset wins; a slot URL with no preset keeps the entry's type, or infers one (1.7.2).
        if (s.type) type = s.type
        else if (s.baseUrl && opts.list === undefined) type = effectivePreset(undefined, s.baseUrl)
      }
    }
    const spec = providerSpec(type)
    const fixed = type === 'anthropic' ? (opts.anthropicUrl ?? spec.baseUrl) : spec.baseUrl
    return { ...e, type, baseUrl, url: baseUrl || fixed, apiKey, legacy: legacyId }
  })
}

/** Ready to call: switched on, a URL, and a key unless the type needs none. */
export function providerReady(p: Pick<ResolvedAiProvider, 'enabled' | 'url' | 'apiKey' | 'type'>): boolean {
  return p.enabled && !!p.url && (providerSpec(p.type).key !== 'required' || !!p.apiKey)
}

/** The decrypted `ai.providerKeys` secret as a map (an unreadable or malformed value is empty). */
export function parseProviderKeys(raw: unknown): Record<string, string> {
  if (typeof raw !== 'string' || !raw) return {}
  try {
    const o = JSON.parse(raw) as unknown
    if (!o || typeof o !== 'object' || Array.isArray(o)) return {}
    return Object.fromEntries(Object.entries(o).filter((kv): kv is [string, string] => typeof kv[1] === 'string' && AI_PROVIDER_ID_RE.test(kv[0])))
  } catch {
    return {}
  }
}

/** A stable id for a new provider from its name (`Local Llama` → `local-llama`), never one already taken. */
export function providerIdFor(name: string, taken: Iterable<string>, type?: AiProviderType): string {
  const used = new Set(taken)
  // The slots' ids are kept for the slots (their env variables would apply to anything else that took them).
  for (const id of LEGACY_PROVIDER_IDS) used.add(id)
  const ascii = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^[^a-z]+/, '')
    .slice(0, 24)
    .replace(/-+$/, '')
  const base = ascii || (type ? type.replace(/[^a-z0-9-]/g, '') : '') || 'provider'
  if (!used.has(base)) return base
  for (let i = 2; i < 1000; i++) if (!used.has(`${base}-${i}`)) return `${base}-${i}`
  return `${base}-${Date.now().toString(36)}`.slice(0, 32)
}

/** The endpoint a key is bound to: changing the type or the URL drops the saved key (8.6), unless a new one comes. */
export const providerEndpoint = (p: Pick<ResolvedAiProvider, 'type' | 'url'>) => `${p.type}|${p.url ?? ''}`

/** Model metadata a provider's `GET /models` gives (OpenRouter: `name`, `context_length`; Anthropic: `display_name`). */
export const AiModelInfo = z.object({ id: z.string(), name: z.string().optional(), contextLength: z.number().int().optional() })
export type AiModelInfo = z.infer<typeof AiModelInfo>

/** `GET /admin/settings/ai/models?provider=<id>[&refresh=1]`: the provider's whole model list, cached by core. */
export const AiModelList = z.object({
  provider: z.string(),
  /** When core fetched the list (ISO), null when it never could. */
  fetchedAt: z.string().nullable(),
  models: z.array(AiModelInfo),
  /** The provider listed more than core keeps (AI_MODELS_KEEP): the rest can still be typed in. */
  truncated: z.boolean(),
  /** The fetch failed (a settings test code); a list fetched earlier may still be returned. */
  code: z.string().optional(),
  /** The list came from the cache (not fetched by this request). */
  cached: z.boolean(),
})
export type AiModelList = z.infer<typeof AiModelList>

/** The most models core keeps per provider (OpenRouter lists about 500 today). */
export const AI_MODELS_KEEP = 5000
