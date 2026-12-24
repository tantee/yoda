import { describe, expect, it } from 'vitest'
import { AI_DRAFT_VIEWS, aiDraftView, suggestedViewData, TASK_VIEWS, TaskViewData, viewChecks } from '../src/index.js'

const at = '2026-12-24T03:00:00.000Z'

describe('suggestedViewData: an AI never fills what only a person can say', () => {
  it('takes out results, verdicts, ticks and times, and keeps the words', () => {
    const id = '3f2b8c1e-0000-4000-8000-000000000001'
    expect(suggestedViewData(TaskViewData.parse({ view: 'verify', version: 1, cases: [{ id: 'TC-1', title: 'a', status: 'pass', note: 'how', evidence: [id], defects: [id] }] }))).toEqual({
      view: 'verify', version: 1, cases: [{ id: 'TC-1', title: 'a', status: 'not-run', note: 'how' }],
    })
    expect(suggestedViewData(TaskViewData.parse({ view: 'design', version: 1, sections: [{ key: 'api', verdict: 'ok', comment: 'c' }] }))).toMatchObject({ sections: [{ key: 'api', verdict: null, comment: 'c' }] })
    expect(suggestedViewData(TaskViewData.parse({ view: 'code-review', version: 1, checks: ['tests', 'pipeline'], comments: [{ file: 'a.ts', line: 3, text: 'x' }] }))).toMatchObject({ checks: [], comments: [{ file: 'a.ts', line: 3, text: 'x' }] })
    expect(suggestedViewData(TaskViewData.parse({ view: 'deploy', version: 1, steps: [{ text: 's', doneAt: at }], rollback: { reason: 'r', at } }))).toMatchObject({ steps: [{ text: 's', doneAt: null }], rollback: null })
    expect(suggestedViewData(TaskViewData.parse({ view: 'acceptance', version: 1, items: [{ text: 'i', ok: true }], tried: true }))).toMatchObject({ items: [{ text: 'i', ok: false }], tried: false })
    expect(suggestedViewData(TaskViewData.parse({ view: 'approval', version: 1, reason: 'risk' }))).toMatchObject({ reason: null })
  })

  it('so no check a person makes is met by a suggestion', () => {
    const review = suggestedViewData(TaskViewData.parse({ view: 'code-review', version: 1, checks: ['design', 'tests', 'noPatientData', 'pipeline'] }))
    expect(viewChecks(review).some((c) => c.done)).toBe(false)
  })
})

it('aiDraftView: fields for work forms, text for approvals, acceptance, answers and plain tasks', () => {
  expect(TASK_VIEWS.filter((v) => !aiDraftView(v))).toEqual(['text', 'questions', 'approval', 'acceptance'])
  expect(TASK_VIEWS.filter((v) => aiDraftView(v)).sort()).toEqual([...AI_DRAFT_VIEWS].sort())
})
