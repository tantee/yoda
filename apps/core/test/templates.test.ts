import { it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { WorkflowTemplateDef, validateTemplate, executorFor } from '@yoda/shared'

const load = (name: string) =>
  WorkflowTemplateDef.parse(
    JSON.parse(readFileSync(fileURLToPath(new URL(`../src/workflow/templates/${name}.json`, import.meta.url)), 'utf8')),
  )

for (const name of ['software-change', 'bug-fix', 'defect']) {
  it(`${name} is valid`, () => {
    const def = load(name)
    expect(def.key).toBe(name)
    expect(validateTemplate(def)).toEqual([])
  })
  it(`${name}: approval/review tasks are human-executed`, () => {
    for (const task of load(name).steps.flatMap((s) => s.tasks)) {
      if (task.type === 'approval' || task.type === 'review') {
        expect(executorFor(task.type)).toBe('human')
      }
    }
  })
}
it('software-change step keys', () => {
  expect(load('software-change').steps.map((s) => s.key)).toEqual(['intake', 'ba', 'sa', 'dev', 'qc', 'close'])
})

it('ai tasks carry the expected capabilities', () => {
  const caps = (n: string) =>
    Object.fromEntries(load(n).steps.flatMap((s) => s.tasks).filter((t) => t.type === 'ai').map((t) => [t.key, t.capability]))
  expect(caps('software-change')).toEqual({
    'explore-existing': 'agent', 'draft-design': 'draft-text', implement: 'code-change', 'draft-tests': 'draft-text',
  })
  expect(caps('bug-fix')).toEqual({ investigate: 'agent', implement: 'code-change', 'draft-tests': 'draft-text' })
  // 1.94.0: the BA step is one workspace task the AI drafts when it starts (no separate draft or questions task).
  for (const n of ['new-feature', 'software-change']) {
    const ba = load(n).steps.find((s) => s.key === 'ba')!
    expect(ba.tasks.map((t) => t.key), n).toEqual(['clarify-requirements', n === 'new-feature' ? 'signoff-scope' : 'approve-requirements'])
    expect(ba.tasks[0], n).toMatchObject({ type: 'human', role: 'BA', dependsOn: [], produces: 'requirements', workspace: 'requirements', aiDraft: true })
  }
  // The defect template is human-only, so it works unchanged in noAi projects.
  expect(caps('defect')).toEqual({})
})
