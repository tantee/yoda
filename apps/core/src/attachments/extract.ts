import { DOCX, ExtractionBusy, extractSandboxed, refusalOf } from '../extract/sandbox.js'

const MAX_CHARS = 500_000
const MAX_PDF_PAGES = 500
const PLAIN = new Set(['text/plain', 'text/markdown', 'text/csv', 'application/json'])

/**
 * Text of an uploaded file for search and AI context; null when none can be extracted. A PDF or Word file is parsed
 * in a sandboxed child process (extract/sandbox.ts: memory limit, timeout, page and character budget; one at a time
 * for `owner`, the person uploading) and only when its bytes are what its type says and a Word file's zip is not a
 * bomb. With `busy: 'throw'` (an upload route) a full queue throws `ExtractionBusy` (the upload is refused and
 * retried, extract/busy.ts); otherwise, and for every other failure, the text is null. Never throws otherwise.
 */
export async function extractText(buf: Buffer, contentType: string, _fileName: string, owner: string | null = null, busy: 'throw' | 'unreadable' = 'unreadable'): Promise<string | null> {
  let busyNow: ExtractionBusy | null = null
  const text = await readText()
  if (busyNow && busy === 'throw') throw busyNow
  return text
  async function readText(): Promise<string | null> {
  try {
    let text: string | null = null
    if (await refusalOf(buf, contentType)) return null
    if (PLAIN.has(contentType)) {
      text = new TextDecoder('utf-8').decode(buf.subarray(0, MAX_CHARS * 4))
    } else if (contentType === 'application/pdf' || contentType === DOCX) {
      const r = await extractSandboxed(contentType === DOCX ? 'docx' : 'pdf', buf, { maxPages: MAX_PDF_PAGES, maxPageChars: MAX_CHARS, maxTotalChars: MAX_CHARS }, { owner })
      if (r.ok) text = r.pages.join('\n')
      else if (r.reason === 'busy' || r.reason === 'owner_busy') busyNow = new ExtractionBusy(r.reason)
    }
    if (text == null) return null
    const trimmed = text.replace(/\u0000/g, '').replace(/^﻿/, '').trim()
    return trimmed ? trimmed.slice(0, MAX_CHARS) : null
  } catch {
    return null
  }
  }
}
