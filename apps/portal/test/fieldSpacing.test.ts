import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { vuetifyDefaults } from '@yoda/shared/ui/vuetify-theme'
import { describe, expect, it } from 'vitest'
import { parse } from 'vue/compiler-sfc'

// Stacked fields (1.108.1, owner report on the add-teammate dialog: the "their part" label sat on the person field and a
// stray browser suggestion floated over the dialog). An outlined field's floating label rises about 10px above its box
// and fields hide their empty details row (hideDetails 'auto'), so every two fields placed one under the other need a
// real gap between them. The shared rules live in app/assets/main.css (--field-gap); this test reads every template
// and checks that each pair of neighbouring fields sits where one of those rules (or the component's own gap) applies.

const APP = fileURLToPath(new URL('../app/', import.meta.url))
const MAIN_CSS = readFileSync(join(APP, 'assets/main.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const vueFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? vueFiles(join(dir, e.name)) : e.name.endsWith('.vue') ? [join(dir, e.name)] : []))

type Node = { type: number; tag: string; props?: Prop[]; children?: Node[]; loc: { start: { line: number } } }
type Prop = { type: number; name: string; value?: { content: string }; arg?: { content: string }; exp?: { content: string } }

const FIELD = /^(v-text-field|v-select|v-autocomplete|v-combobox|v-textarea|v-file-input)$/
/** Parents whose DOM element is a block body the main.css rule spaces: dialog bodies (AppDialog, ConfirmDialog slots), card text, tabs, panels. */
const BLOCK_TAGS = /^(AppDialog|ConfirmDialog|v-card-text|v-window-item|v-tabs-window-item|v-expansion-panel-text)$/
const BLOCK_CLASSES = ['card-body', 'ws-card__body', 'dialog-card__body', 'field-stack']

const attr = (n: Node, name: string) => (n.props ?? []).some((p) => (p.type === 6 && p.name === name) || (p.type === 7 && p.name === 'bind' && p.arg?.content === name))
const directive = (n: Node, name: string) => (n.props ?? []).some((p) => p.type === 7 && p.name === name)
const classes = (n: Node) =>
  (n.props ?? [])
    .map((p) => (p.type === 6 && p.name === 'class' ? p.value?.content : p.type === 7 && p.name === 'bind' && p.arg?.content === 'class' ? p.exp?.content : ''))
    .join(' ')

/** class name → the declarations of every rule whose last compound selector names it. */
function classRules(css: string): Map<string, string> {
  const m = new Map<string, string>()
  for (const [, sel, body] of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
    for (const s of sel!.split(',')) {
      const last = s.trim().split(/\s+|>/).filter(Boolean).pop() ?? ''
      for (const [, c] of last.matchAll(/\.([\w-]+)/g)) m.set(c!, `${m.get(c!) ?? ''};${body}`)
    }
  }
  return m
}
const px = (v: string) => {
  const s = v.trim()
  if (/^0(px)?$/.test(s)) return 0
  const m = /^([\d.]+)(px|rem)$/.exec(s)
  return m ? Number(m[1]) * (m[2] === 'rem' ? 16 : 1) : s.startsWith('var(--field-gap)') ? 16 : NaN
}
/** The row gap a set of declarations ends with (the last `row-gap`, else the first value of the last `gap`). */
function rowGap(decl: string): number {
  const row = [...decl.matchAll(/(?:^|;)\s*row-gap:\s*([^;]+)/g)].pop()?.[1]
  const gap = [...decl.matchAll(/(?:^|;)\s*gap:\s*([^;]+)/g)].pop()?.[1]
  const v = row ?? gap?.trim().replace(/^var\(--field-gap\)/, '16px').split(/\s+/)[0]
  return v == null ? 0 : px(v)
}

const files = vueFiles(APP)
// Unscoped component styles (such as the setup wizard's grid) reach other components, so they count everywhere.
const globalCss = MAIN_CSS + files.map((f) => readFileSync(f, 'utf8').match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? '').join('\n')

type Pair = { at: string; parent: string; why: string | null }
const pairs: Pair[] = []
/** 1.117.39: a field and a row of fields (a block that starts with one), or two rows, one under the other. */
const rowPairs: Pair[] = []
const elements = (n: Node): Node[] => (n.children ?? []).filter((c) => c.type === 1).flatMap((c) => (c.tag === 'template' ? elements(c) : [c]))
const fieldish = (n: Node) => FIELD.test(n.tag) || (/^(div|section|fieldset)$/.test(n.tag) && !!elements(n)[0] && FIELD.test(elements(n)[0]!.tag))
for (const f of files) {
  const { descriptor } = parse(readFileSync(f, 'utf8'), { filename: f })
  if (!descriptor.template?.ast) continue
  const css = classRules(globalCss + descriptor.styles.map((s) => s.content).join('\n'))
  const walk = (n: Node, domParent: Node | null) => {
    // A v-if / v-else-if / v-else chain renders one element: one slot in the stack.
    const slots: Node[][] = []
    for (const k of (n.children ?? []).filter((c) => c.type === 1)) {
      if (directive(k, 'else') || directive(k, 'else-if')) slots[slots.length - 1]?.push(k)
      else slots.push([k])
    }
    for (let i = 1; i < slots.length; i++) {
      const a = slots[i - 1]!.find((x) => FIELD.test(x.tag))
      const b = slots[i]!.find((x) => FIELD.test(x.tag))
      if (!a || !b) continue
      const pc = domParent ? classes(domParent) : ''
      const decl = pc.split(/[^\w-]+/).map((c) => css.get(c) ?? '').join(';')
      const utilityFlex = /\bd-(sm-|md-)?(flex|grid)\b/.test(pc)
      const scopedFlex = /display:\s*(flex|inline-flex|grid)/.test(decl)
      const stacks = (d: string) => /flex-direction:\s*column|flex-wrap:\s*wrap|display:\s*grid/.test(d)
      let why: string | null = null
      if (/(^|\s)(mb|my)-([3-9]|1[0-6])\b/.test(classes(a)) || /(^|\s)(mt|my)-([3-9]|1[0-6])\b/.test(classes(b))) why = 'margin'
      else if (attr(a, 'persistent-hint') || attr(a, 'counter')) why = 'details row'
      else if (utilityFlex && /\bflex-wrap\b/.test(pc) && !/\bflex-column\b/.test(pc)) why = 'wrapping row (main.css)'
      else if (utilityFlex) why = /\bflex-column\b/.test(pc) ? (/\b(ga|gr)-([3-9]|1\d)\b/.test(pc) ? 'column gap' : null) : 'one row'
      // Without a label nothing rises out of the lower field, so a small gap is enough.
      else if (scopedFlex) why = stacks(decl) ? (rowGap(decl) >= (attr(b, 'label') ? 12 : 6) ? 'row gap' : null) : 'one row'
      else if (domParent && (BLOCK_TAGS.test(domParent.tag) || BLOCK_CLASSES.some((c) => pc.split(/\s+/).includes(c)))) why = 'block body (main.css)'
      pairs.push({ at: `${relative(APP, f)}:${b.loc.start.line}`, parent: domParent ? `<${domParent.tag} class="${pc.trim()}">` : '(component root)', why })
    }
    const kids = domParent === n ? elements(n) : []
    for (let i = 1; i < kids.length; i++) {
      const [a, b] = [kids[i - 1]!, kids[i]!]
      if (directive(b, 'else') || directive(b, 'else-if') || !fieldish(a) || !fieldish(b) || (FIELD.test(a.tag) && FIELD.test(b.tag))) continue
      const pc = classes(n)
      const decl = pc.split(/[^\w-]+/).map((c) => css.get(c) ?? '').join(';')
      const own = (e: Node, side: 'top' | 'bottom') =>
        new RegExp(`(^|\\s)m[ay${side[0]}]-([3-9]|1[0-6])\\b`).test(classes(e)) || classes(e).split(/\s+/).some((c) => new RegExp(`margin(-${side})?:`).test(css.get(c) ?? ''))
      let why: string | null = null
      if (/\bd-(sm-|md-)?(flex|grid)\b/.test(pc) || /display:\s*(flex|inline-flex|grid)/.test(decl)) why = 'the container has its own gap'
      else if (BLOCK_TAGS.test(n.tag) || BLOCK_CLASSES.some((c) => pc.split(/\s+/).includes(c))) why = 'block body (main.css)'
      else if (own(a, 'bottom') || own(b, 'top')) why = 'margin'
      rowPairs.push({ at: `${relative(APP, f)}:${b.loc.start.line}`, parent: `<${n.tag} class="${pc.trim()}">`, why })
    }
    for (const c of n.children ?? []) if (c.type === 1) walk(c, c.tag === 'template' ? domParent : c)
  }
  walk(descriptor.template.ast as unknown as Node, null)
}

describe('stacked fields keep a gap (no label on the field above)', () => {
  it('finds the stacked fields of the portal', () => {
    expect(pairs.length).toBeGreaterThan(200)
  })

  it('every two neighbouring fields are spaced by main.css, a 12px+ row gap of their container, or their own margin', () => {
    expect(pairs.filter((p) => !p.why).map((p) => `${p.at} in ${p.parent}`)).toEqual([])
  })

  it('so are a field and a row of fields, one under the other (1.117.39, the Add server wizard)', () => {
    expect(rowPairs.length).toBeGreaterThan(40)
    expect(rowPairs.filter((p) => !p.why).map((p) => `${p.at} in ${p.parent}`)).toEqual([])
  })

  it('main.css spaces fields in block bodies by --field-gap, and keeps it between the lines of a wrapping row', () => {
    expect(MAIN_CSS).toMatch(/:root \{ --field-gap: 1[2-9]px; \}/)
    const field = ':is(.v-text-field, .v-file-input, :has(> :is(.v-text-field, .v-file-input):first-child))'
    expect(MAIN_CSS).toContain(`> :is(.v-input, :has(> :is(.v-text-field, .v-file-input):first-child)) + ${field} { margin-top: var(--field-gap); }`)
    // A hint keeps 8px clear of the next label (1.117.39): 6 under it and the smallest gap of 12, less the label's rise
    // of about 9. The 6 are in the field, so a grid with a 12px gap keeps them too.
    expect(MAIN_CSS).toContain('.v-input .v-input__details { padding-bottom: 6px; }')
    expect(MAIN_CSS).toContain(`> .v-input:has(> .v-input__details) + ${field} { margin-top: 12px; }`)
    expect(MAIN_CSS).toContain(`> * + ${field}:has(.v-field-label) { margin-top: 12px; }`)
    expect(MAIN_CSS).toMatch(/\.d-flex\.flex-wrap:has\(> \.v-text-field, > \.v-file-input\) \{ row-gap: var\(--field-gap\) !important; \}/)
    for (const c of ['.dialog-card__body', '.v-card-text', '.card-body', '.field-stack']) expect(MAIN_CSS).toContain(c)
  })

  it('no grid or wrapping container that holds fields has a zero row gap', () => {
    const zero = files.flatMap((f) => {
      const src = readFileSync(f, 'utf8')
      if (!/<v-(text-field|select|autocomplete|combobox|textarea)/.test(src)) return []
      return [...src.matchAll(/^\s*(\.[\w-]+)[^{\n]*\{[^}]*display:\s*grid[^}]*\bgap:\s*0(px)?\s+\d+px/gm)].map((m) => `${relative(APP, f)} ${m[1]}`)
    })
    expect(zero).toEqual([])
  })
})

describe('browser form history does not float over fields', () => {
  // Vuetify gives inputs generated ids and no name, so Chrome matched unrelated fields and offered old entries ("10").
  it.each(['VTextField', 'VTextarea', 'VSelect', 'VAutocomplete', 'VCombobox'] as const)('%s defaults to autocomplete="off"', (c) => {
    expect((vuetifyDefaults[c] as { autocomplete?: string }).autocomplete).toBe('off')
  })

  it('every password field names its own autocomplete, so password managers still work', () => {
    const missing = files.flatMap((f) =>
      [...readFileSync(f, 'utf8').matchAll(/<v-text-field\b[^>]*?type="password"[^>]*>/gs)].filter((m) => !/\bautocomplete="/.test(m[0])).map(() => relative(APP, f)),
    )
    expect(missing).toEqual([])
  })
})
