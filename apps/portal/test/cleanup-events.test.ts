import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { cleanupLine } from '../app/utils/cleanup-events'

const load = (f: string) => JSON.parse(readFileSync(new URL(`../i18n/locales/${f}`, import.meta.url), 'utf8'))
const t = (key: string, args?: Record<string, unknown>) => (args ? `${key}(${Object.entries(args).map(([k, v]) => `${k}=${v}`).join(',')})` : key)
const te = () => true
const ev = (type: string, payload: Record<string, unknown>) => ({ type, payload }) as Parameters<typeof cleanupLine>[0]

describe('the timeline line of a cancelled item\'s clean-up (1.110.0)', () => {
  it('names the merge request or branch, and why a branch was kept', () => {
    expect(cleanupLine(ev('work_item.mr_closed', { repoPath: 'lab/report', mrIid: 3 }), t, te)).toBe('lab/report #3')
    expect(cleanupLine(ev('work_item.branch_deleted', { repoPath: 'lab/report', branch: 'yoda/1a2b3c4d-fix' }), t, te)).toBe('lab/report · yoda/1a2b3c4d-fix')
    expect(cleanupLine(ev('work_item.branch_kept', { repoPath: 'lab/report', branch: 'yoda/1a2b3c4d-fix', why: 'moved', expected: 'a'.repeat(40), found: 'b'.repeat(40) }), t, te))
      .toBe(`lab/report · yoda/1a2b3c4d-fix · events.cleanup.why.moved(expected=${'a'.repeat(12)},found=${'b'.repeat(12)},runner=?,version=?)`)
    expect(cleanupLine(ev('work_item.mr_close_failed', { repoPath: 'lab/report', mrIid: 3, error: 'forbidden' }), t, te)).toBe('lab/report #3 · events.cleanup.error.forbidden')
    expect(cleanupLine(ev('work_item.mr_left_open', { repoPath: 'lab/report', mrIid: 4, why: 'not_opened_by_yoda' }), t, te)).toBe('lab/report #4 · events.cleanup.why.not_opened_by_yoda')
    expect(cleanupLine(ev('work_item.cleanup_abandoned', { days: 14 }), t, te)).toBeNull()
    // 1.113.1: kept because the runner that pushed it is too old to report its pushes.
    expect(cleanupLine(ev('work_item.branch_kept', { repoPath: 'lab/report', branch: 'yoda/1a2b3c4d-fix', why: 'runner_not_upgraded', runner: 'mac-runner', runnerVersion: '1.105.0' }), t, te))
      .toBe('lab/report · yoda/1a2b3c4d-fix · events.cleanup.why.runner_not_upgraded(expected=?,found=?,runner=mac-runner,version=1.105.0)')
    expect(cleanupLine(ev('work_item.cancelled', {}), t, te)).toBeNull()
  })

  it('every reason has its words in Thai and English', () => {
    for (const f of ['th.json', 'en.json']) {
      const c = load(f).events.cleanup
      for (const type of ['mr_closed', 'mr_close_failed', 'mr_left_open', 'branch_deleted', 'branch_kept', 'cleanup_abandoned']) expect(typeof load(f).events.work_item[type], `${f} ${type}`).toBe('string')
      for (const why of ['not_created_by_yoda', 'runner_not_upgraded', 'not_opened_by_yoda', 'imported', 'moved', 'protected', 'default_branch', 'in_use', 'refused']) expect(typeof c.why[why], `${f} ${why}`).toBe('string')
      for (const code of ['forbidden', 'not_found', 'bad_request', 'not_connected', 'unsupported', 'internal', 'outbound']) expect(typeof c.error[code], `${f} ${code}`).toBe('string')
    }
  })
})
