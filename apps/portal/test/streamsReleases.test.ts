// @vitest-environment happy-dom
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { MrHealth } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, onMounted, ref, watch } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import MrHealthView from '../app/components/workItem/MrHealth.vue'
import { useI18n } from './support/imports'

/** Large projects phase C, portal: a merge request's branch health and "อัปเดตจาก main" (D4). */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

const health = (o: Partial<MrHealth> = {}): MrHealth => ({ targetBranch: 'main', behindBy: 0, conflicts: false, overlaps: [], checkedAt: '2026-12-05T01:00:00Z', ...o })

function stubApi(handler: (url: string, opts?: { method?: string }) => unknown) {
  const api = vi.fn(async (url: string, opts?: { method?: string }) => handler(url, opts))
  vi.stubGlobal('useApi', () => api)
  vi.stubGlobal('useDateFormat', () => ({ relative: (s: string) => s }))
  vi.stubGlobal('errorKey', () => 'errors.generic')
  vi.stubGlobal('navigateTo', vi.fn())
  for (const [k, v] of Object.entries({ ref, computed, watch, onMounted, useI18n })) vi.stubGlobal(k, v)
  return api
}

const mountIt = (props: Record<string, unknown>) =>
  mount(MrHealthView as never, { props: { mergeRequestId: 'm1', open: true, ...props }, global: { plugins: [createVuetify({ components, directives })] }, attachTo: document.body })

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('MrHealth', () => {
  it('shows up to date, behind, conflicts and overlaps, and nothing for a closed merge request', async () => {
    stubApi(() => ({}))
    let w = mountIt({ health: health() })
    expect(w.find('[data-testid="mr-health"]').attributes('data-state')).toBe('up_to_date')
    expect(w.find('[data-testid="mr-update-branch"]').exists()).toBe(false)
    w = mountIt({ health: health({ behindBy: 4 }), canUpdate: true })
    expect(w.find('[data-testid="mr-health-chip"]').text()).toBe('health.behind(n=4,branch=main)')
    expect(w.find('[data-testid="mr-update-branch"]').text()).toBe('health.update(branch=main)')
    w = mountIt({ health: health({ conflicts: true, overlaps: [{ mergeRequestId: 'x', mrIid: 9, url: 'https://code.example/9', workItemId: null, files: ['src/a.ts'] }] }) })
    expect(w.find('[data-testid="mr-health"]').attributes('data-state')).toBe('conflicts')
    expect(w.find('[data-testid="mr-health-overlaps"]').text()).toContain('src/a.ts')
    const overlap = [{ mergeRequestId: 'x', mrIid: 9, url: 'https://code.example/9', workItemId: null, files: ['src/a.ts'] }]
    w = mountIt({ health: health({ overlaps: overlap }), canUpdate: true })
    expect(w.find('[data-testid="mr-health"]').attributes('data-state')).toBe('overlap')
    expect(w.find('[data-testid="mr-update-branch"]').exists()).toBe(false)
    w = mountIt({ health: health({ overlaps: overlap, behindBy: 3 }), canUpdate: true })
    expect(w.find('[data-testid="mr-update-branch"]').exists()).toBe(true)
    // Behind as well: said too, next to the overlap.
    expect(w.find('[data-testid="mr-health-behind"]').text()).toBe('health.behind(n=3,branch=main)')
    w = mountIt({ health: health({ behindBy: 2 }), open: false })
    expect(w.find('[data-testid="mr-health"]').exists()).toBe(false)
    w = mountIt({ health: health({ checkedAt: null }) })
    expect(w.find('[data-testid="mr-health"]').attributes('data-state')).toBe('unknown')
  })

  it('updates the branch from its target and says when it conflicts', async () => {
    const api = stubApi(() => ({ updated: false, conflicts: true }))
    const w = mountIt({ health: health({ behindBy: 1, targetBranch: 'stream/billing' }), canUpdate: true })
    await w.find('[data-testid="mr-update-branch"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/merge-requests/m1/update-branch', { method: 'POST' })
    expect(w.find('[data-testid="mr-update-result"]').text()).toBe('health.updateConflicts(branch=stream/billing)')
    expect(w.emitted('updated')).toHaveLength(1)
  })

  it('phase D: on a conflict, asks a runner agent to resolve it and opens the resolution; a live one shows instead', async () => {
    const api = stubApi(() => ({ resolution: { id: 'r1' } }))
    let w = mountIt({ health: health({ conflicts: true }), canUpdate: true })
    await w.find('[data-testid="mr-resolve-conflicts"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/merge-requests/m1/resolve-conflicts', { method: 'POST' })
    expect(globalThis.navigateTo).toHaveBeenCalledWith('/conflict-resolutions/r1')
    // Not without the right, nor while a resolution is under way.
    w = mountIt({ health: health({ conflicts: true }) })
    expect(w.find('[data-testid="mr-resolve-conflicts"]').exists()).toBe(false)
    w = mountIt({ health: health({ conflicts: true, resolution: { id: 'r1', state: 'proposed' } }), canUpdate: true })
    expect(w.find('[data-testid="mr-resolve-conflicts"]').exists()).toBe(false)
    expect(w.find('[data-testid="mr-resolution"]').text()).toBe('health.resolution(state=conflicts.state.proposed)')
    // A rejected one: ask again.
    w = mountIt({ health: health({ conflicts: true, resolution: { id: 'r1', state: 'rejected' } }), canUpdate: true })
    expect(w.find('[data-testid="mr-resolve-conflicts"]').exists()).toBe(true)
  })
})

describe('the conflict resolution page (phase D review)', () => {
  // The portal's own files, whether the tests run from apps/portal or the repo root.
  const portalFile = (rel: string) => [resolve(process.cwd(), rel), resolve(process.cwd(), 'apps/portal', rel)].find((p) => existsSync(p)) ?? rel
  const page = readFileSync(portalFile('app/pages/conflict-resolutions/[id].vue'), 'utf8')
  const th = JSON.parse(readFileSync(portalFile('i18n/locales/th.json'), 'utf8'))
  const en = JSON.parse(readFileSync(portalFile('i18n/locales/en.json'), 'utf8'))

  it('says whether the earlier review still counts, which diff it shows, and who edited it', () => {
    expect(page).toContain('data-testid="cr-scope"')
    expect(page).toContain('r.value.scope.known && r.value.scope.outside.length === 0')
    expect(page).toContain('data-testid="cr-diff-source"')
    expect(page).toContain('data-testid="cr-outside"')
    expect(page).toContain('data-testid="cr-editors"')
  })

  it.each([th, en])('has the scope, diff and blocked texts', (l) => {
    for (const k of ['scopeOk', 'scopeOutside', 'scopeUnknown', 'diffDelta', 'diffCompare', 'outside', 'editedBy']) expect(l.conflicts[k]).toBeTruthy()
    for (const k of ['diff_incomplete', 'editor_unknown']) expect(l.conflicts.blocked[k]).toBeTruthy()
  })
})
