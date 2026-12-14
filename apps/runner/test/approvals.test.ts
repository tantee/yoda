import { describe, expect, it } from 'vitest'
import { denialMessage } from '../src/approvals.js'

describe('what the agent is told when nobody answered (1.82.0)', () => {
  it('gives a clear answer and a way on, never another question', () => {
    for (const status of ['expired', 'pending'] as const) {
      const m = denialMessage({ status, decidedBy: null, note: null } as never)
      expect(m).toMatch(/^Not approved in time/)
      expect(m).toContain('yoda-check')
      expect(m).toContain('await_approval')
      expect(m).toMatch(/Do not ask about it with ask_human/)
    }
  })
})
