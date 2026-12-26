import { z } from 'zod'

/**
 * The runner queue (งานของ runner / คิว, 1.40): runner work waiting or running, and why each waits, as the claim
 * would decide it. A reason is a code the portal words (Thai first) with its params; never free text from core.
 */
export const WaitReasonCode = z.enum([
  // The task itself
  'proposed',
  'approval',
  'write_not_granted',
  'no_ai',
  'work_item_not_active',
  'project_archived',
  'minutes_budget',
  'ai_budget',
  'parked',
  'ai_gave_up',
  // 1.128.1: what holds a workflow task from every runner: its phase, another project, or an earlier repository.
  'phase_on_hold',
  'phase_taken_over',
  'waiting_on_project',
  'repos_waiting',
  // D8: a follow-up waits for the runner that holds its agent session (with `runner` and `until`).
  'waiting_for_home_runner',
  // The runners
  'no_runner',
  'no_runner_online',
  'all_paused',
  // One online runner (with `runner`)
  'runner_paused',
  'runner_on_demand',
  'runner_no_capability',
  'runner_not_member',
  'runner_not_polled',
  'runner_repo',
  'runner_tool',
  'runner_version',
  'runner_no_write',
  'runner_owner_cannot_write',
  // Phase C (independent review, D3): the runner wrote the code under review.
  'runner_wrote_code',
  'runner_outside_hours',
  'runner_busy',
  'runner_personal',
  // Some runner may take it: it waits for that runner's next poll.
  'ready',
])
export type WaitReasonCode = z.infer<typeof WaitReasonCode>

export const WaitReason = z.object({
  code: WaitReasonCode,
  /** The runner the reason is about (runner reasons). */
  runner: z.string().optional(),
  /** Its id (runner reasons, 1.41.1): the portal links a missing capability to the runner's edit dialog. */
  runnerId: z.string().optional(),
  /** `runner_repo`: the repo it cannot reach; `runner_tool`: the tool tag; `runner_version`: the minimum version; `runner_no_capability`: the capability. */
  repo: z.string().optional(),
  tool: z.string().optional(),
  version: z.string().optional(),
  capability: z.string().optional(),
  /** `waiting_for_home_runner`: when other runners may take it. */
  until: z.string().optional(),
})
export type WaitReason = z.infer<typeof WaitReason>

export const QueueItemKind = z.enum(['agent', 'workflow'])
export type QueueItemKind = z.infer<typeof QueueItemKind>

export const QueueItem = z.object({
  kind: QueueItemKind,
  /** Agent task id, or workflow task id. */
  id: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  /** Agent tasks: the preset key; workflow tasks: the step task's capability. */
  presetKey: z.string(),
  presetTitle: z.object({ th: z.string(), en: z.string() }).nullable(),
  /** Workflow tasks: the step task's title. */
  title: z.object({ th: z.string(), en: z.string() }).nullable(),
  goal: z.string(),
  repos: z.array(z.string()),
  requestedByName: z.string().nullable(),
  workItemId: z.string().nullable(),
  conversationId: z.string().nullable(),
  state: z.enum(['proposed', 'approval', 'queued', 'running']),
  createdAt: z.string(),
  /** Running: the runner working it and since when. */
  runnerName: z.string().nullable(),
  runStartedAt: z.string().nullable(),
  /** Why it waits (queued and approval only): the task's own reason first, else one per online runner. */
  reasons: z.array(WaitReason),
  /** The viewer may cancel it (who asked, a PM, an admin). */
  canCancel: z.boolean(),
  /** The viewer may put a running one back in the queue (a PM, an admin). */
  canRequeue: z.boolean(),
})
export type QueueItem = z.infer<typeof QueueItem>

export const QueueRunner = z.object({
  id: z.string(),
  name: z.string(),
  ownerName: z.string(),
  kind: z.string(),
  mode: z.string(),
  capabilities: z.array(z.string()),
  version: z.string().nullable(),
  paused: z.boolean(),
  online: z.boolean(),
  lastSeenAt: z.string().nullable(),
  /** What it last asked core for (runner 1.40+ core records it): repo keys and tool tags. */
  lastPollAt: z.string().nullable(),
  repos: z.array(z.string()).nullable(),
  tools: z.array(z.string()).nullable(),
  activeRuns: z.number().int(),
  maxConcurrent: z.number().int(),
  /** The viewer may edit it (its owner or an admin, as `PATCH /runners/:id`). */
  editable: z.boolean(),
})
export type QueueRunner = z.infer<typeof QueueRunner>

export const RunnerQueue = z.object({
  items: z.array(QueueItem),
  runners: z.array(QueueRunner),
  /** Admins see every project and every runner; staff the projects they belong to and the runners that serve them. */
  all: z.boolean(),
})
export type RunnerQueue = z.infer<typeof RunnerQueue>

/** The latest runner-reported state from a poll (stored on the runner row). */
export const RunnerPoll = z.object({
  at: z.string(),
  repos: z.array(z.string()),
  tools: z.array(z.string()).nullable(),
  write: z.boolean(),
  files: z.boolean(),
  unanchored: z.boolean(),
})
export type RunnerPoll = z.infer<typeof RunnerPoll>

/**
 * AI failure log (ผู้ดูแล → AI → บันทึกข้อผิดพลาด, 1.40): each failed or refused gateway call. `errorClass` is a stable
 * code; `message` is the provider's one-line error with secrets redacted (admins only). Kept 30 days.
 */
