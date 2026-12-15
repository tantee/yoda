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
 * The text without its thinking: `<think>…</think>` blocks (an unclosed one runs to the end), and thinking before a
 * lone `</think>` (1.87.1). Qwen3's and Qwen3.5's chat templates open the `<think>` block in the prompt, so a server
 * that does not split the reasoning out (vLLM without `--reasoning-parser`) returns the thinking, then `</think>`, then
 * the answer, with no opening tag.
 */
function stripThinking(text: string): string {
  let t = text
  const close = THINK_CLOSE.exec(t)
  const open = THINK_OPEN.exec(t)
  if (close && (!open || close.index < open.index)) t = t.slice(close.index + close[0].length)
  return t.replace(THINK_BLOCK, '')
}

/** A text answer without its thinking (some models put their thinking in the answer text; see stripThinking). */
export function cleanThinking(text: string): string {
  return /<\/?think(?:ing)?>/i.test(text) ? stripThinking(text).trim() : text
}

/** The text without its thinking (see stripThinking) and with code fences unwrapped. */
export function cleanModelText(text: string): string {
  return stripThinking(text)
    .replace(/```[a-zA-Z]*\s*\n?([\s\S]*?)```/g, '$1')
    .trim()
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** The JSON values found in `text`: the whole (cleaned) text first, then each `{…}` in it. */
export function jsonValues(text: string): unknown[] {
  const cleaned = cleanModelText(text)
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
export function parseObject<T>(schema: ZodType<T, ZodTypeDef, unknown>, text: string, reasoning = ''): ObjectParse<T> {
  let firstIssue: string | null = null
  for (const [from, source] of [['text', text], ['reasoning', reasoning]] as const) {
    for (const v of jsonValues(source)) {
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
