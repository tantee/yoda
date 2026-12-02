import type { Db, Tx } from '../db/client.js'
import { codeHostConnections, infraAssets, people, projectRepos, projects } from '../db/schema.js'

/**
 * The query filter (D6): a search query leaves the hospital, so it must hold only public terms. The prompt rule
 * asks the AI for that; this check refuses what slips through: an HN-like or ID-card-like number, an email
 * address, a private or internal address, the name of a person in Yoda, a project's name, a code host or a
 * repository path. A refusal names the kind of problem only (never the matched text), and is logged.
 */
export type QueryRefusal = 'id_number' | 'email' | 'private_address' | 'internal_host' | 'person_name' | 'internal_name'

/** What must never be searched for: names and hosts Yoda knows (lower case, whitespace collapsed). */
export type SensitiveTerms = { names: string[]; internal: string[]; hosts: string[] }

/** Thai and other Unicode decimal digits as ASCII (NFKC already folds full-width ones). */
const asciiDigits = (s: string) => s.replace(/[\u0E50-\u0E59]/g, (d) => String(d.charCodeAt(0) - 0x0e50))
const norm = (s: string) => asciiDigits(s.normalize('NFKC')).toLowerCase().replace(/\s+/g, ' ').trim()

/**
 * 7+ digits in a run, single spaces or dashes allowed between them (HN, phone, account and Thai ID numbers, also
 * split as "1234 567"), and "HN 123". ISO dates are taken out first (a release date is a public term).
 */
const ID_NUMBER = [/\d(?:[\s-]?\d){6,}/, /\bhn\s*[:#.]?\s*\d{3,}/i]
const ISO_DATE = /\b\d{4}-\d{2}-\d{2}\b/g
const EMAIL = /[^\s@]+@[^\s@]+\.[^\s@]+/
const PRIVATE_V4 = /\b(?:10\.\d{1,3}|127\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)\.\d{1,3}(?:\.\d{1,3})?\b/
const INTERNAL_SUFFIX = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:local|localdomain|internal|intranet|intra|lan|corp|home\.arpa)\b/i

export function checkQuery(query: string, terms: SensitiveTerms): QueryRefusal | null {
  const q = norm(query)
  if (ID_NUMBER.some((re) => re.test(q.replace(ISO_DATE, ' ')))) return 'id_number'
  if (EMAIL.test(q)) return 'email'
  if (PRIVATE_V4.test(q) || /\[?(?:fc|fd)[0-9a-f]{2}:/i.test(q)) return 'private_address'
  if (INTERNAL_SUFFIX.test(q) || terms.hosts.some((h) => h && q.includes(h))) return 'internal_host'
  if (terms.names.some((n) => n && q.includes(n))) return 'person_name'
  if (terms.internal.some((n) => n && q.includes(n))) return 'internal_name'
  return null
}

/** The most a model-written URL may carry in its query string and its path (a search result's URL may carry more). */
export const URL_QUERY_MAX = 120
export const URL_PATH_MAX = 200

const decodeSafe = (s: string) => {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '))
  } catch {
    return s
  }
}

/**
 * The query filter for a URL the model wrote itself (fetch_url): a URL leaves the hospital like a search query, so
 * its host, path and query are checked the same way, and a long path or query (data packed into a URL) is refused.
 */
export function checkUrl(url: URL, terms: SensitiveTerms): QueryRefusal | 'url_data' | null {
  if (url.search.length > URL_QUERY_MAX || url.pathname.length > URL_PATH_MAX || url.hash.length > URL_QUERY_MAX) return 'url_data'
  const text = `${url.hostname} ${decodeSafe(url.pathname)} ${decodeSafe(url.search.slice(1))} ${decodeSafe(url.hash.slice(1))}`.replace(/[/?&=#_]+/g, ' ')
  // Dashes and dots join words in host names and paths ("somchai-jaidee.example"): checked as spaces as well.
  return checkQuery(text, terms) ?? checkQuery(text.replace(/[-.]+/g, ' '), terms)
}

/** Names of a person: the full display name, and first + last name when it has more parts (titles dropped). */
function nameForms(displayName: string): string[] {
  const full = norm(displayName)
  if (full.length < 4) return []
  const parts = full.split(' ').filter((p) => !/^(?:dr|mr|mrs|ms|นาย|นาง|นางสาว|ดร|นพ|พญ)\.?$/.test(p))
  const forms = new Set([full])
  if (parts.length >= 2) forms.add(`${parts[0]} ${parts[parts.length - 1]}`)
  return [...forms].filter((f) => f.length >= 4)
}

function hostOf(url: string | null): string | null {
  if (!url) return null
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return null
  }
}

/**
 * The sensitive terms of this install: every person's name, every project's name, the repositories' paths, the
 * code hosts and the hosts of `urls` (the portal, the first GitLab connection). Public cloud hosts (github.com, gitlab.com) are not internal and stay allowed.
 */
export async function sensitiveTerms(db: Db | Tx, opts: { urls?: (string | null | undefined)[] } = {}): Promise<SensitiveTerms> {
  const [ppl, prj, rps, hosts, assets] = await Promise.all([
    db.select({ name: people.displayName }).from(people),
    db.select({ name: projects.name }).from(projects),
    db.select({ path: projectRepos.pathWithNamespace, url: projectRepos.webUrl }).from(projectRepos),
    db.select({ url: codeHostConnections.baseUrl }).from(codeHostConnections),
    // Infrastructure names and addresses (infra assets §5.3): never searched for.
    db.select({ name: infraAssets.name, attributes: infraAssets.attributes }).from(infraAssets),
  ])
  const assetHosts = assets.flatMap((a) =>
    ['host', 'ip', 'domain', 'url', 'healthUrl', 'value', 'names'].flatMap((k) => {
      const v = a.attributes[k]
      if (typeof v !== 'string') return []
      return v.split(/[\s,]+/).map((x) => hostOf(x) ?? x.replace(/^\*\./, '').replace(/:\d+$/, '').toLowerCase()).filter((x) => x.length >= 4)
    }),
  )
  const PUBLIC = new Set(['github.com', 'gitlab.com', 'api.github.com'])
  const hostList = [...hosts.map((h) => hostOf(h.url)), ...rps.map((r) => hostOf(r.url)), ...(opts.urls ?? []).map((u) => hostOf(u ?? null)), ...assetHosts].filter((h): h is string => !!h && !PUBLIC.has(h))
  return {
    names: [...new Set(ppl.flatMap((p) => nameForms(p.name)))],
    internal: [...new Set([...prj.map((p) => norm(p.name)), ...rps.map((r) => norm(r.path)), ...assets.map((a) => norm(a.name.replace(/^\*\./, ''))).filter((n) => /[-._/0-9]/.test(n))].filter((n) => n.length >= 4))],
    hosts: [...new Set(hostList)],
  }
}
