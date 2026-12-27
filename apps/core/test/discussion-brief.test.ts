import type { FastifyInstance } from 'fastify'
import type { Discussion, DiscussionBrief, WorkItemDetail } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import { BRIEF_MAX_OUTPUT_TOKENS } from '../src/discussions/brief.js'
import { BRIEF_STUCK_MINUTES } from '../src/discussions/service.js'
import { AiGateway } from '../src/ai/gateway.js'
import type { ModelSet } from '../src/ai/models.js'
import { aiCalls, aiFailures, departmentSettings, discussionResponses, discussions, events, knowledgeEntries, notifications, projects } from '../src/db/schema.js'
import { InlineJobQueue, POLICY, SINGLETON, type JobName } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { textStream } from './ai-mocks.js'
import { mockModels, oneCallSteps, resetDb, testConfig, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

let app: FastifyInstance
let queue: InlineJobQueue
let admin: Who
let pm: Who
let dev: Who
let ba: Who

const GOOD = {
  context: 'ห้องแล็บต้องการรายงาน HbA1c ภายในไตรมาสนี้',
  options: [
    { key: 'a', title: 'ใช้ระบบเดิม', pros: 'เร็ว', cons: 'ขยายยาก' },
    { key: 'b', title: 'สร้างระบบใหม่', pros: 'ยืดหยุ่น', cons: 'ใช้เวลานาน' },
  ],
  recommendation: 'แนะนำให้ใช้ระบบเดิมก่อน',
  recommendedKey: 'a',
}

/** A draft model returning `output` as JSON; calls, prompts and options are captured. */
function briefModel(output: unknown = GOOD) {
  const state = {
    calls: 0,
    prompts: [] as string[],
    maxOutputTokens: [] as (number | undefined)[],
    responseFormats: [] as unknown[],
    output,
    finish: 'stop' as 'stop' | 'length',
    before: null as null | (() => Promise<void>),
  }
  const model = new MockLanguageModelV4({
    modelId: 'claude-opus-5-5',
    doStream: async (opts) => {
      state.calls++
      state.prompts.push(JSON.stringify(opts.prompt))
      state.maxOutputTokens.push(opts.maxOutputTokens)
      state.responseFormats.push(opts.responseFormat)
      if (state.before) await state.before()
      const out = state.output
      const text = typeof out === 'string' ? out : JSON.stringify(out)
      return { stream: state.finish === 'stop' ? textStream(text) : withFinish(textStream(text), state.finish) }
    },
  })
  return { model, state }
}

/** Rewrites the finish chunk's reason (e.g. `length`: cut off at maxOutputTokens). */
function withFinish(stream: ReadableStream<never>, reason: string): ReadableStream<never> {
  return stream.pipeThrough(
    new TransformStream({
      transform(chunk: { type: string }, c) {
        c.enqueue((chunk.type === 'finish' ? { ...chunk, finishReason: { unified: reason, raw: reason } } : chunk) as never)
      },
    }),
  ) as ReadableStream<never>
}

/** Holds discussion-brief jobs until `release()`, so a test can act before the brief job runs. */
class HeldQueue extends InlineJobQueue {
  held: { name: JobName; id: string }[] = []
  override async send(name: JobName, data: { id: string }): Promise<void> {
    if (name === 'discussion-brief') this.held.push({ name, id: data.id })
    else await super.send(name, data)
  }
  async release(): Promise<void> {
    for (const j of this.held.splice(0)) await super.send(j.name, { id: j.id })
  }
}

async function boot(models: ModelSet, jobs: InlineJobQueue = new InlineJobQueue()) {
  const db = await testDb()
  queue = jobs
  app = await makeApp({ ai: new AiGateway({ db, bus: new LiveBus(), models, config: testConfig() }), jobs })
  // This suite tests the one-call brief (the loop's fallback); the loop is in agentic-steps.test.ts.
  await oneCallSteps(db)
  admin = await login(app, 'boss', { staff: true })
  pm = await login(app, 'pm', { staff: true })
  dev = await login(app, 'dev', { staff: true })
  ba = await login(app, 'ba', { staff: true })
}

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

async function project(): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name: 'ระบบรายงานแล็บ' })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [dev, ['DEV']], [ba, ['BA']]] as [Who, string[]][]) {
    expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  }
  return id
}

