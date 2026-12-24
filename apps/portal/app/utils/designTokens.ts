import { DesignSystem, designIssues, joinDesignDoc, kitSource, splitDesignDoc, type DesignApp, type DesignSource } from '@yoda/shared'

/**
 * The typed values of a design document (docs/design/design-system-structure.md) as rows a person can check and
 * correct. Each row knows where its value sits in the structure, so a correction is written back to that place.
 */
export interface TokenRow {
  path: (string | number)[]
  /** The item it belongs to; two rows of one item share it (a colour's light and dark value). */
  item: (string | number)[]
  label: string
  value: string
  /** `list`: one value per line. */
  kind: 'color' | 'text' | 'list' | 'bool'
  source: DesignSource
  guess: boolean
  /** The kit group and field, when the source and guess live in the group's `except`. */
  field?: string
}
export type TokenSectionKey = 'colors' | 'typography' | 'spacing' | 'radius' | 'shadow' | 'kit'
export interface TokenSection {
  key: TokenSectionKey
  rows: TokenRow[]
}

const TYPE_FIELDS = ['family', 'size', 'weight', 'lineHeight', 'letterSpacing'] as const
const KIT_SKIP = new Set(['source', 'guess', 'except'])
const COLOR = /^(#[0-9a-f]{3,8}|(rgb|hsl|hwb|lab|lch|oklab|oklch)a?\(.*\)|[a-z]{3,20})$/i
const isColorField = (f: string) => /(Bg|Text)$/.test(f)

export function tokenSections(app: DesignApp, index: number): TokenSection[] {
  const at = ['apps', index]
  const out: TokenSection[] = []
  const add = (key: TokenSectionKey, rows: TokenRow[]) => rows.length && out.push({ key, rows })
  add('colors', app.colors.flatMap((c, i) => {
    const item = [...at, 'colors', i]
    const row = { item, kind: 'color' as const, source: c.source, guess: c.guess }
    return [{ ...row, path: [...item, 'value'], label: c.name, value: c.value }, ...(c.dark ? [{ ...row, path: [...item, 'dark'], label: `${c.name} (dark)`, value: c.dark }] : [])]
  }))
  add('typography', app.typography.flatMap((ty, i) => {
    const item = [...at, 'typography', i]
    return TYPE_FIELDS.filter(f => ty[f]).map(f => ({ item, path: [...item, f], label: `${ty.name} · ${f}`, value: ty[f]!, kind: 'text' as const, source: ty.source, guess: ty.guess }))
  }))
  for (const key of ['spacing', 'radius', 'shadow'] as const) {
    add(key, app[key].map((s, i) => ({ item: [...at, key, i], path: [...at, key, i, 'value'], label: s.name, value: s.value, kind: 'text' as const, source: s.source, guess: s.guess })))
  }
  add('kit', Object.entries(app.kit ?? {}).flatMap(([name, group]) => {
    if (!group) return []
    const item = [...at, 'kit', name]
    return Object.entries(group).flatMap(([f, v]): TokenRow[] => {
      if (KIT_SKIP.has(f) || v === undefined) return []
      const base = { item, field: f, ...kitSource(group, f) }
      if (name === 'text') return Object.entries(v as Record<string, string>).map(([x, y]) => ({ ...base, path: [...item, f, x], label: `text · ${f} · ${x}`, value: y, kind: 'text' }))
      const label = `${name} · ${f}`
      if (f === 'menu') return [{ ...base, path: [...item, f], label, value: (v as { label: string }[]).map(m => m.label).join('\n'), kind: 'list' }]
      if (typeof v === 'boolean') return [{ ...base, path: [...item, f], label, value: String(v), kind: 'bool' }]
      return [{ ...base, path: [...item, f], label, value: String(v), kind: isColorField(f) ? 'color' : 'text' }]
    })
  }))
  return out
}

/** A colour the browser can paint as it is; `var(--x)` and the like mean nothing outside the project. */
export const paintable = (value: string): boolean => COLOR.test(value.trim())

/**
 * The document with a person's corrections (`path` as JSON → text) and its main app. A corrected value is no longer a
 * guess; an emptied one is removed where it may be. Returns the new Markdown, or why it can not be stored.
 */
export function correctDesign(markdown: string, rows: TokenRow[], edits: Record<string, string>, primary?: number | null): { markdown: string } | { error: string } {
  const { prose, design, error } = splitDesignDoc(markdown)
  if (!design) return { error: error ?? 'missing' }
  const next = structuredClone(design) as Record<string, any>
  const get = (path: (string | number)[]) => path.reduce((o: any, k) => o?.[k], next)
  for (const r of rows) {
    const text = edits[JSON.stringify(r.path)]
    if (text === undefined || text === r.value) continue
    const last = r.path.at(-1)!
    const parent = get(r.path.slice(0, -1))
    const v = text.trim()
    if (r.kind === 'list') {
      const old = parent[last] as { label: string; icon: string | null }[]
      parent[last] = v.split('\n').map(x => x.trim()).filter(Boolean).map(label => ({ label, icon: old.find(o => o.label === label)?.icon ?? null }))
    } else if (r.kind === 'bool') parent[last] = v === 'true'
    else if (v) parent[last] = v
    else if (r.field) parent[last] = undefined
    // A colour's value has to stay (the check below says so); its dark value and a type's parts may go.
    else parent[last] = last === 'value' ? '' : null
    const item = get(r.item)
    if (r.field) item.except = { ...item.except, [r.field]: { ...item.except?.[r.field], guess: false } }
    else item.guess = false
  }
  if (primary !== undefined) next.apps.forEach((a: DesignApp, i: number) => (a.primary = i === primary))
  const p = DesignSystem.safeParse(next)
  return p.success ? { markdown: joinDesignDoc(prose, p.data) } : { error: designIssues(p.error, 3) }
}
