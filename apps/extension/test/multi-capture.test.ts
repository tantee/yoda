import 'fake-indexeddb/auto'
import { DEFECT_LIMITS } from '@yoda/shared'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getDraft, listDrafts, deleteDraft, newCapture, newDraft, putDraft } from '../src/drafts/db'
import { fitImages, type Encode } from '../src/editor/prepare'
import { reopenInEditor } from '../src/local/actions'
import { captureGroups, lineText, reportMarkdown, toDefect } from '../src/local/package'
import type { SavedFile, SavedReport } from '../src/local/reports'
import { captureFileName } from '../src/report/outgoing'
import { openDrafts, startReport } from '../src/sw/report-start'
import { installChrome } from './support/chrome'

/** 1.38: several screenshots and videos in one report. */

const png = (n = 7) => new Blob([new Uint8Array(n)], { type: 'image/png' })
const webm = () => new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1])], { type: 'video/webm' })
const MiB = 1024 * 1024
const EDITOR = (id: string) => `chrome-extension://hcnhkfonaflhcknbhcphbfgpdfmgmibm/src/editor/index.html?draft=${id}`

const tabs: Record<number, { url: string; title: string; windowId: number }> = {
  1: { url: 'https://uat.example.org/opd', title: 'OPD', windowId: 10 },
  2: { url: 'https://uat.example.org/ward?bed=3', title: 'Ward', windowId: 10 },
  3: { url: 'https://his.example.org/opd', title: 'HIS', windowId: 10 },
}
let editorTabs: { tabId: number; windowId: number; documentUrl: string }[] = []
const sent: unknown[] = []
const updated: number[] = []
const created: string[] = []

beforeEach(async () => {
  installChrome()
  for (const d of await listDrafts()) await deleteDraft(d.id)
  editorTabs = []
  sent.length = 0
  updated.length = 0
  created.length = 0
  const g = globalThis as unknown as { chrome: Record<string, Record<string, unknown>> }
  Object.assign(g.chrome.runtime!, {
    getContexts: async (f: { contextTypes: string[] }) => (f.contextTypes.includes('TAB') ? editorTabs.map((t) => ({ contextType: 'TAB', ...t })) : []),
    sendMessage: async (m: unknown) => void sent.push(m),
  })
  g.chrome.tabs = {
    get: async (id: number) => ({ id, ...tabs[id] }),
    captureVisibleTab: async () => 'data:image/png;base64,iVBORw0KGgo=',
    update: async (id: number) => (updated.push(id), { id, windowId: 10 }),
    create: async (o: { url: string }) => (created.push(o.url), {}),
  }
  g.chrome.windows = { update: async () => ({}) }
  g.chrome.scripting = { executeScript: async () => [] } as never
  // A reconnect-pending profile whose cached Yoda rules mark his.example.org production.
  await chrome.storage.local.set({
    profiles: [{ id: 'p1', name: 'Yoda', colour: '#000', url: 'https://yoda.example.org', isDefault: true, managed: false, sessionOnly: false, grantId: null, person: null, needsReconnect: true }],
    'mappings.p1': { at: Date.now(), ttlMs: 600_000, rules: [{ id: 'y1', pattern: 'https://his.example.org/*', profileId: 'p1', projectId: null, environment: 'production', production: true, source: 'yoda', order: 0 }] },
  })
})

async function openReport() {
  const r = await startReport({ tabId: 1, profileId: '', kind: 'screenshot' })
  editorTabs.push({ tabId: 50, windowId: 10, documentUrl: EDITOR(r.draftId) })
  return r.draftId
}

