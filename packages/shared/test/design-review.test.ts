import { describe, expect, it } from 'vitest'
import { DESIGN_REVIEW_ANSWER_MAX, designAgreements, DesignReviewAnswerInput, DesignReviewSettleInput, DesignReviewRunnerInput, isDesignApproval, mergeReviews, type DesignReviewBody } from '../src/index.js'

const q = (n: number, o: Partial<{ question: string; ask: string; state: 'open' | 'checking' | 'resolved'; resolution: string | null }> = {}) => ({ n, question: `Q${n}`, ask: `Q${n}`, state: 'open' as const, resolution: null, ...o })

describe('design review (docs/design/design-review-qa.md)', () => {
  it('is for the approval of a design only', () => {
    const t = { key: 'approve-design', type: 'approval', role: 'SA' }
    expect(isDesignApproval(t)).toBe(true)
    expect(isDesignApproval({ ...t, key: 'approve-ui', workspace: 'design' })).toBe(true)
    expect(isDesignApproval({ ...t, key: 'approve-release' })).toBe(false)
    expect(isDesignApproval({ ...t, type: 'review' })).toBe(false)
    expect(isDesignApproval({ ...t, role: 'REQUESTER' })).toBe(false)
  })

  it('hands on what is settled, the decisions, and what is still open as asked now', () => {
    const md = designAgreements({ decisions: ['Use REST'], questions: [q(1, { state: 'resolved', resolution: 'Five\n years' }), q(2, { ask: 'Which one?' }), q(3, { state: 'checking' })] }, 'en')
    expect(md).toBe('### Settled questions\n\n- **Q1** → Five years\n\n### Design decisions to follow\n\n- Use REST\n\n### Not settled yet (ask the team first, do not guess)\n\n- Which one?\n- Q3')
    expect(designAgreements({ decisions: ['ใช้ REST'], questions: [] }, 'th')).toBe('### การตัดสินใจในแบบที่ต้องทำตาม\n\n- ใช้ REST')
    expect(designAgreements({ decisions: [' '], questions: [] }, 'th')).toBe('')
  })

  it('adds the runner\'s findings to the review, marked and without repeats', () => {
    const risk = (title: string) => ({ title, detail: '', area: 'data' as const, severity: 'minor' as const, source: '' })
    const b = (o: Partial<DesignReviewBody>): DesignReviewBody => ({ summary: 'S', clear: [], risks: [], decisions: [], missing: [], confidence: 'high', ...o })
    const own = b({ risks: [risk('Double booking')], decisions: ['Use REST'] })
    const runner = b({ summary: 'R', risks: [risk('double  booking'), risk('No index')], decisions: ['use rest', 'Keep the table'] })
    expect(mergeReviews(own, runner)).toEqual(b({ risks: [risk('Double booking'), { ...risk('No index'), byRunner: true }], decisions: ['Use REST', 'Keep the table'] }))
    expect(mergeReviews(null, runner)?.risks.every((r) => r.byRunner)).toBe(true)
    expect(mergeReviews(own, null)).toBe(own)
    expect(mergeReviews(null, null)).toBeNull()
  })

  it('the note to a runner is optional', () => {
    expect(DesignReviewRunnerInput.parse({})).toEqual({ note: '' })
  })

  it('refuses an empty or over-long answer or conclusion', () => {
    expect(DesignReviewAnswerInput.safeParse({ answer: '  ' }).success).toBe(false)
    expect(DesignReviewAnswerInput.safeParse({ answer: 'x'.repeat(DESIGN_REVIEW_ANSWER_MAX + 1) }).success).toBe(false)
    expect(DesignReviewSettleInput.parse({ resolution: ' yes ' })).toEqual({ resolution: 'yes' })
  })
})
