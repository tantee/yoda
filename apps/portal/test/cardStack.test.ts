import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse } from 'vue/compiler-sfc'

// Stacked cards (1.117.36, owner report: "import an issue" and "work from a merge request" touched on the Repository
// tab). Each card had its own margin, so a card without one, or a hidden neighbour, broke the gap. `.card-stack`
// (app/assets/main.css) holds the gap once; this test keeps margins off the cards inside it.

const APP = fileURLToPath(new URL('../app/', import.meta.url))
const MAIN_CSS = readFileSync(join(APP, 'assets/main.css'), 'utf8')
const vueFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? vueFiles(join(dir, e.name)) : e.name.endsWith('.vue') ? [join(dir, e.name)] : []))

type Node = { type: number; tag: string; props?: { type: number; name: string; value?: { content: string } }[]; children?: Node[]; loc: { start: { line: number } } }
const elements = (n: Node) => (n.children ?? []).filter((c) => c.type === 1)
const classes = (n: Node) => (n.props ?? []).find((p) => p.type === 6 && p.name === 'class')?.value?.content.split(/\s+/) ?? []
/** The elements a stack lays out: a <template v-if> renders its children in its place. */
const items = (n: Node): Node[] => elements(n).flatMap((c) => (c.tag === 'template' ? items(c) : [c]))

const stacks: string[] = []
const margins: string[] = []
for (const f of vueFiles(APP)) {
  const ast = parse(readFileSync(f, 'utf8'), { filename: f }).descriptor.template?.ast as unknown as Node | undefined
  const walk = (n: Node) => {
    if (n.type === 1 && classes(n).includes('card-stack')) {
      stacks.push(relative(APP, f))
      for (const c of items(n)) if (classes(c).some((k) => /^m[aytb]-/.test(k))) margins.push(`${relative(APP, f)}:${c.loc.start.line}`)
    }
    elements(n).forEach(walk)
  }
  if (ast) walk(ast)
}

describe('stacked cards keep one gap', () => {
  it('the stack holds the gap', () => {
    expect(MAIN_CSS).toContain(':root { --card-gap: 16px; }')
    expect(MAIN_CSS).toContain('.card-stack { display: flex; flex-direction: column; gap: var(--card-gap); }')
  })

  it.each(['project/ReposTab', 'project/KnowledgeTab', 'status/ProjectTab', 'xp/RelationsTab'])('%s stacks its cards with it', (c) => {
    expect(stacks).toContain(`components/${c}.vue`)
  })

  it('nothing placed in a stack adds a margin of its own', () => {
    expect(margins).toEqual([])
  })
})
