// @vitest-environment happy-dom
import type { SetupScan } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as vue from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import en from '../i18n/locales/en.json'
import th from '../i18n/locales/th.json'
import { SCAN_ALLOW } from '../app/utils/agent-baseline'
import { useI18n } from './support/imports'

/** Import from a runner's machine: how to allow setup scans, before a scan and when a runner refuses one. */
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

const scan = (over: Partial<SetupScan>): SetupScan => ({
  id: 's1',
  runnerId: 'r1',
  runnerName: 'MacBook Claude',
  state: 'refused',
  items: [],
  picks: [],
  memoryProjectId: null,
  error: 'allowSetupScan is off on this runner',
  result: null,
  createdAt: '2026-12-24T00:00:00.000Z',
  updatedAt: '2026-12-24T00:00:00.000Z',
  ...over,
})

async function mountImport(recent: SetupScan[], onPost: () => SetupScan = () => scan({ id: 's2', state: 'requested', error: null })) {
  const api = vi.fn(async (url: string, opts?: { method?: string; body?: unknown }) => {
    if (opts?.method === 'POST') return onPost()
    if (url === '/agent-baseline/scans') return recent
    if (url === '/agent-baseline/runners') return [{ id: 'r1', name: 'MacBook Claude', lastSeenAt: null }]
    return []
  })
  for (const k of ['ref', 'computed', 'onMounted', 'onBeforeUnmount'] as const) vi.stubGlobal(k, vue[k])
  for (const [k, v] of Object.entries({ useI18n, useApi: () => api, errorKey: () => 'errors.generic' })) vi.stubGlobal(k, v)
  const writeText = vi.fn(async (_text: string) => undefined)
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
  const Import = (await import('../app/components/baseline/Import.vue')).default
  const w = mount(Import as never, {
    global: { plugins: [createVuetify({ components, directives })], stubs: { SettingsReauthDialog: true } },
    attachTo: document.body,
  })
  await flushPromises()
  const find = (id: string) => w.find(`[data-testid="${id}"]`)
  return { w, api, writeText, find }
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('baseline import: allowing setup scans', () => {
  it('says up front how to allow scans and what is sent', async () => {
    const { w, find } = await mountImport([])
    const help = find('baseline-import-help')
    expect(help.text()).toContain('baseline.import.allow.title')
    expect(help.text()).toContain('baseline.import.allow.sent')
    expect(find('baseline-scan-allow-cmd').text()).toBe('yoda-runner baseline allow on')
    expect(find('baseline-scan-allow-menu').text()).toBe('yoda-runner tui')
    expect(find('baseline-scan-allow-setting').text()).toBe('"allowSetupScan": true')
    expect(find('baseline-scan-allow-restart').text()).toBe('yoda-runner service restart')
    expect(help.text()).toContain('~/.config/yoda-runner/config.json')
    w.unmount()
  })

  it('copies the command, and says so to a screen reader', async () => {
    const { w, find, writeText } = await mountImport([])
    const copy = find('baseline-scan-allow-cmd-copy')
    expect(copy.attributes('aria-label')).toBe(`runners.copy: ${SCAN_ALLOW.command}`)
    await copy.trigger('click')
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith(SCAN_ALLOW.command)
    expect(find('baseline-scan-allow-cmd-copy').attributes('aria-label')).toBe(`runners.copied: ${SCAN_ALLOW.command}`)
    w.unmount()
  })

  it('a refusal names the runner, shows the steps once, and scans the same runner again', async () => {
    const { w, api, find } = await mountImport([scan({})])
    const refused = find('baseline-import-refused')
    expect(refused.text()).toContain('baseline.import.refused(name=MacBook Claude)')
    expect(refused.text()).toContain('baseline.import.refusedWhy')
    expect(w.findAll('[data-testid="baseline-scan-allow-cmd"]')).toHaveLength(1)
    expect(find('baseline-import-help').exists()).toBe(false)
    // No runner is chosen in the list after a reload: the retry still knows which one refused.
    await find('baseline-import-retry').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/agent-baseline/scans', { method: 'POST', body: { runnerId: 'r1' } })
    expect(find('baseline-import-refused').exists()).toBe(false)
    expect(find('baseline-import-waiting').exists()).toBe(true)
    w.unmount()
  })

  it('hides the steps once a runner has answered with its list', async () => {
    const { w, find } = await mountImport([scan({ state: 'listed', error: null })])
    expect(find('baseline-import-help').exists()).toBe(false)
    w.unmount()
  })

  it('has every sentence in Thai and English', () => {
    for (const l of [en, th]) {
      const m = l.baseline.import
      expect(m.refused).toContain('{name}')
      expect(m.retry).toContain('{name}')
      expect(m.allow.config).toContain('{since}')
      expect(m.allow.config).toContain('{file}')
      for (const s of [m.refusedWhy, ...Object.values(m.allow)]) expect(s.length).toBeGreaterThan(5)
    }
    expect(Object.keys(en.baseline.import.allow)).toEqual(Object.keys(th.baseline.import.allow))
  })
})
