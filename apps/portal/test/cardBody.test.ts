import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// `.card-body` (main.css) pads a card's content. On the <v-card> tag itself it does nothing: Vuetify's
// `.v-card { padding: 0 }` loads later and wins, so the text sits flush against the border (the topic summary, 1.81.1).
// It belongs on a div inside the card.
const app = fileURLToPath(new URL('../app/', import.meta.url))
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((f) => {
    const p = join(dir, f)
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.vue') ? [p] : []
  })

describe('card-body', () => {
  it('is never on a v-card tag', () => {
    const bad = walk(app).flatMap((file) =>
      [...readFileSync(file, 'utf8').matchAll(/<v-card\b[^>]*\bclass="[^"]*(?<![\w-])card-body(?![\w-])[^"]*"/g)].map(() => relative(app, file)),
    )
    expect(bad).toEqual([])
  })
})

// A page's `<style scoped>` only reaches a child component's root element, never the elements inside it.
// The "ทำนอก Yoda" card (1.90.1) used the task page's scoped `.task-card-head`/`.task-card-body`, so its content
// sat flush against the border. Shared card looks live in main.css (`.card-head`, `.card-body`); a component
// that borrows a class only a page defines must define it itself.
const defined = (css: string) => new Set([...css.matchAll(/\.([a-zA-Z][\w-]*)/g)].map((m) => m[1]))
// Pre-existing leaks of the same kind, to be fixed on their own: `file: class`.
const KNOWN = new Set([
  'components/me/ActionsCard.vue: todo-count',
  'components/todo/InboxCard.vue: todo-count',
  'components/project/TrainsCard.vue: min-w-0',
  'components/workItem/PhasePanel.vue: wi-section-title',
])

describe('page-scoped classes', () => {
  it('are not borrowed by components', () => {
    const global = defined(readFileSync(join(app, 'assets/main.css'), 'utf8'))
    const pageOnly = new Set<string>()
    for (const file of walk(join(app, 'pages'))) {
      for (const m of readFileSync(file, 'utf8').matchAll(/<style scoped[^>]*>([\s\S]*?)<\/style>/g)) {
        for (const c of defined(m[1])) if (!global.has(c)) pageOnly.add(c)
      }
    }
    const bad = new Set<string>()
    for (const file of walk(join(app, 'components'))) {
      const src = readFileSync(file, 'utf8')
      const own = new Set([...src.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].flatMap((m) => [...defined(m[1])]))
      for (const m of src.matchAll(/\bclass="([^"]*)"/g)) {
        for (const c of m[1].split(/\s+/)) if (pageOnly.has(c) && !own.has(c)) bad.add(`${relative(app, file)}: ${c}`)
      }
    }
    expect([...bad].filter((b) => !KNOWN.has(b))).toEqual([])
    // A fixed leak must leave the list, so it cannot come back unnoticed.
    expect([...KNOWN].filter((k) => !bad.has(k))).toEqual([])
  })
})
