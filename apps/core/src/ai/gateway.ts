import { embedMany, isStepCount, Output, streamText, type ModelMessage, type ToolSet } from 'ai'
import { AiErrorClass, type AiUsage, type WebSearchResult } from '@yoda/shared'
import { providerErrorClass, recordAiFailure } from './failures.js'
import { and, eq, gte, inArray, isNull, sql, type SQL } from 'drizzle-orm'
import type { ZodType, ZodTypeDef } from 'zod'
import type { Config } from '../config.js'
import type { Db, Tx } from '../db/client.js'
import type { JobQueue } from '../jobs/queue.js'
import { aiCalls, events, people, projects } from '../db/schema.js'
import type { LiveBus } from '../live/bus.js'
import { notify } from '../notifications/service.js'
import { recordEvent, runWork } from '../work/context.js'
import { EMBEDDING_DIMENSIONS, parseModelId, type AiJob, type ModelJob, type ModelSet } from './models.js'
import prices from './prices.json' with { type: 'json' }
import searchPrices from './search-prices.json' with { type: 'json' }

export class AiRefused extends Error {
  /** The AI failure log's row for this refusal (1.40), when it was recorded. */
  failureId: string | null = null
  constructor(public reason: 'no_ai' | 'budget_exceeded' | 'unpriced_model') {
    super(reason)
    this.name = 'AiRefused'
  }
  get errorClass(): AiErrorClass {
    return this.reason
  }
}

export class AiFailed extends Error {
  /** The AI failure log's row for this failure (1.40), when it was recorded. */
  failureId: string | null = null
  constructor(
    public reason: string,
    message?: string,
    /** The provider's error (never logged as is: it may carry the request). */
    public providerError?: unknown,
  ) {
    super(message ?? reason)
    this.name = 'AiFailed'
  }
  /** The failure log's stable class. */
  get errorClass(): AiErrorClass {
    if (this.reason === 'provider_error') return providerErrorClass(this.providerError ?? this.message)
    return (AiErrorClass.options as readonly string[]).includes(this.reason) ? (this.reason as AiErrorClass) : 'provider_error'
  }
}

/** Who called (the failure log's feature, 1.40) and the conversation, if any. */
export type CallSite = { feature?: string; conversationId?: string | null }

/**
 * Loggable one-line summary of an error. Never log AI SDK error objects themselves: they carry the request
 * body (project content) and response details.
 */
export function errorSummary(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  const status = (err as { statusCode?: unknown }).statusCode
  return `${err.name}${typeof status === 'number' ? ` (${status})` : ''}: ${err.message}`
}

const MONTH_START = sql`date_trunc('month', now() at time zone 'Asia/Bangkok') at time zone 'Asia/Bangkok'`
const WARN_RATIO = 0.8

const warnedModels = new Set<string>()

/** Max texts per provider embedding call (each batch is its own ai_calls row). */
export const EMBED_BATCH_SIZE = 64

const priceOf = (model: string) =>
  (prices as Record<string, { inputPerMTok: number; outputPerMTok: number } | undefined>)[model]

export const isPriced = (model: string): boolean => priceOf(model) !== undefined

/** Without a queue (tests) the gateway only records events and portal notifications; it never enqueues jobs. */
const NO_JOBS = {
  send: async (): Promise<void> => {
    throw new Error('AiGateway does not enqueue jobs')
  },
}

export function costOf(model: string, inputTokens: number, outputTokens: number): string | null {
  const p = priceOf(model)
  if (!p) {
    if (!warnedModels.has(model)) {
      warnedModels.add(model)
      console.warn(`ai: no price for model "${model}"; cost_usd will be null`)
    }
    return null
  }
  return ((inputTokens * p.inputPerMTok + outputTokens * p.outputPerMTok) / 1_000_000).toFixed(6)
}

/** Who pays for a call: a project's budget, or the department budget (project-less calls). */
export type BillingTarget = { projectId: string } | { department: true }

export type ChatToolCall = { name: string; input: unknown; output: unknown }

const billedProject = (b: BillingTarget): string | null => ('projectId' in b ? b.projectId : null)

/** Cost and call count for the current Asia/Bangkok calendar month. */
export async function monthUsage(db: Db | Tx, projectId: string): Promise<AiUsage> {
  return usageOf(db, eq(aiCalls.projectId, projectId), sql`(select ai_budget_usd from projects where id = ${projectId})`)
}

