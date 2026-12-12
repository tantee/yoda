import { spawn, type ChildProcess } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import type { Readable } from 'node:stream'
import { pathToFileURL } from 'node:url'
import { createInflateRaw } from 'node:zlib'

/**
 * Text extraction from uploaded files, outside core's process (security review of 1.76.0, P1 and its re-check). A PDF
 * or a Word file is parsed in a child Node process:
 *   - on Linux under `ulimit -d` (RLIMIT_DATA: every writable private mapping, so the V8 heap *and* the array buffers
 *     pdf.js and jszip inflate into), with `--max-old-space-size` for the heap: a deflate bomb ends the child, never
 *     core;
 *   - killed (SIGKILL) at a hard timeout;
 *   - with no environment (no database URL, no keys), the temporary directory as its working directory, no core dumps,
 *     the bytes on stdin, stdout and stderr not opened, and its answer on fd 3, read up to a bound;
 *   - under Node's permission model (`--permission`): it may read only the installed packages (no keys, no config, no
 *     other files) and may not start processes or workers;
 *   - behind a bounded queue: two at a time, one running and one waiting per person (a third is `owner_busy`, 429),
 *     at most eight waiting with two places kept for callers with no person (runner and agent files); past that it is
 *     `busy` (503: the upload is refused with Retry-After, never stored as unreadable).
 * The data limit follows the container's memory limit (cgroup v2 or v1) when it has one: what is left after core's
 * own share, split between the parallel children, at most 512 MB (operations §8j).
 * Before a Word file is parsed at all its zip is checked here: the central directory's sizes, then every entry inflated
 * (streamed and counted, nothing kept) to prove the sizes are true. Used by project attachments (attachments/extract.ts)
 * and evidence files (staff/evidence-extract.ts).
 */

export const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

export type ExtractLimits = { maxPages: number; maxPageChars: number; maxTotalChars: number }
export type ExtractKind = 'pdf' | 'docx'
/**
 * `spin`, `grow`, `buffers` and `peek` exist for the tests of the limits (a parser that hangs, eats heap, eats array
 * buffers, reads a file outside the packages).
 */
type SandboxKind = ExtractKind | 'spin' | 'grow' | 'buffers' | 'peek'

export type ExtractFailure = 'timeout' | 'memory' | 'crashed' | 'unparsable' | 'busy' | 'owner_busy'
export type Extracted = { ok: true; pages: string[]; pageCount: number; truncated: boolean } | { ok: false; reason: ExtractFailure }

export const SANDBOX = {
  timeoutMs: 20_000,
  /** The child's V8 old generation. */
  maxOldGenerationSizeMb: 256,
  /** The child's OS data limit (Linux, `ulimit -d`) at most: heap, array buffers and native allocations together. */
  dataLimitMb: 512,
  /** The least data limit the child gets, however small the container (below it PDFs of a few MB fail). */
  minDataLimitMb: 192,
  /** What core itself keeps of the container's memory before the children's share is counted. */
  coreReserveMb: 512,
  concurrency: 2,
  /** Extractions waiting for a slot; one more is refused at once (`busy`). */
  maxWaiting: 8,
  /** Of those places, kept for callers with no person (runner and agent files). */
  reservedUnowned: 2,
}

/** The container's memory limit in MB (cgroup v2, then v1), or null when there is none. */
export function containerMemoryMb(read: (path: string) => string | null = readOrNull): number | null {
  const v2 = read('/sys/fs/cgroup/memory.max')?.trim()
  if (v2 && v2 !== 'max' && /^\d+$/.test(v2)) return Math.floor(Number(v2) / 1048576)
  const v1 = read('/sys/fs/cgroup/memory/memory.limit_in_bytes')?.trim()
  // cgroup v1 writes a huge number (about 2^63) for "no limit".
  if (v1 && /^\d+$/.test(v1) && Number(v1) < 2 ** 50) return Math.floor(Number(v1) / 1048576)
  return null
}
function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

/**
 * The child's data limit and heap (MB) for a container of `memoryMb`: what is left after core's share, split between
 * the parallel children, between the minimum and the maximum; the heap half of it, at most 256 MB.
 */
