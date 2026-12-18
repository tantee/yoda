import { describe, expect, it, vi } from 'vitest'
import { runEach } from '../src/jobs/each.js'
import { FREQUENT } from '../src/routes/stream.js'

describe('runEach (re-review of #193, N3)', () => {
  it('runs every step after one throws, logs it, and fails with the first error', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const ran: string[] = []
    const steps = [
      ['a', async () => { ran.push('a') }],
      ['b', async () => { ran.push('b'); throw new Error('b broke') }],
      ['c', async () => { ran.push('c'); throw new Error('c broke') }],
      ['d', async () => { ran.push('d') }],
    ] as const
    await expect(runEach('sweep', steps)).rejects.toThrow('b broke')
    expect(ran).toEqual(['a', 'b', 'c', 'd'])
    expect(log).toHaveBeenCalledWith('sweep: b failed: b broke')
    expect(log).toHaveBeenCalledWith('sweep: c failed: c broke')
    log.mockRestore()
  })

  it('resolves when every step does', async () => {
    await expect(runEach('sweep', [['a', async () => 1]])).resolves.toBeUndefined()
  })
})

describe('the stream cache (re-review of #193, N2)', () => {
  it('caches only presence, turn and screen-lock events; AI progress is checked on each event', () => {
    expect([...FREQUENT].sort()).toEqual(['workspace.presence', 'workspace.screen_lock', 'workspace.turn'])
    expect(FREQUENT.has('ai_step.progress')).toBe(false)
  })
})
