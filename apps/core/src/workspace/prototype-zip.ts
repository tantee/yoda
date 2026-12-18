import { MOCK_HTML_MAX_BYTES } from '@yoda/shared'
import { Unzip, UnzipInflate } from 'fflate'
import { z } from 'zod'

/**
 * A runner's prototype zip (§8.2; the mockup viewer's prototype, 1.100.1) read and its pages made self-contained.
 * Everything here runs in the prototype worker (prototype-isolated.ts), never on core's event loop, and is bounded on
 * what the zip really holds, not on what it declares (security review of PR #199, B1, M1):
 *
 * - Entries are inflated by streaming, a small piece at a time, counting the bytes that really come out: an entry
 *   past `PROTO_ENTRY_MAX` or a zip past `PROTO_TOTAL_MAX` stops the read at once (`zip_too_large`), as does a zip of
 *   more than `PROTO_ENTRIES_MAX` entries (`zip_too_many`). Only the kinds a page uses are inflated (HTML, CSS,
 *   `screens.json`, pictures); the rest are skipped unread.
 * - The page scans walk the text once (no regex that can backtrack over the page): tags are at most `TAG_MAX`
 *   characters, a `url(…)` at most `REF_MAX`. Stylesheets and pictures share one budget, and a page that would grow past
 *   `MOCK_HTML_MAX_BYTES` × 3 is refused (`mock_too_large`).
 */

export const PROTO_ENTRY_MAX = 5 * 1024 * 1024
export const PROTO_TOTAL_MAX = 40 * 1024 * 1024
export const PROTO_ENTRIES_MAX = 500
/** How much is handed to the inflater at a time (its output for one piece is at most about 1 000 times this). */
const PUSH_BYTES = 16 * 1024
const INLINE_IMAGE_MAX = 600 * 1024
const CSS_MAX = 400_000
const TAG_MAX = 2_000
const REF_MAX = 300
const STYLE_ATTR_MAX = 20_000
/** The most a page may grow to while it is made self-contained (the sanitizer reads no more either). */
export const PAGE_BUILT_MAX = MOCK_HTML_MAX_BYTES * 3

export class ProtoRefused extends Error {}

const IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml' }
const WANTED = /\.(html?|css|json|png|jpe?g|gif|webp|svg)$/i