describe('adding to the open report', () => {
  it('a screenshot of another page joins the open draft with its own page and time; the editor hears of it and comes forward', async () => {
    const id = await openReport()
    expect(created).toEqual([EDITOR(id)])
    const r = await startReport({ tabId: 2, profileId: '', kind: 'region', draftId: id })
    expect(r).toMatchObject({ draftId: id, added: true })
    const d = (await getDraft(id))!
    expect(d.captures.map((c) => [c.kind, c.page.url, c.page.title, !!c.crop])).toEqual([
      ['screenshot', 'https://uat.example.org/opd', 'OPD', false],
      ['screenshot', 'https://uat.example.org/ward?bed=3', 'Ward', true],
    ])
    expect(sent).toContainEqual({ type: 'draft.changed', id, captureId: d.captures[1]!.id, notice: null })
    expect(updated).toEqual([50])
    // No second editor was opened.
    expect(created).toHaveLength(1)
  })

  it('a capture from a production page marks the report production; its video is dropped, a screenshot is kept', async () => {
    const id = await openReport()
    await startReport({ tabId: 3, profileId: '', kind: 'screenshot', draftId: id })
    const d = (await getDraft(id))!
    expect(d.production).toBe(true)
    expect(d.captures).toHaveLength(2)
    const v = await startReport({ tabId: 3, profileId: '', kind: 'video', video: webm(), draftId: id })
    expect(v).toMatchObject({ added: false, notice: 'video_dropped' })
    expect((await getDraft(id))!.captures).toHaveLength(2)
  })

  it('a full report refuses another screenshot; a finished recording starts its own report instead of being lost', async () => {
    const id = await openReport()
    const d = (await getDraft(id))!
    for (let i = 1; i < DEFECT_LIMITS.maxMediaFiles; i++) d.captures.push(newCapture('screenshot', { page: { url: '', title: '' }, blob: png() }))
    await putDraft(d)
    await expect(startReport({ tabId: 1, profileId: '', kind: 'screenshot', draftId: id })).rejects.toThrow('draft_full')
    const v = await startReport({ tabId: 1, profileId: '', kind: 'video', video: webm(), draftId: id })
    expect(v.draftId).not.toBe(id)
    expect((await getDraft(v.draftId))!.captures.map((c) => c.kind)).toEqual(['video'])
  })

  it('a report that is gone refuses a screenshot', async () => {
    await expect(startReport({ tabId: 1, profileId: '', kind: 'screenshot', draftId: 'nope' })).rejects.toThrow('draft_missing')
  })

  it('the popup lists only reports with an editor open, newest first, with their counts', async () => {
    const a = await openReport()
    const hidden = newDraft({ profileId: '', tabId: 1, tabUrl: 'https://uat.example.org/' })
    await putDraft(hidden)
    const list = await openDrafts()
    expect(list.map((d) => [d.id, d.captures, d.mediaFiles])).toEqual([[a, 1, 1]])
  })
})

describe('fitting images to the limits', () => {
  // A fake encoder: WebP is a quarter of the PNG at 0.9 and a tenth at 0.7; JPEG half.
  const encode: Encode = vi.fn(async (b, type, q) => new Blob([new Uint8Array(Math.round(b.size * (type === 'image/webp' ? (q >= 0.9 ? 0.25 : 0.1) : 0.5)))], { type }))
  const limits = { maxReportBytes: 50 * MiB, compressImageAbove: 2 * MiB, perRole: {} }

  it('re-encodes a large PNG to WebP and leaves small ones alone', async () => {
    const out = await fitImages({ big: png(4 * MiB), small: png(MiB) }, 0, limits, encode)
    expect(out.big).toMatchObject({ type: 'image/webp', compressedFrom: 4 * MiB })
    expect(out.big!.blob.size).toBe(MiB)
    expect(out.small).toMatchObject({ type: 'image/png' })
  })

  it('when the report is still too big, the other PNGs follow, then a lower quality', async () => {
    const out = await fitImages({ a: png(MiB), b: png(1.5 * MiB) }, 49.8 * MiB, limits, encode)
    expect(out.a!.type).toBe('image/webp')
    expect(out.b!.type).toBe('image/webp')
    expect(out.b!.blob.size).toBe(Math.round(1.5 * MiB * 0.1))
  })

  it('falls back to JPEG where the browser writes no WebP, and keeps the PNG when nothing is smaller', async () => {
    const noWebp: Encode = async (b, type) => (type === 'image/webp' ? png(b.size) : new Blob([new Uint8Array(b.size / 2)], { type }))
    expect((await fitImages({ a: png(3 * MiB) }, 0, limits, noWebp)).a!.type).toBe('image/jpeg')
    const bigger: Encode = async (b, type) => new Blob([new Uint8Array(b.size * 2)], { type })
    expect((await fitImages({ a: png(3 * MiB) }, 0, limits, bigger)).a!.type).toBe('image/png')
  })
})

