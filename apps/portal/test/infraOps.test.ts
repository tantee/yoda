import { describe, expect, it } from 'vitest'
import { byBatch, planLive, riskColor, runLive, runProgress, waitingKey } from '../app/utils/infraOps'

describe('server operations helpers (1.104.0)', () => {
  it('colours risk from core, never deciding it', () => {
    expect(riskColor('read')).toBe('success')
    expect(riskColor('low')).toBe('success')
    expect(riskColor('medium')).toBe('warning')
    expect(riskColor('high')).toBe('error')
    expect(riskColor('something new')).toBe('error')
  })

  it('reads core waiting words', () => {
    expect(waitingKey('requester_confirm')).toEqual({ key: 'infra.ops.waiting.requester_confirm', values: {} })
    expect(waitingKey('approvers:2')).toEqual({ key: 'infra.ops.waiting.approvers', values: { n: 2 } })
    expect(waitingKey('owner:pacs-01')).toEqual({ key: 'infra.ops.waiting.owner', values: { host: 'pacs-01' } })
  })

  it('groups hosts by batch and counts progress', () => {
    const hosts = [{ batch: 1, n: 'b' }, { batch: 0, n: 'a' }, { batch: 1, n: 'c' }]
    expect(byBatch(hosts).map((b) => b.map((h) => h.n))).toEqual([['a'], ['b', 'c']])
    expect(runProgress({ counts: { ok: 1, running: 1, waiting: 0, failed: 1, stopped: 0 }, hosts: [{}, {}, {}, {}] as never })).toEqual({ done: 2, total: 4, percent: 50 })
  })

  it('polls only while something can still move', () => {
    expect(planLive('checking')).toBe(true)
    expect(planLive('awaiting_approval')).toBe(false)
    expect(runLive('paused')).toBe(true)
    expect(runLive('done')).toBe(false)
  })
})
