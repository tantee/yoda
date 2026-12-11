import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { defineComponent } from 'vue'
import CheckRow from '../app/components/CheckRow.vue'
import { render } from './support/render'

describe('CheckRow', () => {
  it('is one label holding the box and the text beside it, with the box kept to its own width', async () => {
    const html = await render(CheckRow, { modelValue: true, ariaLabel: 'Bug fix' }, { default: '<span>Bug fix</span>' })
    expect(html.startsWith('<label class="check-row"')).toBe(true)
    expect(html).toContain('check-row__box')
    expect(html.indexOf('check-row__box')).toBeLessThan(html.indexOf('check-row__body'))
    expect(html).toContain('<span>Bug fix</span>')
    expect(html).toContain('aria-label="Bug fix"')
    const css = readFileSync(fileURLToPath(new URL('../app/components/CheckRow.vue', import.meta.url)), 'utf8')
    expect(css).toMatch(/\.check-row__box \{ flex: 0 0 auto; \}/)
  })
  it('points the box at its hint line by a per-row id', async () => {
    const html = await render(defineComponent({
      components: { CheckRow },
      template: '<div><CheckRow :model-value="true">A<template #description>Hint A</template></CheckRow><CheckRow :model-value="false">B<template #description>Hint B</template></CheckRow><CheckRow :model-value="false">C</CheckRow></div>',
    }))
    const described = [...html.matchAll(/<input[^>]*aria-describedby="([^"]+)"/g)].map((m) => m[1]!)
    expect(described).toHaveLength(2)
    expect(new Set(described).size).toBe(2)
    expect(html.match(/<input/g)).toHaveLength(3)
    for (const [i, id] of described.entries()) expect(html).toMatch(new RegExp(`<span id="${id}"[^>]*>(<!--\\[-->)?Hint ${'AB'[i]}`))
  })
  it('marks a disabled row and disables its box', async () => {
    const html = await render(CheckRow, { modelValue: false, disabled: true })
    expect(html).toContain('check-row--disabled')
    expect(html).toMatch(/<input[^>]*disabled/)
  })
})

// Vuetify's selection control is `flex: 1 0`: a bare <v-checkbox-btn> in a flex row takes all the free space and
// pushes the text after it to the far right (found on project settings → workflows). Each one sits in a slot or
// cell that sizes it, or its width is pinned (a class with `flex: none` / `flex: 0 0 auto`, or a rule on the
// control in that row).
describe('checkbox rows', () => {
  const app = fileURLToPath(new URL('../app/', import.meta.url))
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f)
      return statSync(p).isDirectory() ? walk(p) : p.endsWith('.vue') ? [p] : []
    })
  const pinned = /flex:\s*(none|0 0 auto)/
  it('every bare <v-checkbox-btn> keeps its own width', () => {
    const global = readFileSync(join(app, 'assets/main.css'), 'utf8')
    const problems: string[] = []
    for (const file of walk(app)) {
      const src = readFileSync(file, 'utf8')
      const style = src.slice(src.indexOf('<style'))
      for (const m of src.matchAll(/<v-checkbox-btn\b[^>]*>/gs)) {
        const tag = m[0]
        const before = src.slice(Math.max(0, m.index! - 300), m.index)
        const parent = [...before.matchAll(/<([a-z][\w-]*)([^>]*)>/g)].pop()
        const parentNames = [parent?.[1] ?? '', ...(/class="([^"]+)"/.exec(parent?.[2] ?? '')?.[1].split(/\s+/).map((c) => `.${c}`) ?? [])]
        const controlRules = [...(style + global).matchAll(/([^{}]*selection-control[^{}]*)\{([^}]*)\}/g)].filter((r) => pinned.test(r[2]!))
        const ownClasses = /\sclass="([^"]+)"/.exec(tag)?.[1].split(/\s+/) ?? []
        const ok =
          /#prepend>\s*$/.test(before) || /<td[^>]*>\s*$/.test(before) ||
          ownClasses.some((c) => c === 'd-inline-flex' || c === 'flex-grow-0' || new RegExp(`\\.${c} \\{[^}]*${pinned.source}`).test(style)) ||
          controlRules.some((r) => parentNames.some((n) => n && new RegExp(`(^|[\\s>.])${n.replace('.', '\\.')}([\\s>:.]|$)`).test(r[1]!.trim())))
        if (!ok) problems.push(`${relative(app, file)}: ${tag.slice(0, 60)}…`)
      }
    }
    expect(problems).toEqual([])
  })
})
