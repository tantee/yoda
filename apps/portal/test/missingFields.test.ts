// @vitest-environment happy-dom
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as vue from 'vue'
import { parse } from 'vue/compiler-sfc'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import Emergency from '../app/components/infra/EmergencyDialog.vue'
import Generate from '../app/components/infra/CredentialGenerateDialog.vue'
import Import from '../app/components/infra/CredentialImportDialog.vue'
import Windows from '../app/components/infra/OpsWindows.vue'
import RunnerDialog from '../app/components/runner/RunnerDialog.vue'
import { missingText } from '../app/utils/missingFields'
import { translate, useI18n } from './support/imports'

/**
 * 1.121.2: 17 infrastructure dialogs disabled their main button without saying why. A disabled button names what is
 * missing (MissingFields.vue), or, once everything is filled in, the form shows what is wrong with it.
 */

const APP = join(dirname(fileURLToPath(import.meta.url)), '../app')
const vueFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? vueFiles(join(dir, e.name)) : e.name.endsWith('.vue') ? [join(dir, e.name)] : []))

type Prop = { type: number; name: string; value?: { content: string }; arg?: { content: string }; exp?: { content: string } }
type Node = { type: number; tag: string; props?: Prop[]; children?: Node[]; loc: { start: { line: number } } }
const attr = (n: Node, name: string) => {
  const p = (n.props ?? []).find((x) => (x.type === 6 ? x.name : x.name === 'bind' ? x.arg?.content : undefined) === name)
  return p?.type === 6 ? p.value?.content : p?.exp?.content
}
const all = (n: Node, tag: string): Node[] => [...(n.tag === tag ? [n] : []), ...(n.children ?? []).flatMap((c) => all(c, tag))]

describe('every infrastructure dialog says why its main button is disabled', () => {
  /** These name the first problem themselves (`infra-dialog-problem`, the change window text). */
  const OWN_MESSAGE = ['components/infra/AssetDialog.vue', 'components/infra/PolicyDialog.vue']
  const silent: string[] = []
  let named = 0
  for (const f of ['components/infra', 'components/runner', 'pages/infra'].flatMap((d) => vueFiles(join(APP, d)))) {
    const ast = parse(readFileSync(f, 'utf8'), { filename: f }).descriptor.template?.ast as unknown as Node | undefined
    if (!ast || OWN_MESSAGE.includes(relative(APP, f))) continue
    for (const dialog of all(ast, 'AppDialog')) {
      const ids = all(dialog, 'MissingFields').map((m) => attr(m, 'id'))
      const actions = (dialog.children ?? []).filter((c) => c.tag === 'template' && c.props?.some((p) => p.type === 7 && p.name === 'slot' && p.arg?.content === 'actions'))
      for (const b of actions.flatMap((a) => all(a, 'v-btn'))) {
        const disabled = attr(b, 'disabled')
        if (!disabled || disabled === 'busy') continue
        if (ids.some((id) => id && attr(b, 'aria-describedby')?.includes(`'${id}'`))) named++
        else silent.push(`${relative(APP, f)}:${b.loc.start.line} :disabled="${disabled}"`)
      }
    }
  }
  it('with MissingFields in the dialog, named by the button', () => {
    expect(named).toBeGreaterThanOrEqual(18)
    expect(silent).toEqual([])
  })
})

describe('missingText', () => {
  it('names a field until it has enough characters', () => {
    expect(missingText(translate, 'Name', '  ')).toEqual(['Name'])
    expect(missingText(translate, 'Name', 'a')).toEqual([])
    expect(missingText(translate, 'Why', ' 123456789 ', 10)).toEqual(['common.missingMin(label=Why,n=10)'])
    expect(missingText(translate, 'Why', '1234567890', 10)).toEqual([])
  })
})

