import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AiGateway } from '../src/ai/gateway.js'
import { buildModels, configProviders } from '../src/ai/models.js'
import { buildApp } from '../src/app.js'
import { loadConfig } from '../src/config.js'
import { aiCalls, knowledgeEntries, projects } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { masterKey, type MasterKeyLoad } from '../src/settings/crypto.js'
import { resolveConfig } from '../src/settings/live.js'
import { SettingsStore, type SettingActor } from '../src/settings/store.js'
import { embeddingModel } from './ai-mocks.js'
import { signToken } from './jwt.js'
import { mockModels, resetDb, testDb, testDeps } from './helpers.js'

const seedProject = async (db: Awaited<ReturnType<typeof testDb>>) => (await db.insert(projects).values({ name: 'P' }).returning())[0]!.id
const entry = (title: string) => ({ lineageId: randomUUID(), version: 1, scope: 'department', type: 'fact', title, status: 'confirmed', sourceKind: 'person' })

// Obviously fake key and placeholder credentials; no real secret anywhere.
const KEY: MasterKeyLoad = { status: 'ok', key: masterKey(Buffer.alloc(32, 0x45)) }
const system: SettingActor = { personId: null, label: 'seed', source: 'ui' }
const VLLM_KEY = 'v'.repeat(24)
const TYPHOON_KEY = 't'.repeat(24)
const quiet = () => ({ warn: vi.fn(), info: vi.fn() })

type Seen = { method: string; path: string; auth: string | undefined; body: Record<string, unknown> | null }

/**
 * A fake provider that speaks both the Anthropic and the OpenAI-compatible API: models lists, a chat completion,
 * and embeddings of `dims` dimensions. `noKey` answers without checking a key (Ollama).
 */
