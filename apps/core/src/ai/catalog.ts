import { createHash } from 'node:crypto'
import { AI_MODELS_KEEP, providerSpec, type AiModelInfo, type AiModelList, type ResolvedAiProvider } from '@yoda/shared'
import { OutboundError, safeFetch, type OutboundPolicy } from '../settings/outbound.js'

/**
 * A provider's whole model list (Admin > System settings > AI, the model pickers). `GET /models` may be large:
 * OpenRouter's catalog is several MB of JSON (about 500 models, each with a description and pricing), and
 * Together's, Groq's and OpenAI's grow too. This call alone may read up to 16 MB and take 30 s; every other request
 * keeps safeOutbound's defaults. Only the id, the provider's display name and the context length are kept, for up
 * to AI_MODELS_KEEP models.
 *
 * Core keeps the last list of each saved provider in memory (per instance), with when it was fetched; the
 * settings page shows it and fetches again only when the admin asks (or the provider's type, URL or key changed).
 */

export const MODELS_MAX_BYTES = 16 * 1024 * 1024
export const MODELS_TIMEOUT_MS = 30_000
const ID_MAX = 200
const NAME_MAX = 120

/** A list that could not be read: a settings test code (`auth_rejected`, `http_502`, `invalid_response`). */
export class ModelListError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

export function providerHeaders(p: Pick<ResolvedAiProvider, 'type' | 'apiKey'>): Record<string, string> {
  if (providerSpec(p.type).api === 'anthropic') return { 'x-api-key': p.apiKey ?? '', 'anthropic-version': '2023-06-01' }
  return p.apiKey ? { authorization: `Bearer ${p.apiKey}` } : {}
}

const num = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined)

/** The models of a `GET /models` body: `{ data: [...] }` (OpenAI, Anthropic, OpenRouter) or a bare array (Together). */
export function parseModelList(body: unknown): { models: AiModelInfo[]; total: number } {
  const data = Array.isArray(body) ? body : (body as { data?: unknown } | null)?.data
  if (!Array.isArray(data)) throw new ModelListError('invalid_response')
  const seen = new Set<string>()
  const models: AiModelInfo[] = []
  for (const raw of data) {
    const m = raw as { id?: unknown; name?: unknown; display_name?: unknown; context_length?: unknown; context_window?: unknown; top_provider?: { context_length?: unknown } } | null
    const id = m?.id
    if (typeof id !== 'string' || !id || id.length > ID_MAX || seen.has(id)) continue
    seen.add(id)
    const nameRaw = typeof m?.name === 'string' ? m.name : typeof m?.display_name === 'string' ? m.display_name : undefined
    const name = nameRaw && nameRaw !== id ? nameRaw.slice(0, NAME_MAX) : undefined
    const contextLength = num(m?.context_length) ?? num(m?.context_window) ?? num(m?.top_provider?.context_length)
    models.push({ id, ...(name ? { name } : {}), ...(contextLength ? { contextLength } : {}) })
  }
  const total = models.length
  models.sort((a, b) => a.id.localeCompare(b.id))
  return { models: models.slice(0, AI_MODELS_KEEP), total }
}

/**
 * Fetches a provider's models (free: no tokens). Null when an OpenAI-compatible server has no models endpoint
 * (404). A rejected key is `auth_rejected`; a refused or unreachable server an OutboundError.
 */
export async function fetchModelList(p: ResolvedAiProvider, policy: OutboundPolicy): Promise<{ models: AiModelInfo[]; total: number } | null> {
  if (!p.url) throw new ModelListError('not_configured')
  const anthropic = providerSpec(p.type).api === 'anthropic'
  const url = anthropic ? `${p.url}/v1/models?limit=1000` : `${p.url}/models`
  const res = await safeFetch(url, { headers: providerHeaders(p), policy, maxBytes: MODELS_MAX_BYTES, timeoutMs: MODELS_TIMEOUT_MS })
  if (res.status === 404 && !anthropic) return null
  if (res.status === 401 || res.status === 403) throw new ModelListError('auth_rejected')
  if (res.status < 200 || res.status >= 300) throw new ModelListError(`http_${res.status}`)
  let body: unknown
  try {
    body = JSON.parse(res.body)
  } catch {
    throw new ModelListError('invalid_response')
  }
  return parseModelList(body)
}

type Cached = { fp: string; fetchedAt: Date; models: AiModelInfo[]; truncated: boolean }

/** Which server and key a list belongs to: another type, URL or key is another list. Never the key itself. */
const fingerprintOf = (p: ResolvedAiProvider) => createHash('sha256').update(`${p.type}\n${p.url ?? ''}\n${p.apiKey ?? ''}`).digest('hex')

export class ModelCatalog {
  private cache = new Map<string, Cached>()

  constructor(private readonly now: () => Date = () => new Date()) {}

  /** Keeps a list fetched elsewhere (a provider test of a saved provider). */
  put(p: ResolvedAiProvider, list: { models: AiModelInfo[]; total: number }): void {
    this.cache.set(p.id, { fp: fingerprintOf(p), fetchedAt: this.now(), models: list.models, truncated: list.total > list.models.length })
  }

  /** The cached list, else a fresh one; `refresh` always fetches. A failed fetch keeps (and returns) the old list. */
  async list(p: ResolvedAiProvider, policy: OutboundPolicy, opts: { refresh?: boolean } = {}): Promise<AiModelList> {
    const fp = fingerprintOf(p)
    const hit = this.cache.get(p.id)
    const usable = hit && hit.fp === fp ? hit : undefined
    const view = (c: Cached, cached: boolean, code?: string): AiModelList => ({
      provider: p.id,
      fetchedAt: c.fetchedAt.toISOString(),
      models: c.models,
      truncated: c.truncated,
      cached,
      ...(code ? { code } : {}),
    })
    if (usable && !opts.refresh) return view(usable, true)
    try {
      const r = await fetchModelList(p, policy)
      if (!r) return { provider: p.id, fetchedAt: this.now().toISOString(), models: [], truncated: false, cached: false, code: 'models_unlisted' }
      this.put(p, r)
      return view(this.cache.get(p.id)!, false)
    } catch (err) {
      const code = err instanceof ModelListError || err instanceof OutboundError ? err.code : 'failed'
      if (usable) return view(usable, true, code)
      return { provider: p.id, fetchedAt: null, models: [], truncated: false, cached: false, code }
    }
  }

  /** Forgets providers that are gone. */
  prune(ids: Iterable<string>): void {
    const keep = new Set(ids)
    for (const id of this.cache.keys()) if (!keep.has(id)) this.cache.delete(id)
  }
}

const catalogs = new WeakMap<object, ModelCatalog>()

/** One catalog per app (its deps object). */
export function catalogOf(deps: object): ModelCatalog {
  let c = catalogs.get(deps)
  if (!c) {
    c = new ModelCatalog()
    catalogs.set(deps, c)
  }
  return c
}
