import { looksLikeEmbeddingModel, providerSpec } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { cleanModelText, cleanThinking, jsonValues } from '../src/ai/json-output.js'
import { testChatModel } from '../src/settings/tests.js'

describe('thinking in the answer text (1.87.1)', () => {
  it('drops <think> blocks, an unclosed one, and the thinking before a lone </think>', () => {
    expect(cleanThinking('<think>hmm</think>\nok')).toBe('ok')
    expect(cleanThinking('<thinking>hmm</thinking>ok')).toBe('ok')
    expect(cleanThinking('ok<think>cut off')).toBe('ok')
    // Qwen3 / Qwen3.5 on vLLM without a reasoning parser: the template opened <think>, the reply only closes it.
    expect(cleanThinking('The user wants ok.\n</think>\n\nok')).toBe('ok')
    expect(cleanThinking('a\n</think>\nb <think>again</think> c')).toBe('b  c')
    expect(cleanThinking('plain answer')).toBe('plain answer')
  })

  it('JSON after a lone </think> is the only object read', () => {
    const values = jsonValues('Draft: {"a": 1}\n</think>\n```json\n{"a": 2}\n```')
    expect(values).toContainEqual({ a: 2 })
    expect(values).not.toContainEqual({ a: 1 })
    expect(cleanModelText('x</think>{"a":2}')).toBe('{"a":2}')
  })
})

describe('the provider test chat model (1.87.1)', () => {
  const vllm = providerSpec('vllm')
  const suggestions = [...new Set([...vllm.models.fast, ...vllm.models.draft])]

  it('a role model on the provider wins', () => {
    expect(testChatModel('qwen/qwen3.5-35b-a3b', suggestions, new Set(['other']))).toEqual({ model: 'qwen/qwen3.5-35b-a3b', source: 'role' })
  })

  it('no role: the one model a NIM server lists, not the preset default', () => {
    expect(testChatModel(null, suggestions, new Set(['qwen/qwen3.5-35b-a3b']))).toEqual({ model: 'qwen/qwen3.5-35b-a3b', source: 'listed' })
  })

  it('no role: a listed preset suggestion first, else the first listed model that is not an embedding model', () => {
    expect(testChatModel(null, suggestions, new Set(['BAAI/bge-m3', 'Qwen/Qwen3-32B', 'zz/chat']))).toEqual({ model: 'Qwen/Qwen3-32B', source: 'listed' })
    expect(testChatModel(null, suggestions, new Set(['BAAI/bge-m3', 'nvidia/nv-embedqa-e5-v5', 'meta/llama-3.3-70b-instruct']))).toEqual({
      model: 'meta/llama-3.3-70b-instruct',
      source: 'listed',
    })
  })

  it('no list (or only embedding models): the preset default', () => {
    expect(testChatModel(null, suggestions, null)).toEqual({ model: 'typhoon-ai/typhoon2.5-qwen3-30b-a3b', source: 'preset' })
    expect(testChatModel(null, suggestions, new Set())).toEqual({ model: 'typhoon-ai/typhoon2.5-qwen3-30b-a3b', source: 'preset' })
    expect(testChatModel(null, suggestions, new Set(['BAAI/bge-m3']))).toEqual({ model: 'typhoon-ai/typhoon2.5-qwen3-30b-a3b', source: 'preset' })
    expect(testChatModel(null, [], null)).toBeNull()
  })

  it('embedding-looking names', () => {
    for (const m of ['BAAI/bge-m3', 'bge-m3:latest', 'text-embedding-3-small', 'nvidia/nv-embedqa-e5-v5', 'intfloat/multilingual-e5-large', 'thenlper/gte-large', 'BAAI/bge-reranker-v2-m3', 'qwen3-embedding:0.6b', 'nomic-embed-text', 'sentence-transformers/all-MiniLM-L6-v2', 'whisper-1']) {
      expect(looksLikeEmbeddingModel(m), m).toBe(true)
    }
    for (const m of ['qwen/qwen3.5-35b-a3b', 'typhoon-ai/typhoon2.5-qwen3-30b-a3b', 'Qwen/Qwen3-32B', 'meta/llama-3.3-70b-instruct', 'qwen3:8b', 'gpt-6-luna', 'deepseek-v4-pro', 'google/gemma-3-27b-it']) {
      expect(looksLikeEmbeddingModel(m), m).toBe(false)
    }
  })
})
