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

const overrides: string[] = []
const blockRows: string[] = []
const nudged: string[] = []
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
