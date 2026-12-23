import { tool, type ModelMessage } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { CHAT_AGENT_DEFAULTS, CHAT_AGENT_SECONDS_MAX, ChatAgentSettings, effectiveChatAgent, minReasoning, type ChatProgress, type LiveEvent } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import { AiFailed, AiGateway, costOf, HARD_STOP_GRACE_MS, trimToolResults, type ChatEvent } from '../src/ai/gateway.js'
import { reasoningKind, reasoningSummarized } from '../src/ai/models.js'
import { aiCalls, aiFailures, departmentSettings, projects } from '../src/db/schema.js'
import { EXPIRE_IN_SECONDS } from '../src/jobs/queue.js'
import { chatAgentLimits, fallbackAnswer, genericPlan, JOB_MARGIN_MS, planTool, ProgressTracker, runSeconds, stepLabel, wrapUpNote } from '../src/secretary/agentic.js'
import { scriptedModel, turnStream } from './ai-mocks.js'
import { mockModels, resetDb, testDb, testDeps } from './helpers.js'

let projectId: string
const messages: ModelMessage[] = [{ role: 'user', content: 'hi' }]
const echo = tool({ description: 'Echo', inputSchema: z.object({ text: z.string() }), execute: async ({ text }) => ({ echoed: text }) })

async function gateway(models = mockModels()) {
  const deps = await testDeps()
  return new AiGateway({ db: deps.db, bus: deps.bus, models, config: deps.config })
}

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  const [p] = await db.insert(projects).values({ name: 'P' }).returning()
  projectId = p!.id
})

describe('agentic limits', () => {
  it('a project lowers the department limits, never raises them', () => {
    const dept = { maxSteps: 20, maxSeconds: 120, maxTokens: 200_000, reasoning: 'medium' as const }
    expect(effectiveChatAgent(dept, null)).toEqual(dept)
    expect(effectiveChatAgent(dept, { maxSteps: 10, maxSeconds: 400, maxTokens: 500_000, reasoning: 'high' })).toEqual({ maxSteps: 10, maxSeconds: 120, maxTokens: 200_000, reasoning: 'medium' })
    expect(effectiveChatAgent(dept, { maxSteps: null, maxSeconds: 60, maxTokens: 50_000, reasoning: 'off' })).toEqual({ maxSteps: 20, maxSeconds: 60, maxTokens: 50_000, reasoning: 'off' })
    expect(minReasoning('high', 'low')).toBe('low')
  })

  it('reads the department row and the project override', async () => {
    const db = await testDb()
    expect(await chatAgentLimits(db, null)).toEqual(CHAT_AGENT_DEFAULTS)
    await db.update(departmentSettings).set({ chatAgent: { maxSteps: 12, maxSeconds: 90, maxTokens: 100_000, reasoning: 'low' } })
    await db.update(projects).set({ chatAgent: { maxSteps: 5, maxSeconds: null, maxTokens: null, reasoning: 'high' } })
    expect(await chatAgentLimits(db, projectId)).toEqual({ maxSteps: 5, maxSeconds: 90, maxTokens: 100_000, reasoning: 'low' })
  })

  it('settings saved before the token limit existed get the 200k default', () => {
    expect(ChatAgentSettings.parse({ maxSteps: 12, maxSeconds: 90, reasoning: 'low' }).maxTokens).toBe(200_000)
    expect(CHAT_AGENT_DEFAULTS.maxTokens).toBe(200_000)
  })

  it('a reply always ends inside the job queue limit: max time + hard stop + margin fit, and the run gets what is left', () => {
    expect(CHAT_AGENT_SECONDS_MAX * 1000 + HARD_STOP_GRACE_MS + JOB_MARGIN_MS).toBeLessThanOrEqual(EXPIRE_IN_SECONDS * 1000)
    expect(runSeconds(CHAT_AGENT_SECONDS_MAX * 1000, 0)).toBe(CHAT_AGENT_SECONDS_MAX)
    expect(runSeconds(240_000, 0)).toBe(240)
    // 5 minutes of the job already gone (a slow history load, a first attempt): only what is left of the job.
    expect(runSeconds(400_000, 300_000)).toBe(120)
    expect(runSeconds(400_000, 10 * 60_000)).toBe(1)
  })
})

