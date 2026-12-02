import { createAnthropic } from '@ai-sdk/anthropic'
import { createOpenAI } from '@ai-sdk/openai'
import {
  AI_EMBEDDING_DIMENSIONS,
  mergeProviders,
  parseProviderKeys,
  providerReady,
  providerSpec,
  splitModelId,
  type ResolvedAiProvider,
} from '@yoda/shared'
import type { EmbeddingModel, LanguageModel, ToolSet } from 'ai'
import type { Config } from '../config.js'

/** Jobs core runs on its own models. */
export type ModelJob = 'draft' | 'fast' | 'embed'
/** The `ai_calls.job` of a call: core's own jobs, usage a runner reported with its result, or a web search fee. */
export type AiJob = ModelJob | 'runner' | 'web'
export const EMBEDDING_DIMENSIONS = AI_EMBEDDING_DIMENSIONS

export type ModelSet = {
  draft: LanguageModel | null
  fast: LanguageModel | null
  embed: EmbeddingModel | null
  /** `provider:model` per job (the provider's id); null when the job has no usable model. */
  ids: Record<ModelJob, string | null>
  /** Jobs on a self-hosted provider (Ollama, vLLM): calls cost 0 and are allowed under a budget. */
  free?: Partial<Record<ModelJob, boolean>>
  /** Jobs whose provider reads images in chat messages (cloud services that do); missing = no. */
  images?: Partial<Record<ModelJob, boolean>>
  /** False when the embedding provider must not be sent `dimensions` (vLLM refuses it); default true. */
  embedDimensions?: boolean
  /**
   * The fast job's provider-native web search (D6), when its provider has one: Anthropic's web search tool, OpenAI's
   * on the Responses API, OpenRouter's web plugin (`:online`). Used by core's `web_search` in a call of its own
   * that sees only the (filtered) query.
   */
  webSearch?: NativeWebSearch | null
}

export type NativeWebSearch = {
  /** `anthropic`, `openai` or `openrouter`: also the key of the per-search fee. */
  kind: 'anthropic' | 'openai' | 'openrouter'
  model: LanguageModel
  /** The provider tool to pass (none for OpenRouter: the `:online` model searches by itself). */
  tools: ToolSet
  /** `provider:model` of the fast job (logged on the ai_calls row). */
  id: string
}

type Warn = (msg: string) => void

export const parseModelId = splitModelId

/** The roles' provider ids, as Config names them. */
export function roleProviderIds(config: Pick<Config, 'aiModelDraft' | 'aiModelFast' | 'aiEmbeddingModel'>): string[] {
  return [config.aiModelDraft, config.aiModelFast, config.aiEmbeddingModel].filter((s): s is string => !!s && s.includes(':')).map((s) => splitModelId(s).provider)
}

/** The providers in effect for a Config: the list (or the pre-1.8.0 slots), keys resolved. */
export function configProviders(config: Config, opts: { anthropicUrl?: string } = {}): ResolvedAiProvider[] {
  return mergeProviders({
    list: config.aiProviders,
    keys: parseProviderKeys(config.aiProviderKeys),
    legacy: config,
    roleProviders: roleProviderIds(config),
    ...(opts.anthropicUrl ? { anthropicUrl: opts.anthropicUrl } : {}),
  })
}

/** Why a provider cannot be used (`unknown`, `disabled`, `no_url`, `no_key`), or null when it can. */
export function providerProblem(p: ResolvedAiProvider | undefined): 'unknown' | 'disabled' | 'no_url' | 'no_key' | null {
  if (!p) return 'unknown'
  if (!p.enabled) return 'disabled'
  if (!p.url) return 'no_url'
  if (!providerReady(p)) return 'no_key'
  return null
}

/**
 * Builds the models of the three roles from the providers. A provider is usable when it is switched on, has a URL
 * and, unless its type needs none (Ollama), a key; a role on an unusable or unknown provider has no model.
 */
