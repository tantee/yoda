import { z } from 'zod'

/**
 * The look of a mock screen (docs/design/mockup-realism.md, phase 1). The AI writes what is on a page, with the fixed
 * `y-*` classes below; how it looks is Yoda's: `compileLook` turns the project's confirmed design document into a style
 * sheet, `composeShell` puts the product's header and menu around the page, and core takes out any look the page
 * brings itself. The compiled look is kept with the round, so a page never changes after it was made.
 *
 * The document's values were read from a repository by an AI, so none is ever copied into the style sheet: every colour,
 * length, weight and shadow is parsed here and written again. What cannot be read takes the neutral look's value and is
 * named in `fallback`.
 */

/** The kit's version, kept with each look (its CSS is kept too, so a newer kit never restyles an older page). */
export const MOCK_KIT = 1
export const MOCK_LOOK_CSS_MAX = 24_000

/** Why a page has the neutral look and not the product's. */
export const MockNeutralReason = z.enum(['missing', 'unconfirmed', 'no_ai', 'unreadable', 'no_primary'])
export type MockNeutralReason = z.infer<typeof MockNeutralReason>

/** What a screen says about its look (the style sheet itself travels only inside the frame's document). */
export const MockLookView = z.object({
  /** Null: the look of the project's confirmed design document. */
  neutral: MockNeutralReason.nullable(),
  /** The design document (knowledge entry) and its version, and the app whose look it is. */
  entryId: z.string().uuid().nullable().default(null),
  version: z.number().int().nullable().default(null),
  app: z.string().nullable().default(null),
  /** The product's font when Yoda cannot show it (the page is in IBM Plex Sans Thai). */
  font: z.string().nullable().default(null),
  /** Groups (`button`) or single values (`button.radius`) that took the neutral value. */
  fallback: z.array(z.string()).default([]),
  /** Groups with a value the document marks as a guess. */
  guessed: z.array(z.string()).default([]),
  /** Colour pairs below 4.5:1, as they are in the document (never changed silently). */
  contrast: z.array(z.enum(['text_surface', 'text_background', 'primary_surface', 'on_primary', 'menu', 'header', 'table_head'])).default([]),
})
export type MockLookView = z.infer<typeof MockLookView>

/** The look as a round keeps it. */
export const MockLook = MockLookView.extend({ mode: z.literal('kit'), kit: z.number().int(), css: z.string().max(MOCK_LOOK_CSS_MAX) })
export type MockLook = z.infer<typeof MockLook>


type Named = { name: string; value: string; guess?: boolean }
/**
 * What a look reads of one app of the design document (`DesignApp`, design-system.ts, is one). `kit` holds the
 * component sizes and the shell; it is read value by value, so a document without it, or with half of it, still works.
 */
export type LookApp = {
  name: string
  primary?: boolean
  library?: { name: string; version?: string } | null
  colors?: (Named & { role: string })[]
  typography?: { name: string; family?: string | null; size?: string | null; weight?: string | null; lineHeight?: string | null; guess?: boolean }[]
  radius?: Named[]
  shadow?: Named[]
  components?: { name: string; variants?: string[]; use?: string }[]
  patterns?: { kind: string; name: string; description?: string }[]
  wording?: { languages?: string[]; notes?: string } | null
  kit?: unknown
}

/** The app mock screens follow: the only one, or the one marked primary; null when nobody said which. */
export function primaryApp<T extends { primary?: boolean }>(apps: readonly T[]): T | null {
  if (apps.length === 1) return apps[0]!
  const marked = apps.filter((a) => a.primary)
  return marked.length === 1 ? marked[0]! : null
}

// ---------------------------------------------------------------------------------------------------------------
// Reading values

const hex2 = (n: number) => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, '0')

