import { z } from 'zod'

/**
 * 1.84.0, language settings (docs/design/language-settings.md): the AI works in one language and writes what people
 * read in another. The working language is what every prompt, agent instruction, tool description, AI-to-AI hand-off
 * and agent session runs in (English by default: models reason better and the prompts cost fewer tokens). The team
 * language is what a person reads on the task page, in a notice, a discussion, a knowledge draft or a merge request
 * (Thai by default). The commit language is the language of commit messages (English by default, the usual
 * convention). An org default (settings `ai.workingLanguage`, `ai.teamLanguage`, `ai.commitLanguage`) and a
 * per-project override (`projects.language`, each field null = the department's).
 */

export const WorkLanguage = z.enum(['en', 'th'])
export type WorkLanguage = z.infer<typeof WorkLanguage>

export type LanguageSettings = { working: WorkLanguage; team: WorkLanguage; commit: WorkLanguage }

export const DEFAULT_LANGUAGES: LanguageSettings = { working: 'en', team: 'th', commit: 'en' }

/** A project's override: each field null (or missing) = the department's. */
export const ProjectLanguage = z
  .object({ working: WorkLanguage.nullable(), team: WorkLanguage.nullable(), commit: WorkLanguage.nullable() })
  .partial()
  .strict()
export type ProjectLanguage = z.infer<typeof ProjectLanguage>

/** The project's override on top of the department's settings. */
export function resolveLanguages(org: Partial<LanguageSettings> | null | undefined, project?: ProjectLanguage | null): LanguageSettings {
  const base = { ...DEFAULT_LANGUAGES, ...stripNull(org ?? {}) }
  return { ...base, ...stripNull(project ?? {}) }
}

function stripNull<T extends object>(o: T): Partial<{ [K in keyof T]: NonNullable<T[K]> }> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined)) as never
}

/** The language's name as a prompt says it (prompts are in English). */
export const languageName = (l: WorkLanguage): string => (l === 'th' ? 'Thai' : 'English')

// --- Prompt rules ---------------------------------------------------------------------------------------------

/**
 * The working-language rule every AI prompt carries: think, plan and write AI-facing text in the working language,
 * whatever the language of the material. Source text is quoted as written (a Thai requirement stays Thai).
 */
export function workingLanguageRule(l: LanguageSettings): string {
  return `Working language: ${languageName(l.working)}. Reason, plan and write notes, tool inputs and every field meant for another AI step in ${languageName(l.working)}, even when the material is in another language. Read the material as it is, keep its meaning exactly, and quote names, requirement text and terms as written.`
}

/** What a person reads (`what`: "the draft", "reasonTh"…) is written in the team language. */
export function teamLanguageRule(l: LanguageSettings, what = 'Text that people read'): string {
  return `${what} is written in ${languageName(l.team)}${l.team === 'th' ? ' (technical terms may stay in English)' : ''}. Code, identifiers, commands, file paths, URLs and log lines stay as they are.`
}

/** The commit-message rule a code run gets. */
export function commitLanguageRule(l: LanguageSettings): string {
  return `Commit messages are written in ${languageName(l.commit)}.`
}

// --- Checks ---------------------------------------------------------------------------------------------------

const THAI = /[฀-๿]/
export const hasThai = (s: string): boolean => THAI.test(s)

/**
 * The prose of a text: code fences, inline code, machine notes, URLs, paths, identifiers and markdown syntax removed,
 * so what is left is what a person reads as sentences.
 */
export function proseOf(text: string): string {
  return text
    .replace(/<!--[\s\S]*?(-->|$)/g, ' ')
    .replace(/```[\s\S]*?(```|$)/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/(?:^|\s)[\w.~-]*\/[\w./~-]+/g, ' ')
    .replace(/\b[\w-]+\.(?:ts|js|vue|java|kt|py|go|md|json|ya?ml|sql|sh|xml|html|css|png|pdf|docx|xlsx|pptx)\b/gi, ' ')
    .replace(/\b[A-Za-z]+[_A-Z0-9][A-Za-z0-9_]*\b/g, (w) => (/^[A-Z][a-z]+$/.test(w) ? w : ' '))
    .replace(/[#>*_|[\]()-]+/g, ' ')
}

/** Latin words (two letters or more) in a text's prose. */
const latinWords = (prose: string): number => (prose.match(/\b[A-Za-z]{2,}\b/g) ?? []).length

/**
 * Whether a text a person will read is not in the team language: for a Thai team, prose of at least `minWords`
 * English words and no Thai at all. Code, paths and identifiers alone never count (they stay untranslated).
 * An English team: text written in Thai.
 */
export function needsTranslation(text: string, team: WorkLanguage, minWords = 3): boolean {
  if (!text.trim()) return false
  const prose = proseOf(text)
  if (team === 'th') return !hasThai(prose) && latinWords(prose) >= minWords
  return hasThai(prose)
}

// --- The original behind a translation -----------------------------------------------------------------------

/**
 * The mark core appends to a text it translated (security reviews of PR #166, finding 1 and A):
 * `<!--yoda-translated:ID-->`. It carries only the random id of core's `ai_originals` row. A reader checks that row's
 * project and the hash of the text shown too, so a mark written by a person or an agent, an id copied onto other text,
 * or a text edited after, finds no original and the shown text is all there is.
 */
export const TRANSLATED_MARK = 'yoda-translated'
const MARK = /<!--yoda-translated(?::([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}))?-->/g

/** The mark for the original kept under `id`. */
export const translatedMark = (id: string): string => `<!--${TRANSLATED_MARK}:${id}-->`

export const hasTranslatedMark = (text: string): boolean => text.includes(`<!--${TRANSLATED_MARK}`) && new RegExp(MARK.source).test(text)

/** The id of the last mark in the text (the one core appended at its end), or null. */
export function translatedMarkId(text: string): string | null {
  let id: string | null = null
  for (const m of text.matchAll(MARK)) id = m[1] ?? null
  return id
}

/** The text without any mark (for a model, a notification, an excerpt or a place outside Yoda). */
export const withoutTranslatedMark = (text: string): string => (text.includes(`<!--${TRANSLATED_MARK}`) ? text.replace(MARK, '').trimEnd() : text)

/**
 * The shown text an original is bound to: HTML comments (machine notes, the mark) dropped and white space collapsed,
 * so storing the text with its notes, or rendering it, does not change it; any edit to the words does.
 */
export function shownText(text: string): string {
  return text
    .replace(/<!--[\s\S]*?(?:-->|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}
