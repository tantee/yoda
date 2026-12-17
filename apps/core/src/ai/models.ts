import { createAnthropic } from '@ai-sdk/anthropic'
import { createOpenAI } from '@ai-sdk/openai'
import { createOpenAICompatible } from '@ai-sdk/openai-compatible'
import {
  AI_EMBEDDING_DIMENSIONS,
  mergeProviders,
  parseProviderKeys,
  providerReady,
  providerSpec,
  splitModelId,
  type AiProviderType,
  type ReasoningLevel,
  type ResolvedAiProvider,
} from '@yoda/shared'
import type { EmbeddingModel, LanguageModel, ToolSet } from 'ai'
import type { Config } from '../config.js'

/**
 * Jobs core runs on its own models. `deep` (1.91.0): heavy one-shot generation (mock UI sketches, system designs, the
 * SRS and design document) on the strongest model; unset, it is the draft model (`ModelSet.deepFallback`).
 */
export type ModelJob = 'draft' | 'fast' | 'deep' | 'embed'
/** The chat jobs (every job but `embed`). */
export type ChatJob = Exclude<ModelJob, 'embed'>
/** The `ai_calls.job` of a call: core's own jobs, usage a runner reported with its result, or a web search fee. */
export type AiJob = ModelJob | 'runner' | 'web'
export const EMBEDDING_DIMENSIONS = AI_EMBEDDING_DIMENSIONS

export type ModelSet = {
  draft: LanguageModel | null
  fast: LanguageModel | null
  /** Missing (a set built by hand): the draft model's, as when no deep model is set (`deepOrDraft`). */
  deep?: LanguageModel | null
  embed: EmbeddingModel | null
  /** The deep job runs on the draft model: no deep model is set (or its provider is not usable). */
  deepFallback?: boolean
  /**
   * The same set with the deep job on another model (a project's own deep model, 1.91.0), or null when `spec` names
   * no usable provider (the gateway then fails the call, never using another provider). Memoized per spec.
   */
  withDeep?: (spec: string) => ModelSet | null
  /** `provider:model` per job (the provider's id); null when the job has no usable model. Deep: see `deep`. */
  ids: Record<Exclude<ModelJob, 'deep'>, string | null> & { deep?: string | null }
  /** Jobs on a self-hosted provider (Ollama, vLLM): calls cost 0 and are allowed under a budget. */
  free?: Partial<Record<ModelJob, boolean>>
  /**
   * Where each job's calls go: the provider's id and type and the URL it talks to (HR AI checks the host itself,
   * not only the type, D7). Missing for a job without a usable model.
   */
  endpoints?: Partial<Record<ModelJob, ModelEndpoint>>
  /**
   * The draft model again, on a client whose fetch refuses redirects (HR AI, security review N1): the host HR AI
   * checked is the host that gets the text, so a self-hosted URL cannot bounce the request to a cloud service.
   */
  noRedirect?: Partial<Record<'draft', LanguageModel>>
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
  /**
   * Chat jobs whose model has provider-native reasoning (1.41.0), with the most its provider allows (the provider's
   * `reasoning` setting; missing = none: the provider is off, or the provider type or model has no reasoning).
   */
  reasoning?: Partial<Record<ChatJob, ReasoningLevel>>
  /** The API family that reasoning goes through, per job (its provider options differ). */
  reasoningKinds?: Partial<Record<ChatJob, ReasoningKind>>
  /** A job's model to use when reasoning is on, where it differs (OpenAI: the Responses API, for summaries with tools). */
  reasoningModels?: Partial<Record<ChatJob, LanguageModel>>
  /** Whether a job's reasoning text may be shown: false where the model returns its raw thinking, not a summary. */
  reasoningShown?: Partial<Record<ChatJob, boolean>>
}

const normalized = new WeakMap<object, object>()

/** `o` with a `deep` entry that reads its `draft` entry live; memoized per object. */
function draftAsDeep<T extends object>(o: T): T {
  let v = normalized.get(o) as T | undefined
  if (!v) {
    v = Object.create(o, { deep: { get: () => (o as { draft?: unknown }).draft, enumerable: true } }) as T
    normalized.set(o, v)
  }
  return v
}

/**
 * The set with the deep job read from the draft job where it has none of its own (a set built by hand, as tests do;
 * `buildModels` fills it already). A live view, not a copy: a later change to the set shows through. The gateway reads
 * every set through this.
 */
export function deepOrDraft(m: ModelSet): ModelSet {
  if (m.deep !== undefined && m.ids.deep !== undefined) return m
  let v = normalized.get(m) as ModelSet | undefined
  if (v) return v
  const live = (key: keyof ModelSet) => ({
    get: () => {
      const inner = m[key]
      return inner && typeof inner === 'object' && 'draft' in inner ? draftAsDeep(inner) : inner
    },
    enumerable: true,
  })
  v = Object.create(m, {
    deep: { get: () => m.draft, enumerable: true },
    deepFallback: { value: true, enumerable: true },
    ids: live('ids'),
    free: live('free'),
    endpoints: live('endpoints'),
    images: live('images'),
    reasoning: live('reasoning'),
    reasoningKinds: live('reasoningKinds'),
    reasoningModels: live('reasoningModels'),
    reasoningShown: live('reasoningShown'),
  }) as ModelSet
  normalized.set(m, v)
  return v
}