export const AiErrorClass = z.enum([
  'timeout',
  'rate_limited',
  'overloaded',
  'auth',
  'network',
  'provider_error',
  'invalid_output',
  'truncated',
  'empty_output',
  'aborted',
  'not_configured',
  'budget_exceeded',
  'no_ai',
  'unpriced_model',
  'tool_error',
  'internal',
])
export type AiErrorClass = z.infer<typeof AiErrorClass>

export const AI_FAILURE_RETENTION_DAYS = 30

export const AiFailure = z.object({
  id: z.string(),
  createdAt: z.string(),
  feature: z.string(),
  job: z.string().nullable(),
  projectId: z.string().nullable(),
  projectName: z.string().nullable(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  errorClass: AiErrorClass,
  message: z.string().nullable(),
  latencyMs: z.number().int().nullable(),
  /** An agentic chat run (1.41): the steps it started and why it stopped; null for other calls. */
  steps: z.number().int().nullable().default(null),
  stopReason: z.string().nullable().default(null),
  conversationId: z.string().nullable(),
})
export type AiFailure = z.infer<typeof AiFailure>

export const AiFailureQuery = z.object({
  feature: z.string().max(40).optional(),
  errorClass: AiErrorClass.optional(),
  projectId: z.string().uuid().optional(),
  q: z.string().max(200).optional(),
  /** Created before this time (paging, newest first). */
  before: z.string().datetime().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
})
export type AiFailureQuery = z.infer<typeof AiFailureQuery>

/** Why the chat assistant could not answer: the category in `[[secretary.failed:<reason>]]`. */
export const ChatFailureReason = z.enum([
  'budget_exceeded',
  'no_ai',
  'ai_unavailable',
  'timeout',
  'busy',
  'network',
  'provider_error',
  'tool_error',
  'ai_failed',
])
export type ChatFailureReason = z.infer<typeof ChatFailureReason>

/** The chat failure's words (Thai, then English), for LINE / Telegram and as the portal's source of truth. */
export const CHAT_FAILURE_TEXT: Record<ChatFailureReason, { th: string; en: string }> = {
  budget_exceeded: {
    th: 'ผู้ช่วยตอบไม่ได้ในตอนนี้ เพราะงบประมาณ AI ของเดือนนี้หมดแล้ว กรุณาแจ้งผู้ดูแลระบบ',
    en: "The assistant can't answer right now: this month's AI budget has been used up. Please ask an administrator.",
  },
  no_ai: {
    th: 'ผู้ช่วยตอบในห้องนี้ไม่ได้ เพราะโครงการนี้ตั้งค่า "ไม่ส่งโครงการนี้ให้ AI"',
    en: 'The assistant can\'t answer here: this project is marked "do not send to AI".',
  },
  ai_unavailable: {
    th: 'ผู้ช่วยยังใช้งานไม่ได้ในตอนนี้ เพราะยังไม่ได้ตั้งค่า AI หรือการเชื่อมต่อผู้ให้บริการ AI ไม่ถูกต้อง กรุณาแจ้งผู้ดูแลระบบ',
    en: "The assistant isn't available right now: AI is not set up, or the AI provider connection is not valid. Please ask an administrator.",
  },
  timeout: {
    th: 'ผู้ช่วยตอบไม่สำเร็จ เพราะผู้ให้บริการ AI ตอบช้าเกินเวลาที่กำหนด กรุณาลองใหม่อีกครั้ง',
    en: "The assistant couldn't answer: the AI provider took too long. Please try again.",
  },
  busy: {
    th: 'ผู้ช่วยตอบไม่สำเร็จ เพราะผู้ให้บริการ AI มีผู้ใช้งานมากหรือจำกัดจำนวนครั้ง กรุณารอสักครู่แล้วลองใหม่',
    en: "The assistant couldn't answer: the AI provider is busy or rate-limited. Please wait a moment and try again.",
  },
  network: {
    th: 'ผู้ช่วยตอบไม่สำเร็จ เพราะเชื่อมต่อผู้ให้บริการ AI ไม่ได้ กรุณาลองใหม่อีกครั้ง',
    en: "The assistant couldn't answer: the AI provider could not be reached. Please try again.",
  },
  provider_error: {
    th: 'ผู้ช่วยตอบไม่สำเร็จ เพราะผู้ให้บริการ AI ตอบกลับด้วยข้อผิดพลาด กรุณาลองใหม่อีกครั้ง',
    en: "The assistant couldn't answer: the AI provider returned an error. Please try again.",
  },
  tool_error: {
    th: 'ผู้ช่วยตอบไม่สำเร็จ เพราะเกิดข้อผิดพลาดระหว่างทำตามคำตอบ (เครื่องมือของผู้ช่วย) กรุณาลองใหม่อีกครั้ง',
    en: "The assistant couldn't answer: something went wrong while carrying out the answer (an assistant tool). Please try again.",
  },
  ai_failed: {
    th: 'ผู้ช่วยตอบไม่สำเร็จในครั้งนี้ กรุณาลองใหม่อีกครั้ง',
    en: "The assistant couldn't answer this time. Please try again in a moment.",
  },
}

/** `[[secretary.failed:<reason>]]` or `[[secretary.failed:<reason>:<failure id>]]` → its parts; null for other text. */
export function parseChatFailure(text: string): { reason: ChatFailureReason; failureId: string | null } | null {
  const m = /^\[\[secretary\.failed:([a-z_]+)(?::([0-9a-f-]{36}))?\]\]$/.exec(text.trim())
  if (!m) return null
  const reason = ChatFailureReason.safeParse(m[1])
  return { reason: reason.success ? reason.data : 'ai_failed', failureId: m[2] ?? null }
}
