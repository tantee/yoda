import { DefectReportCreate, redactLog, type ConsoleEntry, type DefectAttachmentDecl, type DefectBuild, type DefectCaptureInfo, type NetworkEntry } from '@yoda/shared'
import { strToU8, zipSync, type Zippable } from 'fflate'
import { detectBuild } from '../capture/build'
import { backendBuilds } from '../capture/logs'
import { stripQuery } from '../capture/metadata'
import type { Draft } from '../drafts/db'
import type { ReportFile, ReportForm } from '../report/build-report'
import { outgoingMedia, type PreparedImage } from '../report/outgoing'
import type { SavedFile, SavedReport } from './reports'

/**
 * The standalone report package (no Yoda): the saved report from a draft, and every export of it: report.md
 * (GitLab-flavoured markdown), report.json, a .zip with the files, a short Thai-first text for LINE, GitLab
 * new-issue links, and the Yoda defect it becomes when the extension is connected again. Pure functions: the pages
 * do the clipboard, downloads and network.
 */

export type Lang = 'th' | 'en'

/** Every log line passes the same redaction as logs shown to AI in Yoda (query values, cookies, session ids, tokens). */
export function redactConsole(entries: ConsoleEntry[]): ConsoleEntry[] {
  return entries.map((e) => ({ ...e, message: redactLog(e.message), ...(e.source ? { source: redactLog(e.source) } : {}) }))
}
export function redactNetwork(entries: NetworkEntry[]): NetworkEntry[] {
  return entries.map((e) => ({ ...e, url: redactLog(e.url) }))
}

/**
 * The page URL as it may leave the browser in any export or share (report.md, report.json, the GitLab links, LINE):
 * every query and fragment value masked, the names kept, like the logs. The saved report keeps it as the tester
 * chose; only Yoda (later sync) gets that form, as a connected report would.
 */
export const exportUrl = (url: string) => redactLog(url)

/** The include-query switch starts off in standalone mode (the URL is shared outside Yoda), on when connected. */
export const defaultIncludeQuery = (draft: Pick<Draft, 'profileId'>) => !!draft.profileId

const json = (v: unknown) => new Blob([JSON.stringify(v, null, 2)], { type: 'application/json' })
const fileId = () => crypto.randomUUID()

function cleanBuild(b: Partial<Omit<DefectBuild, 'source'>>): Partial<Omit<DefectBuild, 'source'>> {
  const out: Partial<Omit<DefectBuild, 'source'>> = {}
  for (const [k, v] of Object.entries(b)) if (typeof v === 'string' && v.trim()) (out as Record<string, string>)[k] = v.trim().slice(0, 200)
  return out
}

/**
 * The saved report from the editor's draft and form. `images` are the prepared screenshots by capture id (mosaic
 * burned in); the captures keep their order, captions and pages. A video or buffer part with mosaic regions not yet
 * applied stops the save (the same rule as sending). Logs are redacted here, once: the saved report never holds them
 * unredacted. Throws unless the tester confirmed the check.
 */
