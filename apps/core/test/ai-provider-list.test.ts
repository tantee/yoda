import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AiGateway } from '../src/ai/gateway.js'
import { buildModels } from '../src/ai/models.js'
import { buildApp } from '../src/app.js'
import { loadConfig } from '../src/config.js'
import { eq } from 'drizzle-orm'
import { aiCalls, departmentSettings, hrAudit, hrGrants, notifications, people, projects } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { masterKey, type MasterKeyLoad } from '../src/settings/crypto.js'
import { resolveConfig } from '../src/settings/live.js'
import { providerOverridesInTx } from '../src/routes/admin-settings.js'
import { SettingsStore, type SettingActor } from '../src/settings/store.js'
import { embeddingModel } from './ai-mocks.js'
import { signToken } from './jwt.js'
import { mockModels, resetDb, testDb, testDeps } from './helpers.js'

// Obviously fake key and placeholder credentials; no real secret anywhere.
const KEY: MasterKeyLoad = { status: 'ok', key: masterKey(Buffer.alloc(32, 0x47)) }
const system: SettingActor = { personId: null, label: 'seed', source: 'ui' }
const quiet = () => ({ warn: vi.fn(), info: vi.fn() })
const ANT = 'sk-ant-placeholder-aaaa-0001'
const OR = 'sk-or-placeholder-bbbb-0002'
const GW = 'gw-placeholder-cccc-dddd-0003'

let app: FastifyInstance | undefined
let store: SettingsStore
let token: string

async function boot(env: NodeJS.ProcessEnv = {}, authAgo = 30) {
  store = await SettingsStore.open({ db: await testDb(), env, masterKey: KEY, log: quiet(), channel: `settings_test_${randomUUID().slice(0, 8)}` })
  const deps = await testDeps()
  app = await buildApp({ ...deps, jobs: new InlineJobQueue(), config: { ...deps.config, bootstrapAdmins: ['boss'] }, settings: store, outbound: { allowLoopback: true } })
  token = await signToken({ sub: 'sub-boss', preferred_username: 'boss', name: 'boss', email: 'boss@example.org', groups: [], auth_time: Math.floor(Date.now() / 1000) - authAgo })
  await app.inject({ url: '/me', headers: { authorization: `Bearer ${token}` } })
}
const auth = () => ({ authorization: `Bearer ${token}` })
const getAi = async () => (await app!.inject({ url: '/admin/settings?category=ai', headers: auth() })).json().categories[0]
const put = (changes: Record<string, unknown>, versions: Record<string, number> = {}) => app!.inject({ method: 'PUT', url: '/admin/settings/ai', headers: auth(), payload: { changes, versions } })
const listVersion = async () => (await getAi()).settings.find((s: { key: string }) => s.key === 'ai.providers').version as number
const entries = async () => (await getAi()).settings.find((s: { key: string }) => s.key === 'ai.providers').value

/** The 1.7.2 shape: Anthropic key, OpenRouter in the second slot, roles on both. */
async function seed172() {
  await store.set('ai.anthropicApiKey', ANT, system)
  await store.set('ai.customPreset', 'openrouter', system)
  await store.set('ai.customApiKey', OR, system)
  await store.set('ai.modelDraft', 'custom:~anthropic/claude-sonnet-latest', system)
  await store.set('ai.modelFast', 'anthropic:claude-haiku-5-5', system)
}

beforeEach(async () => {
  await resetDb(await testDb())
})
afterEach(async () => {
  await app?.close()
  app = undefined
})

