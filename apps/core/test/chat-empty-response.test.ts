import { tool, type ModelMessage } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { loadConfig } from '../src/config.js'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { AiFailed, AiGateway, costOf, outputLimit, REASONING_OUTPUT_ROOM, runDiagnostics, withoutEmptyTail, type ChatEvent } from '../src/ai/gateway.js'
import { buildModels } from '../src/ai/models.js'
import { aiCalls, aiFailures, projects } from '../src/db/schema.js'
import { SECRETARY_MAX_OUTPUT_TOKENS } from '../src/secretary/chat.js'
import { wrapUpNote } from '../src/secretary/agentic.js'
import { turnStream } from './ai-mocks.js'
import { mockModels, resetDb, testDb, testDeps } from './helpers.js'

/**
 * 1.47.1: a long, many-part chat question failed with "empty output". The model spent the whole output limit
 * thinking (DeepSeek through OpenRouter returns its thinking in a separate `reasoning` field and counts it against
 * `max_tokens`), the last step had no text, and the run threw `empty_output` with nothing in the failure log to say
 * why. These tests replay the step shapes that end that way.
 */

const messages: ModelMessage[] = [{ role: 'user', content: 'ช่วยวางแผนปรับปรุงหน้าลงทะเบียน สิทธิ์การรักษา และหน้าการเงิน 5 ข้อ' }]
const echo = tool({ description: 'Echo', inputSchema: z.object({ text: z.string() }), execute: async ({ text }) => ({ echoed: text }) })
const limits = { seconds: 120, wrapUp: wrapUpNote }

type Chunk = Record<string, unknown>
const streamOf = (chunks: Chunk[]) =>
  new ReadableStream<never>({
    start(c) {
      for (const ch of chunks) c.enqueue(ch as never)
      c.close()
    },
  })
const usage = (i: number, o: number, reasoning?: number) => ({
  inputTokens: { total: i, noCache: i },
  outputTokens: { total: o, text: reasoning === undefined ? o : o - reasoning, reasoning },
})

/** A step that only thinks (no answer text) and ends as `finish` (the output limit by default). */
function reasoningOnly(finish = 'length', out = 4000): ReadableStream<never> {
  return streamOf([
    { type: 'stream-start', warnings: [] },
    { type: 'response-metadata', modelId: 'deepseek/deepseek-pro-20261120' },
    { type: 'reasoning-start', id: 'r' },
    { type: 'reasoning-delta', id: 'r', delta: 'ข้อ 1 สิทธิ์หลัก… ข้อ 2 การรวมบิล… '.repeat(20) },
    { type: 'reasoning-end', id: 'r' },
    { type: 'finish', finishReason: { unified: finish, raw: finish }, usage: usage(9000, out, out) },
  ])
}

/** Answer text that ends as `finish`. */
function answer(text: string, finish = 'stop'): ReadableStream<never> {
  return streamOf([
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 't' },
    { type: 'text-delta', id: 't', delta: text },
    { type: 'text-end', id: 't' },
    { type: 'finish', finishReason: { unified: finish, raw: finish }, usage: usage(9500, 800) },
  ])
}

/** A model that plays the given streams in order (the last one repeats). */
function playing(streams: (() => ReadableStream<never>)[], modelId = 'deepseek/deepseek-pro') {
  let n = 0
  return new MockLanguageModelV4({ modelId, doStream: async () => ({ stream: streams[Math.min(n++, streams.length - 1)]!() }) })
}

async function gateway(models = mockModels()) {
  const deps = await testDeps()
  return new AiGateway({ db: deps.db, bus: deps.bus, models, config: deps.config })
}

beforeEach(async () => {
  await resetDb(await testDb())
})

