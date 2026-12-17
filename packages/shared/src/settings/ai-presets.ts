import { z } from 'zod'

/**
 * AI provider presets (Admin > System settings > AI). Core and the portal share them: the portal draws the
 * provider cards and the model suggestions from them, core decides how to talk to each provider (the token
 * parameter of a test completion, whether embeddings take `dimensions`, whether calls are free).
 *
 * Since 1.8.0 providers are a list (`ai-providers.ts`); a preset is a provider's type. Before 1.8.0 three provider
 * slots existed, each with its own settings keys; they live on as the providers `anthropic`, `openai` and `custom`
 * (env variables still set them):
 * - `anthropic`: the Anthropic API (`ai.anthropicApiKey`).
 * - `openai`: OpenAI, or any OpenAI-compatible server (`ai.openaiApiKey`, `ai.openaiBaseUrl`, `ai.openaiPreset`).
 *   This is the slot installs before presets used for both, so a stored or env `OPENAI_BASE_URL` keeps working: the
 *   preset is inferred from it when `ai.openaiPreset` is not set (`inferPreset`).
 * - `custom`: a second OpenAI-compatible server (`ai.customApiKey`, `ai.customBaseUrl`, `ai.customPreset`), so
 *   an install can use, say, Anthropic for drafting and a local Ollama for embeddings.
 *
 * Base URLs and model IDs were checked against each provider's documentation on 2026-11-30. Model suggestions
 * are only suggestions: any model ID the server serves can be typed in, and the connection test lists them.
 */

/** @deprecated The pre-1.8.0 slots; see `LEGACY_PROVIDER_IDS`. */
export const AI_PROVIDER_SLOTS = ['anthropic', 'openai', 'custom'] as const
export type AiProviderSlot = (typeof AI_PROVIDER_SLOTS)[number]

export const AI_PRESET_IDS = ['openai', 'ollama', 'vllm', 'typhoon', 'openrouter', 'deepseek', 'groq', 'together', 'gemini', 'other'] as const
export const AiPresetId = z.enum(AI_PRESET_IDS)
export type AiPresetId = z.infer<typeof AiPresetId>

/**
 * The jobs core runs on its own models; `embed` is the embedding role. `deep` (1.91.0) is for heavy one-shot
 * generation (mock UI sketches, system designs, the SRS and design document): the strongest model, unset = draft's.
 */
export type AiRole = 'draft' | 'fast' | 'deep' | 'embed'
/** Every role, in the order the settings page shows them. */
export const AI_ROLES = ['draft', 'fast', 'deep', 'embed'] as const satisfies readonly AiRole[]

/** The dimension knowledge vectors are stored with (the `knowledge_chunks.embedding` column). */
export const AI_EMBEDDING_DIMENSIONS = 1024

export type AiPreset = {
  id: AiPresetId
  /** Fixed API base URL of a cloud service; null for self-hosted servers and `other` (the admin types it). */
  baseUrl: string | null
  /** Placeholder of the base URL field (self-hosted: the address form on the hospital network). */
  urlExample: string
  /** `none`: the server takes no key (a dummy is sent); `optional`: only when the server is set up with one. */
  key: 'required' | 'optional' | 'none'
  /** Runs on the hospital's own machines: prompts and patient data stay inside the hospital. Calls cost nothing. */
  selfHosted: boolean
  /** Embedding requests carry `dimensions: 1024` (the server documents it; elsewhere it can be refused). */
  sendsDimensions: boolean
  /**
   * Chat messages may carry images (the service's chat models read them). False where it depends on the model a
   * hospital runs (self-hosted servers, `other`): the secretary then names the image instead of sending it.
   */
  images: boolean
  /** The output-limit parameter of a chat completion (OpenAI deprecated `max_tokens`). */
  tokenParam: 'max_completion_tokens' | 'max_tokens'
  /**
   * Suggested model IDs per role, best first (`deep`: the strongest); an empty `embed` means no 1024-dimension model is
   * known there, an empty `deep` that the draft model is the strongest known (deep unset falls back to draft).
   */
  models: Record<AiRole, string[]>
  /** Where an admin gets a key or finds the model IDs (shown as a link). */
  keyUrl?: string
  docsUrl: string
}