describe('the dialogs', () => {
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as never
  globalThis.visualViewport ??= new EventTarget() as never
  const site = (id: string, from: string[]) => ({ id, name: id, note: '', fromAddresses: from, runners: [{ runnerId: 'r', name: 'r', fingerprint: 'f', online: true }], hostCount: 0, createdAt: '' })
  const api = async (url: string) => (url === '/infra/ops/windows' ? { windows: [], canManage: true } : [])
  const AppDialog = { props: ['modelValue'], template: '<div v-if="modelValue"><slot /><slot name="start" /><slot name="actions" /></div>' }
  let w: VueWrapper
  const show = async (c: unknown, props: Record<string, unknown>) => {
    w = mount(c as never, { props: { modelValue: false, ...props } as never, global: { plugins: [createVuetify({ components })], stubs: { AppDialog, RunnerCapabilityPicker: true } } })
    await w.setProps({ modelValue: true } as never)
    await flushPromises()
  }
  const text = (id: string) => (w.find(`[data-testid="${id}"]`).exists() ? w.get(`[data-testid="${id}"]`).text() : '')
  const off = (id: string) => (w.get(`[data-testid="${id}"]`).element as HTMLButtonElement).disabled
  const set = async (label: string, value: unknown) => {
    // A select holds a text field with the same label, so selects come first.
    const all = [components.VSelect, components.VAutocomplete, components.VTextField, components.VTextarea].flatMap((c) => w.findAllComponents(c as never))
    all.find((x) => (x.props() as { label?: string }).label === label)!.vm.$emit('update:modelValue', value)
    await vue.nextTick()
  }
  beforeEach(() => {
    for (const [k, v] of Object.entries({ ...vue, useI18n, useApi: () => api, errorKey: () => 'errors.unknown' })) vi.stubGlobal(k, v)
  })
  afterEach(() => {
    w.unmount()
    vi.unstubAllGlobals()
  })

  it('emergency change: names each field until it is filled in, then the button works', async () => {
    await show(Emergency, { projectId: 'p' })
    expect(text('infra-emergency-missing')).toBe('common.missing(items=infra.changes.dialog.assets, common.missingMin(label=infra.changes.emergency.summary,n=3), common.missingMin(label=infra.changes.emergency.reason,n=3))')
    expect(w.get('[data-testid="infra-emergency-save"]').attributes('aria-describedby')).toBe('infra-emergency-missing')
    await set('infra.changes.dialog.assets', ['a'])
    await set('infra.changes.emergency.summary', 'disk')
    expect(off('infra-emergency-save')).toBe(true)
    await set('infra.changes.emergency.reason', 'full')
    expect(text('infra-emergency-missing')).toBe('')
    expect(off('infra-emergency-save')).toBe(false)
  })

  it('new key: the acknowledgement counts as missing, and a bad login says so under its field', async () => {
    await show(Generate, { sites: [site('s1', [])] })
    expect(text('infra-generate-missing')).toBe('common.missing(items=infra.vault.generate.missingNoFromAck, infra.vault.name)')
    await w.findComponent(components.VCheckbox).vm.$emit('update:modelValue', true)
    await set('infra.vault.name', 'web')
    expect(off('infra-generate-submit')).toBe(false)
    await set('infra.vault.loginUser', 'bad name')
    expect(off('infra-generate-submit')).toBe(true)
    expect(w.text()).toContain('infra.vault.loginUserBad')
  })

  it('import a credential: the site, name, login and secret', async () => {
    await show(Import, { sites: [site('s1', []), site('s2', [])], credentials: [] })
    expect(text('infra-import-missing')).toBe('common.missing(items=infra.vault.site, infra.vault.name, infra.vault.loginUser, infra.vault.import.privateKey)')
    expect(off('infra-import-submit')).toBe(true)
  })

  it('maintenance window: the tag and days, and an end before the start', async () => {
    await show(Windows, {})
    await w.get('[data-testid="ops-window-add"]').trigger('click')
    expect(off('ops-window-save')).toBe(false)
    await set('infra.ops.window.end', '05:00')
    expect(off('ops-window-save')).toBe(true)
    expect(w.text()).toContain('infra.ops.window.endBad')
    await set('infra.ops.window.start', '')
    expect(text('ops-window-missing')).toBe('common.missing(items=infra.ops.window.start)')
  })

  it('add a runner: its name', async () => {
    await show(RunnerDialog, { isAdmin: false, meId: 'me' })
    expect(text('runner-create-missing')).toBe('common.missing(items=runners.dialog.name)')
    await set('runners.dialog.nameRequired', 'mac')
    expect(off('runner-create-submit')).toBe(false)
  })
})
