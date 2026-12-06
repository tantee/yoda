import type { TaskInput, WorkflowTemplateDef } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { checklistCases, checklistCounts, checklistText, parseTestCases } from '../app/utils/testCases'
import { pruneInputs, removeTask, renameTask } from '../app/utils/workflowEditor'

const input = (text: string, kind: TaskInput['kind'] = 'test-cases'): TaskInput =>
  ({ templateTaskKey: 'draft-tests', kind, title: { th: 'ร่างกรณีทดสอบ', en: 'Draft test cases' }, executor: 'ai', result: { text, attachmentIds: [] }, attachments: [] })

describe('parseTestCases', () => {
  it('reads list items, headings and table rows that start with a case id, first occurrence kept', () => {
    const text = [
      '# Test cases',
      '- **TC-1**: Log in with a valid account',
      '  1. open the page',
      '2) TC 2 – Wrong password shows an error [UAT]',
      '### TC-3. Lab results do not repeat',
      '| TC-4 | Export to PDF | expected |',
      '- TC-1: duplicate',
      'Not a case: TC-9 is mentioned in passing',
    ].join('\n')
    expect(parseTestCases(text)).toEqual([
      { id: 'TC-1', title: 'Log in with a valid account', uat: false },
      { id: 'TC-2', title: 'Wrong password shows an error', uat: true },
      { id: 'TC-3', title: 'Lab results do not repeat', uat: false },
      { id: 'TC-4', title: 'Export to PDF', uat: false },
    ])
    expect(parseTestCases('no cases here')).toEqual([])
  })
})

describe('checklistCases', () => {
  const text = '- TC-1: a\n- TC-2: b [UAT]'
  it('staff check every case of the test-case input; a requester the [UAT] ones', () => {
    expect(checklistCases([input('x', 'requirements'), input(text)], false).map(c => c.id)).toEqual(['TC-1', 'TC-2'])
    expect(checklistCases([input(text)], true).map(c => c.id)).toEqual(['TC-2'])
    expect(checklistCases([input('- TC-1: a')], true).map(c => c.id)).toEqual(['TC-1'])
    expect(checklistCases([input(text, 'design')], false)).toEqual([])
  })
})

describe('checklistText', () => {
  it('writes a summary, a table and the comment; pipes in notes are escaped', () => {
    const marks = [
      { id: 'TC-1', title: 'a', status: 'pass' as const, note: '' },
      { id: 'TC-2', title: 'b', status: 'fail' as const, note: 'error | 500' },
    ]
    expect(checklistCounts(marks)).toEqual({ pass: 1, fail: 1, notRun: 0, failed: ['TC-2'] })
    const text = checklistText(marks, ' see the video ', { summary: 'S', head: ['Case', 'Result', 'Notes'], status: { pass: 'Pass', fail: 'Fail', 'not-run': 'Not run' } })
    expect(text).toBe('S\n\n| Case | Result | Notes |\n| --- | --- | --- |\n| TC-1: a | Pass |  |\n| TC-2: b | Fail | error \\| 500 |\n\nsee the video')
    expect(checklistText([], 'only', { summary: 'S', head: ['a', 'b', 'c'], status: { pass: '', fail: '', 'not-run': '' } })).toBe('only')
  })
})

describe('workflow editor inputs', () => {
  const def = (): WorkflowTemplateDef => ({
    key: 'x-a', name: { th: 'a', en: 'a' }, weight: 3, policyTags: [],
    steps: [
      { key: 's1', name: { th: 's', en: 's' }, tasks: [{ key: 'req', type: 'human', role: 'BA', title: { th: 'r', en: 'r' }, instructions: { th: '', en: '' }, dependsOn: [] }] },
      { key: 's2', name: { th: 's', en: 's' }, tasks: [
        { key: 'tests', type: 'human', role: 'QC', title: { th: 't', en: 't' }, instructions: { th: '', en: '' }, dependsOn: [], inputs: ['req'] },
        { key: 'code', type: 'human', role: 'DEV', title: { th: 'c', en: 'c' }, instructions: { th: '', en: '' }, dependsOn: [], inputs: ['req', 'tests'] },
      ] },
    ],
  }) as WorkflowTemplateDef
  it('renames inputs with the task, and drops inputs a removed task or step leaves dangling', () => {
    const d = def()
    renameTask(d, 'req', 'requirements')
    expect(d.steps[1]!.tasks[1]!.inputs).toEqual(['requirements', 'tests'])
    removeTask(d, 1, 'tests')
    expect(d.steps[1]!.tasks[0]!.inputs).toEqual(['requirements'])
    d.steps.splice(0, 1)
    pruneInputs(d)
    expect(d.steps[0]!.tasks[0]!.inputs).toBeUndefined()
  })
  it('an input that moved to a later step is dropped', () => {
    const d = def()
    d.steps.reverse()
    pruneInputs(d)
    expect(d.steps[0]!.tasks[1]!.inputs).toEqual(['tests'])
  })
})