export const ANTHROPIC_PRESET = {
  docsUrl: 'https://docs.claude.com/en/docs/about-claude/models/overview',
  keyUrl: 'https://console.anthropic.com/settings/keys',
  models: {
    draft: ['claude-opus-5-5', 'claude-sonnet-5-5'],
    fast: ['claude-haiku-5-5', 'claude-sonnet-5-5'],
    // Strongest first (1.91.0): Opus for the heavy one-shot work (only priced models: a budget refuses others).
    deep: ['claude-opus-5-5', 'claude-sonnet-5-5'],
    // Anthropic has no embeddings API.
    embed: [] as string[],
  },
} as const

export const AI_PRESETS: Record<AiPresetId, AiPreset> = {
  openai: {
    id: 'openai',
    images: true,
    baseUrl: 'https://api.openai.com/v1',
    urlExample: 'https://api.openai.com/v1',
    key: 'required',
    selfHosted: false,
    sendsDimensions: true,
    tokenParam: 'max_completion_tokens',
    models: { draft: ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra'], fast: ['gpt-6-luna', 'gpt-6.1-terra'], deep: ['gpt-6.2-sol', 'gpt-6.2-astra'], embed: ['text-embedding-3-small', 'text-embedding-3-large'] },
    keyUrl: 'https://platform.openai.com/api-keys',
    docsUrl: 'https://developers.openai.com/api/docs/models',
  },
  ollama: {
    id: 'ollama',
    images: false,
    baseUrl: null,
    urlExample: 'http://192.168.1.20:11434/v1',
    key: 'none',
    selfHosted: true,
    sendsDimensions: true,
    tokenParam: 'max_tokens',
    // bge-m3 and qwen3-embedding:0.6b both give 1024-dimension vectors and read Thai.
    models: { draft: ['qwen3.6:27b', 'llama3.3:70b', 'qwen3:32b'], fast: ['qwen3.5:9b', 'qwen3:8b', 'llama3.1:8b'], deep: ['llama3.3:70b', 'qwen3.6:27b'], embed: ['bge-m3', 'qwen3-embedding:0.6b'] },
    docsUrl: 'https://docs.ollama.com/api/openai-compatibility',
  },
  vllm: {
    id: 'vllm',
    images: false,
    baseUrl: null,
    urlExample: 'http://192.168.1.20:8000/v1',
    key: 'optional',
    selfHosted: true,
    // vLLM refuses `dimensions` for models without Matryoshka support (bge-m3 among them).
    sendsDimensions: false,
    tokenParam: 'max_tokens',
    models: {
      draft: ['Qwen/Qwen3-32B', 'typhoon-ai/typhoon2.5-qwen3-30b-a3b', 'meta-llama/Llama-3.3-70B-Instruct'],
      fast: ['typhoon-ai/typhoon2.5-qwen3-30b-a3b', 'Qwen/Qwen3-32B'],
      deep: ['meta-llama/Llama-3.3-70B-Instruct', 'Qwen/Qwen3-32B'],
      embed: ['BAAI/bge-m3', 'Qwen/Qwen3-Embedding-0.6B'],
    },
    docsUrl: 'https://docs.vllm.ai/en/latest/serving/online_serving/',
  },
  typhoon: {
    id: 'typhoon',
    images: false,
    baseUrl: 'https://api.opentyphoon.ai/v1',
    urlExample: 'https://api.opentyphoon.ai/v1',
    key: 'required',
    selfHosted: false,
    sendsDimensions: false,
    tokenParam: 'max_tokens',
    models: { draft: ['typhoon-v2.5-30b-a3b-instruct', 'typhoon-v2.1-12b-instruct'], fast: ['typhoon-v2.1-12b-instruct', 'typhoon-v2.5-30b-a3b-instruct'], deep: ['typhoon-v2.5-30b-a3b-instruct'], embed: [] },
    keyUrl: 'https://playground.opentyphoon.ai/settings/api-key',
    docsUrl: 'https://docs.opentyphoon.ai/en/models/',
  },
  openrouter: {
    id: 'openrouter',
    images: true,
    baseUrl: 'https://openrouter.ai/api/v1',
    urlExample: 'https://openrouter.ai/api/v1',
    key: 'required',
    selfHosted: false,
    sendsDimensions: false,
    tokenParam: 'max_tokens',
    // Model IDs are `vendor/model` slugs from openrouter.ai/models; the test lists what the key can use.
    models: { draft: ['~anthropic/claude-sonnet-latest'], fast: [], deep: [], embed: [] },
    keyUrl: 'https://openrouter.ai/settings/keys',
    docsUrl: 'https://openrouter.ai/docs/quickstart',
  },
  deepseek: {
    id: 'deepseek',
    images: false,
    baseUrl: 'https://api.deepseek.com',
    urlExample: 'https://api.deepseek.com',
    key: 'required',
    selfHosted: false,
    sendsDimensions: false,
    tokenParam: 'max_tokens',
    models: { draft: ['deepseek-v4-pro', 'deepseek-flash'], fast: ['deepseek-flash'], deep: ['deepseek-v4-pro'], embed: [] },
    keyUrl: 'https://platform.deepseek.com/api_keys',
    docsUrl: 'https://api-docs.deepseek.com/',
  },
  groq: {
    id: 'groq',
    images: false,
    baseUrl: 'https://api.groq.com/openai/v1',
    urlExample: 'https://api.groq.com/openai/v1',
    key: 'required',
    selfHosted: false,
    sendsDimensions: false,
    tokenParam: 'max_tokens',
    models: { draft: ['openai/gpt-oss-120b', 'llama-3.3-70b-versatile'], fast: ['llama-3.1-8b-instant', 'openai/gpt-oss-20b'], deep: ['openai/gpt-oss-120b'], embed: [] },
    keyUrl: 'https://console.groq.com/keys',
    docsUrl: 'https://console.groq.com/docs/models',
  },
  together: {
    id: 'together',
    images: false,
    baseUrl: 'https://api.together.ai/v1',
    urlExample: 'https://api.together.ai/v1',
    key: 'required',
    selfHosted: false,
    sendsDimensions: false,
    tokenParam: 'max_tokens',
    // No serverless embedding models (dedicated endpoints only).
    models: { draft: ['Qwen/Qwen3.7-Plus', 'deepseek-ai/DeepSeek-V4.1-Flash'], fast: ['Qwen/Qwen3.5-9B'], deep: ['Qwen/Qwen3.7-Plus'], embed: [] },
    keyUrl: 'https://api.together.ai/settings/api-keys',
    docsUrl: 'https://docs.together.ai/docs/serverless-models',
  },
  gemini: {
    id: 'gemini',
    images: true,
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    urlExample: 'https://generativelanguage.googleapis.com/v1beta/openai',
    key: 'required',
    selfHosted: false,
    // The compatibility layer does not document `dimensions`; Gemini's embeddings are not 1024 wide by default.
    sendsDimensions: false,
    tokenParam: 'max_tokens',
    models: { draft: ['gemini-3.8-flash', 'gemini-3.6-flash'], fast: ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'], deep: ['gemini-3.8-flash'], embed: [] },
    keyUrl: 'https://aistudio.google.com/apikey',
    docsUrl: 'https://ai.google.dev/gemini-api/docs/openai',
  },
  other: {
    id: 'other',
    images: false,
    baseUrl: null,
    urlExample: 'https://llm.example.org/v1',
    key: 'optional',
    selfHosted: false,
    // As before presets existed: an OpenAI-compatible gateway got `dimensions` too.
    sendsDimensions: true,
    tokenParam: 'max_tokens',
    models: { draft: [], fast: [], deep: [], embed: [] },
    docsUrl: 'https://developers.openai.com/api/reference',
  },
}

const HOST_PRESETS: [RegExp, AiPresetId][] = [
  [/^api\.openai\.com$/, 'openai'],
  [/^api\.opentyphoon\.ai$/, 'typhoon'],
  [/^openrouter\.ai$/, 'openrouter'],
  [/^api\.deepseek\.com$/, 'deepseek'],
  [/^api\.groq\.com$/, 'groq'],
  [/^(us-)?api\.together\.(ai|xyz)$/, 'together'],
  [/^generativelanguage\.googleapis\.com$/, 'gemini'],
]

/**
 * The preset of an OpenAI-compatible slot whose preset was never chosen (installs before presets, or env-only
 * installs): no base URL is OpenAI itself, a known cloud host is its preset, port 11434 is Ollama, and anything
 * else is `other`. Only the presentation and the free/`dimensions` choices follow from it; the URL is unchanged.
 */
export function inferPreset(baseUrl: string | null | undefined): AiPresetId {
  if (!baseUrl) return 'openai'
  let u: URL
  try {
    u = new URL(baseUrl)
  } catch {
    return 'other'
  }
  const host = u.hostname.toLowerCase()
  for (const [re, id] of HOST_PRESETS) if (re.test(host)) return id
  if (u.port === '11434') return 'ollama'
  return 'other'
}

/** The preset in effect for an OpenAI-compatible slot: the chosen one, else the one its base URL suggests. */
export function effectivePreset(chosen: string | null | undefined, baseUrl: string | null | undefined): AiPresetId {
  const parsed = AiPresetId.safeParse(chosen)
  return parsed.success ? parsed.data : inferPreset(baseUrl)
}

/** The base URL an OpenAI-compatible slot talks to: the typed one, else the preset's fixed one. */
export function presetBaseUrl(preset: AiPresetId, baseUrl: string | null | undefined): string | null {
  return baseUrl || AI_PRESETS[preset].baseUrl
}

/** `provider:model` → its parts; the provider is a slot name. */
export function splitModelId(id: string): { provider: string; model: string } {
  const i = id.indexOf(':')
  return { provider: id.slice(0, i), model: id.slice(i + 1) }
}

/**
 * A model id that looks like an embedding (or reranking, speech, image) model rather than a chat model (1.87.1): the
 * provider test picks a chat model from a server's list with it when no role on that provider chose one. A guess
 * from the name only (`BAAI/bge-m3`, `text-embedding-3-small`, `nvidia/nv-embedqa-e5-v5`, `intfloat/e5-large`).
 */
export function looksLikeEmbeddingModel(model: string): boolean {
  const name = model.trim().toLowerCase().split('/').at(-1)!
  return /embed|rerank|(?:^|[-_.:])(?:bge|e5|gte|minilm|mpnet|whisper|tts|clip|dall-e)(?:$|[-_.:])/.test(name)
}

export const isAiProviderSlot = (s: string): s is AiProviderSlot => (AI_PROVIDER_SLOTS as readonly string[]).includes(s)

/**
 * Models known to think at length before they answer (1.47.1): DeepSeek reasoners, R1 and "pro" models, QwQ and other
 * `-thinking` / `-reasoner` / `-r1` ids, OpenAI o-series. On a chat role their thinking shares the output limit with
 * the answer and makes replies slow, so the settings page says so. A hint only: any model may be chosen.
 */
export function isReasoningHeavyModel(model: string): boolean {
  const m = model.trim().toLowerCase().replace(/^~/, '')
  if (!m) return false
  const name = m.split('/').at(-1)!
  return /deepseek-(?:r\d|reasoner|pro)|qwq|thinking|reasoner|(?:^|[-_.])r1(?:$|[-_.:])|magistral/.test(name) || /^o[1-9](?:$|-)/.test(name)
}