async function createItem(projectId: string): Promise<WorkItemDetail> {
  const res = await call(pm, 'POST', `/projects/${projectId}/work-items`, {
    title: 'เพิ่มรายงาน HbA1c',
    description: 'WORK-ITEM-DESCRIPTION',
    templateKey: 'software-change',
  })
  expect(res.statusCode).toBe(201)
  return res.json()
}

async function raise(who: Who, body: Record<string, unknown>): Promise<Discussion> {
  const res = await call(who, 'POST', '/discussions', body)
  expect(res.statusCode, res.body).toBe(201)
  return res.json()
}

const get = async (id: string): Promise<Discussion> => (await call(dev, 'GET', `/discussions/${id}`)).json()

async function discussionEvents(id: string) {
  const db = await testDb()
  const rows = await db.select().from(events).orderBy(asc(events.seq))
  return rows.filter((e) => (e.payload as { discussionId?: string } | null)?.discussionId === id)
}

async function entry(values: Partial<typeof knowledgeEntries.$inferInsert>) {
  const db = await testDb()
  await db.insert(knowledgeEntries).values({
    lineageId: crypto.randomUUID(),
    version: 1,
    scope: 'project',
    type: 'document',
    title: 'doc',
    body: '',
    status: 'confirmed',
    sourceKind: 'person',
    ...values,
  })
}

