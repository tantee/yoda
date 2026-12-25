// @vitest-environment happy-dom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { BOOTSTRAP_SCRIPT } from '@yoda/shared'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import CopyBox from '../app/components/infra/CopyBox.vue'

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

/** The copy button of command, script and key boxes (1.122.1, owner request on Add server's script). */
let w: VueWrapper
const open = (text: string) => (w = mount(CopyBox, { props: { text, testid: 'x' }, attachTo: document.body, global: { plugins: [createVuetify({ components })] } }))
const clipboard = (writeText: unknown) => Object.defineProperty(navigator, 'clipboard', { value: writeText ? { writeText } : undefined, configurable: true })
const press = async () => {
  await w.find('[data-testid="x-copy"]').trigger('click')
  await flushPromises()
}
const label = () => w.find('[data-testid="x-copy"]').text()
const failed = () => w.find('[data-testid="x-copy-failed"]').text()

beforeEach(() => {
  vi.useFakeTimers()
  window.getSelection()?.removeAllRanges()
})
afterEach(() => {
  w.unmount()
  vi.useRealTimers()
})

describe('copy box', () => {
  it('copies the whole script exactly, says so, then goes back', async () => {
    const write = vi.fn(async () => {})
    clipboard(write)
    open(BOOTSTRAP_SCRIPT)
    await press()
    expect(write).toHaveBeenCalledExactlyOnceWith(BOOTSTRAP_SCRIPT)
    expect(label()).toBe('infra.vault.copied')
    await vi.advanceTimersByTimeAsync(2100)
    expect(label()).toBe('infra.vault.copy')
  })

  it.each([
    ['the browser refuses', () => clipboard(async () => Promise.reject(new Error('NotAllowedError')))],
    ['a plain http page has no clipboard', () => clipboard(null)],
  ])('when %s it selects the text and says it could not copy, never "copied"', async (_n, setup) => {
    setup()
    open('sudo sh -s -- a b')
    await press()
    expect(label()).toBe('infra.vault.copy')
    expect(failed()).toBe('infra.vault.copyFailed')
    expect(window.getSelection()?.toString()).toBe('sudo sh -s -- a b')
  })

  it('never says "copied" about a text that came after the copy', async () => {
    clipboard(async () => {})
    open('one')
    await press()
    await w.setProps({ text: 'two' })
    expect(label()).toBe('infra.vault.copy')
  })

  it('infrastructure pages copy only through this box (one failure handling)', () => {
    const app = join(__dirname, '../app')
    const files = ['pages/infra', 'components/infra'].flatMap((d) => readdirSync(join(app, d), { recursive: true }).map((f) => join(app, d, String(f))).filter((f) => f.endsWith('.vue')))
    expect(files.length).toBeGreaterThan(20)
    expect(files.filter((f) => readFileSync(f, 'utf8').includes('clipboard.writeText')).map((f) => f.split('/').at(-1))).toEqual(['CopyBox.vue'])
  })
})