/** Department usage this Asia/Bangkok month: every project-less call, against the department budget. */
export async function departmentMonthUsage(db: Db): Promise<AiUsage> {
  return usageOf(db, isNull(aiCalls.projectId), sql`(select ai_budget_usd from department_settings where id = 1)`)
}

/** `monthUsage` cost for several projects in one query; projects without calls are absent. */
export async function projectsMonthSpend(db: Db | Tx, projectIds: string[]): Promise<Map<string, number>> {
  if (!projectIds.length) return new Map()
  const rows = await db
    .select({ projectId: aiCalls.projectId, cost: sql<string>`coalesce(sum(${aiCalls.costUsd}), 0)` })
    .from(aiCalls)
    .where(and(inArray(aiCalls.projectId, projectIds), gte(aiCalls.createdAt, MONTH_START)))
    .groupBy(aiCalls.projectId)
  return new Map(rows.map((r) => [r.projectId!, Number(r.cost)]))
}

async function usageOf(db: Db | Tx, scope: SQL, budget: SQL): Promise<AiUsage> {
  const [row] = await db
    .select({
      month: sql<string>`to_char(now() at time zone 'Asia/Bangkok', 'YYYY-MM')`,
      cost: sql<string>`coalesce(sum(${aiCalls.costUsd}), 0)`,
      calls: sql<number>`count(${aiCalls.id})::int`,
      budget: sql<string | null>`${budget}`,
    })
    .from(aiCalls)
    .where(and(scope, gte(aiCalls.createdAt, MONTH_START)))
  return {
    month: row?.month ?? '',
    costUsd: Number(row?.cost ?? 0),
    budgetUsd: row?.budget == null ? null : Number(row.budget),
    calls: row?.calls ?? 0,
  }
}

export class AiGateway {
  constructor(
    private deps: {
      db: Db
      bus: LiveBus
      models: ModelSet
      /** The full Config (see WorkDeps): budget alerts go out on the configured outside channels. */
      config: Config
      /** Queues the outside delivery of budget alerts; without it they stay portal-only. */
      jobs?: Pick<JobQueue, 'send'>
    },
    warn: (msg: string) => void = (m) => console.warn(m),
  ) {
    const unpriced = (['draft', 'fast', 'embed'] as const)
      .filter((job) => !deps.models.free?.[job])
      .map((job) => deps.models.ids[job])
      .filter((id): id is string => id !== null && !isPriced(parseModelId(id).model))
    if (unpriced.length) {
      warn(
        `ai: no price in prices.json for ${[...new Set(unpriced)].join(', ')}: calls are logged with cost_usd null ` +
          'and refused for projects that have an AI budget (add the model to apps/core/src/ai/prices.json)',
      )
    }
  }

  /** The job has a usable model (its provider key is set); calls for it fail with `not_configured` otherwise. */
  available(job: ModelJob): boolean {
    return !!this.deps.models.ids[job] && !!this.deps.models[job]
  }

  /** One text answer. `feature` names the caller in the failure log. */
  generateText(input: Parameters<AiGateway['generateTextCall']>[0] & CallSite): Promise<{ text: string; model: string }> {
    return this.tracked(input, input.job, input.projectId, () => this.generateTextCall(input))
  }

  private async generateTextCall(input: {
    job: 'draft' | 'fast'
    projectId: string | null
    taskId?: string | null
    system: string
    prompt: string
    maxOutputTokens?: number
    signal?: AbortSignal
  }): Promise<{ text: string; model: string }> {
    const { models } = this.deps
    const spec = models.ids[input.job]
    const lm = models[input.job]
    if (!spec || !lm) throw new AiFailed('not_configured')
    const { provider, model } = parseModelId(spec)
    await this.guard(input.projectId, input.taskId ?? null, model, input.job)

    let text: string
    let inTok: number
    let outTok: number
    let streamError: unknown
    try {
      const result = streamText({
        model: lm,
        system: input.system,
        prompt: input.prompt,
        maxOutputTokens: input.maxOutputTokens,
        maxRetries: 1,
        abortSignal: input.signal,
        onError: ({ error }) => {
          streamError = error
        },
      })
      text = await result.text
      const usage = await result.totalUsage
      if (streamError) throw streamError
      inTok = usage.inputTokens ?? 0
      outTok = usage.outputTokens ?? 0
    } catch (err) {
      if (input.signal?.aborted) return this.abort(input, provider, model, null, null)
      const e = streamError ?? err
      const message = e instanceof Error ? e.message : String(e)
      await this.log(input, provider, model, null, null, false, message)
      throw new AiFailed('provider_error', message, e)
    }
    // An abort can also end the stream early without an error: never return a partial result as success.
    if (input.signal?.aborted) return this.abort(input, provider, model, inTok, outTok)
    // Past this point errors (e.g. DB failures while logging) are not provider errors.
    if (!text.trim()) {
      // Billed even though unusable: keep tokens and cost.
      await this.log(input, provider, model, inTok, outTok, false, 'empty_output')
      throw new AiFailed('empty_output')
    }
    await this.log(input, provider, model, inTok, outTok, true, null)
    await this.warnIfNeeded(input.projectId, input.taskId ?? null)
    return { text, model }
  }

