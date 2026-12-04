import { describe, expect, it } from 'vitest'
import { KeptSessionsInput, renderDigest, ReviewCommentQuery, reviewFeedback, RunSessionReport, SendReviewCommentsInput, splitDigest, SubmitInput } from '../src/index.js'

describe('session digest (D8)', () => {
  it('takes the last valid digest out of the final message', () => {
    const text = [
      'Fixed the booking date.',
      '<!--yoda-digest {"decided": "old", "tried": "", "open": ""}-->',
      'More notes.',
      '<!--yoda-digest {"decided": "Clinic calendar", "tried": "Fixed list", "open": "Weekends"}-->',
      '<!--yoda-digest not json-->',
    ].join('\n')
    const { text: rest, digest } = splitDigest(text)
    expect(digest).toEqual({ decided: 'Clinic calendar', tried: 'Fixed list', open: 'Weekends' })
    expect(rest).toBe('Fixed the booking date.\n\nMore notes.')
    expect(rest).not.toContain('yoda-digest')
  })

  it('an empty or missing digest is none', () => {
    expect(splitDigest('Done.')).toEqual({ text: 'Done.', digest: null })
    expect(splitDigest('Done.\n<!--yoda-digest {"decided": "", "tried": "", "open": ""}-->').digest).toBeNull()
  })

  it('renders only the parts given', () => {
    expect(renderDigest({ decided: 'A', tried: '', open: 'C' })).toBe('- Decided: A\n- Still open: C')
  })

  it('submit_result takes the session; ids are safe', () => {
    expect(SubmitInput.parse({ runId: '0b6e8a0e-5f0e-4a8f-9f6f-111111111111', text: 'x', session: { id: 'abc-123', kept: true } }).session).toEqual({ id: 'abc-123', kept: true })
    expect(RunSessionReport.safeParse({ id: '../etc', kept: true }).success).toBe(false)
    expect(KeptSessionsInput.parse({ kept: ['a'] })).toEqual({ kept: ['a'], dropped: [] })
  })
})

describe('review comments as feedback (D10)', () => {
  it('lists each comment with its file and line, after the note', () => {
    expect(
      reviewFeedback(
        [
          { author: 'somchai', body: ' Use an index ', path: 'src/a.ts', line: 12 },
          { author: 'malee', body: 'Rename it', path: 'src/b.ts', line: null },
          { author: 'malee', body: 'Looks fine otherwise', path: null, line: null },
        ],
        'Before release',
      ),
    ).toBe(
      [
        'Before release',
        'Code review comments to address (3):',
        '- [src/a.ts:12] somchai: Use an index',
        '- [src/b.ts] malee: Rename it',
        '- [general] malee: Looks fine otherwise',
      ].join('\n'),
    )
  })
})

describe('review comments API (review of #112)', () => {
  it('a send names each comment with the version shown', () => {
    const id = '00000000-0000-4000-8000-000000000001'
    expect(SendReviewCommentsInput.safeParse({ comments: [{ id, version: 2 }] }).success).toBe(true)
    expect(SendReviewCommentsInput.safeParse({ comments: [{ id }] }).success).toBe(false)
    expect(SendReviewCommentsInput.safeParse({ ids: [id] }).success).toBe(false)
  })
  it('lists a page of open comments by default; at most 100 a page', () => {
    expect(ReviewCommentQuery.parse({})).toEqual({ state: 'open', members: 'all', limit: 20, offset: 0 })
    expect(ReviewCommentQuery.parse({ state: 'done', members: 'only', limit: '50', offset: '20' })).toEqual({ state: 'done', members: 'only', limit: 50, offset: 20 })
    expect(ReviewCommentQuery.safeParse({ limit: 101 }).success).toBe(false)
  })
})