export function savedFromDraft(
  draft: Draft,
  form: ReportForm,
  ctx: { extensionVersion: string; images: Record<string, PreparedImage>; now: number; id?: string; idempotencyKey?: string },
): SavedReport {
  if (!form.confirmedNoPatientData) throw new Error('the privacy check is not confirmed')
  const production = draft.production === true
  const files: SavedFile[] = []
  const add = (role: SavedFile['role'], name: string, type: string, blob: Blob, extra: Partial<SavedFile> = {}) => files.push({ id: fileId(), role, name, type, blob, ...extra })
  for (const f of outgoingMedia(draft, ctx.images, { includeQuery: form.includeQuery })) {
    const c = f.capture!
    const compressedFrom = f.captureId ? ctx.images[f.captureId]?.compressedFrom : undefined
    add(f.role, f.name, f.type, f.blob, {
      capture: { index: c.index, caption: c.caption, ...(c.page ? { page: c.page } : {}), ...(c.capturedAt ? { at: Date.parse(c.capturedAt) } : {}), ...(c.segment ? { segment: c.segment } : {}) },
      ...(compressedFrom ? { compressedFrom } : {}),
    })
  }
  const consoleLog = redactConsole(draft.console)
  const networkLog = redactNetwork(draft.network)
  if (form.attach.console && consoleLog.length) add('console', 'console.json', 'application/json', json(consoleLog))
  if (form.attach.network && networkLog.length) add('network', 'network.json', 'application/json', json(networkLog))

  // Plain copies: the editor's draft is reactive, and IndexedDB cannot clone Vue's proxies.
  const plain = <T,>(v: T): T => (v === undefined || v === null ? v : (JSON.parse(JSON.stringify(v)) as T))
  const meta = plain(draft.metadata)
  const detected = draft.build !== undefined ? plain(draft.build) : meta ? detectBuild({ ...meta.buildSources, gitlab: null }) : null
  const edited = form.build && Object.values(form.build).some((v) => typeof v === 'string' && v.trim())
  const build: DefectBuild | null = edited ? { ...cleanBuild(form.build!), source: 'manual' } : detected
  const url = meta?.page.url ?? draft.tabUrl
  const keep = (u: string) => (form.includeQuery ? u : stripQuery(u))
  const client = { ...(meta?.client ?? { browser: 'Chrome', browserVersion: '', os: '', osVersion: '', viewport: { w: 0, h: 0, dpr: 1 }, zoom: 1, locale: navigator.language, timeZone: 'Asia/Bangkok' }), extensionVersion: ctx.extensionVersion }
  return {
    id: ctx.id ?? crypto.randomUUID(),
    capturedAt: draft.createdAt || ctx.now,
    savedAt: ctx.now,
    kind: form.kind,
    title: form.title.trim().slice(0, 200),
    severity: form.severity,
    description: form.description,
    steps: form.steps.map((s) => s.trim()).filter(Boolean),
    expected: form.expected,
    actual: form.actual,
    page: { url: keep(url), title: meta?.page.title ?? '', ...(meta?.page.route ? { route: meta.page.route } : {}) },
    client,
    build,
    backendBuilds: backendBuilds(networkLog),
    production,
    textMayContainPatientData: form.textMayContainPatientData,
    files,
    // The query goes from the stored source too when the tester left it out.
    source: { tabUrl: keep(draft.tabUrl), ...(meta ? { metadata: { ...meta, page: { ...meta.page, url: keep(meta.page.url) } } } : {}) },
    idempotencyKey: ctx.idempotencyKey ?? crypto.randomUUID(),
  }
}

// --- Words ---------------------------------------------------------------------------------------------------

