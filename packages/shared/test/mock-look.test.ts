import { describe, expect, it } from 'vitest'
import { compileLook, composeShell, contrastRatio, designDigest, MOCK_LOOK_CSS_MAX, pageWithLook, parseColor, parseLength, parseShadow, primaryApp, shellContent, type LookApp } from '../src/index.js'

/**
 * The look of mock screens (docs/design/mockup-realism.md): the design document's values were read from a repository by
 * an AI, so nothing of them reaches the style sheet unless it was parsed and written again.
 */
const src = { repo: 'group/web', path: 'src/theme.ts' }
const app = (over: Partial<LookApp> = {}): LookApp => ({
  name: 'Clinic web',
  colors: [
    { name: 'brand', role: 'primary', value: '#0F766E' },
    { name: 'paper', role: 'surface', value: '#fff' },
    { name: 'ink', role: 'text', value: 'rgb(23 48 45)' },
  ],
  kit: {
    button: { height: '44px', radius: '999px', uppercase: true, source: src, guess: false },
    card: { radius: '1rem', shadow: '0 1px 3px rgba(0,0,0,.2)', source: src, guess: false },
    shell: { kind: 'sidebar', navWidth: '208px', navBg: '#12403B', navText: '#E2F1EE', brand: 'Clinic', menu: [{ label: 'Visits', icon: null }, { label: 'Results', icon: null }], source: src, guess: false },
  },
  ...over,
})

describe('reading values', () => {
  it('reads colours, lengths and shadows, and writes them again', () => {
    expect(parseColor('#0B5')).toBe('#00bb55')
    expect(parseColor('rgba(11, 37, 69, .5)')).toBe('#0b254580')
    expect(parseColor('hsl(0 100% 50%)')).toBe('#ff0000')
    expect(parseLength('0.75rem', 0, 40)).toBe(12)
    expect(parseLength('12', 0, 40)).toBe(12)
    expect(parseShadow('0 1px 2px rgba(0,0,0,.1), inset 0 -2px 4px #123')).toBe('0px 1px 2px #0000001a,inset 0px -2px 4px #112233')
  })
  it.each(['var(--x)', 'red;}body{display:none', 'url(https://x.example)', '#12', 'rgb(300 0 0)', 'color-mix(in srgb, red, blue)', 'rgb(1 2 3', '', null, {}, 7])('refuses %j as a colour', (v) => {
    expect(parseColor(v)).toBeNull()
  })
  it.each(['calc(1px + 1px)', '-4px', '900px', '1em', '12px;color:red', 'auto', NaN, null])('refuses %j as a length', (v) => {
    expect(parseLength(v, 0, 100)).toBeNull()
  })
  it.each(['0 0 var(--x) #000', '0 0 0 0 0 #000', '0 0', '0 0 -2px #000', '0 0 1px #000,'.repeat(5)])('refuses %j as a shadow', (v) => {
    expect(parseShadow(v)).toBeNull()
  })
})