  /**
   * Structured output: the model answers with JSON for `schema` (its refinements are checked too, though they
   * are not sent to the provider). Output that does not parse or validate is billed and logged as
   * `invalid_output` (AiFailed('invalid_output'): retrying may help); output cut off at `maxOutputTokens` as
 * `truncated` (AiFailed('truncated'): retrying would not help). Same guard, abort and logging as
   * generateText.
   */
  generateObject<T>(input: Parameters<AiGateway['generateObjectCall']>[0] & { schema: ZodType<T, ZodTypeDef, unknown> } & CallSite): Promise<{ object: T; model: string }> {
    return this.tracked(input, input.job, billedProject(input.billing), () => this.generateObjectCall<T>(input))
  }

  private async generateObjectCall<T>(input: {
    job: 'draft' | 'fast'
    billing: BillingTarget
    system: string
    prompt: string
    schema: ZodType<T, ZodTypeDef, unknown>
    maxOutputTokens?: number
    signal?: AbortSignal
  }): Promise<{ object: T; model: string }> {
    const { models } = this.deps
    const spec = models.ids[input.job]
    const lm = models[input.job]
    if (!spec || !lm) throw new AiFailed('not_configured')
    const { provider, model } = parseModelId(spec)
    const projectId = billedProject(input.billing)
    await this.guard(projectId, null, model, input.job)
    const logInput = { job: input.job, projectId, taskId: null }

    let result
    let inTok: number
    let outTok: number
    let finishReason: string
    let streamError: unknown
    try {
      result = streamText({
        model: lm,
        system: input.system,
        prompt: input.prompt,
        output: Output.object({ schema: input.schema }),
        maxOutputTokens: input.maxOutputTokens,
        maxRetries: 1,
        abortSignal: input.signal,
        onError: ({ error }) => {
          streamError = error
        },
      })
      await result.text
      const usage = await result.totalUsage
      finishReason = await result.finishReason
      if (streamError) throw streamError
      inTok = usage.inputTokens ?? 0
      outTok = usage.outputTokens ?? 0
    } catch (err) {
      if (input.signal?.aborted) return this.abort(logInput, provider, model, null, null)
      const e = streamError ?? err
      const message = e instanceof Error ? e.message : String(e)
      await this.log(logInput, provider, model, null, null, false, message)
      throw new AiFailed('provider_error', message, e)
    }
    if (input.signal?.aborted) return this.abort(logInput, provider, model, inTok, outTok)
    if (finishReason === 'length') {
      // Hit maxOutputTokens: asking again with the same limit would cost as much and end the same way.
      await this.log(logInput, provider, model, inTok, outTok, false, 'truncated')
      throw new AiFailed('truncated')
    }
    let object: T
    try {
      object = await result.output
    } catch {
      // Billed even though unusable: keep tokens and cost. The parse error may quote model output: not logged.
      await this.log(logInput, provider, model, inTok, outTok, false, 'invalid_output')
      throw new AiFailed('invalid_output')
    }
    await this.log(logInput, provider, model, inTok, outTok, true, null)
    await this.warnIfNeeded(projectId, null)
    return { object, model }
  }

  /**
   * Multi-step tool calling: the model may call `tools` (their `execute` runs here) and is stopped after
   * `maxSteps` model calls. A tool that throws becomes an error result the model sees; the call goes on.
   * One ai_calls row with the usage of all steps.
   */
  chat(input: Parameters<AiGateway['chatCall']>[0] & CallSite): ReturnType<AiGateway['chatCall']> {
    return this.tracked(input, input.job, billedProject(input.billing), () => this.chatCall(input))
  }

