// @vitest-environment happy-dom
import type { AiModelList, AiProviderView, SettingView } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { defineComponent, h, reactive } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import AiModelPicker from '../app/components/settings/AiModelPicker.vue'
import AiProviders from '../app/components/settings/AiProviders.vue'
import { initialDraft, changedFieldErrors, draftChanges, type FormValue, type SecretDraft, type SectionDraft } from '../app/utils/settings'

/**
 * 1.8.1: the owner's report on 1.8.0. Draft on OpenRouter worked; picking OpenRouter for the fast role "did not
 * take" (the field stayed empty), so one provider could not serve two roles. OpenRouter's preset has no suggested
 * model for fast jobs or embeddings, and the role's value was dropped when its model was empty.
 */

// happy-dom has no ResizeObserver / visualViewport; Vuetify's overlays and virtual lists ask for them.
globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

const view = (key: string, over: Partial<SettingView> = {}): SettingView => ({
  key,
  category: 'ai',
  secret: key === 'ai.providerKeys',
  apply: 'reconnect',
  source: 'db',
  locked: null,
  version: 1,
  updatedAt: null,
  updatedBy: null,
  writeSource: null,
  restartRequired: false,
  ...(key === 'ai.providerKeys' ? { secretState: { set: true, hint: null, unavailable: false, updatedAt: null, updatedBy: null } } : {}),
  ...over,
})

const ENTRIES = [
  { id: 'anthropic', name: 'Anthropic', type: 'anthropic' as const, baseUrl: null, enabled: false },
  { id: 'openrouter', name: 'OpenRouter', type: 'openrouter' as const, baseUrl: null, enabled: true },
]
const VIEWS: SettingView[] = [
  view('ai.providers', { value: ENTRIES }),
  view('ai.providerKeys'),
  view('ai.modelDraft', { value: 'openrouter:deepseek/deepseek-v4.1-flash' }),
  view('ai.modelFast', { value: 'anthropic:claude-haiku-5-5' }),
  view('ai.embeddingModel', { source: 'unset', version: 0 }),
]
const PROVIDER_VIEWS: AiProviderView[] = ENTRIES.map((e) => ({
  ...e,
  url: e.type === 'anthropic' ? 'https://api.anthropic.com' : 'https://openrouter.ai/api/v1',
  key: { set: true, hint: null, unavailable: false },
  ready: e.enabled,
  legacy: false,
  locks: {},
  roles: e.id === 'openrouter' ? ['draft'] : ['fast'],
}))
const CATALOG: AiModelList = {
  provider: 'openrouter',
  fetchedAt: '2026-12-01T06:00:00.000Z',
  models: [
    { id: 'deepseek/deepseek-v4.1-flash', name: 'DeepSeek: V4.1 Flash' },
    { id: 'openai/gpt-6-luna', name: 'OpenAI: GPT-6 Luna' },
    { id: 'baai/bge-m3' },
  ],
  truncated: false,
  cached: true,
}

function setup() {
  const draft = reactive<SectionDraft>(initialDraft(VIEWS))
  const loadModels = vi.fn(async (_id: string, _refresh: boolean) => CATALOG)
  // CategorySection's part: it owns the draft and applies the card's edits to it.
  const Host = defineComponent(() => () =>
    h(AiProviders, {
      views: VIEWS,
      draft,
      errorOf: () => null,
      notes: {},
      keyStatus: 'ok',
      providerViews: PROVIDER_VIEWS,
      loadModels,
      onValue: (k: string, v: FormValue) => (draft.values[k] = v),
      onSecret: (k: string, v: SecretDraft) => (draft.secrets[k] = v),
    }),
  )
  const wrapper = mount(Host, { global: { plugins: [createVuetify({ components, directives })] }, attachTo: document.body })
  const select = (role: string) => wrapper.findAllComponents(components.VSelect).find((c) => c.attributes('data-testid') === `ai-role-provider-${role}`)!
  const picker = (role: string) => wrapper.findAllComponents(AiModelPicker).find((c) => c.props('testid') === `ai-role-model-${role}`)!
  return { draft, wrapper, select, picker, loadModels }
}

describe('Models per role: one provider for several roles', () => {
  it('OpenRouter for draft and fast (and embeddings): the choice takes, the model list fills, a model is required', async () => {
    const { draft, select, picker, loadModels } = setup()
    await flushPromises()
    // Draft's provider list was loaded on mount (its saved provider).
    expect(loadModels).toHaveBeenCalledWith('openrouter', false)
    expect(select('fast').props('items').map((i: { value: string }) => i.value)).toEqual(['anthropic', 'openrouter'])

    select('fast').vm.$emit('update:modelValue', 'openrouter')
    await flushPromises()
    // The provider sticks although OpenRouter suggests no model for fast jobs.
    expect(draft.values['ai.modelFast']).toBe('openrouter:')
    expect(select('fast').props('modelValue')).toBe('openrouter')
    expect(select('draft').props('modelValue')).toBe('openrouter')
    // The model picker of the fast role has OpenRouter's whole list, and asks for a model.
    expect(picker('fast').props('list')).toEqual(CATALOG)
    expect(picker('fast').props('canLoad')).toBe(true)
    expect(picker('fast').props('errorMessages')).toEqual(['settings.aiProviders.modelRequired'])
    // Saving is held back until a model is picked (the value does not validate).
    expect(changedFieldErrors(VIEWS, draft)['ai.modelFast']).toBeTruthy()

    picker('fast').vm.$emit('update:modelValue', 'openai/gpt-6-luna')
    await flushPromises()
    expect(draft.values['ai.modelFast']).toBe('openrouter:openai/gpt-6-luna')
    expect(picker('fast').props('errorMessages')).toEqual([])

    // Embeddings on the same provider, a third role.
    select('embed').vm.$emit('update:modelValue', 'openrouter')
    await flushPromises()
    picker('embed').vm.$emit('update:modelValue', 'baai/bge-m3')
    await flushPromises()
    expect(changedFieldErrors(VIEWS, draft)).toEqual({})
    expect(draftChanges(VIEWS, draft).changes).toEqual({
      'ai.modelFast': 'openrouter:openai/gpt-6-luna',
      'ai.embeddingModel': 'openrouter:baai/bge-m3',
    })
    // Draft kept its model on the shared provider.
    expect(draft.values['ai.modelDraft']).toBe('openrouter:deepseek/deepseek-v4.1-flash')
    // One list fetch serves every role on the provider.
    expect(loadModels.mock.calls.filter(([id]) => id === 'openrouter')).toHaveLength(1)
  })

  it('moving a role to a provider that lists its current model keeps the model', async () => {
    const { draft, select } = setup()
    await flushPromises()
    draft.values['ai.modelFast'] = 'anthropic:deepseek/deepseek-v4.1-flash'
    select('fast').vm.$emit('update:modelValue', 'openrouter')
    await flushPromises()
    expect(draft.values['ai.modelFast']).toBe('openrouter:deepseek/deepseek-v4.1-flash')
  })
})