describe('migration from the 1.7.2 slots', () => {
  it('shows the slots as providers with no write; the first save moves them into the list and the key map, losing nothing', async () => {
    await boot()
    await seed172()
    const before = await getAi()
    expect(before.aiProviders).toEqual([
      expect.objectContaining({ id: 'anthropic', name: 'Anthropic', type: 'anthropic', legacy: true, ready: true, key: { set: true, hint: ANT.slice(-4), unavailable: false }, roles: ['fast'] }),
      expect.objectContaining({ id: 'custom', name: 'OpenRouter', type: 'openrouter', url: 'https://openrouter.ai/api/v1', ready: true, roles: ['draft'] }),
    ])
    expect(store.info('ai.providers').source).toBe('unset')

    // A rename is enough to migrate: the list is written, the slot rows move.
    const list = (await entries()).map((e: { id: string; name: string }) => (e.id === 'custom' ? { ...e, name: 'OpenRouter (main)' } : e))
    const res = await put({ 'ai.providers': list }, { 'ai.providers': await listVersion() })
    expect(res.statusCode, res.body).toBe(200)
    for (const k of ['ai.anthropicApiKey', 'ai.customPreset', 'ai.customApiKey'] as const) expect(store.info(k).source, k).toBe('unset')
    expect(JSON.parse(store.get('ai.providerKeys')!)).toEqual({ anthropic: ANT, custom: OR })
    expect(store.info('ai.providerKeys').hint).toBeNull()
    const after = res.json().category.aiProviders
    expect(after.map((p: { id: string; name: string; ready: boolean }) => [p.id, p.name, p.ready])).toEqual([
      ['anthropic', 'Anthropic', true],
      ['custom', 'OpenRouter (main)', true],
    ])
    // The models in effect are the same: roles still name the same provider ids.
    const m = buildModels(resolveConfig(loadConfig({ DATABASE_URL: 'postgres://x', S3_ACCESS_KEY: 'k', S3_SECRET_KEY: 's' } as NodeJS.ProcessEnv), store), () => {})
    expect(m.ids).toEqual({ draft: 'custom:~anthropic/claude-sonnet-latest', fast: 'anthropic:claude-haiku-5-5', deep: 'custom:~anthropic/claude-sonnet-latest', embed: null })
    // No key ever comes back.
    expect(JSON.stringify(await getAi())).not.toContain(OR)
  })

  it('env slot values stay locked (with their variable) and win; the env provider cannot be removed', async () => {
    await boot({ OPENAI_API_KEY: GW, OPENAI_BASE_URL: 'https://gw.example.org/v1' })
    const ai = await getAi()
    const openai = ai.aiProviders.find((p: { id: string }) => p.id === 'openai')
    expect(openai).toMatchObject({ type: 'other', url: 'https://gw.example.org/v1', key: { set: true }, locks: { key: 'OPENAI_API_KEY', baseUrl: 'OPENAI_BASE_URL', type: 'OPENAI_API_KEY' } })
    const v = await listVersion()
    const removed = await put({ 'ai.providers': (await entries()).filter((e: { id: string }) => e.id !== 'openai') }, { 'ai.providers': v })
    expect(removed.statusCode).toBe(409)
    // A key patch for an env key is refused too.
    expect((await put({ 'ai.providerKeys': { openai: 'x'.repeat(24) } })).json()).toMatchObject({ error: 'setting_locked', reason: 'env' })
    // Moving it in the list is ignored: env wins.
    const moved = (await entries()).map((e: { id: string }) => (e.id === 'openai' ? { ...e, baseUrl: 'https://elsewhere.example.org/v1' } : e))
    expect((await put({ 'ai.providers': moved }, { 'ai.providers': v })).statusCode).toBe(200)
    expect((await getAi()).aiProviders.find((p: { id: string }) => p.id === 'openai').url).toBe('https://gw.example.org/v1')
  })
})

