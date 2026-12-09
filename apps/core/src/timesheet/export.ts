import { minutesToHours, TIME_CATEGORY_LABELS, type TimeCategory, type TimeEntry } from '@yoda/shared'
import { strToU8, zipSync } from 'fflate'

/**
 * Timesheet exports (§3.6), built in core, never by the AI: CSV (UTF-8 with a BOM so Excel reads Thai) and a small
 * XLSX (rows + a summary by project and category, IBM Plex Sans Thai) written straight onto `fflate` (D8).
 */

type Cell = string | number | null
type Sheet = { name: string; header: string[]; rows: Cell[][]; widths: number[] }

const SOURCE_LABEL: Record<TimeEntry['source'], string> = { manual: 'บันทึกเอง', chat: 'ผ่านแชต', suggestion: 'จากคำแนะนำ' }

/** The rows as a table. `privateNotes`: the person's own export, which keeps their private note column. */
export function entryTable(entries: TimeEntry[], opts: { privateNotes: boolean }): { header: string[]; rows: Cell[][] } {
  const header = ['วันที่', 'ผู้บันทึก', 'โครงการ', 'งาน', 'ขั้นตอนงาน', 'การประชุม', 'ประเภท', 'ชั่วโมง', 'เริ่ม', 'สิ้นสุด', 'รายละเอียด', 'ที่มา']
  if (opts.privateNotes) header.push('บันทึกส่วนตัว')
  const rows = entries.map((e) => {
    const r: Cell[] = [
      e.date,
      e.personName,
      e.projectName ?? '',
      e.workItemTitle ?? '',
      e.taskLabel ?? '',
      e.agendaTitle ?? '',
      TIME_CATEGORY_LABELS[e.category].th,
      minutesToHours(e.minutes),
      e.startTime ?? '',
      e.endTime ?? '',
      e.description,
      SOURCE_LABEL[e.source],
    ]
    if (opts.privateNotes) r.push(e.privateNote ?? '')
    return r
  })
  return { header, rows }
}

/** Hours by project (rows) and category (columns), with totals. */
export function summaryTable(entries: TimeEntry[]): { header: string[]; rows: Cell[][] } {
  const cats = [...new Set(entries.map((e) => e.category))].sort() as TimeCategory[]
  const byProject = new Map<string, Map<string, number>>()
  for (const e of entries) {
    const p = e.projectName ?? 'ไม่ระบุโครงการ'
    const m = byProject.get(p) ?? new Map<string, number>()
    m.set(e.category, (m.get(e.category) ?? 0) + e.minutes)
    byProject.set(p, m)
  }
  const header = ['โครงการ', ...cats.map((c) => TIME_CATEGORY_LABELS[c].th), 'รวม (ชม.)']
  const rows: Cell[][] = [...byProject.entries()]
    .sort(([a], [b]) => a.localeCompare(b, 'th'))
    .map(([p, m]) => [p, ...cats.map((c) => minutesToHours(m.get(c) ?? 0)), minutesToHours([...m.values()].reduce((n, x) => n + x, 0))])
  const total = entries.reduce((n, e) => n + e.minutes, 0)
  rows.push(['รวม', ...cats.map((c) => minutesToHours(entries.filter((e) => e.category === c).reduce((n, e) => n + e.minutes, 0))), minutesToHours(total)])
  return { header, rows }
}

// ---- CSV ----

/**
 * A cell that a spreadsheet could run as a formula is kept as text with a leading `'`: one starting (after any
 * whitespace) with `=`, `+`, `-`, `@` or their full-width forms, or with a tab or CR.
 */
const FORMULA_START = /^[\s\u00a0\u3000]*[=+\-@\uff1d\uff0b\uff0d\uff20]|^[\t\r]/
function csvCell(v: Cell): string {
  if (v === null) return ''
  if (typeof v === 'number') return String(v)
  const s = FORMULA_START.test(v) ? `'${v}` : v
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function toCsv(t: { header: string[]; rows: Cell[][] }): string {
  return `﻿${[t.header, ...t.rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`
}

// ---- XLSX ----

// Characters XML 1.0 does not allow (control characters other than tab, LF, CR).
// eslint-disable-next-line no-control-regex
const INVALID_XML = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g
const xml = (s: string) => s.replace(INVALID_XML, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

function colName(i: number): string {
  let n = i + 1
  let s = ''
  while (n > 0) {
    const r = (n - 1) % 26
    s = String.fromCharCode(65 + r) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

function cellXml(v: Cell, ref: string, header: boolean): string {
  if (v === null || v === '') return header ? `<c r="${ref}" s="1"/>` : ''
  // Strings are inline (never formulas): a value that starts with "=" stays text.
  if (typeof v === 'number') return `<c r="${ref}" s="2"><v>${v}</v></c>`
  return `<c r="${ref}" t="inlineStr"${header ? ' s="1"' : ''}><is><t xml:space="preserve">${xml(v.slice(0, 32000))}</t></is></c>`
}

function sheetXml(s: Sheet): string {
  const rows = [s.header, ...s.rows]
    .map((r, i) => `<row r="${i + 1}">${r.map((v, j) => cellXml(v, `${colName(j)}${i + 1}`, i === 0)).join('')}</row>`)
    .join('')
  const cols = s.widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
    `<cols>${cols}</cols><sheetData>${rows}</sheetData></worksheet>`
  )
}

const STYLES =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<fonts count="2"><font><sz val="11"/><name val="IBM Plex Sans Thai"/><family val="2"/></font><font><b/><sz val="11"/><name val="IBM Plex Sans Thai"/><family val="2"/></font></fonts>' +
  '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE3ECF8"/><bgColor indexed="64"/></patternFill></fill></fills>' +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/><xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
  '</styleSheet>'

export function toXlsx(sheets: Sheet[]): Uint8Array {
  const ct =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>'
  const rels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'
  const workbook =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
    sheets.map((s, i) => `<sheet name="${xml(s.name.slice(0, 31))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') +
    '</sheets></workbook>'
  const wbRels =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') +
    `<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`
  const files: Record<string, Uint8Array> = {
    '[Content_Types].xml': strToU8(ct),
    '_rels/.rels': strToU8(rels),
    'xl/workbook.xml': strToU8(workbook),
    'xl/_rels/workbook.xml.rels': strToU8(wbRels),
    'xl/styles.xml': strToU8(STYLES),
  }
  sheets.forEach((s, i) => (files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(sheetXml(s))))
  return zipSync(files, { level: 6 })
}

/** The timesheet workbook: รายการ (rows) and สรุป (hours by project and category). */
export function timesheetXlsx(entries: TimeEntry[], opts: { privateNotes: boolean }): Uint8Array {
  const rows = entryTable(entries, opts)
  const sum = summaryTable(entries)
  return toXlsx([
    { name: 'รายการ', ...rows, widths: [12, 22, 24, 32, 24, 24, 18, 9, 8, 8, 48, 12, ...(opts.privateNotes ? [40] : [])] },
    { name: 'สรุป', ...sum, widths: [30, ...sum.header.slice(1).map(() => 14)] },
  ])
}
