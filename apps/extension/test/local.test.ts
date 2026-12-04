import 'fake-indexeddb/auto'
import { strFromU8, unzipSync } from 'fflate'
import { beforeEach, describe, expect, it } from 'vitest'
import { reactive } from 'vue'
import type { Draft, DraftCapture } from '../src/drafts/db'
import { createGitlabIssue } from '../src/local/gitlab'
import {
  codeSpan,
  defaultIncludeQuery,
  gitlabNewIssueUrl,
  lineShareUrl,
  lineText,
  NEW_ISSUE_URL_MAX,
  parseGitlabProject,
  reportJson,
  reportMarkdown,
  savedFromDraft,
  toDefect,
  zipName,
  zipReport,
} from '../src/local/package'
import { deleteAllDrafts, getDraft, putDraft } from '../src/drafts/db'
import { sendMany, type Mapping } from '../src/local/actions'
import { deleteAllReports, getReport, listReports, markSent, nearlyFull, putReport, type SavedReport } from '../src/local/reports'
import { postDefect, type SendDeps } from '../src/report/send'
import type { ReportForm } from '../src/report/build-report'

const png = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])], { type: 'image/png' })
const webm = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0])], { type: 'video/webm' })
const PAGE = { url: 'https://uat.example.org/opd?visit=12#/q', title: 'OPD | นัดหมาย' }
const AT = Date.UTC(2026, 11, 3, 3, 0)
const shot = (o: Partial<DraftCapture> = {}): DraftCapture => ({ id: 'c-shot', kind: 'screenshot', at: AT, page: PAGE, caption: '', include: true, blob: png, ...o })
const clip = (o: Partial<DraftCapture> = {}): DraftCapture => ({ id: 'c-video', kind: 'video', at: AT, page: PAGE, caption: '', include: true, blob: webm, regions: [], edit: null, ...o })
const draft = (o: Partial<Draft> = {}): Draft => ({
  id: 'd1',
  createdAt: Date.UTC(2026, 11, 3, 3, 0),
  profileId: '',
  tabId: 1,
  tabUrl: 'https://uat.example.org/opd?visit=12#/q',
  metadata: {
    page: { url: 'https://uat.example.org/opd?visit=12#/q', title: 'OPD | นัดหมาย', route: '/opd' },
    buildSources: { meta: 'repo=demo/app;commit=abc1234', wellKnown: null, headers: [] },
    client: { browser: 'Chrome', browserVersion: '131', os: 'Windows', osVersion: '11', viewport: { w: 1280, h: 720, dpr: 2 }, zoom: 1, locale: 'th-TH', timeZone: 'Asia/Bangkok' },
  },
  console: [
    { t: 1, level: 'error', message: 'GET https://api.example.org/p?hn=123456&token=abc failed', source: 'https://uat.example.org/app.js?v=1:10:2' },
    { t: 2, level: 'log', message: 'Cookie: JSESSIONID=XYZ; theme=dark' },
  ],
  network: [{ t: 3, method: 'GET', url: 'https://api.example.org/x?sid=s9&q=hello', status: 500, durationMs: 3, failed: true, kind: 'fetch', yodaBuild: 'repo=his/api;commit=e4f5' }],
  captures: [shot(), clip()],
  idempotencyKey: '00000000-0000-4000-8000-0000000000aa',
  ...o,
})
const form = (o: Partial<ReportForm> = {}): ReportForm => ({
  projectId: '',
  kind: 'defect',
  title: 'ปุ่มบันทึกไม่ทำงาน',
  severity: 'major',
  description: 'กดแล้วไม่มีอะไรเกิดขึ้น',
  steps: ['เปิดหน้า OPD', '', 'กดบันทึก'],
  expected: 'บันทึกสำเร็จ',
  actual: 'Error 500',
  includeQuery: true,
  attach: { console: true, network: true },
  confirmedNoPatientData: true,
  textMayContainPatientData: false,
  build: null,
  ...o,
})
const ctx = { extensionVersion: '1.32.0', images: { 'c-shot': { blob: png, type: 'image/png' as const } }, now: Date.UTC(2026, 11, 3, 4, 0) }
const saved = (d: Partial<Draft> = {}, f: Partial<ReportForm> = {}) => savedFromDraft(draft(d), form(f), ctx)
const text = async (r: SavedReport, role: string) => r.files.find((f) => f.role === role)!.blob.text()

