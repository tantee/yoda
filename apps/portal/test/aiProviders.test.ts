import { AI_MODEL_SPEC_RE, AI_PRESETS, AI_PRESET_IDS, inferPreset, type SettingView } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import type { AiModelInfo, AiProviderEntry, AiProviderView } from '@yoda/shared'
import {
  baseUrlForType,
  canonicalProviders,
  draftProviders,
  formatContext,
  keyDraftKey,
  filledFromList,
  modelAfterProviderChange,
  modelListed,
  newProvider,
  renamedId,
  providerState,
  providersIssue,
  removeProvider,
  ROLE_KEYS,
  ROLES,
  rolesUsing,
  roleParts,
  roleProviders,
  suggestedModels,
  roleValue,
  searchModels,
  serializeProviders,
  showBaseUrl,
  updateProvider,
} from '../app/utils/aiProviders'
import { applyReauthStash, draftChanges, initialDraft, reauthStash, testValues } from '../app/utils/settings'

const view = (key: string, over: Partial<SettingView> = {}): SettingView => ({
  key,
  category: 'ai',
  secret: key.endsWith('ApiKey') || key === 'ai.providerKeys',
  apply: 'reconnect',
  source: 'unset',
  locked: null,
  version: 0,
  updatedAt: null,
  updatedBy: null,
  writeSource: null,
  restartRequired: false,
  ...(key.endsWith('ApiKey') || key === 'ai.providerKeys' ? { secretState: { set: false, hint: null, unavailable: false, updatedAt: null, updatedBy: null } } : {}),
  ...over,
})
const KEYS = ['ai.anthropicApiKey', 'ai.openaiApiKey', 'ai.openaiBaseUrl', 'ai.openaiPreset', 'ai.customPreset', 'ai.customBaseUrl', 'ai.customApiKey', 'ai.providers', 'ai.providerKeys', 'ai.modelDraft', 'ai.modelFast', 'ai.embeddingModel', 'ai.workers']
const views = (over: Record<string, Partial<SettingView>> = {}) => KEYS.map(k => view(k, over[k]))

