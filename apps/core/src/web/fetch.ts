import { domainAllowed, type WebPolicy } from '@yoda/shared'
import { isIP } from 'node:net'
import { OutboundError, safeFetch, type OutboundPolicy } from '../settings/outbound.js'
import type { QueryRefusal } from './query-filter.js'

/**
 * `fetch_url` (D6): core reads a page for the AI. GET only, http(s) only, public addresses only (the outbound
 * guard with `publicOnly`: no loopback, link-local, metadata, private or internal address, checked after DNS on
 * every hop), redirects followed by hand (at most 5, each one checked again, domain lists included), 5 MB and
 * 15 s at most, HTML reduced to text. A plain-http URL is tried over https (public hosts need TLS).
 */
export const FETCH_MAX_BYTES = 5 * 1024 * 1024
export const FETCH_TIMEOUT_MS = 15_000
export const FETCH_MAX_REDIRECTS = 5
/** The most text handed to the model from one page. */
export const FETCH_TEXT_CHARS = 20_000

export type FetchRefusal =
  | 'url_data'
  | QueryRefusal
  | 'invalid_url'
  | 'scheme_not_allowed'
  | 'blocked_domain'
  | 'blocked_address'
  | 'too_many_redirects'
  | 'unsupported_type'
  | 'http_error'
  | OutboundError['code']

export class FetchRefused extends Error {
  constructor(readonly reason: FetchRefusal | string) {
    super(`fetch refused: ${reason}`)
    this.name = 'FetchRefused'
  }
}

export type FetchedPage = { url: string; title: string; text: string; bytes: number; truncated: boolean }

/** `http://` → `https://` (public hosts are read over TLS only). */
function upgrade(u: URL): URL {
  if (u.protocol !== 'http:') return u
  const v = new URL(u)
  v.protocol = 'https:'
  return v
}

export async function fetchPage(
  rawUrl: string,
  policy: Pick<WebPolicy, 'blocked' | 'allowed'>,
  outbound: OutboundPolicy,
  opts: { timeoutMs?: number; maxBytes?: number; /** Refuses a hop by reason (the query filter on URLs). */ checkHop?: (url: URL, hop: number) => string | null } = {},
): Promise<FetchedPage> {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new FetchRefused('invalid_url')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new FetchRefused('scheme_not_allowed')
  // Loopback is reachable only in dev and tests (allowLoopback); there plain http stays as it is.
  if (!outbound.allowLoopback) url = upgrade(url)
  const deadline = Date.now() + (opts.timeoutMs ?? FETCH_TIMEOUT_MS)
  for (let hop = 0; ; hop++) {
    if (url.username || url.password) throw new FetchRefused('invalid_url')
    // Public sites are on the default ports; any other port is refused (dev and tests aside).
    if (url.port && !outbound.allowLoopback) throw new FetchRefused('blocked_port')
    // A blocklist matches host names: an IP literal could reach a blocked site under another name, so it is refused.
    if (policy.blocked.length && isIP(url.hostname.replace(/^\[|\]$/g, ''))) throw new FetchRefused('blocked_domain')
    if (!domainAllowed(policy, url.hostname)) throw new FetchRefused('blocked_domain')
    if (opts.checkHop) {
      const bad = opts.checkHop(url, hop)
      if (bad) throw new FetchRefused(bad)
    }
    let res
    try {
      res = await safeFetch(url, {
        method: 'GET',
        headers: { accept: 'text/html,text/plain,application/xhtml+xml,application/json;q=0.8,*/*;q=0.1', 'user-agent': 'yoda-web-lookup' },
        timeoutMs: Math.max(deadline - Date.now(), 1),
        maxBytes: opts.maxBytes ?? FETCH_MAX_BYTES,
        policy: { ...outbound, publicOnly: true },
      })
    } catch (err) {
      if (err instanceof OutboundError) throw new FetchRefused(err.code)
      throw err
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.location
      if (!loc || hop >= FETCH_MAX_REDIRECTS) throw new FetchRefused('too_many_redirects')
      let next: URL
      try {
        next = new URL(Array.isArray(loc) ? loc[0]! : loc, url)
      } catch {
        throw new FetchRefused('invalid_url')
      }
      if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new FetchRefused('scheme_not_allowed')
      url = outbound.allowLoopback ? next : upgrade(next)
      continue
    }
    if (res.status < 200 || res.status >= 300) throw new FetchRefused('http_error')
    const type = String(res.headers['content-type'] ?? '').toLowerCase()
    const bytes = Buffer.byteLength(res.body)
    if (type.includes('html') || type.includes('xml')) {
      const { title, text } = htmlToText(res.body)
      return clipPage({ url: url.toString(), title, text, bytes })
    }
    if (!type || type.startsWith('text/') || type.includes('json')) return clipPage({ url: url.toString(), title: '', text: res.body.trim(), bytes })
    throw new FetchRefused('unsupported_type')
  }
}

