import { afterEach, describe, expect, it, vi } from 'vitest'

/**
 * The view cache's failures (re-review 3 of PR #181, N2): a page the sanitizer refuses is kept as an empty page, a
 * failure that may pass (a time limit on a loaded host, a worker that could not start) is not. The worker is replaced
 * here so each failure can be chosen.
 */
const outcomes: (Error | 'ok')[] = []
const calls: string[] = []
vi.mock('../src/workspace/mock-isolated.js', async (orig) => {
  const real = await orig<typeof import('../src/workspace/mock-isolated.js')>()
  return {
    ...real,
    sanitizeIsolated: async (raw: string) => {
      calls.push(raw)
      const next = outcomes.shift() ?? 'ok'
      if (next !== 'ok') throw next
      return { head: '', body: '<p>shown</p>', removed: [] }
    },
  }
})

const { MockRefused } = await import('../src/workspace/mock-isolated.js')
const { mockDocument, VIEW_FAILURES_MAX, VIEW_RETRY_MS } = await import('../src/workspace/mock.js')

let n = 0
/** A stored page no other test has viewed (the cache is per page). */
const fresh = () => `<!-- yoda-mock --><p>page ${++n} ${Math.random()}</p>`
const SHOWN = '\\u003cp\\u003eshown\\u003c/p\\u003e'

afterEach(() => {
  vi.useRealTimers()
  outcomes.length = 0
  calls.length = 0
})

describe('the view cache (N2)', () => {
  it('a time limit is not kept: the view is refused as busy, later views wait out the retry time, then it shows', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const stored = fresh()
    outcomes.push(new Error('mock_timeout'))
    await expect(mockDocument(stored)).rejects.toThrow('mock_busy')
    // Within the retry time no worker is started again.
    await expect(mockDocument(stored)).rejects.toThrow('mock_busy')
    expect(calls).toHaveLength(1)
    vi.setSystemTime(Date.now() + VIEW_RETRY_MS + 1)
    expect(await mockDocument(stored)).toContain(SHOWN)
    expect(calls).toHaveLength(2)
    // Then it is kept.
    expect(await mockDocument(stored)).toContain(SHOWN)
    expect(calls).toHaveLength(2)
  })

  it('a worker that could not start is tried again too', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const stored = fresh()
    outcomes.push(new Error('import_failed'))
    await expect(mockDocument(stored)).rejects.toThrow('mock_busy')
    vi.setSystemTime(Date.now() + VIEW_RETRY_MS + 1)
    expect(await mockDocument(stored)).toContain(SHOWN)
  })

  it('a page that keeps failing that way is kept as an empty page after a few tries', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const stored = fresh()
    for (let i = 0; i < VIEW_FAILURES_MAX; i++) outcomes.push(new Error('mock_timeout'))
    for (let i = 0; i < VIEW_FAILURES_MAX - 1; i++) {
      await expect(mockDocument(stored)).rejects.toThrow('mock_busy')
      vi.setSystemTime(Date.now() + VIEW_RETRY_MS + 1)
    }
    const empty = await mockDocument(stored)
    expect(empty).not.toContain(SHOWN)
    expect(await mockDocument(stored)).toBe(empty)
    expect(calls).toHaveLength(VIEW_FAILURES_MAX)
  })

  it("a page the sanitizer refuses is kept as an empty page at once (it always would be)", async () => {
    const stored = fresh()
    outcomes.push(new MockRefused('mock_too_complex'))
    const empty = await mockDocument(stored)
    expect(empty).not.toContain(SHOWN)
    expect(await mockDocument(stored)).toBe(empty)
    expect(calls).toHaveLength(1)
  })

  it('busy is never kept, and the next view tries again', async () => {
    const stored = fresh()
    outcomes.push(new Error('mock_busy'))
    await expect(mockDocument(stored)).rejects.toThrow('mock_busy')
    expect(await mockDocument(stored)).toContain(SHOWN)
    expect(calls).toHaveLength(2)
  })
})
