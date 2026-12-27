import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'vue/compiler-sfc'

// A chip and the buttons of its row share one centre line (1.128.3, owner report: in งานติดตาม the chip sat at the top
// of its cell, above the buttons). Table cells are centred, and the first line of a top-aligned row is .action-line.

const APP = fileURLToPath(new URL('../app/', import.meta.url))
const MAIN_CSS = readFileSync(join(APP, 'assets/main.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const vueFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? vueFiles(join(dir, e.name)) : e.name.endsWith('.vue') ? [join(dir, e.name)] : []))

type Node = { type: number; tag: string; props?: { type: number; name: string; value?: { content: string } }[]; children?: Node[]; loc: { start: { line: number } } }
const CHIP = /^(v-chip|StatusChip)$/
const BUTTON = /^v-btn$/
const OVERLAY = /^(v-menu|v-dialog|AppDialog|ConfirmDialog)$/
const has = (n: Node, re: RegExp): boolean => n.type === 1 && (re.test(n.tag) || (n.children ?? []).some((c) => !OVERLAY.test(c.tag ?? '') && has(c, re)))
const classes = (n: Node) => (n.props ?? []).filter((p) => p.type === 6 && p.name === 'class').flatMap((p) => (p.value?.content ?? '').split(/\s+/))

/** Table rows with a chip and a button in different cells, where the component aligns its cells to the top. */
function topAlignedRows(source: string): number[] {
  const { descriptor } = parse(source)
  const css = descriptor.styles.map((s) => s.content).join('\n').replace(/\/\*[\s\S]*?\*\//g, '')
  const topped = [...css.matchAll(/\.([\w-]+)\s+td\b[^{}]*\{[^{}]*vertical-align:\s*(top|baseline)/g)].map((m) => m[1]!)
  const found: number[] = []
  const walk = (n: Node, top: boolean) => {
    const inTop = top || classes(n).some((c) => topped.includes(c))
    if (n.tag === 'tr' && inTop && has(n, CHIP) && has(n, BUTTON)) found.push(n.loc.start.line)
    for (const c of n.children ?? []) if (c.type === 1) walk(c, inTop)
  }
  if (descriptor.template?.ast) walk(descriptor.template.ast as unknown as Node, false)
  return found
}

describe('a chip and the buttons of its row share one line', () => {
  it('finds a top-aligned table row with a chip and a button', () => {
    const sfc = (align: string) => `<template><table class="x"><tr><td><v-chip /></td><td><v-btn /></td></tr></table></template>\n<style>.x td { vertical-align: ${align}; }</style>`
    expect(topAlignedRows(sfc('top'))).toEqual([1])
    expect(topAlignedRows(sfc('middle'))).toEqual([])
  })

  it('no table aligns such a row to the top', () => {
    expect(vueFiles(APP).filter((f) => !relative(APP, f).startsWith('mockups/')).flatMap((f) => topAlignedRows(readFileSync(f, 'utf8')).map((l) => `${relative(APP, f)}:${l}`))).toEqual([])
  })

  it('.action-line is as tall as the button beside it and centres its chips', () => {
    expect(MAIN_CSS).toMatch(/\.action-line \{ --action-line: 28px;[^}]*align-items: center;[^}]*min-height: var\(--action-line\)/)
    expect(MAIN_CSS).toMatch(/\.action-line--default \{ --action-line: 36px; \}/)
  })

  it.each(['agent/FileTemplates', 'knowledge/ReviewList', 'project/BotTab', 'project/TrainsCard', 'workItem/PhasePanel'])('%s puts its title and chips on an action line', (f) => {
    expect(readFileSync(join(APP, `components/${f}.vue`), 'utf8')).toMatch(/class="action-line[ "]/)
  })
})