function clipPage(p: Omit<FetchedPage, 'truncated'>): FetchedPage {
  const chars = [...p.text]
  return chars.length > FETCH_TEXT_CHARS
    ? { ...p, text: `${chars.slice(0, FETCH_TEXT_CHARS).join('')}…`, truncated: true }
    : { ...p, truncated: false }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

/** Character references; the pattern is bounded (no nested quantifiers), so it is linear in the input. */
function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (m, e: string) => {
    const k = e.toLowerCase()
    if (k.startsWith('#x')) return safeChar(parseInt(k.slice(2), 16), m)
    if (k.startsWith('#')) return safeChar(parseInt(k.slice(1), 10), m)
    return ENTITIES[k] ?? m
  })
}
const safeChar = (n: number, fallback: string) => (Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : fallback)

/** The most HTML reduced to text: a bigger page is cut first (the text handed on is clipped far below this anyway). */
export const HTML_PARSE_MAX = 1024 * 1024

/** Elements whose content is never text for the reader (skipped up to their end tag). */
const SKIP = new Set(['script', 'style', 'noscript', 'svg', 'template', 'iframe', 'head', 'title', 'object', 'canvas', 'math'])
/** Elements that end a line. */
const BLOCK = new Set(['p', 'div', 'section', 'article', 'header', 'footer', 'li', 'tr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'blockquote', 'table', 'ul', 'ol', 'dt', 'dd', 'br', 'hr', 'main', 'nav', 'aside', 'form', 'figure', 'figcaption'])
const TAG_NAME = /^\/?\s*([a-z][a-z0-9-]{0,31})/

/**
 * Page text the model can read: scripts, styles and markup dropped, block elements as line breaks. One pass with
 * `indexOf` only, each search starting past the last one, so the time is linear in the input (a page of unclosed
 * `<a`, `<!--` or `<script` openers cannot stall the event loop); input past HTML_PARSE_MAX is cut first.
 */
export function htmlToText(rawHtml: string): { title: string; text: string } {
  const html = rawHtml.length > HTML_PARSE_MAX ? rawHtml.slice(0, HTML_PARSE_MAX) : rawHtml
  // ASCII-only lower case keeps every index the same as in `html` (toLowerCase can change the length).
  const lower = html.replace(/[A-Z]+/g, (c) => c.toLowerCase())
  let title = ''
  const out: string[] = []
  let i = 0
  const n = html.length
  while (i < n) {
    const lt = html.indexOf('<', i)
    if (lt < 0) {
      out.push(html.slice(i))
      break
    }
    if (lt > i) out.push(html.slice(i, lt))
    if (lower.startsWith('<!--', lt)) {
      const end = lower.indexOf('-->', lt + 4)
      if (end < 0) break
      out.push(' ')
      i = end + 3
      continue
    }
    const gt = html.indexOf('>', lt + 1)
    // No '>' after this point at all: what is left is an unclosed tag, never text.
    if (gt < 0) break
    const m = TAG_NAME.exec(lower.slice(lt + 1, Math.min(gt, lt + 40)))
    i = gt + 1
    if (!m) {
      // `<!doctype>`, `<?xml?>`, or a stray '<' in text: dropped.
      out.push(' ')
      continue
    }
    const name = m[1]!
    const closing = lower[lt + 1] === '/'
    if (!closing && SKIP.has(name)) {
      const end = lower.indexOf(`</${name}`, i)
      if (name === 'title' && !title) title = html.slice(i, end < 0 ? Math.min(n, i + 2000) : Math.min(end, i + 2000))
      if (end < 0) break
      const close = html.indexOf('>', end)
      if (close < 0) break
      // A <title> inside <head> is read above before the head is skipped.
      if (name === 'head' && !title) {
        const t = lower.indexOf('<title', i)
        if (t >= 0 && t < end) {
          const ts = html.indexOf('>', t)
          const te = lower.indexOf('</title', ts)
          if (ts >= 0 && te >= 0 && te < end) title = html.slice(ts + 1, Math.min(te, ts + 2001))
        }
      }
      out.push(' ')
      i = close + 1
      continue
    }
    if (!closing && name === 'li') out.push('\n- ')
    else if (BLOCK.has(name)) out.push('\n')
    else out.push(' ')
  }
  const text = decode(out.join(''))
    .split('\n')
    .map((l) => l.replace(/[ \t\f\v\r]+/g, ' ').trim())
    .filter((l, idx, all) => l || (idx > 0 && all[idx - 1]))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { title: decode(title).replace(/\s+/g, ' ').trim().slice(0, 300), text }
}