describe('savedFromDraft (the report kept in the browser)', () => {
  it('needs the mock-data check, like sending', () => {
    expect(() => saved({}, { confirmedNoPatientData: false })).toThrow(/privacy/)
  })

  it('keeps the page, time, browser, OS, screen size and extension version, and the steps without blanks', () => {
    const r = saved()
    expect(r.page).toEqual({ url: 'https://uat.example.org/opd?visit=12#/q', title: 'OPD | นัดหมาย', route: '/opd' })
    expect(r.client).toMatchObject({ browser: 'Chrome', os: 'Windows', viewport: { w: 1280, h: 720, dpr: 2 }, extensionVersion: '1.32.0' })
    expect(r.steps).toEqual(['เปิดหน้า OPD', 'กดบันทึก'])
    expect(r.capturedAt).toBe(Date.UTC(2026, 11, 3, 3, 0))
    expect(r.build).toMatchObject({ repo: 'demo/app', commit: 'abc1234' })
    expect(r.files.map((f) => f.name)).toEqual(['01-screenshot.png', '02-video.webm', 'console.json', 'network.json'])
    expect(r.files[0]!.capture).toEqual({ index: 0, caption: '', page: { url: PAGE.url, title: PAGE.title }, at: AT })
  })

  it('redacts the logs once, as for AI: query values, cookies, session ids, tokens and HN', async () => {
    const r = saved()
    const c = await text(r, 'console')
    const n = await text(r, 'network')
    for (const leaked of ['123456', 'abc', 'XYZ', 'dark', 's9', 'hello']) expect(c + n).not.toContain(`=${leaked}`)
    expect(c).toContain('hn=[redacted]')
    expect(n).toContain('sid=[redacted]')
    // The backend build still comes from the network log.
    expect(r.backendBuilds).toEqual([expect.objectContaining({ origin: 'https://api.example.org' })])
  })

  it('the editor\'s reactive draft gives a report IndexedDB can store (no Vue proxies inside)', async () => {
    const r = savedFromDraft(reactive(draft()) as Draft, form(), ctx)
    expect(() => structuredClone({ ...r, files: [] })).not.toThrow()
    await putReport(r)
    expect((await getReport(r.id))?.source.metadata?.client.viewport).toEqual({ w: 1280, h: 720, dpr: 2 })
  })

  it('drops the query from the page when the tester turned it off', () => {
    expect(saved({}, { includeQuery: false }).page.url).toBe('https://uat.example.org/opd#/q')
  })

  it('refuses a video with mosaic regions not yet applied, and keeps no video from production', () => {
    expect(() => saved({ captures: [shot(), clip({ regions: [{ id: 'r', rect: { x: 0, y: 0, w: 1, h: 1 }, from: 0, to: 1 } as never] })] })).toThrow('mosaic_not_applied')
    const p = saved({ production: true })
    expect(p.production).toBe(true)
    expect(p.files.some((f) => f.role === 'video')).toBe(false)
  })

  it('leaves out what the tester unticked', () => {
    const r = saved({ captures: [shot(), clip({ include: false })] }, { attach: { console: false, network: true } })
    expect(r.files.map((f) => f.role)).toEqual(['screenshot', 'network'])
  })
})

