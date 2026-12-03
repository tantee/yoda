import { describe, expect, it } from 'vitest'
import { globsOverlap, InfraChangeRevise, InfraChangeState, INFRA_CHANGE_FINAL_STATES, prodPathOverlaps } from '../src/index.js'

describe('globsOverlap (a test-like glob must not reach production files)', () => {
  it.each([
    ['envs/**', 'envs/prod/**', true],
    ['**/*.tf', 'envs/prod/main.tf', true],
    ['envs/*/main.tf', 'envs/prod/**', true],
    ['**/prod/*', 'envs/prod/x.tf', true],
    ['envs/te?t/**', 'envs/test/*.tf', true],
    ['a/**/c', 'a/c', true],
    ['envs/test/**', 'envs/prod/**', false],
    ['envs/test/*.tf', 'envs/prod/**', false],
    ['modules/**', 'envs/prod/**', false],
    ['a/*', 'a/b/c', false],
  ])('%s and %s: %s', (a, b, want) => {
    expect(globsOverlap(a, b)).toBe(want)
    expect(globsOverlap(b, a)).toBe(want)
  })

  it('lists the test-like globs of a repository that overlap its production globs', () => {
    const repoId = '00000000-0000-4000-8000-000000000001'
    const other = '00000000-0000-4000-8000-000000000002'
    const codePaths = [
      { repoId, environment: 'test' as const, paths: ['envs/test/**', 'envs/**'] },
      { repoId, environment: 'prod' as const, paths: ['envs/prod/**'] },
      { repoId: other, environment: 'test' as const, paths: ['envs/**'] },
    ]
    expect(prodPathOverlaps({ codePaths })).toEqual([{ repoId, environment: 'test', glob: 'envs/**', prodGlob: 'envs/prod/**' }])
  })
})

describe('infra change review fixes', () => {
  it('merged_unapproved is a final state, never done', () => {
    expect(InfraChangeState.options).toContain('merged_unapproved')
    expect(INFRA_CHANGE_FINAL_STATES).toContain('merged_unapproved')
  })

  it('a revise sets urgency again with its own reason', () => {
    expect(InfraChangeRevise.parse({ note: 'use 8G' })).toEqual({ note: 'use 8G', urgent: false })
    expect(() => InfraChangeRevise.parse({ note: 'use 8G', urgent: true })).toThrow()
    expect(InfraChangeRevise.parse({ note: 'use 8G', urgent: true, urgentReason: 'the clinic opens soon' }).urgent).toBe(true)
  })
})
