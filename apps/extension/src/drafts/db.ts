import type { ConsoleEntry, DefectBuild, MappingWorkItem, NetworkEntry } from '@yoda/shared'
import type { PageMetadata } from '../capture/metadata'
import { hasEdit, type VideoEdit } from '../video/edit'
import type { VideoRegion } from '../video/regions'

export type CaptureKind = 'screenshot' | 'screenshot_full' | 'video' | 'buffer'

/**
 * One screenshot, clip or replay buffer in a draft (1.38: a report holds several, in the tester's order). Each keeps
 * the page it was taken on and when, the tester's caption, whether it goes (the review's tick), and its own edits:
 * the annotation document of an image, the mosaic regions, trim and crop of a clip or of each buffer part.
 */
export type DraftCapture = {
  id: string
  kind: CaptureKind
  /** When it was taken (ms). */
  at: number
  page: { url: string; title: string }
  caption: string
  /** Ticked to go with the report (unticked: kept in the draft, never sent or saved). */
  include: boolean
  /** The image, or the clip. */
  blob?: Blob
  /** An image's annotation document (B9). */
  doc?: unknown
  /** A region screenshot: the editor opens it with the crop tool. */
  crop?: boolean
  /** A clip's mosaic regions not yet burned in (C2): while any exist, the clip cannot be sent. */
  regions?: VideoRegion[]
  /** A mosaic was burned into the clip (the original is gone). */
  mosaicApplied?: boolean
  /** Trim and crop chosen on the clip and not yet applied. */
  edit?: VideoEdit | null
  /** The replay buffer's segments (D1), oldest first. */
  segments?: Blob[]
  segmentRegions?: VideoRegion[][]
  segmentMosaicApplied?: boolean[]
  segmentEdits?: (VideoEdit | null)[]
}

/**
 * Drafts live in the extension's IndexedDB (`yoda-drafts`) until sent, discarded, or 24 hours old: a closed
 * editor or a reconnect never loses a report, and a resend reuses its Idempotency-Key.
 */
export type Draft = {
  id: string
  createdAt: number
  /** '' in standalone mode (no Yoda): the editor saves the report in the browser instead of sending it. */
  profileId: string
  /** The tab the report started on. */
  tabId: number
  tabUrl: string
  metadata?: PageMetadata
  build?: DefectBuild | null
  console: ConsoleEntry[]
  network: NetworkEntry[]
  /** Screenshots, clips and buffers in the report's order (1.38). */
  captures: DraftCapture[]
  /** The report form as typed (B10). */
  form?: Record<string, unknown>
  /** Fixed at creation: every send of this draft uses it, so a retry never files twice. */
  idempotencyKey: string
  /** A page of the report is a production site (a policy or Yoda rule says so, decision 3): no video, logs off by default. */
  production?: boolean
  /** Test environments: the work items on the page's test environment, for the "Testing work item" choice. */
  testing?: { projectId: string | null; workItems: MappingWorkItem[] }
  /** Reopened from a saved report (standalone mode) to edit its images: saving replaces that report. */
  savedReportId?: string
  /** Shown in the editor: a clip was discarded because the tab went to a page not known to be safe. */
  notice?: 'video_dropped' | 'video_dropped_site' | 'video_dropped_production'
}

/** A draft written by 1.37 or earlier (one image, one clip, one buffer): read once and turned into captures. */
type LegacyDraft = Omit<Draft, 'captures'> & {
  captures?: DraftCapture[]
  images?: { role: 'screenshot' | 'screenshot_full'; blob: Blob }[]
  video?: Blob
  videoRegions?: VideoRegion[]
  videoMosaicApplied?: boolean
  videoEdit?: VideoEdit | null
  buffer?: Blob[]
  bufferRegions?: VideoRegion[][]
  bufferMosaicApplied?: boolean[]
  bufferEdits?: (VideoEdit | null)[]
  editorDoc?: unknown
}

