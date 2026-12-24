import { readFileSync } from 'node:fs'
import { renderToString } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import * as Vue from 'vue'
import { compileTemplate, parse } from 'vue/compiler-sfc'

// 1.99.2: the workspace page rendered only its team bar. The bar's `<template v-if="view && teamPart">` was followed by
// `<SkeletonDetail v-else-if>`, so the skeleton, the design screen and the requirements screen became the bar's else
// branches and never showed once the team part loaded (every workspace since 1.98.0). This renders the page's own
// template (components left unresolved, as plain tags) against the state the page has after loading.

const src = readFileSync(new URL('../app/pages/workspaces/[id].vue', import.meta.url), 'utf8')
const template = parse(src).descriptor.template!.content
const { code } = compileTemplate({ source: template, filename: '[id].vue', id: 'ws-page', compilerOptions: { mode: 'function' } })
const render = new Function('Vue', code)(Vue) as (ctx: object, cache: unknown[]) => Vue.VNode

/** Every name the template reads resolves: the given state, else undefined (as an unset ref would). */
const scope = (state: Record<string, unknown>) =>
  new Proxy({ t: (k: string) => k, team: { busy: false, error: '' }, doc: { open: false }, ...state }, {
    has: (_t, k) => k !== Symbol.unscopables,
    get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : undefined),
  })

const html = async (state: Record<string, unknown>) => {
  const ctx = scope(state)
  const cache: unknown[] = []
  const silent = { warnHandler: () => {} }
  return (await renderToString(Vue.defineComponent({ render: () => render(ctx, cache) }), { global: { config: silent } })).toLowerCase()
}

const view = { headN: 1, drafting: false }
const teamPart = { members: [], owner: { personId: 'p1' }, screenLocks: [] }
const model = { stories: [] }

describe('the workspace page', () => {
  it('shows the design workspace with its team bar once the view, the team and the model are in', async () => {
    const out = await html({ view, teamPart, model, isDesign: true })
    expect(out).toContain('<workspaceteambar')
    expect(out).toContain('<workspacedesignscreen')
    expect(out).not.toContain('<skeletondetail')
  })

  it('shows the requirements workspace with its team bar', async () => {
    const out = await html({ view, teamPart, model, isDesign: false })
    expect(out).toContain('<workspaceteambar')
    expect(out).toContain('<workspacescreen')
  })

  it('shows the workspace without a team part (an older core) and a skeleton while it loads', async () => {
    expect(await html({ view, teamPart: null, model, isDesign: true })).toContain('<workspacedesignscreen')
    expect(await html({ view: null })).toContain('<skeletondetail')
    expect(await html({ view, teamPart, model: null })).toContain('<skeletondetail')
  })

  it('1.117.8: while the AI drafts the design first version the page shows the design drafting notice and keeps the design screen open', async () => {
    const out = await html({ view: { ...view, kind: 'design', drafting: true }, teamPart, model, isDesign: true })
    expect(out).toContain('data-testid="ws-drafting"')
    expect(out).toContain('workspace.design.drafting')
    expect(out).toContain('<workspacedesignscreen')
    expect(out).not.toContain('<skeletondetail')
    // The requirements workspace keeps its own drafting notice.
    const req = await html({ view: { ...view, kind: 'requirements', drafting: true }, teamPart, model, isDesign: false })
    expect(req).toContain('data-testid="ws-drafting"')
    expect(req).toContain('workspace.drafting')
    expect(req).not.toContain('workspace.design.drafting')
  })

  it('1.117.21: while the mockups are drawn the page says how many are left and an editor may stop it', async () => {
    const autoSketch = { running: true, screens: ['S-2', 'S-3'], reason: null }
    const out = await html({ view: { ...view, canEdit: true, autoSketch }, teamPart, model, isDesign: false, screens: { busy: false } })
    expect(out).toContain('data-testid="ws-sketching"')
    expect(out).toContain('data-testid="ws-sketching-stop"')
    // The workspace stays open to work in.
    expect(out).toContain('<workspacescreen')
    expect(await html({ view: { ...view, canEdit: false, autoSketch }, teamPart, model, screens: { busy: false } })).not.toContain('ws-sketching-stop')
    expect(await html({ view: { ...view, canEdit: true, autoSketch: { ...autoSketch, running: false, reason: 'failed' } }, teamPart, model, screens: { busy: false } })).not.toContain('ws-sketching')
  })
})