/** A colour as `#rrggbb` or `#rrggbbaa`; null for anything else (a variable, a name, a mix, broken text). */
export function parseColor(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const s = v.trim().toLowerCase()
  if (s === 'white') return '#ffffff'
  if (s === 'black') return '#000000'
  let m = /^#([0-9a-f]{3,4})$/.exec(s)
  if (m) return `#${[...m[1]!].map((c) => c + c).join('')}`
  if (/^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/.test(s)) return s
  m = /^(rgb|hsl)a?\(\s*([^()]{3,60})\)$/.exec(s)
  if (!m) return null
  const p = m[2]!.split(/[\s,/]+/).filter(Boolean)
  if (p.length < 3 || p.length > 4) return null
  const num = (x: string, unit: string, scale: number) => {
    const n = /^(-?\d+(?:\.\d+)?|\.\d+)(%|deg)?$/.exec(x)
    if (!n || (n[2] && n[2] !== unit)) return null
    return Number(n[1]) * (n[2] === '%' ? scale : 1)
  }
  const a = p[3] === undefined ? 1 : num(p[3], '%', 0.01)
  if (a === null || a < 0 || a > 1) return null
  let rgb: number[]
  if (m[1] === 'rgb') {
    const c = p.slice(0, 3).map((x) => num(x, '%', 2.55))
    if (c.some((x) => x === null || x < 0 || x > 255)) return null
    rgb = c as number[]
  } else {
    const h = num(p[0]!, 'deg', 1)
    const sat = p[1]!.endsWith('%') ? num(p[1]!, '%', 0.01) : null
    const l = p[2]!.endsWith('%') ? num(p[2]!, '%', 0.01) : null
    if (h === null || sat === null || l === null || sat < 0 || sat > 1 || l < 0 || l > 1) return null
    const f = (n: number) => {
      const k = (n + (((h % 360) + 360) % 360) / 30) % 12
      return 255 * (l - sat * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)))
    }
    rgb = [f(0), f(8), f(4)]
  }
  return `#${rgb.map(hex2).join('')}${a < 1 ? hex2(a * 255) : ''}`
}

/** A length in pixels (`12px`, `0.75rem`, `12`, `0`), within `min` and `max`; null for anything else. */
export function parseLength(v: unknown, min: number, max: number): number | null {
  const m = typeof v === 'number' ? [String(v), String(v), 'px'] : typeof v === 'string' ? /^(\d+(?:\.\d+)?|\.\d+)(px|rem)?$/.exec(v.trim().toLowerCase()) : null
  if (!m) return null
  const n = Number(m[1]) * (m[2] === 'rem' ? 16 : 1)
  return Number.isFinite(n) && n >= min && n <= max ? Math.round(n * 100) / 100 : null
}

const parseWeight = (v: unknown): number | null => {
  const n = v === 'bold' ? 700 : v === 'normal' ? 400 : Number(typeof v === 'string' ? v.trim() || NaN : typeof v === 'number' ? v : NaN)
  return Number.isInteger(n) && n >= 100 && n <= 900 ? n : null
}

/** A box shadow of at most four layers, written again from its parts; null for anything else. */
export function parseShadow(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 200) return null
  const s = v.trim().toLowerCase()
  if (s === 'none' || s === '0') return 'none'
  const layers = s.split(/,(?![^(]*\))/)
  if (layers.length > 4) return null
  const out: string[] = []
  for (const layer of layers) {
    const c = /(#[0-9a-f]{3,8}|(?:rgb|hsl)a?\([^()]*\))/.exec(layer)
    const color = c ? parseColor(c[1]) : null
    if (!c || !color) return null
    const rest = layer.replace(c[1]!, ' ').trim().split(/\s+/).filter(Boolean)
    const inset = rest[0] === 'inset' ? rest.shift() : rest.at(-1) === 'inset' ? rest.pop() : null
    if (rest.length < 2 || rest.length > 4) return null
    const px = rest.map((x) => (x.startsWith('-') ? parseLength(x.slice(1), 0, 100) : parseLength(x, 0, 100)))
    if (px.some((x) => x === null) || rest[2]?.startsWith('-')) return null
    out.push(`${inset ? 'inset ' : ''}${px.map((x, i) => `${rest[i]!.startsWith('-') ? '-' : ''}${x}px`).join(' ')} ${color}`)
  }
  return out.join(',')
}

