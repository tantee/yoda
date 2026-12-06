/**
 * Machine notes models end their output with (1.47.1): the drafter's `<!--meta {...}-->` (and, for a task that
 * feeds a form, `<!--yoda-view {...}-->`, 1.56) and an agent's `<!--yoda-result {...}-->`. They are parsed and removed before anything is stored or shown; since Markdown is
 * rendered with raw HTML escaped (1.39), a note left in the text shows as a raw line. Models do not always place
 * them as asked: inside a code fence, followed by more text, twice, or cut off at the output limit. These helpers
 * find them anywhere.
 */

/** The note names models are asked to write. */
const NOTE_NAMES = 'meta|yoda-result|yoda-view'
/** Whether the text has any note at all (the quick check before stripping). */
const ANY_NOTE = new RegExp(String.raw`<!--\s*(?:${NOTE_NAMES})\b`, 'i')

/** A complete note anywhere, optionally alone in a code fence (```` ```html\n<!--meta …-->\n``` ````). */
const BODY = String.raw`((?:(?!<!--)[\s\S])*?)`
const FENCED_NOTE = new RegExp(String.raw`\x60{3}[a-z]*[ \t]*\n[ \t]*<!--\s*(?:${NOTE_NAMES})\b${BODY}-->[ \t]*\n?[ \t]*\x60{3}`, 'gi')
/** A complete note; its body never spans another `<!--` (a mention such as `` `<!--meta` `` in prose stays). */
const NOTE = new RegExp(String.raw`<!--\s*(${NOTE_NAMES})\b${BODY}-->`, 'gi')
/** A note the output limit cut before its `-->` (it starts with its JSON object): from its start to the end. */
const OPEN_NOTE = new RegExp(String.raw`<!--\s*(?:${NOTE_NAMES})\s*\{(?![\s\S]*-->)[\s\S]*$`, 'i')

/** The JSON bodies of the complete notes named `name`, in order (unparsable ones skipped). */
export function machineNotes(text: string, name: 'meta' | 'yoda-result' | 'yoda-view'): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  for (const m of text.matchAll(NOTE)) {
    if (m[1]!.toLowerCase() !== name) continue
    try {
      const v = JSON.parse(m[2]!.trim()) as unknown
      if (v && typeof v === 'object' && !Array.isArray(v)) out.push(v as Record<string, unknown>)
    } catch {
      // a malformed note is still removed, never parsed
    }
  }
  return out
}

/** The text without any machine note (complete, fenced or cut off), trailing blank lines trimmed. */
export function stripMachineNotes(text: string): string {
  if (!ANY_NOTE.test(text)) return text
  return text
    .replace(FENCED_NOTE, '')
    .replace(NOTE, '')
    .replace(OPEN_NOTE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()
}
