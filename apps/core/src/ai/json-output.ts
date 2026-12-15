import type { ZodType, ZodTypeDef } from 'zod'

/**
 * Reading a structured answer the way models actually send it (1.54.1). Providers reached through the OpenAI-compatible
 * client (OpenRouter, DeepSeek, vLLM, …) get no JSON schema from the AI SDK (only `json_object` mode), and models
 * wrap their JSON in a code fence, put a sentence before or after it, think aloud in a `<think>` block, or return
 * the whole answer in the reasoning field. These helpers find the object in all of those.
 */

/** Every balanced `{…}` in `text`, outermost first, in order (strings and escapes respected). */
export function jsonObjectCandidates(text: string): string[] {
  const out: string[] = []
  for (let start = text.indexOf('{'); start !== -1; ) {
    let depth = 0
    let inString = false
    let end = -1
    for (let i = start; i < text.length; i++) {
      const c = text[i]
      if (inString) {
        if (c === '\\') i++
        else if (c === '"') inString = false
        continue
      }
      if (c === '"') inString = true
      else if (c === '{') depth++
      else if (c === '}' && --depth === 0) {
        end = i
        break
      }
    }
    if (end === -1) break
    out.push(text.slice(start, end + 1))
    start = text.indexOf('{', end + 1)
  }
  return out
}

const THINK_BLOCK = /<think(?:ing)?>[\s\S]*?(?:<\/think(?:ing)?>|$)/gi
const THINK_OPEN = /<think(?:ing)?>/i
const THINK_CLOSE = /<\/think(?:ing)?>/i

/**
 * How a reply's thinking is read. `loneClose`: the model may think in its answer text without an opening tag (1.87.1):
 * Qwen3's and Qwen3.5's chat templates open the `<think>` block in the prompt, so a server that does not split the
 * reasoning out (vLLM without `--reasoning-parser`) returns the thinking, then `</think>`, then the answer. Only for
 * OpenAI-compatible self-hosted providers and Qwen-family models (`thinksInText`); elsewhere a lone `</think>` is text.
 */
export type ThinkingOptions = { loneClose?: boolean }

/** Whether a job's model may think in its answer text without an opening tag (see ThinkingOptions). */
export function thinksInText(endpoint: { type: string; selfHostedType: boolean } | null | undefined, model: string): boolean {
  if (/qwen|qwq/i.test(model)) return true
  return !!endpoint && endpoint.selfHostedType && endpoint.type !== 'anthropic'
}

/**
 * Where the answer starts after thinking that ends with a lone `</think>`, else null. Only when the thinking comes
 * first (security review of PR #171, M1): the tag is the first think tag, on a line of its own (or the reply starts
 * with it), and what comes before it does not start like an answer (a `{`, a `[`, a backtick) nor holds a code fence.
 * A tag quoted inside a sentence, a JSON string or code is text, and so is a tag after an answer that starts the reply.
 */