/** A job's provider as HR AI sees it: never the key. */
export type ModelEndpoint = { provider: string; type: AiProviderType; url: string | null; selfHostedType: boolean }

/** The API family a job's reasoning goes through: each takes its own parameters. */
export type ReasoningKind = 'anthropic' | 'openai' | 'openrouter'

/**
 * Which provider-native reasoning a model has, by its provider type and id: Anthropic extended / adaptive thinking
 * (Claude 3.7 Sonnet and Claude 4 and later), OpenAI reasoning effort (o-series, GPT-5 and later, not the `-chat`
 * models), and OpenRouter's unified `reasoning` parameter (1.47.1: every model there; OpenRouter ignores it for
 * models that do not reason, and DeepSeek and others reason by default, so its effort must be set). Other
 * OpenAI-compatible services get none: their parameters differ, and sending them may fail the call.
 */
export function reasoningKind(type: AiProviderType, model: string): ReasoningKind | null {
  const m = model.toLowerCase()
  if (type === 'anthropic') return /^claude-(?:3-7-sonnet|(?:opus|sonnet|haiku|fable)-(?:[4-9]|\d{2}))/.test(m) ? 'anthropic' : null
  if (type === 'openai') return /^(?:o[1-9]|gpt-(?:[5-9]|\d{2}))/.test(m) && !/-chat\b/.test(m) ? 'openai' : null
  if (type === 'openrouter') return 'openrouter'
  return null
}

/**
 * Whether the reasoning text a model returns is a summary people may read: OpenAI reasoning summaries and Claude 4
 * and later (summarized thinking) are; Claude 3.7 Sonnet returns its full raw thinking, which is never shown or kept,
 * and so may any model behind OpenRouter (DeepSeek returns its raw chain of thought).
 */
