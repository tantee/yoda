import { ExtensionSession } from '@yoda/shared'
import { newCapture, newDraft, putDraft, type Draft } from '../drafts/db'
import { defaultDeps, postDefect, type SendDeps, type SendResult } from '../report/send'
import { captureGroups, formOf, toDefect, type Included } from './package'
import { markSent, type SavedReport } from './reports'

/** The browser side of the saved reports page: files to the Downloads folder, the editor again, and Yoda later. */

/** Saves a file through the page (an <a download>): no downloads permission. */
export function downloadBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.rel = 'noopener'
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

/** Whether this browser can share files (Web Share Level 2), e.g. to the LINE app on Windows, ChromeOS or macOS. */
export function canShareFiles(): boolean {
  try {
    const probe = new File([new Uint8Array(1)], 'probe.png', { type: 'image/png' })
    return typeof navigator.share === 'function' && typeof navigator.canShare === 'function' && navigator.canShare({ files: [probe] })
  } catch {
    return false
  }
}

/** A new draft from a saved report, to add mosaic or annotations again; saving it replaces the report. */
export async function reopenInEditor(r: SavedReport): Promise<string> {
  const d: Draft = newDraft({ profileId: '', tabId: -1, tabUrl: r.source.tabUrl })
  d.createdAt = r.capturedAt
  if (r.source.metadata) d.metadata = r.source.metadata
  d.build = r.build
  d.production = r.production
  d.savedReportId = r.id
  // Every capture again, in its order, with its caption and page (the images as saved: mosaic already burned in).
  for (const g of captureGroups(r.files)) {
    const first = g[0]!
    const page = first.capture?.page ?? { url: r.page.url, title: r.page.title }
    const at = first.capture?.at ?? r.capturedAt
    const c =
      first.role === 'buffer'
        ? newCapture('buffer', { page, at, segments: g.map((f) => f.blob) })
        : newCapture(first.role as 'screenshot' | 'screenshot_full' | 'video', { page, at, blob: first.blob })
    c.caption = first.capture?.caption ?? ''
    d.captures.push(c)
  }
  const parse = async (role: 'console' | 'network') => {
    const f = r.files.find((x) => x.role === role)
    if (!f) return []
    try {
      const v = JSON.parse(await f.blob.text()) as unknown
      return Array.isArray(v) ? v : []
    } catch {
      return []
    }
  }
  d.console = await parse('console')
  d.network = await parse('network')
  const includeQuery = !r.source.metadata || r.source.metadata.page.url === r.page.url
  d.form = { ...formOf(r), includeQuery, attach: { console: true, network: true } }
  await putDraft(d)
  return d.id
}

export type Mapping = { profileId: string | null; projectId: string | null; production: boolean }

/** The profile, project and production mark the extension's URL rules give a saved report's page. */
export async function mappingFor(url: string): Promise<Mapping> {
  const r = (await chrome.runtime.sendMessage({ type: 'mapping.forUrl', url }).catch(() => null)) as { ok: boolean; resolved?: Mapping | null } | null
  const m = r?.ok ? r.resolved : null
  return { profileId: m?.profileId ?? null, projectId: m?.projectId ?? null, production: m?.production === true }
}

export async function projectsOf(profileId: string): Promise<{ id: string; name: string }[] | null> {
  const r = (await chrome.runtime.sendMessage({ type: 'session.get', profileId }).catch(() => null)) as { ok: boolean; session?: unknown } | null
  if (!r?.ok) return null
  return ExtensionSession.parse(r.session).projects.map((p) => ({ id: p.id, name: p.name }))
}

/**
 * Sends a saved report to Yoda as a defect and marks it sent. The page's production mark is read again now (Yoda
 * may know more than when it was captured); with it, the video stays behind.
 */
export async function sendSaved(r: SavedReport, target: { profileId: string; projectId: string }, opts: { include?: Included; deps?: SendDeps } = {}): Promise<SendResult & { report?: SavedReport | null }> {
  const now = await mappingFor(r.page.url)
  const { report, files } = toDefect(r, target.projectId, { production: now.production, include: opts.include })
  const res = await postDefect(r.idempotencyKey, report, files, opts.deps ?? defaultDeps(target.profileId))
  if (!res.ok) return res
  const marked = await markSent(r.id, { at: Date.now(), url: res.created.url, title: res.created.title, profileId: target.profileId })
  return { ...res, report: marked }
}

/**
 * Sends several saved reports, each to the Yoda and project its own page maps to (never the one shown on screen),
 * each with its own ticks. A report whose page maps to no connected Yoda and project is skipped and listed: it is
 * sent one by one, with the project chosen by hand.
 */
export async function sendMany(
  reports: SavedReport[],
  o: { connected: string[]; include: Included; map?: (url: string) => Promise<Mapping>; send?: typeof sendSaved },
): Promise<{ sent: string[]; failed: string[]; skipped: string[] }> {
  const map = o.map ?? mappingFor
  const send = o.send ?? sendSaved
  const out = { sent: [] as string[], failed: [] as string[], skipped: [] as string[] }
  for (const r of reports) {
    if (r.sent) continue
    const m = await map(r.page.url)
    if (!m.profileId || !m.projectId || !o.connected.includes(m.profileId)) {
      out.skipped.push(r.title)
      continue
    }
    const res = await send(r, { profileId: m.profileId, projectId: m.projectId }, { include: o.include })
    ;(res.ok ? out.sent : out.failed).push(r.title)
  }
  return out
}
