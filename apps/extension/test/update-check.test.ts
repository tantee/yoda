import { describe, expect, it, vi } from 'vitest'
import { BEFORE_RELOAD, checkForUpdate, holdingForReload, onBeforeReload, prepareReload, RELOAD_HOLD_MS, reloadBlock, reloadForUpdate, reloadHold, reopenAfterUpdate, REOPEN_KEY } from '../src/update/check'

const STORE = 'https://clients2.google.com/service/update2/crx'
const runtime = (updateUrl: string | undefined, check: () => Promise<unknown>) =>
  ({ getManifest: () => ({ version_name: '1.2.0', update_url: updateUrl }), requestUpdateCheck: check }) as unknown as Parameters<typeof checkForUpdate>[0]

/** A stand-in for an extension page's window. */
const view = () => ({}) as Window

const self = (installType: string) => async () => ({ installType }) as chrome.management.ExtensionInfo

describe('checkForUpdate', () => {
  it('asks the store and reports each answer', async () => {
    expect(await checkForUpdate(runtime(STORE, async () => ({ status: 'no_update' })))).toEqual({ status: 'no_update' })
    expect(await checkForUpdate(runtime(STORE, async () => ({ status: 'throttled' })))).toEqual({ status: 'throttled' })
    expect(await checkForUpdate(runtime(STORE, async () => ({ status: 'update_available', version: '1.3.0.1000' })))).toEqual({ status: 'update_available', version: '1.3.0.1000' })
    expect(await checkForUpdate(runtime('https://edge.microsoft.com/extensionwebstorebase/v1/crx', async () => ({ status: 'no_update' })))).toEqual({ status: 'no_update' })
  })

  it('says "try later" when the check fails or answers something unknown', async () => {
    expect(await checkForUpdate(runtime(STORE, async () => Promise.reject(new Error('offline'))))).toEqual({ status: 'error' })
    expect(await checkForUpdate(runtime(STORE, async () => undefined))).toEqual({ status: 'error' })
    expect(await checkForUpdate(runtime(STORE, async () => ({ status: 'weird' })))).toEqual({ status: 'error' })
  })

  it('without getSelf: an unpacked copy (no store update_url) never asks; its updates come from the store', async () => {
    const check = vi.fn(async () => ({ status: 'no_update' }))
    expect(await checkForUpdate(runtime(undefined, check), undefined)).toEqual({ status: 'not_store' })
    expect(await checkForUpdate(runtime('https://yoda.example/ext/update.xml', check), undefined)).toEqual({ status: 'not_store' })
    expect(check).not.toHaveBeenCalled()
  })

  it('getSelf decides: development never asks; store, policy and self-hosted installs do (their update URL may be in policy)', async () => {
    const check = vi.fn(async () => ({ status: 'no_update' }))
    expect(await checkForUpdate(runtime(STORE, check), self('development'))).toEqual({ status: 'not_store' })
    expect(check).not.toHaveBeenCalled()
    for (const t of ['normal', 'admin', 'sideload', 'other']) expect(await checkForUpdate(runtime(undefined, check), self(t)), t).toEqual({ status: 'no_update' })
    expect(check).toHaveBeenCalledTimes(4)
    // getSelf failing: the manifest's update_url decides.
    expect(await checkForUpdate(runtime(STORE, check), async () => Promise.reject(new Error('x')))).toEqual({ status: 'no_update' })
  })
})

describe('reloadBlock', () => {
  it('a clip, the buffer, a capture or a send stops the reload, in that order', () => {
    expect(reloadBlock({ recording: false, buffer: false, capturing: false })).toBeNull()
    expect(reloadBlock({ recording: true, buffer: true, capturing: true, sending: true })).toBe('recording')
    expect(reloadBlock({ recording: false, buffer: true, capturing: true })).toBe('buffer')
    expect(reloadBlock({ recording: false, buffer: false, capturing: true })).toBe('capturing')
    expect(reloadBlock({ recording: false, buffer: false, capturing: false, sending: true })).toBe('sending')
  })
})

describe('prepareReload and reloadForUpdate', () => {
  it('each open editor saves first and names its draft; pages without the hook are skipped', async () => {
    const saved: string[] = []
    const a = view()
    const b = view()
    onBeforeReload(async () => (saved.push('a'), { draftId: 'd1', sending: false }), a)
    onBeforeReload(async () => (saved.push('b'), { draftId: 'd2', sending: false }), b)
    expect(await prepareReload([a, view(), b])).toEqual({ sending: false, drafts: ['d1', 'd2'] })
    expect(saved).toEqual(['a', 'b'])
  })

  it('a page sending, failing or not answering in time keeps the extension running', async () => {
    const sending = view()
    onBeforeReload(async () => ({ draftId: null, sending: true }), sending)
    expect((await prepareReload([sending])).sending).toBe(true)
    const failing = view()
    onBeforeReload(async () => Promise.reject(new Error('quota')), failing)
    expect((await prepareReload([failing])).sending).toBe(true)
    const stuck = view()
    onBeforeReload(() => new Promise(() => {}), stuck)
    expect((await prepareReload([stuck], 10)).sending).toBe(true)
  })

  it('the unregister function removes only its own hook', () => {
    const w = view()
    const off = onBeforeReload(async () => ({ draftId: null, sending: false }), w)
    expect(BEFORE_RELOAD in w).toBe(true)
    off()
    expect(BEFORE_RELOAD in w).toBe(false)
  })

  it('reloads after noting the open drafts, and never while a report is being sent', async () => {
    const w = view()
    onBeforeReload(async () => ({ draftId: 'd1', sending: false }), w)
    const set = vi.fn(async () => undefined)
    const reload = vi.fn()
    expect(await reloadForUpdate({ views: () => [w], storage: { set }, reload })).toBe('reloading')
    expect(set).toHaveBeenCalledWith({ [REOPEN_KEY]: { drafts: ['d1'], at: expect.any(Number) } })
    expect(reload).toHaveBeenCalledOnce()

    const busy = view()
    onBeforeReload(async () => ({ draftId: null, sending: true }), busy)
    const set2 = vi.fn(async () => undefined)
    const reload2 = vi.fn()
    expect(await reloadForUpdate({ views: () => [w, busy], storage: { set: set2 }, reload: reload2 })).toBe('sending')
    expect(set2).not.toHaveBeenCalled()
    expect(reload2).not.toHaveBeenCalled()
  })
})