describe('AI discussion briefs', () => {
  beforeEach(async () => {
    await resetDb(await testDb())
  })
  afterEach(async () => {
    await queue.drain()
    await app.close()
  })

  it('1.128.4: the AI marks an option that needs a detail, and deciding on it asks for one', async () => {
    const m = briefModel({ ...GOOD, options: [{ ...GOOD.options[0]!, needsDetail: false }, { ...GOOD.options[1]!, needsDetail: true }] })
    await boot(mockModels({ draft: m.model }))
    const d = await raise(dev, { projectId: await project(), question: 'เลือกแนวทาง' })
    await queue.drain()
    expect((await get(d.id)).brief!.options).toEqual([{ ...GOOD.options[0]!, by: 'ai' }, { ...GOOD.options[1]!, by: 'ai', needsDetail: true }])
    expect((await call(pm, 'POST', `/discussions/${d.id}/decide`, { optionKey: 'b' })).statusCode).toBe(422)
    expect((await call(pm, 'POST', `/discussions/${d.id}/decide`, { optionKey: 'a' })).json()).toMatchObject({ decision: 'ใช้ระบบเดิม' })
  })

  it('prepares a brief from the work item context; a vote on an AI option works', async () => {
    const m = briefModel()
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    const wi = await createItem(p)
    await entry({ scope: 'work_item', projectId: p, workItemId: wi.id, title: 'ข้อกำหนด', body: 'CONFIRMED-DOC-BODY HbA1c' })
    await entry({ scope: 'work_item', projectId: p, workItemId: wi.id, title: 'ลับ', body: 'SECRET-NOAI-BODY HbA1c', noAi: true })
    await entry({ scope: 'work_item', projectId: p, workItemId: wi.id, type: 'decision', title: 'ตัดสินแล้ว', body: 'EARLIER-DECISION' })
    await entry({ scope: 'work_item', projectId: p, workItemId: wi.id, type: 'progress', title: 'ความคืบหน้า', body: 'RECENT-PROGRESS', status: 'draft' })
    await entry({ scope: 'work_item', projectId: p, workItemId: wi.id, title: 'ร่าง', body: 'UNCONFIRMED-DOC', status: 'draft' })

    const d = await raise(dev, {
      workItemId: wi.id,
      question: 'ควรใช้ระบบเดิมหรือสร้างใหม่สำหรับ HbA1c?',
      details: 'DISCUSSION-DETAILS',
      options: [{ key: 'x', title: 'PERSON-HINT-OPTION', pros: '', cons: '' }],
    })
    expect(d.brief).toMatchObject({ status: 'pending', source: 'ai' })
    await queue.drain()

    expect(m.state.calls).toBe(1)
    expect(m.state.maxOutputTokens).toEqual([BRIEF_MAX_OUTPUT_TOKENS])
    expect(BRIEF_MAX_OUTPUT_TOKENS).toBe(6000)
    expect(m.state.responseFormats[0]).toMatchObject({ type: 'json' })
    const prompt = m.state.prompts[0]!
    for (const s of ['ควรใช้ระบบเดิมหรือสร้างใหม่', 'DISCUSSION-DETAILS', 'PERSON-HINT-OPTION', 'เพิ่มรายงาน HbA1c', 'WORK-ITEM-DESCRIPTION', wi.currentStepKey!, 'CONFIRMED-DOC-BODY', 'EARLIER-DECISION', 'RECENT-PROGRESS']) {
      expect(prompt).toContain(s)
    }
    expect(prompt).not.toContain('SECRET-NOAI-BODY')
    expect(prompt).not.toContain('UNCONFIRMED-DOC')

    const after = await get(d.id)
    // The person's option stays first, verbatim; the AI's follow, marked ai (1.62).
    expect(after.brief).toEqual({
      ...GOOD,
      options: [{ key: 'x', title: 'PERSON-HINT-OPTION', pros: '', cons: '' }, ...GOOD.options.map((o) => ({ ...o, key: `ai-${o.key}`, by: 'ai' }))],
      recommendedKey: 'ai-a',
      source: 'ai',
      status: 'ready',
      failReason: null,
      failClass: null,
      failureId: null,
    })
    const evs = await discussionEvents(d.id)
    expect(evs.filter((e) => e.type === 'discussion.brief_ready')).toHaveLength(1)
    expect(evs.find((e) => e.type === 'discussion.brief_ready')).toMatchObject({ actorKind: 'ai', workItemId: wi.id })

    const db = await testDb()
    expect(await db.select().from(aiCalls)).toMatchObject([{ projectId: p, job: 'draft', ok: true }])

    const vote = await call(ba, 'POST', `/discussions/${d.id}/responses`, { kind: 'vote', optionKey: 'ai-a' })
    expect(vote.statusCode, vote.body).toBe(200)
    expect((await get(d.id)).voteCounts).toEqual({ 'ai-a': 1 })
  })

  it('a no-AI project: no model call, the brief fails with no_ai, and a manual brief still works', async () => {
    const m = briefModel()
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    expect((await call(admin, 'PATCH', `/projects/${p}`, { noAi: true })).statusCode).toBe(200)
    const d = await raise(dev, { projectId: p, question: 'เลือกแนวทาง' })
    await queue.drain()
    expect(m.state.calls).toBe(0)
    expect((await get(d.id)).brief).toMatchObject({ status: 'failed', failReason: 'no_ai' })
    expect((await discussionEvents(d.id)).filter((e) => e.type === 'discussion.brief_failed')).toMatchObject([
      { reason: 'no_ai', actorId: dev.id },
    ])
    // Retrying cannot help while the project is no-AI.
    expect((await call(dev, 'POST', `/discussions/${d.id}/brief/retry`)).statusCode).toBe(409)

    const edit = { context: 'บริบท', options: GOOD.options, recommendation: '', recommendedKey: null }
    expect((await call(dev, 'PUT', `/discussions/${d.id}/brief`, edit)).statusCode).toBe(200)
    expect((await get(d.id)).brief).toMatchObject({ source: 'person', status: 'ready' })
    expect((await call(ba, 'POST', `/discussions/${d.id}/responses`, { kind: 'vote', optionKey: 'b' })).statusCode).toBe(200)
  })

  it('a project flagged no-AI after the raise: the job makes no model call and fails with no_ai', async () => {
    const m = briefModel()
    const held = new HeldQueue()
    await boot(mockModels({ draft: m.model }), held)
    const p = await project()
    const wi = await createItem(p)
    const d = await raise(dev, { workItemId: wi.id, question: 'เลือกแนวทาง' })
    expect((await call(admin, 'PATCH', `/projects/${p}`, { noAi: true })).statusCode).toBe(200)
    await held.release()
    await queue.drain()
    expect(m.state.calls).toBe(0)
    expect((await get(d.id)).brief).toMatchObject({ source: 'ai', status: 'failed', failReason: 'no_ai' })
    const failed = (await discussionEvents(d.id)).filter((e) => e.type === 'discussion.brief_failed')
    expect(failed).toHaveLength(1)
    expect(failed[0]).toMatchObject({ reason: 'no_ai', actorKind: 'system' })
  })

  it('budget exhausted: no model call, the brief fails with budget_exceeded', async () => {
    const m = briefModel()
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    const db = await testDb()
    await db.update(projects).set({ aiBudgetUsd: '1.00' }).where(eq(projects.id, p))
    await db.insert(aiCalls).values({ projectId: p, job: 'draft', provider: 'anthropic', model: 'x', costUsd: '2.000000', ok: true })
    const d = await raise(dev, { projectId: p, question: 'เลือกแนวทาง' })
    await queue.drain()
    expect(m.state.calls).toBe(0)
    expect((await get(d.id)).brief).toMatchObject({ status: 'failed', failReason: 'budget_exceeded' })
    expect((await discussionEvents(d.id)).filter((e) => e.type === 'discussion.brief_failed')).toMatchObject([
      { reason: 'budget_exceeded' },
    ])
  })

  it('unusable model output is retried once by the gateway, then the brief fails at once with its class and log entry', async () => {
    const bad = ['not json at all', { ...GOOD, options: GOOD.options.slice(0, 1) }, { ...GOOD, options: [] }, '']
    for (const output of bad) {
      await resetDb(await testDb())
      const m = briefModel(output)
      await boot(mockModels({ draft: m.model }))
      const p = await project()
      const d = await raise(dev, { projectId: p, question: 'เลือกแนวทาง' })
      await queue.drain()
      // One attempt and one retry inside the gateway; the queue does not try again (it would cost the same).
      expect(m.state.calls, JSON.stringify(output)).toBe(2)
      const cls = output === '' ? 'empty_output' : 'invalid_output'
      const brief = (await get(d.id)).brief!
      expect(brief).toMatchObject({ source: 'ai', status: 'failed', failReason: 'ai_failed', failClass: cls, options: [] })
      const db = await testDb()
      const rows = await db.select().from(aiCalls).where(eq(aiCalls.projectId, p))
      expect(rows).toHaveLength(2)
      // Billed though unusable: tokens are kept.
      expect(rows.every((r) => !r.ok && r.error === cls && r.inputTokens === 1000)).toBe(true)
      // The brief links to the AI failure log's entry, whose message says what happened.
      const [f] = await db.select().from(aiFailures).where(eq(aiFailures.id, brief.failureId!))
      expect(f).toMatchObject({ feature: 'brief', errorClass: cls, projectId: p })
      expect(f!.message).toMatch(/after 2 attempts/)
      const ev = (await discussionEvents(d.id)).find((e) => e.type === 'discussion.brief_failed')
      expect(ev?.payload).toMatchObject({ errorClass: cls, failureId: brief.failureId })
      await queue.drain()
      await app.close()
    }
    // afterEach closes the last app again: boot a fresh one so it has something to close.
    await boot(mockModels())
  })

  it('lenient output: a fenced answer with loose keys and text around it still makes a brief', async () => {
    const loose = {
      ...GOOD,
      options: [
        { key: 'A', title: 'ใช้ระบบเดิม', pros: 'เร็ว', cons: 'ขยายยาก' },
        { key: 'a', title: 'สร้างระบบใหม่' },
        { key: 'z', title: 'ซื้อระบบสำเร็จรูป', pros: 'p', cons: 'c' },
      ],
      recommendedKey: 'Z',
    }
    const m = briefModel('นี่คือสรุป:\n```json\n' + JSON.stringify(loose) + '\n```\nจบ')
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    const d = await raise(dev, { projectId: p, question: 'เลือกแนวทาง' })
    await queue.drain()
    expect(m.state.calls).toBe(1)
    expect((await get(d.id)).brief).toMatchObject({
      status: 'ready',
      options: [{ key: 'a' }, { key: 'b', pros: '', cons: '' }, { key: 'c', title: 'ซื้อระบบสำเร็จรูป' }],
      recommendedKey: 'c',
    })
  })

  it('a new topic with only its question and details (no discussion yet) gets a brief', async () => {
    const m = briefModel()
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    const d = await raise(dev, {
      projectId: p,
      question: 'T-HIS mobile clinic (offline) ควรใช้สถาปัตยกรรมแบบไหน?',
      details: 'T-HIS ใช้ Spring Boot, GraphQL, MySQL, Nuxt 4 PWA และ Keycloak ต้องทำงานออฟไลน์ได้',
      requestBrief: true,
    })
    await queue.drain()
    expect(m.state.calls).toBe(1)
    expect((await get(d.id)).brief).toMatchObject({ status: 'ready', source: 'ai' })
    expect(m.state.prompts[0]).toContain('Nuxt 4 PWA')
    expect(m.state.prompts[0]).toContain('no discussion yet')
  })

  it('a provider error that keeps failing goes back to the queue; the final attempt fails with its class', async () => {
    const m = briefModel()
    m.state.before = async () => {
      throw Object.assign(new Error('Service unavailable'), { statusCode: 503 })
    }
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    const d = await raise(dev, { projectId: p, question: 'เลือกแนวทาง' })
    await queue.drain()
    // 3 queue attempts × (1 + 1 gateway retry).
    expect(m.state.calls).toBe(6)
    expect((await get(d.id)).brief).toMatchObject({ status: 'failed', failReason: 'ai_failed', failClass: 'overloaded' })
  })

  it('retry: raiser / PM / admin re-queue a failed brief; anything else → 409', async () => {
    const m = briefModel('garbage')
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    const d = await raise(dev, { projectId: p, question: 'เลือกแนวทาง' })
    await queue.drain()
    expect((await get(d.id)).brief).toMatchObject({ status: 'failed', failReason: 'ai_failed' })

    expect((await call(ba, 'POST', `/discussions/${d.id}/brief/retry`)).statusCode).toBe(403)
    m.state.output = GOOD
    const res = await call(dev, 'POST', `/discussions/${d.id}/brief/retry`)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().brief).toMatchObject({ status: 'pending', source: 'ai', failReason: null })
    // Pending (and then ready): a second retry is a conflict.
    expect((await call(pm, 'POST', `/discussions/${d.id}/brief/retry`)).statusCode).toBe(409)
    await queue.drain()
    expect((await get(d.id)).brief).toMatchObject({ status: 'ready', source: 'ai', recommendedKey: 'a' })
    expect((await call(admin, 'POST', `/discussions/${d.id}/brief/retry`)).statusCode).toBe(409)

    // A decided discussion cannot be retried.
    m.state.output = 'garbage'
    const d2 = await raise(dev, { projectId: p, question: 'อีกเรื่อง' })
    await queue.drain()
    expect((await call(pm, 'POST', `/discussions/${d2.id}/decide`, { decision: 'จบ' })).statusCode).toBe(200)
    expect((await call(pm, 'POST', `/discussions/${d2.id}/brief/retry`)).statusCode).toBe(409)
  })

  it('output cut off at the token limit is retried once with more room, then fails with truncated', async () => {
    const m = briefModel(JSON.stringify(GOOD).slice(0, 60))
    m.state.finish = 'length'
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    const d = await raise(dev, { projectId: p, question: 'เลือกแนวทาง' })
    await queue.drain()
    expect(m.state.calls).toBe(2)
    expect((await get(d.id)).brief).toMatchObject({ status: 'failed', failReason: 'ai_failed', failClass: 'truncated' })
    const db = await testDb()
    expect(await db.select().from(aiCalls).where(eq(aiCalls.projectId, p))).toMatchObject([
      { ok: false, error: 'truncated', inputTokens: 1000, outputTokens: 500 },
      { ok: false, error: 'truncated', inputTokens: 1000, outputTokens: 500 },
    ])
  })

  it('a complete answer that happens to end at the token limit is used', async () => {
    const m = briefModel()
    m.state.finish = 'length'
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    const d = await raise(dev, { projectId: p, question: 'เลือกแนวทาง' })
    await queue.drain()
    expect((await get(d.id)).brief).toMatchObject({ status: 'ready' })
  })

  it('options are re-keyed a, b, … in order; the recommendation follows its option', async () => {
    const m = briefModel({
      ...GOOD,
      options: [{ ...GOOD.options[0], key: 'c' }, { ...GOOD.options[1], key: 'e' }],
      recommendedKey: 'e',
    })
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    const d = await raise(dev, { projectId: p, question: 'เลือกแนวทาง' })
    await queue.drain()
    const brief = (await get(d.id)).brief!
    expect(brief.options.map((o) => [o.key, o.title])).toEqual([['a', 'ใช้ระบบเดิม'], ['b', 'สร้างระบบใหม่']])
    expect(brief.recommendedKey).toBe('b')
  })

  it('retry: a failed brief on a project flagged no-AI since → 409', async () => {
    const m = briefModel('garbage')
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    const d = await raise(dev, { projectId: p, question: 'เลือกแนวทาง' })
    await queue.drain()
    expect((await get(d.id)).brief).toMatchObject({ status: 'failed', failReason: 'ai_failed' })
    expect((await call(admin, 'PATCH', `/projects/${p}`, { noAi: true })).statusCode).toBe(200)
    expect((await call(dev, 'POST', `/discussions/${d.id}/brief/retry`)).statusCode).toBe(409)
  })

  it('retry: a brief stuck pending for over 35 minutes can be re-queued', async () => {
    const m = briefModel()
    const held = new HeldQueue()
    await boot(mockModels({ draft: m.model }), held)
    const p = await project()
    const d = await raise(dev, { projectId: p, question: 'เลือกแนวทาง' })
    held.held.splice(0) // the job is lost
    expect((await call(dev, 'POST', `/discussions/${d.id}/brief/retry`)).statusCode).toBe(409)
    const db = await testDb()
    // Within the queue's worst case (3 attempts × 10 min + delays) the job may still be running: not stuck.
    await db.update(discussions).set({ updatedAt: sql`now() - interval '32 minutes'` }).where(eq(discussions.id, d.id))
    expect((await call(dev, 'POST', `/discussions/${d.id}/brief/retry`)).statusCode).toBe(409)
    expect(BRIEF_STUCK_MINUTES).toBe(35)
    await db.update(discussions).set({ updatedAt: sql`now() - interval '36 minutes'` }).where(eq(discussions.id, d.id))
    const res = await call(dev, 'POST', `/discussions/${d.id}/brief/retry`)
    expect(res.statusCode, res.body).toBe(200)
    expect(res.json().brief).toMatchObject({ status: 'pending' })
    expect(held.held).toEqual([{ name: 'discussion-brief', id: d.id }])
    // Just re-queued: not stuck again yet.
    expect((await call(dev, 'POST', `/discussions/${d.id}/brief/retry`)).statusCode).toBe(409)
    await held.release()
    await queue.drain()
    expect(m.state.calls).toBe(1)
    expect((await get(d.id)).brief).toMatchObject({ status: 'ready', source: 'ai' })
  })

  it('discussion-brief jobs are singletons per discussion on an exclusive queue (like draft-task)', () => {
    expect(POLICY['discussion-brief']).toBe('exclusive')
    expect(SINGLETON).toContain('discussion-brief')
  })

  it("an AI brief keeps people's options verbatim, adds its own marked ai, and keeps every vote (1.62)", async () => {
    // The model names a person's option (P2) as its recommendation and adds one option of its own.
    const m = briefModel({
      context: 'บริบท',
      options: [{ key: 'a', title: 'ทำทีละเฟส', pros: 'เสี่ยงน้อย', cons: 'ช้ากว่า' }],
      recommendation: 'แนะนำให้จ้างบริษัทภายนอก',
      recommendedKey: 'P2',
    })
    const held = new HeldQueue()
    await boot(mockModels({ draft: m.model }), held)
    const p = await project()
    const hints = [
      { key: 'opt-1', title: 'ใช้ระบบเดิม', pros: 'คุ้นเคย', cons: '' },
      { key: 'opt-2', title: 'จ้างบริษัทภายนอก', pros: '', cons: 'แพง' },
    ]
    const d = await raise(dev, { projectId: p, question: 'เลือกแนวทาง', options: hints })
    expect(d.brief).toMatchObject({ status: 'pending' })
    expect((await call(ba, 'POST', `/discussions/${d.id}/responses`, { kind: 'vote', optionKey: 'opt-1' })).statusCode).toBe(200)
    expect((await call(pm, 'POST', `/discussions/${d.id}/responses`, { kind: 'vote', optionKey: 'opt-2' })).statusCode).toBe(200)
    await held.release()
    await queue.drain()
    const prompt = m.state.prompts[0]!
    expect(prompt).toContain('P1: ใช้ระบบเดิม')
    expect(prompt).toContain('P2: จ้างบริษัทภายนอก')
    const brief = (await get(d.id)).brief!
    expect(brief).toMatchObject({ status: 'ready', source: 'ai', recommendedKey: 'opt-2' })
    expect(brief.options).toEqual([
      { key: 'opt-1', title: 'ใช้ระบบเดิม', pros: 'คุ้นเคย', cons: '' },
      { key: 'opt-2', title: 'จ้างบริษัทภายนอก', pros: '', cons: 'แพง' },
      { key: 'ai-a', title: 'ทำทีละเฟส', pros: 'เสี่ยงน้อย', cons: 'ช้ากว่า', by: 'ai' },
    ])
    const db = await testDb()
    const votes = await db.select().from(discussionResponses).where(eq(discussionResponses.discussionId, d.id))
    expect(votes.map((v) => [v.authorId, v.optionKey]).sort()).toEqual([[ba.id, 'opt-1'], [pm.id, 'opt-2']].sort())

    // The decision cites the chosen option's title, the AI's or a person's.
    expect((await call(pm, 'POST', `/discussions/${d.id}/decide`, { decision: 'ตกลงตามนี้', optionKey: 'ai-a' })).statusCode).toBe(200)
    const [record] = await db.select().from(knowledgeEntries).where(and(eq(knowledgeEntries.type, 'decision'), eq(knowledgeEntries.discussionId, d.id)))
    expect(record!.body).toContain('ข้อสรุป: ทำทีละเฟส: ตกลงตามนี้')
    expect(record!.body).toContain('- ใช้ระบบเดิม\n')
    expect(record!.body).toContain('- ทำทีละเฟส (AI เสนอ)')
  })

  it('with two options from people the AI may add none; with one it must add at least one (1.62)', async () => {
    const { briefOutputFor, aiOptionRange } = await import('../src/discussions/brief.js')
    expect(aiOptionRange(0)).toEqual({ min: 2, max: 5 })
    expect(aiOptionRange(1)).toEqual({ min: 1, max: 5 })
    expect(aiOptionRange(2)).toEqual({ min: 0, max: 5 })
    expect(aiOptionRange(8)).toEqual({ min: 0, max: 0 })
    const none = { context: 'c', options: [], recommendation: 'r', recommendedKey: 'p1' }
    expect(briefOutputFor(2).safeParse(none).success).toBe(true)
    expect(briefOutputFor(1).safeParse(none).success).toBe(false)
    // A person's key past the ones given is unknown: dropped, not refused.
    expect(briefOutputFor(2).parse({ ...none, recommendedKey: 'P3' }).recommendedKey).toBeNull()
  })

  it('a person editing the brief while the AI generates wins', async () => {
    const m = briefModel()
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    const edit = { context: 'PERSON-CONTEXT', options: GOOD.options, recommendation: '', recommendedKey: null }
    let id = ''
    m.state.before = async () => {
      expect((await call(dev, 'PUT', `/discussions/${id}/brief`, edit)).statusCode).toBe(200)
    }
    const d = await raise(dev, { projectId: p, question: 'เลือกแนวทาง' })
    id = d.id
    await queue.drain()
    expect(m.state.calls).toBe(1)
    expect((await get(d.id)).brief).toMatchObject({ context: 'PERSON-CONTEXT', source: 'person', status: 'ready' })
    expect((await discussionEvents(d.id)).filter((e) => e.type === 'discussion.brief_ready')).toEqual([])
  })

  it('a withdrawn discussion gets no brief call', async () => {
    const m = briefModel()
    const held = new HeldQueue()
    await boot(mockModels({ draft: m.model }), held)
    const p = await project()
    const d = await raise(dev, { projectId: p, question: 'เลือกแนวทาง' })
    expect((await call(dev, 'POST', `/discussions/${d.id}/withdraw`, { reason: 'ซ้ำ' })).statusCode).toBe(200)
    await held.release()
    await queue.drain()
    expect(m.state.calls).toBe(0)
    expect((await get(d.id)).brief).toMatchObject({ status: 'pending' })
  })

  it('department discussions: question and department knowledge only, billed to the department', async () => {
    const m = briefModel()
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    await entry({ scope: 'department', title: 'นโยบาย AI', body: 'DEPT-POLICY นโยบายข้อมูลผู้ป่วย' })
    await entry({ scope: 'project', projectId: p, title: 'โครงการ', body: 'PROJECT-ONLY นโยบายข้อมูลผู้ป่วย' })
    await entry({ scope: 'department', title: 'ลับ', body: 'DEPT-SECRET นโยบายข้อมูลผู้ป่วย', noAi: true })
    const db = await testDb()
    await db.update(departmentSettings).set({ aiBudgetUsd: '10.00' })

    const d = await raise(dev, { question: 'นโยบายข้อมูลผู้ป่วย' })
    await queue.drain()
    expect(m.state.calls).toBe(1)
    const prompt = m.state.prompts[0]!
    expect(prompt).toContain('DEPT-POLICY')
    expect(prompt).not.toContain('PROJECT-ONLY')
    expect(prompt).not.toContain('DEPT-SECRET')
    expect((await get(d.id)).brief).toMatchObject({ status: 'ready', source: 'ai' })
    const rows = await db.select().from(aiCalls).where(isNull(aiCalls.projectId))
    expect(rows).toMatchObject([{ job: 'draft', ok: true }])

    // Department budget exhausted → budget_exceeded.
    await db.update(departmentSettings).set({ aiBudgetUsd: '0.00' })
    const d2 = await raise(dev, { question: 'อีกเรื่อง' })
    await queue.drain()
    expect(m.state.calls).toBe(1)
    expect((await get(d2.id)).brief).toMatchObject({ status: 'failed', failReason: 'budget_exceeded' })
  })

  it('the stored brief is clipped to the shared schema limits', async () => {
    const long = 'ก'.repeat(30_000)
    const m = briefModel({ ...GOOD, context: long, recommendation: long, options: GOOD.options.map((o) => ({ ...o, title: long, pros: long })) })
    await boot(mockModels({ draft: m.model }))
    const p = await project()
    const d = await raise(dev, { projectId: p, question: 'เลือกแนวทาง' })
    await queue.drain()
    const db = await testDb()
    const [row] = await db.select().from(discussions).where(and(eq(discussions.id, d.id)))
    const brief = row!.brief as DiscussionBrief
    expect(brief.status).toBe('ready')
    expect(brief.context.length).toBe(20000)
    expect(brief.recommendation.length).toBe(4000)
    expect(brief.options[0]!.title.length).toBe(200)
    expect(brief.options[0]!.pros.length).toBe(4000)
  })
})