describe('the provider list API', () => {
  it('adds two OpenAI-compatible providers, keys write-only; roles pick them; delete is refused while a role uses it', async () => {
    await boot()
    await seed172()
    const v = await listVersion()
    const list = [
      ...(await entries()),
      { id: 'local-llama', name: 'Local Llama', type: 'ollama', baseUrl: 'http://10.0.0.5:11434/v1', enabled: true },
      { id: 'gw-a', name: 'Gateway A', type: 'other', baseUrl: 'https://a.example.org/v1', enabled: true },
      { id: 'gw-b', name: 'Gateway B', type: 'other', baseUrl: 'https://b.example.org/v1', enabled: true },
    ]
    const res = await put(
      { 'ai.providers': list, 'ai.providerKeys': { 'gw-a': GW }, 'ai.embeddingModel': 'local-llama:bge-m3', 'ai.modelFast': 'gw-b:qwen3:8b' },
      { 'ai.providers': v },
    )
    expect(res.statusCode, res.body).toBe(200)
    const views = res.json().category.aiProviders
    expect(views.map((p: { id: string }) => p.id)).toEqual(['anthropic', 'custom', 'local-llama', 'gw-a', 'gw-b'])
    expect(views.find((p: { id: string }) => p.id === 'gw-a').key).toEqual({ set: true, hint: GW.slice(-4), unavailable: false })
    expect(views.find((p: { id: string }) => p.id === 'local-llama')).toMatchObject({ ready: true, roles: ['embed'] })
    expect(store.get('ai.embeddingModel')).toBe('local-llama:bge-m3')

    // Removing a provider a role uses: refused, nothing written.
    const v2 = await listVersion()
    const without = (id: string) => list.filter((e) => e.id !== id)
    const refused = await put({ 'ai.providers': without('local-llama') }, { 'ai.providers': v2 })
    expect(refused.statusCode).toBe(422)
    expect(refused.json()).toMatchObject({ error: 'invalid_settings', issues: [{ key: 'ai.providers', message: 'provider_in_use' }] })
    // A role naming an unknown provider: refused.
    expect((await put({ 'ai.modelDraft': 'nope:model' })).json()).toMatchObject({ issues: [{ key: 'ai.modelDraft', message: 'unknown_provider' }] })

    // Removing an unused provider takes its key with it (reported).
    const gone = await put({ 'ai.providers': without('gw-a') }, { 'ai.providers': v2 })
    expect(gone.statusCode, gone.body).toBe(200)
    expect(gone.json().clearedProviderKeys).toEqual(['gw-a'])
    expect(Object.keys(JSON.parse(store.get('ai.providerKeys')!))).toEqual(['anthropic', 'custom'])

    // A slot set in the same save as a role on it is fine (an API client from before 1.8.0).
    expect((await put({ 'ai.openaiBaseUrl': 'http://10.0.0.6:11434/v1', 'ai.modelDraft': 'openai:qwen3:8b' }, { 'ai.openaiBaseUrl': 0 })).statusCode).toBe(200)
  })

  it("a provider a project's own deep model names is not removed, switched off or left without its key (1.91.0 review M2, L2)", async () => {
    await boot()
    await seed172()
    const v = await listVersion()
    const list = [
      ...(await entries()),
      { id: 'onprem', name: 'On-prem', type: 'ollama', baseUrl: 'http://10.0.0.5:11434/v1', enabled: true },
      // A type that needs its key: without it the provider is not usable.
      { id: 'gw-a', name: 'Gateway A', type: 'openrouter', baseUrl: 'https://a.example.org/v1', enabled: true },
    ]
    expect((await put({ 'ai.providers': list, 'ai.providerKeys': { 'gw-a': GW } }, { 'ai.providers': v })).statusCode).toBe(200)
    const db = await testDb()
    const [p] = await db.insert(projects).values({ name: 'P', aiModelDeep: 'onprem:big-model' }).returning()
    await db.insert(projects).values({ name: 'Q', aiModelDeep: 'gw-a:big-model' })
    const without = (id: string) => list.filter((e) => e.id !== id)
    const inUse = { error: 'invalid_settings', issues: [{ key: 'ai.providers', message: 'provider_in_use_by_project' }] }
    // Removed, switched off, or its key removed: refused, nothing written.
    let v2 = await listVersion()
    expect((await put({ 'ai.providers': without('onprem') }, { 'ai.providers': v2 })).json()).toMatchObject(inUse)
    const off = list.map((e) => (e.id === 'onprem' ? { ...e, enabled: false } : e))
    expect((await put({ 'ai.providers': off }, { 'ai.providers': v2 })).json()).toMatchObject(inUse)
    expect((await put({ 'ai.providerKeys': { 'gw-a': null } })).json()).toMatchObject(inUse)
    expect(JSON.parse(store.get('ai.providerKeys')!)['gw-a']).toBe(GW)
    expect(await listVersion()).toBe(v2)
    // Moved to another type or URL (a new key in the same save keeps it usable): refused too (re-review R1).
    const movedUrl = list.map((e) => (e.id === 'gw-a' ? { ...e, baseUrl: 'https://elsewhere.example.org/v1' } : e))
    expect((await put({ 'ai.providers': movedUrl, 'ai.providerKeys': { 'gw-a': GW } }, { 'ai.providers': v2 })).json()).toMatchObject(inUse)
    const movedType = list.map((e) => (e.id === 'onprem' ? { ...e, type: 'openrouter', baseUrl: 'https://openrouter.example.org/api/v1' } : e))
    expect((await put({ 'ai.providers': movedType, 'ai.providerKeys': { onprem: GW } }, { 'ai.providers': v2 })).json()).toMatchObject(inUse)
    expect(await listVersion()).toBe(v2)
    // Renaming it is fine; so is removing it once the project no longer names it.
    expect((await put({ 'ai.providers': list.map((e) => (e.id === 'onprem' ? { ...e, name: 'On-prem GPU' } : e)) }, { 'ai.providers': v2 })).statusCode).toBe(200)
    await db.update(projects).set({ aiModelDeep: null }).where(eq(projects.id, p!.id))
    v2 = await listVersion()
    const gone = await put({ 'ai.providers': without('onprem') }, { 'ai.providers': v2 })
    expect(gone.statusCode, gone.body).toBe(200)
  })

  it("a save of the pre-1.8.0 slot settings alone keeps a provider a project's deep model names (re-review R2)", async () => {
    await boot()
    await seed172()
    const db = await testDb()
    const [p] = await db.insert(projects).values({ name: 'P', aiModelDeep: 'custom:~anthropic/claude-sonnet-latest' }).returning()
    const inUse = { error: 'invalid_settings', issues: [{ key: 'ai.providers', message: 'provider_in_use_by_project' }] }
    expect((await put({ 'ai.customApiKey': null })).json()).toMatchObject(inUse)
    expect(store.get('ai.customApiKey')).toBe(OR)
    // Another slot's key, or once the project no longer names it: saved.
    await db.update(projects).set({ aiModelDeep: null }).where(eq(projects.id, p!.id))
    const res = await put({ 'ai.customApiKey': null })
    expect(res.statusCode, res.body).toBe(200)
  })

  it('a provider save checks the projects again in its own transaction, under the lock a project save takes (re-review R4)', async () => {
    await boot()
    await seed172()
    const db = await testDb()
    // A project that named the provider after the first check: the write's own check refuses, nothing is written.
    await db.insert(projects).values({ name: 'P', aiModelDeep: 'custom:some-model' })
    const before = store.info('ai.customApiKey').version
    await expect(store.apply([{ key: 'ai.customApiKey', value: null }], system, { inTx: providerOverridesInTx(['custom']) })).rejects.toMatchObject({ statusCode: 422 })
    expect(store.info('ai.customApiKey').version).toBe(before)
    expect(store.get('ai.customApiKey')).toBe(OR)
    expect(providerOverridesInTx([])).toBeUndefined()
  })

  it('a new type or URL drops the saved key unless a new one comes in the same save (8.6); keys need a recent sign-in', async () => {
    await boot()
    await seed172()
    const v = await listVersion()
    const moved = (await entries()).map((e: { id: string }) => (e.id === 'custom' ? { ...e, type: 'other', baseUrl: 'https://gw.example.org/v1' } : e))
    const res = await put({ 'ai.providers': moved }, { 'ai.providers': v })
    expect(res.json().clearedProviderKeys).toEqual(['custom'])
    expect(JSON.parse(store.get('ai.providerKeys')!)).toEqual({ anthropic: ANT })

    // With a stale sign-in a key change is refused (re-auth), but renaming is not.
    await app!.close()
    await boot({}, 3600)
    const v2 = await listVersion()
    expect((await put({ 'ai.providerKeys': { custom: GW } })).json()).toMatchObject({ error: 'reauth_required' })
    const renamed = (await entries()).map((e: { id: string; name: string }) => ({ ...e, name: `${e.name}!` }))
    expect((await put({ 'ai.providers': renamed }, { 'ai.providers': v2 })).statusCode).toBe(200)
    // A stale version is a conflict.
    expect((await put({ 'ai.providers': renamed }, { 'ai.providers': v2 })).json()).toMatchObject({ error: 'version_conflict' })
  })

  it('a disabled provider leaves its roles without a model; enabling it brings them back (live apply)', async () => {
    await boot()
    await seed172()
    const base = loadConfig({ DATABASE_URL: 'postgres://x', S3_ACCESS_KEY: 'k', S3_SECRET_KEY: 's' } as NodeJS.ProcessEnv)
    const off = (await entries()).map((e: { id: string }) => (e.id === 'custom' ? { ...e, enabled: false } : e))
    await put({ 'ai.providers': off }, { 'ai.providers': await listVersion() })
    const warns: string[] = []
    expect(buildModels(resolveConfig(base, store), (w) => warns.push(w)).ids.draft).toBeNull()
    expect(warns.join()).toContain('"custom" is not usable (disabled)')
    const on = (await entries()).map((e: { id: string }) => ({ ...e, enabled: true }))
    await put({ 'ai.providers': on }, { 'ai.providers': await listVersion() })
    expect(buildModels(resolveConfig(base, store), () => {}).ids.draft).toBe('custom:~anthropic/claude-sonnet-latest')
  })
})

