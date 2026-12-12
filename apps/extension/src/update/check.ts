import { installSource } from '../sw/api'
import { ref, type Ref } from 'vue'

/**
 * "Check for updates" (1.78): asks the browser's store for a newer Yoda Tester now, instead of waiting for its own
 * check every few hours, and applies a downloaded update by reloading the extension once nothing is in progress.
 */

/** What the popup says: `not_store` is an unpacked (development) copy, which never updates itself. */
export type UpdateStatus = 'no_update' | 'update_available' | 'throttled' | 'error' | 'not_store'
export type UpdateResult = { status: UpdateStatus; version?: string }

type Runtime = Pick<typeof chrome.runtime, 'getManifest' | 'requestUpdateCheck'>
/** `chrome.management.getSelf` (no permission needed); missing in an older browser. */
type GetSelf = () => Promise<Pick<chrome.management.ExtensionInfo, 'installType'>>
const defaultGetSelf = (): GetSelf | undefined => (typeof chrome !== 'undefined' && typeof chrome.management?.getSelf === 'function' ? () => chrome.management.getSelf() : undefined)

/**
 * Whether this copy updates itself: not when loaded unpacked (`development`). A store install, a policy
 * force-install and a self-hosted CRX (IT guide, B and C: its update URL is in policy, not in the manifest) do.
 * Without `getSelf`, a store's `update_url` in the manifest decides.
 */
async function updatesItself(rt: Runtime, getSelf: GetSelf | undefined): Promise<boolean> {
  if (getSelf) {
    try {
      return (await getSelf()).installType !== 'development'
    } catch {
      // fall through
    }
  }
  return !!installSource(rt.getManifest().update_url)
}

/** Asks the browser for an update now (it asks the store or the policy's update URL this copy came from). */
export async function checkForUpdate(rt: Runtime = chrome.runtime, getSelf: GetSelf | undefined = defaultGetSelf()): Promise<UpdateResult> {
  if (!(await updatesItself(rt, getSelf))) return { status: 'not_store' }
  try {
    const r = (await rt.requestUpdateCheck()) as chrome.runtime.RequestUpdateCheckResult | undefined
    if (r?.status === 'update_available') return { status: 'update_available', ...(r.version ? { version: r.version } : {}) }
    if (r?.status === 'no_update' || r?.status === 'throttled') return { status: r.status }
    return { status: 'error' }
  } catch {
    // Offline, or the update server did not answer.
    return { status: 'error' }
  }
}

/** What must finish before a reload: a reload would end the clip or the buffer, or a capture or send under way. */
export type ReloadBlock = 'recording' | 'buffer' | 'capturing' | 'sending'

export function reloadBlock(s: { recording: boolean; buffer: boolean; capturing: boolean; sending?: boolean }): ReloadBlock | null {
  if (s.recording) return 'recording'
  if (s.buffer) return 'buffer'
  if (s.capturing) return 'capturing'
  if (s.sending) return 'sending'
  return null
}

/**
 * An extension page in a tab registers this on its window: before a reload it writes what is typed to its draft and
 * says which draft it shows, and whether it is sending (a send is never cut off).
 */
export const BEFORE_RELOAD = '__yodaBeforeReload'
export type BeforeReload = () => Promise<{ draftId: string | null; sending: boolean }>

export function onBeforeReload(fn: BeforeReload, w: Window = window): () => void {
  ;(w as unknown as Record<string, unknown>)[BEFORE_RELOAD] = fn
  return () => {
    if ((w as unknown as Record<string, unknown>)[BEFORE_RELOAD] === fn) delete (w as unknown as Record<string, unknown>)[BEFORE_RELOAD]
  }
}

/** Asks every open page to save. A page that does not answer within `timeoutMs` counts as sending (it may be). */
export async function prepareReload(views: Window[], timeoutMs = 5000): Promise<{ sending: boolean; drafts: string[] }> {
  const answers = await Promise.all(
    views.map(async (w) => {
      const fn = (w as unknown as Record<string, unknown>)[BEFORE_RELOAD] as BeforeReload | undefined
      if (typeof fn !== 'function') return { draftId: null, sending: false }
      let timer: ReturnType<typeof setTimeout> | undefined
      const late = new Promise<{ draftId: null; sending: true }>((r) => (timer = setTimeout(() => r({ draftId: null, sending: true }), timeoutMs)))
      try {
        return await Promise.race([fn(), late])
      } catch {
        return { draftId: null, sending: true }
      } finally {
        clearTimeout(timer)
      }
    }),
  )
  return { sending: answers.some((a) => a.sending), drafts: [...new Set(answers.flatMap((a) => (a.draftId ? [a.draftId] : [])))] }
}