describe('reopenAfterUpdate', () => {
  const store = (value: unknown) => {
    const data: Record<string, unknown> = value === undefined ? {} : { [REOPEN_KEY]: value }
    return {
      data,
      get: vi.fn(async (k: string) => (k in data ? { [k]: data[k] } : {})),
      remove: vi.fn(async (k: string) => void delete data[k]),
    }
  }

  it('opens each saved draft that still exists and has no editor, once', async () => {
    const s = store({ drafts: ['d1', 'gone', 'open', 'd1', 7], at: 1000 })
    const open = vi.fn(async (_id: string) => undefined)
    const opened = await reopenAfterUpdate({
      storage: s as never,
      exists: async (id) => id !== 'gone',
      isOpen: async (id) => id === 'open' || open.mock.calls.some(([x]) => x === id),
      open,
      now: 2000,
    })
    expect(opened).toEqual(['d1'])
    expect(open).toHaveBeenCalledTimes(1)
    expect(s.data).not.toHaveProperty(REOPEN_KEY)
    // A second start of the worker finds nothing to do.
    expect(await reopenAfterUpdate({ storage: s as never, exists: async () => true, isOpen: async () => false, open, now: 2000 })).toEqual([])
  })

  it('a note older than ten minutes is dropped without opening anything', async () => {
    const s = store({ drafts: ['d1'], at: 0 })
    const open = vi.fn(async () => undefined)
    expect(await reopenAfterUpdate({ storage: s as never, exists: async () => true, isOpen: async () => false, open, now: 11 * 60_000 })).toEqual([])
    expect(open).not.toHaveBeenCalled()
    expect(s.data).not.toHaveProperty(REOPEN_KEY)
  })
})

describe('the hold between "not sending" and the reload (send, save and share wait)', () => {
  it('holds for ten seconds when no reload comes, and again from the start when asked again', () => {
    vi.useFakeTimers()
    try {
      const hold = reloadHold()
      expect(hold.reloading.value).toBe(false)
      hold.start()
      expect(hold.reloading.value).toBe(true)
      vi.advanceTimersByTime(RELOAD_HOLD_MS - 1)
      expect(hold.reloading.value).toBe(true)
      hold.start()
      vi.advanceTimersByTime(RELOAD_HOLD_MS - 1)
      expect(hold.reloading.value).toBe(true)
      vi.advanceTimersByTime(1)
      expect(hold.reloading.value).toBe(false)
      hold.start()
      hold.stop()
      expect(hold.reloading.value).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('holds from the question on, while the page saves, and keeps holding after a "not sending" answer', async () => {
    const hold = reloadHold()
    let saved!: () => void
    const answer = holdingForReload(() => new Promise((r) => (saved = () => r({ draftId: 'd1', sending: false }))), hold)()
    // A click while the draft is still being written finds Send and Save already held.
    expect(hold.reloading.value).toBe(true)
    saved()
    expect(await answer).toEqual({ draftId: 'd1', sending: false })
    expect(hold.reloading.value).toBe(true)
    hold.stop()
  })

  it('lets go at once when the page is sending, or fails to answer: no reload follows', async () => {
    const hold = reloadHold()
    expect(await holdingForReload(async () => ({ draftId: null, sending: true }), hold)()).toEqual({ draftId: null, sending: true })
    expect(hold.reloading.value).toBe(false)
    await expect(holdingForReload(async () => Promise.reject(new Error('x')), hold)()).rejects.toThrow('x')
    expect(hold.reloading.value).toBe(false)
  })

  it('a page that answered "not sending" cannot start a send before the reload', async () => {
    const hold = reloadHold()
    const sends: string[] = []
    const send = () => {
      if (hold.reloading.value) return
      sends.push('sent')
    }
    const w = view()
    onBeforeReload(holdingForReload(async () => ({ draftId: 'd1', sending: false }), hold), w)
    const reload = vi.fn()
    const asked = reloadForUpdate({ views: () => [w], storage: { set: async () => {} }, reload })
    send()
    expect(await asked).toBe('reloading')
    send()
    expect(sends).toEqual([])
    expect(reload).toHaveBeenCalledOnce()
    hold.stop()
  })
})