describe('the model list (full, cached, searchable by the portal)', () => {
  it('returns every model of an OpenRouter-sized catalog with names and context, cached until refreshed', async () => {
    let calls = 0
    const ids = Array.from({ length: 620 }, (_, i) => `vendor-${i % 20}/model-${i}`).concat(['~anthropic/claude-sonnet-latest', 'anthropic/claude-sonnet-5-5'])
    const server = createServer((req, res) => {
      calls++
      if (req.headers.authorization !== `Bearer ${GW}`) return void res.writeHead(401).end()
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: ids.map((id, i) => ({ id, name: `Model ${i}`, description: 'x'.repeat(2000), context_length: 200_000 })) }))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`
    try {
      await boot()
      await store.set('ai.providers', [{ id: 'gw', name: 'Gateway', type: 'other', baseUrl: url, enabled: true }], system)
      await store.set('ai.providerKeys', JSON.stringify({ gw: GW }), system)
      const get = (q = '') => app!.inject({ url: `/admin/settings/ai/models?provider=gw${q}`, headers: auth() })
      const first = (await get()).json()
      expect(first).toMatchObject({ provider: 'gw', cached: false, truncated: false })
      expect(first.models).toHaveLength(ids.length)
      expect(first.models).toContainEqual({ id: '~anthropic/claude-sonnet-latest', name: 'Model 620', contextLength: 200_000 })
      expect(typeof first.fetchedAt).toBe('string')
      expect((await get()).json()).toMatchObject({ cached: true, fetchedAt: first.fetchedAt })
      expect(calls).toBe(1)
      expect((await get('&refresh=1')).json().cached).toBe(false)
      expect(calls).toBe(2)
      // A new key is another list: fetched again.
      await store.set('ai.providerKeys', JSON.stringify({ gw: 'z'.repeat(24) }), system)
      expect((await get()).json()).toMatchObject({ code: 'auth_rejected', models: [] })
      expect((await app!.inject({ url: '/admin/settings/ai/models?provider=nope', headers: auth() })).statusCode).toBe(404)
    } finally {
      await new Promise<void>((r) => server.close(() => r()))
    }
  })

  it('goes through the SSRF guard', async () => {
    store = await SettingsStore.open({ db: await testDb(), env: {}, masterKey: KEY, log: quiet(), channel: `settings_test_${randomUUID().slice(0, 8)}` })
    const deps = await testDeps()
    app = await buildApp({ ...deps, jobs: new InlineJobQueue(), config: { ...deps.config, bootstrapAdmins: ['boss'] }, settings: store, outbound: {} })
    token = await signToken({ sub: 'sub-boss', preferred_username: 'boss', name: 'boss', email: 'boss@example.org', groups: [], auth_time: Math.floor(Date.now() / 1000) - 30 })
    await app.inject({ url: '/me', headers: auth() })
    await store.set('ai.providers', [{ id: 'meta', name: 'Metadata', type: 'ollama', baseUrl: 'http://169.254.169.254/v1', enabled: true }], system)
    expect((await app.inject({ url: '/admin/settings/ai/models?provider=meta', headers: auth() })).json()).toMatchObject({ code: 'blocked_address', models: [] })
  })
})

describe('provider tests and billing per provider', () => {
  it('tests a provider of the draft list by id; a draft server only returns booleans', async () => {
    await boot()
    const res = await app!.inject({
      method: 'POST',
      url: '/admin/settings/ai/test',
      headers: auth(),
      payload: { provider: 'new-one', values: { 'ai.providers': [{ id: 'new-one', name: 'New', type: 'ollama', baseUrl: 'http://169.254.169.254/v1', enabled: true }] } },
    })
    expect(res.json()).toMatchObject({ ok: false, checks: [{ id: 'models', code: 'blocked_address' }] })
    expect((await app!.inject({ method: 'POST', url: '/admin/settings/ai/test', headers: auth(), payload: { provider: 'missing' } })).json()).toMatchObject({ checks: [{ code: 'unknown_provider' }] })
  })

  it('the AI cost log records the provider id; a self-hosted provider costs 0', async () => {
    const deps = await testDeps()
    const gw = new AiGateway({
      db: deps.db,
      bus: deps.bus,
      config: deps.config,
      models: mockModels({ embed: embeddingModel('bge-m3'), ids: { draft: null, fast: null, embed: 'local-llama:bge-m3' }, free: { embed: true }, embedDimensions: false }),
    })
    await gw.embed({ projectId: null, texts: ['a'] })
    const [row] = await deps.db.select().from(aiCalls)
    expect(row).toMatchObject({ provider: 'local-llama', model: 'bge-m3', ok: true, costUsd: '0.000000' })
  })
})

describe('HR AI notices a draft model change on an AI settings save (1.74.0, security review M1)', () => {
  it('writes an ai_settings row with the administrator as actor and tells the HR admins, only while HR AI is on', async () => {
    await boot()
    const db = await testDb()
    const [boss] = await db.select().from(people).where(eq(people.username, 'boss'))
    await db.insert(departmentSettings).values({ id: 1, hrAi: true, hrAiModel: 'self_hosted', hrAiDraft: 'none' }).onConflictDoUpdate({ target: departmentSettings.id, set: { hrAi: true, hrAiDraft: 'none' } })
    await db.insert(hrGrants).values({ personId: boss!.id, grant: 'hr_admin', grantedBy: boss!.id })
    vi.spyOn(app!.deps.ai, 'endpoint').mockReturnValue({ provider: 'gw', type: 'vllm', url: 'https://api.together.xyz/v1', selfHostedType: true, modelId: 'gw:Qwen/Qwen3-32B' })
    const res = await put({ 'ai.modelFast': 'anthropic:claude-haiku-5-5' })
    expect(res.statusCode, res.body).toBe(200)
    const rows = await db.select().from(hrAudit).where(eq(hrAudit.action, 'ai_settings'))
    expect(rows).toEqual([expect.objectContaining({ actorId: boss!.id, reason: 'draft model changed while HR AI is on', after: { draft: expect.objectContaining({ host: 'api.together.xyz', problem: 'public_host' }) } })])
    const told = await db.select().from(notifications).where(eq(notifications.personId, boss!.id))
    expect(told.map((n) => n.title)).toContain('โมเดลร่างของ AI ด้านบุคลากรเปลี่ยน')
    // The same model again: nothing new.
    expect((await put({ 'ai.modelFast': 'anthropic:claude-haiku-5-5' })).statusCode).toBe(200)
    expect(await db.select().from(hrAudit).where(eq(hrAudit.action, 'ai_settings'))).toHaveLength(1)
  })
})