describe('a chat run whose last step has no answer text', () => {
  it('a step that only reasoned until the output limit gets an extra answer step: tools off, thinking low, the answer is used', async () => {
    const db = await testDb()
    const model = playing([() => reasoningOnly('length'), () => answer('แผน 5 ข้อ: …')])
    const g = await gateway({ ...mockModels({ fast: model }), reasoning: { fast: 'high' }, reasoningKinds: { fast: 'anthropic' } })
    const events: ChatEvent[] = []
    const out = await g.chat({
      job: 'fast',
      billing: { department: true },
      system: 'SYS',
      messages,
      tools: { echo },
      maxSteps: 30,
      maxOutputTokens: SECRETARY_MAX_OUTPUT_TOKENS,
      reasoning: 'medium',
      limits,
      onEvent: (e) => events.push(e),
    })
    expect(out).toMatchObject({ text: 'แผน 5 ข้อ: …', stop: 'answered', steps: 2, truncated: false, failure: null })
    expect(model.doStreamCalls).toHaveLength(2)
    // The run's steps had room for thinking beyond the answer's 4000 tokens.
    expect(model.doStreamCalls[0]!.maxOutputTokens).toBe(SECRETARY_MAX_OUTPUT_TOKENS + REASONING_OUTPUT_ROOM.medium)
    expect(model.doStreamCalls[0]!.reasoning).toBe('medium')
    // The answer step: tools off, thinking at its lowest, the instruction to answer now.
    const extra = model.doStreamCalls[1]!
    expect(extra.toolChoice).toEqual({ type: 'none' })
    expect(extra.reasoning).toBe('none')
    expect(extra.maxOutputTokens).toBe(SECRETARY_MAX_OUTPUT_TOKENS + REASONING_OUTPUT_ROOM.low)
    const system = extra.prompt.find((m) => m.role === 'system') as { content: string }
    expect(system.content).toContain('SYS')
    expect(system.content).toContain('ANSWER NOW')
    // The empty reasoning-only turn is not resent: the step goes on from the person's message.
    expect(extra.prompt.at(-1)!.role).toBe('user')
    // The answer streams like any other step.
    expect(events.filter((e) => e.type === 'step-start')).toHaveLength(2)
    expect(events.filter((e) => e.type === 'text').map((e) => (e as { delta: string }).delta).join('')).toBe('แผน 5 ข้อ: …')
    const [row] = await db.select().from(aiCalls)
    expect(row).toMatchObject({ ok: true, steps: 2, inputTokens: 18500, outputTokens: 4800 })
  })

  it('tool calls then an empty last step: the answer step continues from the tool results', async () => {
    const model = playing([
      () => turnStream({ text: 'ขอตรวจสอบก่อน', toolCalls: [{ name: 'echo', input: { text: 'a' } }] }),
      () => reasoningOnly('stop', 300),
      () => answer('สรุป: …'),
    ])
    const g = await gateway(mockModels({ fast: model }))
    const out = await g.chat({ job: 'fast', billing: { department: true }, system: 's', messages, tools: { echo }, maxSteps: 30, limits })
    expect(out).toMatchObject({ text: 'สรุป: …', stop: 'answered', steps: 3 })
    expect(model.doStreamCalls[2]!.prompt.at(-1)!.role).toBe('tool')
    // Reasoning off for the run: no reasoning option on the answer step either.
    expect(model.doStreamCalls[2]!.reasoning).toBeUndefined()
  })

  it('an answer cut at the output limit is returned, marked truncated', async () => {
    const model = playing([() => answer('ข้อ 1 … ข้อ 2 … ข้อ', 'length')])
    const g = await gateway(mockModels({ fast: model }))
    const out = await g.chat({ job: 'fast', billing: { department: true }, system: 's', messages, tools: { echo }, maxSteps: 30, limits })
    expect(out).toMatchObject({ text: 'ข้อ 1 … ข้อ 2 … ข้อ', truncated: true })
    expect(model.doStreamCalls).toHaveLength(1)
  })

  it('the answer step cut at the limit is still an answer, marked truncated', async () => {
    const model = playing([() => reasoningOnly('length'), () => answer('ส่วนแรก…', 'length')])
    const g = await gateway(mockModels({ fast: model }))
    const out = await g.chat({ job: 'fast', billing: { department: true }, system: 's', messages, tools: { echo }, maxSteps: 30, limits })
    expect(out).toMatchObject({ text: 'ส่วนแรก…', truncated: true })
  })

  it('no answer even then, but text along the way: that partial text, marked truncated, never a failure', async () => {
    const db = await testDb()
    const model = playing([
      () => turnStream({ text: 'กำลังดูข้อกำหนดของสิทธิ์การรักษา', toolCalls: [{ name: 'echo', input: { text: 'a' } }] }),
      () => reasoningOnly('length'),
    ])
    const g = await gateway(mockModels({ fast: model }))
    const out = await g.chat({ job: 'fast', billing: { department: true }, system: 's', messages, tools: { echo }, maxSteps: 30, limits })
    expect(out).toMatchObject({ text: 'กำลังดูข้อกำหนดของสิทธิ์การรักษา', truncated: true, failure: null })
    expect(await db.select().from(aiFailures)).toHaveLength(0)
  })

  it('nothing at all: empty_output, and the failure log says why (steps, finish reasons, reasoning tokens, limit, served model)', async () => {
    const db = await testDb()
    const model = playing([() => reasoningOnly('length')])
    const g = await gateway({ ...mockModels({ fast: model }), reasoning: { fast: 'high' }, reasoningKinds: { fast: 'openrouter' } })
    const err = await g
      .chat({ feature: 'secretary', job: 'fast', billing: { department: true }, system: 's', messages, tools: { echo }, maxSteps: 30, maxOutputTokens: 4000, reasoning: 'high', limits })
      .catch((e) => e)
    expect(err).toBeInstanceOf(AiFailed)
    expect(err.reason).toBe('empty_output')
    expect(err.run).toMatchObject({ steps: 2, stopReason: 'answered' })
    const [call] = await db.select().from(aiCalls)
    expect(call).toMatchObject({ ok: false, error: 'empty_output', steps: 2, inputTokens: 18000, outputTokens: 8000 })
    const [f] = await db.select().from(aiFailures)
    expect(f).toMatchObject({ feature: 'secretary', errorClass: 'empty_output', steps: 2, stopReason: 'answered', provider: 'anthropic' })
    expect(f!.message).toContain('no answer text after 2 step(s)')
    expect(f!.message).toContain('reasoning-only/length')
    expect(f!.message).toContain('reasoning 8000')
    expect(f!.message).toContain(`max output ${4000 + REASONING_OUTPUT_ROOM.high} per step, reasoning high`)
    expect(f!.message).toContain('served by deepseek/deepseek-pro-20261120')
    expect(f!.message).toContain('answer step: reasoning-only/length')
  })

  it('a failing answer step is reported in the log, and the run fails as before', async () => {
    const db = await testDb()
    let n = 0
    const model = new MockLanguageModelV4({
      modelId: 'm',
      doStream: async () => {
        if (n++ === 0) return { stream: reasoningOnly('length') }
        throw Object.assign(new Error('upstream 502'), { statusCode: 502 })
      },
    })
    const g = await gateway(mockModels({ fast: model }))
    await expect(g.chat({ job: 'fast', billing: { department: true }, system: 's', messages, tools: { echo }, maxSteps: 30, limits })).rejects.toMatchObject({ reason: 'empty_output' })
    const [f] = await db.select().from(aiFailures)
    expect(f!.message).toContain('answer step: failed (')
    expect(f!.message).toContain('upstream 502')
  })

  it('never past the AI budget: a run stopped by the budget gets no extra step', async () => {
    const db = await testDb()
    const [p] = await db.insert(projects).values({ name: 'P', aiBudgetUsd: '1.00' }).returning()
    const step = Number(costOf('claude-haiku-5-5', 1000, 500))
    await db.insert(aiCalls).values({ projectId: p!.id, job: 'fast', provider: 'anthropic', model: 'x', costUsd: (1 - step * 1.5).toFixed(6), ok: true })
    const model = playing([() => turnStream({ toolCalls: [{ name: 'echo', input: { text: 'a' } }] }), () => reasoningOnly('stop', 10)])
    const g = await gateway(mockModels({ fast: model }))
    const out = await g.chat({ job: 'fast', billing: { projectId: p!.id }, system: 's', messages, tools: { echo }, maxSteps: 30, limits })
    expect(out.stop).toBe('budget_limit')
    expect(out.text).toBe('')
    // The tool step and the wrap-up step: no third call.
    expect(model.doStreamCalls).toHaveLength(2)
  })

  it('helpers: the output limit adds room per reasoning level; empty assistant turns are dropped from the tail', () => {
    expect(outputLimit(4000, 'off')).toBe(4000)
    expect(outputLimit(4000, 'high')).toBe(4000 + REASONING_OUTPUT_ROOM.high)
    expect(outputLimit(undefined, 'high')).toBeUndefined()
    const tail: ModelMessage[] = [
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: '1', toolName: 'echo', input: {} }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: '1', toolName: 'echo', output: { type: 'text', value: 'x' } }] },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'thinking' }] },
      { role: 'assistant', content: '' },
    ]
    expect(withoutEmptyTail(tail).map((m) => m.role)).toEqual(['assistant', 'tool'])
    expect(runDiagnostics({ steps: [], inputTokens: 0, outputTokens: 0, maxOutputTokens: undefined, reasoning: 'off', servedModel: null, answerStep: null })).toBe(
      'no answer text after 0 step(s); steps: none; tokens in 0 out 0; max output default per step, reasoning off',
    )
  })
})