  private async chatCall(input: {
    job: 'fast' | 'draft'
    billing: BillingTarget
    system: string
    messages: ModelMessage[]
    tools: ToolSet
    maxSteps: number
    maxOutputTokens?: number
    signal?: AbortSignal
  }): Promise<{ text: string; steps: number; toolCalls: ChatToolCall[]; model: string }> {
    const { models } = this.deps
    const spec = models.ids[input.job]
    const lm = models[input.job]
    if (!spec || !lm) throw new AiFailed('not_configured')
    const { provider, model } = parseModelId(spec)
    const projectId = billedProject(input.billing)
    await this.guard(projectId, null, model, input.job)
    const logInput = { job: input.job, projectId, taskId: null }

    // Usage of every finished provider call (per call, not per step: a step whose tools are still running when
    // the call fails or is aborted has already been billed), so a failure still records what was billed.
    let stepIn = 0
    let stepOut = 0
    let text: string
    let inTok: number
    let outTok: number
    let toolCalls: ChatToolCall[]
    let stepCount: number
    let streamError: unknown
    try {
      const result = streamText({
        model: lm,
        system: input.system,
        messages: input.messages,
        tools: input.tools,
        stopWhen: isStepCount(Math.max(1, input.maxSteps)),
        maxOutputTokens: input.maxOutputTokens,
        maxRetries: 1,
        abortSignal: input.signal,
        onError: ({ error }) => {
          streamError = error
        },
        onLanguageModelCallEnd: (call) => {
          stepIn += call.usage.inputTokens ?? 0
          stepOut += call.usage.outputTokens ?? 0
        },
      })
      text = await result.text
      const usage = await result.totalUsage
      const steps = await result.steps
      if (streamError) throw streamError
      inTok = usage.inputTokens ?? 0
      outTok = usage.outputTokens ?? 0
      stepCount = steps.length
      toolCalls = steps.flatMap((step) =>
        step.content.flatMap((part): ChatToolCall[] => {
          if (part.type === 'tool-result') return [{ name: part.toolName, input: part.input, output: part.output }]
          if (part.type === 'tool-error') {
            const error = part.error instanceof Error ? part.error.message : String(part.error)
            return [{ name: part.toolName, input: part.input, output: { error } }]
          }
          return []
        }),
      )
    } catch (err) {
      const billed = stepIn > 0 || stepOut > 0
      const [doneIn, doneOut] = billed ? [stepIn, stepOut] : [null, null]
      if (input.signal?.aborted) return this.abort(logInput, provider, model, doneIn, doneOut)
      const e = streamError ?? err
      const message = e instanceof Error ? e.message : String(e)
      await this.log(logInput, provider, model, doneIn, doneOut, false, message)
      throw new AiFailed('provider_error', message, e)
    }
    // An abort can also end the loop early without an error: never return a partial result as success.
    if (input.signal?.aborted) return this.abort(logInput, provider, model, inTok, outTok)
    if (!text.trim()) {
      await this.log(logInput, provider, model, inTok, outTok, false, 'empty_output')
      throw new AiFailed('empty_output')
    }
    await this.log(logInput, provider, model, inTok, outTok, true, null)
    await this.warnIfNeeded(projectId, null)
    return { text, steps: stepCount, toolCalls, model }
  }

  /** The fast job's provider has its own web search tool (Anthropic, OpenAI, OpenRouter). */
  hasNativeWebSearch(): boolean {
    return !!this.deps.models.webSearch
  }

  /** Refuses a web search the budget no longer covers (noAi projects too), like any AI call. */
  async guardWeb(billing: BillingTarget): Promise<void> {
    await this.guard(billedProject(billing), null, null, 'fast')
  }

  /** Records a web search fee (backend or provider) as an `ai_calls` row with job `web`; counts toward the budget. */
  async billWebSearch(input: { billing: BillingTarget; provider: string; costUsd: number | null; ok: boolean; error?: string | null }): Promise<void> {
    const projectId = billedProject(input.billing)
    await this.deps.db.insert(aiCalls).values({
      projectId,
      taskId: null,
      job: 'web',
      provider: input.provider,
      model: 'web-search',
      inputTokens: null,
      outputTokens: null,
      costUsd: input.costUsd === null ? null : input.costUsd.toFixed(6),
      ok: input.ok,
      error: input.error ?? null,
    })
    if (input.ok) await this.warnIfNeeded(projectId, null)
  }

