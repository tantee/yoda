import type { Proposal } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { settleProposals } from '../app/utils/proposalsLoad'

const p = (id: string) => ({ id, kind: 'raise_discussion', summary: 'ยืนยันการเปิดประเด็นพูดคุย' }) as unknown as Proposal
const ok = <T>(value: T): PromiseSettledResult<T> => ({ status: 'fulfilled', value })
const failed = (reason: unknown): PromiseSettledResult<never> => ({ status: 'rejected', reason })

describe('chat proposal cards (1.50.1)', () => {
  it('a failing /me/todo no longer drops the proposals: the cards keep their content', () => {
    const r = settleProposals(ok([p('a'), p('b')]), failed({ statusCode: 400, data: { error: 'validation' } }))
    expect(Object.keys(r.byId!)).toEqual(['a', 'b'])
    expect(r.decidable).toBeUndefined()
    expect(r.failure).toBeNull()
    expect(r.todoFailure).toMatchObject({ statusCode: 400 })
  })
  it('a failing proposal list is the cards\' failure; the decide list still updates', () => {
    const err = { statusCode: 500, data: { error: 'internal', requestId: '0b6c3f0e-6f5c-4d4b-9a51-2f6a2b0c9d11' } }
    const r = settleProposals(failed(err), ok({ proposals: [p('a')] }))
    expect(r.byId).toBeUndefined()
    expect(r.decidable).toEqual(['a'])
    expect(r.failure).toBe(err)
  })
  it('both loaded', () => {
    const r = settleProposals(ok([p('a')]), ok({ proposals: [p('a')] }))
    expect(r).toEqual({ byId: { a: p('a') }, decidable: ['a'], failure: null, todoFailure: null })
  })
})