describe('several captures in a saved report', () => {
  const file = (o: Partial<SavedFile> & Pick<SavedFile, 'role' | 'name'>): SavedFile => ({ id: o.name, type: o.role === 'video' || o.role === 'buffer' ? 'video/webm' : 'image/png', blob: o.role === 'video' || o.role === 'buffer' ? webm() : png(), ...o })
  const report = (files: SavedFile[]): SavedReport => ({
    id: 'r1',
    capturedAt: Date.UTC(2026, 11, 3, 3, 0),
    savedAt: Date.UTC(2026, 11, 3, 4, 0),
    kind: 'defect',
    title: 'ปุ่มบันทึกหาย',
    severity: 'major',
    description: '',
    steps: [],
    expected: '',
    actual: '',
    page: { url: 'https://uat.example.org/opd', title: 'OPD' },
    client: { browser: 'Chrome', browserVersion: '131', os: 'Windows', osVersion: '11', viewport: { w: 1280, h: 720, dpr: 1 }, zoom: 1, locale: 'th-TH', timeZone: 'Asia/Bangkok', extensionVersion: '1.38.0' },
    build: null,
    backendBuilds: [],
    production: false,
    textMayContainPatientData: false,
    files,
    source: { tabUrl: 'https://uat.example.org/opd' },
    idempotencyKey: '00000000-0000-4000-8000-0000000000aa',
  })
  const files = [
    file({ role: 'buffer', name: '02-buffer-2.webm', capture: { index: 1, caption: '', segment: 2 } }),
    file({ role: 'screenshot', name: '01-screenshot.png', capture: { index: 0, caption: 'ปุ่มหาย', at: Date.UTC(2026, 11, 3, 3, 0) } }),
    file({ role: 'buffer', name: '02-buffer-1.webm', capture: { index: 1, caption: '', segment: 1 } }),
    file({ role: 'video', name: '03-video.webm', capture: { index: 2, caption: 'กดแล้วค้าง', page: { url: 'https://uat.example.org/ward?bed=3', title: 'Ward' } } }),
    file({ role: 'console', name: 'console.json', type: 'application/json', blob: new Blob(['[]']) }),
  ]

  it('groups the files into captures in order, a buffer\'s parts together; old files without a place follow', () => {
    expect(captureGroups(files).map((g) => g.map((f) => f.name))).toEqual([['01-screenshot.png'], ['02-buffer-1.webm', '02-buffer-2.webm'], ['03-video.webm']])
    expect(captureGroups([file({ role: 'buffer', name: 'buffer-1.webm' }), file({ role: 'screenshot', name: 'screenshot.png' }), file({ role: 'buffer', name: 'buffer-2.webm' })]).map((g) => g.length)).toEqual([1, 2])
  })

  it('report.md numbers the captures with their captions, parts and other pages (masked), logs apart', () => {
    const md = reportMarkdown(report(files), 'th')
    expect(md).toContain('### ภาพและวิดีโอ\n\n1. ปุ่มหาย\n   - 01-screenshot.png')
    expect(md).toContain('2. **02-buffer-1.webm**\n   - ส่วนที่ 1: 02-buffer-1.webm')
    expect(md).toContain('3. กดแล้วค้าง\n   - 03-video.webm')
    expect(md).toContain('หน้า: `https://uat.example.org/ward?bed=[redacted]` `Ward`')
    expect(md).toContain('### ไฟล์แนบ\n\n- console.json')
  })

  it('the LINE text lists the captions by number', () => {
    const text = lineText(report(files), 'th')
    expect(text).toContain('🖼 1. ปุ่มหาย')
    expect(text).toContain('🖼 3. กดแล้วค้าง')
  })

  it('sent to Yoda later: each capture keeps its place, renumbered over what goes', () => {
    const { report: r } = toDefect(report(files), '00000000-0000-4000-8000-000000000001', { production: false, include: (f) => f.role !== 'buffer' })
    expect(r.attachments.map((a) => [a.name, a.capture?.index, a.capture?.caption])).toEqual([
      ['01-screenshot.png', 0, 'ปุ่มหาย'],
      ['03-video.webm', 1, 'กดแล้วค้าง'],
      ['console.json', undefined, undefined],
    ])
    expect(r.attachments[0]!.capture!.capturedAt).toBe('2026-12-03T03:00:00.000Z')
  })

  it('reopened in the editor, every capture comes back in order with its caption and page', async () => {
    const id = await reopenInEditor(report(files))
    const d = (await getDraft(id))!
    expect(d.captures.map((c) => [c.kind, c.caption, c.page.title, c.segments?.length ?? 0])).toEqual([
      ['screenshot', 'ปุ่มหาย', 'OPD', 0],
      ['buffer', '', 'OPD', 2],
      ['video', 'กดแล้วค้าง', 'Ward', 0],
    ])
  })

  it('names each file by its place and kind', () => {
    expect(captureFileName(0, 'screenshot', 'image/png')).toBe('01-screenshot.png')
    expect(captureFileName(11, 'screenshot_full', 'image/webp')).toBe('12-screenshot-full.webp')
    expect(captureFileName(2, 'buffer', 'video/webm', 2)).toBe('03-buffer-2.webm')
    expect(captureFileName(3, 'screenshot', 'image/jpeg')).toBe('04-screenshot.jpg')
  })
})