  /**
   * One provider-native web search (D6) in a call of its own: the model sees only `query` (already filtered),
   * searches once and lists what it found. Billed as the fast job's tokens plus the provider's per-search fee.
   */
  nativeWebSearch(input: Parameters<AiGateway['nativeWebSearchCall']>[0] & CallSite): Promise<WebSearchResult[]> {
    const native = this.deps.models.webSearch
    return this.tracked({ feature: 'web', ...input }, 'fast', billedProject(input.billing), () => this.nativeWebSearchCall(input), native?.id)
  }

  private async nativeWebSearchCall(input: { billing: BillingTarget; query: string; signal?: AbortSignal }): Promise<WebSearchResult[]> {
    const native = this.deps.models.webSearch
    if (!native) throw new AiFailed('not_configured')
    const { provider, model } = parseModelId(native.id)
    const projectId = billedProject(input.billing)
    await this.guard(projectId, null, model, 'fast')
    const logInput = { job: 'fast' as const, projectId, taskId: null }
    const fee = (searchPrices as Record<string, number>)[native.kind] ?? null
    let text = ''
    const found: WebSearchResult[] = []
    try {
      const result = streamText({
        model: native.model,
        system:
          'You run one web search for the query you are given, exactly as written, then list the results: one line per result, "title | url | one-sentence summary". Nothing else.',
        prompt: input.query,
        tools: native.tools,
        stopWhen: isStepCount(2),
        maxOutputTokens: 1200,
        maxRetries: 1,
        abortSignal: input.signal,
      })
      text = await result.text
      const usage = await result.totalUsage
      for (const s of await result.sources) {
        if (s.sourceType === 'url' && /^https?:\/\//i.test(s.url)) found.push({ title: s.title ?? s.url, url: s.url, snippet: '' })
      }
      for (const step of await result.steps) {
        for (const part of step.content) {
          if (part.type !== 'tool-result' || !Array.isArray(part.output)) continue
          for (const r of part.output as { url?: unknown; title?: unknown }[]) {
            if (typeof r?.url === 'string' && /^https?:\/\//i.test(r.url)) found.push({ title: typeof r.title === 'string' ? r.title : r.url, url: r.url, snippet: '' })
          }
        }
      }
      await this.log(logInput, provider, model, usage.inputTokens ?? 0, usage.outputTokens ?? 0, true, null)
    } catch (err) {
      if (input.signal?.aborted) return this.abort(logInput, provider, model, null, null)
      const message = err instanceof Error ? err.message : String(err)
      await this.log(logInput, provider, model, null, null, false, message)
      await this.billWebSearch({ billing: input.billing, provider: native.kind, costUsd: null, ok: false, error: 'provider_error' })
      throw new AiFailed('provider_error', message, err)
    }
    await this.billWebSearch({ billing: input.billing, provider: native.kind, costUsd: fee, ok: true })
    return mergeResults(found, parseResultLines(text))
  }

  /** Whether the job's model may be sent images (its provider's chat models read them). */
  acceptsImages(job: 'fast' | 'draft'): boolean {
    return !!this.deps.models.images?.[job] && !!this.deps.models[job]
  }

  embed(input: { projectId: string | null; texts: string[] } & CallSite): Promise<number[][] | null> {
    return this.tracked({ feature: 'embed', ...input }, 'embed', input.projectId, () => this.embedCall(input))
  }

  private async embedCall(input: { projectId: string | null; texts: string[] }): Promise<number[][] | null> {
    const { models } = this.deps
    const spec = models.ids.embed
    if (!models.embed || !spec) return null
    const { provider, model } = parseModelId(spec)
    const logInput = { job: 'embed' as AiJob, projectId: input.projectId, taskId: null }
    const out: number[][] = []
    // Batches keep each provider request bounded; the guard runs per batch so a budget hit mid-way stops.
    for (let i = 0; i < input.texts.length; i += EMBED_BATCH_SIZE) {
      await this.guard(input.projectId, null, model, 'embed')
      let res: Awaited<ReturnType<typeof embedMany>>
      try {
        res = await embedMany({
          model: models.embed,
          values: input.texts.slice(i, i + EMBED_BATCH_SIZE),
          maxRetries: 1,
          // vLLM refuses `dimensions` for models without Matryoshka support: those must be 1024 wide already.
          ...(models.embedDimensions === false ? {} : { providerOptions: { openai: { dimensions: EMBEDDING_DIMENSIONS } } }),
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        await this.log(logInput, provider, model, null, null, false, message)
        throw new AiFailed('provider_error', message, err)
      }
      const tokens = res.usage.tokens ?? 0
      if (res.embeddings.some((v) => v.length !== EMBEDDING_DIMENSIONS)) {
        await this.log(logInput, provider, model, tokens, 0, false, 'bad_dimensions')
        throw new AiFailed('bad_dimensions')
      }
      await this.log(logInput, provider, model, tokens, 0, true, null)
      out.push(...res.embeddings)
    }
    await this.warnIfNeeded(input.projectId, null)
    return out
  }

  /**
   * Runs one gateway call and records it in the AI failure log (1.40) when it fails or is refused: the feature,
   * the error class, the redacted message and the latency. The thrown error carries the row's id (`failureId`).
   */
  private async tracked<T>(site: CallSite, job: ModelJob, projectId: string | null, call: () => Promise<T>, modelId?: string | null): Promise<T> {
    const started = Date.now()
    try {
      return await call()
    } catch (err) {
      if (err instanceof AiFailed || err instanceof AiRefused) {
        const spec = modelId ?? this.deps.models.ids[job] ?? null
        const { provider, model } = spec ? parseModelId(spec) : { provider: null, model: null }
        err.failureId = await recordAiFailure(
          this.deps.db,
          { feature: site.feature ?? job, job, projectId, conversationId: site.conversationId ?? null, provider, model },
          { errorClass: err.errorClass, message: err instanceof AiFailed ? err.message : null, latencyMs: Date.now() - started },
        )
      }
      throw err
    }
  }

  /** The caller aborted: log what was billed (ok false, error 'aborted') and throw AiFailed('aborted'). */
  private async abort(
    input: { job: AiJob; projectId: string | null; taskId?: string | null },
    provider: string,
    model: string,
    inputTokens: number | null,
    outputTokens: number | null,
  ): Promise<never> {
    await this.log(input, provider, model, inputTokens, outputTokens, false, 'aborted')
    throw new AiFailed('aborted')
  }

  private async log(
    input: { job: AiJob; projectId: string | null; taskId?: string | null },
    provider: string,
    model: string,
    inputTokens: number | null,
    outputTokens: number | null,
    ok: boolean,
    error: string | null,
  ): Promise<void> {
    await this.deps.db.insert(aiCalls).values({
      projectId: input.projectId,
      taskId: input.taskId ?? null,
      job: input.job,
      provider,
      model,
      inputTokens,
      outputTokens,
      costUsd:
        inputTokens === null
          ? null
          : input.job !== 'runner' && input.job !== 'web' && this.deps.models.free?.[input.job]
            ? (0).toFixed(6)
            : costOf(model, inputTokens, outputTokens ?? 0),
      ok,
      error,
    })
  }

  /**
   * Refuses (before any provider call) for noAi projects and exhausted budgets. A budgeted project also refuses
   * unpriced models: their calls cost null, which would silently disable the hard stop. Project-less calls are
   * billed to the department budget under the same rules.
   */
  private async guard(projectId: string | null, taskId: string | null, model: string | null, job: ModelJob): Promise<void> {
    // A self-hosted model (Ollama, vLLM) costs nothing: it counts as priced at 0. A web search (model null) has a
    // fixed fee per call, so it is priced.
    const priced = model === null || !!this.deps.models.free?.[job] || isPriced(model)
    if (!projectId) return this.guardDepartment(priced)
    const [p] = await this.deps.db
      .select({ noAi: projects.noAi, budget: projects.aiBudgetUsd })
      .from(projects)
      .where(eq(projects.id, projectId))
    if (!p) return
    if (p.noAi) throw new AiRefused('no_ai')
    if (p.budget === null) return
    if (!priced) throw new AiRefused('unpriced_model')
    const usage = await monthUsage(this.deps.db, projectId)
    if (usage.costUsd >= Number(p.budget)) {
      await this.eventOncePerMonth('ai.budget_exceeded', projectId, taskId, usage.costUsd, Number(p.budget))
      throw new AiRefused('budget_exceeded')
    }
  }

  private async guardDepartment(priced: boolean): Promise<void> {
    const usage = await departmentMonthUsage(this.deps.db)
    if (usage.budgetUsd === null) return
    if (!priced) throw new AiRefused('unpriced_model')
    if (usage.costUsd >= usage.budgetUsd) {
      await this.notifyDepartmentBudget('exceeded', usage)
      throw new AiRefused('budget_exceeded')
    }
  }

  private async warnIfNeeded(projectId: string | null, taskId: string | null): Promise<void> {
    if (!projectId) {
      const usage = await departmentMonthUsage(this.deps.db)
      if (usage.budgetUsd === null || usage.budgetUsd <= 0) return
      if (usage.costUsd >= usage.budgetUsd * WARN_RATIO) await this.notifyDepartmentBudget('warning', usage)
      if (usage.costUsd >= usage.budgetUsd) await this.notifyDepartmentBudget('exceeded', usage)
      return
    }
    const usage = await monthUsage(this.deps.db, projectId)
    if (usage.budgetUsd === null || usage.budgetUsd <= 0) return
    if (usage.costUsd >= usage.budgetUsd * WARN_RATIO) {
      await this.eventOncePerMonth('ai.budget_warning', projectId, taskId, usage.costUsd, usage.budgetUsd)
    }
  }

  /** Tells every admin, once per Bangkok month and level (dedupe key), that the department budget is running out. */
  private async notifyDepartmentBudget(level: 'warning' | 'exceeded', usage: AiUsage): Promise<void> {
    const spent = `ใช้ไป $${usage.costUsd.toFixed(2)} จากงบ $${(usage.budgetUsd ?? 0).toFixed(2)} (${usage.month})`
    await runWork({ ...this.deps, jobs: this.deps.jobs ?? NO_JOBS }, { id: null, kind: 'system' }, async (ctx) => {
      const admins = await ctx.tx.select({ id: people.id }).from(people).where(eq(people.isAdmin, true))
      for (const { id } of admins) {
        await notify(ctx, {
          personId: id,
          kind: 'budget_alert',
          title:
            level === 'warning'
              ? 'งบประมาณ AI ของแผนกใช้ไปแล้วเกิน 80%'
              : 'งบประมาณ AI ของแผนกหมดแล้ว: งาน AI ที่ไม่อยู่ในโครงการจะถูกหยุด',
          body: spent,
          link: '/admin/ai',
          dedupeKey: `dept-ai-budget:${usage.month}:${level}`,
        })
      }
    })
  }

  private async eventOncePerMonth(
    type: 'ai.budget_warning' | 'ai.budget_exceeded',
    projectId: string,
    taskId: string | null,
    costUsd: number,
    budgetUsd: number,
  ): Promise<void> {
    await runWork({ ...this.deps, jobs: NO_JOBS }, { id: null, kind: 'system' }, async (ctx) => {
      // Serialize concurrent callers per project+type so the event is recorded once.
      await ctx.tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`${type}:${projectId}`}))`)
      const existing = await ctx.tx
        .select({ id: events.id })
        .from(events)
        .where(and(eq(events.projectId, projectId), eq(events.type, type), gte(events.createdAt, MONTH_START)))
        .limit(1)
      if (existing.length > 0) return
      await recordEvent(ctx, {
        type,
        projectId,
        workItemId: null,
        taskId,
        payload: { costUsd, budgetUsd },
      })
    })
  }
}

/** `title | url | summary` lines of a native search answer (what the model listed). */
export function parseResultLines(text: string): WebSearchResult[] {
  const out: WebSearchResult[] = []
  for (const line of text.split('\n')) {
    const parts = line.replace(/^\s*(?:[-*]|\d+[.)])\s*/, '').split('|').map((p) => p.trim())
    const url = parts.find((p) => /^https?:\/\/\S+$/.test(p))
    if (!url) continue
    const rest = parts.filter((p) => p !== url)
    out.push({ title: rest[0] || url, url, snippet: rest.slice(1).join(' ').slice(0, 500) })
  }
  return out
}

/** Results by URL, first title and longest snippet kept, at most 10. */
export function mergeResults(...lists: WebSearchResult[][]): WebSearchResult[] {
  const byUrl = new Map<string, WebSearchResult>()
  for (const r of lists.flat()) {
    const known = byUrl.get(r.url)
    if (!known) byUrl.set(r.url, { ...r })
    else if (r.snippet.length > known.snippet.length) known.snippet = r.snippet
  }
  return [...byUrl.values()].slice(0, 10)
}
