import { z } from 'zod'
import { AgentRunState } from './runners.js'

const uuid = z.string().uuid()

/**
 * What a runner's agent did during a run, as compact steps (the "Session" view of a task, "การทำงานของ agent"):
 * - `text`: the agent's own words between tool calls;
 * - `tool_call`: a tool it called, with a short argument summary (`tool` is the tool's name);
 * - `tool_result`: how that call ended (`ok`) with a short excerpt, never a file's contents;
 * - `error`: something went wrong in the agent or the runner;
 * - `result`: the final message of the run (`ok` = succeeded);
 * - `note`: the runner's own line (started, finished), e.g. for an executor without an event stream.
 */
export const RunSessionEventKind = z.enum(['text', 'tool_call', 'tool_result', 'error', 'result', 'note'])
export type RunSessionEventKind = z.infer<typeof RunSessionEventKind>

/** The longest text of one step a runner may send (core cuts longer text). */
export const SESSION_TEXT_MAX = 2000
/** Steps per `POST /runner/runs/:id/session` request. */
export const SESSION_BATCH_MAX = 100

export const RunSessionEventInput = z.object({
  /** When the runner saw it (ISO). */
  at: z.string().datetime({ offset: true }),
  kind: RunSessionEventKind,
  text: z.string().max(SESSION_TEXT_MAX * 2).default(''),
  tool: z.string().max(100).nullable().optional(),
  ok: z.boolean().nullable().optional(),
})
export type RunSessionEventInput = z.infer<typeof RunSessionEventInput>

/** `POST /runner/runs/:id/session` (runner token): a batch of steps. */
export const RunSessionPost = z.object({ events: z.array(RunSessionEventInput).min(1).max(SESSION_BATCH_MAX) })
export type RunSessionPost = z.infer<typeof RunSessionPost>

/** Core's answer: how many steps it stored, and whether the run's session is full (the runner may stop sending). */
export const RunSessionPostResult = z.object({ stored: z.number().int().min(0), full: z.boolean() })
export type RunSessionPostResult = z.infer<typeof RunSessionPostResult>

export const RunSessionEvent = z.object({
  /** Order within the run (1, 2, …). */
  seq: z.number().int(),
  at: z.string(),
  kind: RunSessionEventKind,
  text: z.string(),
  tool: z.string().nullable(),
  ok: z.boolean().nullable(),
})
export type RunSessionEvent = z.infer<typeof RunSessionEvent>

