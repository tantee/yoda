import { crc32 } from 'node:zlib'
import { DOCX, extractSandboxed, refusalOf } from './sandbox.js'

/**
 * `node dist/extract-check.js`: checks the extraction sandbox where core runs (CI runs it in the built image). A
 * PDF and a Word file are read in the child process; a read outside the packages is refused (permission model); on
 * Linux a child that allocates buffers past the data limit must end with `memory`. Exits 1 on any difference.
 */

function pdf(text: string): Buffer {
  const content = `BT /F1 12 Tf 20 80 Td (${text}) Tj ET`
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 144] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let out = '%PDF-1.4\n'
  const offsets: number[] = []
  objs.forEach((o, i) => {
    offsets.push(out.length)
    out += `${i + 1} 0 obj\n${o}\nendobj\n`
  })
  const xref = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

/** A stored (uncompressed) zip of the given files. */
function zip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text, 'utf8')
    const n = Buffer.from(name, 'utf8')
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(n.length, 26)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt32LE(crc, 16)
    cd.writeUInt32LE(data.length, 20)
    cd.writeUInt32LE(data.length, 24)
    cd.writeUInt16LE(n.length, 28)
    cd.writeUInt32LE(offset, 42)
    locals.push(local, n, data)
    central.push(cd, n)
    offset += 30 + n.length + data.length
  }
  const cdBuf = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Object.keys(files).length, 8)
  end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(cdBuf.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cdBuf, end])
}

const docx = zip({
  '[Content_Types].xml':
    '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
  '_rels/.rels':
    '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  'word/document.xml':
    '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Word check</w:t></w:r></w:p></w:body></w:document>',
})

const limits = { maxPages: 5, maxPageChars: 1000, maxTotalChars: 1000 }
const results: [string, unknown, unknown][] = []
const p = await extractSandboxed('pdf', pdf('PDF check'), limits)
results.push(['pdf', p.ok && p.pages.join('').trim(), 'PDF check'])
results.push(['docx refusal', await refusalOf(docx, DOCX), null])
const d = await extractSandboxed('docx', docx, limits)
results.push(['docx', d.ok && d.pages.join('').trim(), 'Word check'])
// The permission model: the child reads the packages and nothing else.
const peek = await extractSandboxed('peek', new Uint8Array(1), limits)
results.push(['permission model', peek.ok ? 'read outside the packages' : peek.reason, 'unparsable'])
if (process.platform === 'linux') {
  const m = await extractSandboxed('buffers', new Uint8Array(1), limits)
  results.push(['data limit', m.ok ? 'ok' : m.reason, 'memory'])
}
let failed = false
for (const [name, got, want] of results) {
  const ok = got === want
  failed ||= !ok
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${JSON.stringify(got)}${ok ? '' : ` (expected ${JSON.stringify(want)})`}`)
}
process.exit(failed ? 1 : 0)