function loneCloseEnd(text: string): number | null {
  const close = THINK_CLOSE.exec(text)
  if (!close) return null
  const open = THINK_OPEN.exec(text)
  if (open && open.index < close.index) return null
  const before = text.slice(0, close.index)
  const lineStart = before.lastIndexOf('\n') + 1
  if (before.slice(lineStart).trim()) return null
  const after = text.slice(close.index + close[0].length)
  const lineEnd = after.indexOf('\n')
  if ((lineEnd === -1 ? after : after.slice(0, lineEnd)).trim()) return null
  const head = before.trimStart()
  if (/^[{[`]/.test(head) || before.includes('```')) return null
  return close.index + close[0].length
}

/** The text without its thinking: `<think>…</think>` blocks (an unclosed one runs to the end), and see ThinkingOptions. */
function stripThinking(text: string, opts: ThinkingOptions = {}): string {
  const end = opts.loneClose ? loneCloseEnd(text) : null
  return (end === null ? text : text.slice(end)).replace(THINK_BLOCK, '')
}

/** A text answer without its thinking (some models put their thinking in the answer text; see stripThinking). */
export function cleanThinking(text: string, opts: ThinkingOptions = {}): string {
  const tagged = opts.loneClose ? /<\/?think(?:ing)?>/i.test(text) : THINK_OPEN.test(text)
  return tagged ? stripThinking(text, opts).trim() : text
}

/** The text without its thinking (see stripThinking) and with code fences unwrapped. */
export function cleanModelText(text: string, opts: ThinkingOptions = {}): string {
  return stripThinking(text, opts)
    .replace(/```[a-zA-Z]*\s*\n?([\s\S]*?)```/g, '$1')
    .trim()
}

/**
 * Text cut off at the output limit while the model was still thinking (security review of PR #171, L3): a model that
 * thinks in its text (see ThinkingOptions) with no closing tag yet, and no answer start (`{`, a fence) at the top.
 * Any JSON in it is a draft from the thinking, never the answer.
 */
export function onlyThinking(text: string, opts: ThinkingOptions = {}): boolean {
  if (!opts.loneClose || !text.trim() || THINK_CLOSE.test(text)) return false
  return !/^\s*(?:[{[]|```)/.test(text)
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * The JSON values found in `text`: the whole reply as it came when it is JSON (security review of PR #171, M1: a
 * think tag inside a JSON string is the answer's text), else the whole cleaned text, then each `{…}` in it.
 */
export function jsonValues(text: string, opts: ThinkingOptions = {}): unknown[] {
  const raw = parseJson(text.trim())
  if (raw !== undefined && typeof raw === 'object' && raw !== null) return [raw]
  const cleaned = cleanModelText(text, opts)
  const whole = parseJson(cleaned)
  const values: unknown[] = whole !== undefined && typeof whole === 'object' && whole !== null ? [whole] : []
  for (const c of jsonObjectCandidates(cleaned)) {
    const v = parseJson(c)
    if (v !== undefined && v !== whole) values.push(v)
  }
  return values
}

export type ObjectParse<T> =
  | { ok: true; object: T; from: 'text' | 'reasoning' }
  | {
      ok: false
      /** `empty`: no text at all; `no_json`: text without a JSON object; `schema`: JSON that does not fit. */
      problem: 'empty' | 'no_json' | 'schema'
      /** What did not fit (field paths and issue codes only, never the model's text). */
      detail: string
    }

/** Paths and codes of a Zod error: safe to log (never the values the model wrote). */
function issuesOf(error: unknown): string {
  const issues = (error as { issues?: { path: (string | number)[]; code: string; message?: string }[] }).issues ?? []
  return issues
    .slice(0, 5)
    .map((i) => `${i.path.join('.') || '(root)'}: ${i.code === 'custom' && i.message ? i.message : i.code}`)
    .join(', ')
}

/**
 * The first JSON object in the answer `text`, else in `reasoning`, that fits `schema`. A failure says why (no text,
 * no JSON, or the first object's schema problems).
 */
export function parseObject<T>(schema: ZodType<T, ZodTypeDef, unknown>, text: string, reasoning = '', opts: ThinkingOptions = {}): ObjectParse<T> {
  let firstIssue: string | null = null
  for (const [from, source] of [['text', text], ['reasoning', reasoning]] as const) {
    // A thinking field never has an answer after a lone tag: it is read as it is.
    for (const v of jsonValues(source, from === 'text' ? opts : {})) {
      const r = schema.safeParse(v)
      if (r.success) return { ok: true, object: r.data, from }
      firstIssue ??= issuesOf(r.error)
    }
  }
  if (firstIssue !== null) return { ok: false, problem: 'schema', detail: firstIssue }
  if (!text.trim()) return { ok: false, problem: 'empty', detail: reasoning.trim() ? 'answer only in reasoning, no JSON there' : 'no text' }
  return { ok: false, problem: 'no_json', detail: 'no JSON object in the answer' }
}

/**
 * The system prompt addition for structured output: the JSON Schema itself (the OpenAI-compatible client does not
 * send it) and the word "JSON" (DeepSeek's `json_object` mode refuses a prompt without it).
 */
export function jsonInstruction(jsonSchema: unknown): string {
  return [
    'Answer with a single JSON object and nothing else: no text before or after it and no code fence.',
    'It must match this JSON Schema:',
    JSON.stringify(jsonSchema),
  ].join('\n')
}
