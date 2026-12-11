import { deflateSync } from 'node:zlib'
import { zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { DOCX, extractSandboxed, refusalOf, SANDBOX, sandboxLoad, zipRefusal } from '../src/extract/sandbox.js'
import { extractPages } from '../src/staff/evidence-extract.js'

/** The text extraction sandbox (security review of 1.76.0, P1 and its re-check P1-bis, L1, L2). */

const limits = { maxPages: 3, maxPageChars: 100, maxTotalChars: 150 }
const linux = process.platform === 'linux'

/** A PDF of `pages` (one text line each), or of raw page content streams with their own dictionaries. */
function pdfOf(pages: { dict: string; body: Buffer }[], kids = pages.length, contents?: (i: number) => string): Buffer {
  const objs: (string | Buffer)[] = ['<< /Type /Catalog /Pages 2 0 R >>']
  const font = 3 + kids + pages.length
  objs.push(`<< /Type /Pages /Kids [${Array.from({ length: kids }, (_, i) => `${3 + i} 0 R`).join(' ')}] /Count ${kids} >>`)
  for (let i = 0; i < kids; i++) {
    const c = contents ? contents(i) : `${3 + kids + i} 0 R`
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents ${c} /Resources << /Font << /F1 ${font} 0 R >> >> >>`)
  }
  for (const p of pages) objs.push(Buffer.concat([Buffer.from(`<< /Length ${p.body.length}${p.dict} >>\nstream\n`, 'latin1'), p.body, Buffer.from('\nendstream', 'latin1')]))
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  const parts: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')]
  let length = parts[0]!.length
  const offsets: number[] = []
  objs.forEach((o, i) => {
    offsets.push(length)
    const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), typeof o === 'string' ? Buffer.from(o, 'latin1') : o, Buffer.from('\nendobj\n', 'latin1')])
    parts.push(b)
    length += b.length
  })
  parts.push(Buffer.from(`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`, 'latin1'))
  return Buffer.concat(parts)
}
const textPdf = (texts: string[]) => pdfOf(texts.map((t) => ({ dict: '', body: Buffer.from(`BT /F1 12 Tf 20 80 Td (${t}) Tj ET`, 'latin1') })))

/** A minimal Word file mammoth reads. */
function docxOf(text: string): Buffer {
  const enc = (s: string) => new TextEncoder().encode(s)
  return Buffer.from(
    zipSync({
      '[Content_Types].xml': enc('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
      '_rels/.rels': enc('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
      'word/document.xml': enc(`<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:body></w:document>`),
    }),
  )
}

/** Rewrites every declared uncompressed size of a zip (local headers and central directory) to `size`. */
function lieAboutSize(zip: Uint8Array, size: number): Buffer {
  const b = Buffer.from(zip)
  for (let i = 0; i + 4 <= b.length; i++) {
    const sig = b.readUInt32LE(i)
    if (sig === 0x04034b50) b.writeUInt32LE(size, i + 22)
    if (sig === 0x02014b50) b.writeUInt32LE(size, i + 24)
  }
  return b
}

describe('the extraction sandbox', () => {
  it('ends a parser that hangs or eats heap, without stalling the event loop', async () => {
    let ticks = 0
    const t = setInterval(() => ticks++, 20)
    expect(await extractSandboxed('spin', new Uint8Array(1), limits, { timeoutMs: 1000 })).toEqual({ ok: false, reason: 'timeout' })
    clearInterval(t)
    expect(ticks).toBeGreaterThan(10)
    expect(await extractSandboxed('grow', new Uint8Array(1), limits, { timeoutMs: 30_000 })).toEqual({ ok: false, reason: 'memory' })
  }, 60_000)

  it.runIf(linux)('caps array buffers too (the OS data limit), so core memory does not grow', async () => {
    const before = process.memoryUsage().rss
    expect(await extractSandboxed('buffers', new Uint8Array(1), limits, { timeoutMs: 30_000 })).toEqual({ ok: false, reason: 'memory' })
    expect(process.memoryUsage().rss - before).toBeLessThan(100 * 1024 * 1024)
  }, 60_000)

  it.runIf(linux)('survives a PDF content-stream deflate bomb inside the child', async () => {
    // 64 MB of spaces packs to ~64 KB; one page draws it 32 times (2 GB inflated into pdf.js's typed arrays).
    const bomb = deflateSync(Buffer.alloc(64 * 1024 * 1024, 0x20), { level: 9 })
    const pdf = pdfOf([{ dict: ' /Filter /FlateDecode', body: bomb }], 1, () => `[${Array.from({ length: 32 }, () => '4 0 R').join(' ')}]`)
    const before = process.memoryUsage().rss
    const r = await extractSandboxed('pdf', pdf, { maxPages: 5, maxPageChars: 1000, maxTotalChars: 1000 })
    expect(process.memoryUsage().rss - before).toBeLessThan(100 * 1024 * 1024)
    // Ended by the data limit (or, on a slow runner, the timeout); either way unreadable, core untouched.
    if (!r.ok) expect(['memory', 'timeout', 'unparsable']).toContain(r.reason)
    else expect(r.pages.join('').trim()).toBe('')
  }, 60_000)

  it('reads a PDF page by page up to the page and character budget, and a Word file', async () => {
    const pages = ['Alpha page one', 'Beta page two', 'Gamma page three', 'Delta page four', 'Epsilon page five']
    const pdf = textPdf(pages)
    expect(await extractSandboxed('pdf', pdf, { maxPages: 3, maxPageChars: 100, maxTotalChars: 1000 })).toEqual({ ok: true, pages: pages.slice(0, 3), pageCount: 5, truncated: true })
    const r = await extractSandboxed('pdf', pdf, { maxPages: 10, maxPageChars: 100, maxTotalChars: 20 })
    expect(r).toMatchObject({ ok: true, pageCount: 5, truncated: true })
    expect((r as { pages: string[] }).pages.join('').length).toBeLessThanOrEqual(20)
    expect(await extractPages(pdf, 'application/pdf')).toEqual(pages)
    expect(await extractPages(docxOf('ผลงานในไฟล์เวิร์ด'), DOCX)).toEqual(['ผลงานในไฟล์เวิร์ด'])
    expect(await extractSandboxed('pdf', Buffer.from('%PDF-1.7 broken'), limits)).toEqual({ ok: false, reason: 'unparsable' })
  }, 60_000)

  it('runs two at a time, one per person, and refuses at once past eight waiting (L1)', async () => {
    const spin = (owner: string | null) => extractSandboxed('spin', new Uint8Array(1), limits, { timeoutMs: 1500, owner })
    const first = [spin('p'), spin('p')]
    await new Promise((r) => setTimeout(r, 50))
    // The person's second waits although a slot is free.
    expect(sandboxLoad()).toEqual({ running: 1, waiting: 1 })
    const others = [spin(null)]
    for (let i = 1; i < SANDBOX.maxWaiting; i++) others.push(spin(null))
    await new Promise((r) => setTimeout(r, 50))
    expect(sandboxLoad()).toEqual({ running: 2, waiting: SANDBOX.maxWaiting })
    expect(await spin('q')).toEqual({ ok: false, reason: 'busy' })
    for (const r of await Promise.all([...first, ...others])) expect(r).toEqual({ ok: false, reason: 'timeout' })
    expect(sandboxLoad()).toEqual({ running: 0, waiting: 0 })
  }, 60_000)
})

describe('refusals before parsing', () => {
  it('reads the zip directory, then inflates every entry to prove its size', async () => {
    const random = new Uint8Array(4096).map(() => Math.floor(Math.random() * 256))
    expect(await zipRefusal(zipSync({ 'word/document.xml': random }))).toBeNull()
    expect(await zipRefusal(docxOf('ปกติ'))).toBeNull()
    expect(await zipRefusal(zipSync({ 'a.xml': new Uint8Array(1024 * 1024) }, { level: 9 }))).toBe('zip_ratio')
    const big = zipSync(Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`p${i}.bin`, [new Uint8Array(9 * 1024 * 1024).map((_, j) => (j * 2654435761 + i) >>> 24), { level: 0 }]])) as never)
    expect(await zipRefusal(big)).toBe('zip_too_large')
    expect(await zipRefusal(Buffer.from('PK\u0003\u0004 truncated'))).toBe('zip_invalid')
    // Sizes that lie: 8 MB of zeros declared as 2 KB (a ratio check alone would pass it) is cut off at 2 KB + 1.
    const lying = lieAboutSize(zipSync({ 'word/document.xml': new Uint8Array(8 * 1024 * 1024) }, { level: 9 }), 2048)
    expect(await zipRefusal(lying)).toBe('zip_too_large')
    // Declared larger than it is: refused too.
    expect(await zipRefusal(lieAboutSize(zipSync({ 'word/document.xml': random }, { level: 6 }), 5000))).toBe('zip_invalid')
  })

  it('sniffs the bytes against the declared type', async () => {
    expect(await refusalOf(Buffer.from('%PDF-1.7'), 'application/pdf')).toBeNull()
    expect(await refusalOf(Buffer.from('%PDF-1.7'), DOCX)).toBe('type_mismatch')
    expect(await refusalOf(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/jpeg')).toBe('type_mismatch')
    expect(await refusalOf(Buffer.from('%PDF-1.7 disguised'), 'text/plain')).toBe('type_mismatch')
    expect(await refusalOf(Buffer.from('ข้อความธรรมดา'), 'text/plain')).toBeNull()
  })
})
