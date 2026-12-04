import { CAPTURE_CAPS, DEFECT_LIMITS } from '@yoda/shared'
import { captureFullPage, captureVisible } from '../capture/screenshot'
import type { PageMetadata } from '../capture/metadata'
import { captureFiles, getDraft, listDrafts, newCapture, newDraft, purgeOldDrafts, putDraft, updateDraft, type Draft, type DraftCapture } from '../drafts/db'
import { entries } from './capture-session'
import { readPolicy } from './policy'
import { productionVerdict, standaloneVideoOk, testingItems } from './rules'

/** Reads the page's metadata in its ISOLATED world (the reader is injected first when capture is not armed). */
export async function pageMetadata(tabId: number): Promise<PageMetadata | null> {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, world: 'ISOLATED', files: ['injected/isolated.js'] })
    const [r] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'ISOLATED',
      func: async () => {
        const collect = (window as unknown as { __yodaCollect?: () => Promise<unknown> }).__yodaCollect
        return collect ? await collect() : null
      },
    })
    return (r?.result as PageMetadata | null) ?? null
  } catch {
    return null
  }
}

export type StartKind = 'screenshot' | 'region' | 'fullPage' | 'textOnly' | 'video' | 'buffer'

export type StartReport = {
  tabId: number
  /** '' in standalone mode (no Yoda): the editor saves the report in the browser. */
  profileId: string
  kind: StartKind
  projectId?: string
  attach?: { console: boolean; network: boolean }
  video?: Blob
  /** For the replay buffer: its segments, oldest first. */
  buffer?: Blob[]
  /** For a clip or the buffer: the page it started on (the tab may be closed or its URL unreadable by now). */
  url?: string
  /** For a clip: the tab went to a page not known to be safe while recording. */
  tainted?: boolean
  /** 'unreadable': that page's address could not be read (a site the extension is not allowed on). */
  taintedBy?: 'unsafe' | 'unreadable'
  /** 1.38: add the capture to this open draft instead of starting a new report. */
  draftId?: string
}

export type StartResult = { draftId: string; truncated?: boolean; fallback?: boolean; added?: boolean; notice?: Draft['notice'] }

/** The capture itself: the screenshot (visible, region or full page), the clip or the buffer, or none (text only). */
async function takeCapture(o: StartReport, ctx: { url: string; videoOk: boolean; title: string }): Promise<{ capture: DraftCapture | null; notice?: Draft['notice']; truncated?: boolean; fallback?: boolean }> {
  const page = { url: ctx.url, title: ctx.title }
  if (o.kind === 'screenshot' || o.kind === 'region') return { capture: newCapture('screenshot', { page, blob: await captureVisible(o.tabId), crop: o.kind === 'region' }) }
  if (o.kind === 'fullPage') {
    const r = await captureFullPage(o.tabId, () => {})
    return { capture: newCapture(r.fallback ? 'screenshot' : 'screenshot_full', { page, blob: r.blob }), truncated: r.truncated, fallback: r.fallback }
  }
  // Video only from a page known not to be production, for the whole clip, and while policy still allows it
  // (IT may have turned it off during the recording): otherwise it is discarded here.
  const { policy } = await readPolicy()
  if (o.kind === 'video' && o.video) {
    if (ctx.videoOk && !o.tainted && policy.allowVideo) return { capture: newCapture('video', { page, blob: o.video }) }
    return { capture: null, notice: o.tainted && o.taintedBy === 'unreadable' ? 'video_dropped_site' : 'video_dropped' }
  }
  // The buffer likewise: kept only when the page is known not to be production now.
  if (o.kind === 'buffer' && o.buffer?.length) {
    if (ctx.videoOk && policy.allowVideo && policy.allowBuffer) return { capture: newCapture('buffer', { page, segments: o.buffer }) }
    return { capture: null, notice: 'video_dropped' }
  }
  return { capture: null }
}

/** New log entries of the tab, after what the draft holds (by time and text), capped like a capture. */
function mergeLogs<T extends { t: number }>(have: T[], more: T[], key: (e: T) => string): T[] {
  const seen = new Set(have.map(key))
  const all = [...have, ...more.filter((e) => !seen.has(key(e)))].sort((a, b) => a.t - b.t)
  return all.slice(-CAPTURE_CAPS.entries)
}

/** The editor tab of an open draft (an extension page: getContexts sees it without the tabs permission). */
export async function editorTabOf(draftId: string): Promise<{ tabId: number; windowId: number } | null> {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['TAB' as chrome.runtime.ContextType] }).catch(() => [])
  for (const c of contexts) {
    if (c.tabId === undefined || c.tabId < 0 || !c.documentUrl) continue
    try {
      const u = new URL(c.documentUrl)
      if (u.pathname.endsWith('/src/editor/index.html') && u.searchParams.get('draft') === draftId) return { tabId: c.tabId, windowId: c.windowId }
    } catch {
      // not a URL
    }
  }
  return null
}

/** The open reports (an editor tab shows each) a capture can be added to, newest first. */
export async function openDrafts(): Promise<{ id: string; profileId: string; title: string; captures: number; mediaFiles: number; createdAt: number }[]> {
  const out = []
  for (const d of await listDrafts()) {
    if (!(await editorTabOf(d.id))) continue
    const title = typeof d.form?.title === 'string' ? d.form.title : ''
    out.push({ id: d.id, profileId: d.profileId, title, captures: d.captures.length, mediaFiles: d.captures.reduce((n, c) => n + captureFiles(c).length, 0), createdAt: d.createdAt })
  }
  return out.sort((a, b) => b.createdAt - a.createdAt)
}