describe('AI presets', () => {
  it('every preset has docs, a URL example, and a base URL unless it is self-hosted or other', () => {
    for (const id of AI_PRESET_IDS) {
      const p = AI_PRESETS[id]
      expect(p.docsUrl, id).toMatch(/^https:\/\//)
      expect(p.urlExample, id).toMatch(/^https?:\/\//)
      if (p.selfHosted || id === 'other') expect(p.baseUrl, id).toBeNull()
      else expect(p.baseUrl, id).toMatch(/^https:\/\/[^/]+/)
    }
  })

  it('marks exactly Ollama and vLLM as self-hosted (data stays in the hospital)', () => {
    expect(AI_PRESET_IDS.filter(id => AI_PRESETS[id].selfHosted)).toEqual(['ollama', 'vllm'])
  })

  it('suggests only 1024-dimension embedding models, and OpenAI defaults to a current GPT and text-embedding-3-small', () => {
    expect(AI_PRESETS.openai.models.embed[0]).toBe('text-embedding-3-small')
    expect(AI_PRESETS.openai.models.draft[0]).toMatch(/^gpt-/)
    expect(AI_PRESETS.ollama.models.embed).toEqual(['bge-m3', 'qwen3-embedding:0.6b'])
    for (const id of ['typhoon', 'deepseek', 'groq', 'together', 'gemini', 'openrouter'] as const) expect(AI_PRESETS[id].models.embed, id).toEqual([])
  })

  it('infers the preset of an install made before presets from its base URL', () => {
    expect(inferPreset(undefined)).toBe('openai')
    expect(inferPreset('https://api.openai.com/v1')).toBe('openai')
    expect(inferPreset('http://10.0.0.5:11434/v1')).toBe('ollama')
    expect(inferPreset('https://api.opentyphoon.ai/v1')).toBe('typhoon')
    expect(inferPreset('https://generativelanguage.googleapis.com/v1beta/openai')).toBe('gemini')
    expect(inferPreset('https://llm.example.org/v1')).toBe('other')
    expect(inferPreset('not a url')).toBe('other')
  })
})


// The list as core shows it for an install upgraded from 1.7.2: Anthropic, and OpenRouter in the old second slot.
const SAVED: AiProviderEntry[] = [
  { id: 'anthropic', name: 'Anthropic', type: 'anthropic', baseUrl: null, enabled: true, reasoning: 'high' },
  { id: 'custom', name: 'OpenRouter', type: 'openrouter', baseUrl: null, enabled: true, reasoning: 'high' },
]
const pview = (e: AiProviderEntry, over: Partial<AiProviderView> = {}): AiProviderView => ({
  ...e,
  url: e.baseUrl ?? 'https://x',
  key: { set: true, hint: 'a1b2', unavailable: false },
  ready: true,
  legacy: true,
  locks: {},
  roles: [],
  ...over,
})
const loaded = (list = SAVED, roles: Record<string, string> = { 'ai.modelDraft': 'custom:~anthropic/claude-sonnet-latest', 'ai.modelFast': 'anthropic:claude-haiku-5-5' }) =>
  views({ 'ai.providers': { value: list, version: 3 }, 'ai.providerKeys': { version: 2 }, ...Object.fromEntries(Object.entries(roles).map(([k, v]) => [k, { value: v, version: 1 }])) })

describe('the provider list in the form', () => {
  it('loads the list as one JSON value that compares equal until edited', () => {
    const v = loaded()
    const d = initialDraft(v)
    expect(draftProviders(d.values['ai.providers'])).toEqual(SAVED)
    expect(draftChanges(v, d).changes).toEqual({})
    // The key patch secret gets no draft of its own; each provider's key draft is made when it is edited.
    expect(d.secrets['ai.providerKeys']).toBeUndefined()
  })

  it('adds several providers of one type with unique names and ids (never a slot id)', () => {
    const a = newProvider(SAVED, 'other')
    const list = [...SAVED, a]
    const b = newProvider(list, 'other')
    expect(a).toMatchObject({ name: 'OpenAI-compatible', id: 'openai-compatible', type: 'other', enabled: true })
    expect(b).toMatchObject({ name: 'OpenAI-compatible 2', id: 'openai-compatible-2' })
    const o = newProvider(SAVED, 'openai')
    expect(o.id).not.toBe('openai')
    expect(providersIssue([...list, b])).toBeNull()
    expect(providersIssue([...list, a])).toMatch(/duplicate/)
    // Renamed before saving, a new provider's id follows its name.
    expect(renamedId(updateProvider(list, a.id, { name: 'Local Llama' }), a.id)).toBe('local-llama')
  })

  it('saves the list (with its version) and the typed keys as a patch; clears go as null', () => {
    const v = loaded()
    const d = initialDraft(v)
    const local: AiProviderEntry = { ...newProvider(SAVED, 'ollama'), name: 'Local Llama', id: 'local-llama', baseUrl: 'http://10.0.0.5:11434/v1' }
    d.values['ai.providers'] = serializeProviders([...SAVED, local])
    d.secrets[keyDraftKey('custom')] = { mode: 'replace', value: ' sk-or-placeholder ' }
    d.secrets[keyDraftKey('anthropic')] = { mode: 'clear', value: '' }
    d.values['ai.embeddingModel'] = roleValue('local-llama', 'bge-m3')
    expect(draftChanges(v, d)).toEqual({
      changes: {
        'ai.providers': canonicalProviders([...SAVED, local]),
        'ai.providerKeys': { custom: 'sk-or-placeholder', anthropic: null },
        'ai.embeddingModel': 'local-llama:bge-m3',
      },
      versions: { 'ai.providers': 3, 'ai.providerKeys': 2, 'ai.embeddingModel': 0 },
    })
    // A test sends the typed keys only (a clear means "what is in effect").
    expect(testValues(v, d)['ai.providerKeys']).toEqual({ custom: 'sk-or-placeholder' })
  })

  it('re-authentication keeps the list, re-marks clears and asks to retype each typed key', () => {
    const v = loaded()
    const d = initialDraft(v)
    d.values['ai.providers'] = serializeProviders(updateProvider(SAVED, 'custom', { name: 'OpenRouter (main)' }))
    d.secrets[keyDraftKey('custom')] = { mode: 'replace', value: 'x'.repeat(24) }
    d.secrets[keyDraftKey('anthropic')] = { mode: 'clear', value: '' }
    const stash = reauthStash('ai', '/admin/settings/ai', v, d, 'save', 1000)
    expect(stash.secretsToRetype).toEqual(['ai.providerKeys:custom'])
    expect(stash.clears).toEqual(['ai.providerKeys:anthropic'])
    expect(JSON.stringify(stash)).not.toContain('x'.repeat(24))
    const back = applyReauthStash(v, stash)
    expect(draftProviders(back.values['ai.providers'])[1]!.name).toBe('OpenRouter (main)')
    expect(back.secrets[keyDraftKey('custom')]).toEqual({ mode: 'replace', value: '' })
    expect(back.secrets[keyDraftKey('anthropic')]).toEqual({ mode: 'clear', value: '' })
  })

  it('refuses to remove a provider a role uses; removes it otherwise', () => {
    const d = initialDraft(loaded())
    expect(removeProvider(SAVED, 'custom', d.values)).toEqual({ ok: false, roles: ['draft'] })
    d.values['ai.modelDraft'] = 'anthropic:claude-opus-5-5'
    expect(removeProvider(SAVED, 'custom', d.values)).toEqual({ ok: true, list: [SAVED[0]] })
  })

  it('state: ready needs a key unless the type takes none; a new type or URL needs the key again (8.6)', () => {
    const or = SAVED[1]!
    expect(providerState(or, pview(or), undefined)).toMatchObject({ ready: true, endpointMoved: false, isNew: false })
    expect(providerState(or, pview(or, { key: { set: false, hint: null, unavailable: false } }), undefined).ready).toBe(false)
    const moved = { ...or, type: 'groq' as const }
    expect(providerState(moved, pview(or), undefined)).toMatchObject({ endpointMoved: true, ready: false })
    expect(providerState(moved, pview(or), { mode: 'replace', value: 'k' }).ready).toBe(true)
    const ollama: AiProviderEntry = { id: 'local', name: 'Local', type: 'ollama', baseUrl: null, enabled: true }
    expect(providerState(ollama, undefined, undefined)).toMatchObject({ ready: false, isNew: true, selfHosted: true, keyNeed: 'none' })
    expect(providerState({ ...ollama, baseUrl: 'http://10.0.0.5:11434/v1' }, undefined, undefined).ready).toBe(true)
    expect(providerState({ ...ollama, baseUrl: 'http://10.0.0.5:11434/v1', enabled: false }, undefined, undefined).ready).toBe(false)
  })

  it('a cloud type takes its own URL; a self-hosted type keeps a typed URL but drops a cloud one', () => {
    expect(baseUrlForType('openrouter', 'http://10.0.0.5:11434/v1')).toBeNull()
    expect(baseUrlForType('ollama', 'http://10.0.0.5:11434/v1')).toBe('http://10.0.0.5:11434/v1')
    expect(baseUrlForType('vllm', 'https://openrouter.ai/api/v1')).toBeNull()
    expect(showBaseUrl('openai', null)).toBe(false)
    expect(showBaseUrl('other', null)).toBe(true)
  })
})

describe('per-role provider and model', () => {
  it('splits and joins provider:model (Ollama tags and OpenRouter aliases keep their characters)', () => {
    expect(roleParts('local-llama:qwen3:8b')).toEqual({ provider: 'local-llama', model: 'qwen3:8b' })
    expect(roleParts('custom:~anthropic/claude-sonnet-latest')).toEqual({ provider: 'custom', model: '~anthropic/claude-sonnet-latest' })
    expect(roleValue('custom', ' ~anthropic/claude-sonnet-latest ')).toBe('custom:~anthropic/claude-sonnet-latest')
    // 1.8.1: a provider with no model yet stays chosen (it does not validate until a model is picked).
    expect(roleValue('custom', ' ')).toBe('custom:')
    expect(roleParts('custom:')).toEqual({ provider: 'custom', model: '' })
    expect(roleValue(null, 'x')).toBe('')
  })

  it('embeddings never offer an Anthropic-type provider; moving a role keeps a listed model else the first suggestion', () => {
    expect(roleProviders(SAVED, 'embed').map(e => e.id)).toEqual(['custom'])
    expect(roleProviders(SAVED, 'draft').map(e => e.id)).toEqual(['anthropic', 'custom'])
    expect(modelAfterProviderChange('anthropic', 'draft', 'gpt-x')).toBe('claude-opus-5-5')
    expect(modelAfterProviderChange('openrouter', 'fast', 'vendor/a', [{ id: 'vendor/a' }])).toBe('vendor/a')
  })

  it('a self-hosted server: a role moving there gets a model it lists, slash-and-dot ids kept whole (1.87.1)', () => {
    const nim: AiModelInfo[] = [{ id: 'nvidia/nv-embedqa-e5-v5' }, { id: 'qwen/qwen3.5-35b-a3b' }]
    expect(modelAfterProviderChange('vllm', 'fast', 'claude-haiku-5-5', nim)).toBe('qwen/qwen3.5-35b-a3b')
    expect(modelAfterProviderChange('vllm', 'draft', '', nim)).toBe('qwen/qwen3.5-35b-a3b')
    expect(modelAfterProviderChange('vllm', 'embed', '', nim)).toBe('nvidia/nv-embedqa-e5-v5')
    // A listed suggestion first; Ollama's untagged names match `:latest`.
    expect(modelAfterProviderChange('vllm', 'fast', '', [{ id: 'aaa/chat' }, { id: 'Qwen/Qwen3-32B' }])).toBe('Qwen/Qwen3-32B')
    expect(modelAfterProviderChange('ollama', 'embed', '', [{ id: 'bge-m3:latest' }])).toBe('bge-m3')
    // No list, or a cloud catalog (aliases it does not list): the suggestion as before.
    expect(modelAfterProviderChange('vllm', 'fast', '', [])).toBe('typhoon-ai/typhoon2.5-qwen3-30b-a3b')
    expect(modelAfterProviderChange('openrouter', 'draft', '', [{ id: 'aaa/model' }])).toBe('~anthropic/claude-sonnet-latest')
    // The role value and the picker keep `qwen/qwen3.5-35b-a3b` whole (only the first colon splits).
    expect(roleValue('nim', 'qwen/qwen3.5-35b-a3b')).toBe('nim:qwen/qwen3.5-35b-a3b')
    expect(roleParts('nim:qwen/qwen3.5-35b-a3b')).toEqual({ provider: 'nim', model: 'qwen/qwen3.5-35b-a3b' })
    expect(AI_MODEL_SPEC_RE.test('nim:qwen/qwen3.5-35b-a3b')).toBe(true)
    expect(modelListed(nim, 'qwen/qwen3.5-35b-a3b')).toBe(true)
    expect(searchModels(nim, 'qwen3.5').map(m => m.id)).toEqual(['qwen/qwen3.5-35b-a3b'])
  })

  it('a model the server chose is flagged so the page says so; a suggestion or the kept value is not (security review L2)', () => {
    expect(filledFromList('vllm', 'fast', 'claude-haiku-5-5', 'qwen/qwen3.5-35b-a3b')).toBe(true)
    expect(filledFromList('vllm', 'fast', '', 'Qwen/Qwen3-32B')).toBe(false)
    expect(filledFromList('vllm', 'fast', 'qwen/qwen3.5-35b-a3b', 'qwen/qwen3.5-35b-a3b')).toBe(false)
    expect(filledFromList('vllm', 'fast', '', '')).toBe(false)
  })
})

/** An OpenRouter-sized catalog: about 600 models from many vendors, with names and context lengths. */
function catalog(): AiModelInfo[] {
  const vendors = ['ai21', 'alibaba', 'amazon', 'anthropic', 'cohere', 'deepseek', 'google', 'meta-llama', 'mistralai', 'openai', 'qwen', 'x-ai']
  const out: AiModelInfo[] = []
  for (const v of vendors) for (let i = 0; i < 50; i++) out.push({ id: `${v}/model-${i}`, name: `${v}: Model ${i}`, contextLength: 8192 * (i + 1) })
  out.push({ id: 'anthropic/claude-sonnet-5-5', name: 'Anthropic: Claude Sonnet 5.5', contextLength: 1_000_000 })
  out.push({ id: '~anthropic/claude-sonnet-latest', name: 'Anthropic: Claude Sonnet (latest)', contextLength: 1_000_000 })
  out.push({ id: 'anthropic/claude-haiku-5-5', name: 'Anthropic: Claude Haiku 5.5', contextLength: 200_000 })
  return out.sort((a, b) => a.id.localeCompare(b.id))
}

describe('the deep role (1.91.0)', () => {
  it('is a role of its own, saved as ai.modelDeep, with the strongest models suggested first', () => {
    expect(ROLES).toEqual(['draft', 'fast', 'deep', 'embed'])
    expect(ROLE_KEYS.deep).toBe('ai.modelDeep')
    expect(suggestedModels('anthropic', 'deep')[0]).toBe('claude-opus-5-5')
    // Every preset says what is strongest, where it knows: an empty list means draft's model is the strongest known.
    for (const id of AI_PRESET_IDS) expect(Array.isArray(AI_PRESETS[id].models.deep), id).toBe(true)
    expect(roleProviders([newProvider([], 'anthropic')], 'deep')).toHaveLength(1)
  })

  it('a provider the deep role uses is in use', () => {
    expect(rolesUsing({ 'ai.modelDraft': 'anthropic:claude-opus-5-5', 'ai.modelDeep': 'custom:big' }, 'custom')).toEqual(['deep'])
  })
})

describe('searching a large model list', () => {
  const models = catalog()

  it('searches the whole list by substring: ~, / and : are plain characters; the exact id first', () => {
    expect(models.length).toBeGreaterThan(600)
    const r = searchModels(models, '~anthropic/claude-sonnet-latest')
    expect(r[0]!.id).toBe('~anthropic/claude-sonnet-latest')
    expect(r.every(m => m.id.includes('~anthropic/claude-sonnet-latest'))).toBe(true)
    // Nothing unrelated (no cohere / deepseek entries for an Anthropic query).
    expect(searchModels(models, 'claude').map(m => m.id).sort()).toEqual(['anthropic/claude-haiku-5-5', 'anthropic/claude-sonnet-5-5', '~anthropic/claude-sonnet-latest'])
    // A model at the end of the list (past any first 50) is found.
    expect(searchModels(models, 'x-ai/model-49').map(m => m.id)).toEqual(['x-ai/model-49'])
  })

  it('every word must match, in the id or the display name, any case; prefix matches rank before others', () => {
    expect(searchModels(models, 'SONNET latest').map(m => m.id)).toEqual(['~anthropic/claude-sonnet-latest'])
    expect(searchModels(models, 'claude sonnet 5.5').map(m => m.id)).toEqual(['anthropic/claude-sonnet-5-5'])
    const r = searchModels(models, 'anthropic/claude')
    expect(r.slice(0, 2).map(m => m.id)).toEqual(['anthropic/claude-haiku-5-5', 'anthropic/claude-sonnet-5-5'])
    expect(r[2]!.id).toBe('~anthropic/claude-sonnet-latest')
    expect(searchModels(models, '')).toHaveLength(models.length)
  })

  it('is fast enough for typing (600+ models, 100 searches well under a second)', () => {
    const t0 = performance.now()
    for (let i = 0; i < 100; i++) searchModels(models, `model-${i % 50}`)
    expect(performance.now() - t0).toBeLessThan(1000)
  })

  it('says whether a typed id is listed (an alias need not be); Ollama untagged names count', () => {
    expect(modelListed(models, '~anthropic/claude-sonnet-latest')).toBe(true)
    expect(modelListed(models, '~openai/gpt-latest')).toBe(false)
    expect(modelListed([], 'x')).toBeNull()
    expect(modelListed([{ id: 'bge-m3:latest' }], 'bge-m3')).toBe(true)
    expect(formatContext(131_072)).toBe('131K')
    expect(formatContext(1_000_000)).toBe('1M')
  })
})
