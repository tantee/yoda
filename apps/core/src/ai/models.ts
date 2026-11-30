import { createAnthropic } from '@ai-sdk/anthropic'
import { createOpenAI } from '@ai-sdk/openai'
import { AI_EMBEDDING_DIMENSIONS, AI_PRESETS, effectivePreset, presetBaseUrl, splitModelId, type AiPresetId, type AiProviderSlot } from '@yoda/shared'
import type { EmbeddingModel, LanguageModel } from 'ai'
import type { Config } from '../config.js'

/** Jobs core runs on its own models. */
export type ModelJob = 'draft' | 'fast' | 'embed'
/** The `ai_calls.job` of a call: core's own jobs, or usage a runner reported with its result. */
export type AiJob = ModelJob | 'runner'
export const EMBEDDING_DIMENSIONS = AI_EMBEDDING_DIMENSIONS

export type ModelSet = {
  draft: LanguageModel | null
  fast: LanguageModel | null
  embed: EmbeddingModel | null
  /** `provider:model` per job; null when the job has no usable model. */
  ids: Record<ModelJob, string | null>
  /** Jobs on a self-hosted provider (Ollama, vLLM): calls cost 0 and are allowed under a budget. */
  free?: Partial<Record<ModelJob, boolean>>
  /** False when the embedding provider must not be sent `dimensions` (vLLM refuses it); default true. */
  embedDimensions?: boolean
}

type Warn = (msg: string) => void

export const parseModelId = splitModelId

/** One OpenAI-compatible provider slot as Config holds it: its preset in effect, base URL and key. */
export type CompatSlot = { preset: AiPresetId; baseUrl: string | null; apiKey: string | undefined }

/** The `openai` or `custom` slot of a Config. Installs before presets infer the preset from the base URL. */
export function compatSlot(config: Config, slot: Exclude<AiProviderSlot, 'anthropic'>): CompatSlot {
  const [chosen, url, key] =
    slot === 'openai' ? [config.openaiPreset, config.openaiBaseUrl, config.openaiApiKey] : [config.customPreset, config.customBaseUrl, config.customApiKey]
  const preset = effectivePreset(chosen, url)
  return { preset, baseUrl: presetBaseUrl(preset, url), apiKey: key }
}

/** Why a slot cannot be used (the env variable to set), or null when it can. */
export function slotMissing(config: Config, slot: AiProviderSlot): string | null {
  if (slot === 'anthropic') return config.anthropicApiKey ? null : 'ANTHROPIC_API_KEY'
  const c = compatSlot(config, slot)
  if (slot === 'custom' && !c.baseUrl) return 'AI_CUSTOM_BASE_URL'
  if (!c.apiKey && AI_PRESETS[c.preset].key === 'required') return slot === 'openai' ? 'OPENAI_API_KEY' : 'AI_CUSTOM_API_KEY'
  return null
}

/**
 * Builds the models of the three roles from the provider slots. A slot is usable when its key is set (or its
 * preset needs none, e.g. Ollama) and, for `custom`, its base URL is; a role on an unusable slot has no model.
 */
export function buildModels(config: Config, warn: Warn = (m) => console.warn(m)): ModelSet {
  const warned = new Set<string>()
  const warnOnce = (envVar: string) => {
    if (warned.has(envVar)) return
    warned.add(envVar)
    warn(`${envVar} is not set: AI jobs configured for that provider are unavailable`)
  }
  const anthropic = slotMissing(config, 'anthropic') ? null : createAnthropic({ apiKey: config.anthropicApiKey })
  const compat = (slot: 'openai' | 'custom') => {
    if (slotMissing(config, slot)) return null
    const c = compatSlot(config, slot)
    // A keyless server (Ollama) ignores the header, but the SDK needs a value (else it reads OPENAI_API_KEY).
    return { provider: createOpenAI({ apiKey: c.apiKey || 'none', baseURL: c.baseUrl ?? undefined }), preset: c.preset }
  }
  const openai = { openai: compat('openai'), custom: compat('custom') }

  function resolve<T>(spec: string | undefined, pick: (provider: string, model: string) => T | null): { model: T | null; id: string | null; provider: string | null } {
    if (!spec) return { model: null, id: null, provider: null }
    const { provider, model } = parseModelId(spec)
    const missing = provider === 'anthropic' || provider === 'openai' || provider === 'custom' ? slotMissing(config, provider) : 'AI_MODEL_*'
    if (missing) return (warnOnce(missing), { model: null, id: null, provider: null })
    const m = pick(provider, model)
    return m ? { model: m, id: spec, provider } : { model: null, id: null, provider: null }
  }

  const chat = (provider: string, model: string): LanguageModel | null =>
    provider === 'anthropic' ? (anthropic?.(model) ?? null) : (openai[provider as 'openai' | 'custom']?.provider.chat(model) ?? null)

  const draft = resolve<LanguageModel>(config.aiModelDraft, chat)
  const fast = resolve<LanguageModel>(config.aiModelFast, chat)
  const embed = resolve<EmbeddingModel>(config.aiEmbeddingModel, (provider, model) => {
    if (provider !== 'anthropic') return openai[provider as 'openai' | 'custom']?.provider.embedding(model) ?? null
    warn('AI_EMBEDDING_MODEL: Anthropic has no embedding models; embeddings are disabled')
    return null
  })
  const presetOf = (provider: string | null) => (provider === 'openai' || provider === 'custom' ? openai[provider]?.preset : undefined)
  const isFree = (provider: string | null) => {
    const p = presetOf(provider)
    return p ? AI_PRESETS[p].selfHosted : false
  }
  const embedPreset = presetOf(embed.provider)
  return {
    draft: draft.model,
    fast: fast.model,
    embed: embed.model,
    ids: { draft: draft.id, fast: fast.id, embed: embed.id },
    free: { draft: isFree(draft.provider), fast: isFree(fast.provider), embed: isFree(embed.provider) },
    embedDimensions: embedPreset ? AI_PRESETS[embedPreset].sendsDimensions : true,
  }
}
