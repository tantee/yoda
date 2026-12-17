import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadConfig } from '../src/config.js'
import { AiGateway } from '../src/ai/gateway.js'
import { buildModels, deepOrDraft, type ModelSet } from '../src/ai/models.js'
import { aiCalls, aiFailures, projects, settingsAudit } from '../src/db/schema.js'
import { masterKey } from '../src/settings/crypto.js'
import { SettingsStore } from '../src/settings/store.js'
import { failingModel, textModel } from './ai-mocks.js'
import { mockModels, resetDb, testDb, testDeps } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

/**
 * The deep role (1.91.0): heavy one-shot generation on the strongest model. Unset, it is the draft model; set, its
 * calls are logged as `deep` at its own model's prices; a project may have its own deep model (admins only).
 */

let projectId: string

async function gateway(models: ModelSet) {
  const deps = await testDeps()
  return new AiGateway({ db: deps.db, bus: deps.bus, models, config: deps.config }, () => {})
}
const deepCall = (g: AiGateway, pid: string | null = projectId) => g.generateText({ job: 'deep', projectId: pid, system: 's', prompt: 'p', feature: 'workspace-document' })

describe('the deep role in the gateway', () => {
  beforeEach(async () => {
    const db = await testDb()
    await resetDb(db)
    const [p] = await db.insert(projects).values({ name: 'P' }).returning()
    projectId = p!.id
  })

  it('unset: runs on the draft model, logged as deep at the draft model price', async () => {
    const db = await testDb()
    const draft = textModel('claude-opus-5-5', 'srs intro')
    const g = await gateway(mockModels({ draft }))
    expect(g.available('deep')).toBe(true)
    expect(g.modelId('deep')).toBe('anthropic:claude-opus-5-5')
    expect(await deepCall(g)).toEqual({ text: 'srs intro', model: 'claude-opus-5-5' })
    expect(draft.doStreamCalls).toHaveLength(1)
    const [row] = await db.select().from(aiCalls)
    expect(row).toMatchObject({ job: 'deep', model: 'claude-opus-5-5', feature: 'workspace-document', inputTokens: 1000, outputTokens: 500 })
    // Opus: 1000 × $4 + 500 × $20 per million.
    expect(Number(row!.costUsd)).toBeCloseTo(0.014, 6)
  })

  it('set: its own model and its own prices; the draft model is not called', async () => {
    const db = await testDb()
    const draft = textModel('claude-opus-5-5', 'draft')
    const deep = textModel('claude-sonnet-5-5', 'deep')
    const g = await gateway(mockModels({ draft, deep, ids: { draft: 'anthropic:claude-opus-5-5', fast: null, deep: 'anthropic:claude-sonnet-5-5', embed: null } }))
    expect((await deepCall(g)).model).toBe('claude-sonnet-5-5')
    expect(draft.doStreamCalls).toHaveLength(0)
    const [row] = await db.select().from(aiCalls)
    expect(row).toMatchObject({ job: 'deep', provider: 'anthropic', model: 'claude-sonnet-5-5' })
    // Sonnet: 1000 × $2 + 500 × $10 per million.
    expect(Number(row!.costUsd)).toBeCloseTo(0.007, 6)
  })

  it('an unpriced deep model is refused on a budgeted project and warned about at start', async () => {
    const db = await testDb()
    await db.update(projects).set({ aiBudgetUsd: '10.00' }).where(eq(projects.id, projectId))
    const deps = await testDeps()
    const warns: string[] = []
    const models = mockModels({ deep: textModel('mystery-deep', 'x'), ids: { draft: 'anthropic:claude-opus-5-5', fast: null, deep: 'openai:mystery-deep', embed: null } })
    const g = new AiGateway({ db: deps.db, bus: deps.bus, models, config: deps.config }, (w) => warns.push(w))
    expect(warns.join()).toContain('openai:mystery-deep')
    await expect(deepCall(g)).rejects.toMatchObject({ name: 'AiRefused', reason: 'unpriced_model' })
    // The failure log names the role and the deep model.
    const [f] = await db.select().from(aiFailures)
    expect(f).toMatchObject({ job: 'deep', model: 'mystery-deep', errorClass: 'unpriced_model' })
  })

  it("a project's own deep model is used for that project only, at its prices; an unusable one falls back", async () => {
    const db = await testDb()
    const [other] = await db.insert(projects).values({ name: 'Other' }).returning()
    const [broken] = await db.insert(projects).values({ name: 'Broken', aiModelDeep: 'nope:some-model' }).returning()
    await db.update(projects).set({ aiModelDeep: 'anthropic:claude-haiku-5-5' }).where(eq(projects.id, projectId))
    const draft = textModel('claude-opus-5-5', 'department')
    const haiku = textModel('claude-haiku-5-5', 'project')
    const base = mockModels({ draft })
    const asked: string[] = []
    base.withDeep = (spec) => {
      asked.push(spec)
      if (!spec.startsWith('anthropic:')) return null
      const d = deepOrDraft(base)
      return { ...d, deep: haiku, deepFallback: false, ids: { ...d.ids, deep: spec } }
    }
    const g = await gateway(base)
    expect((await deepCall(g)).text).toBe('project')
    expect((await deepCall(g, other!.id)).text).toBe('department')
    expect((await deepCall(g, broken!.id)).text).toBe('department')
    // A department (project-less) call never reads a project's model; nor does another job.
    expect((await deepCall(g, null)).text).toBe('department')
    expect((await g.generateText({ job: 'draft', projectId, system: 's', prompt: 'p' })).text).toBe('department')
    expect(asked).toEqual(['anthropic:claude-haiku-5-5', 'nope:some-model'])
    const rows = await db.select().from(aiCalls).where(eq(aiCalls.projectId, projectId))
    const own = rows.find((r) => r.model === 'claude-haiku-5-5')!
    expect(own).toMatchObject({ job: 'deep' })
    // Haiku: 1000 × $0.10 + 500 × $0.50 per million.
    expect(Number(own.costUsd)).toBeCloseTo(0.00035, 6)
  })

  it("a failure on a project's own deep model is logged with that model", async () => {
    const db = await testDb()
    await db.update(projects).set({ aiModelDeep: 'anthropic:claude-haiku-5-5' }).where(eq(projects.id, projectId))
    const base = mockModels()
    base.withDeep = (spec) => {
      const d = deepOrDraft(base)
      return { ...d, deep: failingModel('claude-haiku-5-5', 'boom'), ids: { ...d.ids, deep: spec } }
    }
    const g = await gateway(base)
    await expect(deepCall(g)).rejects.toMatchObject({ reason: 'provider_error' })
    const [f] = await db.select().from(aiFailures)
    expect(f).toMatchObject({ job: 'deep', model: 'claude-haiku-5-5' })
  })

  it("the loop budget check estimates on the project's own deep model", async () => {
    const db = await testDb()
    await db.update(projects).set({ aiBudgetUsd: '0.05', aiModelDeep: 'anthropic:claude-haiku-5-5' }).where(eq(projects.id, projectId))
    const base = mockModels()
    base.withDeep = (spec) => {
      const d = deepOrDraft(base)
      return { ...d, deep: textModel('claude-haiku-5-5', 'x'), ids: { ...d.ids, deep: spec } }
    }
    const g = await gateway(base)
    // 100k tokens: about $0.95 on Opus (over the budget), about $0.014 on Haiku (covered).
    expect((await g.coversLoop({ projectId }, 'deep', 100_000)).covered).toBe(true)
    expect((await g.coversLoop({ projectId }, 'draft', 100_000)).covered).toBe(false)
  })
})

