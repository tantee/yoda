import { domainAllowed, type WebPolicy } from '@yoda/shared'
import { OutboundError, safeFetch, type OutboundPolicy } from '../settings/outbound.js'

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
  | 'invalid_url'
  | 'scheme_not_allowed'
  | 'blocked_domain'
  | 'blocked_address'
  | 'too_many_redirects'
  | 'unsupported_type'
  | 'http_error'
  | OutboundError['code']

export class FetchRefused extends Error {
  constructor(readonly reason: FetchRefusal) {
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
  opts: { timeoutMs?: number; maxBytes?: number } = {},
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
    if (!domainAllowed(policy, url.hostname)) throw new FetchRefused('blocked_domain')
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

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" }

function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*|#39);/gi, (m, e: string) => {
    const k = e.toLowerCase()
    if (k.startsWith('#x')) return safeChar(parseInt(k.slice(2), 16), m)
    if (k.startsWith('#')) return safeChar(parseInt(k.slice(1), 10), m)
    return ENTITIES[k] ?? m
  })
}
const safeChar = (n: number, fallback: string) => (Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : fallback)

/** Page text the model can read: scripts, styles and markup dropped, block elements as line breaks. */
export function htmlToText(html: string): { title: string; text: string } {
  const title = decode((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '').replace(/\s+/g, ' ').trim()).slice(0, 300)
  const body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe|head|title)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(br|hr)\b[^>]*>/gi, '\n')
    .replace(/<\/(p|div|section|article|header|footer|li|tr|h[1-6]|pre|blockquote|table|ul|ol|dt|dd)\s*>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<[^>]+>/g, ' ')
  const text = decode(body)
    .split('\n')
    .map((l) => l.replace(/[ \t\f\v\r]+/g, ' ').trim())
    .filter((l, i, all) => l || (i > 0 && all[i - 1]))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { title, text }
}
