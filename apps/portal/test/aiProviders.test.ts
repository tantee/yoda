import { AI_PRESETS, AI_PRESET_IDS, inferPreset, type SettingView } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import {
  baseUrlForPreset,
  modelAfterProviderChange,
  modelOptions,
  roleParts,
  roleProviders,
  roleValue,
  showBaseUrl,
  slotState,
} from '../app/utils/aiProviders'
import { draftChanges, initialDraft, type SectionDraft } from '../app/utils/settings'

const view = (key: string, over: Partial<SettingView> = {}): SettingView => ({
  key,
  category: 'ai',
  secret: key.endsWith('ApiKey'),
  apply: 'reconnect',
  source: 'unset',
  locked: null,
  version: 0,
  updatedAt: null,
  updatedBy: null,
  writeSource: null,
  restartRequired: false,
  ...(key.endsWith('ApiKey') ? { secretState: { set: false, hint: null, unavailable: false, updatedAt: null, updatedBy: null } } : {}),
  ...over,
})
const KEYS = ['ai.anthropicApiKey', 'ai.openaiApiKey', 'ai.openaiBaseUrl', 'ai.openaiPreset', 'ai.customPreset', 'ai.customBaseUrl', 'ai.customApiKey', 'ai.modelDraft', 'ai.modelFast', 'ai.embeddingModel', 'ai.workers']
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

describe('provider slots in the form', () => {
  it('an untouched install: Anthropic needs its key, slot 1 is OpenAI (key required), slot 2 is not set up', () => {
    const v = views()
    const d = initialDraft(v)
    expect(slotState(v, d, 'anthropic')).toMatchObject({ configured: false })
    expect(slotState(v, d, 'openai')).toMatchObject({ preset: 'openai', baseUrl: 'https://api.openai.com/v1', configured: false, keyNeed: 'required' })
    expect(slotState(v, d, 'custom')).toMatchObject({ preset: 'openai', configured: false })
  })

  it('Ollama needs a base URL and no key; a typed key or a saved one makes a cloud slot ready', () => {
    const v = views({ 'ai.anthropicApiKey': { secretState: { set: true, hint: null, unavailable: false, updatedAt: null, updatedBy: null } } })
    const d: SectionDraft = initialDraft(v)
    d.values['ai.customPreset'] = 'ollama'
    expect(slotState(v, d, 'custom')).toMatchObject({ configured: false, selfHosted: true, keyNeed: 'none' })
    d.values['ai.customBaseUrl'] = 'http://10.0.0.5:11434/v1'
    expect(slotState(v, d, 'custom').configured).toBe(true)
    expect(slotState(v, d, 'anthropic').configured).toBe(true)
    d.secrets['ai.anthropicApiKey'] = { mode: 'clear', value: '' }
    expect(slotState(v, d, 'anthropic').configured).toBe(false)
    d.secrets['ai.openaiApiKey'] = { mode: 'replace', value: 'sk-placeholder' }
    expect(slotState(v, d, 'openai').configured).toBe(true)
  })

  it('picking a cloud preset writes its URL (so the old key is cleared, never sent to the new provider)', () => {
    expect(baseUrlForPreset('openai', 'typhoon', '')).toBe('https://api.opentyphoon.ai/v1')
    expect(baseUrlForPreset('custom', 'openai', '')).toBe('https://api.openai.com/v1')
    // OpenAI in slot 1 stays empty, as installs before presets had it.
    expect(baseUrlForPreset('openai', 'openai', 'https://api.opentyphoon.ai/v1')).toBe('')
    // Self-hosted keeps a typed LAN address but drops a cloud preset's URL.
    expect(baseUrlForPreset('custom', 'ollama', 'http://10.0.0.5:11434/v1')).toBe('http://10.0.0.5:11434/v1')
    expect(baseUrlForPreset('custom', 'vllm', 'https://api.groq.com/openai/v1')).toBe('')
  })

  it('shows the base URL field only when the preset has none fixed, it differs, or it is locked', () => {
    expect(showBaseUrl('openai', '', false)).toBe(false)
    expect(showBaseUrl('typhoon', 'https://api.opentyphoon.ai/v1', false)).toBe(false)
    expect(showBaseUrl('ollama', '', false)).toBe(true)
    expect(showBaseUrl('openai', 'https://gateway.example.org/v1', false)).toBe(true)
    expect(showBaseUrl('openai', '', true)).toBe(true)
  })

  it('a preset choice and its URL save as the existing keys, with their versions', () => {
    const v = views()
    const d = initialDraft(v)
    d.values['ai.customPreset'] = 'ollama'
    d.values['ai.customBaseUrl'] = 'http://10.0.0.5:11434/v1'
    d.values['ai.embeddingModel'] = roleValue('custom', 'bge-m3')
    expect(draftChanges(v, d)).toEqual({
      changes: { 'ai.customPreset': 'ollama', 'ai.customBaseUrl': 'http://10.0.0.5:11434/v1', 'ai.embeddingModel': 'custom:bge-m3' },
      versions: { 'ai.customPreset': 0, 'ai.customBaseUrl': 0, 'ai.embeddingModel': 0 },
    })
  })
})

describe('per-role provider and model', () => {
  it('splits and joins provider:model (Ollama tags keep their colon)', () => {
    expect(roleParts('custom:qwen3:8b')).toEqual({ provider: 'custom', model: 'qwen3:8b' })
    expect(roleParts('anthropic:claude-opus-5-5')).toEqual({ provider: 'anthropic', model: 'claude-opus-5-5' })
    expect(roleParts('')).toEqual({ provider: null, model: '' })
    expect(roleValue('openai', ' gpt-6-luna ')).toBe('openai:gpt-6-luna')
    expect(roleValue('openai', '')).toBe('')
  })

  it('embeddings never offer Anthropic; anthropic drafting defaults to Opus 5.5, fast to Haiku 5.5', () => {
    expect(roleProviders('embed')).toEqual(['openai', 'custom'])
    expect(modelOptions('anthropic', null, 'draft')[0]).toBe('claude-opus-5-5')
    expect(modelOptions('anthropic', null, 'fast')[0]).toBe('claude-haiku-5-5')
    expect(modelOptions('anthropic', null, 'embed')).toEqual([])
  })

  it('moving a role keeps a model the new provider offers, else takes its first suggestion; listed IDs join in', () => {
    expect(modelAfterProviderChange('custom', 'ollama', 'embed', 'text-embedding-3-small')).toBe('bge-m3')
    expect(modelAfterProviderChange('openai', 'openai', 'embed', 'text-embedding-3-small')).toBe('text-embedding-3-small')
    expect(modelAfterProviderChange('custom', 'other', 'draft', 'x')).toBe('')
    expect(modelAfterProviderChange('custom', 'other', 'draft', 'my-model', ['my-model'])).toBe('my-model')
    expect(modelOptions('custom', 'ollama', 'fast', ['qwen3:8b', 'llama3.2:3b'])).toEqual(['qwen3.5:9b', 'qwen3:8b', 'llama3.1:8b', 'llama3.2:3b'])
  })
})
