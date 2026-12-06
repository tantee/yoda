import { AI_FAILURE_RETENTION_DAYS, type AiErrorClass, type AiFailure, type AiFailureQuery, type ChatFailureReason } from '@yoda/shared'
import { and, desc, eq, ilike, lt, or, sql, type SQL } from 'drizzle-orm'
import type { Db, Tx } from '../db/client.js'
import { aiFailures, projects } from '../db/schema.js'

/**
 * The AI failure log (1.40): one row per failed or refused gateway call, for admins (ผู้ดูแล → AI → บันทึกข้อผิดพลาด).
 * Rows hold the stable error class and the provider's one-line message with secrets redacted, never a prompt.
 */

export type FailureMeta = {
  /** The row id; an API error (feature `api`) uses its request id, so the id the portal shows finds the row. */
  id?: string
  /** What called the AI: chat, secretary, intake, adaptive, brief, light-run, … */
  feature: string
  job?: string | null
  projectId?: string | null
  conversationId?: string | null
  provider?: string | null
  model?: string | null
}

const MESSAGE_CHARS = 500
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Removes what may be secret from a provider's error line: API keys (`sk-…`, `key-…`, `AIza…`), bearer tokens,
 * `key=` / `token=` / `secret=` / `password=` values, URL credentials and query strings, and long opaque strings
 * (hex or base64 runs of 32+ characters). Then cuts it to 500 characters.
 */
