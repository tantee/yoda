import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { vuetifyDefaults } from '@yoda/shared/ui/vuetify-theme'
import { describe, expect, it } from 'vitest'
import { parse } from 'vue/compiler-sfc'

// Fields in one row share one height (1.113.5, owner report: in project settings the "always review" select stood
// 22px taller than the "most waiting" field beside it). Every field gets its density and variant from the shared
// defaults, never from its own template, and main.css keeps a field's box from growing with its row. The 1.108.1 gap
// between stacked fields is checked by fieldSpacing.test.ts.

const APP = fileURLToPath(new URL('../app/', import.meta.url))
const MAIN_CSS = readFileSync(join(APP, 'assets/main.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const vueFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? vueFiles(join(dir, e.name)) : e.name.endsWith('.vue') ? [join(dir, e.name)] : []))

type Node = { type: number; tag: string; props?: Prop[]; children?: Node[]; loc: { start: { line: number } } }
type Prop = { type: number; name: string; value?: { content: string }; arg?: { content: string }; exp?: { content: string }; loc: { source: string } }

const FIELDS = ['VTextField', 'VTextarea', 'VSelect', 'VAutocomplete', 'VCombobox', 'VFileInput'] as const
const FIELD_TAG = /^(v-text-field|v-select|v-autocomplete|v-combobox|v-textarea|v-file-input|VTextField|VTextarea|VSelect|VAutocomplete|VCombobox|VFileInput)$/

/** Blocks main.css spaces as a stack of fields (1.108.1): a field after a field gets a top margin. */
const BLOCK_TAGS = /^(AppDialog|ConfirmDialog|v-card-text|v-window-item|v-tabs-window-item|v-expansion-panel-text)$/
const BLOCK_CLASSES = ['card-body', 'ws-card__body', 'dialog-card__body', 'field-stack']
const staticClasses = (n: Node) => (n.props ?? []).filter((p) => p.type === 6 && p.name === 'class').flatMap((p) => (p.value?.content ?? '').split(/\s+/)).filter(Boolean)
const isField = (n: Node) => n.type === 1 && FIELD_TAG.test(n.tag)
/** A single-line field (not a textarea) or a block whose first element is one. */
const startsWithLineField = (n: Node): boolean => {
  if (n.type !== 1) return false
  if (isField(n)) return !/textarea/i.test(n.tag)
  const first = (n.children ?? []).find((c) => c.type === 1)
  return !!first && isField(first) && !/textarea/i.test(first.tag)
}

const boundClass = (n: Node) => (n.props ?? []).find((p) => p.type === 7 && p.name === 'bind' && p.arg?.content === 'class')?.exp?.content ?? ''
/** The sizes a button may have, as written (`:size="needsProject ? 'default' : 'small'"` is checked where a field shows). */
const sizeOf = (n: Node): string => {
  const p = (n.props ?? []).find((x) => (x.type === 6 ? x.name : x.name === 'bind' ? x.arg?.content : undefined) === 'size')
  if (!p) return 'default'
  return p.type === 6 ? p.value?.content ?? 'default' : /'default'/.test(p.exp?.content ?? '') ? 'default' : p.exp?.content ?? ''
}
/** Whether an element lays its children out side by side: a flex row, or a grid whose last column is sized for its buttons. */
const isRow = (n: Node, cls: string[], scoped: string): boolean => {
  if (n.type !== 1 || cls.includes('flex-column')) return false
  if (cls.some((c) => /^d-(inline-)?flex$/.test(c)) || cls.includes('vf__line')) return true
  return [...scoped.matchAll(/([^{}]+)\{([^{}]*)\}/g)].some(([, sel, decl]) =>
    sel!.split(',').some((x) => cls.some((c) => new RegExp(`\\.${c}\\s*$`).test(x.trim())) || new RegExp(`>\\s*${n.tag}\\s*$`).test(x.trim()))
    && ((/display:\s*(inline-)?flex/.test(decl!) && !/flex-direction:\s*column/.test(decl!)) || (/display:\s*grid/.test(decl!) && /grid-template-columns:[^;]*\bauto\s*(;|$)/.test(decl!))))
}

const overrides: string[] = []
const blockRows: string[] = []
const nudged: string[] = []
/** 1.121.2: rows with a field, and the controls in them that are not the field's height. */
let actionRows = 0
const undersized: string[] = []
/** Which arm of a v-if / v-else chain each child is in (a <template> passes its arm to its children). */
const branches = (n: Node) => {
  const out = new Map<Node, { chain: number; arm: number }>()
  let [chain, arm] = [0, 0]
  for (const c of (n.children ?? []).filter((x) => x.type === 1)) {
    const dir = (c.props ?? []).find((p) => p.type === 7 && /^(if|else-if|else)$/.test(p.name))?.name
    if (!dir) continue
    if (dir === 'if') [chain, arm] = [chain + 1, 0]
    else arm++
    for (const k of c.tag === 'template' ? c.children ?? [] : [c]) out.set(k, { chain, arm })
  }
  return out
}
let fieldCount = 0
for (const f of vueFiles(APP)) {
  const { descriptor } = parse(readFileSync(f, 'utf8'), { filename: f })
  if (!descriptor.template?.ast) continue
  const scoped = descriptor.styles.map((s) => s.content).join('\n').replace(/\/\*[\s\S]*?\*\//g, '')
  /** Whether the component's own styles make this class a flex row or a grid. */
  const rowClass = (c: string) => {
    const decl = [...scoped.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(([, sel]) => sel!.split(',').some((x) => new RegExp(`\\.${c}\\s*$`).test(x.trim()))).map(([, , d]) => d).join(';')
    return /display:\s*(flex|inline-flex|grid)/.test(decl) && !/flex-direction:\s*column/.test(decl)
  }
  const walk = (n: Node) => {
    const kids = (n.children ?? []).flatMap((c) => (c.type === 1 && c.tag === 'template' ? c.children ?? [] : [c])).filter((c) => c.type === 1)
    const cls = staticClasses(n)
    if (n.type === 1 && (BLOCK_TAGS.test(n.tag) || cls.some((c) => BLOCK_CLASSES.includes(c))) && kids.filter(isField).length >= 2
      && !cls.some((c) => /^d-(inline-)?(flex|grid)$/.test(c)) && cls.some(rowClass)) blockRows.push(`${relative(APP, f)}:${n.loc.start.line} .${cls.join('.')}`)
    if (kids.some(startsWithLineField)) {
      for (const b of kids.filter((k) => k.tag === 'v-btn')) {
        const sized = (b.props ?? []).some((p) => ['size', 'icon', 'density'].includes(p.type === 6 ? p.name : p.arg?.content ?? ''))
        const nudge = staticClasses(b).find((c) => /^m[ty]-[12]$/.test(c))
        if (!sized && nudge) nudged.push(`${relative(APP, f)}:${b.loc.start.line} <v-btn class="${nudge}">`)
      }
    }
    // A button in a v-else is never on screen with a field in the v-if. Mock pages for a design under review do not count.
    const branch = branches(n)
    const fields = kids.filter(startsWithLineField)
    const shown = (k: Node) => fields.some((x) => { const [a, b] = [branch.get(k), branch.get(x)]; return !a || !b || a.chain !== b.chain || a.arm === b.arm })
    if (isRow(n, cls, scoped) && fields.length && !relative(APP, f).startsWith('mockups/')) {
      const report = (b: Node, why: string) => undersized.push(`${relative(APP, f)}:${b.loc.start.line} <${b.tag}> ${why}`)
      const check = (b: Node, grouped: boolean) => {
        const size = sizeOf(b)
        const icon = (b.props ?? []).some((p) => (p.type === 6 ? p.name : p.arg?.content) === 'icon')
        // A small icon button is 40px in Vuetify, as tall as the field.
        if (icon ? !['small', 'default'].includes(size) : size !== 'default') report(b, `size ${size}`)
        else if (grouped && !icon) report(b, 'in a group without .field-actions')
      }
      const buttons = (e: Node): Node[] => (e.tag === 'v-btn' ? [e] : e.tag === 'v-menu' || e.tag === 'template' ? (e.children ?? []).filter((c) => c.type === 1 && !/^v-(list|card)$/.test(c.tag)).flatMap(buttons) : [])
      let any = false
      for (const k of kids.filter(shown)) {
        const direct = buttons(k)
        const inner = /^(div|span)$/.test(k.tag) ? (k.children ?? []).filter((c) => c.type === 1) : []
        // A group beside the field: a block of buttons only (a block with a field is its own row).
        const group = inner.length && inner.every((c) => buttons(c).length) ? inner.flatMap(buttons) : []
        for (const b of direct) check(b, false)
        for (const b of group) check(b, !staticClasses(k).includes('field-actions') && !boundClass(k).includes('field-actions'))
        any ||= direct.length + group.length > 0
      }
      if (any) actionRows++
    }
    if (isField(n)) {
      fieldCount++
      for (const p of n.props ?? []) {
        const name = p.type === 6 ? p.name : p.type === 7 && p.name === 'bind' ? p.arg?.content : undefined
        if (name === 'density' || name === 'variant') overrides.push(`${relative(APP, f)}:${n.loc.start.line} <${n.tag} ${p.loc.source}>`)
      }
    }
    for (const c of n.children ?? []) walk(c)
  }
  walk(descriptor.template.ast as unknown as Node)
}

describe('fields in one row share one height', () => {
  it.each(FIELDS)('%s uses the one shared field default (outlined, compact)', (c) => {
    const d = vuetifyDefaults[c] as { variant?: string; density?: string }
    expect(d.variant).toBe('outlined')
    expect(d.density).toBe('compact')
  })

  it('finds the fields of the portal', () => {
    expect(fieldCount).toBeGreaterThan(700)
  })

  it('no template sets a field\'s density or variant (the shared default is the only one)', () => {
    expect(overrides).toEqual([])
  })

  it('--field-height is the height of a compact field', () => {
    const vuetify = dirname(createRequire(import.meta.url).resolve('vuetify/package.json'))
    const inputCss = readFileSync(join(vuetify, 'lib/components/VInput/VInput.css'), 'utf8')
    const compact = /\.v-input--density-compact\s*\{[^}]*--v-input-control-height:\s*(\d+)px/.exec(inputCss)?.[1]
    expect(MAIN_CSS).toContain(`:root { --field-height: ${compact}px; }`)
  })

  it('a field\'s box does not grow with its row (Vuetify gives the box row 1fr)', () => {
    expect(MAIN_CSS).toContain('.v-input.v-input--horizontal { grid-template-rows: auto auto; align-content: start; }')
  })

  it('date and time fields are as tall as text fields', () => {
    expect(MAIN_CSS).toContain('.v-field__input::-webkit-datetime-edit-fields-wrapper, .v-field__input::-webkit-datetime-edit { padding-block: 0; }')
  })

  it('no block body is itself a row or grid of fields (its stacked-field margin would push the row apart)', () => {
    expect(blockRows).toEqual([])
  })

  it('no default button beside a field is nudged down to line up (it is the field\'s height now)', () => {
    expect(nudged).toEqual([])
  })

  it('a default button beside a field is as tall as the field', () => {
    expect(MAIN_CSS).toMatch(/> \.v-btn\.v-btn--size-default\.v-btn--density-default:not\(\.v-btn--icon\) \{ height: var\(--field-height\); \}/)
    expect(MAIN_CSS).toContain(':has(> :is(.v-text-field:not(.v-textarea), .v-file-input, :has(> :is(.v-text-field:not(.v-textarea), .v-file-input):first-child)))')
  })

  // 1.121.2: 14 screens had a 28px button beside a 40px field. The shared rule sizes default buttons, so none sets a size.
  it('no button beside a field sets a smaller size, and a group of them is marked .field-actions', () => {
    expect(actionRows).toBeGreaterThan(40)
    expect(undersized).toEqual([])
    expect(MAIN_CSS).toContain('.field-actions > .v-btn.v-btn--size-default.v-btn--density-default:not(.v-btn--icon) { height: var(--field-height); }')
  })

  it('a toggle beside a field is too', () => {
    expect(MAIN_CSS).toContain(':has(> :is(.v-text-field:not(.v-textarea), .v-file-input)) > .v-btn-toggle { height: var(--field-height); }')
  })
})

// 1.117.39 (owner report, the server access tab): แก้ไข sat above the unlink icon and the title, and that header was 9px
// taller than the one beside it.
describe('the actions of a card header share the title\'s line', () => {
  it('a small icon button is as tall as a small button, and a group of actions is centred', () => {
    expect(MAIN_CSS).toContain('.card-head .v-btn--icon.v-btn--size-small.v-btn--density-default { width: 28px; height: 28px; }')
    expect(MAIN_CSS).toContain('.card-head > .d-flex { align-items: center; }')
    expect(MAIN_CSS).toMatch(/\.card-head \{[^}]*align-items: center;[^}]*min-height: 48px; padding: 8px 16px;/)
    // A 36px toggle made the bulletin board's header 53px.
    expect(MAIN_CSS).toContain('.card-head .v-btn-toggle.v-btn-group { height: 28px; }')
  })
})
