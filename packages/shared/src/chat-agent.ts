import { z } from 'zod'

/**
 * The secretary's agentic loop (1.41.0): for a non-trivial question it plans (a todo list it updates), works through
 * tool calls, checks, and only then answers, within a step and time budget. Its progress is streamed to the asker
 * (a live-only `chat.progress` event) and a short trace is kept on the reply.
 */

/** Provider-native reasoning ("thinking"): off, or how much the model may think before it answers. */
export const ReasoningLevel = z.enum(['off', 'low', 'medium', 'high'])
export type ReasoningLevel = z.infer<typeof ReasoningLevel>
export const REASONING_LEVELS = ReasoningLevel.options

/** The lower of two levels (a ceiling applied to a wish). */
export function minReasoning(a: ReasoningLevel, b: ReasoningLevel): ReasoningLevel {
  return REASONING_LEVELS[Math.min(REASONING_LEVELS.indexOf(a), REASONING_LEVELS.indexOf(b))]!
}

export const CHAT_AGENT_STEPS_MIN = 1
export const CHAT_AGENT_STEPS_MAX = 60
export const CHAT_AGENT_SECONDS_MIN = 20
/**
 * At most 7 minutes per reply: with the gateway's 90-second hard stop and a 90-second margin for loading the
 * history and posting the reply, a reply always ends inside the job queue's 10-minute limit (which would kill it).
 */
export const CHAT_AGENT_SECONDS_MAX = 420
/** Input + output tokens of all steps of one reply (each step resends the conversation, so this is the cost cap). */
export const CHAT_AGENT_TOKENS_MIN = 20_000
export const CHAT_AGENT_TOKENS_MAX = 2_000_000
export const CHAT_AGENT_TOKENS_DEFAULT = 200_000

const steps = z.number().int().min(CHAT_AGENT_STEPS_MIN).max(CHAT_AGENT_STEPS_MAX)
const seconds = z.number().int().min(CHAT_AGENT_SECONDS_MIN).max(CHAT_AGENT_SECONDS_MAX)
const tokens = z.number().int().min(CHAT_AGENT_TOKENS_MIN).max(CHAT_AGENT_TOKENS_MAX)

/**
 * Department limits for the secretary (admins): the most tool steps, seconds and tokens per reply, and the reasoning
 * level. Settings saved before `maxTokens` existed get the default.
 */
export const ChatAgentSettings = z.object({
  maxSteps: steps,
  maxSeconds: seconds,
  maxTokens: tokens.default(CHAT_AGENT_TOKENS_DEFAULT),
  reasoning: ReasoningLevel,
})
export type ChatAgentSettings = z.infer<typeof ChatAgentSettings>

export const CHAT_AGENT_DEFAULTS: ChatAgentSettings = { maxSteps: 30, maxSeconds: 240, maxTokens: CHAT_AGENT_TOKENS_DEFAULT, reasoning: 'medium' }

/** A project's own limits (its PM): each one unset (the department's) or lower than the department's. */
export const ProjectChatAgent = z.object({
  maxSteps: steps.nullable().default(null),
  maxSeconds: seconds.nullable().default(null),
  maxTokens: tokens.nullable().default(null),
  reasoning: ReasoningLevel.nullable().default(null),
})
export type ProjectChatAgent = z.infer<typeof ProjectChatAgent>

/** The limits a reply runs under: the project's values, never above the department's. */
export function effectiveChatAgent(dept: ChatAgentSettings, project?: Partial<ProjectChatAgent> | null): ChatAgentSettings {
  return {
    maxSteps: Math.min(dept.maxSteps, project?.maxSteps ?? dept.maxSteps),
    maxSeconds: Math.min(dept.maxSeconds, project?.maxSeconds ?? dept.maxSeconds),
    maxTokens: Math.min(dept.maxTokens, project?.maxTokens ?? dept.maxTokens),
    reasoning: minReasoning(dept.reasoning, project?.reasoning ?? dept.reasoning),
  }
}

/** One plan item the AI keeps up to date. */
export const ChatPlanItem = z.object({
  text: z.string().max(200),
  status: z.enum(['pending', 'in_progress', 'done', 'skipped']),
})
export type ChatPlanItem = z.infer<typeof ChatPlanItem>

/**
 * One tool step, labelled for people: `kind` is the tool family (portal icon), `label` a short Thai line
 * ("อ่านไฟล์ src/app.ts"); requester-visible threads keep only generic labels.
 */
export const ChatStep = z.object({
  kind: z.string().max(40),
  label: z.string().max(200),
  status: z.enum(['running', 'done', 'failed']),
})
export type ChatStep = z.infer<typeof ChatStep>

/**
 * Why the loop ended: the model answered, a limit made it answer with what it had, or (`timeout`) the run was still
 * going long after its time limit and was stopped (the reply then lists what is left).
 */
export const ChatStopReason = z.enum(['answered', 'step_limit', 'time_limit', 'token_limit', 'budget_limit', 'timeout'])
export type ChatStopReason = z.infer<typeof ChatStopReason>

/** What a reply took (kept on the reply and in the AI call log). */
export const ChatTraceStats = z.object({
  steps: z.number().int(),
  toolCalls: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  ms: z.number().int(),
  stop: ChatStopReason,
  reasoning: ReasoningLevel,
})
export type ChatTraceStats = z.infer<typeof ChatTraceStats>

/** The trace kept on a secretary reply: the plan, the tool steps, a short reasoning summary (own chats only), stats. */
export const ChatTrace = z.object({
  plan: z.array(ChatPlanItem).default([]),
  steps: z.array(ChatStep).default([]),
  reasoning: z.string().nullable().default(null),
  stats: ChatTraceStats,
  /**
   * The question looked like a new topic, so the older messages were not sent (1.47.1): the portal offers to start
   * a new conversation under the reply.
   */
  newTopic: z.boolean().optional(),
})
export type ChatTrace = z.infer<typeof ChatTrace>

/**
 * Payload of the live-only `chat.progress` event, sent to the asker only (`personId`): the turn's state so far.
 * `text`: the answer as it streams (the last step's text); `reasoning`: the provider's reasoning summary, clipped
 * (never encrypted / redacted reasoning).
 */
export const ChatProgress = z.object({
  conversationId: z.string().uuid(),
  triggerId: z.string().uuid(),
  phase: z.enum(['thinking', 'working', 'answering', 'done']),
  plan: z.array(ChatPlanItem),
  steps: z.array(ChatStep),
  reasoning: z.string().nullable(),
  text: z.string(),
  startedAt: z.string(),
})
export type ChatProgress = z.infer<typeof ChatProgress>