export function buildModels(config: Config, warn: Warn = (m) => console.warn(m)): ModelSet {
  const providers = new Map(configProviders(config).map((p) => [p.id, p]))
  const warned = new Set<string>()
  const warnOnce = (id: string, problem: string) => {
    if (warned.has(id)) return
    warned.add(id)
    warn(`AI provider "${id}" is not usable (${problem}): AI jobs configured for it are unavailable`)
  }
  type Client = {
    chat(model: string): LanguageModel
    embedding?(model: string): EmbeddingModel
    search?(model: string): Omit<NativeWebSearch, 'id'> | null
  }
  const clients = new Map<string, Client>()
  const clientOf = (p: ResolvedAiProvider): Client => {
    const known = clients.get(p.id)
    if (known) return known
    let c: Client
    if (providerSpec(p.type).api === 'anthropic') {
      const a = createAnthropic({ apiKey: p.apiKey, ...(p.baseUrl ? { baseURL: `${p.baseUrl}/v1` } : {}) })
      c = {
        chat: (m) => a(m),
        // One search per call: core asks once per query and filters the query first.
        search: (m) => ({ kind: 'anthropic', model: a(m), tools: { web_search: a.tools.webSearch_20250305({ maxUses: 1 }) } }),
      }
    } else {
      // A keyless server (Ollama) ignores the header, but the SDK needs a value (else it reads OPENAI_API_KEY).
      const o = createOpenAI({ apiKey: p.apiKey || 'none', baseURL: p.url ?? undefined })
      c = {
        chat: (m) => o.chat(m),
        embedding: (m) => o.embedding(m),
        search: (m): Omit<NativeWebSearch, 'id'> | null =>
          p.type === 'openai'
            ? { kind: 'openai', model: o.responses(m), tools: { web_search: o.tools.webSearch({}) } }
            : p.type === 'openrouter'
              ? { kind: 'openrouter', model: o.chat(m.endsWith(':online') ? m : `${m}:online`), tools: {} as ToolSet }
              : null,
      }
    }
    clients.set(p.id, c)
    return c
  }

  function resolve<T>(spec: string | undefined, pick: (p: ResolvedAiProvider, model: string) => T | null): { model: T | null; id: string | null; provider: ResolvedAiProvider | null } {
    if (!spec) return { model: null, id: null, provider: null }
    const { provider, model } = parseModelId(spec)
    const p = providers.get(provider)
    const problem = providerProblem(p)
    if (problem) return (warnOnce(provider, problem), { model: null, id: null, provider: null })
    const m = pick(p!, model)
    return m ? { model: m, id: spec, provider: p! } : { model: null, id: null, provider: null }
  }

  const draft = resolve<LanguageModel>(config.aiModelDraft, (p, m) => clientOf(p).chat(m))
  const fast = resolve<LanguageModel>(config.aiModelFast, (p, m) => clientOf(p).chat(m))
  const embed = resolve<EmbeddingModel>(config.aiEmbeddingModel, (p, m) => {
    const c = clientOf(p)
    if (c.embedding) return c.embedding(m)
    warn('AI_EMBEDDING_MODEL: Anthropic has no embedding models; embeddings are disabled')
    return null
  })
  let webSearch: NativeWebSearch | null = null
  if (fast.provider && fast.id) {
    const native = clientOf(fast.provider).search?.(parseModelId(fast.id).model) ?? null
    if (native) webSearch = { ...native, id: fast.id }
  }
  const isFree = (p: ResolvedAiProvider | null) => (p ? providerSpec(p.type).selfHosted : false)
  return {
    draft: draft.model,
    fast: fast.model,
    embed: embed.model,
    ids: { draft: draft.id, fast: fast.id, embed: embed.id },
    free: { draft: isFree(draft.provider), fast: isFree(fast.provider), embed: isFree(embed.provider) },
    images: { draft: !!draft.provider && providerSpec(draft.provider.type).images, fast: !!fast.provider && providerSpec(fast.provider.type).images },
    embedDimensions: embed.provider ? providerSpec(embed.provider.type).sendsDimensions : true,
    webSearch,
  }
}
