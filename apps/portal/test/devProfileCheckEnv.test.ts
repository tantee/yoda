// @vitest-environment happy-dom
import type { Repo } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, defineComponent, h, ref, watch } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import { useI18n } from './support/imports'
import { errorKey } from '../app/utils/errors'
import DevProfileDialog from '../app/components/project/DevProfileDialog.vue'

/** 1.87.0: the dev profile's environment for checks (values a build needs while every .env file is masked). */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

/** AppDialog stand-in: its body and actions, always shown. */
const AppDialog = defineComponent({
  setup(_, { slots }) {
    return () => h('div', [slots.default?.(), slots.actions?.()])
  },
})

function setup(repo: Partial<Repo>) {
  const api = vi.fn(async () => ({}))
  vi.stubGlobal('useApi', () => api)
  for (const [k, v] of Object.entries({ ref, watch, computed, useI18n, errorKey })) vi.stubGlobal(k, v)
  const w = mount(DevProfileDialog as never, {
    props: { projectId: 'p1', repo: { id: 'r1', devProfile: null, ...repo } as Repo, modelValue: false },
    global: { plugins: [createVuetify({ components, directives })], stubs: { AppDialog } },
    attachTo: document.body,
  })
  return { api, w }
}

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('Dev profile › Environment for checks', () => {
  it('shows the notice that the AI sees the values, loads them, and saves them as names and values', async () => {
    const { api, w } = setup({ devProfile: { test: 'pnpm test', checkEnv: [{ name: 'NODE_ENV', value: 'test' }] } })
    await w.setProps({ modelValue: true } as never)
    await flushPromises()
    expect(w.get('[data-testid="dev-profile-check-env-notice"]').text()).toBe('devProfile.checkEnvNotice')
    const area = w.get('[data-testid="dev-profile-check-env"] textarea')
    expect((area.element as HTMLTextAreaElement).value).toBe('NODE_ENV=test')
    await area.setValue('NODE_ENV=test\n\nAPI_BASE=http://localhost:8080/api?x=1')
    await w.get('[data-testid="dev-profile-save"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/projects/p1/repos/r1/dev-profile', {
      method: 'PUT',
      body: { devProfile: { test: 'pnpm test', checkEnv: [{ name: 'NODE_ENV', value: 'test' }, { name: 'API_BASE', value: 'http://localhost:8080/api?x=1' }] } },
    })
  })

  it('a line that is not NAME=value is refused before saving', async () => {
    const { api, w } = setup({})
    await w.setProps({ modelValue: true } as never)
    await flushPromises()
    await w.get('[data-testid="dev-profile-check-env"] textarea').setValue('GOOD=1\nnot a setting')
    await w.get('[data-testid="dev-profile-save"]').trigger('click')
    await flushPromises()
    expect(api).not.toHaveBeenCalled()
    expect(w.text()).toContain('devProfile.checkEnvInvalid(line=2)')
  })
})
