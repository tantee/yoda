import type { DefectBackendBuild, DefectBuild, DefectClient, DefectKind, DefectPage, DefectSeverity } from '@yoda/shared'
import type { PageMetadata } from '../capture/metadata'

/**
 * Saved reports (standalone mode): a finished report kept in the browser's IndexedDB (`yoda-reports`) until the
 * tester deletes it. Unlike a draft (24 hours, unredacted capture), a saved report holds only what the tester chose
 * to keep: the flattened images (mosaic burned in), the video as sent, and logs already redacted. Nothing leaves
 * the browser unless the tester exports, shares or sends it to Yoda.
 */
export type SavedFileRole = 'screenshot' | 'screenshot_full' | 'video' | 'buffer' | 'console' | 'network'
export type SavedFile = {
  id: string
  role: SavedFileRole
  name: string
  type: string
  blob: Blob
  /**
   * A screenshot or video (1.38): its place in the report (0-based; a buffer's parts share one, `segment` 1, 2 …),
   * the tester's caption, the page it was taken on and when. Absent on files saved before 1.38.
   */
  capture?: { index: number; caption: string; page?: { url: string; title: string }; at?: number; segment?: number }
  /** The image was re-encoded to fit the limits: its PNG size. */
  compressedFrom?: number
}

export type SavedReport = {
  id: string
  /** When the capture was taken. */
  capturedAt: number
  savedAt: number
  kind: DefectKind
  title: string
  severity: DefectSeverity
  description: string
  steps: string[]
  expected: string
  actual: string
  page: DefectPage
  client: DefectClient
  build: DefectBuild | null
  backendBuilds: DefectBackendBuild[]
  /** Set from the extension's rules when captured: a production site (no video; a warning on every export). */
  production: boolean
  textMayContainPatientData: boolean
  files: SavedFile[]
  /** For "edit images" (a new draft from this report) and for mapping it to a Yoda project later. */
  source: { tabUrl: string; metadata?: PageMetadata }
  /** Every send of this report to Yoda uses it, so a retry never files it twice. */
  idempotencyKey: string
  /** Sent to Yoda (later sync). */
  sent?: { at: number; url: string; title: string; profileId: string }
}

const DB = 'yoda-reports'
const STORE = 'reports'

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

/** The browser refused the write: its storage for the extension is full. */
export class StorageFullError extends Error {
  constructor() {
    super('storage_full')
  }
}

const isQuota = (e: unknown) => e instanceof DOMException && (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED')

export async function putReport(r: SavedReport): Promise<void> {
  try {
    await tx('readwrite', (s) => s.put(r))
  } catch (e) {
    if (isQuota(e)) throw new StorageFullError()
    throw e
  }
}

export async function getReport(id: string): Promise<SavedReport | null> {
  return ((await tx<SavedReport>('readonly', (s) => s.get(id))) as SavedReport | undefined) ?? null
}

/** Newest first. */
export async function listReports(): Promise<SavedReport[]> {
  const all = ((await tx<SavedReport[]>('readonly', (s) => s.getAll())) as SavedReport[] | undefined) ?? []
  return all.sort((a, b) => b.savedAt - a.savedAt)
}

export async function deleteReport(id: string): Promise<void> {
  await tx('readwrite', (s) => s.delete(id))
}

export async function deleteAllReports(): Promise<void> {
  await tx('readwrite', (s) => s.clear())
}

export async function markSent(id: string, sent: NonNullable<SavedReport['sent']>): Promise<SavedReport | null> {
  const r = await getReport(id)
  if (!r) return null
  const next = { ...r, sent }
  await putReport(next)
  return next
}

export const reportBytes = (r: SavedReport) => r.files.reduce((n, f) => n + f.blob.size, 0)

/** How much of the browser's storage the extension uses, when the browser says (navigator.storage.estimate). */
export async function storageUse(): Promise<{ usage: number; quota: number } | null> {
  try {
    const e = await navigator.storage?.estimate?.()
    return e && typeof e.usage === 'number' && typeof e.quota === 'number' ? { usage: e.usage, quota: e.quota } : null
  } catch {
    return null
  }
}

/** Over 80 % of the quota: the list warns, and saving a large video may fail. */
export const nearlyFull = (u: { usage: number; quota: number } | null) => !!u && u.quota > 0 && u.usage / u.quota > 0.8
