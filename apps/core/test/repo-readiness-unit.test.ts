import { PIPELINE_GRACE_MS } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { headPipelineOf } from '../src/gitlab/host.js'
import { combineReadiness, mrReadiness, noPipelineConfirmed, pipelineKnown, type MrFacts } from '../src/work/repo-order.js'

// 1.79.2: readiness for the work that waits across repositories comes from the pipeline of the merge request's current
// head. Seen live: a backend merge request whose three pipelines failed (before the server ran 1.79) read "ready",
// because a pipeline Yoda never recorded ("none") counted as "no CI" once the grace period passed.

const HEAD = '704a6637'.padEnd(40, '0')
const now = new Date('2026-12-13T10:00:00Z')
const ago = (ms: number) => new Date(now.getTime() - ms)
const mr = (o: Partial<MrFacts> = {}): MrFacts => ({
  state: 'opened',
  draft: false,
  hasConflicts: false,
  pipeline: 'success',
  createdAt: ago(24 * 3600_000),
  headSha: HEAD,
  pipelineSha: HEAD,
  pipelineShaAt: ago(3600_000),
  pipelineCheckedAt: ago(3600_000),
  ...o,
})

describe('merge request readiness (1.79.2)', () => {
  it('a pipeline Yoda never read is "checking", never ready, however old the merge request', () => {
    const never = mr({ pipeline: 'none', pipelineSha: null, pipelineShaAt: null, pipelineCheckedAt: null })
    expect(pipelineKnown(never)).toBe(false)
    expect(mrReadiness(never, now)).toBe('pipeline_checking')
    // A state recorded before 1.79.2 without its commit is not trusted either, green or red.
    expect(mrReadiness(mr({ pipeline: 'success', pipelineSha: null }), now)).toBe('pipeline_checking')
  })

  it('only the current head counts: a push makes the earlier pipeline unknown', () => {
    expect(mrReadiness(mr({ pipelineSha: 'f'.repeat(40) }), now)).toBe('pipeline_checking')
    expect(mrReadiness(mr({ pipelineSha: HEAD.toUpperCase() }), now)).toBe('ready')
    // A merge request recorded without its head (GitLab before 1.14) trusts a state read for some commit.
    expect(mrReadiness(mr({ headSha: null }), now)).toBe('ready')
  })

  it('reads the head pipeline: failed, running, green', () => {
    expect(mrReadiness(mr({ pipeline: 'failed' }), now)).toBe('pipeline_failed')
    expect(mrReadiness(mr({ pipeline: 'canceled' }), now)).toBe('pipeline_failed')
    expect(mrReadiness(mr({ pipeline: 'running' }), now)).toBe('pipeline_running')
    expect(mrReadiness(mr({ pipeline: 'pending' }), now)).toBe('pipeline_running')
    expect(mrReadiness(mr({ pipeline: 'success' }), now)).toBe('ready')
  })

  it('"no pipeline" is ready only when the host said so again after the grace period', () => {
    // Read once, just after the push: a pipeline may not be created yet.
    const once = mr({ pipeline: 'none', pipelineShaAt: ago(60_000), pipelineCheckedAt: ago(60_000) })
    expect(noPipelineConfirmed(once)).toBe(false)
    expect(mrReadiness(once, now)).toBe('pipeline_waiting')
    // Long after, without a second read: still waiting (the first read alone proves nothing).
    expect(mrReadiness(mr({ pipeline: 'none', pipelineShaAt: ago(3 * PIPELINE_GRACE_MS), pipelineCheckedAt: ago(3 * PIPELINE_GRACE_MS) }), now)).toBe('pipeline_waiting')
    // Read again a grace period later: no CI for this branch.
    const twice = mr({ pipeline: 'none', pipelineShaAt: ago(2 * PIPELINE_GRACE_MS), pipelineCheckedAt: ago(PIPELINE_GRACE_MS - 1000) })
    expect(noPipelineConfirmed(twice)).toBe(true)
    expect(mrReadiness(twice, now)).toBe('ready')
    // The grace counts from the merge request's opening too.
    expect(noPipelineConfirmed(mr({ pipeline: 'none', createdAt: ago(60_000), pipelineShaAt: ago(2 * PIPELINE_GRACE_MS), pipelineCheckedAt: now }))).toBe(false)
  })

  it('draft, conflict and merged come before the pipeline; a repository shows its worst open merge request', () => {
    const never = { pipelineSha: null }
    expect(mrReadiness(mr({ ...never, draft: true }), now)).toBe('draft')
    expect(mrReadiness(mr({ ...never, hasConflicts: true }), now)).toBe('conflict')
    expect(mrReadiness(mr({ ...never, state: 'merged' }), now)).toBe('merged')
    expect(combineReadiness([mr(), mr(never)], now)).toBe('pipeline_checking')
    expect(combineReadiness([mr(never), mr({ pipeline: 'running' })], now)).toBe('pipeline_running')
    expect(combineReadiness([mr(never), mr({ pipeline: 'failed' })], now)).toBe('pipeline_failed')
  })
})

describe("GitLab's head pipeline (1.79.2)", () => {
  it('maps the head pipeline of the merge request; says nothing when GitLab did not answer it', () => {
    expect(headPipelineOf({ sha: HEAD, head_pipeline: { status: 'failed' } })).toEqual({ pipeline: 'failed' })
    expect(headPipelineOf({ sha: HEAD, head_pipeline: { status: 'manual' } })).toEqual({ pipeline: 'pending' })
    expect(headPipelineOf({ sha: HEAD, head_pipeline: { status: 'success' } })).toEqual({ pipeline: 'success' })
    expect(headPipelineOf({ sha: HEAD, head_pipeline: null })).toEqual({ pipeline: 'none' })
    expect(headPipelineOf({ sha: HEAD })).toEqual({})
    expect(headPipelineOf({ sha: null, head_pipeline: null })).toEqual({})
    expect(headPipelineOf({ sha: HEAD, head_pipeline: { status: 'something-new' } })).toEqual({})
  })
})