describe('buildModels: the deep role', () => {
  const base = () => ({ ...loadConfig({ DATABASE_URL: 'postgres://x', S3_ACCESS_KEY: 'k', S3_SECRET_KEY: 's' } as NodeJS.ProcessEnv), anthropicApiKey: 'sk-ant-placeholder' })

  it('unset: the draft model, flagged as a fallback', () => {
    const m = buildModels(base(), () => {})
    expect(m.ids.deep).toBe('anthropic:claude-opus-5-5')
    expect(m.deep).toBe(m.draft)
    expect(m.deepFallback).toBe(true)
    expect(m.endpoints?.deep).toEqual(m.endpoints?.draft)
  })

  it('set: its own model and endpoint; a project spec gives a set with only deep replaced', () => {
    const m = buildModels({ ...base(), aiModelDeep: 'anthropic:claude-sonnet-5-5' }, () => {})
    expect(m.ids).toMatchObject({ draft: 'anthropic:claude-opus-5-5', deep: 'anthropic:claude-sonnet-5-5' })
    expect(m.deepFallback).toBe(false)
    expect(m.deep).not.toBe(m.draft)
    expect(m.reasoningKinds?.deep).toBe('anthropic')
    const p = m.withDeep!('anthropic:claude-haiku-5-5')!
    expect(p.ids).toMatchObject({ draft: 'anthropic:claude-opus-5-5', fast: m.ids.fast, deep: 'anthropic:claude-haiku-5-5' })
    expect(p.draft).toBe(m.draft)
    expect(p.free?.deep).toBe(false)
    // Memoized, and the department's own spec is the set itself.
    expect(m.withDeep!('anthropic:claude-haiku-5-5')).toBe(p)
    expect(m.withDeep!('anthropic:claude-sonnet-5-5')).toBe(m)
    // An unknown or unusable provider: null (the caller keeps the department's deep model).
    expect(m.withDeep!('nope:model')).toBeNull()
  })

  it('a deep model on an unusable provider falls back to draft with a warning', () => {
    const warns: string[] = []
    const m = buildModels({ ...base(), aiModelDeep: 'custom:big-model' }, (w) => warns.push(w))
    expect(m.ids.deep).toBe('anthropic:claude-opus-5-5')
    expect(m.deepFallback).toBe(true)
    expect(warns.some((w) => w.includes('"custom"'))).toBe(true)
  })
})

