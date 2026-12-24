// @vitest-environment happy-dom
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { mount } from '@vue/test-utils'
import { vuetifyDefaults } from '@yoda/shared/ui/vuetify-theme'
import { describe, expect, it } from 'vitest'
import { h, nextTick } from 'vue'
import { parse } from 'vue/compiler-sfc'
import { createVuetify } from 'vuetify'
import { VCombobox, VTextarea, VTextField } from 'vuetify/components'

/**
 * 1.121.2: the first click on the check button of the outside result box was lost. The counter showed only while the
 * box had focus, so the button moved up as the mouse went down on it. Nothing under a field may come or go with focus.
 */

const APP = join(dirname(fileURLToPath(import.meta.url)), '../app')
const vueFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? vueFiles(join(dir, e.name)) : e.name.endsWith('.vue') ? [join(dir, e.name)] : []))

type Prop = { type: number; name: string; value?: { content: string }; arg?: { content: string }; exp?: { content: string } }
type Node = { type: number; tag: string; props?: Prop[]; children?: Node[]; loc: { start: { line: number } } }

describe('losing focus moves nothing under a field', () => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never
  globalThis.visualViewport ??= new EventTarget() as never

  it.each([['v-textarea', VTextarea, 'textarea'], ['v-text-field', VTextField, 'input'], ['v-combobox', VCombobox, 'input']] as const)('%s keeps its counter line', async (_name, field, control) => {
    const w = mount({ render: () => h(field as never, { counter: 500 }) }, { attachTo: document.body, global: { plugins: [createVuetify({ defaults: vuetifyDefaults })] } })
    const lines = () => w.findAll('.v-input__details .v-counter').filter((c) => (c.element as HTMLElement).style.display !== 'none').length
    expect(lines()).toBe(1)
    await w.get(control).trigger('focus')
    await nextTick()
    expect(w.find('.v-field--focused').exists()).toBe(true)
    expect(lines()).toBe(1)
    await w.get(control).trigger('blur')
    await nextTick()
    expect(w.find('.v-field--focused').exists()).toBe(false)
    expect(lines()).toBe(1)
    w.unmount()
  })

  it('no field turns that off, or has a hint that shows only on focus', () => {
    const moving: string[] = []
    let counters = 0
    for (const f of vueFiles(APP)) {
      const walk = (n: Node) => {
        const has = (name: string) => (n.props ?? []).find((p) => (p.type === 6 ? p.name : p.name === 'bind' ? p.arg?.content : '') === name)
        if (n.type === 1 && has('counter')) counters++
        for (const name of ['persistent-counter', 'persistent-hint']) if (has(name)?.exp?.content === 'false') moving.push(`${relative(APP, f)}:${n.loc.start.line} ${name} off`)
        if (n.type === 1 && /^v-/.test(n.tag) && has('hint') && !has('persistent-hint')) moving.push(`${relative(APP, f)}:${n.loc.start.line} <${n.tag}> hint without persistent-hint`)
        for (const c of n.children ?? []) walk(c)
      }
      const ast = parse(readFileSync(f, 'utf8'), { filename: f }).descriptor.template?.ast
      if (ast) walk(ast as unknown as Node)
    }
    expect(counters).toBeGreaterThan(30)
    expect(moving).toEqual([])
  })
})
