import { domainAllowed, type WebPolicy, type WebSearchResult, type WebSource } from '@yoda/shared'
import { AiFailed, AiRefused, type AiGateway, type BillingTarget } from '../ai/gateway.js'
import type { Config } from '../config.js'
import type { Db } from '../db/client.js'
import { webLookups } from '../db/schema.js'
import searchPrices from '../ai/search-prices.json' with { type: 'json' }
import type { OutboundPolicy } from '../settings/outbound.js'
import { FetchRefused, fetchPage } from './fetch.js'
import { checkQuery, checkUrl, sensitiveTerms, type SensitiveTerms } from './query-filter.js'
import { backendSearch, SearchFailed, searchBackend } from './search.js'

/**
 * One AI run's web access (D6): searches and page reads under the run's policy, each one filtered, logged in
 * `web_lookups` and billed; the sources it used are collected for the citations. Refusals come back as a short
 * reason the model is told (never thrown), so the run goes on without the web.
 */
export type WebLookupDeps = {
  db: Db
  ai: Pick<AiGateway, 'guardWeb' | 'billWebSearch' | 'nativeWebSearch' | 'hasNativeWebSearch'>
  config: Config
  outbound?: OutboundPolicy
  /** Replaces the Brave / Tavily endpoints (tests). */
  searchUrls?: { brave?: string; tavily?: string }
}

export type WebLookupScope = {
  policy: WebPolicy
  billing: BillingTarget
  projectId: string | null
  personId: string | null
  agentRunId?: string | null
  via: 'secretary' | 'agent'
  signal?: AbortSignal
  /** Lookups already made in this run (agent runs span many tool calls) and the run's limits. */
  done?: { searches: number; fetches: number }
  limits?: { searches: number; fetches: number }
  /**
   * Takes one lookup from a limit kept outside this object (an agent run's counters, shared by every core instance
   * and tool call): false when it is used up. Checked atomically, so parallel calls never pass the limit.
   */
  reserve?: (kind: 'search' | 'fetch') => Promise<boolean>
  /** URLs earlier searches of this run returned (agent runs make one lookup per tool call); filled as it searches. */
  known?: Set<string>
}

/** Searches and page reads per secretary answer at most (each search is billed). */
export const WEB_SEARCHES_MAX = 5
export const WEB_FETCHES_MAX = 8

export type SearchOutcome = { ok: true; results: WebSearchResult[] } | { ok: false; refused: string }
export type FetchOutcome = { ok: true; url: string; title: string; text: string; truncated: boolean } | { ok: false; refused: string }

/** Why a refusal happened, in words the model can act on. */
export const REFUSAL_TEXT: Record<string, string> = {
  id_number: 'The query looks like it holds an HN, ID-card, phone or account number. Search with public terms only.',
  email: 'The query holds an email address. Search with public terms only.',
  private_address: 'The query holds a private network address. Search with public terms only.',
  internal_host: 'The query names an internal host. Search with public terms only.',
  person_name: "The query holds a person's name. Never search for people; use public terms only.",
  internal_name: 'The query names an internal project or repository. Search with public terms only.',
  blocked_domain: 'That site is blocked by the web settings of this project or department.',
  limit: 'The web lookups for this answer are used up.',
  budget_exceeded: 'The AI budget is used up; no more web searches.',
  no_ai: 'This project is not sent to AI.',
  not_configured: 'Web search is not available: no search backend and the AI provider has no search tool.',
  url_data: 'That URL carries too much in its path or query. Fetch a page found with web_search, or a plain public URL.',
  off_project: 'The web is turned off for a project this answer uses.',
  blocked_port: 'Only public sites on the standard ports can be read.',
  invalid_url: 'That is not a public http(s) URL.',
  foreign_content: "This answer read another team's text: only pages web_search returned can be read now.",
}

/** What the log keeps of a URL: scheme, host and path (a query string may hold tokens or data). */
export function redactUrl(url: URL): string {
  return `${url.protocol}//${url.host}${url.pathname}`.slice(0, 500)
}

/**
 * What one search of a configured backend costs: the admin's price when set, else the backend's list price
 * (search-prices.json: Brave $5 and Tavily about $8 per 1000 searches, SearXNG free).
 */
export function searchPrice(config: { webSearchPriceUsd?: number | null }, backend: string): number {
  return config.webSearchPriceUsd ?? (searchPrices as Record<string, number>)[backend] ?? 0
}

const httpUrl = (u: string) => /^https?:\/\//i.test(u)

