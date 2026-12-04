import { z } from 'zod'

/**
 * Runner continuity (large projects phase B, D8–D10): a follow-up on a code task (review comments a member sent,
 * changes requested, a failed pipeline, an answered question) goes back to the runner that holds the task's agent
 * session, which continues it with `claude --resume`; elsewhere the session digest carries over.
 */

/** Agent session ids: the runner's run id or a uuid (`claude --session-id`). */
export const SessionId = z.string().regex(/^[A-Za-z0-9-]{1,64}$/)

/** What the agent decided, tried and left open: three short lines, carried to a fresh session elsewhere. */
export const SessionDigest = z.object({
  decided: z.string().max(1000).default(''),
  tried: z.string().max(1000).default(''),
  open: z.string().max(1000).default(''),
})
export type SessionDigest = z.infer<typeof SessionDigest>

/** The agent session of a code task, as a code run's context pack gives it (core 1.44+). */
export const PackSession = z.object({
  /** The session to continue (`resume`) or to start under this id. */
  id: SessionId,
  /** This runner holds the session: continue it when its worktree and session file are still here. */
  resume: z.boolean(),
})
export type PackSession = z.infer<typeof PackSession>

/** What a code run reports about its session with `submit_result` (runner 1.44+). */
export const RunSessionReport = z.object({
  /** The session the run used (a fresh one when it could not resume). */
  id: SessionId,
  /** The runner keeps the worktree and session for a follow-up. */
  kept: z.boolean(),
  digest: SessionDigest.optional(),
})
export type RunSessionReport = z.infer<typeof RunSessionReport>

/** `kept_sessions`: the sessions a runner keeps, and those it dropped itself (its disk cap). */
export const KeptSessionsInput = z.object({
  kept: z.array(SessionId).max(500),
  dropped: z.array(SessionId).max(500).default([]),
})
export type KeptSessionsInput = z.infer<typeof KeptSessionsInput>

/** D9: a kept session idle this long is dropped. */
export const KEEP_IDLE_DAYS = 7
/** D8: the default affinity window (`runner_settings.affinity_minutes`). */
export const DEFAULT_AFFINITY_MINUTES = 10
/** D10: automatic fixes of a failed pipeline, per work item per day (Asia/Bangkok). */
export const AUTO_FIX_PER_DAY = 2

const DIGEST_RE = /<!--\s*yoda-digest\s*([\s\S]*?)-->/g

/**
 * Takes the agent's `<!--yoda-digest {"decided": "...", "tried": "...", "open": "..."}-->` note out of a code run's
 * final message: the text without it (so it never reaches the merge request) and the digest of the last valid one.
 */
export function splitDigest(text: string): { text: string; digest: SessionDigest | null } {
  let digest: SessionDigest | null = null
  for (const m of text.matchAll(DIGEST_RE)) {
    try {
      const parsed = SessionDigest.safeParse(JSON.parse(m[1]!.trim()))
      if (parsed.success && (parsed.data.decided || parsed.data.tried || parsed.data.open)) digest = parsed.data
    } catch {
      // A malformed note is dropped with the rest.
    }
  }
  return { text: text.replace(DIGEST_RE, '').replace(/\n{3,}/g, '\n\n').trim(), digest }
}

/** The digest as the "# Previous attempts" section shows it to a fresh session. */
export function renderDigest(d: SessionDigest): string {
  const lines = [
    d.decided && `- Decided: ${d.decided}`,
    d.tried && `- Tried: ${d.tried}`,
    d.open && `- Still open: ${d.open}`,
  ].filter(Boolean)
  return lines.join('\n')
}

/** Review comments recorded from the code host (D10). */
export const ReviewCommentState = z.enum(['open', 'sent', 'resolved'])
export type ReviewCommentState = z.infer<typeof ReviewCommentState>

export const ReviewComment = z.object({
  id: z.string().uuid(),
  mergeRequestId: z.string().uuid(),
  mrIid: z.number().int(),
  mrUrl: z.string(),
  author: z.string(),
  body: z.string(),
  path: z.string().nullable(),
  line: z.number().int().nullable(),
  url: z.string().nullable(),
  state: ReviewCommentState,
  createdAt: z.string(),
  sentAt: z.string().nullable(),
  sentByName: z.string().nullable(),
})
export type ReviewComment = z.infer<typeof ReviewComment>

export const ReviewCommentList = z.object({
  comments: z.array(ReviewComment),
  /** The viewer may send open comments to the AI now (a DEV, PM or the reviewer, while the code review is open). */
  canSend: z.boolean(),
  /** Why it cannot (`review_not_open`, `code_task_busy`, `no_code_task`, `not_allowed`), for the portal's hint. */
  why: z.string().nullable(),
})
export type ReviewCommentList = z.infer<typeof ReviewCommentList>

export const SendReviewCommentsInput = z.object({
  ids: z.array(z.string().uuid()).min(1).max(50),
  /** An optional note from the sender, sent with the comments. */
  note: z.string().max(2000).optional(),
})
export type SendReviewCommentsInput = z.infer<typeof SendReviewCommentsInput>

/** Longest review comment body kept (characters). */
export const REVIEW_COMMENT_MAX = 4000

/** The comments as the code task's feedback: each with its file and line. */
export function reviewFeedback(comments: { author: string; body: string; path: string | null; line: number | null }[], note?: string | null): string {
  const parts = comments.map((c) => {
    const where = c.path ? `${c.path}${c.line ? `:${c.line}` : ''}` : 'general'
    return `- [${where}] ${c.author}: ${c.body.trim()}`
  })
  return [
    note?.trim() ? note.trim() : null,
    `Code review comments to address (${comments.length}):`,
    ...parts,
  ]
    .filter(Boolean)
    .join('\n')
}