describe("a project's deep model (API)", () => {
  let app: FastifyInstance
  let admin: Who
  let pm: Who
  const call = (who: Who, method: 'GET' | 'PATCH' | 'PUT' | 'POST', url: string, payload?: unknown) => app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

  beforeEach(async () => {
    const db = await testDb()
    await resetDb(db)
    // A settings store, so the change is audited as on a real install.
    const settings = await SettingsStore.open({ db, env: {}, masterKey: { status: 'ok', key: masterKey(Buffer.alloc(32, 0x5a)) }, log: { warn: vi.fn(), info: vi.fn() }, channel: `settings_test_${randomUUID().slice(0, 8)}` })
    app = await makeApp({ settings })
    admin = await login(app, 'boss')
    pm = await login(app, 'somchai', { staff: true })
  })
  afterEach(async () => {
    await app.close()
  })

  it('admins only, like the AI budget; a known provider; audited; null clears it', async () => {
    const p = (await call(admin, 'POST', '/projects', { name: 'ระบบนัด' })).json() as { id: string }
    await call(admin, 'PUT', `/projects/${p.id}/members/${pm.id}`, { roles: ['PM'] })
    expect((await call(admin, 'GET', `/projects/${p.id}`)).json().aiModelDeep).toBeNull()
    expect((await call(pm, 'PATCH', `/projects/${p.id}`, { aiModelDeep: 'anthropic:claude-opus-5-5' })).statusCode).toBe(403)
    expect((await call(admin, 'PATCH', `/projects/${p.id}`, { aiModelDeep: 'claude-opus-5-5' })).statusCode).toBe(400)
    const unknown = await call(admin, 'PATCH', `/projects/${p.id}`, { aiModelDeep: 'nope:claude-opus-5-5' })
    expect(unknown.statusCode).toBe(422)
    expect(unknown.json()).toMatchObject({ reason: 'unknown_provider' })
    const set = await call(admin, 'PATCH', `/projects/${p.id}`, { aiModelDeep: 'anthropic:claude-opus-5-5' })
    expect(set.statusCode).toBe(200)
    expect(set.json().aiModelDeep).toBe('anthropic:claude-opus-5-5')
    expect((await call(pm, 'GET', `/projects/${p.id}`)).json().aiModelDeep).toBe('anthropic:claude-opus-5-5')
    expect((await call(admin, 'PATCH', `/projects/${p.id}`, { aiModelDeep: null })).json().aiModelDeep).toBeNull()
    const audit = await (await testDb()).select().from(settingsAudit).where(eq(settingsAudit.action, 'project.ai_model_deep'))
    expect(audit.map((a) => a.newValue)).toEqual([
      { from: null, to: 'anthropic:claude-opus-5-5' },
      { from: 'anthropic:claude-opus-5-5', to: null },
    ])
  })

  it("the project's AI usage has a line per model role", async () => {
    const db = await testDb()
    const p = (await call(admin, 'POST', '/projects', { name: 'ระบบนัด' })).json() as { id: string }
    await db.insert(aiCalls).values([
      { projectId: p.id, job: 'deep', provider: 'anthropic', model: 'claude-opus-5-5', inputTokens: 1000, outputTokens: 500, costUsd: '0.014000', ok: true },
      { projectId: p.id, job: 'deep', provider: 'anthropic', model: 'claude-opus-5-5', inputTokens: 1000, outputTokens: 500, costUsd: '0.014000', ok: true },
      { projectId: p.id, job: 'fast', provider: 'anthropic', model: 'claude-haiku-5-5', inputTokens: 1000, outputTokens: 500, costUsd: '0.000350', ok: true },
    ])
    const u = (await call(admin, 'GET', `/projects/${p.id}/ai-usage`)).json()
    expect(u.jobs).toEqual([
      { job: 'fast', calls: 1, costUsd: 0.00035 },
      { job: 'deep', calls: 2, costUsd: 0.028 },
    ])
  })
})