/**
 * Starts a report from the popup: the screenshot (visible area, region or full page), the page metadata and the
 * tab's captured logs go into a new draft, and the editor opens on it. With `draftId` (1.38), the capture is added to
 * that open report instead, with its own page and time; its tab's logs join the report's, and its editor comes to
 * the front.
 */
export async function startReport(o: StartReport): Promise<StartResult> {
  await purgeOldDrafts(Date.now())
  // A clip outlives its tab when the tester closes it: the report is still made, from what is known.
  const tab = await chrome.tabs.get(o.tabId).catch(() => null)
  if (!tab && o.kind !== 'video' && o.kind !== 'buffer') throw new Error('tab_closed')
  const url = tab?.url || o.url || ''
  // Decided here, from the worker's rules, not by the page that asks: the editor cannot unmark it.
  const verdict = await productionVerdict(url).catch(() => 'unknown' as const)
  const recorded = o.kind === 'video' || o.kind === 'buffer'
  const mediaFiles = (d: Draft) => d.captures.reduce((n, c) => n + captureFiles(c).length, 0)
  let existing = o.draftId ? await getDraft(o.draftId) : null
  // A clip or buffer is already recorded: when its report is gone or full, it starts a report of its own rather
  // than being lost. A screenshot is refused instead (the popup says why).
  const room = (d: Draft) => mediaFiles(d) + (o.kind === 'buffer' ? (o.buffer?.length ?? 1) : 1) <= DEFECT_LIMITS.maxMediaFiles
  if (existing && !room(existing)) {
    if (!recorded) throw new Error('draft_full')
    existing = null
  }
  if (o.draftId && !existing && !recorded) throw new Error('draft_missing')
  const profileId = existing ? existing.profileId : o.profileId
  // Standalone (no Yoda): any web page not known to be production may keep its video.
  const videoOk = profileId ? verdict === 'ok' : standaloneVideoOk(url, verdict)
  // The screenshot first: metadata and logs must not change what was on screen.
  const taken = await takeCapture(o, { url, videoOk, title: tab?.title ?? '' })
  const metadata = tab ? ((await pageMetadata(o.tabId)) ?? undefined) : undefined
  if (taken.capture && metadata?.page.title) taken.capture.page.title = metadata.page.title.slice(0, 300)
  const logs = await entries(o.tabId)

  if (existing) {
    const stored = await updateDraft(existing.id, (d) => {
      const add = taken.capture && mediaFiles(d) + captureFiles(taken.capture).length <= DEFECT_LIMITS.maxMediaFiles ? [taken.capture] : []
      return {
        ...d,
        captures: [...d.captures, ...add],
        console: mergeLogs(d.console, logs.console, (e) => `${e.t}|${e.message}`),
        network: mergeLogs(d.network, logs.network, (e) => `${e.t}|${e.method}|${e.url}`),
        production: d.production || verdict === 'production',
        ...(taken.notice ? { notice: taken.notice } : {}),
      }
    })
    if (!stored) throw new Error('draft_missing')
    const added = !!taken.capture && stored.captures.some((c) => c.id === taken.capture!.id)
    if (taken.capture && !added) throw new Error('draft_full')
    await chrome.runtime.sendMessage({ type: 'draft.changed', id: stored.id, captureId: taken.capture?.id ?? null, notice: taken.notice ?? null }).catch(() => undefined)
    const editor = await editorTabOf(stored.id)
    if (editor) {
      await chrome.tabs.update(editor.tabId, { active: true }).catch(() => undefined)
      await chrome.windows.update(editor.windowId, { focused: true }).catch(() => undefined)
    } else await chrome.tabs.create({ url: chrome.runtime.getURL(`src/editor/index.html?draft=${stored.id}`) })
    return { draftId: stored.id, added, truncated: taken.truncated, fallback: taken.fallback, ...(taken.notice ? { notice: taken.notice } : {}) }
  }

  const draft = newDraft({ profileId: o.profileId, tabId: o.tabId, tabUrl: url })
  draft.production = verdict === 'production'
  if (taken.capture) draft.captures.push(taken.capture)
  if (taken.notice) draft.notice = taken.notice
  if (metadata) draft.metadata = metadata
  draft.console = logs.console
  draft.network = logs.network
  // A test environment's work items: the tester says which one this report is about (one alone is preselected).
  const testing = await testingItems(draft.tabUrl, o.profileId, o.projectId).catch(() => [])
  if (testing.length) draft.testing = { projectId: o.projectId ?? null, workItems: testing }
  // The popup's choices become the form's starting point.
  draft.form = {
    ...(o.projectId ? { projectId: o.projectId } : {}),
    ...(testing.length === 1 ? { testingWorkItemId: testing[0]!.id } : {}),
    attach: { console: o.attach?.console ?? !draft.production, network: o.attach?.network ?? !draft.production },
  }
  await putDraft(draft)
  await chrome.tabs.create({ url: chrome.runtime.getURL(`src/editor/index.html?draft=${draft.id}`) })
  return { draftId: draft.id, truncated: taken.truncated, fallback: taken.fallback }
}