/** A run as the session view lists it (staff who see the task). `steps`: stored session steps (0 for an older runner). */
export const RunSessionRun = z.object({
  id: uuid,
  state: AgentRunState,
  runnerName: z.string(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  steps: z.number().int().min(0),
})
export type RunSessionRun = z.infer<typeof RunSessionRun>

/** A progress note (`post_progress`) of the run, shown in the session next to the steps. */
export const RunProgressNote = z.object({ at: z.string(), note: z.string() })
export type RunProgressNote = z.infer<typeof RunProgressNote>

/** `GET /runs/:id/session?after=<seq>`: the run, its steps after `after` (oldest first) and its progress notes. */
export const RunSession = z.object({
  run: RunSessionRun,
  events: z.array(RunSessionEvent),
  progress: z.array(RunProgressNote),
  /** More steps after the last one returned (read again with `after`). */
  more: z.boolean(),
  /** The session reached its size cap: later steps were not kept. */
  full: z.boolean(),
})
export type RunSession = z.infer<typeof RunSession>

/** The live event `run.session` carries this payload: new steps of a run (staff who see the project receive it). */
export const RunSessionLive = z.object({ runId: uuid, events: z.array(RunSessionEvent) })
export type RunSessionLive = z.infer<typeof RunSessionLive>

// ---------------------------------------------------------------------------------------------------------------
// Filtering: applied by the runner before a step leaves the machine, and again by core before it is stored.

const R = '[redacted]'

/** Names whose value is a secret (`password=…`, `"apiKey": "…"`, `DB_PASS=…`). */
const SECRET_NAME =
  '[A-Za-z0-9_.-]*(?:passw(?:or)?d|passphrase|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|credentials?|auth[_-]?key|session[_-]?key|cookie|signature|_pass|_key|dsn)[A-Za-z0-9_.-]*'

const RULES: [RegExp, string | ((...m: string[]) => string)][] = [
  // PEM private keys (also cut ones without an END line).
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, '[private key redacted]'],
  [/(?:ssh-(?:rsa|ed25519|dss)|ecdsa-sha2-[a-z0-9-]+) AAAA[0-9A-Za-z+/=]{40,}/g, '[ssh key redacted]'],
  // Authorization headers and bearer / basic credentials.
  [/\b((?:proxy-)?authorization)(\s*[:=]\s*["']?)(?:(?:bearer|basic|token|digest)\s+)?[^\s"',;]+/gi, (_m, name, sep) => `${name}${sep}${R}`],
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, (_m, kind) => `${kind} ${R}`],
  // Well-known token shapes.
  [/\byoda_[a-z]{2}_[A-Za-z0-9_-]{8,}/g, R],
  [/\bglpat-[A-Za-z0-9_-]{16,}/g, R],
  [/\bgl(?:dt|rt|cbt|ptt|ft|imt|agent|soat|oas)-[A-Za-z0-9_-]{16,}/g, R],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, R],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, R],
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g, R],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, R],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, R],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, R],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, R],
  // Credentials in URLs (https://user:pass@host, postgres://u:p@h).
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi, '$1***:***@'],
  // NAME=value, NAME: value, "name": "value" for secret-looking names (.env files, configs, JSON).
  [
    new RegExp(`(["']?)\\b(${SECRET_NAME})\\1(\\s*[:=]\\s*)(["']?)(?![^\\s"'\`,;{}()<>]*\\[redacted\\])[^\\s"'\`,;{}()<>]+`, 'gi'),
    (_m, q, name, sep, vq) => `${q}${name}${q}${sep}${vq}${R}`,
  ],
  // People's identifiers: Thai national ID numbers (13 digits, often 1-2345-67890-12-3) and HN numbers.
  [/(?<!\d)\d(?:[- ]?\d){12}(?!\d)/g, '[id redacted]'],
  [/\bHN\s*[:#.]?\s*\d{3,}/gi, 'HN [redacted]'],
]

/**
 * `text` with secrets and personal identifiers masked: private keys, Authorization headers and bearer tokens,
 * known token shapes (GitLab, GitHub, OpenAI / Anthropic, Slack, AWS, Google, JWTs, Yoda's own), credentials in
 * URLs, `.env`-style `SECRET=value` pairs, Thai ID and HN numbers. Over-masking is accepted; leaking is not.
 */
export function redactSecrets(text: string): string {
  let out = text
  for (const [re, to] of RULES) out = out.replace(re, to as string)
  return out
}

/** A value that looks like a secret rather than a word: letters and digits together (6+), or one long run (16+). */
const secretLike = (v: string) => (v.length >= 6 && /[A-Za-z]/.test(v) && /\d/.test(v)) || v.length >= 16

/** `redactSecrets`'s rules for written prose: `NAME: value` masks the value only when it looks like a secret. */
const PROSE_RULES: [RegExp, string | ((...m: string[]) => string)][] = RULES.map(([re, to]) =>
  re.source.includes(SECRET_NAME)
    ? [re, (m: string, q: string, name: string, sep: string, vq: string) => (secretLike(m.slice(q.length * 2 + name.length + sep.length + vq.length)) ? `${q}${name}${q}${sep}${vq}${R}` : m)]
    : [re, to],
)

/**
 * As `redactSecrets`, for prose people write (requirements, a requirement chat): "Password: at least 12 characters"
 * or "Token: expires after 15 minutes" keep their words, while `PASSWORD=s3cr3tValue`, token shapes, keys, credentials
 * in URLs, Thai ID and HN numbers are masked as always (security re-review of #176, L-4).
 */
export function redactSecretsInProse(text: string): string {
  let out = text
  for (const [re, to] of PROSE_RULES) out = out.replace(re, to as string)
  return out
}

/** Every value of a `name=value` list (cookies, a query or fragment), with the names kept. */
const maskPairs = (list: string) => list.replace(/([^=;&\s"'<>]+)=([^;&\s"'<>]*)/g, (_m, k) => `${k}=${R}`)

const LOG_RULES: [RegExp, (...m: string[]) => string][] = [
  // Cookie and Set-Cookie headers: every cookie's value (not just the first), to the end of the header.
  [/\b((?:set-)?cookie)(["']?\s*[:=]\s*["']?)([^\r\n"']*)/gi, (_m, name, sep, list) => `${name}${sep}${maskPairs(list)}`],
  // Query strings and fragments of URLs (?code=, ?sid=, ?ticket=, ?state=, #access_token=), and path parameters
  // such as ;jsessionid=: every value, whatever its name.
  [/([?#;&])([^=&#;\s"'<>?]+)=([^&#;?\s"'<>]*)/g, (_m, lead, k) => `${lead}${k}=${R}`],
  // Session ids written out of a URL (JSESSIONID=…, PHPSESSID: …, "sessionId": "…", sid=…).
  [/\b(jsessionid|phpsessid|asp\.net_sessionid|connect\.sid|session[_-]?id|sid)(["']?\s*[:=]\s*["']?)(?!\[redacted\])[^\s"'`,;&}]+/gi, (_m, k, sep) => `${k}${sep}${R}`],
]

/**
 * A Yoda Tester console or network log as AI may read it (runner-step-files §2): every query and fragment value and
 * every cookie value masked (their names kept), session ids, then everything `redactSecrets` masks (tokens, keys,
 * passwords, Thai ID and HN numbers). Names of people cannot be found reliably: test data must be mock data.
 */
export function redactLog(text: string): string {
  let out = text
  for (const [re, to] of LOG_RULES) out = out.replace(re, to)
  return redactSecrets(out)
}

/** At most `max` characters (whole code points), with an ellipsis when cut. */
export function clip(text: string, max: number): string {
  const chars = [...text]
  return chars.length > max ? `${chars.slice(0, Math.max(0, max - 1)).join('')}…` : text
}

/** A step's text as it may be stored and shown: redacted, then clipped to `SESSION_TEXT_MAX`. */
export const cleanSessionText = (text: string, max = SESSION_TEXT_MAX) => clip(redactSecrets(text), max)