export function reasoningSummarized(kind: ReasoningKind, model: string): boolean {
  if (kind === 'openrouter') return false
  return !(kind === 'anthropic' && /^claude-3-7-sonnet/.test(model.toLowerCase()))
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
export function roleProviderIds(config: Pick<Config, 'aiModelDraft' | 'aiModelFast' | 'aiModelDeep' | 'aiEmbeddingModel'>): string[] {
  return [config.aiModelDraft, config.aiModelFast, config.aiModelDeep, config.aiEmbeddingModel].filter((s): s is string => !!s && s.includes(':')).map((s) => splitModelId(s).provider)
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

/** fetch that fails on any redirect instead of following it (HR AI's draft calls, N1). */
export const noRedirectFetch: typeof fetch = (input, init) => fetch(input, { ...init, redirect: 'error' })

/**
 * Builds the models of the four roles from the providers. A provider is usable when it is switched on, has a URL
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
    reasoning?(model: string): LanguageModel
    embedding?(model: string): EmbeddingModel
    search?(model: string): Omit<NativeWebSearch, 'id'> | null
  }
  const clients = new Map<string, Client>()
  const clientOf = (p: ResolvedAiProvider, strict = false): Client => {
    const key = strict ? `${p.id}\u0000strict` : p.id
    const known = clients.get(key)
    if (known) return known
    const fetchOpt = strict ? { fetch: noRedirectFetch } : {}
    let c: Client
    if (providerSpec(p.type).api === 'anthropic') {
      const a = createAnthropic({ apiKey: p.apiKey, ...(p.baseUrl ? { baseURL: `${p.baseUrl}/v1` } : {}), ...fetchOpt })
      c = {
        chat: (m) => a(m),
        // One search per call: core asks once per query and filters the query first.
        search: (m) => ({ kind: 'anthropic', model: a(m), tools: { web_search: a.tools.webSearch_20250305({ maxUses: 1 }) } }),
      }
    } else {
      // A keyless server (Ollama) ignores the header, but the SDK needs a value (else it reads OPENAI_API_KEY).
      const o = createOpenAI({ apiKey: p.apiKey || 'none', baseURL: p.url ?? undefined, ...fetchOpt })
      // Other OpenAI-compatible services (OpenRouter, DeepSeek, vLLM, Ollama, ...) chat through the compatible client
      // (1.47.1): it reads the reasoning they return beside the answer (`reasoning_content` / `reasoning`, which
      // OpenAI's client drops, so a step that only reasoned looked empty), sends it back on tool steps (DeepSeek's
      // thinking mode needs it) and passes provider options (OpenRouter's `reasoning`) into the request body.
      const compatible =
        p.type === 'openai' ? null : createOpenAICompatible({ name: p.type, apiKey: p.apiKey || 'none', baseURL: p.url ?? '', includeUsage: true, ...fetchOpt })
      c = {
        chat: (m) => (compatible ? compatible.chatModel(m) : o.chat(m)),
        // Reasoning with tools, and its summaries, need the Responses API (Chat Completions drops one or the other).
        ...(p.type === 'openai' ? { reasoning: (m: string) => o.responses(m) } : {}),
        embedding: (m) => o.embedding(m),
        search: (m): Omit<NativeWebSearch, 'id'> | null =>
          p.type === 'openai'
            ? { kind: 'openai', model: o.responses(m), tools: { web_search: o.tools.webSearch({}) } }
            : p.type === 'openrouter'
              ? { kind: 'openrouter', model: o.chat(m.endsWith(':online') ? m : `${m}:online`), tools: {} as ToolSet }
              : null,
      }
    }
    clients.set(key, c)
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

  const chat = (p: ResolvedAiProvider, m: string) => clientOf(p).chat(m)
  const draft = resolve<LanguageModel>(config.aiModelDraft, chat)
  const fast = resolve<LanguageModel>(config.aiModelFast, chat)
  // Deep unset (or on a provider that is not usable): the draft model does the deep job.
  const deepOwn = resolve<LanguageModel>(config.aiModelDeep, chat)
  const deepFallback = !deepOwn.model
  const deep = deepFallback ? draft : deepOwn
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
  const reasoning: ModelSet['reasoning'] = {}
  const reasoningKinds: ModelSet['reasoningKinds'] = {}
  const reasoningModels: ModelSet['reasoningModels'] = {}
  const reasoningShown: ModelSet['reasoningShown'] = {}
  type Resolved = { model: LanguageModel | null; id: string | null; provider: ResolvedAiProvider | null }
  /** A chat job's reasoning (into the maps given). */
  const reasoningOf = (job: ChatJob, r: Resolved, into: Pick<ModelSet, 'reasoning' | 'reasoningKinds' | 'reasoningModels' | 'reasoningShown'>) => {
    // A list saved before 1.41.0 has no setting: the default (no ceiling below high).
    const ceiling = r.provider?.reasoning ?? 'high'
    if (!r.provider || !r.id || ceiling === 'off') return
    const model = parseModelId(r.id).model
    const kind = reasoningKind(r.provider.type, model)
    if (!kind) return
    into.reasoning![job] = ceiling
    into.reasoningKinds![job] = kind
    into.reasoningShown![job] = reasoningSummarized(kind, model)
    const rm = clientOf(r.provider).reasoning?.(model)
    if (rm) into.reasoningModels![job] = rm
  }
  for (const [job, r] of [['draft', draft], ['fast', fast], ['deep', deep]] as const) reasoningOf(job, r, { reasoning, reasoningKinds, reasoningModels, reasoningShown })
  const isFree = (p: ResolvedAiProvider | null) => (p ? providerSpec(p.type).selfHosted : false)
  const endpointOf = (p: ResolvedAiProvider): ModelEndpoint => ({ provider: p.id, type: p.type, url: p.url, selfHostedType: providerSpec(p.type).selfHosted })
  const imagesOf = (r: Resolved) => !!r.provider && providerSpec(r.provider.type).images
  const set: ModelSet = {
    draft: draft.model,
    fast: fast.model,
    deep: deep.model,
    embed: embed.model,
    deepFallback,
    ids: { draft: draft.id, fast: fast.id, deep: deep.id, embed: embed.id },
    free: { draft: isFree(draft.provider), fast: isFree(fast.provider), deep: isFree(deep.provider), embed: isFree(embed.provider) },
    noRedirect: draft.provider && draft.id ? { draft: clientOf(draft.provider, true).chat(parseModelId(draft.id).model) } : {},
    endpoints: Object.fromEntries(
      ([['draft', draft.provider], ['fast', fast.provider], ['deep', deep.provider], ['embed', embed.provider]] as const).flatMap(([job, p]) => (p ? [[job, endpointOf(p)]] : [])),
    ),
    images: { draft: imagesOf(draft), fast: imagesOf(fast), deep: imagesOf(deep) },
    embedDimensions: embed.provider ? providerSpec(embed.provider.type).sendsDimensions : true,
    webSearch,
    reasoning,
    reasoningKinds,
    reasoningModels,
    reasoningShown,
  }
  // A project's own deep model (1.91.0): the set again, with only the deep job's entries replaced.
  const overlays = new Map<string, ModelSet | null>()
  set.withDeep = (spec) => {
    if (spec === set.ids.deep && !deepFallback) return set
    if (overlays.has(spec)) return overlays.get(spec)!
    const r = resolve<LanguageModel>(spec, chat)
    let out: ModelSet | null = null
    if (r.model && r.provider) {
      const maps = {
        reasoning: { ...reasoning },
        reasoningKinds: { ...reasoningKinds },
        reasoningModels: { ...reasoningModels },
        reasoningShown: { ...reasoningShown },
      }
      for (const m of Object.values(maps)) delete (m as Record<string, unknown>).deep
      reasoningOf('deep', r, maps)
      out = {
        ...set,
        ...maps,
        deep: r.model,
        deepFallback: false,
        ids: { ...set.ids, deep: r.id },
        free: { ...set.free, deep: isFree(r.provider) },
        endpoints: { ...set.endpoints, deep: endpointOf(r.provider) },
        images: { ...set.images, deep: imagesOf(r) },
      }
    }
    overlays.set(spec, out)
    return out
  }
  return set
}
