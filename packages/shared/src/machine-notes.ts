import { TRANSLATED_MARK, withoutTranslatedMark } from './language.js'

/**
 * Machine notes models end their output with (1.47.1): the drafter's `<!--meta {...}-->` (and, for a task that
 * feeds a form, `<!--yoda-view {...}-->`, 1.56) and an agent's `<!--yoda-result {...}-->`. They are parsed and removed before anything is stored or shown; since Markdown is
 * rendered with raw HTML escaped (1.39), a note left in the text shows as a raw line. Models do not always place
 * them as asked: inside a code fence, followed by more text, twice, or cut off at the output limit. These helpers
 * find them anywhere.
 */

/** The note names models are asked to write. */
const NOTE_NAMES = 'meta|yoda-result|yoda-view|yoda-done'
/** `yoda-done` (1.63.0): where an agentic draft covers each done-when item of its task (the self-check reads it). */
type NoteName = 'meta' | 'yoda-result' | 'yoda-view' | 'yoda-done'
/** Where a note may start: `<!--`, optional spaces, a name. */
const NOTE_START = new RegExp(String.raw`<!--\s*(${NOTE_NAMES})\b`, 'gi')
/** Whether the text has any note at all (the quick check before stripping). */
const ANY_NOTE = new RegExp(String.raw`<!--\s*(?:${NOTE_NAMES})\b`, 'i')
/** A code fence opening right before a note, and closing right after it (```` ```html\n<!--meta …-->\n``` ````). */
const FENCE_BEFORE = /\x60{3}[a-z]*[ \t]*\n[ \t]*$/i
const FENCE_AFTER = /^[ \t]*\n?[ \t]*\x60{3}/

/** Told to models with every note: a `-->` inside the JSON would otherwise look like the note's end. */
export const NOTE_ESCAPE_RULE = 'Inside the note\'s JSON strings, write "-->" as "--\\u003e".'

type Note = { name: NoteName; start: number; end: number; body: string | null }

/**
 * The end of the JSON object starting at `from` (an index just past its closing `}`), or -1 when the text ends first.
 * Strings are skipped with their escapes, so a `-->` or a brace inside a string never ends it (1.56).
 */
function jsonEnd(text: string, from: number): number {
  let depth = 0
  let inString = false
  for (let i = from; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      if (c === '\\') i++
      else if (c === '"') inString = false
    } else if (c === '"') inString = true
    else if (c === '{' || c === '[') depth++
    else if (c === '}' || c === ']') {
      depth--
      if (depth === 0) return i + 1
    }
  }
  return -1
}

/**
 * Every note in the text, in order. A note whose body is a JSON object ends at the `-->` after that object (found by
 * scanning the JSON, so `"Menu --> Settings"` inside a string is kept whole); one the output limit cut off runs to the
 * end of the text (`body: null`). Any other note ends at the first `-->`, and never spans another `<!--`, so a mention
 * such as `` `<!--meta` `` in prose stays.
 */
function scanNotes(text: string): Note[] {
  const out: Note[] = []
  NOTE_START.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = NOTE_START.exec(text))) {
    const start = m.index
    const name = m[1]!.toLowerCase() as NoteName
    const after = start + m[0].length
    const brace = /^\s*\{/.exec(text.slice(after))
    /** Up to the first `-->` from `at`, unless another `<!--` comes before it. */
    const plain = (at: number): Note | null => {
      const close = text.indexOf('-->', at)
      const next = text.indexOf('<!--', at)
      return close >= 0 && (next < 0 || next > close) ? { name, start, end: close + 3, body: text.slice(after, close) } : null
    }
    let note: Note | null = null
    if (brace) {
      const end = jsonEnd(text, after + brace[0].length - 1)
      if (end >= 0) {
        const close = /^\s*-->/.exec(text.slice(end))
        // Text after the JSON: the note still ends at the next `-->` (its body then fails to parse).
        note = close ? { name, start, end: end + close[0].length, body: text.slice(after, end) } : plain(end)
      } else {
        // The JSON never closes: cut off at the output limit when nothing follows on later lines (or no `-->` at
        // all); otherwise a broken string, which ends at the next `-->` like any other note.
        const cutOff = !/\n\s*\S/.test(text.slice(after)) || !text.includes('-->', after)
        note = cutOff ? { name, start, end: text.length, body: null } : plain(after)
      }
    } else note = plain(after)
    if (!note) continue
    out.push(note)
    NOTE_START.lastIndex = note.end
  }
  return out
}

/** The JSON bodies of the complete notes named `name`, in order (unparsable ones skipped). */
export function machineNotes(text: string, name: NoteName): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []
  for (const n of scanNotes(text)) {
    if (n.name !== name || n.body === null) continue
    try {
      const v = JSON.parse(n.body.trim()) as unknown
      if (v && typeof v === 'object' && !Array.isArray(v)) out.push(v as Record<string, unknown>)
    } catch {
      // a malformed note is still removed, never parsed
    }
  }
  return out
}

/** The text without any machine note (complete, fenced or cut off), trailing blank lines trimmed. */
export function stripMachineNotes(text: string): string {
  // 1.84.0: the mark of a translated text (no data; the portal looks the original up by it) goes with the notes.
  if (text.includes(TRANSLATED_MARK)) text = withoutTranslatedMark(text)
  if (!ANY_NOTE.test(text)) return text
  let out = text
  for (const n of scanNotes(text).reverse()) {
    let { start, end } = n
    const before = FENCE_BEFORE.exec(out.slice(0, start))
    const after = n.body !== null ? FENCE_AFTER.exec(out.slice(end)) : null
    if (before && after) {
      start -= before[0].length
      end += after[0].length
    }
    out = out.slice(0, start) + out.slice(end)
  }
  return out.replace(/\n{3,}/g, '\n\n').trimEnd()
}
