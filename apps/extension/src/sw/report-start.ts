import { captureFullPage, captureVisible } from '../capture/screenshot'
import type { PageMetadata } from '../capture/metadata'
import { newDraft, purgeOldDrafts, putDraft } from '../drafts/db'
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

/**
 * Starts a report from the popup: the screenshot (visible area or full page), the page metadata and the tab's
 * captured logs go into a new draft, and the editor opens on it.
 */
export async function startReport(o: {
  tabId: number
  /** '' in standalone mode (no Yoda): the editor saves the report in the browser. */
  profileId: string
  kind: 'screenshot' | 'fullPage' | 'textOnly' | 'video' | 'buffer'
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
}): Promise<{ draftId: string; truncated?: boolean; fallback?: boolean }> {
  await purgeOldDrafts(Date.now())
  // A clip outlives its tab when the tester closes it: the report is still made, from what is known.
  const tab = await chrome.tabs.get(o.tabId).catch(() => null)
  if (!tab && o.kind !== 'video' && o.kind !== 'buffer') throw new Error('tab_closed')
  const draft = newDraft({ profileId: o.profileId, tabId: o.tabId, tabUrl: tab?.url || o.url || '' })
  // Decided here, from the worker's rules, not by the page that asks: the editor cannot unmark it.
  const verdict = await productionVerdict(draft.tabUrl).catch(() => 'unknown' as const)
  draft.production = verdict === 'production'
  // Standalone (no Yoda): any web page not known to be production may keep its video.
  const videoOk = o.profileId ? verdict === 'ok' : standaloneVideoOk(draft.tabUrl, verdict)
  let extra: { truncated?: boolean; fallback?: boolean } = {}
  // The screenshot first: metadata and logs must not change what was on screen.
  if (o.kind === 'screenshot') draft.images.push({ role: 'screenshot', blob: await captureVisible(o.tabId) })
  if (o.kind === 'fullPage') {
    const r = await captureFullPage(o.tabId, () => {})
    draft.images.push({ role: r.fallback ? 'screenshot' : 'screenshot_full', blob: r.blob })
    extra = { truncated: r.truncated, fallback: r.fallback }
  }
  // Video only from a page known not to be production, for the whole clip, and while policy still allows it
  // (IT may have turned it off during the recording): otherwise it is discarded here.
  const { policy } = await readPolicy()
  if (o.kind === 'video' && o.video) {
    if (videoOk && !o.tainted && policy.allowVideo) draft.video = o.video
    else draft.notice = o.tainted && o.taintedBy === 'unreadable' ? 'video_dropped_site' : 'video_dropped'
  }
  // The buffer likewise: kept only when the page is known not to be production now.
  if (o.kind === 'buffer' && o.buffer?.length) {
    if (videoOk && policy.allowVideo && policy.allowBuffer) draft.buffer = o.buffer
    else draft.notice = 'video_dropped'
  }
  if (tab) draft.metadata = (await pageMetadata(o.tabId)) ?? undefined
  const logs = await entries(o.tabId)
  draft.console = logs.console
  draft.network = logs.network
  // A test environment's work items: the tester says which one this report is about (one alone is preselected).
  const testing = await testingItems(draft.tabUrl, o.profileId, o.projectId).catch(() => [])
  if (testing.length) draft.testing = { projectId: o.projectId ?? null, workItems: testing }
  // The popup's choices become the form's starting point.
  draft.form = {
    ...(o.projectId ? { projectId: o.projectId } : {}),
    ...(testing.length === 1 ? { testingWorkItemId: testing[0]!.id } : {}),
    attach: { screenshot: true, video: true, buffer: true, console: o.attach?.console ?? !draft.production, network: o.attach?.network ?? !draft.production },
  }
  await putDraft(draft)
  await chrome.tabs.create({ url: chrome.runtime.getURL(`src/editor/index.html?draft=${draft.id}`) })
  return { draftId: draft.id, ...extra }
}
