import type { ChatProgress, Conversation, LiveEvent, Message } from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { eq } from 'drizzle-orm'
import { afterEach, describe, expect, it } from 'vitest'
import { AiGateway } from '../src/ai/gateway.js'
import { aiCalls, aiFailures, departmentSettings, knowledgeEntries } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { scriptedModel } from './ai-mocks.js'
import { mockModels, resetDb, testConfig, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

/** 1.41.0: the secretary plans, works through tools, streams its progress to the asker and keeps a trace. */

let app: FastifyInstance
let jobs: InlineJobQueue
let staff: Who
const live: LiveEvent[] = []

async function start(turns: Parameters<typeof scriptedModel>[1]) {
  const db = await testDb()
  await resetDb(db)
  live.length = 0
  const model = scriptedModel('claude-haiku-5-5', turns)
  const bus = new LiveBus()
  bus.subscribe((e) => live.push(e))
  jobs = new InlineJobQueue({ onError: () => {} })
  const ai = new AiGateway({ db, bus, models: mockModels({ fast: model }), config: testConfig() })
  app = await makeApp({ jobs, ai, bus })
  await login(app, 'boss')
  staff = await login(app, 'dev', { staff: true, name: 'คุณเดฟ' })
  return model
}

afterEach(async () => {
  await app?.close()
})

const call = (who: Who, method: 'GET' | 'POST', url: string, payload?: unknown) => app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

async function ask(text: string): Promise<{ conversation: Conversation; messages: Message[] }> {
  const conversation: Conversation = (await call(staff, 'GET', '/conversations/personal')).json()
  expect((await call(staff, 'POST', `/conversations/${conversation.id}/messages`, { text })).statusCode).toBe(201)
  await jobs.drain()
  const messages: Message[] = (await call(staff, 'GET', `/conversations/${conversation.id}/messages`)).json()
  return { conversation, messages }
}

describe('secretary agentic loop', () => {
  it('plans, works, answers; the reply keeps the trace; progress goes to the asker only', async () => {
    const model = await start([
      { toolCalls: [{ name: 'update_plan', input: { items: [{ text: 'ค้นคลังความรู้', status: 'in_progress' }, { text: 'ตรวจคำตอบ', status: 'pending' }] } }] },
      { toolCalls: [{ name: 'search_knowledge', input: { query: 'การเข้าสู่ระบบ' } }] },
      { toolCalls: [{ name: 'update_plan', input: { items: [{ text: 'ค้นคลังความรู้', status: 'done' }, { text: 'ตรวจคำตอบ', status: 'done' }] } }] },
      { text: 'ไม่พบข้อมูลในคลังความรู้ครับ' },
    ])
    const { conversation, messages } = await ask('ระบบ login ทำงานอย่างไร')
    const reply = messages.find((m) => m.authorKind === 'ai')!
    expect(reply.text).toBe('ไม่พบข้อมูลในคลังความรู้ครับ')
    expect(reply.trace).toMatchObject({
      plan: [{ text: 'ค้นคลังความรู้', status: 'done' }, { text: 'ตรวจคำตอบ', status: 'done' }],
      steps: [{ kind: 'knowledge', label: 'ค้น knowledge: การเข้าสู่ระบบ · พบ 0', status: 'done' }],
      stats: { steps: 4, toolCalls: 1, stop: 'answered', reasoning: 'off' },
    })
    // The system prompt tells the model how to work and what it has.
    const system = model.doStreamCalls[0]!.prompt.find((p) => p.role === 'system') as { content: string }
    expect(system.content).toContain('How you work:')
    expect(system.content).toContain('at most 30 tool steps')
    const progress = live.filter((e) => e.type === 'chat.progress')
    expect(progress.length).toBeGreaterThan(2)
    expect(progress.every((e) => e.personId === staff.id && e.conversationId === null)).toBe(true)
    const last = progress.at(-1)!.payload as unknown as ChatProgress
    expect(last).toMatchObject({ conversationId: conversation.id, phase: 'done' })
    const [row] = await (await testDb()).select().from(aiCalls)
    expect(row).toMatchObject({ ok: true, steps: 4, stopReason: 'answered' })
  })

  it('the department step limit applies: a partial answer, and the plan says what is left when there is no text', async () => {
    await start([
      { toolCalls: [{ name: 'update_plan', input: { items: [{ text: 'อ่านโค้ด', status: 'in_progress' }, { text: 'เทียบเอกสาร', status: 'pending' }] } }] },
      { toolCalls: [{ name: 'search_knowledge', input: { query: 'x' } }] },
    ])
    await (await testDb()).update(departmentSettings).set({ chatAgent: { maxSteps: 2, maxSeconds: 60, maxTokens: 200_000, reasoning: 'off' } }).where(eq(departmentSettings.id, 1))
    const { messages } = await ask('อธิบายโค้ดทั้งหมด')
    const reply = messages.find((m) => m.authorKind === 'ai')!
    // The scripted model keeps calling tools in the wrap-up step: the run still ends at its limit.
    expect(reply.text).toContain('ยังตอบไม่เสร็จ')
    expect(reply.text).toContain('เทียบเอกสาร')
    expect(reply.trace?.stats.stop).toBe('step_limit')
  })

  it('a failed wrap-up applies nothing the run staged: no note saved, the reply says so and lists what is left', async () => {
    const note = { projectId: '', type: 'fact', title: 'โน้ต', body: 'เนื้อหา' }
    await start([
      { toolCalls: [{ name: 'update_plan', input: { items: [{ text: 'จดโน้ต', status: 'done' }, { text: 'ตรวจคำตอบ', status: 'pending' }] } }] },
      { toolCalls: [{ name: 'save_note', input: note }] },
      // The wrap-up step calls a tool although tools are off: the run ends without the model's answer.
      { toolCalls: [{ name: 'search_knowledge', input: { query: 'x' } }] },
    ])
    const admin = await login(app, 'boss')
    const { id: p } = (await call(admin, 'POST', '/projects', { name: 'HIS' })).json() as { id: string }
    await app.inject({ method: 'PUT', url: `/projects/${p}/members/${staff.id}`, headers: auth(admin), payload: { roles: ['DEV'] } })
    const db = await testDb()
    note.projectId = p
    await db.update(departmentSettings).set({ chatAgent: { maxSteps: 2, maxSeconds: 60, maxTokens: 200_000, reasoning: 'off' } }).where(eq(departmentSettings.id, 1))
    const { messages } = await ask('จดไว้แล้วตรวจคำตอบ')
    const reply = messages.find((m) => m.authorKind === 'ai')!
    expect(reply.text).toContain('ยังตอบไม่เสร็จ')
    expect(reply.text).toContain('ตรวจคำตอบ')
    expect(reply.text).toContain('ยังไม่ได้ทำรายการที่เตรียมไว้ 1 รายการ')
    expect(reply.actions).toEqual([])
    expect(await db.select().from(knowledgeEntries)).toHaveLength(0)
    const [f] = await db.select().from(aiFailures)
    expect(f).toMatchObject({ feature: 'secretary', errorClass: 'invalid_output', stopReason: 'step_limit' })
  })

  it('settings: admins set the department limits, staff read them, a PM sets a project within them', async () => {
    await start([{ text: 'ok' }])
    const admin = await login(app, 'boss')
    const bad = await app.inject({ method: 'PATCH', url: '/admin/ai-settings', headers: auth(admin), payload: { chatAgent: { maxSteps: 0, maxSeconds: 60, reasoning: 'low' } } })
    expect(bad.statusCode).toBe(400)
    const ok = await app.inject({ method: 'PATCH', url: '/admin/ai-settings', headers: auth(admin), payload: { chatAgent: { maxSteps: 12, maxSeconds: 90, reasoning: 'low' } } })
    expect(ok.statusCode).toBe(200)
    // Saved without a token limit: the 200k default.
    expect(ok.json().chatAgent).toEqual({ maxSteps: 12, maxSeconds: 90, maxTokens: 200_000, reasoning: 'low' })
    // Past 7 minutes a reply could outlive its job: refused.
    expect((await app.inject({ method: 'PATCH', url: '/admin/ai-settings', headers: auth(admin), payload: { chatAgent: { maxSteps: 12, maxSeconds: 600, reasoning: 'low' } } })).statusCode).toBe(400)
    const tokens = await app.inject({ method: 'PATCH', url: '/admin/ai-settings', headers: auth(admin), payload: { chatAgent: { maxSteps: 12, maxSeconds: 90, maxTokens: 100_000, reasoning: 'low' } } })
    expect(tokens.json().chatAgent).toMatchObject({ maxTokens: 100_000 })
    expect((await app.inject({ method: 'PATCH', url: '/admin/ai-settings', headers: auth(staff), payload: { chatAgent: { maxSteps: 12, maxSeconds: 90, reasoning: 'low' } } })).statusCode).toBe(403)
    expect((await call(staff, 'GET', '/chat-agent/department')).json()).toEqual({ maxSteps: 12, maxSeconds: 90, maxTokens: 100_000, reasoning: 'low' })

    const { id } = (await call(admin, 'POST', '/projects', { name: 'HIS' })).json() as { id: string }
    expect((await app.inject({ method: 'PUT', url: `/projects/${id}/members/${staff.id}`, headers: auth(admin), payload: { roles: ['PM'] } })).statusCode).toBe(200)
    const patch = (chatAgent: unknown) => app.inject({ method: 'PATCH', url: `/projects/${id}`, headers: auth(staff), payload: { chatAgent } })
    const above = await patch({ maxSteps: 20, maxSeconds: null, reasoning: null })
    expect(above.statusCode).toBe(422)
    expect(above.json()).toMatchObject({ reason: 'above_department_limit' })
    expect((await patch({ maxSteps: null, maxSeconds: null, reasoning: 'medium' })).statusCode).toBe(422)
    expect((await patch({ maxSteps: null, maxSeconds: null, maxTokens: 150_000, reasoning: null })).statusCode).toBe(422)
    const saved = await patch({ maxSteps: 5, maxSeconds: null, maxTokens: 50_000, reasoning: 'off' })
    expect(saved.statusCode).toBe(200)
    expect(saved.json().chatAgent).toEqual({ maxSteps: 5, maxSeconds: null, maxTokens: 50_000, reasoning: 'off' })
  })
})
