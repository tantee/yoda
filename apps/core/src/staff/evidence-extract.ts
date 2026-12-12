/**
 * Page-aware text of an evidence file (proposal §9): the AI cites a page and an excerpt, and both are checked against
 * this. A PDF gives one text per page; a Word file or a plain text file is one page (a form feed splits plain text);
 * an image has no text (no OCR in v1: the page is unreadable and a person reads it). Never throws.
 */

import { DOCX, ExtractionBusy, extractSandboxed } from '../extract/sandbox.js'

export const EVIDENCE_TYPES: ReadonlySet<string> = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
  'text/markdown',
  'image/png',
  'image/jpeg',
])

/** At most this many pages and characters a page are kept (and sent); and at most this many characters in all. */
export const MAX_PAGES = 200
export const MAX_PAGE_CHARS = 20_000
export const MAX_TOTAL_CHARS = 1_000_000

function clean(text: string): string {
  return text.replace(/\u0000/g, '').replace(/^\uFEFF/, '').replace(/[ \t]+\n/g, '\n').trim().slice(0, MAX_PAGE_CHARS)
}

export type EvidenceText = {
  /** One text per page (empty: no text on that page). At least one page. */
  pages: string[]
  /** Why the parser gave nothing (timeout, memory, crashed, unparsable, busy), or null. The file is kept as unreadable. */
  failed: string | null
}

/**
 * The page texts of an evidence file. A PDF or Word file is parsed in a sandboxed child process (extract/sandbox.ts:
 * a memory limit, a 20 s timeout, at most MAX_PAGES pages and MAX_TOTAL_CHARS characters, one at a time for `owner`);
 * a failure gives one unreadable page. The caller checks `refusalOf` first (the bytes match the type, a Word file's
 * zip is not a bomb). A full queue is not a failure: it throws `ExtractionBusy` (the upload is refused, see
 * extract/busy.ts).
 */
export async function extractEvidence(buf: Buffer, contentType: string, owner: string | null = null): Promise<EvidenceText> {
  const limits = { maxPages: MAX_PAGES, maxPageChars: MAX_PAGE_CHARS, maxTotalChars: MAX_TOTAL_CHARS }
  let pages: string[] = ['']
  let failed: string | null = null
  if (contentType === 'application/pdf' || contentType === DOCX) {
    const r = await extractSandboxed(contentType === DOCX ? 'docx' : 'pdf', buf, limits, { owner })
    if (r.ok) pages = r.pages
    else if (r.reason === 'busy' || r.reason === 'owner_busy') throw new ExtractionBusy(r.reason)
    else failed = r.reason
  } else if (contentType === 'text/plain' || contentType === 'text/markdown') {
    pages = new TextDecoder('utf-8').decode(buf.subarray(0, MAX_TOTAL_CHARS * 4)).split('\f')
  }
  let total = 0
  const out = pages.slice(0, MAX_PAGES).map((p) => {
    const t = clean(p).slice(0, Math.max(0, MAX_TOTAL_CHARS - total))
    total += t.length
    return t
  })
  return { pages: out.length ? out : [''], failed }
}

/** One text per page (empty: no text on that page). At least one page. */
export async function extractPages(buf: Buffer, contentType: string): Promise<string[]> {
  return (await extractEvidence(buf, contentType)).pages
}

/** Pages (1-based) with no text. */
export function unreadablePages(pages: readonly string[]): number[] {
  return pages.flatMap((p, i) => (p.trim() ? [] : [i + 1]))
}

/** Whitespace-folded, lower case: how an excerpt is matched against its page. */
export function fold(text: string): string {
  return text.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase()
}