/** A path inside the prototype, resolved from a page's folder (null: outside it, or not a plain relative path). */
export function protoPath(fromPage: string, ref: string): string | null {
  const clean = ref.split(/[?#]/)[0]!.trim()
  if (!clean || /^[a-z][a-z0-9+.-]*:|^\/\//i.test(clean) || clean.startsWith('/')) return null
  const parts = [...fromPage.split('/').slice(0, -1), ...clean.split('/')]
  const out: string[] = []
  for (const p of parts) {
    if (p === '' || p === '.') continue
    if (p === '..') {
      if (!out.length) return null
      out.pop()
    } else out.push(p)
  }
  return out.join('/')
}

/**
 * The zip's files a page may use (paths without the leading `prototype/`), inflated within the real-size limits.
 * Throws `ProtoRefused` (`zip_too_large`, `zip_too_many`, `zip_corrupt`).
 */
export function readPrototypeZip(data: Uint8Array): Map<string, Uint8Array> {
  // A zip ends with its end-of-central-directory record (in the last 64 KB + 22 bytes): without one it is not a zip.
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  let eocd = false
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65_557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = true
      break
    }
  }
  if (!eocd) throw new ProtoRefused('zip_corrupt')
  const out = new Map<string, Uint8Array>()
  let entries = 0
  let total = 0
  /** Entries begun and not yet ended: one left at the end means the zip was cut short. */
  let open = 0
  const unzip = new Unzip((file) => {
    if (++entries > PROTO_ENTRIES_MAX) throw new ProtoRefused('zip_too_many')
    if (file.name.endsWith('/') || !WANTED.test(file.name)) return
    const chunks: Uint8Array[] = []
    let size = 0
    open++
    file.ondata = (err, chunk, final) => {
      // fflate hands an error thrown here back to this handler: a refusal stays what it was.
      if (err) throw err instanceof ProtoRefused ? err : new ProtoRefused('zip_corrupt')
      size += chunk.length
      total += chunk.length
      if (size > PROTO_ENTRY_MAX || total > PROTO_TOTAL_MAX) throw new ProtoRefused('zip_too_large')
      chunks.push(chunk)
      if (final) {
        open--
        const all = new Uint8Array(size)
        let at = 0
        for (const c of chunks) {
          all.set(c, at)
          at += c.length
        }
        out.set(file.name.replace(/^prototype\//, ''), all)
      }
    }
    file.start()
  })
  unzip.register(UnzipInflate)
  try {
    for (let at = 0; at < data.length; at += PUSH_BYTES) unzip.push(data.subarray(at, at + PUSH_BYTES), at + PUSH_BYTES >= data.length)
    if (!data.length) unzip.push(new Uint8Array(0), true)
  } catch (err) {
    if (err instanceof ProtoRefused) throw err
    throw new ProtoRefused('zip_corrupt')
  }
  if (open) throw new ProtoRefused('zip_corrupt')
  return out
}

/** `name="value"` (or 'value', or bare) in one tag of at most `TAG_MAX` characters; null when absent. */
function attr(tag: string, name: string): { value: string; start: number; end: number } | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*`, 'i').exec(tag)
  if (!m) return null
  const at = m.index + m[0].length
  const q = tag[at]
  if (q === '"' || q === "'") {
    const close = tag.indexOf(q, at + 1)
    if (close < 0) return null
    return { value: tag.slice(at + 1, close), start: at + 1, end: close }
  }
  let end = at
  while (end < tag.length && !/[\s>]/.test(tag[end]!)) end++
  return { value: tag.slice(at, end), start: at, end }
}

/**
 * Every `<name …>` tag (case-insensitive, at most `TAG_MAX` characters) through `fn`, in one pass; a longer or unclosed
 * tag is left as it is.
 */
function eachTag(html: string, name: string, fn: (tag: string) => string): string {
  const lower = asciiLower(html)
  const open = `<${name}`
  const nextGt = nextOf(lower, '>')
  let out = ''
  let pos = 0
  for (let i = lower.indexOf(open); i >= 0; i = lower.indexOf(open, pos)) {
    const next = lower[i + open.length]
    const end = nextGt(i)
    if (next === undefined || !/[\s/>]/.test(next) || end < 0 || end - i > TAG_MAX) {
      out += html.slice(pos, i + 1)
      pos = i + 1
      continue
    }
    out += html.slice(pos, i) + fn(html.slice(i, end + 1))
    pos = end + 1
  }
  return out + html.slice(pos)
}

/**
 * Lower-cased A–Z only, so every index still matches the original (`toLowerCase` can change the length, e.g. `İ`).
 */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]+/g, (m) => m.toLowerCase())
}

/**
 * The next `ch` at or after a position that only moves forward, each search starting where the last one ended
 * (re-review of PR #199, L3): an unclosed `<a` or `url(` repeated over a page costs one pass, not one per repeat.
 */
function nextOf(s: string, ch: string): (from: number) => number {
  let at = -2
  return (from) => {
    if (at !== -1 && at < from) at = s.indexOf(ch, from)
    return at
  }
}

/**
 * A runner's page made self-contained (§8.2): its relative stylesheets inlined as `<style>`, its relative pictures
 * (in `<img>` and in CSS `url()`) as `data:` pictures when small enough; everything else (scripts, outside files) is
 * left for the sanitizer to drop. Linear in the page; throws `ProtoRefused('mock_too_large')` past `PAGE_BUILT_MAX`.
 */
export function inlinePrototypePage(files: Map<string, Uint8Array>, page: string): string {
  const html = Buffer.from(files.get(page) ?? new Uint8Array()).toString('utf8')
  if (html.length > MOCK_HTML_MAX_BYTES) throw new ProtoRefused('mock_too_large')
  /** What may still be added: pictures and stylesheets alike. */
  let budget = MOCK_HTML_MAX_BYTES - html.length
  const dataUri = (path: string | null): string | null => {
    if (!path) return null
    const type = IMAGE_TYPES[path.split('.').pop()?.toLowerCase() ?? '']
    const bytes = files.get(path)
    if (!type || !bytes || bytes.length > INLINE_IMAGE_MAX) return null
    // Measured before it is encoded (re-review L3): a picture repeated past the budget is never base64'd.
    if (Math.ceil(bytes.length / 3) * 4 + type.length + 13 > budget) return null
    const uri = `data:${type};base64,${Buffer.from(bytes).toString('base64')}`
    if (uri.length > budget) return null
    budget -= uri.length
    return uri
  }
  /** Each `url(…)` of some CSS, in one pass. */
  const cssUrls = (css: string, from: string): string => {
    const lower = asciiLower(css)
    const close1 = nextOf(css, '"')
    const close2 = nextOf(css, "'")
    const close3 = nextOf(css, ')')
    let out = ''
    let pos = 0
    for (let i = lower.indexOf('url(', pos); i >= 0; i = lower.indexOf('url(', pos)) {
      let at = i + 4
      while (at < css.length && /\s/.test(css[at]!)) at++
      const q = css[at] === '"' || css[at] === "'" ? css[at]! : ''
      const close = q === '"' ? close1(at + 1) : q ? close2(at + 1) : close3(at)
      if (close < 0 || close - at > REF_MAX) {
        out += css.slice(pos, i + 4)
        pos = i + 4
        continue
      }
      const ref = q ? css.slice(at + 1, close) : css.slice(at, close).trim()
      let end = q ? close + 1 : close
      while (end < css.length && /\s/.test(css[end]!)) end++
      if (css[end] !== ')') {
        out += css.slice(pos, i + 4)
        pos = i + 4
        continue
      }
      const uri = dataUri(protoPath(from, ref))
      out += css.slice(pos, i) + (uri ? `url(${uri})` : css.slice(i, end + 1))
      pos = end + 1
    }
    return out + css.slice(pos)
  }

  let out = eachTag(html, 'link', (tag) => {
    const rel = attr(tag, 'rel')
    if (!rel || !/stylesheet/i.test(rel.value)) return ''
    const href = attr(tag, 'href')
    const path = href ? protoPath(page, href.value) : null
    const bytes = path ? files.get(path) : undefined
    if (!path || !bytes || bytes.length > CSS_MAX || bytes.length > budget) return ''
    budget -= bytes.length
    return `<style>${cssUrls(Buffer.from(bytes).toString('utf8'), path).replace(/<\//g, '<\\/')}</style>`
  })
  out = eachTag(out, 'img', (tag) => {
    const src = attr(tag, 'src')
    if (!src || src.end - src.start > REF_MAX) return tag
    const uri = dataUri(protoPath(page, src.value))
    return uri ? `${tag.slice(0, src.start)}${uri}${tag.slice(src.end)}` : tag
  })
  // <style> blocks: up to their </style> (or the end).
  {
    const lower = asciiLower(out)
    let next = ''
    let pos = 0
    for (let i = lower.indexOf('<style', pos); i >= 0; i = lower.indexOf('<style', pos)) {
      const tagEnd = lower.indexOf('>', i)
      if (tagEnd < 0) break
      const close = lower.indexOf('</style', tagEnd)
      const stop = close < 0 ? out.length : close
      next += out.slice(pos, tagEnd + 1) + cssUrls(out.slice(tagEnd + 1, stop), page)
      pos = stop
      if (close < 0) break
    }
    out = next + out.slice(pos)
  }
  // style="…" attributes.
  {
    const re = /\sstyle\s*=\s*"/gi
    let next = ''
    let pos = 0
    for (let m = re.exec(out); m; m = re.exec(out)) {
      const at = m.index + m[0].length
      const close = out.indexOf('"', at)
      if (close < 0) break
      if (close - at <= STYLE_ATTR_MAX) next += out.slice(pos, at) + cssUrls(out.slice(at, close).replace(/&quot;/g, '"'), page).replace(/"/g, '&quot;')
      else next += out.slice(pos, close)
      pos = close
      re.lastIndex = close + 1
    }
    out = next + out.slice(pos)
  }
  if (out.length > PAGE_BUILT_MAX) throw new ProtoRefused('mock_too_large')
  return out
}

/**
 * `<a href="…">` to a page of the list → `data-goto="S-<n>"` (the href dropped), `n` the target's place in `screens`;
 * every other link is left for the sanitizer and the frame's script, which stop it. A listed path with its `?state=`
 * wins over the bare page. One pass over the page.
 */
export function prototypeClickThroughs(html: string, page: string, screens: { path: string }[]): string {
  const targets = screens.map((s) => ({ page: protoPath('', s.path.split('?')[0]!), full: s.path }))
  return eachTag(html, 'a', (tag) => {
    const href = attr(tag, 'href')
    if (!href || href.end - href.start > REF_MAX || attr(tag, 'data-goto')) return tag
    const target = protoPath(page, href.value)
    if (!target) return tag
    const query = href.value.split('#')[0]!.split('?')[1]
    const n = (query ? targets.findIndex((t) => t.page === target && t.full.endsWith(`?${query}`)) : -1) + 1 || targets.findIndex((t) => t.page === target) + 1
    if (!n) return tag
    // The href (with its quotes, if any) out, the click-through in.
    const q = tag[href.start - 1] === '"' || tag[href.start - 1] === "'" ? 1 : 0
    const nameAt = tag.slice(0, href.start - q).search(/\shref\s*=\s*$/i)
    return `${tag.slice(0, nameAt)} data-goto="S-${n}"${tag.slice(href.end + q)}`
  })
}

/** `screens.json` as read for a view and an import: lenient (an import also takes `<key>--<state>` captures). */
const ScreensJson = z.object({
  screens: z.array(z.object({ key: z.string().max(60), title: z.string().max(200).default(''), path: z.string().max(200) })).max(60),
})

export type ProtoScreen = { key: string; title: string; path: string; page: string | null }
/** A view's screen keys (`UiMockupScreens`); the list a view shows, and numbers its click-throughs by. */
const VIEW_KEY = /^[a-z0-9][a-z0-9-]{0,39}$/
export type ProtoBuild = { screens: ProtoScreen[]; pages: Record<string, { html: string } | { refused: string }> }

/**
 * The zip's screen list and the pages asked for (by key; `null`: the first `max` listed), each made self-contained
 * or the reason it was refused. `view`: the list is only the screens a view shows (a page that is there, a view key,
 * at most `max`), and links between them become click-throughs numbered by that list. Throws `ProtoRefused` for the
 * zip.
 */
export function buildPrototype(data: Uint8Array, opts: { keys: string[] | null; max: number; view: boolean }): ProtoBuild {
  const files = readPrototypeZip(data)
  let listed: z.infer<typeof ScreensJson>['screens'] = []
  try {
    const json = files.get('screens.json')
    const r = json && json.length <= 200_000 ? ScreensJson.safeParse(JSON.parse(Buffer.from(json).toString('utf8') || '{}')) : null
    if (r?.success) listed = r.data.screens
  } catch {
    // Not JSON: no screens.
  }
  let screens = listed.map((s) => {
    const p = protoPath('', s.path)
    return { key: s.key, title: s.title, path: s.path, page: p && files.has(p) ? p : null }
  })
  if (opts.view) screens = screens.filter((s) => s.page && VIEW_KEY.test(s.key)).slice(0, opts.max)
  const wanted = opts.keys ?? screens.filter((s) => s.page).slice(0, opts.max).map((s) => s.key)
  const pages: ProtoBuild['pages'] = {}
  for (const key of wanted.slice(0, opts.max)) {
    const s = screens.find((x) => x.key === key)
    if (!s?.page) {
      pages[key] = { refused: 'page_missing' }
      continue
    }
    try {
      const html = inlinePrototypePage(files, s.page)
      pages[key] = { html: opts.view ? prototypeClickThroughs(html, s.page, screens) : html }
    } catch (err) {
      pages[key] = { refused: err instanceof ProtoRefused ? err.message : 'import_failed' }
    }
  }
  return { screens, pages }
}