const WORDS = {
  th: {
    sev: { blocker: 'หยุดงาน', critical: 'วิกฤต', major: 'มาก', minor: 'น้อย', trivial: 'เล็กน้อย' },
    kind: { defect: 'ข้อบกพร่อง', bug_fix_request: 'ขอแก้ไขบั๊ก' },
    summary: 'สรุป',
    severity: 'ความรุนแรง',
    type: 'ประเภท',
    captured: 'เวลาที่พบ',
    steps: 'ขั้นตอนทำซ้ำ',
    expected: 'ผลที่คาดหวัง',
    actual: 'ผลที่เกิดขึ้นจริง',
    description: 'รายละเอียดเพิ่มเติม',
    environment: 'สภาพแวดล้อม',
    page: 'หน้าเว็บ',
    pageTitle: 'ชื่อหน้า',
    browser: 'เบราว์เซอร์',
    os: 'ระบบปฏิบัติการ',
    screen: 'ขนาดหน้าจอ',
    extension: 'ส่วนขยาย',
    build: 'บิลด์',
    attachments: 'ไฟล์แนบ',
    captures: 'ภาพและวิดีโอ',
    capturePage: 'หน้า',
    compressed: 'บีบอัดจาก',
    part: 'ส่วนที่',
    entries: 'รายการ',
    redacted: 'ปิดบังข้อมูลลับแล้ว',
    production: '⚠️ หน้านี้เป็นระบบใช้งานจริง (production)',
    footer: 'รายงานจาก Yoda Tester (โหมดไม่เชื่อม Yoda) ข้อมูลทดสอบต้องเป็นข้อมูลสมมติ',
    dragFiles: 'ลากไฟล์แนบจาก .zip มาวางในช่องรายละเอียดของ issue',
    noSteps: '-',
    files: 'ไฟล์',
  },
  en: {
    sev: { blocker: 'Blocker', critical: 'Critical', major: 'Major', minor: 'Minor', trivial: 'Trivial' },
    kind: { defect: 'Defect', bug_fix_request: 'Bug-fix request' },
    summary: 'Summary',
    severity: 'Severity',
    type: 'Type',
    captured: 'Captured',
    steps: 'Steps to reproduce',
    expected: 'Expected result',
    actual: 'Actual result',
    description: 'More details',
    environment: 'Environment',
    page: 'Page',
    pageTitle: 'Page title',
    browser: 'Browser',
    os: 'OS',
    screen: 'Screen',
    extension: 'Extension',
    build: 'Build',
    attachments: 'Attachments',
    captures: 'Screenshots and videos',
    capturePage: 'Page',
    compressed: 'compressed from',
    part: 'part',
    entries: 'entries',
    redacted: 'secrets redacted',
    production: '⚠️ This page is a production site',
    footer: 'Reported with Yoda Tester (standalone mode). Test data must be mock data.',
    dragFiles: 'Drag the files from the .zip into the issue description',
    noSteps: '-',
    files: 'files',
  },
} as const

/** A date and time in the capture's time zone (Thai Buddhist-era dates in Thai). */
export function when(ms: number, lang: Lang, timeZone?: string): string {
  const tz = timeZone && /^[A-Za-z_]+(?:\/[A-Za-z_+-]+)*$/.test(timeZone) ? timeZone : undefined
  try {
    return new Intl.DateTimeFormat(lang === 'th' ? 'th-TH' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: tz }).format(new Date(ms))
  } catch {
    return new Date(ms).toISOString()
  }
}

const browserLine = (r: SavedReport) => [r.client.browser, r.client.browserVersion].filter(Boolean).join(' ')
const osLine = (r: SavedReport) => [r.client.os, r.client.osVersion].filter(Boolean).join(' ')
const screenLine = (r: SavedReport) => {
  const v = r.client.viewport
  if (!v.w || !v.h) return ''
  return `${v.w}×${v.h}${v.dpr && v.dpr !== 1 ? ` @${v.dpr}x` : ''}${r.client.zoom && r.client.zoom !== 1 ? ` · zoom ${Math.round(r.client.zoom * 100)}%` : ''}`
}
const buildLine = (r: SavedReport) => (r.build ? [r.build.repo, r.build.branch, r.build.env, r.build.commit].filter(Boolean).join(' · ') : '')

/**
 * Site-controlled text (the page URL and title, the build, the browser) as an inline code span: no link, image,
 * @mention, issue reference or HTML can come from it. The fence is longer than any backtick run inside.
 */