describe('OpenRouter / DeepSeek through the OpenAI-compatible client', () => {
  const sse = (chunks: unknown[]) =>
    new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  const chunk = (delta: Record<string, unknown>, finish: string | null = null, extra: Record<string, unknown> = {}) => ({
    id: 'gen-1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'deepseek/deepseek-pro-20261120',
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...extra,
  })
  let bodies: Record<string, unknown>[]

  beforeEach(() => {
    bodies = []
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function openRouterModels() {
    const cfg = {
      ...loadConfig({ DATABASE_URL: 'postgres://x', S3_ACCESS_KEY: 'k', S3_SECRET_KEY: 's' } as NodeJS.ProcessEnv),
      aiProviders: [{ id: 'or', name: 'OpenRouter', type: 'openrouter' as const, baseUrl: null, enabled: true, reasoning: 'high' as const }],
      aiProviderKeys: JSON.stringify({ or: 'placeholder-openrouter-key' }),
      aiModelDraft: 'or:deepseek/deepseek-v4.1-flash',
      aiModelFast: 'or:~deepseek/deepseek-pro-latest',
      aiEmbeddingModel: undefined,
    }
    return buildModels(cfg, () => {})
  }

  it('builds the fast job on the compatible client with OpenRouter reasoning; raw thinking is never shown', () => {
    const m = openRouterModels()
    expect(m.ids.fast).toBe('or:~deepseek/deepseek-pro-latest')
    expect((m.fast as { provider: string }).provider).toBe('openrouter.chat')
    expect(m.reasoning).toEqual({ draft: 'high', fast: 'high', deep: 'high' })
    expect(m.reasoningKinds).toEqual({ draft: 'openrouter', fast: 'openrouter', deep: 'openrouter' })
    expect(m.reasoningShown).toEqual({ draft: false, fast: false, deep: false })
  })

  it('replays the failure: thinking only in `reasoning`, cut at max_tokens, then the answer step answers', async () => {
    const replies = [
      // Step 1: DeepSeek thinks (OpenRouter's `reasoning` field, empty content) until max_tokens.
      sse([
        chunk({ role: 'assistant', content: '', reasoning: 'ผู้ใช้ถามเรื่อง T-HIS 5 ข้อ… ' }),
        chunk({ content: '', reasoning: 'ข้อ 3 เพดานการจ่ายตามหมวด… ' }),
        chunk({}, 'length', { usage: { prompt_tokens: 9000, completion_tokens: 16000, completion_tokens_details: { reasoning_tokens: 16000 } } }),
      ]),
      // The answer step.
      sse([chunk({ role: 'assistant', content: 'แผนงาน 5 ข้อ…' }), chunk({}, 'stop', { usage: { prompt_tokens: 9100, completion_tokens: 900 } })]),
    ]
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)))
        return replies.shift()!
      }),
    )
    const g = await gateway(openRouterModels())
    const out = await g.chat({
      job: 'fast',
      billing: { department: true },
      system: 's',
      messages,
      tools: { echo },
      maxSteps: 30,
      maxOutputTokens: SECRETARY_MAX_OUTPUT_TOKENS,
      reasoning: 'medium',
      limits,
    })
    expect(out).toMatchObject({ text: 'แผนงาน 5 ข้อ…', steps: 2, reasoning: 'medium', truncated: false })
    expect(out.usage).toEqual({ inputTokens: 18100, outputTokens: 16900 })
    // The run's request: OpenRouter's reasoning effort and room for thinking; the `~` alias is sent as is.
    expect(bodies[0]).toMatchObject({ model: '~deepseek/deepseek-pro-latest', max_tokens: 16000, reasoning: { effort: 'medium' } })
    expect(bodies[0]).not.toHaveProperty('reasoning_effort')
    // The answer step: tools declared but not callable, thinking low.
    expect(bodies[1]).toMatchObject({ tool_choice: 'none', max_tokens: 8000, reasoning: { effort: 'low' } })
    expect((bodies[1]!.messages as { role: string }[]).at(-1)!.role).toBe('user')
  })

  it('sends DeepSeek its own reasoning back on tool steps (thinking mode with tools needs it)', async () => {
    const replies = [
      sse([
        chunk({ role: 'assistant', content: '', reasoning: 'ต้องดูข้อมูลก่อน' }),
        chunk({ tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'echo', arguments: '{"text":"a"}' } }] }),
        chunk({}, 'tool_calls', { usage: { prompt_tokens: 100, completion_tokens: 20 } }),
      ]),
      sse([chunk({ role: 'assistant', content: 'เสร็จแล้ว' }), chunk({}, 'stop', { usage: { prompt_tokens: 150, completion_tokens: 5 } })]),
    ]
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)))
        return replies.shift()!
      }),
    )
    const g = await gateway(openRouterModels())
    const out = await g.chat({ job: 'fast', billing: { department: true }, system: 's', messages, tools: { echo }, maxSteps: 30, limits })
    expect(out.text).toBe('เสร็จแล้ว')
    const assistant = (bodies[1]!.messages as { role: string; reasoning_content?: string; tool_calls?: unknown[] }[]).find((m) => m.role === 'assistant')
    expect(assistant).toMatchObject({ reasoning_content: 'ต้องดูข้อมูลก่อน' })
    expect(assistant!.tool_calls).toHaveLength(1)
  })
})