/** A 1.37 draft in the 1.38 shape (a draft already in it is returned as it is). */
export function normalizeDraft(raw: LegacyDraft): Draft {
  if (Array.isArray(raw.captures)) return raw as Draft
  const { images, video, videoRegions, videoMosaicApplied, videoEdit, buffer, bufferRegions, bufferMosaicApplied, bufferEdits, editorDoc, ...rest } = raw
  const attach = ((rest.form as { attach?: Record<string, boolean> } | undefined)?.attach ?? {}) as Record<string, boolean>
  const page = { url: rest.metadata?.page.url ?? rest.tabUrl, title: rest.metadata?.page.title ?? '' }
  const base = (kind: CaptureKind, include: boolean | undefined) => ({ id: crypto.randomUUID(), kind, at: rest.createdAt, page, caption: '', include: include !== false })
  const captures: DraftCapture[] = []
  const img = images?.[0]
  if (img) captures.push({ ...base(img.role, attach.screenshot), blob: img.blob, ...(editorDoc ? { doc: editorDoc } : {}) })
  if (video) captures.push({ ...base('video', attach.video), blob: video, regions: videoRegions ?? [], mosaicApplied: videoMosaicApplied, edit: videoEdit ?? null })
  if (buffer?.length) captures.push({ ...base('buffer', attach.buffer), segments: buffer, segmentRegions: bufferRegions ?? [], segmentMosaicApplied: bufferMosaicApplied ?? [], segmentEdits: bufferEdits ?? [] })
  return { ...rest, captures }
}

const DB = 'yoda-drafts'
const STORE = 'drafts'
export const DRAFT_TTL_MS = 24 * 3600_000

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1)
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE, { keyPath: 'id' })
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await open()
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const t = db.transaction(STORE, mode)
      const r = fn(t.objectStore(STORE))
      t.oncomplete = () => resolve(r ? r.result : undefined)
      t.onerror = () => reject(t.error)
      t.onabort = () => reject(t.error)
    })
  } finally {
    db.close()
  }
}

export function newDraft(o: { profileId: string; tabId: number; tabUrl: string }): Draft {
  return { id: crypto.randomUUID(), createdAt: Date.now(), ...o, console: [], network: [], captures: [], idempotencyKey: crypto.randomUUID() }
}

export function newCapture(kind: CaptureKind, o: { page: { url: string; title: string }; at?: number; blob?: Blob; segments?: Blob[]; crop?: boolean }): DraftCapture {
  return {
    id: crypto.randomUUID(),
    kind,
    at: o.at ?? Date.now(),
    page: o.page,
    caption: '',
    include: true,
    ...(o.blob ? { blob: o.blob } : {}),
    ...(o.segments ? { segments: o.segments, segmentRegions: [], segmentMosaicApplied: [], segmentEdits: [] } : {}),
    ...(kind === 'video' ? { regions: [], edit: null } : {}),
    ...(o.crop ? { crop: true } : {}),
  }
}

export async function putDraft(d: Draft): Promise<void> {
  await tx('readwrite', (s) => s.put(d))
}

export async function getDraft(id: string): Promise<Draft | null> {
  const d = (await tx<LegacyDraft>('readonly', (s) => s.get(id))) as LegacyDraft | undefined
  return d ? normalizeDraft(d) : null
}

export async function listDrafts(): Promise<Draft[]> {
  return (((await tx<LegacyDraft[]>('readonly', (s) => s.getAll())) as LegacyDraft[] | undefined) ?? []).map(normalizeDraft)
}

/**
 * Read, change and write one draft in a single transaction: the worker adding a capture and the editor saving its
 * edits never overwrite each other. `fn` returns the draft to store (or null to leave it); the result is what was
 * stored, or null when the draft is gone.
 */