describe('the exports', () => {
  it('report.md is GitLab markdown with the sections, the environment table and the files', () => {
    const r = saved()
    const md = reportMarkdown(r, 'th', { heading: true })
    expect(md).toMatch(/^# ปุ่มบันทึกไม่ทำงาน/)
    expect(md).toContain('**ความรุนแรง:** มาก')
    expect(md).toContain('### ขั้นตอนทำซ้ำ\n\n1. เปิดหน้า OPD\n2. กดบันทึก')
    expect(md).toContain('### ผลที่คาดหวัง\n\nบันทึกสำเร็จ')
    expect(md).toContain('### ผลที่เกิดขึ้นจริง\n\nError 500')
    // A pipe in a table cell is escaped.
    // Site text goes in code spans; a pipe in a table cell is escaped.
    expect(md).toContain('| ชื่อหน้า | `OPD \\| นัดหมาย` |')
    expect(md).toContain('| ขนาดหน้าจอ | `1280×720 @2x` |')
    expect(md).toContain('| ส่วนขยาย | `Yoda Tester 1.32.0` |')
    expect(md).toContain('### ภาพและวิดีโอ\n\n1. **01-screenshot.png**\n   - 01-screenshot.png')
    expect(md).toContain('2. **02-video.webm**')
    expect(md).toContain('### ไฟล์แนบ\n\n- console.json')
    expect(md).toContain('ข้อมูลทดสอบต้องเป็นข้อมูลสมมติ')
    expect(reportMarkdown(r, 'en')).toContain('### Steps to reproduce')
  })

  it('the markdown warns on a production page and lists only the included files', () => {
    const r = saved({ production: true })
    const md = reportMarkdown(r, 'en', { include: (f) => f.role !== 'console' })
    expect(md).toContain('production site')
    expect(md).not.toContain('console.json')
  })

  it('the zip holds report.md, report.json and the files; report.json has no blobs, page metadata or key', async () => {
    const r = saved()
    const files = unzipSync(await zipReport(r, 'th', (f) => f.role !== 'video'))
    expect(Object.keys(files).filter((k) => !k.endsWith('/')).sort()).toEqual(['files/01-screenshot.png', 'files/console.json', 'files/network.json', 'report.json', 'report.md'])
    expect(strFromU8(files['report.md']!)).toContain('![01-screenshot.png](files/01-screenshot.png)')
    const json = JSON.parse(strFromU8(files['report.json']!)) as Record<string, unknown>
    expect(json).toMatchObject({ format: 'yoda-tester-report/1', title: 'ปุ่มบันทึกไม่ทำงาน', severity: 'major' })
    expect(json.source).toBeUndefined()
    expect(json.idempotencyKey).toBeUndefined()
    expect(JSON.stringify(json)).not.toContain('visit=12&')
    expect(reportJson(r)).toContain('"files/02-video.webm"')
    expect(Array.from(files['files/01-screenshot.png']!)).toEqual([0x89, 0x50, 0x4e, 0x47, 1, 2, 3])
    expect(zipName(r)).toMatch(/^yoda-report-\d{8}-\d{4}-ปุ่มบันทึกไม่ทำงาน\.zip$/)
  })

  it('the LINE text is short and Thai first, with or without emoji; the share link carries text only', () => {
    const r = saved()
    const th = lineText(r, 'th')
    expect(th.split('\n')[0]).toBe('🐞 [มาก] ปุ่มบันทึกไม่ทำงาน')
    expect(th).toContain('1. เปิดหน้า OPD')
    expect(th).toContain('แนบภาพ/วิดีโอ 2 ไฟล์แยก')
    expect(lineText(r, 'th', { emoji: false })).not.toMatch(/🐞|🔗/)
    expect([...lineText({ ...r, actual: 'x'.repeat(5000) }, 'th')].length).toBeLessThanOrEqual(1000)
    expect(lineShareUrl('ก b')).toBe('https://line.me/R/share?text=%E0%B8%81%20b')
  })

  it('a GitLab project URL is parsed from what the tester typed; anything else is refused', () => {
    expect(parseGitlabProject('https://gitlab.example.org/group/sub/app/-/issues')).toEqual({ origin: 'https://gitlab.example.org', path: 'group/sub/app', webUrl: 'https://gitlab.example.org/group/sub/app' })
    expect(parseGitlabProject('https://gitlab.example.org/group/app.git')?.path).toBe('group/app')
    for (const bad of ['', 'gitlab', 'http://gitlab.example.org/g/a', 'https://gitlab.example.org/onlygroup', 'https://u:p@gitlab.example.org/g/a', 'javascript:alert(1)']) expect(parseGitlabProject(bad), bad).toBeNull()
    expect(parseGitlabProject('http://localhost:8080/g/a')?.origin).toBe('http://localhost:8080')
  })

  it('the new-issue link prefills title and description and stays short enough for GitLab', () => {
    const p = parseGitlabProject('https://gitlab.example.org/g/a')!
    const url = gitlabNewIssueUrl(p, 'หัวข้อ', 'body')
    expect(url.startsWith('https://gitlab.example.org/g/a/-/issues/new?issue%5Btitle%5D=')).toBe(true)
    const u = new URL(url)
    expect(u.searchParams.get('issue[title]')).toBe('หัวข้อ')
    expect(u.searchParams.get('issue[description]')).toBe('body')
    expect(gitlabNewIssueUrl(p, 't', 'ก'.repeat(5000)).length).toBeLessThanOrEqual(NEW_ISSUE_URL_MAX)
  })

  it('creates the GitLab issue with the token: uploads first, then the issue with their markdown', async () => {
    const r = saved()
    const calls: { url: string; init: RequestInit }[] = []
    const res = await createGitlabIssue(
      { origin: 'https://gitlab.example.org', path: 'g/a' },
      'glpat-test',
      { title: r.title, description: (links) => reportMarkdown(r, 'en', { links }) },
      r.files.slice(0, 1),
      {
        fetch: async (url, init) => {
          calls.push({ url: String(url), init: init! })
          if (String(url).endsWith('/uploads')) return new Response(JSON.stringify({ markdown: '![01-screenshot.png](/uploads/abc/01-screenshot.png)' }), { status: 201 })
          return new Response(JSON.stringify({ web_url: 'https://gitlab.example.org/g/a/-/issues/7', iid: 7 }), { status: 201 })
        },
      },
    )
    expect(res).toEqual({ ok: true, url: 'https://gitlab.example.org/g/a/-/issues/7', iid: 7 })
    expect(calls.map((c) => c.url)).toEqual(['https://gitlab.example.org/api/v4/projects/g%2Fa/uploads', 'https://gitlab.example.org/api/v4/projects/g%2Fa/issues'])
    expect(new Headers(calls[0]!.init.headers).get('private-token')).toBe('glpat-test')
    expect(JSON.parse(String(calls[1]!.init.body)).description).toContain('   - ![01-screenshot.png](/uploads/abc/01-screenshot.png)')
  })

  it('a refused token is reported, not thrown', async () => {
    const r = saved()
    const res = await createGitlabIssue({ origin: 'https://g.example.org', path: 'g/a' }, 'x', { title: 't', description: () => '' }, r.files, { fetch: async () => new Response('{}', { status: 401 }) })
    expect(res).toEqual({ ok: false, error: 'unauthorized', status: 401 })
  })
})

describe('later sync to Yoda', () => {
  const project = '00000000-0000-4000-8000-000000000001'

  it('a saved report becomes the defect Yoda takes, with its files declared', () => {
    const { report, files } = toDefect(saved(), project, { production: false })
    expect(report).toMatchObject({ projectId: project, title: 'ปุ่มบันทึกไม่ทำงาน', privacy: { confirmedNoPatientData: true, productionSite: false } })
    expect(report.attachments.map((a) => a.role)).toEqual(['screenshot', 'video', 'console', 'network'])
    expect(report.attachments.map((a) => a.capture?.index)).toEqual([0, 1, undefined, undefined])
    expect(files.map((f) => f.part)).toEqual(['file1', 'file2', 'file3', 'file4'])
  })

  it('a page Yoda now marks production sends no video, and unticked files stay behind', () => {
    const { report } = toDefect(saved(), project, { production: true, include: (f) => f.role !== 'network' })
    expect(report.privacy.productionSite).toBe(true)
    expect(report.attachments.map((a) => a.role)).toEqual(['screenshot', 'console'])
  })

  it('posts with the saved report\'s Idempotency-Key on every attempt', async () => {
    const r = saved()
    const keys: (string | null)[] = []
    const created = { workItemId: '00000000-0000-4000-8000-0000000000bb', url: 'https://yoda.example.org/w/x', title: 't', stepKey: 'triage', state: 'active', aiAllowed: true, attachments: [] }
    const responses = [new Response('{}', { status: 503 }), new Response(JSON.stringify(created), { status: 201 })]
    const deps: SendDeps = {
      token: async () => ({ ok: true, token: 't', origin: 'https://yoda.example.org' }),
      fetch: async (_u, init) => {
        keys.push(new Headers(init!.headers).get('idempotency-key'))
        return responses.shift()!
      },
      sleep: async () => {},
    }
    const { report, files } = toDefect(r, project, { production: false })
    expect((await postDefect(r.idempotencyKey, report, files, deps)).ok).toBe(true)
    expect(keys).toEqual([r.idempotencyKey, r.idempotencyKey])
  })
})

describe('the saved reports store', () => {
  beforeEach(deleteAllReports)

  it('keeps reports newest first, marks one sent, and deletes all', async () => {
    const a = { ...saved(), id: 'a', savedAt: 1 }
    const b = { ...saved(), id: 'b', savedAt: 2 }
    await putReport(a)
    await putReport(b)
    expect((await listReports()).map((r) => r.id)).toEqual(['b', 'a'])
    await markSent('a', { at: 3, url: 'https://yoda.example.org/w/1', title: 't', profileId: 'p1' })
    expect((await getReport('a'))?.sent?.url).toBe('https://yoda.example.org/w/1')
    await deleteAllReports()
    expect(await listReports()).toEqual([])
  })

  it('warns when storage is over 80 % used', () => {
    expect(nearlyFull({ usage: 81, quota: 100 })).toBe(true)
    expect(nearlyFull({ usage: 10, quota: 100 })).toBe(false)
    expect(nearlyFull(null)).toBe(false)
  })
})

describe('security review fixes', () => {
  const project = '00000000-0000-4000-8000-000000000001'

  it('every export and share masks the page URL\'s query values', () => {
    const r = saved()
    expect(r.page.url).toContain('visit=12')
    const md = reportMarkdown(r, 'en')
    expect(md).toContain('visit=[redacted]')
    expect(md).not.toContain('visit=12')
    expect(JSON.parse(reportJson(r)).page.url).toBe('https://uat.example.org/opd?visit=[redacted]#/q')
    expect(lineText(r, 'th')).not.toContain('visit=12')
    const p = parseGitlabProject('https://gitlab.example.org/g/a')!
    expect(decodeURIComponent(gitlabNewIssueUrl(p, r.title, md))).not.toContain('visit=12')
  })

  it('the query switch starts off in standalone mode and on when connected', () => {
    expect(defaultIncludeQuery({ profileId: '' })).toBe(false)
    expect(defaultIncludeQuery({ profileId: 'p1' })).toBe(true)
  })

  it('without the query, the stored source (tab URL and page metadata) has none either', () => {
    const r = saved({}, { includeQuery: false })
    expect(r.source.tabUrl).toBe('https://uat.example.org/opd#/q')
    expect(r.source.metadata?.page.url).toBe('https://uat.example.org/opd#/q')
    expect(JSON.stringify(r.source)).not.toContain('visit=12')
  })

  it('site-controlled text cannot become a link, image, mention or HTML in the markdown', () => {
    const title = 'x [click](javascript:alert(1)) ![i](https://evil.example/p.png) @all <img src=x onerror=1> ``tick`` | #12'
    const md = reportMarkdown(saved({ metadata: { ...draft().metadata!, page: { url: 'https://uat.example.org/opd', title } } }), 'en')
    const row = md.split('\n').find((l) => l.startsWith('| Page title |'))!
    // One code span holding the whole title (its pipe escaped for the table).
    expect(row).toBe(`| Page title | ${codeSpan(title).replace(/\|/g, '\\|')} |`)
    expect(codeSpan('a ``b`` c')).toBe('```a ``b`` c```')
    expect(codeSpan('`x')).toBe('`` `x ``')
  })

  it('no line can run a GitLab quick action, from the tester\'s text or the page', () => {
    const md = reportMarkdown(saved({}, { expected: '/close', actual: 'ok\n  /assign @me', description: '/label ~x' }), 'en')
    for (const line of md.split('\n')) expect(line).not.toMatch(/^\s*\//)
    expect(md).toContain('\\/close')
    expect(md).toContain('  \\/assign @me')
  })

  it('bulk send: each report to its own page\'s Yoda and project, with its own ticks; unmapped ones skipped', async () => {
    const a = { ...saved(), id: 'a', title: 'A', page: { url: 'https://a.example.org/', title: '' } }
    const b = { ...saved(), id: 'b', title: 'B', page: { url: 'https://b.example.org/', title: '' } }
    const c = { ...saved(), id: 'c', title: 'C', page: { url: 'https://c.example.org/', title: '' } }
    const d = { ...saved(), id: 'd', title: 'D', page: { url: 'https://d.example.org/', title: '' } }
    const maps: Record<string, Mapping> = {
      'https://a.example.org/': { profileId: 'p1', projectId: project, production: false },
      'https://b.example.org/': { profileId: 'p2', projectId: 'q2', production: false },
      'https://c.example.org/': { profileId: null, projectId: null, production: false },
      // Mapped to a Yoda that is not connected (reconnect pending): skipped, never sent elsewhere.
      'https://d.example.org/': { profileId: 'gone', projectId: 'q3', production: false },
    }
    const calls: { id: string; target: unknown; files: string[] }[] = []
    const excluded = new Set([a.files.find((f) => f.role === 'network')!.id])
    const include = (f: { id: string }) => !excluded.has(f.id)
    const res = await sendMany([a, b, c, d], {
      connected: ['p1', 'p2'],
      include,
      map: async (url) => maps[url]!,
      send: (async (r: SavedReport, target: unknown, o: { include?: (f: never) => boolean }) => {
        calls.push({ id: r.id, target, files: r.files.filter((f) => o.include!(f as never)).map((f) => f.name) })
        return { ok: true, created: {} } as never
      }) as never,
    })
    expect(res).toEqual({ sent: ['A', 'B'], failed: [], skipped: ['C', 'D'] })
    expect(calls.map((c) => [c.id, c.target])).toEqual([
      ['a', { profileId: 'p1', projectId: project }],
      ['b', { profileId: 'p2', projectId: 'q2' }],
    ])
    expect(calls[0]!.files).not.toContain('network.json')
    expect(calls[1]!.files).toContain('network.json')
  })

  it('delete all removes unsaved drafts too', async () => {
    await putDraft(draft({ id: 'left-behind' }))
    await deleteAllDrafts()
    expect(await getDraft('left-behind')).toBeNull()
  })
})