describe('AiGateway.chat agentic loop', () => {
  const limits = { seconds: 120, wrapUp: wrapUpNote }

  it('answers directly when the model needs no tools (stop answered), logs steps, duration and stop reason', async () => {
    const db = await testDb()
    const model = scriptedModel('claude-haiku-5-5', [{ text: 'quick answer' }])
    const g = await gateway(mockModels({ fast: model }))
    const out = await g.chat({ job: 'fast', billing: { projectId }, system: 's', messages, tools: { echo }, maxSteps: 30, limits })
    expect(out).toMatchObject({ text: 'quick answer', steps: 1, stop: 'answered', reasoning: 'off' })
    const [row] = await db.select().from(aiCalls)
    expect(row).toMatchObject({ ok: true, steps: 1, stopReason: 'answered' })
    expect(row!.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('at the step limit the last step runs with tools off and the wrap-up note; partial answer, stop step_limit', async () => {
    const db = await testDb()
    const turns = [{ toolCalls: [{ name: 'echo', input: { text: 'a' } }] }, { toolCalls: [{ name: 'echo', input: { text: 'b' } }] }, { text: 'partial: found a, b; left: c' }]
    const model = scriptedModel('claude-haiku-5-5', turns)
    const g = await gateway(mockModels({ fast: model }))
    const out = await g.chat({ job: 'fast', billing: { projectId }, system: 'SYS', messages, tools: { echo }, maxSteps: 2, limits })
    expect(out).toMatchObject({ text: 'partial: found a, b; left: c', steps: 3, stop: 'step_limit' })
    expect(model.doStreamCalls).toHaveLength(3)
    expect(model.doStreamCalls[0]!.toolChoice).not.toEqual({ type: 'none' })
    expect(model.doStreamCalls[2]!.toolChoice).toEqual({ type: 'none' })
    const system = model.doStreamCalls[2]!.prompt.find((m) => m.role === 'system') as { content: string }
    expect(system.content).toContain('SYS')
    expect(system.content).toContain('LIMIT REACHED (the tool step limit)')
    const [row] = await db.select().from(aiCalls)
    expect(row).toMatchObject({ ok: true, steps: 3, stopReason: 'step_limit' })
  })

  it('a failed wrap-up step (a tool call with tools off) returns no text, logged as an error with its steps', async () => {
    const db = await testDb()
    const model = scriptedModel('claude-haiku-5-5', [{ toolCalls: [{ name: 'echo', input: { text: 'a' } }] }])
    const g = await gateway(mockModels({ fast: model }))
    const out = await g.chat({ feature: 'secretary', job: 'fast', billing: { department: true }, system: 's', messages, tools: { echo }, maxSteps: 1, limits })
    expect(out).toMatchObject({ text: '', stop: 'step_limit', failure: { errorClass: 'invalid_output' } })
    expect(out.failureId).toBeTruthy()
    const [call] = await db.select().from(aiCalls)
    expect(call).toMatchObject({ ok: false, stopReason: 'step_limit' })
    const [f] = await db.select().from(aiFailures)
    expect(f).toMatchObject({ id: out.failureId, feature: 'secretary', errorClass: 'invalid_output', steps: 2, stopReason: 'step_limit' })
    expect(f!.message).toContain('the wrap-up step failed')
  })

  it('a provider error mid-run carries its steps to the failure log', async () => {
    const db = await testDb()
    let n = 0
    const model = new MockLanguageModelV4({
      modelId: 'claude-haiku-5-5',
      doStream: async () => {
        if (n++ === 1) throw Object.assign(new Error('overloaded_error'), { statusCode: 529 })
        return { stream: turnStream({ toolCalls: [{ name: 'echo', input: { text: 'a' } }] }) }
      },
    })
    const g = await gateway(mockModels({ fast: model }))
    const err = await g.chat({ feature: 'secretary', job: 'fast', billing: { department: true }, system: 's', messages, tools: { echo }, maxSteps: 5, limits }).catch((e) => e)
    expect(err).toBeInstanceOf(AiFailed)
    // One step went through before the provider failed.
    expect(err.run).toMatchObject({ steps: 1 })
    const [f] = await db.select().from(aiFailures)
    expect(f).toMatchObject({ errorClass: 'overloaded', steps: 1 })
  })

  it('wraps up on the time limit', async () => {
    let now = 1_000_000
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    try {
      const slow = tool({ inputSchema: z.object({}), execute: async () => ((now += 61_000), { ok: true }) })
      const model = scriptedModel('claude-haiku-5-5', [{ toolCalls: [{ name: 'slow', input: {} }] }, { text: 'what I have so far' }])
      const g = await gateway(mockModels({ fast: model }))
      const out = await g.chat({ job: 'fast', billing: { department: true }, system: 's', messages, tools: { slow }, maxSteps: 30, limits: { seconds: 60, wrapUp: wrapUpNote } })
      expect(out).toMatchObject({ stop: 'time_limit', text: 'what I have so far' })
      expect(model.doStreamCalls[1]!.toolChoice).toEqual({ type: 'none' })
    } finally {
      spy.mockRestore()
    }
  })

  it('wraps up on the token limit', async () => {
    const model = scriptedModel('claude-haiku-5-5', [{ toolCalls: [{ name: 'echo', input: { text: 'a' } }] }, { text: 'done for now' }])
    const g = await gateway(mockModels({ fast: model }))
    const out = await g.chat({ job: 'fast', billing: { projectId }, system: 's', messages, tools: { echo }, maxSteps: 30, limits: { ...limits, tokens: 1000 } })
    expect(out.stop).toBe('token_limit')
  })

  it('wraps up when the remaining AI budget is spent', async () => {
    const db = await testDb()
    const step = Number(costOf('claude-haiku-5-5', 1000, 500))
    // Budgets have cents: spend all but one and a half steps' worth this month first.
    await db.update(projects).set({ aiBudgetUsd: '1.00' }).where(eq(projects.id, projectId))
    await db.insert(aiCalls).values({ projectId, job: 'fast', provider: 'anthropic', model: 'x', costUsd: (1 - step * 1.5).toFixed(6), ok: true })
    // One step spent, the next estimated at one more: 2 steps' worth is past 1.5, so it wraps up before it.
    const model = scriptedModel('claude-haiku-5-5', [{ toolCalls: [{ name: 'echo', input: { text: 'a' } }] }, { text: 'out of budget' }])
    const g = await gateway(mockModels({ fast: model }))
    const out = await g.chat({ job: 'fast', billing: { projectId }, system: 's', messages, tools: { echo }, maxSteps: 30, limits })
    expect(out).toMatchObject({ stop: 'budget_limit', text: 'out of budget', steps: 2 })
  })

  it('reads the budget again before each step: spend logged meanwhile (another reply) stops the run', async () => {
    const db = await testDb()
    const step = Number(costOf('claude-haiku-5-5', 1000, 500))
    await db.update(projects).set({ aiBudgetUsd: '1.00' }).where(eq(projects.id, projectId))
    await db.insert(aiCalls).values({ projectId, job: 'fast', provider: 'anthropic', model: 'x', costUsd: (1 - step * 5).toFixed(6), ok: true })
    // The tool logs other spend while it runs: what was left (5 steps) is now under 2.
    const spend = tool({
      inputSchema: z.object({}),
      execute: async () => {
        await db.insert(aiCalls).values({ projectId, job: 'fast', provider: 'anthropic', model: 'x', costUsd: (step * 3.5).toFixed(6), ok: true })
        return { ok: true }
      },
    })
    const model = scriptedModel('claude-haiku-5-5', [{ toolCalls: [{ name: 'spend', input: {} }] }, { text: 'stopped early' }])
    const g = await gateway(mockModels({ fast: model }))
    const out = await g.chat({ job: 'fast', billing: { projectId }, system: 's', messages, tools: { spend }, maxSteps: 30, limits })
    expect(out).toMatchObject({ stop: 'budget_limit', text: 'stopped early' })
  })

  it('parallel replies on one budget count each other\'s unlogged spend', async () => {
    const db = await testDb()
    const step = Number(costOf('claude-haiku-5-5', 1000, 500))
    await db.update(projects).set({ aiBudgetUsd: '1.00' }).where(eq(projects.id, projectId))
    // 2.5 steps left: alone, a reply passes its second step check (1 spent + 1 next = 2).
    await db.insert(aiCalls).values({ projectId, job: 'fast', provider: 'anthropic', model: 'x', costUsd: (1 - step * 2.5).toFixed(6), ok: true })
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    let waiting!: () => void
    const inTool = new Promise<void>((r) => (waiting = r))
    const hold = tool({ inputSchema: z.object({}), execute: async () => (waiting(), await gate, { ok: true }) })
    const modelA = scriptedModel('claude-haiku-5-5', [{ toolCalls: [{ name: 'echo', input: { text: 'a' } }] }, { toolCalls: [{ name: 'hold', input: {} }] }, { text: 'A done' }])
    const modelB = scriptedModel('claude-haiku-5-5', [{ toolCalls: [{ name: 'echo', input: { text: 'b' } }] }, { text: 'B wrapped up' }])
    const g = await gateway(mockModels({ fast: modelA }))
    const a = g.chat({ job: 'fast', billing: { projectId }, system: 's', messages, tools: { echo, hold }, maxSteps: 30, limits })
    await inTool
    // A has spent one step and holds it, unlogged: B's second step would pass the budget.
    ;(g as unknown as { deps: { models: { fast: unknown } } }).deps.models.fast = modelB
    const b = await g.chat({ job: 'fast', billing: { projectId }, system: 's', messages, tools: { echo }, maxSteps: 30, limits })
    expect(b).toMatchObject({ stop: 'budget_limit', text: 'B wrapped up' })
    release()
    await a
    expect((g as unknown as { inflight: Map<string, unknown> }).inflight.size).toBe(0)
  })

  it('trims earlier tool results: later steps do not resend them in full', async () => {
    const big = tool({ inputSchema: z.object({ n: z.number() }), execute: async ({ n }) => ({ n, data: 'x'.repeat(5000) }) })
    const model = scriptedModel('claude-haiku-5-5', [
      { toolCalls: [{ name: 'big', input: { n: 1 } }] },
      { toolCalls: [{ name: 'big', input: { n: 2 } }] },
      { toolCalls: [{ name: 'big', input: { n: 3 } }] },
      { text: 'done' },
    ])
    const g = await gateway(mockModels({ fast: model }))
    await g.chat({ job: 'fast', billing: { department: true }, system: 's', messages, tools: { big }, maxSteps: 30, limits })
    const last = JSON.stringify(model.doStreamCalls[3]!.prompt)
    expect(last).toContain('[trimmed: an earlier result')
    // The last two results stay whole.
    expect(last.split('x'.repeat(5000)).length - 1).toBe(2)
  })

  it('streams progress events: steps, tool calls and results, text', async () => {
    const model = scriptedModel('claude-haiku-5-5', [{ toolCalls: [{ name: 'echo', input: { text: 'a' } }] }, { text: 'final' }])
    const g = await gateway(mockModels({ fast: model }))
    const events: ChatEvent[] = []
    await g.chat({ job: 'fast', billing: { department: true }, system: 's', messages, tools: { echo }, maxSteps: 5, limits, onEvent: (e) => events.push(e) })
    const types = events.map((e) => e.type)
    expect(types).toEqual(['step-start', 'tool-call', 'tool-result', 'step-end', 'step-start', 'text', 'step-end'])
    expect(events[1]).toMatchObject({ type: 'tool-call', name: 'echo', input: { text: 'a' } })
    expect(events[2]).toMatchObject({ type: 'tool-result', ok: true })
  })

  it('a throwing progress listener never breaks the run', async () => {
    const model = scriptedModel('claude-haiku-5-5', [{ text: 'ok' }])
    const g = await gateway(mockModels({ fast: model }))
    const out = await g.chat({ job: 'fast', billing: { department: true }, system: 's', messages, tools: {}, maxSteps: 5, limits, onEvent: () => { throw new Error('x') } })
    expect(out.text).toBe('ok')
  })

  it('a hung run is stopped past the grace period: no answer but no throw, logged as a timeout in both logs', async () => {
    const hang = tool({ inputSchema: z.object({}), execute: (_i, { abortSignal }) => new Promise((_r, reject) => abortSignal?.addEventListener('abort', () => reject(new Error('aborted')))) })
    const model = scriptedModel('claude-haiku-5-5', [{ toolCalls: [{ name: 'hang', input: {} }] }, { text: 'never' }])
    const g = await gateway(mockModels({ fast: model }))
    const out = await g.chat({ feature: 'secretary', job: 'fast', billing: { department: true }, system: 's', messages, tools: { hang }, maxSteps: 5, limits: { seconds: 0.01, graceMs: 50, wrapUp: wrapUpNote } })
    expect(out).toMatchObject({ text: '', stop: 'timeout', failure: { errorClass: 'timeout' } })
    const db = await testDb()
    const [row] = await db.select().from(aiCalls)
    expect(row).toMatchObject({ ok: false, error: 'timeout', stopReason: 'timeout' })
    const [f] = await db.select().from(aiFailures)
    expect(f).toMatchObject({ id: out.failureId, errorClass: 'timeout', steps: 1, stopReason: 'timeout' })
  })
})

describe('reasoning per provider', () => {
  it('knows which models reason', () => {
    expect(reasoningKind('anthropic', 'claude-sonnet-4-5')).toBe('anthropic')
    expect(reasoningKind('anthropic', 'claude-opus-5-5')).toBe('anthropic')
    expect(reasoningKind('anthropic', 'claude-3-7-sonnet-latest')).toBe('anthropic')
    expect(reasoningKind('anthropic', 'claude-3-5-haiku-latest')).toBeNull()
    expect(reasoningKind('openai', 'gpt-5-mini')).toBe('openai')
    expect(reasoningKind('openai', 'o4-mini')).toBe('openai')
    expect(reasoningKind('openai', 'gpt-4o')).toBeNull()
    expect(reasoningKind('openai', 'gpt-5-chat-latest')).toBeNull()
    // OpenRouter takes its unified `reasoning` parameter for every model (1.47.1).
    expect(reasoningKind('openrouter', 'anthropic/claude-sonnet-4.5')).toBe('openrouter')
    expect(reasoningKind('openrouter', '~deepseek/deepseek-pro-latest')).toBe('openrouter')
    expect(reasoningKind('vllm', 'qwen3')).toBeNull()
    // Only summaries are shown: Claude 3.7 Sonnet returns its raw thinking.
    expect(reasoningSummarized('anthropic', 'claude-3-7-sonnet-latest')).toBe(false)
    expect(reasoningSummarized('anthropic', 'claude-sonnet-4-5')).toBe(true)
    expect(reasoningSummarized('openai', 'o4-mini')).toBe(true)
    expect(reasoningSummarized('openrouter', 'deepseek/deepseek-r1')).toBe(false)
  })

  it('sends the level capped by the provider; nothing when the model has none or the level is off', async () => {
    const model = scriptedModel('claude-haiku-5-5', [{ text: 'a' }])
    const g = await gateway({ ...mockModels({ fast: model }), reasoning: { fast: 'low' }, reasoningKinds: { fast: 'anthropic' } })
    const out = await g.chat({ job: 'fast', billing: { department: true }, system: 's', messages, tools: {}, maxSteps: 2, reasoning: 'high' })
    expect(out.reasoning).toBe('low')
    expect(model.doStreamCalls[0]!.reasoning).toBe('low')

    await g.chat({ job: 'fast', billing: { department: true }, system: 's', messages, tools: {}, maxSteps: 2, reasoning: 'off' })
    expect(model.doStreamCalls[1]!.reasoning).toBeUndefined()

    const plain = scriptedModel('llama', [{ text: 'a' }])
    const g2 = await gateway(mockModels({ fast: plain }))
    const out2 = await g2.chat({ job: 'fast', billing: { department: true }, system: 's', messages, tools: {}, maxSteps: 2, reasoning: 'high' })
    expect(out2.reasoning).toBe('off')
    expect(plain.doStreamCalls[0]!.reasoning).toBeUndefined()
  })

  it('OpenAI reasoning uses its reasoning model with store off and summaries', async () => {
    const chat = scriptedModel('gpt-5-mini', [{ text: 'chat' }])
    const responses = scriptedModel('gpt-5-mini', [{ text: 'responses' }])
    const g = await gateway({ ...mockModels({ fast: chat }), reasoning: { fast: 'high' }, reasoningKinds: { fast: 'openai' }, reasoningModels: { fast: responses } })
    const out = await g.chat({ job: 'fast', billing: { department: true }, system: 's', messages, tools: {}, maxSteps: 2, reasoning: 'medium' })
    expect(out.text).toBe('responses')
    expect(chat.doStreamCalls).toHaveLength(0)
    expect(responses.doStreamCalls[0]!.providerOptions).toMatchObject({ openai: { store: false, reasoningSummary: 'auto' } })
  })

  it('forwards reasoning text but never empty (redacted / encrypted) reasoning', async () => {
    const chunks = [
      { type: 'stream-start', warnings: [] },
      { type: 'reasoning-start', id: 'r1' },
      { type: 'reasoning-delta', id: 'r1', delta: 'Checking the knowledge first.' },
      { type: 'reasoning-end', id: 'r1' },
      { type: 'reasoning-start', id: 'r2', providerMetadata: { anthropic: { redactedData: 'xyz' } } },
      { type: 'reasoning-end', id: 'r2' },
      { type: 'text-start', id: 't' },
      { type: 'text-delta', id: 't', delta: 'answer' },
      { type: 'text-end', id: 't' },
      { type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 10, noCache: 10 }, outputTokens: { total: 5, text: 5 } } },
    ]
    const model = new MockLanguageModelV4({
      modelId: 'claude-haiku-5-5',
      doStream: async () => ({ stream: new ReadableStream({ start: (c) => { for (const ch of chunks) c.enqueue(ch as never); c.close() } }) }),
    })
    const g = await gateway(mockModels({ fast: model }))
    const events: ChatEvent[] = []
    await g.chat({ job: 'fast', billing: { department: true }, system: 's', messages, tools: {}, maxSteps: 2, onEvent: (e) => events.push(e) })
    expect(events.filter((e) => e.type === 'reasoning')).toEqual([{ type: 'reasoning', delta: 'Checking the knowledge first.' }])

    // A model whose reasoning is raw thinking: nothing is forwarded.
    const raw = new MockLanguageModelV4({
      modelId: 'claude-3-7-sonnet-latest',
      doStream: async () => ({ stream: new ReadableStream({ start: (c) => { for (const ch of chunks) c.enqueue(ch as never); c.close() } }) }),
    })
    const g2 = await gateway({ ...mockModels({ fast: raw }), reasoningShown: { fast: false } })
    const rawEvents: ChatEvent[] = []
    const out = await g2.chat({ job: 'fast', billing: { department: true }, system: 's', messages, tools: {}, maxSteps: 2, onEvent: (e) => rawEvents.push(e) })
    expect(out.text).toBe('answer')
    expect(rawEvents.some((e) => e.type === 'reasoning')).toBe(false)
  })
})

describe('progress tracker', () => {
  const ids = { personId: '00000000-0000-4000-8000-000000000001', conversationId: '00000000-0000-4000-8000-000000000002', triggerId: '00000000-0000-4000-8000-000000000003' }

  function tracker(generic = false) {
    const sent: LiveEvent[] = []
    const t = new ProgressTracker({ bus: { publish: (e) => sent.push(e) }, ...ids, generic })
    return { t, sent, last: () => sent.at(-1)!.payload as unknown as ChatProgress }
  }

  it('labels steps in Thai and sends them to the asker only', () => {
    const { t, sent, last } = tracker()
    t.onEvent({ type: 'step-start', step: 0 })
    t.onEvent({ type: 'tool-call', id: 'c1', name: 'search_code', input: { repo: 'his-ui', query: 'PhysicalExam' } })
    expect(sent.at(-1)).toMatchObject({ type: 'chat.progress', personId: ids.personId, conversationId: null })
    expect(last()).toMatchObject({ phase: 'working', steps: [{ kind: 'code', label: 'ค้นโค้ด his-ui: PhysicalExam', status: 'running' }] })
    t.onEvent({ type: 'tool-result', id: 'c1', name: 'search_code', ok: true, output: [{ path: 'a' }, { path: 'b' }] })
    expect(last().steps[0]).toMatchObject({ status: 'done', label: 'ค้นโค้ด his-ui: PhysicalExam · พบ 2' })
    t.setPlan([{ text: 'หาไฟล์', status: 'done' }, { text: 'ตรวจคำตอบ', status: 'pending' }])
    expect(last().plan).toHaveLength(2)
    t.done()
    expect(last().phase).toBe('done')
  })

  it('the plan tool feeds the tracker and is not a step', async () => {
    const { t, last } = tracker()
    const { update_plan } = planTool((items) => t.setPlan(items))
    t.onEvent({ type: 'tool-call', id: 'p', name: 'update_plan', input: {} })
    await update_plan!.execute!({ items: [{ text: 'อ่าน knowledge', status: 'in_progress' }] }, { toolCallId: 'p', messages: [] } as never)
    expect(last()).toMatchObject({ plan: [{ text: 'อ่าน knowledge', status: 'in_progress' }], steps: [] })
  })

  it('requester-visible threads get generic labels and no reasoning; the trace drops running steps', () => {
    const { t, last } = tracker(true)
    t.onEvent({ type: 'tool-call', id: 'c1', name: 'read_file', input: { repo: 'r', path: 'secret/path.ts' } })
    t.onEvent({ type: 'reasoning', delta: 'private thoughts' })
    expect(last()).toMatchObject({ steps: [{ label: 'อ่านไฟล์' }], reasoning: null })
    t.setPlan([{ text: 'อ่านบันทึกภายใน INTERNAL-7788', status: 'done' }, { text: 'ตอบผู้ขอ', status: 'pending' }])
    const trace = t.trace({ steps: 1, toolCalls: 1, inputTokens: 1, outputTokens: 1, ms: 1, stop: 'time_limit', reasoning: 'off' }, false)
    expect(trace.steps[0]!.status).toBe('failed')
    expect(trace.reasoning).toBeNull()
    // The kept plan has its shape only: the model writes it from internal context.
    expect(trace.plan).toEqual([{ text: 'ขั้นที่ 1', status: 'done' }, { text: 'ขั้นที่ 2', status: 'pending' }])
    expect(JSON.stringify(trace)).not.toContain('INTERNAL')
    expect(genericPlan([])).toEqual([])
  })

  it('the answer text is the last step\'s; reasoning kept in the trace only when asked', () => {
    const { t, last } = tracker()
    t.onEvent({ type: 'step-start', step: 0 })
    t.onEvent({ type: 'reasoning', delta: 'think' })
    t.onEvent({ type: 'text', delta: 'let me check' })
    t.onEvent({ type: 'tool-call', id: 'x', name: 'web_search', input: { query: 'q' } })
    t.onEvent({ type: 'step-start', step: 1 })
    t.onEvent({ type: 'text', delta: 'final' })
    t.done()
    expect(last()).toMatchObject({ text: 'final', reasoning: 'think' })
    expect(t.trace({ steps: 2, toolCalls: 1, inputTokens: 1, outputTokens: 1, ms: 1, stop: 'answered', reasoning: 'low' }, true).reasoning).toBe('think')
  })

  it('labels known tools and falls back for others', () => {
    expect(stepLabel('read_file', { repo: 'his-ui', path: 'src/a.ts', startLine: 10, endLine: 40 }).label).toBe('อ่านไฟล์ his-ui/src/a.ts (บรรทัด 10-40)')
    expect(stepLabel('search_knowledge', { query: 'N-04 login' }).label).toBe('ค้น knowledge: N-04 login')
    expect(stepLabel('fetch_url', { url: 'https://example.org/x?y' }).label).toBe('อ่านหน้าเว็บ example.org')
    expect(stepLabel('set_away', { startDate: '2026-12-24' })).toEqual({ kind: 'calendar', label: 'บันทึกช่วงไม่อยู่' })
    expect(stepLabel('mystery', {})).toEqual({ kind: 'tool', label: 'ใช้เครื่องมือ' })
  })

  it('fallback answer lists what is left, in the person\'s language', () => {
    const plan = [{ text: 'อ่านโค้ด', status: 'done' as const }, { text: 'เทียบเอกสาร', status: 'pending' as const }]
    expect(fallbackAnswer(plan, 'time_limit', true)).toContain('เทียบเอกสาร')
    expect(fallbackAnswer(plan, 'time_limit', true)).not.toContain('อ่านโค้ด')
    expect(fallbackAnswer([], 'step_limit', false)).toContain('step limit')
    expect(fallbackAnswer(plan, 'timeout', true)).toContain('ใช้เวลานานเกินไป')
    // Threads a requester reads: how much is left, never the plan's text.
    const generic = fallbackAnswer(plan, 'step_limit', true, true)
    expect(generic).toContain('ยังเหลืออีก 1 ขั้น')
    expect(generic).not.toContain('เทียบเอกสาร')
  })

  it('trimToolResults cuts all but the last tool messages, leaving the rest alone', () => {
    const toolMsg = (id: string, value: string): ModelMessage => ({ role: 'tool', content: [{ type: 'tool-result', toolCallId: id, toolName: 'x', output: { type: 'text', value } }] })
    const long = 'y'.repeat(3000)
    const msgs: ModelMessage[] = [{ role: 'user', content: long }, toolMsg('1', long), toolMsg('2', long), toolMsg('3', long)]
    const out = trimToolResults(msgs, 2, 100)
    expect(out[0]).toBe(msgs[0])
    expect(JSON.stringify(out[1])).toContain('[trimmed: an earlier result, 3000 characters]')
    expect(out[2]).toBe(msgs[2])
    expect(out[3]).toBe(msgs[3])
    expect(trimToolResults(msgs.slice(0, 3), 2, 100)).toEqual(msgs.slice(0, 3))
  })
})

// keep the helper import used (turnStream is shared with other tests)
void turnStream
