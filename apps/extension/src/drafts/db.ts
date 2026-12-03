import type { ConsoleEntry, DefectBuild, MappingWorkItem, NetworkEntry } from '@yoda/shared'
import type { PageMetadata } from '../capture/metadata'
import { hasEdit, type VideoEdit } from '../video/edit'
import type { VideoRegion } from '../video/regions'

/**
 * Drafts live in the extension's IndexedDB (`yoda-drafts`) until sent, discarded, or 24 hours old: a closed
 * editor or a reconnect never loses a report, and a resend reuses its Idempotency-Key.
 */
export type DraftImage = { role: 'screenshot' | 'screenshot_full'; blob: Blob }
export type Draft = {
  id: string
  createdAt: number
  /** '' in standalone mode (no Yoda): the editor saves the report in the browser instead of sending it. */
  profileId: string
  tabId: number
  tabUrl: string
  metadata?: PageMetadata
  build?: DefectBuild | null
  console: ConsoleEntry[]
  network: NetworkEntry[]
  images: DraftImage[]
  video?: Blob
  /** Mosaic regions drawn on the video and not yet burned in (C2): while any exist, the video cannot be sent. */
  videoRegions?: VideoRegion[]
  /** A mosaic was burned into `video` (the original clip is gone). */
  videoMosaicApplied?: boolean
  /** Trim and crop chosen on the video and not yet applied: like regions, the video cannot be sent meanwhile. */
  videoEdit?: VideoEdit | null
  /** The replay buffer's segments (D1), oldest first: sent as buffer-1.webm, buffer-2.webm. */
  buffer?: Blob[]
  /** Mosaic regions per buffer segment, not yet burned in: while any exist, the buffer cannot be sent. */
  bufferRegions?: VideoRegion[][]
  /** Per segment: a mosaic was burned into it. */
  bufferMosaicApplied?: boolean[]
  /** Per segment: trim and crop not yet applied. */
  bufferEdits?: (VideoEdit | null)[]
  /** The annotation document (B9). */
  editorDoc?: unknown
  /** The report form as typed (B10). */
  form?: Record<string, unknown>
  /** Fixed at creation: every send of this draft uses it, so a retry never files twice. */
  idempotencyKey: string
  /** The page is a production site (a policy or Yoda rule says so, decision 3): no video, logs off by default. */
  production?: boolean
  /** Test environments: the work items on the page's test environment, for the "Testing work item" choice. */
  testing?: { projectId: string | null; workItems: MappingWorkItem[] }
  /** Reopened from a saved report (standalone mode) to edit its images: saving replaces that report. */
  savedReportId?: string
  /** Shown in the editor: the clip was discarded because the tab went to a page not known to be safe. */
  notice?: 'video_dropped' | 'video_dropped_site'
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
  return { id: crypto.randomUUID(), createdAt: Date.now(), ...o, console: [], network: [], images: [], idempotencyKey: crypto.randomUUID() }
}

export async function putDraft(d: Draft): Promise<void> {
  await tx('readwrite', (s) => s.put(d))
}

export async function getDraft(id: string): Promise<Draft | null> {
  return ((await tx<Draft>('readonly', (s) => s.get(id))) as Draft | undefined) ?? null
}

export async function listDrafts(): Promise<Draft[]> {
  return ((await tx<Draft[]>('readonly', (s) => s.getAll())) as Draft[] | undefined) ?? []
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

/** The clip has mosaic regions, a trim or a crop not yet burned in: it cannot be sent, saved or exported. */
export const videoPending = (d: Pick<Draft, 'videoRegions' | 'videoEdit'>): boolean => !!d.videoRegions?.length || hasEdit(d.videoEdit)

/** Buffer segment `i` (or, without `i`, any segment) has regions, a trim or a crop not yet burned in. */
export function bufferPending(d: Pick<Draft, 'buffer' | 'bufferRegions' | 'bufferEdits'>, i?: number): boolean {
  const pending = (k: number) => !!d.bufferRegions?.[k]?.length || hasEdit(d.bufferEdits?.[k])
  if (i !== undefined) return pending(i)
  return (d.buffer ?? []).some((_, k) => pending(k)) || !!d.bufferRegions?.some((r) => r?.length) || !!d.bufferEdits?.some((e) => hasEdit(e))
}
