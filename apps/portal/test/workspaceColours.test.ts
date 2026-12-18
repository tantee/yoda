import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { vuetifyTheme } from '@yoda/shared/ui/vuetify-theme'
import { describe, expect, it } from 'vitest'

// The requirements workspace's colours (1.94.1, owner report "not good coloring" on the story map): every text meets
// WCAG AA on its background, the cards stay in the blue / dark blue / gray tokens, and a new / changed mark is a
// quiet accent (a 3px left line and a worded pill), never a tinted background that drowns the card's text.

const C = vuetifyTheme.themes.light.colors as Record<string, string>
const MEDIUM = vuetifyTheme.themes.light.variables['medium-emphasis-opacity']

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16))
const hex = (c: number[]) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('').toUpperCase()}`
/** `fg` at `alpha` over `bg`, as the browser paints it. */
const over = (fg: string, alpha: number, bg: string) => hex(rgb(fg).map((v, i) => v * alpha + rgb(bg)[i]! * (1 - alpha)))
const lum = (h: string) => {
  const c = rgb(h).map((v) => v / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!
}
const contrast = (a: string, b: string) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p)
  return (x! + 0.05) / (y! + 0.05)
}

const APP = fileURLToPath(new URL('../app/', import.meta.url))
const WS = join(APP, 'components/workspace')
const vueFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? vueFiles(join(dir, e.name)) : e.name.endsWith('.vue') ? [join(dir, e.name)] : []))
/** A component's style block (or a CSS file), comments dropped. */
const style = (f: string) => (f.endsWith('.css') ? readFileSync(f, 'utf8') : (readFileSync(f, 'utf8').split('<style')[1] ?? '')).replace(/\/\*[\s\S]*?\*\//g, '')
const read = (p: string) => readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8')

describe('workspace colours: every text meets WCAG AA (4.5:1) on its background', () => {
  const white = '#FFFFFF'
  const text: [string, string, string][] = [
    ['story map activity title (white on navy)', white, C.secondary!],
    ['activity title on hover', white, C['nav-hover']!],
    ['change mark on an activity (white on a light pill over navy)', white, over(white, 0.14, C.secondary!)],
    ['step title (dark blue on soft blue)', C['on-primary-soft']!, C['primary-soft']!],
    ['story title on its card', C['on-surface']!, C.surface!],
    ['story / tree / entity ids (medium emphasis)', over(C['on-surface']!, MEDIUM, C.surface!), C.surface!],
    ['change mark word (gray on soft gray)', C.neutral!, C['neutral-soft']!],
    ['open question on a story', C.warning!, C.surface!],
    ['legend', over('#1A2433', 0.7, C.surface!), C.surface!],
    ['mock-screen pin number', white, C.warning!],
    ['diagram node text', C['on-surface']!, C['primary-soft']!],
  ]
  for (const [name, fg, bg] of text) it(`${name}: ${fg} on ${bg}`, () => expect(contrast(fg, bg)).toBeGreaterThanOrEqual(4.5))

  // WCAG 1.4.11: the accent line is a graphical mark, 3:1 against what it sits on.
  const marks: [string, string, string][] = [
    ['new accent on a card', C['success-dot']!, C.surface!],
    ['changed accent on a card', C['warning-dot']!, C.surface!],
    ['new accent on an activity', C['success-dot']!, C.secondary!],
    ['changed accent on an activity', C['warning-dot']!, C.secondary!],
  ]
  for (const [name, fg, bg] of marks) it(`${name}: ${fg} on ${bg}`, () => expect(contrast(fg, bg)).toBeGreaterThanOrEqual(3))
})

describe('workspace colours: the components use the tokens tested above', () => {
  const map = style(join(WS, 'StoryMap.vue'))
  const css = read('../app/assets/main.css')

  it('the story map: navy activities with white text, soft-blue steps, white story cards', () => {
    expect(map).toMatch(/\.ws-map__activity \{[^}]*background: rgb\(var\(--v-theme-secondary\)\); color: #fff;/)
    expect(map).toMatch(/\.ws-map__step \{[^}]*background: rgb\(var\(--v-theme-primary-soft\)\); color: rgb\(var\(--v-theme-on-primary-soft\)\)/)
    expect(map).toMatch(/\.ws-story \{[^}]*background: rgb\(var\(--v-theme-surface\)\); color: rgb\(var\(--v-theme-on-surface\)\)/)
  })

  it('a change mark never paints a background (the 1.94.0 bug: it turned the navy activity header pale green under white text)', () => {
    for (const f of [...vueFiles(WS), join(APP, 'assets/main.css')]) {
      for (const rule of style(f).match(/[^{}]*\.ws-(new|changed)\b[^{]*\{[^}]*\}/g) ?? []) expect(rule, f).not.toMatch(/background/)
    }
    expect(css).toMatch(/\.ws-new, \.ws-changed \{ box-shadow: inset 3px 0 0 var\(--ws-mark\); \}/)
  })

  it('no faint text: on-surface text in the workspace is at least the medium emphasis (0.72)', () => {
    for (const f of vueFiles(WS)) {
      for (const m of style(f).matchAll(/(?<![-\w])color: rgba?\((?:var\(--v-theme-on-surface\)|26, 36, 51), (0?\.\d+)\)/g)) expect(Number(m[1]), `${f}: ${m[0]}`).toBeGreaterThanOrEqual(0.7)
    }
  })

  it('white text only sits on the navy, dark blue or the dark warning, never on the light accents', () => {
    for (const f of vueFiles(WS)) {
      for (const rule of style(f).match(/\{[^}]*color: #fff[^}]*\}/gi) ?? []) expect(rule, f).not.toMatch(/background: #(B07800|2F8A4F|E5F3EA|FCF0D7)/i)
    }
  })
})

describe('workspace colours: diagram nodes', () => {
  const src = read('../../../packages/shared/src/workspace.ts') + read('../../../packages/shared/src/design-workspace.ts')
  const fills = [...src.matchAll(/'\s*(?:classDef \w+ fill:)?(#[0-9A-F]{6}),stroke:[^']*'/gi)].map((m) => m[0])

  it('every node fill names its text colour, and that text meets AA on it', () => {
    expect(fills.length).toBeGreaterThanOrEqual(10)
    for (const f of fills) {
      const fill = /(#[0-9A-F]{6}),stroke/i.exec(f)![1]!
      const color = /color:(#[0-9A-F]{6})/i.exec(f)?.[1]
      expect(color, f).toBeTruthy()
      expect(contrast(color!, fill), f).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('new / changed nodes keep the soft-blue fill and mark the outline only, the changed one dashed', () => {
    expect(src).toContain("'classDef added fill:#E8F0FB,stroke:#2F8A4F,stroke-width:3px,color:#1A2433'")
    expect(src).toContain("'classDef changed fill:#E8F0FB,stroke:#B07800,stroke-width:3px,stroke-dasharray:5 3,color:#1A2433'")
  })
})