export function codeSpan(s: string): string {
  const t = s.replace(/\r?\n/g, ' ')
  if (!t.trim()) return ''
  const run = Math.max(0, ...(t.match(/`+/g) ?? []).map((m) => m.length))
  const fence = '`'.repeat(run + 1)
  const pad = t.startsWith('`') || t.endsWith('`') ? ' ' : ''
  return `${fence}${pad}${t}${pad}${fence}`
}
/** A table cell: a code span, its pipes escaped (GFM unescapes them inside the span). */
const cell = (s: string) => codeSpan(s).replace(/\|/g, '\\|')
/**
 * No line may start with "/": GitLab runs a line like "/close" or "/assign @x" as a quick action when an issue is
 * created. A backslash keeps the slash visible and the line inert.
 */
export const noQuickActions = (md: string) => md.replace(/^([ \t>]*)\//gm, '$1\\/')
const para = (s: string) => s.trim() || '-'

export type Included = (f: SavedFile) => boolean
const all: Included = () => true

const mb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`)
const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim()
const isMedia = (f: SavedFile) => f.role === 'screenshot' || f.role === 'screenshot_full' || f.role === 'video' || f.role === 'buffer'

/**
 * The screenshots and videos as captures, in the report's order: a buffer's parts together. Files saved before
 * 1.38 (no capture) follow in their saved order, one capture each.
 */
export function captureGroups(files: SavedFile[]): SavedFile[][] {
  const media = files.filter(isMedia)
  const keyed = media.filter((f) => f.capture).sort((a, b) => a.capture!.index - b.capture!.index || (a.capture!.segment ?? 0) - (b.capture!.segment ?? 0))
  const groups: SavedFile[][] = []
  for (const f of keyed) {
    const last = groups[groups.length - 1]
    if (last && last[0]!.capture!.index === f.capture!.index) last.push(f)
    else groups.push([f])
  }
  const legacy = media.filter((f) => !f.capture)
  // A buffer saved before 1.38: its parts are one capture.
  const oldBuffer = legacy.filter((f) => f.role === 'buffer')
  for (const f of legacy) if (f.role !== 'buffer') groups.push([f])
  if (oldBuffer.length) groups.push(oldBuffer)
  return groups
}

function fileLine(f: SavedFile, w: (typeof WORDS)[Lang], entries: number | null): string {
  const size = mb(f.blob.size)
  const extra = entries !== null ? ` · ${entries} ${w.entries}, ${w.redacted}` : ''
  return `${f.name} (${size}${extra})`
}

/**
 * The report as GitLab-flavoured markdown. `links` maps a file id to its markdown (GitLab upload markdown, or a
 * relative path in the zip); files without one are listed by name.
 */
export function reportMarkdown(r: SavedReport, lang: Lang, opts: { include?: Included; links?: Record<string, string>; heading?: boolean; entries?: Record<string, number> } = {}): string {
  const w = WORDS[lang]
  const include = opts.include ?? all
  const out: string[] = []
  if (opts.heading) out.push(`# ${r.title}`, '')
  if (r.production) out.push(`> ${w.production}`, '')
  out.push(`**${w.severity}:** ${w.sev[r.severity]} · **${w.type}:** ${w.kind[r.kind]} · **${w.captured}:** ${when(r.capturedAt, lang, r.client.timeZone)}`, '')
  out.push(`### ${w.steps}`, '')
  if (r.steps.length) r.steps.forEach((s, i) => out.push(`${i + 1}. ${s.replace(/\r?\n/g, ' ')}`))
  else out.push(w.noSteps)
  out.push('', `### ${w.expected}`, '', para(r.expected), '', `### ${w.actual}`, '', para(r.actual), '')
  if (r.description.trim()) out.push(`### ${w.description}`, '', r.description.trim(), '')
  out.push(`### ${w.environment}`, '', `| | |`, `|---|---|`)
  const rows: [string, string][] = [
    [w.page, exportUrl(r.page.url)],
    [w.pageTitle, r.page.title],
    [w.browser, browserLine(r)],
    [w.os, osLine(r)],
    [w.screen, screenLine(r)],
    [w.extension, `Yoda Tester ${r.client.extensionVersion}`],
    [w.build, buildLine(r)],
  ]
  for (const [k, v] of rows) if (v) out.push(`| ${k} | ${cell(v)} |`)
  const files = r.files.filter(include)
  // Screenshots and videos in the report's order, numbered, each with its caption and (another page) its page.
  const groups = captureGroups(files)
  if (groups.length) {
    out.push('', `### ${w.captures}`, '')
    groups.forEach((g, n) => {
      const c = g[0]!.capture
      const caption = c?.caption ? oneLine(c.caption) : ''
      const page = c?.page && c.page.url !== r.page.url ? c.page : null
      out.push(`${n + 1}. ${caption || `**${g[0]!.name}**`}`)
      for (const f of g) {
        const link = opts.links?.[f.id]
        const part = g.length > 1 && f.capture?.segment ? `${w.part} ${f.capture.segment}: ` : ''
        out.push(`   - ${part}${link ?? fileLine(f, w, null)}${f.compressedFrom ? ` (${w.compressed} PNG ${mb(f.compressedFrom)})` : ''}`)
      }
      const meta = [page ? `${w.capturePage}: ${codeSpan(exportUrl(page.url))}${page.title ? ` ${codeSpan(page.title)}` : ''}` : '', c?.at ? when(c.at, lang, r.client.timeZone) : ''].filter(Boolean)
      if (meta.length) out.push(`   - ${meta.join(' · ')}`)
    })
  }
  const others = files.filter((f) => !isMedia(f))
  if (others.length) {
    out.push('', `### ${w.attachments}`, '')
    for (const f of others) {
      const link = opts.links?.[f.id]
      const n = opts.entries?.[f.id] ?? null
      out.push(link ? `- ${link}` : `- ${fileLine(f, w, n)}`)
    }
  }
  out.push('', '---', `_${w.footer}_`)
  return noQuickActions(out.join('\n'))
}

/** report.json: the report without its blobs (each file named, typed and sized) and without the raw page metadata. */
export function reportJson(r: SavedReport, include: Included = all): string {
  const { files, source: _source, idempotencyKey: _key, ...rest } = r
  return JSON.stringify(
    {
      format: 'yoda-tester-report/1',
      ...rest,
      page: { ...r.page, url: exportUrl(r.page.url) },
      capturedAt: new Date(r.capturedAt).toISOString(),
      savedAt: new Date(r.savedAt).toISOString(),
      ...(r.sent ? { sent: { ...r.sent, at: new Date(r.sent.at).toISOString() } } : {}),
      files: files.filter(include).map((f) => ({
        name: `files/${f.name}`,
        role: f.role,
        type: f.type,
        sizeBytes: f.blob.size,
        ...(f.capture
          ? { capture: { index: f.capture.index, caption: f.capture.caption, ...(f.capture.page ? { page: { ...f.capture.page, url: exportUrl(f.capture.page.url) } } : {}), ...(f.capture.at ? { capturedAt: new Date(f.capture.at).toISOString() } : {}), ...(f.capture.segment ? { segment: f.capture.segment } : {}) } }
          : {}),
      })),
    },
    null,
    2,
  )
}

/** A file name for the zip: the date and a slug of the title. */
export function zipName(r: SavedReport): string {
  const d = new Date(r.capturedAt)
  const pad = (n: number) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
  const slug = r.title
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return `yoda-report-${stamp}${slug ? `-${slug}` : ''}.zip`
}

/** The number of entries in each log file (for the attachment lines). */
export async function logEntries(r: SavedReport): Promise<Record<string, number>> {
  const out: Record<string, number> = {}
  for (const f of r.files) {
    if (f.role !== 'console' && f.role !== 'network') continue
    try {
      const v = JSON.parse(await f.blob.text()) as unknown
      if (Array.isArray(v)) out[f.id] = v.length
    } catch {
      // not JSON: no count
    }
  }
  return out
}

/** The .zip: report.md, report.json and files/… (media stored, text compressed). */
export async function zipReport(r: SavedReport, lang: Lang, include: Included = all): Promise<Uint8Array> {
  const files = r.files.filter(include)
  const entries = await logEntries(r)
  const links: Record<string, string> = {}
  for (const f of files) links[f.id] = f.type.startsWith('image/') ? `![${f.name}](files/${encodeURIComponent(f.name)})` : `[${f.name}](files/${encodeURIComponent(f.name)})`
  const tree: Zippable = {
    'report.md': strToU8(reportMarkdown(r, lang, { include, links, heading: true, entries })),
    'report.json': strToU8(reportJson(r, include)),
  }
  const dir: Zippable = {}
  for (const f of files) {
    const data = new Uint8Array(await f.blob.arrayBuffer())
    dir[f.name] = f.type.startsWith('image/') || f.type.startsWith('video/') ? [data, { level: 0 }] : data
  }
  if (files.length) tree.files = dir
  return zipSync(tree, { level: 6 })
}

// --- LINE ----------------------------------------------------------------------------------------------------

/**
 * A short summary for a LINE chat, Thai first. LINE's share link carries text only (and LINE Notify is gone), so
 * the images go separately. Kept under `max` characters.
 */
export function lineText(r: SavedReport, lang: Lang, opts: { emoji?: boolean; include?: Included; max?: number } = {}): string {
  const w = WORDS[lang]
  const e = opts.emoji !== false
  const i = (s: string) => (e ? `${s} ` : '')
  const max = opts.max ?? 1000
  const attached = r.files.filter(opts.include ?? all).filter((f) => f.type.startsWith('image/') || f.type.startsWith('video/')).length
  const lines: string[] = []
  lines.push(`${i('🐞')}[${w.sev[r.severity]}] ${r.title}`)
  if (r.production) lines.push(w.production.replace('⚠️ ', e ? '⚠️ ' : ''))
  lines.push(`${i('🔗')}${exportUrl(r.page.url)}`)
  if (r.steps.length) {
    lines.push(`${i('📝')}${w.steps}:`)
    r.steps.slice(0, 8).forEach((s, n) => lines.push(`${n + 1}. ${s.replace(/\s+/g, ' ')}`))
  }
  if (r.expected.trim()) lines.push(`${i('✅')}${w.expected}: ${r.expected.trim().replace(/\s+/g, ' ')}`)
  if (r.actual.trim()) lines.push(`${i('❌')}${w.actual}: ${r.actual.trim().replace(/\s+/g, ' ')}`)
  const env = [browserLine(r), osLine(r), screenLine(r)].filter(Boolean).join(' · ')
  if (env) lines.push(`${i('💻')}${env}`)
  lines.push(`${i('🕒')}${when(r.capturedAt, lang, r.client.timeZone)}`)
  if (attached) lines.push(`${i('📎')}${lang === 'th' ? `แนบภาพ/วิดีโอ ${attached} ไฟล์แยก` : `${attached} image/video ${w.files} sent separately`}`)
  // The captions, in the files' order, so the chat can match each image to what it shows.
  const captioned = captureGroups(r.files.filter(opts.include ?? all)).map((g, n) => [n + 1, oneLine(g[0]!.capture?.caption ?? '')] as const).filter(([, c]) => c)
  for (const [n, c] of captioned.slice(0, 8)) lines.push(`${i('🖼')}${n}. ${c}`)
  const text = lines.join('\n')
  return [...text].length > max ? `${[...text].slice(0, max - 1).join('')}…` : text
}

/** LINE's share link (text only): opens LINE to pick a chat. */
export const lineShareUrl = (text: string) => `https://line.me/R/share?text=${encodeURIComponent(text)}`

// --- GitLab --------------------------------------------------------------------------------------------------

/**
 * A GitLab project from the URL the tester typed (https://gitlab.example.org/group/sub/project, maybe with
 * /-/issues…): its origin and path. Null when it is not an https (or localhost) project URL.
 */
export function parseGitlabProject(input: string): { origin: string; path: string; webUrl: string } | null {
  let u: URL
  try {
    u = new URL(input.trim())
  } catch {
    return null
  }
  const local = u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')
  if (u.protocol !== 'https:' && !local) return null
  if (u.username || u.password) return null
  const path = u.pathname.split('/-/')[0]!.replace(/\.git$/, '').replace(/^\/+|\/+$/g, '')
  if (!path || path.split('/').length < 2 || path.split('/').some((s) => !s || s === '.' || s === '..')) return null
  return { origin: u.origin, path, webUrl: `${u.origin}/${path}` }
}

/** GitLab keeps a new-issue link working up to about this length; the description is cut to fit. */
export const NEW_ISSUE_URL_MAX = 7500

/** GitLab's new-issue page with the title and description filled in (the tester drags the files in). */
export function gitlabNewIssueUrl(project: { webUrl: string }, title: string, description: string): string {
  const base = `${project.webUrl}/-/issues/new?issue%5Btitle%5D=${encodeURIComponent(title)}&issue%5Bdescription%5D=`
  let body = description
  let url = base + encodeURIComponent(body)
  // Cut by characters until the encoded link fits (Thai text encodes to 9 bytes a character).
  while (url.length > NEW_ISSUE_URL_MAX && body.length > 0) {
    body = body.slice(0, Math.floor(body.length * 0.9))
    url = base + encodeURIComponent(`${body}\n\n…`)
  }
  return url
}

// --- Yoda (later sync) ----------------------------------------------------------------------------------------

/**
 * The Yoda defect for a saved report, exactly as POST /extension/defects takes it. On a production site (known
 * now or when captured) video and buffer files stay behind: Yoda refuses them there.
 */
export function toDefect(r: SavedReport, projectId: string, opts: { production: boolean; include?: Included }): { report: DefectReportCreate; files: ReportFile[] } {
  const production = opts.production || r.production
  const files: (ReportFile & { role: DefectAttachmentDecl['role'] })[] = []
  // Captures renumbered over what goes (an unticked or production-held capture leaves no gap).
  const groups = captureGroups(r.files.filter(opts.include ?? all)).filter((g) => !(production && (g[0]!.role === 'video' || g[0]!.role === 'buffer')))
  groups.forEach((g, index) => {
    for (const f of g) {
      const c = f.capture
      const capture: DefectCaptureInfo | undefined = c
        ? { index, caption: c.caption, ...(c.page ? { page: c.page } : {}), ...(c.at ? { capturedAt: new Date(c.at).toISOString() } : {}), ...(c.segment ? { segment: c.segment } : {}) }
        : { index, caption: '' }
      files.push({ part: `file${files.length + 1}`, role: f.role, name: f.name, type: f.type, data: f.blob, capture })
    }
  })
  for (const f of r.files.filter(opts.include ?? all)) if (!isMedia(f)) files.push({ part: `file${files.length + 1}`, role: f.role, name: f.name, type: f.type, data: f.blob })
  const report = DefectReportCreate.parse({
    projectId,
    kind: r.kind,
    title: r.title,
    severity: r.severity,
    description: r.description,
    steps: r.steps,
    expected: r.expected,
    actual: r.actual,
    page: r.page,
    ...(r.build ? { build: r.build } : {}),
    backendBuilds: r.backendBuilds,
    client: r.client,
    capturedAt: new Date(r.capturedAt).toISOString(),
    attachments: files.map((f) => ({ part: f.part, role: f.role, name: f.name, type: f.type, sizeBytes: f.data.size, ...(f.capture ? { capture: f.capture } : {}) })),
    // Confirmed when the report was saved (the same check as sending).
    privacy: { confirmedNoPatientData: true, productionSite: production, textMayContainPatientData: r.textMayContainPatientData },
  })
  return { report, files: files.map(({ role: _role, ...f }) => f) }
}

/** The form the editor needs to reopen a saved report (to add mosaic to its images). */
export function formOf(r: SavedReport): Partial<ReportForm> {
  return {
    kind: r.kind,
    title: r.title,
    severity: r.severity,
    description: r.description,
    steps: r.steps.length ? [...r.steps] : ['', '', ''],
    expected: r.expected,
    actual: r.actual,
    includeQuery: true,
    textMayContainPatientData: r.textMayContainPatientData,
  }
}
