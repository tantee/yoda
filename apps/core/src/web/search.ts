import type { WebSearchBackend, WebSearchResult } from '@yoda/shared'
import type { Config } from '../config.js'
import { OutboundError, safeFetch, type OutboundPolicy } from '../settings/outbound.js'

/**
 * The configured search backends (D6): a self-hosted SearXNG (its URL, often on the hospital network), or Brave or
 * Tavily (an API key). Requests go through the outbound guard of the settings (an admin typed the SearXNG URL).
 * Only the query leaves; results are titles, links and snippets.
 */
export const BRAVE_URL = 'https://api.search.brave.com/res/v1/web/search'
export const TAVILY_URL = 'https://api.tavily.com/search'
export const SEARCH_RESULTS_MAX = 8

export class SearchFailed extends Error {
  constructor(readonly reason: 'not_configured' | 'backend_error' | OutboundError['code']) {
    super(`web search failed: ${reason}`)
    this.name = 'SearchFailed'
  }
}

type BackendConfig = Pick<Config, 'webSearchBackend' | 'webSearxngUrl' | 'webSearchApiKey'>

/** The backend in effect: `native` unless a configured backend has what it needs. */
export function searchBackend(config: BackendConfig): WebSearchBackend {
  const b = config.webSearchBackend ?? 'native'
  if (b === 'searxng') return config.webSearxngUrl ? 'searxng' : 'native'
  if (b === 'brave' || b === 'tavily') return config.webSearchApiKey ? b : 'native'
  return 'native'
}

const str = (v: unknown) => (typeof v === 'string' ? v : '')
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s)

function results(list: unknown, pick: (r: Record<string, unknown>) => WebSearchResult): WebSearchResult[] {
  if (!Array.isArray(list)) return []
  return list
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
    .map(pick)
    .filter((r) => /^https?:\/\//.test(r.url))
    .slice(0, SEARCH_RESULTS_MAX)
    .map((r) => ({ title: clip(r.title || r.url, 300), url: r.url, snippet: clip(r.snippet, 500) }))
}

export async function backendSearch(
  backend: Exclude<WebSearchBackend, 'native'>,
  query: string,
  config: BackendConfig,
  outbound: OutboundPolicy,
  urls: { brave?: string; tavily?: string } = {},
): Promise<WebSearchResult[]> {
  let res
  try {
    if (backend === 'searxng') {
      if (!config.webSearxngUrl) throw new SearchFailed('not_configured')
      const u = new URL(`${config.webSearxngUrl.replace(/\/+$/, '')}/search`)
      u.searchParams.set('q', query)
      u.searchParams.set('format', 'json')
      res = await safeFetch(u, { headers: { accept: 'application/json' }, timeoutMs: 15_000, maxBytes: 2 * 1024 * 1024, policy: outbound })
    } else if (backend === 'brave') {
      if (!config.webSearchApiKey) throw new SearchFailed('not_configured')
      const u = new URL(urls.brave ?? BRAVE_URL)
      u.searchParams.set('q', query)
      u.searchParams.set('count', String(SEARCH_RESULTS_MAX))
      res = await safeFetch(u, {
        headers: { accept: 'application/json', 'x-subscription-token': config.webSearchApiKey },
        timeoutMs: 15_000,
        maxBytes: 2 * 1024 * 1024,
        policy: outbound,
      })
    } else {
      if (!config.webSearchApiKey) throw new SearchFailed('not_configured')
      res = await safeFetch(urls.tavily ?? TAVILY_URL, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${config.webSearchApiKey}` },
        body: JSON.stringify({ query, max_results: SEARCH_RESULTS_MAX, search_depth: 'basic' }),
        timeoutMs: 15_000,
        maxBytes: 2 * 1024 * 1024,
        policy: outbound,
      })
    }
  } catch (err) {
    if (err instanceof SearchFailed) throw err
    if (err instanceof OutboundError) throw new SearchFailed(err.code)
    throw new SearchFailed('backend_error')
  }
  if (res.status < 200 || res.status >= 300) throw new SearchFailed('backend_error')
  let body: Record<string, unknown>
  try {
    body = JSON.parse(res.body) as Record<string, unknown>
  } catch {
    throw new SearchFailed('backend_error')
  }
  if (backend === 'searxng') return results(body.results, (r) => ({ title: str(r.title), url: str(r.url), snippet: str(r.content) }))
  if (backend === 'brave') {
    const web = body.web as { results?: unknown } | undefined
    return results(web?.results, (r) => ({ title: str(r.title), url: str(r.url), snippet: str(r.description).replace(/<[^>]+>/g, '') }))
  }
  return results(body.results, (r) => ({ title: str(r.title), url: str(r.url), snippet: str(r.content) }))
}
