import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadConfig } from '../src/config.js'
import { AiGateway } from '../src/ai/gateway.js'
import { buildModels, deepOrDraft, type ModelSet } from '../src/ai/models.js'
import { StepAgentSettings, StepAgentSettingsInput } from '@yoda/shared'
import { readFileSync } from 'node:fs'
import { decideStep, noToolsFor } from '../src/ai/steps.js'
import { aiCalls, aiFailures, departmentSettings, projects, settingsAudit } from '../src/db/schema.js'
import { masterKey } from '../src/settings/crypto.js'
import { SettingsStore } from '../src/settings/store.js'
import { lockProviderOverrides } from '../src/routes/admin-settings.js'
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

  it("a project's own deep model is used for that project only, at its prices; an unusable one fails, never another provider", async () => {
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
    // Its provider removed, switched off or not set up: the call fails clearly, logged with the project's model;
    // the department's model is not called (security review M2).
    const calledBefore = draft.doStreamCalls.length
    await expect(deepCall(g, broken!.id)).rejects.toMatchObject({ name: 'AiFailed', reason: 'not_configured' })
    expect(draft.doStreamCalls).toHaveLength(calledBefore)
    const [f] = await db.select().from(aiFailures).where(eq(aiFailures.projectId, broken!.id))
    expect(f).toMatchObject({ job: 'deep', model: 'some-model', errorClass: 'not_configured' })
    expect(f!.message).toContain('nope:some-model')
    expect(await g.modelIdFor('deep', broken!.id)).toBeNull()
    expect(await g.coversLoop({ projectId: broken!.id }, 'deep', 100_000)).toMatchObject({ covered: true })
    // A department (project-less) call never reads a project's model; nor does another job.
    expect((await deepCall(g, null)).text).toBe('department')
    expect((await g.generateText({ job: 'draft', projectId, system: 's', prompt: 'p' })).text).toBe('department')
    expect([...new Set(asked)]).toEqual(['anthropic:claude-haiku-5-5', 'nope:some-model'])
    const rows = await db.select().from(aiCalls).where(eq(aiCalls.projectId, projectId))
    const own = rows.find((r) => r.model === 'claude-haiku-5-5')!
    expect(own).toMatchObject({ job: 'deep' })
    // Haiku: 1000 × $0.10 + 500 × $0.50 per million.
    expect(Number(own.costUsd)).toBeCloseTo(0.00035, 6)
  })

  it("the step loop's no-tools memory is keyed on the model a project actually uses (security review M1)", async () => {
    const db = await testDb()
    const [other] = await db.insert(projects).values({ name: 'Other' }).returning()
    await db.update(projects).set({ aiModelDeep: 'anthropic:claude-haiku-5-5' }).where(eq(projects.id, projectId))
    const base = mockModels()
    base.withDeep = (spec) => {
      const d = deepOrDraft(base)
      return { ...d, deep: textModel('claude-haiku-5-5', 'x'), ids: { ...d.ids, deep: spec } }
    }
    const g = await gateway(base)
    const deps = { db, ai: g }
    expect(await g.modelIdFor('deep', projectId)).toBe('anthropic:claude-haiku-5-5')
    expect(await g.modelIdFor('deep', other!.id)).toBe('anthropic:claude-opus-5-5')
    expect(await g.modelIdFor('draft', projectId)).toBe('anthropic:claude-opus-5-5')
    const remember = async (model: string) => {
      const stepAgent = { ...StepAgentSettings.parse({}), noTools: { model, at: new Date().toISOString() } }
      await db.insert(departmentSettings).values({ id: 1, stepAgent }).onConflictDoUpdate({ target: departmentSettings.id, set: { stepAgent } })
    }
    // The project's own model cannot call tools: that project takes the one-call path, the others keep the loop.
    await remember('anthropic:claude-haiku-5-5')
    expect(await decideStep(deps, 'draft', projectId, { projectId }, 'deep')).toMatchObject({ kind: 'fallback', reason: 'no_tools' })
    expect((await decideStep(deps, 'draft', other!.id, { projectId: other!.id }, 'deep')).kind).toBe('loop')
    expect((await decideStep(deps, 'draft', projectId, { projectId }, 'draft')).kind).toBe('loop')
    // The department's model cannot: the project on its own model keeps the loop.
    await remember('anthropic:claude-opus-5-5')
    expect((await decideStep(deps, 'draft', projectId, { projectId }, 'deep')).kind).toBe('loop')
    expect(await decideStep(deps, 'draft', other!.id, { projectId: other!.id }, 'deep')).toMatchObject({ kind: 'fallback', reason: 'no_tools' })
  })

  it('the no-tools memory keeps every model it found, and records the model the failed call ran on (re-review R3)', async () => {
    const db = await testDb()
    const [other] = await db.insert(projects).values({ name: 'Other' }).returning()
    await db.update(projects).set({ aiModelDeep: 'anthropic:claude-haiku-5-5' }).where(eq(projects.id, projectId))
    const base = mockModels()
    base.withDeep = (spec) => {
      const d = deepOrDraft(base)
      return { ...d, deep: failingModel('claude-haiku-5-5', 'This model does not support tool use'), ids: { ...d.ids, deep: spec } }
    }
    const g = await gateway(base)
    // The failure carries the model it ran on, even if the project's model changes afterwards.
    const err = await deepCall(g).catch((e: unknown) => e)
    expect(err).toMatchObject({ name: 'AiFailed', modelSpec: 'anthropic:claude-haiku-5-5' })
    await db.update(projects).set({ aiModelDeep: null }).where(eq(projects.id, projectId))
    expect((err as { modelSpec: string }).modelSpec).toBe('anthropic:claude-haiku-5-5')
    await db.update(projects).set({ aiModelDeep: 'anthropic:claude-haiku-5-5' }).where(eq(projects.id, projectId))
    // Both models remembered: neither entry pushes the other out.
    const at = new Date().toISOString()
    const stepAgent = {
      ...StepAgentSettings.parse({}),
      noTools: { model: 'anthropic:claude-haiku-5-5', at },
      noToolsModels: { 'anthropic:claude-opus-5-5': at, 'anthropic:claude-haiku-5-5': at },
    }
    await db.insert(departmentSettings).values({ id: 1, stepAgent }).onConflictDoUpdate({ target: departmentSettings.id, set: { stepAgent } })
    const deps = { db, ai: g }
    expect(await decideStep(deps, 'draft', projectId, { projectId }, 'deep')).toMatchObject({ kind: 'fallback', reason: 'no_tools' })
    expect(await decideStep(deps, 'draft', other!.id, { projectId: other!.id }, 'deep')).toMatchObject({ kind: 'fallback', reason: 'no_tools' })
    expect(noToolsFor(StepAgentSettings.parse(stepAgent), 'anthropic:claude-sonnet-5-5')).toBe(false)
    // Saving the step settings again clears every entry.
    expect(StepAgentSettingsInput.safeParse(stepAgent).data).not.toHaveProperty('noToolsModels')
  })

  it('a deep step on an unusable project model fails once, before the loop (re-review R5)', async () => {
    const db = await testDb()
    await db.update(projects).set({ aiModelDeep: 'nope:some-model' }).where(eq(projects.id, projectId))
    const draft = textModel('claude-opus-5-5', 'department')
    const base = mockModels({ draft })
    base.withDeep = () => null
    const g = await gateway(base)
    const deps = { db, ai: g }
    await expect(decideStep(deps, 'draft', projectId, { projectId }, 'deep')).rejects.toMatchObject({ name: 'AiFailed', reason: 'not_configured' })
    expect(draft.doStreamCalls).toHaveLength(0)
    const rows = await db.select().from(aiFailures)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ job: 'deep', model: 'some-model', errorClass: 'not_configured', feature: 'draft' })
    // Other jobs of the project, and a usable model, decide as before.
    expect((await decideStep(deps, 'draft', projectId, { projectId }, 'draft')).kind).toBe('loop')
  })

  it('answers outside a call read the configured models, not a project model of a call in progress (security review L4)', async () => {
    const db = await testDb()
    await db.update(projects).set({ aiModelDeep: 'anthropic:claude-haiku-5-5' }).where(eq(projects.id, projectId))
    const base = mockModels()
    let seen: string | null | undefined
    let later: Promise<void> | undefined
    const haiku = textModel('claude-haiku-5-5', 'x')
    const inner = haiku.doStream.bind(haiku)
    haiku.doStream = async (o) => {
      // Work started inside the call (a timer here) outlives it with the call's async context.
      later = new Promise((r) => setTimeout(() => { seen = g.modelId('deep'); r() }, 0))
      return inner(o)
    }
    base.withDeep = (spec) => {
      const d = deepOrDraft(base)
      return { ...d, deep: haiku, ids: { ...d.ids, deep: spec } }
    }
    const g = await gateway(base)
    await deepCall(g)
    await later
    expect(seen).toBe('anthropic:claude-opus-5-5')
  })

  it('projects whose own deep model has no price are listed for the start warning (security review L1)', async () => {
    const db = await testDb()
    await db.update(projects).set({ aiModelDeep: 'openai:mystery-deep' }).where(eq(projects.id, projectId))
    await db.insert(projects).values([{ name: 'Priced', aiModelDeep: 'anthropic:claude-haiku-5-5' }, { name: 'Twin', aiModelDeep: 'openai:mystery-deep' }])
    const base = mockModels()
    base.withDeep = (spec) => {
      const d = deepOrDraft(base)
      return { ...d, deep: textModel(spec.split(':')[1]!, 'x'), ids: { ...d.ids, deep: spec }, free: { ...d.free, deep: false } }
    }
    const g = await gateway(base)
    expect(await g.unpricedProjectModels()).toEqual(['openai:mystery-deep'])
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
    // An unknown or unusable provider: null (the gateway fails the call: security review M2).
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
  let member: Who
  const call = (who: Who, method: 'GET' | 'PATCH' | 'PUT' | 'POST', url: string, payload?: unknown) => app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

  beforeEach(async () => {
    const db = await testDb()
    await resetDb(db)
    // A settings store, so the change is audited as on a real install.
    const settings = await SettingsStore.open({ db, env: {}, masterKey: { status: 'ok', key: masterKey(Buffer.alloc(32, 0x5a)) }, log: { warn: vi.fn(), info: vi.fn() }, channel: `settings_test_${randomUUID().slice(0, 8)}` })
    // Placeholder key: Anthropic usable; `gw-off` listed but switched off; `onprem` self-hosted (no price needed).
    const config = {
      ...(await testDeps()).config,
      anthropicApiKey: 'sk-ant-placeholder',
      aiProviders: [
        { id: 'anthropic', name: 'Anthropic', type: 'anthropic' as const, baseUrl: 'https://api.anthropic.com/v1', enabled: true, reasoning: 'off' as const },
        { id: 'gw-off', name: 'Gateway', type: 'other' as const, baseUrl: 'https://gw.example.org/v1', enabled: false, reasoning: 'off' as const },
        { id: 'onprem', name: 'On-prem', type: 'ollama' as const, baseUrl: 'http://10.0.0.5:11434/v1', enabled: true, reasoning: 'off' as const },
      ],
      aiProviderKeys: JSON.stringify({ anthropic: 'sk-ant-placeholder', 'gw-off': 'gw-placeholder-key' }),
    }
    app = await makeApp({ settings, config })
    admin = await login(app, 'boss')
    pm = await login(app, 'somchai', { staff: true })
    member = await login(app, 'malee', { staff: true })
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

  it('a provider switched off is refused; an unpriced cloud model is saved with a warning, a self-hosted one without (review M2, L1)', async () => {
    const p = (await call(admin, 'POST', '/projects', { name: 'ระบบนัด' })).json() as { id: string }
    const off = await call(admin, 'PATCH', `/projects/${p.id}`, { aiModelDeep: 'gw-off:big-model' })
    expect(off.statusCode).toBe(422)
    expect(off.json()).toMatchObject({ reason: 'provider_unusable' })
    const unpriced = await call(admin, 'PATCH', `/projects/${p.id}`, { aiModelDeep: 'anthropic:claude-mystery-9' })
    expect(unpriced.statusCode).toBe(200)
    expect(unpriced.json()).toMatchObject({ aiModelDeep: 'anthropic:claude-mystery-9', warnings: [{ key: 'aiModelDeep', code: 'unpriced_model' }] })
    const local = await call(admin, 'PATCH', `/projects/${p.id}`, { aiModelDeep: 'onprem:qwen3:32b' })
    expect(local.statusCode).toBe(200)
    expect(local.json().warnings).toBeUndefined()
    expect((await call(admin, 'PATCH', `/projects/${p.id}`, { aiModelDeep: 'anthropic:claude-opus-5-5' })).json().warnings).toBeUndefined()
  })

  it("only admins and the project's PMs see its deep model (review L5)", async () => {
    const p = (await call(admin, 'POST', '/projects', { name: 'ระบบนัด' })).json() as { id: string }
    await call(admin, 'PUT', `/projects/${p.id}/members/${pm.id}`, { roles: ['PM'] })
    await call(admin, 'PUT', `/projects/${p.id}/members/${member.id}`, { roles: ['DEV'] })
    await call(admin, 'PATCH', `/projects/${p.id}`, { aiModelDeep: 'anthropic:claude-opus-5-5' })
    const inList = async (who: Who) => ((await call(who, 'GET', '/projects')).json() as { id: string; aiModelDeep: string | null }[]).find((x) => x.id === p.id)!.aiModelDeep
    expect((await call(admin, 'GET', `/projects/${p.id}`)).json().aiModelDeep).toBe('anthropic:claude-opus-5-5')
    expect((await call(pm, 'GET', `/projects/${p.id}`)).json().aiModelDeep).toBe('anthropic:claude-opus-5-5')
    expect((await call(member, 'GET', `/projects/${p.id}`)).json().aiModelDeep).toBeNull()
    expect(await inList(admin)).toBe('anthropic:claude-opus-5-5')
    expect(await inList(pm)).toBe('anthropic:claude-opus-5-5')
    expect(await inList(member)).toBeNull()
  })

  it('setting a deep model waits for a provider save in progress, then checks again (re-review R4)', async () => {
    const db = await testDb()
    const p = (await call(admin, 'POST', '/projects', { name: 'ระบบนัด' })).json() as { id: string }
    let release!: () => void
    let locked!: () => void
    const isLocked = new Promise<void>((r) => (locked = r))
    const holder = db.transaction(async (tx) => {
      await lockProviderOverrides(tx)
      locked()
      await new Promise<void>((r) => (release = r))
    })
    await isLocked
    let done = false
    const patched = call(admin, 'PATCH', `/projects/${p.id}`, { aiModelDeep: 'anthropic:claude-opus-5-5' }).then((r) => {
      done = true
      return r
    })
    await new Promise((r) => setTimeout(r, 300))
    expect(done).toBe(false)
    release()
    await holder
    expect((await patched).statusCode).toBe(200)
  })

  it('a change of the deep model needs the audit store (review L3)', async () => {
    const bare = await makeApp({ config: { ...(await testDeps()).config, anthropicApiKey: 'sk-ant-placeholder' } })
    try {
      const boss = await login(bare, 'boss')
      const p = (await bare.inject({ method: 'POST', url: '/projects', headers: auth(boss), payload: { name: 'ระบบนัด' } })).json() as { id: string }
      const res = await bare.inject({ method: 'PATCH', url: `/projects/${p.id}`, headers: auth(boss), payload: { aiModelDeep: 'anthropic:claude-opus-5-5' } })
      expect(res.statusCode).toBe(503)
      expect(res.json()).toMatchObject({ error: 'settings_unavailable' })
      const [row] = await (await testDb()).select({ m: projects.aiModelDeep }).from(projects).where(eq(projects.id, p.id))
      expect(row!.m).toBeNull()
    } finally {
      await bare.close()
    }
  })

  it('the migration may run again (review L5)', () => {
    expect(readFileSync(new URL('../drizzle/0104_ai_model_deep.sql', import.meta.url), 'utf8')).toContain('ADD COLUMN IF NOT EXISTS "ai_model_deep"')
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
