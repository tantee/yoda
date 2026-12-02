import { z } from 'zod'

/**
 * Web lookup (agent tasks proposal §6.4, D6): staff-facing AI may search the web and read pages. Searches go
 * through the provider's own search tool (`native`) or a configured backend; pages are always fetched by core
 * (`fetch_url`), with the address guard, the domain lists and a log row per call.
 */
export const WebSearchBackend = z.enum(['native', 'searxng', 'brave', 'tavily'])
export type WebSearchBackend = z.infer<typeof WebSearchBackend>

/** A domain in a block or allow list: a host name such as `example.org` (it also covers its subdomains). */
export const WEB_DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/
export const WEB_DOMAINS_MAX = 200

/** Lower-cases and trims a typed domain (`https://www.Example.org/x` → `www.example.org`); null when it is not one. */
export function normalizeDomain(raw: string): string | null {
  let s = raw.trim().toLowerCase()
  if (!s) return null
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/^\*\./, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/\.$/, '')
  return WEB_DOMAIN_RE.test(s) ? s : null
}

/** Whether `host` is `domain` or one of its subdomains. */
export function hostInDomain(host: string, domain: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, '')
  return h === domain || h.endsWith(`.${domain}`)
}

export const WebDomainList = z.preprocess(
  (v) => (typeof v === 'string' ? v.split(/[\s,]+/).filter(Boolean) : v),
  z
    .array(z.string())
    .max(WEB_DOMAINS_MAX)
    .transform((list, ctx) => {
      const out: string[] = []
      for (const raw of list) {
        const d = normalizeDomain(raw)
        if (!d) {
          ctx.addIssue({ code: 'custom', message: `not a domain: ${raw.slice(0, 80)}` })
          return z.NEVER
        }
        if (!out.includes(d)) out.push(d)
      }
      return out
    }),
)

/** The web rules in effect for one call: the department's and the project's, combined. */
export type WebPolicy = {
  enabled: boolean
  /** Why web is off (`off_department`, `off_project`, `no_ai`, `requester`), null when on. */
  off: string | null
  blocked: string[]
  /** Each non-empty list must allow the host (department and project lists both apply). */
  allowed: string[][]
}

/** Whether the policy lets core fetch from `host` (the blocklists win; every non-empty allowlist must match). */
export function domainAllowed(policy: Pick<WebPolicy, 'blocked' | 'allowed'>, host: string): boolean {
  if (policy.blocked.some((d) => hostInDomain(host, d))) return false
  return policy.allowed.every((list) => !list.length || list.some((d) => hostInDomain(host, d)))
}

/** One web source an answer used: shown under the reply, recorded in drafts and agent evidence. */
export const WebSource = z.object({
  title: z.string().max(300),
  url: z.string().url().max(2000),
  /** When it was searched or fetched (ISO). */
  at: z.string(),
})
export type WebSource = z.infer<typeof WebSource>

/** A search result as tools see it. */
export const WebSearchResult = z.object({ title: z.string(), url: z.string(), snippet: z.string() })
export type WebSearchResult = z.infer<typeof WebSearchResult>

/**
 * The "Sources" block appended to a reply or a draft: one markdown line per source (title, link, date). Thai when
 * the text is Thai.
 */
const decodeSafe = (u: string) => {
  try {
    return decodeURI(u)
  } catch {
    return u
  }
}

export function sourcesBlock(sources: WebSource[], thai: boolean): string {
  if (!sources.length) return ''
  const seen = new Set<string>()
  const lines: string[] = []
  for (const s of sources) {
    if (seen.has(s.url)) continue
    seen.add(s.url)
    // Only http(s) links, written so markdown cannot be broken out of (spaces, brackets and parentheses encoded).
    if (!/^https?:\/\//i.test(s.url)) continue
    const title = (s.title || s.url).replace(/[[\]\n\r]/g, ' ').slice(0, 200)
    const url = encodeURI(decodeSafe(s.url)).replace(/[()[\]<>]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
    lines.push(`- [${title}](${url}) (${s.at.slice(0, 10)})`)
  }
  if (!lines.length) return ''
  return `${thai ? 'แหล่งข้อมูลจากเว็บ' : 'Web sources'}:\n${lines.join('\n')}`
}