export function childLimits(memoryMb: number | null): { dataMb: number; heapMb: number } {
  const share = memoryMb === null ? SANDBOX.dataLimitMb : Math.floor((memoryMb - SANDBOX.coreReserveMb) / SANDBOX.concurrency)
  const dataMb = Math.max(SANDBOX.minDataLimitMb, Math.min(SANDBOX.dataLimitMb, share))
  return { dataMb, heapMb: Math.min(SANDBOX.maxOldGenerationSizeMb, Math.floor(dataMb / 2)) }
}
let limitsCache: { dataMb: number; heapMb: number } | null = null
const currentLimits = () => (limitsCache ??= childLimits(process.platform === 'linux' ? containerMemoryMb() : null))

/** The installed packages' root (the first `node_modules` of the parser's real path): all the child may read. */
function packagesRoot(): string {
  const real = realpathSync(require.resolve('unpdf'))
  const at = real.indexOf(`${'/'}node_modules${'/'}`)
  return at < 0 ? real.slice(0, real.lastIndexOf('/')) : real.slice(0, at + '/node_modules'.length)
}
let rootCache: string | null = null

const require = createRequire(import.meta.url)
const moduleUrl = (name: string) => pathToFileURL(require.resolve(name)).href

// The child runs this text (`node -e`, CommonJS): nothing to ship beside the bundle, no TypeScript loader.
const CHILD = `
const net = require('node:net')
const w = JSON.parse(process.argv[1])
for (const k of ['log', 'info', 'warn', 'error', 'debug']) console[k] = () => {}
const out = new net.Socket({ fd: 3, readable: false, writable: true })
const send = (r) => out.end(JSON.stringify(r), () => process.exit(0))
async function pdf(buf) {
  const { getDocumentProxy } = await import(w.moduleUrl)
  const doc = await getDocumentProxy(new Uint8Array(buf), { verbosity: 0, isEvalSupported: false, disableFontFace: true })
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
async function docx(buf) {
  const mod = await import(w.moduleUrl)
  const mammoth = mod.default || mod
  const text = (await mammoth.extractRawText({ buffer: buf })).value
  return { pages: [text.slice(0, w.limits.maxTotalChars)], pageCount: 1, truncated: text.length > w.limits.maxTotalChars }
}
async function main(buf) {
  if (w.kind === 'spin') for (;;) {}
  if (w.kind === 'grow') { const keep = []; for (;;) keep.push(new Array(1e6).fill(Math.random())) }
  if (w.kind === 'buffers') { const keep = []; for (;;) keep.push(Buffer.alloc(32 * 1024 * 1024, 1)) }
  if (w.kind === 'peek') return { pages: [require('node:fs').readFileSync('/etc/hosts', 'utf8')], pageCount: 1, truncated: false }
  return w.kind === 'pdf' ? pdf(buf) : docx(buf)
}
const chunks = []
process.stdin.on('data', (c) => chunks.push(c))
process.stdin.on('end', () => {
  main(Buffer.concat(chunks)).then(
    (r) => send({ ok: true, ...r }),
    (e) => send({ ok: false, reason: e instanceof RangeError && /alloc/i.test(String(e.message)) ? 'memory' : 'unparsable' }),
  )
})
`

/**
 * Thrown (instead of keeping the file unreadable) where the caller asked for it: an upload is refused and retried
 * later. `owner_busy`: this person already has one running and one waiting (429); `busy`: the queue is full (503).
 */
export class ExtractionBusy extends Error {
  constructor(readonly reason: 'busy' | 'owner_busy') {
    super(reason)
  }
}
export const BUSY_RETRY_SECONDS = 15

// ---- the queue: two at a time, one running and one waiting per person, a bounded wait ----

type Waiter = { owner: string | null; go: () => void }
let running = 0
const runningOwners = new Set<string>()
const queue: Waiter[] = []

function schedule() {
  while (running < SANDBOX.concurrency) {
    const i = queue.findIndex((q) => !q.owner || !runningOwners.has(q.owner))
    if (i < 0) return
    const q = queue.splice(i, 1)[0]!
    running++
    if (q.owner) runningOwners.add(q.owner)
    q.go()
  }
}

/**
 * A slot, or why not at once: the person already has one waiting (`owner_busy`), or the queue is full (`busy`; for a
 * person, two places stay free for callers with no person).
 */