export function redactSecrets(text: string): string {
  let s = text.replace(/\s+/g, ' ').trim()
  s = s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
  s = s.replace(/\b(sk|pk|rk|key|xai|gsk|sess)-[A-Za-z0-9_-]{8,}/g, '[redacted-key]')
  s = s.replace(/\bAIza[0-9A-Za-z_-]{20,}/g, '[redacted-key]')
  s = s.replace(/\b(api[_-]?key|key|access[_-]?token|token|secret|password|passwd|authorization)(["']?\s*[:=]\s*["']?)[^\s"',;&]+/gi, '$1$2[redacted]')
  s = s.replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[redacted]@')
  s = s.replace(/(https?:\/\/[^\s?#]+)\?[^\s#]*/gi, '$1?[redacted]')
  s = s.replace(/[A-Za-z0-9+/_=-]{32,}/g, (m) => (/[0-9]/.test(m) && /[A-Za-z]/.test(m) ? '[redacted]' : m))
  return [...s].length > MESSAGE_CHARS ? `${[...s].slice(0, MESSAGE_CHARS - 1).join('')}…` : s
}

const TIMEOUT_TEXT = /timed? ?out|timeout|ETIMEDOUT|UND_ERR_(HEADERS|BODY|CONNECT)_TIMEOUT|deadline exceeded/i
const NETWORK_TEXT = /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|socket hang up|getaddrinfo/i
const OVERLOADED_TEXT = /overloaded|capacity|temporarily unavailable/i

function statusOf(err: unknown): number | null {
  for (let e = err as { statusCode?: unknown; status?: unknown; cause?: unknown } | null | undefined, i = 0; e && i < 4; e = e.cause as typeof e, i++) {
    const s = typeof e.statusCode === 'number' ? e.statusCode : typeof e.status === 'number' ? e.status : null
    if (s !== null) return s
  }
  return null
}

function textOf(err: unknown): string {
  const parts: string[] = []
  for (let e = err as { message?: unknown; code?: unknown; cause?: unknown } | null | undefined, i = 0; e && i < 4; e = e.cause as typeof e, i++) {
    if (typeof e === 'string') parts.push(e)
    if (typeof e.message === 'string') parts.push(e.message)
    if (typeof e.code === 'string') parts.push(e.code)
  }
  return parts.join(' ')
}

/** The stable class of a provider error (`AiFailed('provider_error')`'s cause). */
export function providerErrorClass(cause: unknown): AiErrorClass {
  const status = statusOf(cause)
  const text = textOf(cause)
  if (status === 401 || status === 403) return 'auth'
  if (status === 429) return 'rate_limited'
  if (status === 529 || status === 503 || OVERLOADED_TEXT.test(text)) return 'overloaded'
  if (status === 408 || status === 504 || status === 524 || TIMEOUT_TEXT.test(text)) return 'timeout'
  if (NETWORK_TEXT.test(text)) return 'network'
  return 'provider_error'
}

/** What the chat says to the person for a failure class (never the message itself). */
export function chatReasonOf(errorClass: AiErrorClass): ChatFailureReason {
  switch (errorClass) {
    case 'budget_exceeded':
    case 'no_ai':
      return errorClass
    case 'not_configured':
    case 'unpriced_model':
    case 'auth':
      return 'ai_unavailable'
    case 'timeout':
    case 'aborted':
      return 'timeout'
    case 'rate_limited':
    case 'overloaded':
      return 'busy'
    case 'network':
      return 'network'
    case 'provider_error':
      return 'provider_error'
    case 'tool_error':
    case 'internal':
      return 'tool_error'
    default:
      return 'ai_failed'
  }
}

/** Records one failure; returns its id (the request id). Never throws: the log must not hide the original error. */
export async function recordAiFailure(
  db: Db | Tx,
  meta: FailureMeta,
  failure: { errorClass: AiErrorClass; message?: string | null; latencyMs?: number | null; steps?: number | null; stopReason?: string | null },
): Promise<string | null> {
  try {
    const [row] = await db
      .insert(aiFailures)
      .values({
        ...(meta.id && UUID.test(meta.id) ? { id: meta.id } : {}),
        feature: meta.feature.slice(0, 40),
        job: meta.job ?? null,
        projectId: meta.projectId ?? null,
        conversationId: meta.conversationId ?? null,
        provider: meta.provider ?? null,
        model: meta.model ?? null,
        errorClass: failure.errorClass,
        message: failure.message ? redactSecrets(failure.message) : null,
        latencyMs: failure.latencyMs == null ? null : Math.max(0, Math.round(failure.latencyMs)),
        steps: failure.steps ?? null,
        stopReason: failure.stopReason ?? null,
      })
      .returning({ id: aiFailures.id })
    return row?.id ?? null
  } catch (err) {
    console.warn(`ai: could not record an AI failure (${err instanceof Error ? err.message : String(err)})`)
    return null
  }
}

/** Removes failures older than the retention (30 days); returns how many. */
export async function purgeAiFailures(db: Db): Promise<number> {
  const gone = await db
    .delete(aiFailures)
    .where(lt(aiFailures.createdAt, sql`now() - make_interval(days => ${AI_FAILURE_RETENTION_DAYS})`))
    .returning({ id: aiFailures.id })
  return gone.length
}

/** Admin list, newest first, with filters and a search over feature, provider, model, class and message. */
export async function listAiFailures(db: Db, query: AiFailureQuery): Promise<{ items: AiFailure[]; features: string[] }> {
  const where: (SQL | undefined)[] = []
  if (query.feature) where.push(eq(aiFailures.feature, query.feature))
  if (query.errorClass) where.push(eq(aiFailures.errorClass, query.errorClass))
  if (query.projectId) where.push(eq(aiFailures.projectId, query.projectId))
  if (query.before) where.push(lt(aiFailures.createdAt, new Date(query.before)))
  const q = query.q?.trim()
  if (q) {
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`
    // A pasted request id finds its row.
    const byId = /^[0-9a-f-]{36}$/i.test(q) ? sql`${aiFailures.id}::text = ${q.toLowerCase()}` : undefined
    where.push(
      or(
        byId,
        ilike(aiFailures.feature, like),
        ilike(aiFailures.provider, like),
        ilike(aiFailures.model, like),
        ilike(aiFailures.errorClass, like),
        ilike(aiFailures.message, like),
        ilike(projects.name, like),
      ),
    )
  }
  const rows = await db
    .select({ f: aiFailures, projectName: projects.name })
    .from(aiFailures)
    .leftJoin(projects, eq(projects.id, aiFailures.projectId))
    .where(and(...where))
    .orderBy(desc(aiFailures.createdAt), desc(aiFailures.id))
    .limit(query.limit ?? 100)
  const features = await db.selectDistinct({ feature: aiFailures.feature }).from(aiFailures).orderBy(aiFailures.feature)
  return {
    items: rows.map(({ f, projectName }) => ({
      id: f.id,
      createdAt: f.createdAt.toISOString(),
      feature: f.feature,
      job: f.job,
      projectId: f.projectId,
      projectName: projectName ?? null,
      provider: f.provider,
      model: f.model,
      errorClass: f.errorClass as AiErrorClass,
      message: f.message,
      latencyMs: f.latencyMs,
      steps: f.steps,
      stopReason: f.stopReason,
      conversationId: f.conversationId,
    })),
    features: features.map((f) => f.feature),
  }
}
