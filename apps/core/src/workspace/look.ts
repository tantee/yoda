import { compileLook, designDigest, MOCK_KIT, primaryApp, redactSecretsInProse, screenText, type MockLook, type MockShell } from '@yoda/shared'
import type { Db, Tx } from '../db/client.js'
import { designSource, type DesignSource } from './design-source.js'

/**
 * The look new sketches get (docs/design/mockup-realism.md): the project's confirmed design document, through its
 * primary app, or Yoda's neutral look with the reason. `digest` is what the AI is told of the document (never a value of
 * it); null without one.
 */
export type SketchLook = { look: MockLook; shell: MockShell; digest: string | null; /** Menu names the AI may pick the active one from. */ menu: string[] }

/** A label of the product's menu that looks like a secret or a person's data is left out of the shell. */
const harmless = (s: string) => screenText(s).blocked.length === 0

export function lookFrom(src: DesignSource): SketchLook {
  const app = src.none === null ? primaryApp(src.apps) : null
  const { css, shell: raw, ...said } = compileLook(app)
  const shell: MockShell = { ...raw, brand: harmless(raw.brand) ? raw.brand : '', menu: raw.menu.filter((m) => harmless(m.label)) }
  const from = src.none === null && app ? { neutral: null, entryId: src.entryId, version: src.version, app: app.name.slice(0, 120) } : { neutral: src.none ?? ('no_primary' as const), entryId: src.none === null ? src.entryId : null, version: null, app: null }
  return {
    look: { mode: 'kit', kit: MOCK_KIT, css, ...from, ...said },
    shell,
    digest: app ? redactSecretsInProse(designDigest(app, shell)) || null : null,
    menu: app ? shell.menu.map((m) => m.label) : [],
  }
}

export const sketchLook = async (db: Db | Tx, projectId: string): Promise<SketchLook> => lookFrom(await designSource(db, projectId))