async function slot(owner: string | null): Promise<(() => void) | 'busy' | 'owner_busy'> {
  const free = running < SANDBOX.concurrency && !(owner && runningOwners.has(owner))
  if (!free) {
    if (owner && queue.some((q) => q.owner === owner)) return 'owner_busy'
    if (queue.length >= SANDBOX.maxWaiting - (owner ? SANDBOX.reservedUnowned : 0)) return 'busy'
  }
  await new Promise<void>((go) => {
    queue.push({ owner, go })
    schedule()
  })
  return () => {
    running--
    if (owner) runningOwners.delete(owner)
    schedule()
  }
}

/** For the tests: how many run and wait. */
export const sandboxLoad = () => ({ running, waiting: queue.length })

// ---- the child process ----

function spawnChild(config: string): ChildProcess {
  const { dataMb, heapMb } = currentLimits()
  rootCache ??= packagesRoot()
  const node = [`--max-old-space-size=${heapMb}`, '--max-semi-space-size=16', '--permission', `--allow-fs-read=${rootCache}`, '-e', CHILD, config]
  const options = { env: {}, cwd: tmpdir(), stdio: ['pipe', 'ignore', 'ignore', 'pipe'] as ('pipe' | 'ignore')[], windowsHide: true }
  if (process.platform !== 'linux') return spawn(process.execPath, node, options)
  // Linux: the shell sets the data limit and no core dumps (an abort at the heap limit would write hundreds of MB),
  // then node replaces it (the same pid, so the kill reaches the parser). A limit that cannot be set ends the child
  // (fails closed: unreadable).
  return spawn('/bin/sh', ['-c', 'ulimit -d "$1" || exit 97; ulimit -c 0; shift; exec "$@"', 'yoda-extract', String(dataMb * 1024), process.execPath, ...node], options)
}

/**
 * Parses `buf` in a child process (data limit, heap limit, timeout, bounded answer). `owner` is the person the file is
 * for: one of theirs runs at a time and one waits. Never throws.
 */
