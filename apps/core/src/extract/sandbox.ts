import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'

/**
 * Text extraction from uploaded files, off the request thread (security review of 1.76.0, P1). A PDF or a Word file
 * is parsed in a worker thread with its own heap limit and a hard timeout: a many-page or inflating PDF, or a Word
 * file that unpacks to gigabytes, ends that worker (unreadable), never the event loop or core's heap. Before a Word
 * file reaches the parser its zip directory is read here (cheap, no inflating): too large unpacked or packed too
 * tightly is refused. Plain text is decoded in place (bounded by the upload limit). Used by the project attachments
 * (attachments/extract.ts) and by evidence files (staff/evidence-extract.ts).
 */

export const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

export type ExtractLimits = { maxPages: number; maxPageChars: number; maxTotalChars: number }
export type ExtractKind = 'pdf' | 'docx'
/** `spin` and `grow` exist for the tests of the limits (a parser that hangs, one that eats memory). */
type WorkerKind = ExtractKind | 'spin' | 'grow'

export type Extracted =
  | { ok: true; pages: string[]; pageCount: number; truncated: boolean }
  | { ok: false; reason: 'timeout' | 'memory' | 'crashed' | 'unparsable' }

export const SANDBOX = { timeoutMs: 20_000, maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 32, concurrency: 2 }

const require = createRequire(import.meta.url)
const moduleUrl = (name: string) => pathToFileURL(require.resolve(name)).href

// The worker runs this text (CommonJS, `eval: true`): no TypeScript loader needed in development, tests or the image.
const WORKER = `
const { parentPort, workerData: w } = require('node:worker_threads')
async function pdf() {
  const { getDocumentProxy } = await import(w.unpdfUrl)
  const doc = await getDocumentProxy(w.buf)
  const pageCount = doc.numPages
  const n = Math.min(pageCount, w.limits.maxPages)
  const pages = []
  let total = 0
  let truncated = pageCount > n
  for (let i = 1; i <= n; i++) {
    if (total >= w.limits.maxTotalChars) { pages.push(''); truncated = true; continue }
    const page = await doc.getPage(i)
    const tc = await page.getTextContent()
    let t = ''
    for (const it of tc.items) {
      if (typeof it.str === 'string') t += it.str + (it.hasEOL ? '\\n' : '')
      if (t.length > w.limits.maxPageChars) break
    }
    page.cleanup()
    t = t.slice(0, Math.min(w.limits.maxPageChars, w.limits.maxTotalChars - total))
    total += t.length
    pages.push(t)
  }
  return { pages, pageCount, truncated }
}
async function docx() {
  const mod = await import(w.mammothUrl)
  const mammoth = mod.default || mod
  const text = (await mammoth.extractRawText({ buffer: Buffer.from(w.buf) })).value
  return { pages: [text.slice(0, w.limits.maxTotalChars)], pageCount: 1, truncated: text.length > w.limits.maxTotalChars }
}
async function main() {
  if (w.kind === 'spin') { for (;;) {} }
  if (w.kind === 'grow') { const keep = []; for (;;) keep.push(new Array(1e6).fill(Math.random())) }
  return w.kind === 'pdf' ? pdf() : docx()
}
main().then((r) => parentPort.postMessage({ ok: true, ...r }), () => parentPort.postMessage({ ok: false, reason: 'unparsable' }))
`

let running = 0
const waiting: (() => void)[] = []
async function slot(): Promise<() => void> {
  if (running >= SANDBOX.concurrency) await new Promise<void>((r) => waiting.push(r))
  running++
  return () => {
    running--
    waiting.shift()?.()
  }
}

