import { describe, expect, it } from 'vitest'
import { runProcess } from '../src/executors/process.js'
import { idleLimit, timedOutText } from '../src/executors/types.js'

const sh = (script: string, o: Partial<Parameters<typeof runProcess>[2]> = {}) =>
  runProcess('/bin/sh', ['-c', script], { cwd: '/', env: process.env, stdin: '', timeoutMs: 20_000, killGraceMs: 200, ...o })
/** Prints a line every 0.2 s, 10 times (2 s in all). */
const ticking = (to = '') => `i=0; while [ $i -lt 10 ]; do echo step ${to}; sleep 0.2; i=$((i+1)); done`

describe('runProcess: time limits', () => {
  it('a process that keeps printing outlives the idle limit, on stdout or stderr', async () => {
    const [a, b] = await Promise.all([sh(ticking(), { idle: { ms: 1500 } }), sh(ticking('>&2'), { idle: { ms: 1500 } })])
    expect(a).toMatchObject({ code: 0, timedOut: false })
    expect(b).toMatchObject({ code: 0, timedOut: false })
  })

  it('one that goes quiet is stopped after the idle limit, long before the time limit', async () => {
    const at = Date.now()
    const r = await sh('echo started; sleep 30', { idle: { ms: 500 } })
    expect(r).toMatchObject({ timedOut: true, idle: true, stdout: 'started\n' })
    expect(Date.now() - at).toBeLessThan(10_000)
  })

  it('the time limit still stops a busy process', async () => {
    const r = await sh('while :; do echo step; sleep 0.1; done', { timeoutMs: 1000, idle: { ms: 600 } })
    expect(r.timedOut).toBe(true)
    expect(r.idle).toBeUndefined()
  })

  it('waiting for a person is not idle; the limit counts again from its end', async () => {
    let waiting = true
    setTimeout(() => (waiting = false), 1500)
    const at = Date.now()
    const r = await sh('sleep 30', { idle: { ms: 500, busy: () => waiting } })
    expect(r).toMatchObject({ timedOut: true, idle: true })
    expect(Date.now() - at).toBeGreaterThanOrEqual(1800)
  })
})

describe('idleLimit', () => {
  it('no limit without idleMs', () => expect(idleLimit({})).toEqual({}))
  it('a new tool call at the gate, or an approval waited for, is work', () => {
    let calls = 0
    let waiting = false
    const busy = idleLimit({ idleMs: 1000, waiting: () => waiting }, () => calls).idle!.busy
    expect(busy()).toBe(false)
    calls++
    expect([busy(), busy()]).toEqual([true, false])
    waiting = true
    expect([busy(), busy()]).toEqual([true, true])
  })
  it('the summary names the limit that was reached', () => {
    const input = { timeoutMs: 480 * 60_000, idleMs: 60 * 60_000 }
    expect(timedOutText('opencode', { idle: true }, input)).toBe('opencode timed out: no output for 60 min')
    expect(timedOutText('opencode', {}, input)).toBe('opencode timed out after 480 min')
  })
})