const channels = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16))
/** `top` (may be see-through) over the opaque `under`. */
function over(top: string, under: string, alpha = top.length === 9 ? parseInt(top.slice(7), 16) / 255 : 1): string {
  const u = channels(under)
  return `#${channels(top).map((x, i) => hex2(x * alpha + u[i]! * (1 - alpha))).join('')}`
}
const luminance = (c: string) => {
  const [r, g, b] = channels(c).map((x) => (x / 255 <= 0.04045 ? x / 255 / 12.92 : ((x / 255 + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}
/** The WCAG contrast of two colours (`#rrggbb`, the first may be see-through). */
export function contrastRatio(text: string, back: string): number {
  const b = over(back, '#ffffff')
  const [hi, lo] = [luminance(over(text, b)), luminance(b)].sort((x, y) => y - x)
  return (hi! + 0.05) / (lo! + 0.05)
}
const readableOn = (back: string, dark: string) => (contrastRatio('#ffffff', back) >= contrastRatio(dark, back) ? '#ffffff' : dark)

// ---------------------------------------------------------------------------------------------------------------
// Compiling

const FONT = "'IBM Plex Sans Thai','IBM Plex Sans',system-ui,sans-serif"
type MenuItem = { label: string }
export type MockShell = { kind: 'sidebar' | 'topbar' | 'both' | 'none'; brand: string; menu: MenuItem[] }
export type CompiledLook = { css: string; shell: MockShell } & Pick<MockLookView, 'font' | 'fallback' | 'guessed' | 'contrast'>

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {})
const words = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/[\s\u0000-\u001f]+/g, ' ').trim().slice(0, max) : '')

/** The style sheet and the shell of a design document's app; null: the neutral look. Never throws. */
export function compileLook(app: LookApp | null): CompiledLook {
  const fallback = new Set<string>()
  const guessed = new Set<string>()
  const kit = obj(app?.kit)
  const group = (g: string) => obj(kit[g])
  /** One value of the kit (missing: undefined). Its group says whether it is a guess, `except` when one field differs. */
  const raw = (g: string, k: string): unknown => {
    const grp = group(g)
    const v = grp[k] ?? undefined
    if (v !== undefined && (obj(obj(grp.except)[k]).guess ?? grp.guess) === true) guessed.add(g)
    return v
  }
  const used = new Set<string>()
  const wanted = new Set<string>()
  /** The document's value when it reads, else another place of the document, else the neutral one (and said so). */
  function pick<T>(g: string, k: string, read: (v: unknown) => T | null, neutral: T, derived?: () => T | null): T {
    wanted.add(g)
    const v = raw(g, k)
    const got = v === undefined ? null : read(v)
    if (v !== undefined && got === null) fallback.add(`${g}.${k}`)
    const out = got ?? derived?.() ?? null
    if (out !== null) used.add(g)
    return out ?? neutral
  }
  const oneOf =
    <T extends string>(...list: T[]) =>
    (v: unknown): T | null =>
      list.includes(v as T) ? (v as T) : null
  const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null)
  const px = (min: number, max: number) => (v: unknown) => parseLength(v, min, max)

  // Colours, by what they are for.
  function color(role: string, neutral: string): string {
    wanted.add('color')
    const c = app?.colors?.find((x) => x.role === role)
    if (!c) return neutral
    const got = parseColor(c.value)
    if (!got) {
      fallback.add(`color.${role}`)
      return neutral
    }
    if (c.guess) guessed.add('color')
    used.add('color')
    return got
  }
  const surface = over(color('surface', '#ffffff'), '#ffffff')
  const background = over(color('background', '#f3f4f6'), '#ffffff')
  const text = color('text', '#1f2933')
  const muted = color('text-muted', over(text, surface, 0.68 * (text.length === 9 ? parseInt(text.slice(7), 16) / 255 : 1)))
  const primary = over(color('primary', '#4b5563'), '#ffffff')
  const solidText = over(text, surface)
  const onPrimary = color('on-primary', readableOn(primary, solidText))
  const border = color('border', '#d5dae1')
  const tone = { info: color('info', '#475569'), success: color('success', '#2e7d32'), warning: color('warning', '#9a5b00'), error: color('error', '#b3261e') }

  // Words and sizes of text: the kit's, else the typography entry named so.
  const type = (names: RegExp) => app?.typography?.find((x) => names.test(x.name))
  const heading = (k: 'h1' | 'h2' | 'h3' | 'body' | 'small', names: RegExp, size: number, weight: number) => {
    const g = obj(raw('text', k))
    const own = g.size !== undefined && g.size !== null
    const from: { size?: unknown; weight?: unknown; lineHeight?: unknown; guess?: unknown } | undefined = own ? g : type(names)
    wanted.add('text')
    const s = parseLength(from?.size, 9, 72)
    const w = parseWeight(from?.weight)
    if (from && from.size !== undefined && from.size !== null && s === null) fallback.add(`text.${k}`)
    if (s !== null) used.add('text')
    if (s !== null && from?.guess === true) guessed.add('text')
    const at = s ?? size
    const lh = from?.lineHeight
    const ratio = typeof lh === 'number' || (typeof lh === 'string' && /^\d(?:\.\d+)?$/.test(lh.trim())) ? Number(lh) : null
    const line = ratio !== null && ratio >= 1 && ratio <= 2.5 ? Math.round(at * ratio) : (parseLength(lh, at, at * 2.5) ?? Math.round(at * 1.5))
    return `font-size:${at}px;font-weight:${w ?? weight};line-height:${line}px`
  }
  const h1 = heading('h1', /^(?:h1|display|page.?title)$/i, 26, 600)
  const h2 = heading('h2', /^(?:h2|title|heading|section.?title)$/i, 20, 600)
  const h3 = heading('h3', /^(?:h3|subtitle|sub.?heading)$/i, 16, 600)
  const body = heading('body', /^(?:body|base|text|paragraph|default)(?:[-_ ]?(?:1|md|medium|base))?$/i, 15, 400)
  const small = heading('small', /^(?:small|caption|sm|label|body[-_ ]?(?:2|sm|small))$/i, 13, 400)

  /** A radius the document names after the component; a plain default one is a likeness, so a guess. */
  const radiusOf = (g: string, names: RegExp) => () => {
    const list = app?.radius ?? []
    const named = list.find((r) => names.test(r.name))
    const r = named ?? list.find((x) => /^(?:default|base|md|medium)$/i.test(x.name))
    const got = r ? parseLength(r.value, 0, 9999) : null
    if (got !== null && (!named || r!.guess)) guessed.add(g)
    return got
  }
  const btnNames = /button|btn/i
  const cardNames = /card|surface|panel/i
  const fieldNames = /field|input|control/i
  const kinds = oneOf('solid', 'outline', 'tonal', 'text')
  const btn = {
    height: pick('button', 'height', px(20, 72), 38),
    radius: pick('button', 'radius', px(0, 9999), 6, radiusOf('button', btnNames)),
    padX: pick('button', 'padX', px(0, 64), 16),
    size: pick('button', 'size', px(10, 24), 14),
    weight: pick('button', 'weight', parseWeight, 500),
    upper: pick('button', 'uppercase', bool, false),
    primary: pick('button', 'primary', kinds, 'solid'),
    secondary: pick('button', 'secondary', kinds, 'outline'),
  }
  const field = {
    height: pick('field', 'height', px(24, 80), 40),
    radius: pick('field', 'radius', px(0, 9999), 6, radiusOf('field', fieldNames)),
    variant: pick('field', 'variant', oneOf('outlined', 'filled', 'underlined'), 'outlined'),
    label: pick('field', 'label', oneOf('above', 'floating', 'left'), 'above'),
  }
  const table = {
    row: pick('table', 'rowHeight', px(24, 96), 44),
    headBg: pick('table', 'headBg', parseColor, over(text, surface, 0.05)),
    headText: pick('table', 'headText', parseColor, solidText),
    headWeight: pick('table', 'headWeight', parseWeight, 600),
    lines: pick('table', 'lines', oneOf('rows', 'grid', 'none'), 'rows'),
    striped: pick('table', 'striped', bool, false),
  }
  const shadowOf = () => {
    const s = app?.shadow?.find((x) => cardNames.test(x.name))
    return s ? parseShadow(s.value) : null
  }
  const card = {
    radius: pick('card', 'radius', px(0, 64), 8, radiusOf('card', cardNames)),
    padding: pick('card', 'padding', px(4, 64), 20),
    border: pick('card', 'border', (v) => {
      // `true`, `1px`, `1px solid #ddd` or `none`: a width, in the colour it names or the border's.
      if (v === true || v === false) return v ? `1px solid ${border}` : '0'
      if (typeof v === 'number') return parseLength(v, 0, 8) === null ? null : v ? `${v}px solid ${border}` : '0'
      if (typeof v !== 'string') return null
      if (/^(?:none|0|0px)$/i.test(v.trim())) return '0'
      const m = /^(\d+(?:\.\d+)?px)(?:\s+solid)?(?:\s+(\S.*))?$/i.exec(v.trim())
      const w = m ? parseLength(m[1], 0, 8) : null
      const c = m?.[2] ? parseColor(m[2]) : border
      return w === null || !c ? null : `${w}px solid ${c}`
    }, `1px solid ${border}`),
    shadow: pick('card', 'shadow', parseShadow, 'none', shadowOf),
  }
  const alert = { radius: pick('alert', 'radius', px(0, 9999), 6), variant: pick('alert', 'variant', oneOf('tonal', 'solid', 'outline'), 'tonal') }
  const choice = { radius: pick('choice', 'radius', px(0, 9999), Math.min(btn.radius, 12)), height: pick('choice', 'height', px(24, 160), 56) }
  const chip = { radius: pick('chip', 'radius', px(0, 9999), 999), height: pick('chip', 'height', px(16, 48), 24) }
  const tabs = { radius: pick('tabs', 'radius', px(0, 9999), 0), height: pick('tabs', 'height', px(24, 80), 40) }
  const dialog = pick('dialog', 'radius', px(0, 64), card.radius)
  const maxWidth = pick('content', 'maxWidth', px(320, 2400), 1200)
  const compact = pick('content', 'density', oneOf('comfortable', 'compact'), 'comfortable') === 'compact'

  // The shell: the product's header and menu. Its labels are text only.
  const kind = pick('shell', 'kind', oneOf('sidebar', 'topbar', 'both', 'none'), 'none')
  const menuRaw = raw('shell', 'menu')
  const shell: MockShell = {
    kind,
    brand: words(raw('shell', 'brand'), 60),
    menu: (Array.isArray(menuRaw) ? menuRaw : []).map((m) => ({ label: words(typeof m === 'string' ? m : obj(m).label, 40) })).filter((m) => m.label).slice(0, 14),
  }
  const navBg = over(pick('shell', 'navBg', parseColor, surface), surface)
  const navText = pick('shell', 'navText', parseColor, readableOn(navBg, solidText))
  const activeBg = pick('shell', 'activeBg', parseColor, over(navText, navBg, 0.14))
  const activeText = pick('shell', 'activeText', parseColor, navText)
  // One bar on top holds the menu: a document may have named its colour as the menu's or as the header's.
  const barBg = over(pick('shell', 'barBg', parseColor, surface, () => (kind === 'topbar' ? parseColor(raw('shell', 'navBg')) : null)), surface)
  const barText = pick('shell', 'barText', parseColor, readableOn(barBg, solidText))
  const nav = { width: pick('shell', 'navWidth', px(48, 400), 232), item: pick('shell', 'itemRadius', px(0, 9999), 6), bar: pick('shell', 'barHeight', px(32, 120), 56) }

  if (app) {
    for (const g of wanted) {
      if (used.has(g)) continue
      for (const f of fallback) if (f.startsWith(`${g}.`)) fallback.delete(f)
      fallback.add(g)
    }
  }
  const family = app?.typography?.map((x) => x.family).find((f) => typeof f === 'string' && /[a-z]/i.test(f)) ?? null
  const first = family ? words(family.split(',')[0]!.replace(/["']/g, ''), 60) : ''
  const font = first && !/^(?:IBM Plex Sans(?: Thai)?|var\(.*|inherit|system-ui|sans-serif)$/i.test(first) ? first : null

  const pairs: [MockLookView['contrast'][number], string, string][] = [
    ['text_surface', text, surface],
    ['text_background', text, background],
    ['primary_surface', primary, surface],
    ['on_primary', onPrimary, primary],
    ...(kind === 'sidebar' || kind === 'both' ? [['menu', navText, navBg] as [MockLookView['contrast'][number], string, string]] : []),
    ['header', barText, barBg],
    ['table_head', table.headText, over(table.headBg, surface)],
  ]
  const contrast = app ? pairs.filter(([, a, b]) => contrastRatio(a, b) < 4.5).map(([n]) => n) : []

  const button = (k: 'solid' | 'outline' | 'tonal' | 'text', c: string, on: string) =>
    k === 'solid'
      ? `background:${c};color:${on};border-color:${c}`
      : k === 'tonal'
        ? `background:${over(c, surface, 0.14)};color:${c};border-color:transparent`
        : `background:transparent;color:${c};border-color:${k === 'outline' ? c : 'transparent'}`
  const input =
    field.variant === 'outlined'
      ? `background:${surface};border:1px solid ${border};border-radius:${field.radius}px`
      : `background:${field.variant === 'filled' ? over(text, surface, 0.05) : 'transparent'};border:0;border-bottom:1px solid ${muted};border-radius:${field.variant === 'filled' ? `${field.radius}px ${field.radius}px 0 0` : '0'}`
  const label = {
    above: '.y-label{display:block;margin-bottom:4px}',
    floating: `.y-field{position:relative;padding-top:8px}.y-label{position:absolute;top:0;left:10px;padding:0 4px;background:${surface};line-height:16px;font-size:12px}`,
    left: '.y-field{grid-template-columns:140px 1fr;align-items:center;column-gap:12px}.y-hint,.y-error{grid-column:2}',
  }[field.label]
  const toned = (sel: string, c: string) =>
    alert.variant === 'solid'
      ? `${sel}{background:${c};color:${readableOn(over(c, surface), solidText)};border-color:${c}}`
      : alert.variant === 'outline'
        ? `${sel}{background:${surface};color:${solidText};border-color:${c}}`
        : `${sel}{background:${over(c, surface, 0.12)};color:${solidText};border-color:${over(c, surface, 0.3)}}`
  const gap = compact ? 12 : 16
  const top = kind === 'topbar'
  const side = kind === 'sidebar' || kind === 'both'
  const navLine = over(navText, navBg, 0.12)
  const css = [
    // Pixels only: the SRS picture draws the page inside an SVG, where `rem` and `:root` are the SVG's.
    // A side menu's colour runs down the whole canvas, however short the page is in its frame.
    `body{font-family:${FONT};background:${side ? `linear-gradient(90deg,${navBg} ${nav.width - 1}px,${navLine} 0,${navLine} ${nav.width}px,${background} 0)` : background};color:${text};${body}}[hidden]{display:none!important}`,
    // The shell (composed by core).
    `.y-app{display:flex;${top || kind === 'none' ? 'flex-direction:column;' : ''}min-height:720px}`,
    top
      ? `.y-nav{display:flex;align-items:center;gap:20px;min-height:${nav.bar}px;padding:0 24px;background:${barBg};color:${barText};border-bottom:1px solid ${border}}.y-brand{padding:0}.y-menu{display:flex;flex-wrap:wrap;gap:4px}`
      : `.y-nav{flex:none;width:${nav.width}px;padding:8px;background:${navBg};color:${navText};border-right:1px solid ${navLine}}.y-brand{padding:12px 12px 16px}.y-menu{display:grid;gap:2px}`,
    `.y-brand{font-size:18px;font-weight:600;line-height:26px}.y-menu-item{display:block;padding:8px 12px;border-radius:${nav.item}px;font-size:14px;line-height:22px}.y-menu-item.is-on{background:${top ? over(barText, barBg, 0.14) : activeBg};color:${top ? barText : activeText};font-weight:500}`,
    `.y-main{flex:1;min-width:0}.y-bar{display:flex;align-items:center;min-height:${nav.bar}px;padding:8px 24px;${top ? '' : `background:${barBg};color:${barText};border-bottom:1px solid ${border};`}font-size:18px;font-weight:600;line-height:26px}`,
    `.y-content{display:block;max-width:${maxWidth}px;margin:0 auto;padding:${compact ? 16 : 24}px}`,
    // Text. Plain elements take the same look, so a page that forgets a class still fits.
    `:where(.y-content) :is(h1,h2,h3,h4,p){margin:0 0 ${compact ? 8 : 12}px}:where(.y-content) h1,.y-h1{${h1}}:where(.y-content) h2,.y-h2{${h2}}:where(.y-content) :is(h3,h4),.y-h3{${h3}}.y-small{${small};margin-bottom:4px}.y-muted{color:${muted}}.y-strong{font-weight:600}.y-right{text-align:right}:where(.y-content) a{color:${primary};text-decoration:none}`,
    // Buttons.
    `:where(.y-content) button,.y-btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:${btn.height}px;padding:0 ${btn.padX}px;border:1px solid;border-radius:${btn.radius}px;font-family:inherit;font-size:${btn.size}px;font-weight:${btn.weight};line-height:20px;white-space:nowrap;${btn.upper ? 'text-transform:uppercase;' : ''}${button(btn.secondary, primary, onPrimary)}}`,
    `.y-btn.is-primary{${button(btn.primary, primary, onPrimary)}}.y-btn.is-danger{${button(btn.primary, tone.error, readableOn(over(tone.error, surface), solidText))}}.y-btn.is-text{background:transparent;border-color:transparent;color:${primary}}.y-btn.is-danger.is-text{color:${tone.error}}.y-btn:disabled,.y-btn.is-off{opacity:.45}`,
    // Fields.
    `.y-field{display:grid;gap:0;margin:0 0 ${gap}px;min-width:0}.y-label{font-size:13px;line-height:20px;color:${muted}}${label}:where(.y-content) :is(input,select,textarea),.y-input{width:100%;min-height:${field.height}px;padding:8px 12px;font-family:inherit;font-size:14px;line-height:22px;color:${text};${input}}:where(.y-content) :is(input[type=checkbox],input[type=radio],input[type=range]){width:18px;min-height:0;height:18px;padding:0;margin:0;accent-color:${primary}}:where(.y-content) input[type=range]{width:100%}.y-check{display:flex;align-items:center;gap:8px;margin:0 0 8px}.y-hint{${small};color:${muted}}.y-error{${small};color:${tone.error}}.y-input.is-error{border-color:${tone.error}}`,
    // Boxes.
    `.y-card{background:${surface};border:${card.border};border-radius:${card.radius}px;box-shadow:${card.shadow};padding:${card.padding}px;margin:0 0 ${gap}px;min-width:0}.y-divider,:where(.y-content) hr{border:0;border-top:1px solid ${border};margin:${gap}px 0}`,
    `.y-alert{padding:12px 16px;margin:0 0 ${gap}px;border:1px solid;border-radius:${alert.radius}px}${toned('.y-alert', tone.info)}${toned('.y-alert.is-success', tone.success)}${toned('.y-alert.is-warning', tone.warning)}${toned('.y-alert.is-error', tone.error)}`,
    `.y-chip{display:inline-flex;align-items:center;min-height:${chip.height}px;padding:0 10px;border-radius:${chip.radius}px;font-size:12px;line-height:20px;font-weight:500;white-space:nowrap;background:${over(text, surface, 0.08)};color:${solidText}}${(['info', 'success', 'warning', 'error'] as const).map((k) => `.y-chip.is-${k}{background:${over(tone[k], surface, 0.14)}}`).join('')}`,
    `.y-dialog{max-width:520px;margin:32px auto;padding:24px;background:${surface};border-radius:${dialog}px;box-shadow:0 0 0 1px ${border},0 16px 40px #00000033}.y-empty{padding:40px 16px;text-align:center;color:${muted}}`,
    // Tables and lists.
    `:where(.y-content) table,.y-table{width:100%;border-collapse:collapse;margin:0 0 ${gap}px;font-size:14px;line-height:22px}:where(.y-content) :is(th,td){height:${table.row}px;padding:6px 12px;text-align:left;vertical-align:middle;${table.lines === 'grid' ? `border:1px solid ${border}` : table.lines === 'rows' ? `border-bottom:1px solid ${border}` : 'border:0'}}:where(.y-content) th{background:${table.headBg};color:${table.headText};font-weight:${table.headWeight};white-space:nowrap}${table.striped ? `:where(.y-content) tbody tr:nth-child(even){background:${over(text, surface, 0.03)}}` : ''}:where(.y-content) tr.is-on{background:${over(primary, surface, 0.1)}}`,
    `.y-list{list-style:none;padding:0;margin:0 0 ${gap}px}.y-item{display:flex;align-items:center;gap:12px;padding:10px 0;border-bottom:1px solid ${border}}`,
    // Tabs and choices.
    `.y-tabs{display:flex;flex-wrap:wrap;gap:4px;border-bottom:1px solid ${border};margin:0 0 ${gap}px}.y-tab{display:inline-flex;align-items:center;min-height:${tabs.height}px;padding:0 16px;border:0;border-bottom:2px solid transparent;border-radius:${tabs.radius}px ${tabs.radius}px 0 0;background:transparent;color:${muted};font-weight:500}.y-tab.is-on{color:${primary};border-bottom-color:${primary}}`,
    `.y-choices{display:grid;grid-template-columns:repeat(auto-fill,minmax(140px,1fr));gap:8px;margin:0 0 ${gap}px}.y-choice{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:0;min-height:${choice.height}px;padding:8px 12px;text-align:center;white-space:normal;background:transparent;color:${primary};border:1px solid ${primary};border-radius:${choice.radius}px}.y-choice.is-on{background:${primary};color:${onPrimary}}.y-choice.is-off{color:${muted};border-color:${border};background:${over(text, surface, 0.04)}}`,
    // Layout.
    `.y-row{display:flex;flex-wrap:wrap;align-items:center;gap:12px;margin:0 0 ${gap}px}.y-between{justify-content:space-between}.y-stack{display:grid;gap:${gap}px}.y-actions{display:flex;flex-wrap:wrap;justify-content:flex-end;gap:12px;margin-top:${gap + 8}px}.y-grow{flex:1;min-width:0}.y-cols-2,.y-cols-3,.y-cols-4{display:grid;gap:${gap}px;margin:0 0 ${gap}px;grid-template-columns:repeat(2,minmax(0,1fr))}.y-cols-3{grid-template-columns:repeat(3,minmax(0,1fr))}.y-cols-4{grid-template-columns:repeat(4,minmax(0,1fr))}`,
    // A group spaces its own parts, and nothing leaves a gap at the end of a box.
    `.y-row>*,.y-stack>*,.y-cols-2>*,.y-cols-3>*,.y-cols-4>*,:is(.y-card,.y-alert,.y-dialog,.y-item,.y-item>*,.y-content td)>:last-child{margin-bottom:0}.y-item>:last-child:not(:first-child){margin-left:auto}.y-item>.y-row{flex:1}.y-content>.y-btn{margin-bottom:${gap}px}`,
    // A picture's box (the hand editor's block).
    `.y-image{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;width:240px;max-width:100%;height:140px;margin:0 0 ${gap}px;background:${over(text, surface, 0.05)};border:1px dashed ${border};border-radius:${card.radius}px;color:${muted};font-size:13px}`,
    // The phone: the menu folds into a bar with a menu mark; columns stack; wide tables scroll.
    `@media(max-width:640px){body{background:${background}}.y-app{flex-direction:column}.y-nav{display:flex;align-items:center;justify-content:space-between;gap:12px;width:auto;min-height:52px;padding:0 16px;border-right:0}.y-brand{padding:0;font-size:16px}.y-menu{display:none}.y-nav::after{content:"";width:20px;height:2px;margin-right:2px;background:currentColor;box-shadow:0 6px 0 currentColor,0 -6px 0 currentColor}.y-bar{padding:8px 16px;font-size:16px}.y-content{padding:16px}.y-cols-2,.y-cols-3,.y-cols-4{grid-template-columns:minmax(0,1fr)}:where(.y-content) table,.y-table{display:block;overflow-x:auto}:where(.y-content) :is(th,td){min-width:112px}.y-choices{grid-template-columns:repeat(2,minmax(0,1fr))}.y-actions>.y-btn{flex:1}${field.label === 'left' ? '.y-field{grid-template-columns:1fr}.y-hint,.y-error{grid-column:1}' : ''}}`,
  ].join('\n')
  return { css, shell, font, fallback: [...fallback], guessed: [...guessed], contrast }
}

// ---------------------------------------------------------------------------------------------------------------
// The shell around a page

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
/** Core keeps `<main>` for the shell's content part only, so the page inside it can be found again. */
const MAIN_OPEN = '<main class="y-content">'
const MAIN_CLOSE = '</main>'

/** A page's content inside the product's header and menu, as plain markup (sanitized and edited as any page). */
export function composeShell(shell: MockShell, page: { title: string; active?: string; content: string }): string {
  const items = shell.menu.map((m) => `<a class="y-menu-item${m.label === page.active ? ' is-on' : ''}">${esc(m.label)}</a>`).join('')
  const nav = shell.kind === 'none' ? '' : `<nav class="y-nav"><div class="y-brand">${esc(shell.brand)}</div>${items ? `<div class="y-menu">${items}</div>` : ''}</nav>`
  return `<div class="y-app">${nav}<div class="y-main"><header class="y-bar">${esc(page.title)}</header>${MAIN_OPEN}${page.content}${MAIN_CLOSE}</div></div>`
}

/** The content of a page `composeShell` made; the page as it is when its shell was edited away. */
export function shellContent(html: string): string {
  const at = html.indexOf(MAIN_OPEN)
  const end = html.lastIndexOf(MAIN_CLOSE)
  return at >= 0 && end > at ? html.slice(at + MAIN_OPEN.length, end) : html
}

/** The classes the AI may use, for its prompt (the shell's are Yoda's). */
export const MOCK_KIT_GUIDE = `- Text: h1, h2, h3 and p as plain elements; y-small, y-muted, y-strong, y-right.
- Buttons: <button class="y-btn">; one main action per view with "y-btn is-primary"; "is-danger", "is-text"; disabled.
- Fields: <label class="y-field"><span class="y-label">…</span><input class="y-input" …></label> (select and textarea too); y-hint, y-error under it, "y-input is-error"; a checkbox or radio is <label class="y-check"><input type="checkbox"> …</label>.
- Boxes: y-card; y-alert with is-success, is-warning or is-error (plain: information); y-chip with is-info, is-success, is-warning or is-error; y-dialog; y-empty; y-divider.
- Data: <table class="y-table"> with thead and tbody (a picked row: tr class="is-on"); y-list with y-item rows.
- Tabs: y-tabs with y-tab ("is-on"). Things to pick (days, time slots): y-choices with <button class="y-choice"> ("is-on" picked, "is-off" not available).
- Layout: y-row (side by side), y-between (pushes apart, with y-row), y-stack, y-cols-2, y-cols-3, y-cols-4 (columns), y-grow, y-actions (the buttons at the end).`

/** What the AI is told of the design document: which components there are and when to use them, never values. */
export function designDigest(app: LookApp, shell: MockShell, max = 6000): string {
  const cut = (s: string | undefined, n: number) => words(s, n)
  const lines = [
    `Product: ${cut(app.name, 120)}${app.library ? `, built with ${cut(app.library.name, 60)}` : ''}`,
    ...(shell.menu.length ? [`Menu: ${shell.menu.map((m) => m.label).join(' | ')}`] : []),
    ...(app.wording?.notes ? [`Wording: ${cut(app.wording.notes, 1000)}`] : []),
    ...(app.patterns ?? []).map((p) => `Pattern (${cut(p.kind, 20)}) ${cut(p.name, 120)}: ${cut(p.description, 400)}`),
    ...(app.components ?? []).map((c) => `Component ${cut(c.name, 120)}${c.variants?.length ? ` [${c.variants.slice(0, 12).map((v) => cut(v, 40)).join(', ')}]` : ''}${c.use ? `: ${cut(c.use, 240)}` : ''}`),
  ]
  let out = ''
  for (const l of lines) {
    if (out.length + l.length + 1 > max) break
    out += `${l}\n`
  }
  return out.trim()
}

/** A kept page as a file of its own (the hand-off, a runner's input): its look goes in with it. */
export function pageWithLook(html: string, look: Pick<MockLook, 'css'> | null, baseCss: string): string {
  if (!look) return html
  return html.replace('<head>', () => `<head><style>${`${baseCss}\n${look.css}`.replace(/</g, '')}</style>`)
}