/** Parses `buf` in a worker with a heap limit and a timeout. Never throws. */
export async function extractInWorker(kind: WorkerKind, buf: Uint8Array, limits: ExtractLimits, opts: { timeoutMs?: number } = {}): Promise<Extracted> {
  const release = await slot()
  try {
    return await new Promise<Extracted>((resolve) => {
      let settled = false
      const done = (r: Extracted) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        void worker.terminate()
        resolve(r)
      }
      const worker = new Worker(WORKER, {
        eval: true,
        workerData: { kind, buf: new Uint8Array(buf), limits, unpdfUrl: kind === 'pdf' ? moduleUrl('unpdf') : null, mammothUrl: kind === 'docx' ? moduleUrl('mammoth') : null },
        resourceLimits: { maxOldGenerationSizeMb: SANDBOX.maxOldGenerationSizeMb, maxYoungGenerationSizeMb: SANDBOX.maxYoungGenerationSizeMb },
        stdout: true,
        stderr: true,
      })
      const timer = setTimeout(() => done({ ok: false, reason: 'timeout' }), opts.timeoutMs ?? SANDBOX.timeoutMs)
      worker.on('message', (m: Extracted) => done(m))
      worker.on('error', (err: Error & { code?: string }) => done({ ok: false, reason: err.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'memory' : 'crashed' }))
      worker.on('exit', () => done({ ok: false, reason: 'crashed' }))
    })
  } finally {
    release()
  }
}

// ---- refusals before parsing ----

export type Refusal = 'type_mismatch' | 'zip_too_large' | 'zip_ratio' | 'zip_invalid'

const startsWith = (buf: Uint8Array, bytes: number[]) => bytes.every((b, i) => buf[i] === b)

/** Whether the bytes are what the declared type says (a PDF, a zip, a PNG, a JPEG; text carries none of those magics). */
export function sniffMatches(buf: Uint8Array, type: string): boolean {
  const pdf = startsWith(buf, [0x25, 0x50, 0x44, 0x46, 0x2d]) // %PDF-
  const zip = startsWith(buf, [0x50, 0x4b, 0x03, 0x04])
  const png = startsWith(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const jpeg = startsWith(buf, [0xff, 0xd8, 0xff])
  switch (type) {
    case 'application/pdf':
      return pdf
    case DOCX:
      return zip
    case 'image/png':
      return png
    case 'image/jpeg':
      return jpeg
    default:
      if (type.startsWith('text/') || type === 'application/json') return !pdf && !zip && !png && !jpeg
      return true
  }
}

export const ZIP_LIMITS = { maxUncompressed: 50 * 1024 * 1024, maxRatio: 100, maxEntries: 5000 }

/**
 * Reads a zip's central directory (no inflating) and refuses one that unpacks to more than 50 MB, packs more than
 * 100 to 1, has too many entries, or that cannot be read (zip64, a truncated directory). Null when it may be parsed.
 */
export function zipRefusal(buf: Uint8Array): Refusal | null {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  // The end-of-central-directory record: in the last 22 + 65,535 bytes.
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return 'zip_invalid'
  const entries = view.getUint16(eocd + 10, true)
  const cdSize = view.getUint32(eocd + 12, true)
  const cdOffset = view.getUint32(eocd + 16, true)
  if (entries === 0xffff || cdOffset === 0xffffffff || cdOffset + cdSize > buf.length) return 'zip_invalid'
  if (entries > ZIP_LIMITS.maxEntries) return 'zip_too_large'
  let at = cdOffset
  let packed = 0
  let unpacked = 0
  for (let n = 0; n < entries; n++) {
    if (at + 46 > buf.length || view.getUint32(at, true) !== 0x02014b50) return 'zip_invalid'
    const csize = view.getUint32(at + 20, true)
    const usize = view.getUint32(at + 24, true)
    if (csize === 0xffffffff || usize === 0xffffffff) return 'zip_invalid'
    packed += csize
    unpacked += usize
    at += 46 + view.getUint16(at + 28, true) + view.getUint16(at + 30, true) + view.getUint16(at + 32, true)
  }
  if (unpacked > ZIP_LIMITS.maxUncompressed) return 'zip_too_large'
  if (unpacked > ZIP_LIMITS.maxRatio * Math.max(packed, 1)) return 'zip_ratio'
  return null
}

/** What makes a file not parsed at all: its bytes are not its type, or a Word file's zip is too large. */
export function refusalOf(buf: Uint8Array, type: string): Refusal | null {
  if (!sniffMatches(buf, type)) return 'type_mismatch'
  if (type === DOCX) return zipRefusal(buf)
  return null
}
