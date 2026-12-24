import { AsyncLocalStorage } from 'node:async_hooks'
import { asSchema, embedMany, isStepCount, Output, streamText, type LanguageModel, type ModelMessage, type ToolSet } from 'ai'
import { AiErrorClass, minReasoning, USAGE_FEATURES, USAGE_JOBS, type AiUsage, type ChatStopReason, type ProjectAiUsage, type ReasoningLevel, type WebSearchResult } from '@yoda/shared'
import { providerErrorClass, recordAiFailure } from './failures.js'
import { withOriginals, withOriginalsDeep } from './language.js'
import { cleanThinking, jsonInstruction, onlyThinking, parseObject, thinksInText, type ThinkingOptions } from './json-output.js'
import { and, eq, gte, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm'
import type { ZodType, ZodTypeDef } from 'zod'
import type { Config } from '../config.js'
import type { Db, Tx } from '../db/client.js'
import type { JobQueue } from '../jobs/queue.js'
import { aiCalls, events, people, projects } from '../db/schema.js'
import type { LiveBus } from '../live/bus.js'
import { notify } from '../notifications/service.js'
import { recordEvent, runWork } from '../work/context.js'
import { deepOrDraft, EMBEDDING_DIMENSIONS, parseModelId, type AiJob, type ChatJob, type ModelEndpoint, type ModelJob, type ModelSet, type ReasoningKind } from './models.js'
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
  /** A chat run (1.41): how many steps it started, why it stopped and its tokens, for the failure log and a retry. */
  run: { steps: number | null; stopReason: string | null; tokens?: number } | null = null
  /**
   * The model the failed call ran on (`provider:model`, a project's own deep model included), set by the gateway: the
   * step loop's "cannot call tools" memory records it (1.91.0 re-review R3), never a model resolved after the fact.
   */
  modelSpec: string | null = null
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

/** A limit that made the agentic loop answer with what it had. */
export type ChatLimitReason = Exclude<ChatStopReason, 'answered' | 'timeout'>

/** Progress of a `chat` run as it streams. */
export type ChatEvent =
  | { type: 'step-start'; step: number }
  | { type: 'text'; delta: string }
  | { type: 'reasoning'; delta: string }
  | { type: 'tool-call'; id: string; name: string; input: unknown }
  | { type: 'tool-result'; id: string; name: string; ok: boolean; output: unknown }
  | { type: 'step-end'; finishReason: string }
  | { type: 'limit'; reason: ChatLimitReason }

export type ChatResult = {
  text: string
  /** Model calls (steps) the run took. */
  steps: number
  toolCalls: ChatToolCall[]
  model: string
  stop: ChatStopReason
  usage: { inputTokens: number; outputTokens: number }
  ms: number
  /** The reasoning level the run used (`off` where the model has none). */
  reasoning: ReasoningLevel
  /**
   * An agentic run that ended without the model's final answer although it was not thrown (the hard stop past the
   * time limit, or the wrap-up step failing): the caller answers from the plan and applies nothing the run staged.
   * Recorded in the AI failure log (`failureId`).
   */
  failure: { errorClass: AiErrorClass; message: string } | null
  failureId: string | null
  /**
   * The answer is incomplete (1.47.1): it was cut at the output limit, or the run ended without a final answer and
   * `text` is what the model wrote along the way. The caller says so under the answer.
   */
  truncated: boolean
  /**
   * The run's own messages (assistant turns and tool results), for a caller that continues the conversation later
   * (an agentic step that waits for a runner, or revises after its self-check, 1.63.0). Empty for a partial result.
   */
  messages: ModelMessage[]
  /** The caller's `endWhen` ended the run after a step (no answer text is needed). */
  endedEarly: boolean
}

/** Tool results older than the last `TOOL_RESULTS_KEPT` steps are cut to this many characters (agentic runs). */
export const TOOL_RESULT_TRIM_CHARS = 1500
export const TOOL_RESULTS_KEPT = 2

/**
 * The messages a later step of an agentic run sends: tool results of all but the last `keep` tool messages are cut
 * to `chars` characters (the model has read them already; the conversation would otherwise be resent in full on
 * every step). Earlier messages (the history) and everything else stay as they are.
 */
export function trimToolResults(messages: ModelMessage[], keep = TOOL_RESULTS_KEPT, chars = TOOL_RESULT_TRIM_CHARS): ModelMessage[] {
  const toolAt = messages.flatMap((m, i) => (m.role === 'tool' ? [i] : []))
  const old = new Set(toolAt.slice(0, Math.max(0, toolAt.length - keep)))
  if (!old.size) return messages
  return messages.map((m, i) => {
    if (!old.has(i) || m.role !== 'tool') return m
    return {
      ...m,
      content: m.content.map((part) => {
        if (part.type !== 'tool-result') return part
        const o = part.output
        const text = o.type === 'text' || o.type === 'error-text' ? o.value : o.type === 'json' || o.type === 'error-json' ? JSON.stringify(o.value) : null
        if (text === null || text.length <= chars) return part
        return { ...part, output: { type: 'text' as const, value: `${text.slice(0, chars)}… [trimmed: an earlier result, ${text.length} characters]` } }
      }),
    }
  })
}

type RunStats = { steps: number | null; durationMs: number; stopReason: string | null; history?: ChatHistoryStats | null }

/** What a chat reply sent of its conversation history (logged on its AI call row, 1.47.1). */
export type ChatHistoryStats = Record<string, number | boolean>

/** How long past its time limit a chat run may go before it is aborted (a hung tool or provider). */
export const HARD_STOP_GRACE_MS = 90_000

/** A tool output that reports a failure (`{ error }` or `{ refused }`, as the secretary's tools return them). */
function isErrorOutput(output: unknown): boolean {
  return !!output && typeof output === 'object' && ('error' in output || 'refused' in output)
}

/**
 * Provider options that go with reasoning: OpenAI (Responses API) keeps nothing on its side and returns reasoning
 * summaries; Anthropic shows summarized thinking (never the raw text where the model hides it).
 */
export function reasoningProviderOptions(kind: ReasoningKind | undefined) {
  if (kind === 'openai') return { openai: { store: false, reasoningSummary: 'auto' } }
  return undefined
}

/**
 * The call options for a reasoning level (`off`: none). Anthropic and OpenAI take the AI SDK's `reasoning`;
 * OpenRouter takes its own `reasoning` object in the request body (1.47.1), as an effort.
 */
export function reasoningCallOptions(kind: ReasoningKind | undefined, level: ReasoningLevel | 'none') {
  if (level === 'off') return {}
  if (kind === 'openrouter') return { providerOptions: { openrouter: { reasoning: { effort: level === 'none' ? 'low' : level } } } }
  return { reasoning: level, providerOptions: reasoningProviderOptions(kind) }
}

/**
 * Output tokens added for thinking when reasoning is on (1.47.1). Adaptive thinking (Claude 4.6 and later), OpenAI
 * reasoning and OpenRouter models (DeepSeek) count their thinking against the same output limit as the answer: a
 * long, many-part question could spend all of it thinking and end ("length") without a word of answer. Budget-based
 * Anthropic thinking adds its own budget on top as well; tokens are billed as used, not as allowed.
 */
export const REASONING_OUTPUT_ROOM: Record<ReasoningLevel, number> = { off: 0, low: 4000, medium: 12000, high: 24000 }

/** The output limit of a call: the answer's, plus room for thinking at the run's level. */
export function outputLimit(maxOutputTokens: number | undefined, level: ReasoningLevel): number | undefined {
  return maxOutputTokens === undefined ? undefined : maxOutputTokens + REASONING_OUTPUT_ROOM[level]
}

/** How long the extra answer step (a run that ended without text) may take. */
export const ANSWER_STEP_MS = 60_000

/** The instruction of the extra answer step: tools are off; answer now, from the conversation and the results. */
export const ANSWER_STEP_NOTE =
  "ANSWER NOW: your last step ended without an answer. You cannot call tools any more. Write your answer to the person's last message now, in their language, from what the conversation and the tool results already hold. Keep the thinking short. For a large, many-part request: answer each part briefly, say what needs more work, and offer to create work items or to ask a runner to research the rest."

/**
 * A run's response messages without the assistant messages at the end that carry no text and no tool call (a step
 * that only reasoned): the extra answer step goes on from the last tool results or the person's message.
 */
export function withoutEmptyTail(messages: ModelMessage[]): ModelMessage[] {
  let end = messages.length
  while (end > 0) {
    const m = messages[end - 1]!
    if (m.role !== 'assistant') break
    const useful = typeof m.content === 'string' ? !!m.content.trim() : m.content.some((p) => (p.type === 'text' && !!p.text.trim()) || p.type === 'tool-call')
    if (useful) break
    end--
  }
  return messages.slice(0, end)
}

/** What one step of a chat run did, for the failure log and the AI call log (never its text). */
export type StepSummary = { finish: string; raw: string | null; text: number; reasoning: number; reasoningTokens: number | null; toolCalls: number; outputTokens: number | null }

type StepLike = {
  finishReason: string
  rawFinishReason?: string | undefined
  text: string
  reasoningText?: string | undefined
  reasoning?: readonly unknown[]
  toolCalls: readonly unknown[]
  usage: { outputTokens?: number | undefined; outputTokenDetails?: { reasoningTokens?: number | undefined } }
}

export function summarizeStep(step: StepLike): StepSummary {
  return {
    finish: step.finishReason,
    raw: step.rawFinishReason ?? null,
    text: step.text.trim().length,
    reasoning: step.reasoningText?.length ?? 0,
    reasoningTokens: step.usage.outputTokenDetails?.reasoningTokens ?? null,
    toolCalls: step.toolCalls.length,
    outputTokens: step.usage.outputTokens ?? null,
  }
}

/** What kind of step it was: `text`, `tool-calls`, `reasoning-only` or `empty`. */
export function stepKind(s: StepSummary): string {
  if (s.toolCalls) return 'tool-calls'
  if (s.text) return 'text'
  return s.reasoning || s.reasoningTokens ? 'reasoning-only' : 'empty'
}

/**
 * One line that explains a run without an answer (the AI failure log, 1.47.1): the steps, how the last ones
 * ended, the tokens (thinking included), the output limit and the reasoning level, the model the provider served
 * (an OpenRouter `~` alias resolves to a dated model) and how the extra answer step went.
 */
export function runDiagnostics(d: {
  steps: StepSummary[]
  inputTokens: number
  outputTokens: number
  maxOutputTokens: number | undefined
  reasoning: ReasoningLevel
  servedModel: string | null
  answerStep: string | null
  history?: ChatHistoryStats | null
}): string {
  const reasoningTokens = d.steps.reduce((n, s) => n + (s.reasoningTokens ?? 0), 0)
  const kinds = d.steps.map((s) => `${stepKind(s)}/${s.finish}${s.raw && s.raw !== s.finish ? `(${s.raw})` : ''}`)
  const tail = kinds.length > 4 ? ['…', ...kinds.slice(-4)] : kinds
  return [
    `no answer text after ${d.steps.length} step(s)`,
    `steps: ${tail.join(', ') || 'none'}`,
    `tokens in ${d.inputTokens} out ${d.outputTokens}${reasoningTokens ? ` (reasoning ${reasoningTokens})` : ''}`,
    `max output ${d.maxOutputTokens ?? 'default'} per step, reasoning ${d.reasoning}`,
    d.servedModel ? `served by ${d.servedModel}` : null,
    d.answerStep ? `answer step: ${d.answerStep}` : null,
    d.history ? `history sent ${d.history.sent} message(s), ${d.history.chars} chars, dropped ${d.history.dropped}${d.history.newTopic ? ', new topic' : ''}` : null,
  ]
    .filter(Boolean)
    .join('; ')
}

/**
 * Whether one more attempt of a text or structured-output call may succeed (1.54.1): an unusable answer (empty, no object
 * that fits, cut off) or a transient provider error (timeout, rate limit, overload, network, a 5xx or no status).
 * Never a 4xx (a bad request stays bad), auth, configuration or abort.
 */
export function retryableAiFailure(err: AiFailed): boolean {
  if (err.reason === 'empty_output' || err.reason === 'invalid_output' || err.reason === 'truncated') return true
  if (err.reason !== 'provider_error') return false
  const cls = err.errorClass
  if (cls === 'timeout' || cls === 'rate_limited' || cls === 'overloaded' || cls === 'network') return true
  if (cls !== 'provider_error') return false
  const status = (err.providerError as { statusCode?: unknown; status?: unknown } | undefined)?.statusCode ?? (err.providerError as { status?: unknown } | undefined)?.status
  return typeof status !== 'number' || status >= 500
}

const billedProject = (b: BillingTarget): string | null => ('projectId' in b ? b.projectId : null)

/** Cost and call count for the current Asia/Bangkok calendar month. */
export async function monthUsage(db: Db | Tx, projectId: string): Promise<AiUsage> {
  return usageOf(db, eq(aiCalls.projectId, projectId), sql`(select ai_budget_usd from projects where id = ${projectId})`)
}

/** This Asia/Bangkok month's calls and cost of the features with their own usage line (`USAGE_FEATURES`). */
export async function featureMonthUsage(db: Db | Tx, projectId: string): Promise<ProjectAiUsage['features']> {
  const rows = await db
    .select({ feature: aiCalls.feature, calls: sql<number>`count(*)::int`, cost: sql<string>`coalesce(sum(${aiCalls.costUsd}), 0)` })
    .from(aiCalls)
    .where(and(eq(aiCalls.projectId, projectId), inArray(aiCalls.feature, [...USAGE_FEATURES]), gte(aiCalls.createdAt, MONTH_START)))
    .groupBy(aiCalls.feature)
  return USAGE_FEATURES.flatMap((f) => {
    const r = rows.find((x) => x.feature === f)
    return r ? [{ feature: f, calls: r.calls, costUsd: Number(r.cost) }] : []
  })
}

/** This Asia/Bangkok month's calls and cost per model role (`ai_calls.job`, 1.91.0), in `USAGE_JOBS` order. */
export async function jobMonthUsage(db: Db | Tx, projectId: string): Promise<ProjectAiUsage['jobs']> {
  const rows = await db
    .select({ job: aiCalls.job, calls: sql<number>`count(*)::int`, cost: sql<string>`coalesce(sum(${aiCalls.costUsd}), 0)` })
    .from(aiCalls)
    .where(and(eq(aiCalls.projectId, projectId), gte(aiCalls.createdAt, MONTH_START)))
    .groupBy(aiCalls.job)
  return USAGE_JOBS.flatMap((job) => {
    const r = rows.find((x) => x.job === job)
    return r ? [{ job, calls: r.calls, costUsd: Number(r.cost) }] : []
  })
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
    const models = deepOrDraft(deps.models)
    const unpriced = (['draft', 'fast', 'deep', 'embed'] as const)
      .filter((job) => !models.free?.[job])
      .map((job) => models.ids[job])
      .filter((id): id is string => !!id && !isPriced(parseModelId(id).model))
    if (unpriced.length) {
      warn(
        `ai: no price in prices.json for ${[...new Set(unpriced)].join(', ')}: calls are logged with cost_usd null ` +
          'and refused for projects that have an AI budget (add the model to apps/core/src/ai/prices.json)',
      )
    }
  }

  /**
   * The models of the call in progress: a project's own deep model (1.91.0) applies inside `tracked`, else the
   * configured set.
   */
  private readonly scope = new AsyncLocalStorage<ModelSet>()
  /** Inside a gateway call (`tracked`): the call's models. Only the call's own code reads it (security review L4). */
  private get models(): ModelSet {
    return this.scope.getStore() ?? this.base
  }
  /**
   * The configured set, whatever call is in progress: what the public answers outside a call read (`available`,
   * `modelId`, `endpoint`, ...), so work started inside a call never sees that call's project model (review L4).
   */
  private get base(): ModelSet {
    return deepOrDraft(this.deps.models)
  }

  /**
   * The models a call on `job` for `projectId` runs on: on the deep job, the project's own deep model when an admin
   * set one (`projects.ai_model_deep`); else the configured set. `unusable` is the project's model when its provider is
   * removed, switched off or not set up (security review M2): the call fails rather than going to another provider.
   */
  private async modelsFor(job: ModelJob, projectId: string | null): Promise<{ models: ModelSet; unusable: string | null }> {
    const base = this.base
    if (job !== 'deep' || !projectId) return { models: base, unusable: null }
    const [p] = await this.deps.db.select({ spec: projects.aiModelDeep }).from(projects).where(eq(projects.id, projectId))
    if (!p?.spec) return { models: base, unusable: null }
    const own = base.withDeep?.(p.spec) ?? null
    return own ? { models: own, unusable: null } : { models: base, unusable: p.spec }
  }

  /**
   * The model id a call on `job` for `projectId` would run on (a project's own deep model included), or null when it has
   * none or the project's model is not usable. The step loop keys its tool-support memory on it (security review M1).
   */
  async modelIdFor(job: ChatJob, projectId: string | null): Promise<string | null> {
    const { models, unusable } = await this.modelsFor(job, projectId)
    return unusable ? null : (models.ids[job] ?? null)
  }

  /**
   * Projects' own deep models (1.91.0) on a cloud provider without a price in prices.json: their calls are logged
   * with cost_usd null, so usage totals miss them, and budgeted projects refuse them (security review L1). Logged at
   * start, like the configured roles' check in the constructor.
   */
  async unpricedProjectModels(): Promise<string[]> {
    const rows = await this.deps.db.selectDistinct({ spec: projects.aiModelDeep }).from(projects).where(isNotNull(projects.aiModelDeep))
    return rows.flatMap(({ spec }) => {
      const own = spec ? (this.base.withDeep?.(spec) ?? null) : null
      const id = own?.ids.deep
      return spec && id && !own.free?.deep && !isPriced(parseModelId(id).model) ? [spec] : []
    })
  }

  /**
   * Throws the logged `not_configured` failure when the project's own deep model is set but not usable (its provider
   * removed, switched off or not set up); else nothing, and nothing is called. A deep step checks first, so it fails
   * once instead of trying the loop, its retries and the one-call path (1.91.0 re-review R5).
   */
  async assertUsable(job: ChatJob, projectId: string | null, feature: string): Promise<void> {
    await this.tracked({ feature }, job, projectId, async () => undefined)
  }

  /**
   * Has the project a deep model of its own making (1.117.24): the project's (`projects.ai_model_deep`) or the
   * department's (`AI_MODEL_DEEP`), set and usable. False when the deep job would only fall back to the draft model.
   */
  async hasDeepModel(projectId: string): Promise<boolean> {
    const { models, unusable } = await this.modelsFor('deep', projectId)
    return !unusable && !models.deepFallback && !!models.deep && !!models.ids.deep
  }

  /** The job has a usable model (its provider key is set); calls for it fail with `not_configured` otherwise. */
  available(job: ModelJob): boolean {
    return !!this.base.ids[job] && !!this.base[job]
  }

  /**
   * Where the job's calls go (provider, type, URL) with its model id, or null when it has no usable model. HR AI's
   * "self-hosted only" (D7) decides on this: the provider type alone does not say where the server is.
   */
  endpoint(job: ModelJob): (ModelEndpoint & { modelId: string }) | null {
    const ep = this.base.endpoints?.[job]
    const modelId = this.base.ids[job]
    return this.available(job) && ep && modelId ? { ...ep, modelId } : null
  }

  /**
   * One text answer. `feature` names the caller in the failure log. Like generateObject (1.54.1): room and a low
   * effort for models that think by default, `<think>` blocks stripped, and one retry of an empty answer or a
   * transient provider error.
   */
  generateText(input: Parameters<AiGateway['generateTextCall']>[0] & CallSite): Promise<{ text: string; model: string }> {
    return this.tracked(input, input.job, input.projectId, async () => {
      const resolved = await this.readOriginals(input, input.projectId)
      return this.retryOnce(input.signal, (extraRoom) => this.generateTextCall(resolved, { extraRoom }))
    })
  }

  /**
   * 1.84.0: the prompt as the model reads it: fenced stored texts core translated, in the originals it kept for them
   * in this project (security re-review of PR #166, F). Every other translation mark is dropped.
   */
  private async readOriginals<T extends { system: string; prompt: string }>(input: T, projectId: string | null): Promise<T> {
    const system = await withOriginals(this.deps.db, projectId, input.system)
    const prompt = await withOriginals(this.deps.db, projectId, input.prompt)
    return system === input.system && prompt === input.prompt ? input : { ...input, system, prompt }
  }

  /**
   * 1.84.0: an agentic run reads originals too (security re-review 2 of PR #166, F′): the system prompt and the
   * messages it is given, and every tool result as the tool returns it, through `withOriginalsDeep`.
   */
  private async chatOriginals<T extends { system: string; messages: ModelMessage[]; tools: ToolSet }>(input: T, projectId: string | null): Promise<T> {
    const db = this.deps.db
    const system = await withOriginals(db, projectId, input.system)
    const messages = await withOriginalsDeep(db, projectId, input.messages)
    const tools: ToolSet = {}
    for (const [name, t] of Object.entries(input.tools)) {
      const execute = t.execute
      tools[name] = execute
        ? ({ ...t, execute: async (args: unknown, options: unknown) => withOriginalsDeep(db, projectId, await (execute as (a: unknown, o: unknown) => unknown)(args, options)) } as typeof t)
        : t
    }
    return { ...input, system, messages, tools }
  }

  /** Runs `call`, and once more when the first attempt failed in a way a retry may fix (retryableAiFailure). */
  private async retryOnce<T>(signal: AbortSignal | undefined, call: (extraRoom: boolean) => Promise<T>): Promise<T> {
    let first: AiFailed | null = null
    for (;;) {
      try {
        return await call(first?.reason === 'truncated')
      } catch (err) {
        if (first === null && err instanceof AiFailed && retryableAiFailure(err) && !signal?.aborted) {
          first = err
          continue
        }
        if (first && err instanceof AiFailed) err.message = `${err.message}; after 2 attempts (first: ${first.message})`
        throw err
      }
    }
  }

  /** How a call on `job` handles thinking it was not asked for: room on top of the answer, OpenRouter a low effort. */
  private implicitThinking(job: ChatJob, maxOutputTokens: number | undefined, extraRoom: boolean) {
    const kind = this.models.reasoningKinds?.[job]
    const thinks = kind === 'openrouter' || kind === 'openai'
    const level: ReasoningLevel = thinks ? (extraRoom ? 'medium' : 'low') : 'off'
    return {
      maxOutputTokens: outputLimit(maxOutputTokens, level),
      callOptions: kind === 'openrouter' ? reasoningCallOptions(kind, 'low') : {},
      label: kind === 'openrouter' ? 'low' : thinks ? 'default' : 'off',
    }
  }

  private async generateTextCall(input: {
    job: ChatJob
    projectId: string | null
    taskId?: string | null
    system: string
    prompt: string
    maxOutputTokens?: number
    signal?: AbortSignal
  }, attempt: { extraRoom?: boolean } = {}): Promise<{ text: string; model: string }> {
    const models = this.models
    const spec = models.ids[input.job]
    const lm = models[input.job]
    if (!spec || !lm) throw new AiFailed('not_configured')
    const { provider, model } = parseModelId(spec)
    await this.guard(input.projectId, input.taskId ?? null, model, input.job)
    const thinking = this.implicitThinking(input.job, input.maxOutputTokens, !!attempt.extraRoom)

    let text: string
    let reasoningLength: number
    let inTok: number
    let outTok: number
    let reasoningTok: number | null
    let finishReason: string
    let streamError: unknown
    try {
      const result = streamText({
        model: lm,
        system: input.system,
        prompt: input.prompt,
        maxOutputTokens: thinking.maxOutputTokens,
        maxRetries: 1,
        abortSignal: input.signal,
        ...thinking.callOptions,
        onError: ({ error }) => {
          streamError = error
        },
      })
      text = cleanThinking(await result.text, this.thinkingIn(input.job))
      reasoningLength = ((await result.reasoningText) ?? '').length
      const usage = await result.totalUsage
      finishReason = await result.finishReason
      if (streamError) throw streamError
      inTok = usage.inputTokens ?? 0
      outTok = usage.outputTokens ?? 0
      reasoningTok = usage.outputTokenDetails?.reasoningTokens ?? null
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
      // Thought until the limit without a word of answer: `truncated` (retried once with more room).
      const reason = finishReason === 'length' ? 'truncated' : 'empty_output'
      await this.log(input, provider, model, inTok, outTok, false, reason)
      throw new AiFailed(
        reason,
        `${reason}: no answer text; reasoning ${reasoningLength} chars; finish ${finishReason}; tokens in ${inTok} out ${outTok}${reasoningTok ? ` (reasoning ${reasoningTok})` : ''}; max output ${thinking.maxOutputTokens ?? 'default'}, reasoning ${thinking.label}`,
      )
    }
    await this.log(input, provider, model, inTok, outTok, true, null)
    await this.warnIfNeeded(input.projectId, input.taskId ?? null)
    return { text, model }
  }

  /**
   * Structured output: the model answers with JSON for `schema` (its refinements are checked too, though they
   * are not sent to the provider). The answer is read leniently (1.54.1, see json-output.ts): the schema goes in the
   * system prompt as well (OpenAI-compatible providers such as OpenRouter get no schema otherwise), a code fence, text
   * around the object, a `<think>` block or an answer only in the reasoning field still parse. Models that think by
   * default (OpenRouter, OpenAI reasoning models) get room for it on top of `maxOutputTokens`, and OpenRouter a low
   * effort. Failures: `empty_output` (no answer), `invalid_output` (no object that fits), `truncated` (cut off at the
   * limit with no usable object) and provider errors. Retrying may help with all of these but a 4xx / auth error,
   * so one failed attempt is retried at once (after a truncation, with more room). Every attempt is an ai_calls row;
   * the AI failure log gets the final failure, with a message that says what happened (never the model's text).
   */
  generateObject<T>(input: Parameters<AiGateway['generateObjectCall']>[0] & { schema: ZodType<T, ZodTypeDef, unknown> } & CallSite): Promise<{ object: T; model: string }> {
    return this.tracked(input, input.job, billedProject(input.billing), async () => {
      const resolved = await this.readOriginals(input, billedProject(input.billing))
      return this.retryOnce(input.signal, (extraRoom) => this.generateObjectCall<T>(resolved, { extraRoom }))
    })
  }

  private async generateObjectCall<T>(
    input: {
      job: ChatJob
      billing: BillingTarget
      system: string
      prompt: string
      schema: ZodType<T, ZodTypeDef, unknown>
      maxOutputTokens?: number
      signal?: AbortSignal
      /** The task it is about (task views phase B), logged with the call. */
      taskId?: string | null
      /** The work item it is about when no task is (phase planning), so the coordinator counts it (1.57). */
      workItemId?: string | null
      feature?: string
      /** Use the draft model's client that refuses redirects (HR AI, N1); not configured when there is none. */
      noRedirect?: boolean
    },
    attempt: { extraRoom?: boolean } = {},
  ): Promise<{ object: T; model: string }> {
    const models = this.models
    const spec = models.ids[input.job]
    const lm = input.noRedirect ? (input.job === 'draft' ? models.noRedirect?.draft : undefined) : models[input.job]
    if (!spec || !lm) throw new AiFailed('not_configured')
    const { provider, model } = parseModelId(spec)
    const projectId = billedProject(input.billing)
    await this.guard(projectId, input.taskId ?? null, model, input.job)
    const logInput = { job: input.job, projectId, taskId: input.taskId ?? null, workItemId: input.workItemId ?? null, feature: input.feature ?? null }

    // Models that think by default count it against the output limit: give them room, and OpenRouter a low effort.
    const { maxOutputTokens, callOptions, label } = this.implicitThinking(input.job, input.maxOutputTokens, !!attempt.extraRoom)
    const jsonSchema = await asSchema(input.schema).jsonSchema

    let result
    let text: string
    let reasoningText: string
    let inTok: number
    let outTok: number
    let reasoningTok: number | null
    let finishReason: string
    let servedModel: string | null
    let streamError: unknown
    try {
      result = streamText({
        model: lm,
        system: `${input.system}\n\n${jsonInstruction(jsonSchema)}`,
        prompt: input.prompt,
        output: Output.object({ schema: input.schema }),
        maxOutputTokens,
        maxRetries: 1,
        abortSignal: input.signal,
        ...callOptions,
        onError: ({ error }) => {
          streamError = error
        },
      })
      text = await result.text
      reasoningText = (await result.reasoningText) ?? ''
      const usage = await result.totalUsage
      finishReason = await result.finishReason
      servedModel = (await result.response).modelId ?? null
      if (streamError) throw streamError
      inTok = usage.inputTokens ?? 0
      outTok = usage.outputTokens ?? 0
      reasoningTok = usage.outputTokenDetails?.reasoningTokens ?? null
    } catch (err) {
      if (input.signal?.aborted) return this.abort(logInput, provider, model, null, null)
      const e = streamError ?? err
      const message = e instanceof Error ? e.message : String(e)
      await this.log(logInput, provider, model, null, null, false, message)
      throw new AiFailed('provider_error', message, e)
    }
    if (input.signal?.aborted) return this.abort(logInput, provider, model, inTok, outTok)
    // Past this point errors (e.g. DB failures while logging) are not provider errors.
    const thinkingOpts = this.thinkingIn(input.job)
    // Cut off while still thinking in the text (no closing tag yet): any JSON there is a draft (security review L3).
    const parsed = finishReason === 'length' && onlyThinking(text, thinkingOpts)
      ? ({ ok: false, problem: 'no_json', detail: 'cut off while thinking in the answer text' } as const)
      : parseObject(input.schema, text, reasoningText, thinkingOpts)
    if (!parsed.ok) {
      // Cut off at the limit: whatever came is unusable. Billed even though unusable: keep tokens and cost.
      const reason = finishReason === 'length' ? 'truncated' : parsed.problem === 'empty' ? 'empty_output' : 'invalid_output'
      const why = reason === 'truncated' ? `cut off at the output limit (${parsed.detail})` : parsed.detail
      await this.log(logInput, provider, model, inTok, outTok, false, reason)
      throw new AiFailed(
        reason,
        [
          `${reason}: ${why}`,
          `text ${text.trim().length} chars, reasoning ${reasoningText.length} chars`,
          `finish ${finishReason}`,
          `tokens in ${inTok} out ${outTok}${reasoningTok ? ` (reasoning ${reasoningTok})` : ''}`,
          `max output ${maxOutputTokens ?? 'default'}, reasoning ${label}`,
          servedModel && servedModel !== model ? `served by ${servedModel}` : null,
        ]
          .filter(Boolean)
          .join('; '),
      )
    }
    await this.log(logInput, provider, model, inTok, outTok, true, null)
    await this.warnIfNeeded(projectId, input.taskId ?? null)
    return { object: parsed.object, model }
  }

  /**
   * Multi-step tool calling: the model may call `tools` (their `execute` runs here) and is stopped after
   * `maxSteps` model calls. A tool that throws becomes an error result the model sees; the call goes on.
   * One ai_calls row with the usage of all steps, the step count, the wall-clock time and the stop reason.
   *
   * The agentic loop (1.41.0): with `limits`, the model works until it answers or a limit is near: the step budget
   * (`maxSteps` tool steps), `limits.seconds` of wall-clock time, `limits.tokens` (input + output of all steps) or
   * the remaining AI budget of the project / department. Then one last step runs with tools off and `limits.wrapUp`
   * added to the system prompt, so the model answers with what it has (stop reason `step_limit`, `time_limit`,
   * `token_limit` or `budget_limit`) instead of failing. A run still going `HARD_STOP_GRACE_MS` past the time limit
   * (a hung tool or provider) is aborted: AiFailed('timeout').
   *
   * `reasoning`: provider-native reasoning for the job's model, capped by its provider's setting; ignored where the
   * provider or model has none. `onEvent` gets the run's progress as it streams (text and reasoning deltas, tool
   * calls and results, step starts and ends); a listener that throws is ignored.
   */
  chat(input: Parameters<AiGateway['chatCall']>[0] & CallSite): ReturnType<AiGateway['chatCall']> {
    const projectId = billedProject(input.billing)
    return this.tracked(input, input.job, projectId, async () => {
      const out = await this.chatCall(await this.chatOriginals(input, projectId))
      // A run that ended without its answer (but returns what it has) is a failure all the same: in the log.
      if (out.failure) {
        const spec = this.models.ids[input.job]
        const { provider, model } = spec ? parseModelId(spec) : { provider: null, model: null }
        out.failureId = await recordAiFailure(
          this.deps.db,
          { feature: input.feature ?? input.job, job: input.job, projectId, conversationId: input.conversationId ?? null, provider, model },
          { errorClass: out.failure.errorClass, message: out.failure.message, latencyMs: out.ms, steps: out.steps, stopReason: out.stop },
        )
      }
      return out
    })
  }

  /**
   * What agentic runs in this process have spent so far and not logged yet (they log once, at the end), per budget
   * (a project id, or '' for the department): parallel replies see each other's spend before each step.
   */
  private readonly inflight = new Map<string, Map<symbol, number>>()

  private inflightOthers(key: string, me: symbol): number {
    let n = 0
    for (const [k, v] of this.inflight.get(key) ?? []) if (k !== me) n += v
    return n
  }

  private async chatCall(input: Parameters<AiGateway['chatRun']>[0]): Promise<ChatResult> {
    const me = Symbol('chat-run')
    try {
      return await this.chatRun(input, me)
    } finally {
      // After the run's ai_calls row is written: its spend counts from the log from now on.
      const runs = this.inflight.get(billedProject(input.billing) ?? '')
      runs?.delete(me)
      if (runs && !runs.size) this.inflight.delete(billedProject(input.billing) ?? '')
    }
  }

  private async chatRun(input: {
    job: ChatJob
    billing: BillingTarget
    system: string
    messages: ModelMessage[]
    tools: ToolSet
    maxSteps: number
    maxOutputTokens?: number
    signal?: AbortSignal
    reasoning?: ReasoningLevel
    limits?: { seconds: number; tokens?: number; wrapUp: (reason: ChatLimitReason) => string; graceMs?: number }
    onEvent?: (e: ChatEvent) => void
    /** What the caller sent of the conversation history, for the AI call log and the failure log. */
    history?: ChatHistoryStats
    /** The task the run works for (the AI call log, 1.63.0). */
    taskId?: string | null
    /** The work item it works for (the AI call log; the coordinator's spend counts it, 1.65.0). */
    workItemId?: string | null
    /** Who called, in the AI call log (1.64.0: chat runs logged no feature, so the cost report could not split them). */
    feature?: string
    /**
     * Checked after each step: true ends the run there (an agentic step's result was accepted, or it now waits for a
     * runner, 1.63.0). No answer step follows and no text is required.
     */
    endWhen?: () => boolean
  }, me: symbol): Promise<ChatResult> {
    const models = this.models
    const spec = models.ids[input.job]
    const lm = models[input.job]
    if (!spec || !lm) throw new AiFailed('not_configured')
    const { provider, model } = parseModelId(spec)
    const projectId = billedProject(input.billing)
    await this.guard(projectId, null, model, input.job)
    const logInput = { job: input.job, projectId, taskId: input.taskId ?? null, workItemId: input.workItemId ?? null, feature: input.feature ?? null }
    const startedAt = Date.now()
    const level = this.reasoningFor(input.job, input.reasoning)
    const runModel = level !== 'off' ? (models.reasoningModels?.[input.job] ?? lm) : lm
    const showReasoning = models.reasoningShown?.[input.job] !== false
    const thinkingOpts = this.thinkingIn(input.job)
    const emit = (e: ChatEvent) => {
      try {
        input.onEvent?.(e)
      } catch {
        // progress is best effort
      }
    }

    // Usage of every finished provider call (per call, not per step: a step whose tools are still running when
    // the call fails or is aborted has already been billed), so a failure still records what was billed.
    let stepIn = 0
    let stepOut = 0
    let text: string
    let inTok: number
    let outTok: number
    let toolCalls: ChatToolCall[]
    let stepCount: number
    let summaries: StepSummary[] = []
    let earlierText = ''
    let servedModel: string | null = null
    let responseMessages: ModelMessage[] = []
    let streamError: unknown
    let stop: ChatStopReason = 'answered'
    let wrapUpAt: number | null = null
    // Steps started so far, for a failure's log rows (the AI call log and the error log).
    let started = 0
    // The last provider call's usage: the next step resends at least as much (the estimate a step is checked by).
    let lastIn = 0
    let lastOut = 0
    const limits = input.limits
    const priced = !models.free?.[input.job]
    const budgetKey = projectId ?? ''
    const costNow = (i: number, o: number) => (priced ? Number(costOf(model, i, o) ?? 0) : 0)
    // Parallel replies on one budget: what the others spent counts before this one starts.
    if (limits && priced) {
      const left = await this.budgetLeft(projectId)
      if (left !== null && left - this.inflightOthers(budgetKey, me) <= 0) throw new AiRefused('budget_exceeded')
      if (!this.inflight.has(budgetKey)) this.inflight.set(budgetKey, new Map())
      this.inflight.get(budgetKey)!.set(me, 0)
    }
    // A run far past its time limit (a hung tool or provider) is aborted: the step boundary never came.
    const hard = new AbortController()
    let hardStopped = false
    const hardTimer = limits
      ? setTimeout(() => {
          hardStopped = true
          hard.abort()
        }, limits.seconds * 1000 + (limits.graceMs ?? HARD_STOP_GRACE_MS))
      : null
    hardTimer?.unref?.()
    const signal = input.signal ? AbortSignal.any([input.signal, hard.signal]) : hard.signal
    // Before each step: would it go past a limit? The next step is estimated from the last call (it resends the
    // conversation so far, so it costs at least as much).
    const limitReached = async (stepNumber: number): Promise<ChatLimitReason | null> => {
      if (stepNumber >= input.maxSteps) return 'step_limit'
      if (!limits) return null
      if (Date.now() - startedAt >= limits.seconds * 1000) return 'time_limit'
      if (limits.tokens && stepIn + stepOut + lastIn + lastOut > limits.tokens) return 'token_limit'
      if (priced) {
        const spent = costNow(stepIn, stepOut)
        this.inflight.get(budgetKey)?.set(me, spent)
        // The budget's live remainder: logged calls (read again now), less what other running replies have spent.
        const left = await this.budgetLeft(projectId)
        if (left !== null && spent + this.inflightOthers(budgetKey, me) + costNow(lastIn, lastOut) > left) return 'budget_limit'
      }
      return null
    }
    try {
      const result = streamText({
        model: runModel,
        system: input.system,
        messages: input.messages,
        tools: input.tools,
        // With limits, one more step than the tool budget: the last one answers with tools off.
        stopWhen: input.endWhen
          ? [isStepCount(Math.max(1, input.maxSteps) + (limits ? 1 : 0)), () => input.endWhen!()]
          : isStepCount(Math.max(1, input.maxSteps) + (limits ? 1 : 0)),
        maxOutputTokens: outputLimit(input.maxOutputTokens, level),
        maxRetries: 1,
        abortSignal: signal,
        ...reasoningCallOptions(models.reasoningKinds?.[input.job], level),
        ...(limits
          ? {
              prepareStep: async ({ stepNumber, messages }: { stepNumber: number; messages: ModelMessage[] }) => {
                // Earlier tool results go in trimmed (each step would otherwise resend all of them in full).
                const trimmed = stepNumber > TOOL_RESULTS_KEPT ? { messages: trimToolResults(messages) } : {}
                if (wrapUpAt !== null) return { ...trimmed, toolChoice: 'none' as const }
                const reason = stepNumber > 0 ? await limitReached(stepNumber) : null
                if (!reason) return trimmed
                stop = reason
                wrapUpAt = stepNumber
                emit({ type: 'limit', reason })
                return { ...trimmed, toolChoice: 'none' as const, instructions: `${input.system}\n\n${limits.wrapUp(reason)}` }
              },
            }
          : {}),
        onError: ({ error }) => {
          streamError = error
        },
        onLanguageModelCallEnd: (call) => {
          lastIn = call.usage.inputTokens ?? 0
          lastOut = call.usage.outputTokens ?? 0
          stepIn += lastIn
          stepOut += lastOut
        },
      })
      for await (const part of result.fullStream) {
        if (part.type === 'start-step') emit({ type: 'step-start', step: started++ })
        else if (part.type === 'text-delta') emit({ type: 'text', delta: part.text })
        // Reasoning the provider returns as text (summaries, or plain thinking); encrypted / redacted reasoning has none.
        // Only summaries are shown: models that return their raw thinking (Claude 3.7 Sonnet) are not.
        else if (part.type === 'reasoning-delta' && part.text && showReasoning) emit({ type: 'reasoning', delta: part.text })
        else if (part.type === 'tool-call') emit({ type: 'tool-call', id: part.toolCallId, name: part.toolName, input: part.input })
        else if (part.type === 'tool-result') emit({ type: 'tool-result', id: part.toolCallId, name: part.toolName, ok: !isErrorOutput(part.output), output: part.output })
        else if (part.type === 'tool-error') emit({ type: 'tool-result', id: part.toolCallId, name: part.toolName, ok: false, output: null })
        else if (part.type === 'finish-step') emit({ type: 'step-end', finishReason: part.finishReason })
      }
      // A model that thinks in the answer text (`<think>` blocks, or Qwen's lone `</think>`): the reply kept is the
      // answer only (1.87.1). The live stream still shows what came; a server that splits the reasoning out
      // (vLLM's `--reasoning-parser`) sends it as reasoning instead.
      text = cleanThinking(await result.text, thinkingOpts)
      const usage = await result.totalUsage
      const steps = await result.steps
      if (streamError) throw streamError
      inTok = usage.inputTokens ?? 0
      outTok = usage.outputTokens ?? 0
      stepCount = steps.length
      summaries = steps.map(summarizeStep)
      // What the model wrote before its last step ("let me check…"), kept in case no answer comes.
      earlierText = steps
        .slice(0, -1)
        .map((st) => cleanThinking(st.text, thinkingOpts).trim())
        .filter(Boolean)
        .join('\n\n')
      servedModel = steps.at(-1)?.response.modelId ?? null
      responseMessages = steps.flatMap((st) => st.response.messages)
      // Without limits, a loop cut by the step count ends on tool calls.
      if (!limits && steps.at(-1)?.finishReason === 'tool-calls') stop = 'step_limit'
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
      const run = { durationMs: Date.now() - startedAt, steps: started || null, stopReason: hardStopped ? 'timeout' : wrapUpAt !== null ? stop : null, history: input.history ?? null }
      const partial = (stopReason: ChatStopReason, failure: NonNullable<ChatResult['failure']>): ChatResult => ({
        text: '',
        steps: started,
        toolCalls: [],
        model,
        stop: stopReason,
        usage: { inputTokens: stepIn, outputTokens: stepOut },
        ms: run.durationMs,
        reasoning: level,
        failure,
        failureId: null,
        truncated: false,
        messages: [],
        endedEarly: false,
      })
      // Long past its time limit (a hung tool or provider): stopped; the caller answers with what is left, from
      // the plan, and the run is in the failure log.
      if (hardStopped && !input.signal?.aborted) {
        await this.log(logInput, provider, model, doneIn, doneOut, false, 'timeout', run)
        await this.warnIfNeeded(projectId, null)
        const limit = `${limits!.seconds}s + ${Math.round((limits!.graceMs ?? HARD_STOP_GRACE_MS) / 1000)}s grace`
        return partial('timeout', { errorClass: 'timeout', message: `no answer within the time limit (${limit}) after ${started} step(s)` })
      }
      if (input.signal?.aborted) return this.abort(logInput, provider, model, doneIn, doneOut, run)
      const e = streamError ?? err
      // The wrap-up step went wrong (the provider's error, or a tool call although tools are off): the run ends at its
      // limit without the model's answer; logged as an error, and the caller says what is left.
      if (wrapUpAt !== null) {
        const message = errorSummary(e)
        await this.log(logInput, provider, model, doneIn, doneOut, false, message, { ...run, stopReason: stop })
        await this.warnIfNeeded(projectId, null)
        const errorClass: AiErrorClass = /tool choice|tool call/i.test(message) ? 'invalid_output' : providerErrorClass(e)
        return partial(stop, { errorClass, message: `the wrap-up step failed: ${message}` })
      }
      const message = e instanceof Error ? e.message : String(e)
      await this.log(logInput, provider, model, doneIn, doneOut, false, message, run)
      throw Object.assign(new AiFailed('provider_error', message, e), { run: { steps: run.steps, stopReason: run.stopReason, tokens: stepIn + stepOut } })
    } finally {
      if (hardTimer) clearTimeout(hardTimer)
    }
    // An abort can also end the loop early without an error: never return a partial result as success.
    if (input.signal?.aborted) return this.abort(logInput, provider, model, inTok, outTok, { durationMs: Date.now() - startedAt, steps: stepCount, stopReason: stop })
    // Cut at the output limit: the answer is there but incomplete.
    let truncated = !!text.trim() && summaries.at(-1)?.finish === 'length'
    let answerStep: string | null = null
    const endedEarly = !!input.endWhen?.()
    // The run ended without an answer (a step that only reasoned until the output limit, an empty last step, tool
    // calls at the step limit): one more step, tools off and thinking at its lowest, answers from what the run has.
    // Never past the AI budget.
    if (!text.trim() && !endedEarly && (stop as ChatStopReason) !== 'budget_limit') {
      const kind = models.reasoningKinds?.[input.job]
      const answerLevel: ReasoningLevel = level === 'off' ? 'off' : 'low'
      const extra = await this.answerStep({
        model: runModel,
        system: `${input.system}\n\n${ANSWER_STEP_NOTE}`,
        messages: [...input.messages, ...withoutEmptyTail(responseMessages)],
        tools: input.tools,
        maxOutputTokens: outputLimit(input.maxOutputTokens, answerLevel),
        callOptions: reasoningCallOptions(kind, level === 'off' ? 'off' : 'none'),
        signal: input.signal,
        emit,
        stepNumber: () => started++,
        thinking: thinkingOpts,
      })
      if (input.signal?.aborted) {
        return this.abort(logInput, provider, model, inTok + extra.inputTokens, outTok + extra.outputTokens, { durationMs: Date.now() - startedAt, steps: started, stopReason: stop })
      }
      inTok += extra.inputTokens
      outTok += extra.outputTokens
      stepIn += extra.inputTokens
      stepOut += extra.outputTokens
      if (extra.summary) {
        summaries.push(extra.summary)
        stepCount++
      }
      answerStep = extra.error ? `failed (${extra.error})` : extra.summary ? `${stepKind(extra.summary)}/${extra.summary.finish}` : 'not run'
      if (extra.text.trim()) {
        text = extra.text
        truncated = extra.summary?.finish === 'length'
        responseMessages = [...withoutEmptyTail(responseMessages), { role: 'assistant', content: extra.text }]
      }
    }
    // Still nothing: what the model wrote along the way is a partial answer, never a generic failure.
    if (!text.trim() && earlierText && !endedEarly) {
      text = earlierText
      truncated = true
    }
    const ms = Date.now() - startedAt
    const run = { durationMs: ms, steps: stepCount, stopReason: stop, history: input.history ?? null }
    // A run a limit cut short may end without text (the caller says what is left); otherwise no text is a failure.
    if (!text.trim() && !endedEarly && (!limits || stop === 'answered')) {
      await this.log(logInput, provider, model, inTok, outTok, false, 'empty_output', run)
      const why = runDiagnostics({
        steps: summaries,
        inputTokens: inTok,
        outputTokens: outTok,
        maxOutputTokens: outputLimit(input.maxOutputTokens, level),
        reasoning: level,
        servedModel,
        answerStep,
        history: input.history ?? null,
      })
      throw Object.assign(new AiFailed('empty_output', why), { run: { steps: stepCount, stopReason: stop, tokens: inTok + outTok } })
    }
    await this.log(logInput, provider, model, inTok, outTok, true, null, run)
    await this.warnIfNeeded(projectId, null)
    return { text, steps: stepCount, toolCalls, model, stop, usage: { inputTokens: inTok, outputTokens: outTok }, ms, reasoning: level, failure: null, failureId: null, truncated, messages: responseMessages, endedEarly }
  }

  /**
   * The extra answer step of a run that ended without text (1.47.1): tools stay declared (a conversation with tool
   * calls needs them) but cannot run, and the model is told to answer now. Never throws: a failure is reported.
   */
  private async answerStep(a: {
    model: LanguageModel
    system: string
    messages: ModelMessage[]
    tools: ToolSet
    maxOutputTokens: number | undefined
    callOptions: ReturnType<typeof reasoningCallOptions>
    signal?: AbortSignal
    emit: (e: ChatEvent) => void
    stepNumber: () => number
    thinking: ThinkingOptions
  }): Promise<{ text: string; inputTokens: number; outputTokens: number; summary: StepSummary | null; error: string | null }> {
    let inputTokens = 0
    let outputTokens = 0
    let streamError: unknown
    const timeout = AbortSignal.timeout(ANSWER_STEP_MS)
    try {
      const inert = Object.fromEntries(Object.entries(a.tools).map(([name, t]) => [name, { ...t, execute: undefined }])) as ToolSet
      const result = streamText({
        model: a.model,
        system: a.system,
        messages: a.messages,
        tools: inert,
        toolChoice: 'none',
        stopWhen: isStepCount(1),
        maxOutputTokens: a.maxOutputTokens,
        maxRetries: 1,
        abortSignal: a.signal ? AbortSignal.any([a.signal, timeout]) : timeout,
        ...a.callOptions,
        onError: ({ error }) => {
          streamError = error
        },
        onLanguageModelCallEnd: (call) => {
          inputTokens += call.usage.inputTokens ?? 0
          outputTokens += call.usage.outputTokens ?? 0
        },
      })
      for await (const part of result.fullStream) {
        if (part.type === 'start-step') a.emit({ type: 'step-start', step: a.stepNumber() })
        else if (part.type === 'text-delta') a.emit({ type: 'text', delta: part.text })
        else if (part.type === 'finish-step') a.emit({ type: 'step-end', finishReason: part.finishReason })
      }
      const steps = await result.steps
      if (streamError) throw streamError
      const last = steps.at(-1)
      return { text: cleanThinking(last?.text ?? '', a.thinking), inputTokens, outputTokens, summary: last ? summarizeStep(last) : null, error: null }
    } catch (err) {
      return { text: '', inputTokens, outputTokens, summary: null, error: errorSummary(streamError ?? err) }
    }
  }

  /** How `job`'s replies carry thinking in their text (see ThinkingOptions in json-output.ts). */
  private thinkingIn(job: ChatJob): ThinkingOptions {
    const spec = this.models.ids[job]
    return { loneClose: !!spec && thinksInText(this.models.endpoints?.[job], parseModelId(spec).model) }
  }

  /** The reasoning level a call on `job` gets: the wish, capped by the provider's setting; off where unsupported. */
  reasoningFor(job: ChatJob, wish: ReasoningLevel | undefined): ReasoningLevel {
    const ceiling = this.models.reasoning?.[job]
    if (!wish || !ceiling) return 'off'
    return minReasoning(wish, ceiling)
  }

  /** What is left of the budget a project-less (department) or project call is billed to; null when unlimited. */
  private async budgetLeft(projectId: string | null): Promise<number | null> {
    const usage = projectId ? await monthUsage(this.deps.db, projectId) : await departmentMonthUsage(this.deps.db)
    return usage.budgetUsd === null ? null : Math.max(0, usage.budgetUsd - usage.costUsd)
  }

  /**
   * Whether the budget that pays for a call can cover an agentic step of `tokens` (input + output) on `job`'s model
   * (1.63.0, D5): false only when the remaining budget is below that estimate. No budget, a free model or an unpriced
   * one (refused anyway on a budgeted project) count as covered. The estimate takes nine tenths of the tokens as input.
   */
  async coversLoop(billing: BillingTarget, job: ChatJob, tokens: number): Promise<{ covered: boolean; estimateUsd: number | null; leftUsd: number | null }> {
    const { models, unusable } = await this.modelsFor(job, billedProject(billing))
    const spec = models.ids[job]
    // A project model that is not usable: the call itself fails (`not_configured`), nothing to estimate here.
    if (unusable || !spec || models.free?.[job]) return { covered: true, estimateUsd: null, leftUsd: null }
    const est = costOf(parseModelId(spec).model, Math.round(tokens * 0.9), Math.round(tokens * 0.1))
    const estimateUsd = est === null || est === undefined ? null : Number(est)
    const leftUsd = await this.budgetLeft(billedProject(billing))
    if (leftUsd === null || estimateUsd === null) return { covered: true, estimateUsd, leftUsd }
    return { covered: leftUsd >= estimateUsd, estimateUsd, leftUsd }
  }

  /**
   * About what one token of a loop on `job` costs (the same 90/10 input/output mix as `coversLoop`), in USD; null for a
   * free or unpriced model. A coordinator re-plan fits its tokens to the item's spend cap with it (1.65.0).
   */
  usdPerToken(job: ChatJob): number | null {
    const spec = this.base.ids[job]
    if (!spec || this.base.free?.[job]) return null
    const est = costOf(parseModelId(spec).model, 900_000, 100_000)
    return est === null || est === undefined ? null : Number(est) / 1_000_000
  }

  /** The job's model id as configured for the department (`provider:model`); a project's own: `modelIdFor`. */
  modelId(job: ChatJob): string | null {
    return this.base.ids[job] ?? null
  }

  /** The fast job's provider has its own web search tool (Anthropic, OpenAI, OpenRouter). */
  hasNativeWebSearch(): boolean {
    return !!this.base.webSearch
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
    const native = this.models.webSearch
    return this.tracked({ feature: 'web', ...input }, 'fast', billedProject(input.billing), () => this.nativeWebSearchCall(input), native?.id)
  }

  private async nativeWebSearchCall(input: { billing: BillingTarget; query: string; signal?: AbortSignal }): Promise<WebSearchResult[]> {
    const native = this.models.webSearch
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
  acceptsImages(job: ChatJob): boolean {
    return !!this.base.images?.[job] && !!this.base[job]
  }

  embed(input: { projectId: string | null; texts: string[] } & CallSite): Promise<number[][] | null> {
    return this.tracked({ feature: 'embed', ...input }, 'embed', input.projectId, () => this.embedCall(input))
  }

  private async embedCall(input: { projectId: string | null; texts: string[] }): Promise<number[][] | null> {
    const models = this.models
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
    let models = this.base
    let failedSpec: string | null = null
    try {
      const own = await this.modelsFor(job, projectId)
      models = own.models
      if (own.unusable) {
        // Security review M2: never send the project's deep work to another provider than the one an admin chose.
        failedSpec = own.unusable
        throw new AiFailed(
          'not_configured',
          `the project's own deep model ${own.unusable} is not usable (its provider is removed, switched off or not set up): an admin sets another one in the project's Settings → AI & budget`,
        )
      }
      // Always in a scope of its own: a call never reads the models of a call it was started from (review L4).
      return await this.scope.run(models, call)
    } catch (err) {
      if (err instanceof AiFailed || err instanceof AiRefused) {
        const spec = modelId ?? failedSpec ?? models.ids[job] ?? null
        if (err instanceof AiFailed && !err.modelSpec) err.modelSpec = spec
        const { provider, model } = spec ? parseModelId(spec) : { provider: null, model: null }
        err.failureId = await recordAiFailure(
          this.deps.db,
          { feature: site.feature ?? job, job, projectId, conversationId: site.conversationId ?? null, provider, model },
          {
            errorClass: err.errorClass,
            message: err instanceof AiFailed ? err.message : null,
            latencyMs: Date.now() - started,
            steps: err instanceof AiFailed ? (err.run?.steps ?? null) : null,
            stopReason: err instanceof AiFailed ? (err.run?.stopReason ?? null) : null,
          },
        )
      }
      throw err
    }
  }

  /** The caller aborted: log what was billed (ok false, error 'aborted') and throw AiFailed('aborted'). */
  private async abort(
    input: { job: AiJob; projectId: string | null; taskId?: string | null; workItemId?: string | null; feature?: string | null },
    provider: string,
    model: string,
    inputTokens: number | null,
    outputTokens: number | null,
    run?: RunStats,
  ): Promise<never> {
    await this.log(input, provider, model, inputTokens, outputTokens, false, 'aborted', run)
    throw new AiFailed('aborted')
  }

  private async log(
    input: { job: AiJob; projectId: string | null; taskId?: string | null; workItemId?: string | null; feature?: string | null },
    provider: string,
    model: string,
    inputTokens: number | null,
    outputTokens: number | null,
    ok: boolean,
    error: string | null,
    run?: RunStats,
  ): Promise<void> {
    await this.deps.db.insert(aiCalls).values({
      ...(run ? { steps: run.steps, durationMs: run.durationMs, stopReason: run.stopReason, history: run.history ?? null } : {}),
      projectId: input.projectId,
      taskId: input.taskId ?? null,
      workItemId: input.workItemId ?? null,
      job: input.job,
      feature: input.feature ?? null,
      provider,
      model,
      inputTokens,
      outputTokens,
      costUsd:
        inputTokens === null
          ? null
          : input.job !== 'runner' && input.job !== 'web' && this.models.free?.[input.job]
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
    const priced = model === null || !!this.models.free?.[job] || isPriced(model)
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
