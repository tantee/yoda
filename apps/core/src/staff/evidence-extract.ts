/**
 * Page-aware text of an evidence file (proposal §9): the AI cites a page and an excerpt, and both are checked against
 * this. A PDF gives one text per page; a Word file or a plain text file is one page (a form feed splits plain text);
 * an image has no text (no OCR in v1: the page is unreadable and a person reads it). Never throws.
 */

export const EVIDENCE_TYPES: ReadonlySet<string> = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'text/plain',
  'text/markdown',
  'image/png',
  'image/jpeg',
])

const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
/** At most this many pages and characters a page are kept (and sent). */
export const MAX_PAGES = 200
export const MAX_PAGE_CHARS = 20_000

function clean(text: string): string {
  return text.replace(/\u0000/g, '').replace(/^﻿/, '').replace(/[ \t]+\n/g, '\n').trim().slice(0, MAX_PAGE_CHARS)
}

/** One text per page (empty: no text on that page). At least one page. */
export async function extractPages(buf: Buffer, contentType: string): Promise<string[]> {
  try {
    let pages: string[] = ['']
    if (contentType === 'application/pdf') {
      const { extractText, getDocumentProxy } = await import('unpdf')
      const pdf = await getDocumentProxy(new Uint8Array(buf))
      const r = await extractText(pdf, { mergePages: false })
      pages = Array.isArray(r.text) ? r.text : [r.text]
    } else if (contentType === DOCX) {
      const mammoth = await import('mammoth')
      pages = [(await mammoth.extractRawText({ buffer: buf })).value]
    } else if (contentType === 'text/plain' || contentType === 'text/markdown') {
      pages = new TextDecoder('utf-8').decode(buf).split('\f')
    }
    const out = pages.slice(0, MAX_PAGES).map(clean)
    return out.length ? out : ['']
  } catch {
    return ['']
  }
}

/** Pages (1-based) with no text. */
export function unreadablePages(pages: readonly string[]): number[] {
  return pages.flatMap((p, i) => (p.trim() ? [] : [i + 1]))
}

/** Whitespace-folded, lower case: how an excerpt is matched against its page. */
export function fold(text: string): string {
  return text.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase()
}