async function fakeProvider(opts: { dims?: number; key?: string; models?: string[]; modelsBody?: string; modelsStatus?: number; serves?: string[] } = {}) {
  const seen: Seen[] = []
  const read = (req: IncomingMessage) =>
    new Promise<string>((r) => {
      let b = ''
      req.on('data', (c) => (b += c))
      req.on('end', () => r(b))
    })
  const server = createServer(async (req, res) => {
    const raw = await read(req)
    const auth = (req.headers.authorization ?? req.headers['x-api-key']) as string | undefined
    seen.push({ method: req.method ?? '', path: req.url ?? '', auth, body: raw ? JSON.parse(raw) : null })
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    if (opts.key && auth !== `Bearer ${opts.key}` && auth !== opts.key) return send(401, { error: 'no' })
    const url = req.url ?? ''
    if (url.endsWith('/models') || url.startsWith('/v1/models')) {
      if (opts.modelsStatus) return send(opts.modelsStatus, { error: 'upstream' })
      if (opts.modelsBody !== undefined) {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(opts.modelsBody)
      }
      return send(200, { data: (opts.models ?? ['qwen3:8b', 'bge-m3']).map((id) => ({ id })) })
    }
    // `serves`: the only models the server runs (vLLM, NVIDIA NIM); any other answers 404 like theirs do.
    if (url.endsWith('/chat/completions') && opts.serves && !opts.serves.includes(String(seen.at(-1)!.body?.model))) {
      return send(404, { object: 'error', message: 'The model does not exist.', type: 'NotFoundError', code: 404 })
    }
    if (url.endsWith('/chat/completions')) return send(200, { choices: [{ message: { role: 'assistant', content: 'ok' } }] })
    if (url.endsWith('/v1/messages')) return send(200, { content: [{ type: 'text', text: 'ok' }] })
    if (url.endsWith('/embeddings')) return send(200, { data: [{ embedding: Array.from({ length: opts.dims ?? 1024 }, () => 0.01) }] })
    send(404, {})
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { url, seen, close: () => new Promise<void>((r) => server.close(() => r())) }
}

/**
 * A models list shaped like the big catalogs (OpenRouter's: hundreds of models, each with a long description,
 * pricing and architecture; Together's and OpenAI's are similar), padded to about `bytes`. `ids` come first.
 */
function bigCatalog(ids: string[], bytes: number): string {
  const entry = (id: string, i: number) => ({
    id,
    canonical_slug: `${id}-2026${i}`,
    name: `Vendor: Model ${i}`,
    created: 1_780_000_000 + i,
    description: `A placeholder model description number ${i}. `.repeat(60),
    context_length: 131_072,
    architecture: { modality: 'text+image->text', input_modalities: ['text', 'image'], output_modalities: ['text'], tokenizer: 'Other' },
    pricing: { prompt: '0.000001', completion: '0.000002', request: '0', image: '0', web_search: '0', internal_reasoning: '0' },
    top_provider: { context_length: 131_072, max_completion_tokens: 32_768, is_moderated: false },
    supported_parameters: ['max_tokens', 'temperature', 'top_p', 'tools', 'tool_choice', 'stop', 'response_format', 'seed'],
  })
  const data = ids.map(entry)
  const per = JSON.stringify(entry('vendor/model-000', 0)).length + 1
  for (let i = 0; per * data.length < bytes; i++) data.push(entry(`vendor/model-${i}`, i + ids.length))
  return JSON.stringify({ data })
}

let app: FastifyInstance | undefined
let store: SettingsStore
let token: string
const jobs = new InlineJobQueue()

async function boot(env: NodeJS.ProcessEnv = {}, over: { anthropicUrl?: string; outbound?: object } = {}) {
  store = await SettingsStore.open({ db: await testDb(), env, masterKey: KEY, log: quiet(), channel: `settings_test_${randomUUID().slice(0, 8)}` })
  const deps = await testDeps()
  app = await buildApp({ ...deps, jobs, config: { ...deps.config, bootstrapAdmins: ['boss'] }, settings: store, outbound: { allowLoopback: true }, ...over })
  token = await signToken({ sub: 'sub-boss', preferred_username: 'boss', name: 'boss', email: 'boss@example.org', groups: [], auth_time: Math.floor(Date.now() / 1000) - 30 })
  await app.inject({ url: '/me', headers: { authorization: `Bearer ${token}` } })
}
const testAi = (payload: object) => app!.inject({ method: 'POST', url: '/admin/settings/ai/test', headers: { authorization: `Bearer ${token}` }, payload })

beforeEach(async () => {
  await resetDb(await testDb())
})
afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('AI provider test (one provider in depth)', () => {
  it('Ollama in the custom slot: lists models, one tiny completion, one 1024-dim embedding, no key sent', async () => {
    const ollama = await fakeProvider()
    try {
      await boot()
      await store.set('ai.customPreset', 'ollama', system)
      await store.set('ai.customBaseUrl', `${ollama.url}/v1`, system)
      await store.set('ai.embeddingModel', 'custom:bge-m3', system)
      const res = await testAi({ provider: 'custom' })
      expect(res.statusCode).toBe(200)
      expect(res.json()).toMatchObject({
        ok: true,
        checks: [
          { id: 'models', ok: true, detail: { models: 2 } },
          // No fast/draft role on this slot: the first preset suggestion the server lists (1.87.1).
          { id: 'completion', ok: true, detail: { model: 'qwen3:8b', source: 'listed' } },
          { id: 'embedding', ok: true, detail: { model: 'bge-m3', dimensions: 1024 } },
        ],
      })
      const chat = ollama.seen.find((s) => s.path === '/v1/chat/completions')!
      expect(chat.body).toMatchObject({ model: 'qwen3:8b', max_tokens: 16 })
      expect(ollama.seen.every((s) => s.auth === undefined)).toBe(true)
      // Ollama documents `dimensions` on /v1/embeddings.
      expect(ollama.seen.find((s) => s.path === '/v1/embeddings')!.body).toMatchObject({ model: 'bge-m3', input: 'ping', dimensions: 1024 })
    } finally {
      await ollama.close()
    }
  })

  it('vLLM on a NIM server with one model and no role: the test completes with the listed model, not the preset default', async () => {
    const MODEL = 'qwen/qwen3.5-35b-a3b'
    const nim = await fakeProvider({ key: VLLM_KEY, models: [MODEL], serves: [MODEL] })
    try {
      await boot()
      await store.set('ai.customPreset', 'vllm', system)
      await store.set('ai.customBaseUrl', `${nim.url}/v1`, system)
      await store.set('ai.customApiKey', VLLM_KEY, system)
      const res = await testAi({ provider: 'custom' })
      expect(res.json()).toEqual({
        action: 'ai',
        ok: true,
        checks: [
          { id: 'models', ok: true, ms: expect.any(Number), detail: { models: 1 } },
          { id: 'completion', ok: true, ms: expect.any(Number), detail: { model: MODEL, source: 'listed' } },
        ],
      })
      expect(nim.seen.filter((s) => s.path === '/v1/chat/completions').map((s) => s.body?.model)).toEqual([MODEL])
    } finally {
      await nim.close()
    }
  })

  it('an embedding model listed first is skipped; with no list the preset default is tried and a 404 says no role chose it', async () => {
    const served = ['BAAI/bge-m3', 'qwen/qwen3.5-35b-a3b']
    const listed = await fakeProvider({ key: VLLM_KEY, models: served, serves: served })
    const unlisted = await fakeProvider({ key: VLLM_KEY, modelsStatus: 502, serves: ['qwen/qwen3.5-35b-a3b'] })
    try {
      await boot()
      await store.set('ai.customPreset', 'vllm', system)
      await store.set('ai.customBaseUrl', `${listed.url}/v1`, system)
      await store.set('ai.customApiKey', VLLM_KEY, system)
      const first = (await testAi({ provider: 'custom' })).json()
      expect(first, JSON.stringify(first)).toMatchObject({ checks: [{ id: 'models' }, { id: 'completion', ok: true, detail: { model: 'qwen/qwen3.5-35b-a3b', source: 'listed' } }] })

      // A new address: the key is entered again (a secret is bound to its endpoint).
      await store.set('ai.customBaseUrl', `${unlisted.url}/v1`, system)
      await store.set('ai.customApiKey', VLLM_KEY, system)
      expect((await testAi({ provider: 'custom' })).json()).toMatchObject({
        ok: false,
        checks: [
          { id: 'models', ok: true, warning: true, code: 'models_unlisted' },
          { id: 'completion', ok: false, code: 'model_not_found', detail: { model: 'typhoon-ai/typhoon2.5-qwen3-30b-a3b', source: 'preset' } },
        ],
      })
    } finally {
      await listed.close()
      await unlisted.close()
    }
  })

  it('a role model the server does not run fails as model_not_found from the role, ids with a slash and dots accepted', async () => {
    const nim = await fakeProvider({ key: VLLM_KEY, models: ['qwen/qwen3.5-35b-a3b'], serves: ['qwen/qwen3.5-35b-a3b'] })
    try {
      await boot()
      await store.set('ai.customPreset', 'vllm', system)
      await store.set('ai.customBaseUrl', `${nim.url}/v1`, system)
      await store.set('ai.customApiKey', VLLM_KEY, system)
      await store.set('ai.modelFast', 'custom:qwen/qwen3.5-35b-a3b', system)
      expect((await testAi({ provider: 'custom' })).json().checks[1]).toMatchObject({ id: 'completion', ok: true, detail: { model: 'qwen/qwen3.5-35b-a3b', source: 'role' } })
      await store.set('ai.modelFast', 'custom:qwen/qwen3.6-27b', system)
      expect((await testAi({ provider: 'custom' })).json()).toMatchObject({
        ok: false,
        checks: [
          { id: 'models', ok: true, warning: true, code: 'model_not_listed', detail: { missing: ['qwen/qwen3.6-27b'] } },
          { id: 'completion', ok: false, code: 'model_not_found', detail: { model: 'qwen/qwen3.6-27b', source: 'role' } },
        ],
      })
    } finally {
      await nim.close()
    }
  })

  it('vLLM: no `dimensions`, and a 768-dim model fails with bad_dimensions', async () => {
    const vllm = await fakeProvider({ dims: 768, key: VLLM_KEY })
    try {
      await boot()
      await store.set('ai.customPreset', 'vllm', system)
      await store.set('ai.customBaseUrl', `${vllm.url}/v1`, system)
      await store.set('ai.customApiKey', VLLM_KEY, system)
      await store.set('ai.modelFast', 'custom:Qwen/Qwen3-32B', system)
      await store.set('ai.embeddingModel', 'custom:nomic-embed-text', system)
      const res = await testAi({ provider: 'custom' })
      expect(res.json()).toMatchObject({
        ok: false,
        checks: [
          { id: 'models', ok: true },
          { id: 'completion', ok: true, detail: { model: 'Qwen/Qwen3-32B' } },
          { id: 'embedding', ok: false, code: 'bad_dimensions', detail: { dimensions: 768 } },
        ],
      })
      expect(vllm.seen.find((s) => s.path === '/v1/embeddings')!.body).not.toHaveProperty('dimensions')
      expect(vllm.seen.every((s) => s.auth === `Bearer ${VLLM_KEY}`)).toBe(true)
    } finally {
      await vllm.close()
    }
  })

  it('OpenRouter: a catalog of several MB lists, checks the configured model, and runs the completion', async () => {
    const KEY = 'o'.repeat(24)
    const body = bigCatalog(['anthropic/claude-sonnet-5-5', 'openai/gpt-6-luna'], 4 * 1024 * 1024)
    expect(body.length).toBeGreaterThan(4 * 1024 * 1024)
    const fake = await fakeProvider({ key: KEY, modelsBody: body })
    try {
      await boot()
      await store.set('ai.customPreset', 'openrouter', system)
      await store.set('ai.customBaseUrl', `${fake.url}/api/v1`, system)
      await store.set('ai.customApiKey', KEY, system)
      await store.set('ai.modelFast', 'custom:anthropic/claude-sonnet-5-5', system)
      const res = await testAi({ provider: 'custom' })
      const json = res.json()
      expect(json).toMatchObject({
        ok: true,
        checks: [
          { id: 'models', ok: true, detail: { models: expect.any(Number) } },
          { id: 'completion', ok: true, detail: { model: 'anthropic/claude-sonnet-5-5' } },
        ],
      })
      expect(json.checks[0].warning).toBeUndefined()
      expect(json.checks[0].detail.models).toBeGreaterThan(400)
      // The test returns the count only; the whole list (every ID, not 50) is the models endpoint's, from the cache.
      expect(json.checks[0].detail.ids).toBeUndefined()
      const seen = fake.seen.length
      const list = (await app!.inject({ url: '/admin/settings/ai/models?provider=custom', headers: { authorization: `Bearer ${token}` } })).json()
      expect(list).toMatchObject({ provider: 'custom', cached: true, truncated: false })
      expect(list.models.length).toBe(json.checks[0].detail.models)
      expect(list.models).toContainEqual({ id: 'anthropic/claude-sonnet-5-5', name: 'Vendor: Model 0', contextLength: 131_072 })
      expect(fake.seen.length).toBe(seen)
    } finally {
      await fake.close()
    }
  })

  it('every preset: a realistic catalog lists, the configured model is checked, completion runs', async () => {
    const presets = { openai: 'gpt-6-luna', ollama: 'qwen3:8b', vllm: 'Qwen/Qwen3-32B', typhoon: 'typhoon-v2.1-12b-instruct', groq: 'llama-3.1-8b-instant', together: 'Qwen/Qwen3.5-9B', deepseek: 'deepseek-flash', gemini: 'gemini-3.5-flash-lite', openrouter: 'openai/gpt-6-luna' } as const
    // Sizes as the services answer today, rounded up: the cloud catalogs are large, the self-hosted ones small.
    const sizes: Record<keyof typeof presets, number> = { openai: 512 * 1024, ollama: 8 * 1024, vllm: 8 * 1024, typhoon: 16 * 1024, groq: 256 * 1024, together: 2 * 1024 * 1024, deepseek: 4 * 1024, gemini: 512 * 1024, openrouter: 6 * 1024 * 1024 }
    const KEY = 'p'.repeat(24)
    await boot()
    for (const [preset, model] of Object.entries(presets) as [keyof typeof presets, string][]) {
        const one = await fakeProvider({ key: KEY, modelsBody: bigCatalog([model], sizes[preset]) })
        try {
          await store.set('ai.customPreset', preset, system)
          await store.set('ai.customBaseUrl', `${one.url}/v1`, system)
          await store.set('ai.customApiKey', KEY, system)
          await store.set('ai.modelFast', `custom:${model}`, system)
          const json = (await testAi({ provider: 'custom' })).json()
          expect(json, preset).toMatchObject({ ok: true, checks: [{ id: 'models', ok: true }, { id: 'completion', ok: true, detail: { model } }] })
          expect(json.checks[0].warning, preset).toBeUndefined()
          expect(one.seen.find((s) => s.path === '/v1/chat/completions'), preset).toBeTruthy()
        } finally {
          await one.close()
        }
      }
  }, 60_000)

  it('a list that cannot be fetched (too large, 5xx, not JSON) is a warning; completion and embedding still run', async () => {
    const KEY = 'w'.repeat(24)
    for (const [opts, reason] of [
      [{ modelsBody: bigCatalog([], 17 * 1024 * 1024) }, 'too_large'],
      [{ modelsStatus: 502 }, 'http_502'],
      [{ modelsBody: '<html>gateway</html>' }, 'invalid_response'],
    ] as const) {
      const fake = await fakeProvider({ key: KEY, ...opts })
      try {
        await boot()
        await store.set('ai.customPreset', 'openrouter', system)
        await store.set('ai.customBaseUrl', `${fake.url}/api/v1`, system)
        await store.set('ai.customApiKey', KEY, system)
        await store.set('ai.modelFast', 'custom:openai/gpt-6-luna', system)
        await store.set('ai.embeddingModel', 'custom:baai/bge-m3', system)
        const res = await testAi({ provider: 'custom' })
        expect(res.json(), reason).toMatchObject({
          ok: true,
          checks: [
            { id: 'models', ok: true, warning: true, code: 'models_unlisted', detail: { reason, models: null } },
            { id: 'completion', ok: true },
            { id: 'embedding', ok: true },
          ],
        })
      } finally {
        await fake.close()
        await app?.close()
        app = undefined
      }
    }
  }, 60_000)

  it('a rejected key still fails the model list and stops; a configured model missing from the list warns', async () => {
    const fake = await fakeProvider({ key: 'k'.repeat(24), models: ['openai/gpt-6-luna', 'bge-m3:latest'] })
    try {
      await boot()
      await store.set('ai.customPreset', 'openrouter', system)
      await store.set('ai.customBaseUrl', `${fake.url}/api/v1`, system)
      await store.set('ai.customApiKey', 'x'.repeat(24), system)
      expect((await testAi({ provider: 'custom' })).json()).toEqual({
        action: 'ai',
        ok: false,
        checks: [{ id: 'models', ok: false, ms: expect.any(Number), code: 'auth_rejected' }],
      })

      await store.set('ai.customApiKey', 'k'.repeat(24), system)
      await store.set('ai.modelFast', 'custom:vendor/not-there', system)
      // Ollama lists an untagged model as `name:latest`: that counts as listed.
      await store.set('ai.embeddingModel', 'custom:bge-m3', system)
      const json = (await testAi({ provider: 'custom' })).json()
      expect(json.checks[0]).toMatchObject({ id: 'models', ok: true, warning: true, code: 'model_not_listed', detail: { models: 2, missing: ['vendor/not-there'] } })
      expect(json.checks[1]).toMatchObject({ id: 'completion', ok: true })
    } finally {
      await fake.close()
    }
  })

  it('the whole-card test warns, not fails, when a big catalog cannot be listed', async () => {
    const KEY = 'c'.repeat(24)
    const fake = await fakeProvider({ key: KEY, modelsBody: bigCatalog([], 17 * 1024 * 1024) })
    try {
      await boot()
      await store.set('ai.customPreset', 'openrouter', system)
      await store.set('ai.customBaseUrl', `${fake.url}/api/v1`, system)
      await store.set('ai.customApiKey', KEY, system)
      await store.set('ai.modelFast', 'custom:openai/gpt-6-luna', system)
      await store.set('ai.modelDraft', 'custom:openai/gpt-6-luna', system)
      const json = (await testAi({})).json()
      expect(json.ok, JSON.stringify(json)).toBe(true)
      expect(json.checks).toContainEqual(expect.objectContaining({ id: 'custom', ok: true, warning: true, code: 'models_unlisted', detail: { reason: 'too_large', models: null } }))
      expect(json.checks).toContainEqual(expect.objectContaining({ id: 'model.fast', ok: true }))
    } finally {
      await fake.close()
    }
  })

  it('OpenAI preset: max_completion_tokens; Anthropic: messages API with the saved key', async () => {
    const fake = await fakeProvider({ models: ['gpt-6-luna', 'claude-haiku-5-5'] })
    try {
      await boot({}, { anthropicUrl: fake.url })
      await store.set('ai.anthropicApiKey', 'sk-ant-placeholder-0000', system)
      await store.set('ai.modelFast', 'anthropic:claude-haiku-5-5', system)
      expect((await testAi({ provider: 'anthropic' })).json()).toMatchObject({
        ok: true,
        checks: [{ id: 'models', ok: true }, { id: 'completion', ok: true, detail: { model: 'claude-haiku-5-5' } }],
      })
      expect(fake.seen.find((s) => s.path === '/v1/messages')).toMatchObject({ auth: 'sk-ant-placeholder-0000', body: { max_tokens: 16 } })

      // A draft endpoint (the base URL typed in the form): booleans only come back, never the listed IDs.
      const res = await testAi({ provider: 'openai', values: { 'ai.openaiPreset': 'openai', 'ai.openaiBaseUrl': `${fake.url}/v1`, 'ai.openaiApiKey': 'sk-placeholder-openai-1' } })
      expect(res.json()).toMatchObject({ ok: true, checks: [{ id: 'models', ok: true }, { id: 'completion', ok: true }] })
      expect(res.json().checks[0].detail).toBeUndefined()
      expect(fake.seen.find((s) => s.path === '/v1/chat/completions')!.body).toMatchObject({ model: 'gpt-6-luna', max_completion_tokens: 16 })
    } finally {
      await fake.close()
    }
  })

  it('tests the deep model too when this provider serves it (1.91.0), once when it is the model just tried', async () => {
    const fake = await fakeProvider({ models: ['claude-haiku-5-5', 'claude-opus-5-5'] })
    try {
      await boot({}, { anthropicUrl: fake.url })
      await store.set('ai.anthropicApiKey', 'sk-ant-placeholder-0000', system)
      await store.set('ai.modelFast', 'anthropic:claude-haiku-5-5', system)
      await store.set('ai.modelDeep', 'anthropic:claude-opus-5-5', system)
      expect((await testAi({ provider: 'anthropic' })).json()).toMatchObject({
        ok: true,
        checks: [
          { id: 'models', ok: true },
          { id: 'completion', ok: true, detail: { model: 'claude-haiku-5-5' } },
          { id: 'completion_deep', ok: true, detail: { model: 'claude-opus-5-5', source: 'role' } },
        ],
      })
      expect(fake.seen.filter((s) => s.path === '/v1/messages').map((s) => (s.body as { model: string }).model)).toEqual(['claude-haiku-5-5', 'claude-opus-5-5'])
      // The whole-card test checks the deep role's model like the others.
      const card = (await testAi({})).json()
      expect(card.checks.find((c: { id: string }) => c.id === 'model.deep')).toMatchObject({ ok: true, detail: { priced: true } })

      // Deep on the fast model: one completion is enough.
      await store.set('ai.modelDeep', 'anthropic:claude-haiku-5-5', system)
      const once = (await testAi({ provider: 'anthropic' })).json()
      expect(once.checks.map((c: { id: string }) => c.id)).toEqual(['models', 'completion'])
    } finally {
      await fake.close()
    }
  })

  it('a key the preset needs must be there; a draft URL never gets the saved key (8.6)', async () => {
    const fake = await fakeProvider()
    try {
      await boot()
      await store.set('ai.customPreset', 'typhoon', system)
      await store.set('ai.customBaseUrl', `${fake.url}/v1`, system)
      expect((await testAi({ provider: 'custom' })).json()).toMatchObject({ ok: false, checks: [{ id: 'models', code: 'secret_required' }] })
      await store.set('ai.customApiKey', TYPHOON_KEY, system)
      const moved = await testAi({ provider: 'custom', values: { 'ai.customBaseUrl': 'http://10.9.9.9:1/v1' } })
      expect(moved.json()).toMatchObject({ ok: false, checks: [{ id: 'models', code: 'secret_required' }] })
    } finally {
      await fake.close()
    }
  })

  it('goes through the SSRF guard: metadata and loopback (outside dev) are refused, LAN hosts are not', async () => {
    await boot({}, { outbound: {} })
    await store.set('ai.customPreset', 'ollama', system)
    const code = async (url: string) => (await testAi({ provider: 'custom', values: { 'ai.customBaseUrl': url } })).json().checks[0].code
    expect(await code('http://169.254.169.254/v1')).toBe('blocked_address')
    expect(await code('http://127.0.0.1:11434/v1')).toBe('blocked_address')
    expect(await code('http://postgres:11434/v1')).toBe('blocked_host')
    // A private address is allowed (a hospital LAN host); nothing listens on this one, so it fails to connect.
    expect(await code('http://10.255.255.1:11434/v1')).toMatch(/connect_failed|timeout/)
  }, 30_000)

  it('the whole-card test checks the custom slot too, and self-hosted models count as priced', async () => {
    const ollama = await fakeProvider({ models: ['qwen3:8b'] })
    try {
      await boot()
      await store.set('ai.customPreset', 'ollama', system)
      await store.set('ai.customBaseUrl', `${ollama.url}/v1`, system)
      await store.set('ai.modelFast', 'custom:qwen3:8b', system)
      const res = await testAi({})
      expect(res.json().checks).toContainEqual(expect.objectContaining({ id: 'custom', ok: true }))
      expect(res.json().checks).toContainEqual(expect.objectContaining({ id: 'model.fast', ok: true, detail: { priced: true } }))
      // Nothing spent: the whole-card test only lists models.
      expect(ollama.seen.every((s) => s.path.endsWith('/models'))).toBe(true)
    } finally {
      await ollama.close()
    }
  })

  it('refuses `provider` outside AI', async () => {
    await boot()
    const res = await app!.inject({ method: 'POST', url: '/admin/settings/backups/test', headers: { authorization: `Bearer ${token}` }, payload: { provider: 'openai' } })
    expect(res.statusCode).toBe(422)
  })
})

describe('re-embed now', () => {
  it('queues one embed-entry job per current knowledge entry; refused without an embedding model', async () => {
    await boot()
    const post = () => app!.inject({ method: 'POST', url: '/admin/settings/ai/reembed', headers: { authorization: `Bearer ${token}` } })
    expect((await post()).json()).toMatchObject({ error: 'invalid_state', reason: 'no_embedding_model' })
    await app!.close()

    const deps = await testDeps()
    const ai = new AiGateway({ db: deps.db, bus: deps.bus, config: deps.config, models: mockModels({ embed: embeddingModel('bge-m3'), ids: { draft: null, fast: null, embed: 'custom:bge-m3' } }) })
    store = await SettingsStore.open({ db: await testDb(), env: {}, masterKey: KEY, log: quiet(), channel: `settings_test_${randomUUID().slice(0, 8)}` })
    const sent: string[] = []
    const q = { ...jobs, send: async (name: string, data: { id: string }) => void sent.push(`${name}:${data.id}`) }
    app = await buildApp({ ...deps, ai, jobs: q as never, config: { ...deps.config, bootstrapAdmins: ['boss'] }, settings: store })
    await app.inject({ url: '/me', headers: { authorization: `Bearer ${token}` } })
    const [a] = await deps.db.insert(knowledgeEntries).values(entry('a')).returning()
    const [b] = await deps.db.insert(knowledgeEntries).values(entry('b')).returning()
    await deps.db.update(knowledgeEntries).set({ supersededAt: new Date() }).where(eq(knowledgeEntries.id, b!.id))
    const res = await post()
    expect(res.json()).toEqual({ queued: 1 })
    expect(sent).toEqual([`embed-entry:${a!.id}`])
  })
})

describe('presets, migration and per-role selection in buildModels', () => {
  const base = () => loadConfig({ DATABASE_URL: 'postgres://x', S3_ACCESS_KEY: 'k', S3_SECRET_KEY: 's' } as NodeJS.ProcessEnv)

  it('an install before presets keeps working: OPENAI_BASE_URL at Ollama infers the preset, with no key needed', () => {
    const cfg = { ...base(), openaiBaseUrl: 'http://10.0.0.5:11434/v1', aiModelDraft: 'openai:qwen3:8b', aiEmbeddingModel: 'openai:bge-m3' }
    expect(configProviders(cfg).find((p) => p.id === 'openai')).toMatchObject({ type: 'ollama', url: 'http://10.0.0.5:11434/v1', apiKey: undefined })
    const m = buildModels(cfg, () => {})
    expect(m.ids).toEqual({ draft: 'openai:qwen3:8b', fast: null, deep: 'openai:qwen3:8b', embed: 'openai:bge-m3' })
    expect(m.free).toEqual({ draft: true, fast: false, deep: true, embed: true })
    // HR AI's draft model on a client that refuses redirects (N1); none without a draft model.
    expect(m.noRedirect?.draft).toBeTruthy()
    expect(m.noRedirect?.draft).not.toBe(m.draft)
    expect(buildModels({ ...cfg, aiModelDraft: '' }, () => {}).noRedirect).toEqual({})
  })

  it('an OpenAI install before presets: no base URL is OpenAI, key required, paid, dimensions sent', () => {
    const cfg = { ...base(), openaiApiKey: 'sk-placeholder', aiModelDraft: 'openai:gpt-6.2-sol', aiEmbeddingModel: 'openai:text-embedding-3-small' }
    expect(configProviders(cfg).find((p) => p.id === 'openai')?.type).toBe('openai')
    const m = buildModels(cfg, () => {})
    expect(m.ids.draft).toBe('openai:gpt-6.2-sol')
    expect(m.free?.draft).toBe(false)
    expect(m.embedDimensions).toBe(true)
    const noKey = buildModels({ ...cfg, openaiApiKey: undefined }, () => {})
    expect(noKey.ids).toEqual({ draft: null, fast: null, deep: null, embed: null })
  })

  it('per role: Anthropic drafts, the custom vLLM embeds (no dimensions)', () => {
    const warns: string[] = []
    const cfg = {
      ...base(),
      anthropicApiKey: 'sk-ant-placeholder',
      customPreset: 'vllm' as const,
      customBaseUrl: 'http://10.0.0.9:8000/v1',
      aiModelDraft: 'anthropic:claude-opus-5-5',
      aiModelFast: 'custom:Qwen/Qwen3-32B',
      aiEmbeddingModel: 'custom:BAAI/bge-m3',
    }
    const m = buildModels(cfg, (w) => warns.push(w))
    expect(m.ids).toEqual({ draft: 'anthropic:claude-opus-5-5', fast: 'custom:Qwen/Qwen3-32B', deep: 'anthropic:claude-opus-5-5', embed: 'custom:BAAI/bge-m3' })
    expect(m.free).toEqual({ draft: false, fast: true, deep: false, embed: true })
    expect(m.embedDimensions).toBe(false)
    expect(warns).toEqual([])
    // Without its base URL the custom provider is unusable, and the warning names it and why.
    const off = buildModels({ ...cfg, customBaseUrl: undefined }, (w) => warns.push(w))
    expect(off.ids.embed).toBeNull()
    expect(warns.some((w) => w.includes('"custom"') && w.includes('no_url'))).toBe(true)
  })

  it('env values resolve into the new shape and stay env-locked; stored values migrate unchanged', async () => {
    await boot({ OPENAI_BASE_URL: 'https://api.opentyphoon.ai/v1/', OPENAI_API_KEY: 'typhoon-placeholder', AI_MODEL_DRAFT: 'openai:typhoon-v2.5-30b-a3b-instruct' })
    expect(store.info('ai.openaiBaseUrl')).toMatchObject({ source: 'env', lock: 'env' })
    const cfg = resolveConfig(base(), store)
    // resolveConfig takes env-set values from the env Config: here the base has none, so read the store directly.
    expect(configProviders({ ...cfg, openaiBaseUrl: store.get('ai.openaiBaseUrl') }).find((p) => p.id === 'openai')?.type).toBe('typhoon')
    const put = await app!.inject({ method: 'PUT', url: '/admin/settings/ai', headers: { authorization: `Bearer ${token}` }, payload: { changes: { 'ai.openaiBaseUrl': 'http://10.0.0.1/v1' }, versions: { 'ai.openaiBaseUrl': 0 } } })
    expect(put.statusCode).toBe(409)
    expect(put.json()).toMatchObject({ error: 'setting_locked', key: 'ai.openaiBaseUrl', reason: 'env' })
  })
})

describe('self-hosted calls cost 0 and pass a budget', () => {
  it('logs cost 0 for a free embedding model under a project budget (an unpriced cloud model would be refused)', async () => {
    const deps = await testDeps()
    const projectId = await seedProject(deps.db)
    await deps.db.update(projects).set({ aiBudgetUsd: '5.00' }).where(eq(projects.id, projectId))
    const free = new AiGateway({
      db: deps.db,
      bus: deps.bus,
      config: deps.config,
      models: mockModels({ embed: embeddingModel('bge-m3'), ids: { draft: null, fast: null, embed: 'custom:bge-m3' }, free: { embed: true }, embedDimensions: false }),
    })
    expect(await free.embed({ projectId, texts: ['a'] })).toHaveLength(1)
    const [row] = await deps.db.select().from(aiCalls)
    expect(row).toMatchObject({ provider: 'custom', model: 'bge-m3', ok: true, costUsd: '0.000000' })
    const paid = new AiGateway({ db: deps.db, bus: deps.bus, config: deps.config, models: mockModels({ embed: embeddingModel('bge-m3'), ids: { draft: null, fast: null, embed: 'openai:bge-m3' } }) })
    await expect(paid.embed({ projectId, texts: ['a'] })).rejects.toMatchObject({ reason: 'unpriced_model' })
  })
})
