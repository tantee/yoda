import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { checkWorkflow, taskInputKeys, taskOutput, validateTemplate, workflowProblems, WorkflowTemplateDef as Def, type TemplateTask, type WorkflowTemplateDef } from '../src/index.js'

const dir = new URL('../../../apps/core/src/workflow/templates/', import.meta.url)
const builtins = readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => Def.parse(JSON.parse(readFileSync(new URL(f, dir), 'utf8'))))
const byKey = (k: string) => builtins.find((d) => d.key === k)!
const tasksOf = (d: WorkflowTemplateDef) => d.steps.flatMap((s) => s.tasks.map((t) => ({ step: s.key, t })))
const find = (d: WorkflowTemplateDef, key: string) => tasksOf(d).find((x) => x.t.key === key)!

describe('task inputs: validation', () => {
  const base = (): WorkflowTemplateDef => structuredClone(byKey('new-feature'))
  it('the built-ins pass, with no errors and no warnings', () => {
    for (const d of builtins) {
      expect(workflowProblems(d), d.key).toEqual([])
      expect(checkWorkflow(d, { lockedTags: [] }).filter((p) => p.code === 'code_without_inputs'), d.key).toEqual([])
    }
  })
  it('refuses an input of a later step, of itself, unknown, already a dependency or twice', () => {
    const d = base()
    const explore = find(d, 'explore-existing').t
    explore.inputs = ['implement', 'explore-existing', 'nope']
    const review = find(d, 'review-feasibility').t
    review.inputs = ['design-system', 'clarify-requirements', 'clarify-requirements']
    const codes = workflowProblems(d).map((p) => [p.code, p.task, p.params?.input])
    expect(codes).toEqual(
      expect.arrayContaining([
        ['bad_input', 'explore-existing', 'implement'],
        ['input_self', 'explore-existing', 'explore-existing'],
        ['bad_input', 'explore-existing', 'nope'],
        ['input_duplicate', 'review-feasibility', 'design-system'],
        ['input_duplicate', 'review-feasibility', undefined],
      ]),
    )
  })
  it('a code task that reads nothing is a warning in the editor, never a seed error', () => {
    const d = base()
    const impl = find(d, 'implement').t
    delete impl.inputs
    expect(checkWorkflow(d, { lockedTags: [] }).find((p) => p.code === 'code_without_inputs')).toMatchObject({ severity: 'warning', task: 'implement' })
    expect(validateTemplate(d)).toEqual([])
  })
})

describe('task inputs: what each built-in task reads', () => {
  it('new-feature: design, code, tests, review, verify and UAT read the requirements, design and test cases', () => {
    const d = byKey('new-feature')
    const keys = (k: string) => taskInputKeys(d, find(d, k).step, k)
    expect(keys('draft-design')).toEqual(['explore-existing', 'clarify-requirements'])
    // 1.92.0: the design is the SA's design-system task (worked in the design workspace), after the AI's draft.
    expect(keys('design-system')).toEqual(['draft-design', 'clarify-requirements', 'explore-existing'])
    expect(keys('implement')).toEqual(['clarify-requirements', 'design-system', 'explore-existing', 'draft-tests'])
    expect(keys('draft-tests')).toEqual(['clarify-requirements', 'design-system'])
    expect(keys('review-code')).toEqual(['implement', 'design-system', 'draft-tests'])
    expect(keys('verify')).toEqual(['deploy-test', 'draft-tests', 'clarify-requirements'])
    expect(keys('uat')).toEqual(['verify', 'draft-tests', 'clarify-requirements'])
    expect(keys('accept-delivery')).toEqual(['clarify-requirements'])
  })
  it('every built-in code change reads the test cases, and a test-case producer exists before or beside it', () => {
    for (const d of builtins) {
      for (const { step, t } of tasksOf(d).filter((x) => x.t.capability === 'code-change')) {
        const keys = taskInputKeys(d, step, t.key)
        expect(keys.length, `${d.key}/${t.key}`).toBeGreaterThan(0)
        const producers = tasksOf(d).filter((x) => x.t.produces === 'test-cases').map((x) => x.t.key)
        if (producers.length) expect(keys.some((k) => producers.includes(k)), `${d.key}/${t.key}`).toBe(true)
      }
    }
  })
  it('a requester task reads only the requirements and the test cases through its inputs', () => {
    for (const d of builtins) {
      for (const { t } of tasksOf(d).filter((x) => x.t.role === 'REQUESTER')) {
        for (const k of t.inputs ?? []) expect(['requirements', 'test-cases'], `${d.key}/${t.key} <- ${k}`).toContain(taskOutput(d, find(d, k).t))
      }
    }
  })
})

describe('task inputs: the fallback', () => {
  /**
   * new-feature as it was before inputs (no `inputs`, no `produces`): what in-flight items keep (D8). From its 1.93
   * version (the BA step with the AI draft and the questions task, before 1.94.0 made it one workspace task).
   */
  const legacy = (): WorkflowTemplateDef => {
    const d = Def.parse(JSON.parse(readFileSync(new URL('../../../apps/core/test/fixtures/workflow-1.93/new-feature.json', import.meta.url), 'utf8')))
    for (const s of d.steps) for (const t of s.tasks as TemplateTask[]) (delete t.inputs, delete t.produces)
    return d
  }
  it('an AI task with no inputs of its own reads the earlier key outputs; a code change the test cases too', () => {
    const d = legacy()
    expect(taskInputKeys(d, 'dev', 'implement')).toEqual(['draft-requirements', 'clarify-requirements', 'draft-design', 'draft-tests'])
    expect(taskInputKeys(d, 'dev', 'draft-tests')).toEqual(['draft-requirements', 'clarify-requirements', 'draft-design'])
    expect(taskInputKeys(d, 'sa', 'explore-existing')).toEqual(['draft-requirements', 'clarify-requirements'])
    expect(taskInputKeys(d, 'ba', 'draft-requirements')).toEqual([])
    // People's tasks keep what they had: only their dependencies.
    expect(taskInputKeys(d, 'qc', 'deploy-test')).toEqual([])
  })
  it('a definition that declares key outputs uses only those (no legacy keys)', () => {
    const d = legacy()
    find(d, 'draft-design').t.produces = 'design'
    expect(taskInputKeys(d, 'dev', 'implement')).toEqual(['draft-design'])
    expect(taskOutput(d, find(d, 'clarify-requirements').t)).toBeNull()
  })
})
