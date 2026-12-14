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