export function createWebLookup(deps: WebLookupDeps, scope: WebLookupScope) {
  const read: WebSource[] = []
  const found: WebSource[] = []
  let searches = scope.done?.searches ?? 0
  let fetches = scope.done?.fetches ?? 0
  const maxSearches = scope.limits?.searches ?? WEB_SEARCHES_MAX
  const maxFetches = scope.limits?.fetches ?? WEB_FETCHES_MAX
  let terms: SensitiveTerms | null = null
  const outbound: OutboundPolicy = { ...(deps.outbound ?? {}) }
  // The policy can only get stricter during a run (`restrict`): a personal chat that reads a project's data takes on
  // that project's switch and lists.
  const policy: WebPolicy = { ...scope.policy, blocked: [...scope.policy.blocked], allowed: scope.policy.allowed.map((l) => [...l]) }
  // URLs this run's searches returned: fetched as they are (the model did not write them).
  const known = scope.known ?? new Set<string>()
  let tainted = false
  const loadTerms = async () => (terms ??= await sensitiveTerms(deps.db, { urls: [deps.config.portalUrl, deps.config.gitlabUrl] }))

  async function log(kind: 'search' | 'fetch', target: string, ok: boolean, extra: { reason?: string | null; backend?: string | null; size?: number | null }) {
    await deps.db.insert(webLookups).values({
      kind,
      target: target.slice(0, 2000),
      projectId: scope.projectId,
      personId: scope.personId,
      agentRunId: scope.agentRunId ?? null,
      via: scope.via,
      backend: extra.backend ?? null,
      ok,
      reason: extra.reason ?? null,
      size: extra.size ?? null,
    })
  }

  async function search(rawQuery: string): Promise<SearchOutcome> {
    const query = rawQuery.trim().slice(0, 400)
    if (!policy.enabled) return { ok: false, refused: policy.off ?? 'off' }
    if (searches >= maxSearches) return { ok: false, refused: 'limit' }
    const bad = checkQuery(query, await loadTerms())
    // A refused query is logged as the kind of problem only: its text may be what must not be stored either.
    if (bad) {
      await log('search', `[refused: ${bad}]`, false, { reason: bad })
      return { ok: false, refused: bad }
    }
    if (scope.reserve && !(await scope.reserve('search'))) return { ok: false, refused: 'limit' }
    searches++
    const backend = searchBackend(deps.config)
    try {
      await deps.ai.guardWeb(scope.billing)
      let results: WebSearchResult[]
      if (backend === 'native') {
        if (!deps.ai.hasNativeWebSearch()) throw new SearchFailed('not_configured')
        results = await deps.ai.nativeWebSearch({ feature: `web-${scope.via}`, billing: scope.billing, query, signal: scope.signal })
      } else {
        try {
          results = await backendSearch(backend, query, deps.config, outbound, deps.searchUrls)
        } catch (err) {
          await deps.ai.billWebSearch({ billing: scope.billing, provider: backend, costUsd: null, ok: false, error: err instanceof SearchFailed ? err.reason : 'backend_error' })
          throw err
        }
        await deps.ai.billWebSearch({ billing: scope.billing, provider: backend, costUsd: searchPrice(deps.config, backend), ok: true })
      }
      // An allowlist drops results outside it; a blocked domain never shows.
      results = results.filter((r) => {
        try {
          return httpUrl(r.url) && domainAllowed(policy, new URL(r.url).hostname)
        } catch {
          return false
        }
      })
      for (const r of results) known.add(r.url)
      await log('search', query, true, { backend, size: results.length })
      const at = new Date().toISOString()
      for (const r of results.slice(0, 3)) found.push({ title: r.title, url: r.url, at })
      return { ok: true, results }
    } catch (err) {
      const reason =
        err instanceof AiRefused ? err.reason : err instanceof SearchFailed ? err.reason : err instanceof AiFailed ? err.reason : 'search_failed'
      await log('search', query, false, { backend, reason })
      return { ok: false, refused: reason }
    }
  }

  async function fetch(rawUrl: string): Promise<FetchOutcome> {
    const target = rawUrl.trim().slice(0, 2000)
    if (!policy.enabled) return { ok: false, refused: policy.off ?? 'off' }
    if (fetches >= maxFetches) return { ok: false, refused: 'limit' }
    let url: URL
    try {
      url = new URL(target)
    } catch {
      await log('fetch', '[invalid url]', false, { reason: 'invalid_url' })
      return { ok: false, refused: 'invalid_url' }
    }
    // A URL the model wrote leaves the hospital like a query: the same filter, and no data packed into it. Like a
    // refused query, a refused URL is logged as its reason only.
    // Another team's text was read this turn (review M3 of PR #222): no URL the model wrote, only search results.
    if (tainted && !known.has(target)) {
      await log('fetch', '[refused: foreign_content]', false, { reason: 'foreign_content' })
      return { ok: false, refused: 'foreign_content' }
    }
    if (!known.has(target)) {
      const bad = checkUrl(url, await loadTerms())
      if (bad) {
        await log('fetch', `[refused: ${bad}]`, false, { reason: bad })
        return { ok: false, refused: bad }
      }
    }
    if (scope.reserve && !(await scope.reserve('fetch'))) return { ok: false, refused: 'limit' }
    fetches++
    try {
      const page = await fetchPage(target, policy, outbound)
      await log('fetch', redactUrl(new URL(page.url)), true, { size: page.bytes })
      read.push({ title: page.title || page.url, url: page.url, at: new Date().toISOString() })
      return { ok: true, url: page.url, title: page.title, text: page.text, truncated: page.truncated }
    } catch (err) {
      const reason = err instanceof FetchRefused ? err.reason : 'fetch_failed'
      await log('fetch', redactUrl(url), false, { reason })
      return { ok: false, refused: reason }
    }
  }

  /** Another team's text reached the model: from now on only URLs a search returned are fetched. */
  function taint() {
    tainted = true
  }

  /** Takes on a stricter policy (a project this run reads from): off when it is off, its lists added. */
  function restrict(p: WebPolicy) {
    if (!p.enabled && policy.enabled) {
      policy.enabled = false
      policy.off = p.off
    }
    for (const d of p.blocked) if (!policy.blocked.includes(d)) policy.blocked.push(d)
    for (const l of p.allowed) if (l.length) policy.allowed.push([...l])
  }

  /** The sources the answer rests on: the pages read, else the top search results; each URL once. */
  function used(): WebSource[] {
    const seen = new Set<string>()
    return (read.length ? read : found).filter((s) => httpUrl(s.url) && (seen.has(s.url) ? false : (seen.add(s.url), true)))
  }

  return {
    search,
    fetch,
    used,
    restrict,
    taint,
    get tainted() {
      return tainted
    },
    get enabled() {
      return policy.enabled
    },
    get searched() {
      return searches
    },
    get fetched() {
      return fetches
    },
  }
}

export type WebLookup = ReturnType<typeof createWebLookup>