export async function updateDraft(id: string, fn: (d: Draft) => Draft | null): Promise<Draft | null> {
  const db = await open()
  try {
    return await new Promise<Draft | null>((resolve, reject) => {
      const t = db.transaction(STORE, 'readwrite')
      const store = t.objectStore(STORE)
      let out: Draft | null = null
      const req = store.get(id)
      req.onsuccess = () => {
        const cur = req.result as LegacyDraft | undefined
        if (!cur) return
        const next = fn(normalizeDraft(cur))
        if (!next) return
        out = next
        store.put(next)
      }
      t.oncomplete = () => resolve(out)
      t.onerror = () => reject(t.error)
      t.onabort = () => reject(t.error)
    })
  } finally {
    db.close()
  }
}

/**
 * The editor's save: its draft, with any capture the worker added meanwhile (an id the editor has never seen) kept
 * after its own, and the stored logs and production mark (the worker merges those when a capture is added).
 */
export function mergeEditorDraft(stored: Draft, mine: Draft, known: ReadonlySet<string>): Draft {
  const added = stored.captures.filter((c) => !known.has(c.id))
  return { ...mine, captures: [...mine.captures, ...added], console: stored.console, network: stored.network, production: stored.production || mine.production }
}

export async function deleteDraft(id: string): Promise<void> {
  await tx('readwrite', (s) => s.delete(id))
}

/** Removes every draft (the saved reports page's "Delete all": unsaved captures go too). */
export async function deleteAllDrafts(): Promise<void> {
  await tx('readwrite', (s) => s.clear())
}

/** Removes every draft of a profile (when the profile is removed). */
export async function deleteDraftsOf(profileId: string): Promise<number> {
  const mine = (await listDrafts()).filter((d) => d.profileId === profileId)
  for (const d of mine) await deleteDraft(d.id)
  return mine.length
}

/** Removes drafts older than 24 hours (called when the worker starts and whenever it opens the editor). */
export async function purgeOldDrafts(now: number): Promise<number> {
  const old = (await listDrafts()).filter((d) => now - d.createdAt > DRAFT_TTL_MS)
  for (const d of old) await deleteDraft(d.id)
  return old.length
}

/** A clip (or, with `segment`, a buffer part; without it, any part) has regions, a trim or a crop not yet burned in. */
export function capturePending(c: DraftCapture, segment?: number): boolean {
  if (c.kind === 'video') return !!c.regions?.length || hasEdit(c.edit)
  if (c.kind !== 'buffer') return false
  const pending = (k: number) => !!c.segmentRegions?.[k]?.length || hasEdit(c.segmentEdits?.[k])
  if (segment !== undefined) return pending(segment)
  return (c.segments ?? []).some((_, k) => pending(k)) || !!c.segmentRegions?.some((r) => r?.length) || !!c.segmentEdits?.some((e) => hasEdit(e))
}

export const isVideoKind = (k: CaptureKind): boolean => k === 'video' || k === 'buffer'
export const isImageKind = (k: CaptureKind): boolean => k === 'screenshot' || k === 'screenshot_full'

/** The files a capture becomes: one, or one per buffer part. */
export const captureFiles = (c: DraftCapture): Blob[] => (c.kind === 'buffer' ? (c.segments ?? []) : c.blob ? [c.blob] : [])

/** The captures that go: ticked, with something in them, and no video from a production page. */
export function outgoingCaptures(d: Pick<Draft, 'captures' | 'production'>): DraftCapture[] {
  return d.captures.filter((c) => c.include && captureFiles(c).length > 0 && !(d.production && isVideoKind(c.kind)))
}

/** Some capture that goes has mosaic regions, a trim or a crop not yet burned in: the report cannot go. */
export const anyPending = (d: Pick<Draft, 'captures' | 'production'>): boolean => outgoingCaptures(d).some((c) => capturePending(c))

/** Moves the capture at `from` to `to` (both clamped). */
export function moveCapture<T>(list: T[], from: number, to: number): T[] {
  const out = [...list]
  if (from < 0 || from >= out.length) return out
  const [x] = out.splice(from, 1)
  out.splice(Math.max(0, Math.min(out.length, to)), 0, x!)
  return out
}
