import {
  AI_PRESETS,
  AI_PRESET_IDS,
  ANTHROPIC_PRESET,
  effectivePreset,
  presetBaseUrl,
  splitModelId,
  type AiPresetId,
  type AiProviderSlot,
  type AiRole,
  type SettingView,
} from '@yoda/shared'
import type { FormValue, SectionDraft } from './settings'

/**
 * The AI providers card (System settings > AI, and the setup wizard's optional step): which settings keys each
 * provider slot uses, what the form shows for a slot, and how a choice of preset or role writes those keys. The
 * keys themselves are the same as before presets (plus the preset and the second slot), so the generic draft,
 * save, re-auth and test plumbing of CategorySection carries them unchanged.
 */

export type CompatSlot = Exclude<AiProviderSlot, 'anthropic'>
export const SLOT_KEYS = {
  openai: { preset: 'ai.openaiPreset', baseUrl: 'ai.openaiBaseUrl', key: 'ai.openaiApiKey' },
  custom: { preset: 'ai.customPreset', baseUrl: 'ai.customBaseUrl', key: 'ai.customApiKey' },
} as const satisfies Record<CompatSlot, { preset: string; baseUrl: string; key: string }>
export const ANTHROPIC_KEY = 'ai.anthropicApiKey'
export const ROLE_KEYS = { draft: 'ai.modelDraft', fast: 'ai.modelFast', embed: 'ai.embeddingModel' } as const satisfies Record<AiRole, string>
export const ROLES: AiRole[] = ['draft', 'fast', 'embed']
/** Every key the card draws itself; any other `ai` key falls back to a plain field. */
export const AI_CARD_KEYS = new Set<string>([ANTHROPIC_KEY, ...Object.values(SLOT_KEYS).flatMap(k => Object.values(k)), ...Object.values(ROLE_KEYS)])

/** Order of the preset list: cloud OpenAI first, then the hospital's own servers, the Thai model, the rest. */
export const PRESET_ORDER: readonly AiPresetId[] = AI_PRESET_IDS

const str = (v: FormValue | undefined) => (typeof v === 'string' ? v.trim() : '')

/** A secret is there to use: saved (and not being cleared) or typed in. */
export function secretPresent(views: SettingView[], draft: SectionDraft, key: string): boolean {
  const s = draft.secrets[key]
  if (s?.mode === 'replace' && s.value.trim()) return true
  if (s?.mode === 'clear') return false
  return !!views.find(v => v.key === key)?.secretState?.set
}

export type SlotState = {
  slot: AiProviderSlot
  preset: AiPresetId | null
  /** The base URL the slot talks to (typed, else the preset's fixed one). */
  baseUrl: string | null
  /** Ready to call: a base URL and, unless the preset needs none, a key. */
  configured: boolean
  selfHosted: boolean
  keyNeed: 'required' | 'optional' | 'none'
  /** The extra slot nobody has started on (no type, URL or key): shown as "add a provider". */
  empty: boolean
}

/** What the form currently says about a slot (draft values over the saved ones). */
export function slotState(views: SettingView[], draft: SectionDraft, slot: AiProviderSlot): SlotState {
  if (slot === 'anthropic') {
    const has = secretPresent(views, draft, ANTHROPIC_KEY)
    return { slot, preset: null, baseUrl: 'https://api.anthropic.com', configured: has, selfHosted: false, keyNeed: 'required', empty: false }
  }
  const k = SLOT_KEYS[slot]
  const url = str(draft.values[k.baseUrl]) || null
  const preset = effectivePreset(str(draft.values[k.preset]) || null, url)
  const p = AI_PRESETS[preset]
  const baseUrl = presetBaseUrl(preset, url)
  const keyOk = p.key !== 'required' || secretPresent(views, draft, k.key)
  const empty = slot === 'custom' && !str(draft.values[k.preset]) && !url && !secretPresent(views, draft, k.key)
  return { slot, preset, baseUrl, configured: !empty && !!baseUrl && keyOk, selfHosted: p.selfHosted, keyNeed: p.key, empty }
}

/**
 * The base URL to put in the form when the admin picks a preset. A cloud preset writes its own URL (the key is
 * bound to the URL, so switching provider clears the old provider's key instead of sending it to the new one);
 * OpenAI in the first slot leaves it empty, as installs before presets had it. A self-hosted or `other` preset
 * keeps a URL the admin typed but drops a cloud preset's URL, so the placeholder shows the address form.
 */
export function baseUrlForPreset(slot: CompatSlot, preset: AiPresetId, current: string): string {
  const fixed = AI_PRESETS[preset].baseUrl
  if (fixed) return slot === 'openai' && preset === 'openai' ? '' : fixed
  const cloud = Object.values(AI_PRESETS).some(p => p.baseUrl && p.baseUrl === current.trim().replace(/\/+$/, ''))
  return cloud ? '' : current
}

/** The base URL field is shown: the preset has no fixed URL, or one is set (or locked) anyway. */
export function showBaseUrl(preset: AiPresetId, value: string, locked: boolean): boolean {
  return !AI_PRESETS[preset].baseUrl || (!!value && value.replace(/\/+$/, '') !== AI_PRESETS[preset].baseUrl) || locked
}

/** A role's form value as provider slot and model (`''` / null when off or unset). */
export function roleParts(value: FormValue | undefined): { provider: AiProviderSlot | null; model: string } {
  const v = str(value)
  if (!v || !v.includes(':')) return { provider: null, model: '' }
  const { provider, model } = splitModelId(v)
  return { provider: provider === 'anthropic' || provider === 'openai' || provider === 'custom' ? provider : null, model }
}

export const roleValue = (provider: AiProviderSlot | null, model: string): string => (provider && model.trim() ? `${provider}:${model.trim()}` : '')

/** Suggested model IDs for a role on a slot, then any the last connection test listed (de-duplicated). */
export function modelOptions(slot: AiProviderSlot, preset: AiPresetId | null, role: AiRole, listed: readonly string[] = []): string[] {
  const suggested = slot === 'anthropic' ? ANTHROPIC_PRESET.models[role] : preset ? AI_PRESETS[preset].models[role] : []
  if (slot === 'anthropic' && role === 'embed') return []
  return [...new Set([...suggested, ...listed])]
}

/**
 * The model to fill in when a role moves to another provider: the current one if that provider offers it, else
 * the provider's first suggestion for the role, else empty (the admin types one).
 */
export function modelAfterProviderChange(slot: AiProviderSlot, preset: AiPresetId | null, role: AiRole, current: string, listed: readonly string[] = []): string {
  const options = modelOptions(slot, preset, role, listed)
  if (current && options.includes(current)) return current
  return options[0] ?? ''
}

/** Providers a role can pick: every slot, but no Anthropic for embeddings (it has no embeddings API). */
export function roleProviders(role: AiRole): AiProviderSlot[] {
  return role === 'embed' ? ['openai', 'custom'] : ['anthropic', 'openai', 'custom']
}

/** Short initials for the provider mark (an original monogram, no logos). */
export const PRESET_MARK: Record<AiPresetId | 'anthropic', string> = {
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

/** Model IDs a connection test listed (`detail.ids`), for the model pickers. */
export function listedIds(detail: Record<string, unknown> | undefined): string[] {
  const ids = detail?.ids
  return Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : []
}
