import {
  CHAT_AGENT_SECONDS_MAX,
  CHAT_AGENT_SECONDS_MIN,
  CHAT_AGENT_STEPS_MAX,
  CHAT_AGENT_STEPS_MIN,
  CHAT_AGENT_TOKENS_MAX,
  CHAT_AGENT_TOKENS_MIN,
  ChatProgress,
  type ChatAgentSettings,
  type ChatPlanItem,
  type LiveEvent,
  type Message,
} from '@yoda/shared'

/** The secretary's live progress and kept trace in the chat (1.41.0): pure helpers for the panel and the page. */

const STEP_ICONS: Record<string, string> = {
  knowledge: 'mdi-book-open-variant',
  code: 'mdi-code-tags',
  web: 'mdi-web',
  project: 'mdi-folder-outline',
  work: 'mdi-clipboard-text-outline',
  infra: 'mdi-server-outline',
  runner: 'mdi-robot-outline',
  propose: 'mdi-card-text-outline',
  intake: 'mdi-form-select',
  note: 'mdi-note-edit-outline',
}
export const stepIcon = (kind: string): string => STEP_ICONS[kind] ?? 'mdi-wrench-outline'

export function planIcon(status: ChatPlanItem['status']): string {
  if (status === 'done') return 'mdi-check-circle'
  if (status === 'in_progress') return 'mdi-progress-clock'
  if (status === 'skipped') return 'mdi-minus-circle-outline'
  return 'mdi-checkbox-blank-circle-outline'
}

export const elapsedSeconds = (startedAt: string, now: number): number => Math.max(0, Math.round((now - Date.parse(startedAt)) / 1000))

/** The progress a live event carries for the open conversation; null for anything else. */
export function progressFor(e: LiveEvent, conversationId: string | null): ChatProgress | null {
  if (e.type !== 'chat.progress' || !conversationId) return null
  const p = ChatProgress.safeParse(e.payload)
  return p.success && p.data.conversationId === conversationId ? p.data : null
}

/**
 * The live progress still to show: none once the turn is done or its reply (a message answering the trigger or a
 * later one) has arrived.
 */
export function activeProgress(p: ChatProgress | null, messages: Message[]): ChatProgress | null {
  if (!p || p.phase === 'done') return null
  const trigger = messages.find(m => m.id === p.triggerId)
  if (trigger && messages.some(m => m.seq > trigger.seq && m.authorKind !== 'person')) return null
  return p
}

/** A reply's trace has something to show. */
export const hasTrace = (m: Message): boolean => !!m.trace && (m.trace.plan.length > 0 || m.trace.steps.length > 0 || !!m.trace.reasoning)

/** A limits field: empty is null (the department's), else the number typed. */
export const chatAgentNumber = (raw: string): number | null => (raw.trim() === '' ? null : Number(raw))

/**
 * What is wrong with the typed limits, as an i18n key: out of range, or above the department's (`ceiling`, project
 * mode). `required`: department mode, where every value must be set.
 */
export function chatAgentIssue(
  v: { steps: string; seconds: string; tokens?: string },
  ceiling: ChatAgentSettings | null,
  required: boolean,
): { key: string; params?: Record<string, number> } | null {
  const fields = [
    { raw: v.steps, min: CHAT_AGENT_STEPS_MIN, max: ceiling?.maxSteps ?? CHAT_AGENT_STEPS_MAX, key: 'steps' },
    { raw: v.seconds, min: CHAT_AGENT_SECONDS_MIN, max: ceiling?.maxSeconds ?? CHAT_AGENT_SECONDS_MAX, key: 'seconds' },
    { raw: v.tokens ?? '', min: CHAT_AGENT_TOKENS_MIN, max: ceiling?.maxTokens ?? CHAT_AGENT_TOKENS_MAX, key: 'tokens', optional: v.tokens === undefined },
  ]
  for (const f of fields) {
    const n = chatAgentNumber(f.raw)
    if (n === null) {
      if (required && !('optional' in f && f.optional)) return { key: `chatAgent.settings.invalid.${f.key}`, params: { min: f.min, max: f.max } }
      continue
    }
    if (!Number.isInteger(n) || n < f.min || n > f.max) return { key: `chatAgent.settings.invalid.${f.key}`, params: { min: f.min, max: f.max } }
  }
  return null
}

/**
 * Leaving a conversation (another one opened, or the chat page closed) while the secretary works on the person's
 * turn there: the conversation whose turn to stop (1.41), or null when nothing runs there.
 */
export function stopOnLeave(progress: ChatProgress | null, leftId: string | null): string | null {
  return progress && leftId && progress.conversationId === leftId && progress.phase !== 'done' ? leftId : null
}