describe('compileLook', () => {
  it('puts the document’s values in the style sheet and its menu in the shell', () => {
    const l = compileLook(app())
    expect(l.css).toMatch(/\.y-btn\{[^}]*min-height:44px[^}]*border-radius:999px[^}]*text-transform:uppercase/)
    expect(l.css).toMatch(/\.y-btn\.is-primary\{background:#0f766e;color:#ffffff/)
    expect(l.css).toMatch(/\.y-card\{[^}]*border-radius:16px;box-shadow:0px 1px 3px #00000033/)
    expect(l.shell).toEqual({ kind: 'sidebar', brand: 'Clinic', menu: [{ label: 'Visits' }, { label: 'Results' }] })
    expect(l.css.length).toBeLessThan(MOCK_LOOK_CSS_MAX)
  })

  it('runs the side menu’s colour down the whole canvas, past the end of a short page, except on a phone', () => {
    const { css } = compileLook(app())
    const body = css.split('\n')[0]!
    expect(body).toMatch(/^body\{[^}]*background:linear-gradient\(90deg,#12403b 207px,#[0-9a-f]{6} 0,#[0-9a-f]{6} 208px,#[0-9a-f]{6} 0\)/)
    expect(css).toMatch(/@media\(max-width:640px\)\{body\{background:#[0-9a-f]{6}\}/)
    expect(compileLook(null).css).not.toContain('gradient')
  })

  it('names each group the document does not have, and gives it the neutral look', () => {
    const l = compileLook(app())
    expect(l.fallback).toEqual(expect.arrayContaining(['text', 'field', 'table', 'alert', 'content']))
    expect(l.fallback).not.toContain('button')
    const none = compileLook({ name: 'Empty' })
    expect(none.css).toBe(compileLook(null).css)
    expect(none.fallback).toContain('color')
    expect(compileLook(null)).toMatchObject({ fallback: [], guessed: [], contrast: [], font: null, shell: { kind: 'none', menu: [] } })
  })

  it('takes the neutral value for one it cannot read, and names it', () => {
    const l = compileLook(app({ colors: [{ name: 'p', role: 'primary', value: 'var(--brand)' }, { name: 't', role: 'text', value: '#111' }], kit: { button: { height: 'calc(1px)', radius: '4px' } } }))
    expect(l.fallback).toEqual(expect.arrayContaining(['color.primary', 'button.height']))
    expect(l.css).not.toContain('var(')
    expect(l.css).not.toContain('calc(')
  })

  it('carries no text of a hostile document into the style sheet', () => {
    const evil = '#fff}</style><script>alert(1)</script>{url(https://x.example)'
    const kit = Object.fromEntries(['text', 'button', 'field', 'table', 'card', 'alert', 'choice', 'chip', 'tabs', 'dialog', 'shell', 'content'].map((g) => [g, new Proxy({}, { get: (_t, k) => (k === 'guess' || k === 'except' ? undefined : evil), ownKeys: () => [] })]))
    const l = compileLook({ name: evil, colors: ['primary', 'surface', 'background', 'text', 'border', 'error'].map((role) => ({ name: evil, role, value: evil })), typography: [{ name: 'body', family: evil, size: evil, weight: evil, lineHeight: evil }], radius: [{ name: 'button', value: evil }], shadow: [{ name: 'card', value: evil }], kit })
    expect(l.css).toBe(compileLook(null).css)
    expect(l.css).not.toMatch(/<|x\.example|url\(/)
    for (const odd of [null, 3, 'x', [], { button: null, shell: { menu: 'x', brand: 4 } }]) expect(() => compileLook({ name: 'x', kit: odd })).not.toThrow()
  })

  it('says which groups are a guess: the group’s mark, or one field’s own', () => {
    expect(compileLook(app({ kit: { button: { height: '40px', guess: true } } })).guessed).toEqual(['button'])
    expect(compileLook(app({ kit: { button: { height: '40px', guess: true, except: { height: { guess: false } } } } })).guessed).toEqual([])
    expect(compileLook(app({ kit: { button: { height: '40px', guess: false, except: { height: { guess: true } } } } })).guessed).toEqual(['button'])
  })

  it('keeps colours that are hard to read, and says so', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 0)
    const l = compileLook(app({ colors: [{ name: 'p', role: 'primary', value: '#ffe066' }, { name: 'o', role: 'on-primary', value: '#ffffff' }, { name: 't', role: 'text', value: '#222222' }] }))
    expect(l.contrast).toEqual(expect.arrayContaining(['on_primary', 'primary_surface']))
    expect(l.contrast).not.toContain('text_surface')
    expect(l.css).toContain('.y-btn.is-primary{background:#ffe066;color:#ffffff')
  })

  it('a button that is both danger and text shows its words (found with a real model’s page)', () => {
    const { css } = compileLook(app({ colors: [{ name: 'e', role: 'error', value: '#b00020' }] }))
    expect(css.indexOf('.y-btn.is-danger.is-text{color:#b00020}')).toBeGreaterThan(css.indexOf('.y-btn.is-danger{'))
  })

  it('names the product’s font when Yoda cannot show it', () => {
    const font = (family: string) => compileLook(app({ typography: [{ name: 'body', family }] })).font
    expect(font('"Sarabun", sans-serif')).toBe('Sarabun')
    expect(font("'IBM Plex Sans Thai', sans-serif")).toBeNull()
    expect(font('var(--font)')).toBeNull()
  })
})

it('follows the only app, or the one marked primary, and never picks by itself', () => {
  const a: { n: number; primary?: boolean } = { n: 1 }
  const b = { ...a, n: 2 }
  expect(primaryApp([a])).toBe(a)
  expect(primaryApp([a, b])).toBeNull()
  expect(primaryApp([a, { ...b, primary: true }])).toMatchObject({ n: 2 })
  expect(primaryApp([])).toBeNull()
})

it('puts the shell around a page as text, and finds the page again', () => {
  const html = composeShell({ kind: 'sidebar', brand: '<b>x</b>', menu: [{ label: 'A & "B"' }, { label: 'C' }] }, { title: '<script>', active: 'C', content: '<p>hi</p>' })
  expect(html).not.toMatch(/<script|<b>/)
  expect(html).toContain('<a class="y-menu-item is-on">C</a>')
  expect(shellContent(html)).toBe('<p>hi</p>')
  expect(shellContent('<p>an older page</p>')).toBe('<p>an older page</p>')
})

it('tells the AI the components and wording, never a value', () => {
  const a = app({ components: [{ name: 'AppTable', variants: ['dense'], use: 'lists' }], patterns: [{ kind: 'form', name: 'Two columns', description: 'labels above' }], wording: { notes: 'Short and polite' } })
  const d = designDigest(a, compileLook(a).shell)
  expect(d).toContain('Menu: Visits | Results')
  expect(d).toContain('Component AppTable [dense]: lists')
  expect(d).not.toMatch(/#0F766E|44px/i)
  expect(designDigest(a, compileLook(a).shell, 60).length).toBeLessThanOrEqual(60)
})

it('a page kept without a look goes out as it is', () => {
  expect(pageWithLook('<html><head></head></html>', null, 'x{}')).toBe('<html><head></head></html>')
  expect(pageWithLook('<html><head></head></html>', { css: '.y{}' }, 'x{}')).toContain('<head><style>x{}\n.y{}</style>')
})