export async function extractSandboxed(
  kind: SandboxKind,
  buf: Uint8Array,
  limits: ExtractLimits,
  opts: { timeoutMs?: number; owner?: string | null } = {},
): Promise<Extracted> {
  const release = await slot(opts.owner ?? null)
  if (typeof release === 'string') return { ok: false, reason: release }
  try {
    return await new Promise<Extracted>((resolve) => {
      const config = { kind, limits, moduleUrl: kind === 'pdf' ? moduleUrl('unpdf') : kind === 'docx' ? moduleUrl('mammoth') : null }
      // JSON may write a character as \uXXXX: six bytes each, plus room for the page structure.
      const maxOut = limits.maxTotalChars * 6 + 1024 * 1024
      let child: ChildProcess
      try {
        child = spawnChild(JSON.stringify(config))
      } catch {
        resolve({ ok: false, reason: 'crashed' })
        return
      }
      let ended: ExtractFailure | null = null
      const chunks: Buffer[] = []
      let size = 0
      const stop = (reason: ExtractFailure) => {
        ended ??= reason
        child.kill('SIGKILL')
      }
      const timer = setTimeout(() => stop('timeout'), opts.timeoutMs ?? SANDBOX.timeoutMs)
      const out = child.stdio[3] as Readable | null
      out?.on('data', (c: Buffer) => {
        size += c.length
        if (size > maxOut) return stop('unparsable')
        chunks.push(c)
      })
      out?.on('error', () => {})
      child.stdin?.on('error', () => {})
      child.stdin?.end(Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength))
      // A child that could not start may never close: answer now (a later resolve is ignored).
      child.on('error', () => {
        ended ??= 'crashed'
        clearTimeout(timer)
        resolve({ ok: false, reason: ended })
      })
      child.on('close', (code, signal) => {
        clearTimeout(timer)
        if (ended) return resolve({ ok: false, reason: ended })
        if (code === 0 && chunks.length) {
          try {
            const r = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Extracted
            return resolve(r.ok ? { ok: true, pages: r.pages, pageCount: r.pageCount, truncated: r.truncated } : { ok: false, reason: r.reason })
          } catch {
            return resolve({ ok: false, reason: 'unparsable' })
          }
        }
        // V8 gives up on its heap by aborting; the data limit can also end it in a native allocation.
        const memory = signal === 'SIGABRT' || signal === 'SIGTRAP' || signal === 'SIGSEGV' || code === 134 || code === 133
        resolve({ ok: false, reason: memory ? 'memory' : 'crashed' })
      })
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

type ZipEntry = { method: number; packed: number; unpacked: number; localOffset: number }

/**
 * Reads a zip's central directory: refuses one that says it unpacks to more than 50 MB, packs more than 100 to 1,
 * has too many entries, or that cannot be read (zip64, a truncated directory). Its entries when it may go on.
 */
export function zipDirectory(buf: Uint8Array): { refusal: Refusal } | { entries: ZipEntry[] } {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  // The end-of-central-directory record: in the last 22 + 65,535 bytes.
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i
      break
    }
  }
  if (eocd < 0) return { refusal: 'zip_invalid' }
  const count = view.getUint16(eocd + 10, true)
  const cdSize = view.getUint32(eocd + 12, true)
  const cdOffset = view.getUint32(eocd + 16, true)
  if (count === 0xffff || cdOffset === 0xffffffff || cdOffset + cdSize > buf.length) return { refusal: 'zip_invalid' }
  if (count > ZIP_LIMITS.maxEntries) return { refusal: 'zip_too_large' }
  const entries: ZipEntry[] = []
  let at = cdOffset
  let packed = 0
  let unpacked = 0
  for (let n = 0; n < count; n++) {
    if (at + 46 > buf.length || view.getUint32(at, true) !== 0x02014b50) return { refusal: 'zip_invalid' }
    const entry = { method: view.getUint16(at + 10, true), packed: view.getUint32(at + 20, true), unpacked: view.getUint32(at + 24, true), localOffset: view.getUint32(at + 42, true) }
    if (entry.packed === 0xffffffff || entry.unpacked === 0xffffffff || entry.localOffset === 0xffffffff) return { refusal: 'zip_invalid' }
    packed += entry.packed
    unpacked += entry.unpacked
    entries.push(entry)
    at += 46 + view.getUint16(at + 28, true) + view.getUint16(at + 30, true) + view.getUint16(at + 32, true)
  }
  if (unpacked > ZIP_LIMITS.maxUncompressed) return { refusal: 'zip_too_large' }
  if (unpacked > ZIP_LIMITS.maxRatio * Math.max(packed, 1)) return { refusal: 'zip_ratio' }
  return { entries }
}

/** The bytes `data` inflates to, counted as they stream (nothing kept); `over` past `cap`, null when it is not deflate. */
function inflatedSize(data: Uint8Array, cap: number): Promise<number | 'over' | null> {
  return new Promise((resolve) => {
    const z = createInflateRaw()
    let n = 0
    let done = false
    const finish = (r: number | 'over' | null) => {
      if (done) return
      done = true
      resolve(r)
    }
    z.on('data', (c: Buffer) => {
      n += c.length
      if (n > cap) {
        finish('over')
        z.destroy()
      }
    })
    z.on('end', () => finish(n))
    z.on('error', () => finish(null))
    z.end(data)
  })
}

/**
 * The central directory's check, then every entry inflated from its local header (where jszip reads it) up to its
 * declared size + 1 (at most 50 MB): one that inflates to more, or to other than it says, refuses the file.
 */
export async function zipRefusal(buf: Uint8Array): Promise<Refusal | null> {
  const dir = zipDirectory(buf)
  if ('refusal' in dir) return dir.refusal
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  for (const e of dir.entries) {
    const at = e.localOffset
    if (at + 30 > buf.length || view.getUint32(at, true) !== 0x04034b50) return 'zip_invalid'
    const start = at + 30 + view.getUint16(at + 26, true) + view.getUint16(at + 28, true)
    if (start + e.packed > buf.length) return 'zip_invalid'
    if (e.method === 0) {
      if (e.packed !== e.unpacked) return 'zip_invalid'
      continue
    }
    if (e.method !== 8) return 'zip_invalid'
    const size = await inflatedSize(buf.subarray(start, start + e.packed), Math.min(e.unpacked + 1, ZIP_LIMITS.maxUncompressed))
    if (size === 'over') return 'zip_too_large'
    if (size !== e.unpacked) return 'zip_invalid'
  }
  return null
}

/** What makes a file not parsed at all: its bytes are not its type, or a Word file's zip is too large or lies. */
export async function refusalOf(buf: Uint8Array, type: string): Promise<Refusal | null> {
  if (!sniffMatches(buf, type)) return 'type_mismatch'
  if (type === DOCX) return zipRefusal(buf)
  return null
}