/** The drafts whose editors were open at the reload: the worker opens them again when it starts. */
export const REOPEN_KEY = 'update.reopen'

type ReloadDeps = {
  views: () => Window[]
  storage: Pick<chrome.storage.StorageArea, 'set'>
  reload: () => void
}
const defaultReloadDeps = (): ReloadDeps => ({
  views: () => chrome.extension.getViews({ type: 'tab' }),
  storage: chrome.storage.local,
  reload: () => chrome.runtime.reload(),
})

/** Saves every open report, notes its editor for after the reload, then reloads (which installs the update). */
export async function reloadForUpdate(deps: ReloadDeps = defaultReloadDeps()): Promise<'sending' | 'reloading'> {
  const { sending, drafts } = await prepareReload(deps.views())
  if (sending) return 'sending'
  await deps.storage.set({ [REOPEN_KEY]: { drafts, at: Date.now() } })
  deps.reload()
  return 'reloading'
}

type ReopenDeps = {
  storage: Pick<chrome.storage.StorageArea, 'get' | 'remove'>
  exists: (draftId: string) => Promise<boolean>
  isOpen: (draftId: string) => Promise<boolean>
  open: (draftId: string) => Promise<void>
  now?: number
}

/** After a reload for an update: each report that was open gets its editor back (once, within ten minutes). */
export async function reopenAfterUpdate(deps: ReopenDeps): Promise<string[]> {
  const saved = (await deps.storage.get(REOPEN_KEY))[REOPEN_KEY] as { drafts?: unknown; at?: unknown } | undefined
  if (!saved) return []
  await deps.storage.remove(REOPEN_KEY)
  const at = typeof saved.at === 'number' ? saved.at : 0
  if ((deps.now ?? Date.now()) - at > 10 * 60_000 || !Array.isArray(saved.drafts)) return []
  const opened: string[] = []
  for (const id of saved.drafts) {
    if (typeof id !== 'string' || !id) continue
    if (!(await deps.exists(id)) || (await deps.isOpen(id))) continue
    await deps.open(id)
    opened.push(id)
  }
  return opened
}

/** How long a page that said "not sending" holds its send, save and share buttons for a reload that may not come. */
export const RELOAD_HOLD_MS = 10_000

export type ReloadHold = {
  /** True from the popup's question until the reload, or until `ms` pass without one: send, save and share wait. */
  readonly reloading: Ref<boolean>
  start(): void
  stop(): void
}

type Timers = { setTimeout: (fn: () => void, ms: number) => unknown; clearTimeout: (t: unknown) => void }
const realTimers: Timers = { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>) }

export function reloadHold(ms = RELOAD_HOLD_MS, timers: Timers = realTimers): ReloadHold {
  const reloading = ref(false)
  let timer: unknown
  const stop = () => {
    if (timer !== undefined) timers.clearTimeout(timer)
    timer = undefined
    reloading.value = false
  }
  return {
    reloading,
    start() {
      if (timer !== undefined) timers.clearTimeout(timer)
      reloading.value = true
      timer = timers.setTimeout(stop, ms)
    },
    stop,
  }
}

/**
 * Between a page's "not sending" answer and `chrome.runtime.reload` there is a moment in which a click could start a
 * send, a save or a GitLab issue that the reload cuts off (and, not being idempotent, may be repeated after it). The
 * page holds them from the question on; if it turns out to be sending (no reload follows) the hold ends at once.
 */
export function holdingForReload(fn: BeforeReload, hold: Pick<ReloadHold, 'start' | 'stop'>): BeforeReload {
  return async () => {
    hold.start()
    try {
      const answer = await fn()
      if (answer.sending) hold.stop()
      return answer
    } catch (e) {
      hold.stop()
      throw e
    }
  }
}
