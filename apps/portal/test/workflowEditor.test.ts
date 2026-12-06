import { readFileSync } from 'node:fs'
import { SKIP_FACTS, starterWorkflow, type TemplateTask, type WorkflowTemplateDef } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { reactive } from 'vue'
import {
  customKey,
  floorTaskKeys,
  moveStep,
  moveTask,
  newTask,
  parallelRows,
  problemText,
  removeTask,
  renameTask,
  retype,
  ruleText,
  slugKey,
  uniqueKey,
  workflowErrorText,
} from '../app/utils/workflowEditor'
import en from '../i18n/locales/en.json'
import th from '../i18n/locales/th.json'

const LOCALES = { en, th } as Record<string, Record<string, unknown>>
const lookup = (o: unknown, key: string): unknown => key.split('.').reduce<unknown>((x, k) => (x && typeof x === 'object' ? (x as Record<string, unknown>)[k] : undefined), o)
const t = (key: string, params?: Record<string, unknown>) => `${key}${params ? JSON.stringify(params) : ''}`

function def(): WorkflowTemplateDef {
  const d = starterWorkflow('team-flow', { th: 'ขั้นตอนทีม', en: 'Team flow' })
  d.steps[1]!.tasks = [
    { key: 'a', type: 'human', role: 'DEV', title: { th: 'ก', en: 'A' }, instructions: { th: 'ก', en: 'A' }, dependsOn: [] },
    { key: 'b', type: 'human', role: 'DEV', title: { th: 'ข', en: 'B' }, instructions: { th: 'ข', en: 'B' }, dependsOn: ['a'] },
    { key: 'c', type: 'review', role: 'QC', title: { th: 'ค', en: 'C' }, instructions: { th: 'ค', en: 'C' }, dependsOn: ['b'] },
  ]
  return d
}

describe('workflow editor helpers', () => {
  it('makes keys from words, unique among the taken ones', () => {
    expect(slugKey('Data Export v2')).toBe('data-export-v2')
    expect(slugKey('ขอข้อมูล', 'flow')).toBe('flow')
    expect(uniqueKey('task', ['task', 'task-2'])).toBe('task-3')
    expect(customKey('bug-fix-copy')).toBe('x-bug-fix-copy')
    expect(customKey('x-team-copy')).toBe('x-team-copy')
    expect(customKey('')).toBe('x-workflow')
    expect(newTask(def(), 'approval', { th: 'อนุมัติ', en: 'Approve' }).key).toBe('approve')
  })
  it('keeps dependencies right when tasks are removed, moved and renamed', () => {
    const d = def()
    removeTask(d, 1, 'b')
    expect(d.steps[1]!.tasks.find(x => x.key === 'c')!.dependsOn).toEqual(['a'])
    const m = def()
    moveTask(m, 1, 2, -1) // c before b: c can no longer follow b
    expect(m.steps[1]!.tasks.map(x => x.key)).toEqual(['a', 'c', 'b'])
    expect(m.steps[1]!.tasks[1]!.dependsOn).toEqual([])
    const r = def()
    renameTask(r, 'a', 'prepare')
    expect(r.steps[1]!.tasks[1]!.dependsOn).toEqual(['prepare'])
  })
  it('moving the first step keeps the intake on the first step', () => {
    const d = def()
    d.intake = { step: d.steps[0]!.key, types: [] } as unknown as WorkflowTemplateDef['intake']
    moveStep(d, 0, 1)
    expect(d.intake!.step).toBe(d.steps[0]!.key)
  })
  it('retyping drops what the new type cannot have', () => {
    const ai = { ...def().steps[1]!.tasks[0]!, type: 'ai' as const, capability: 'agent' as const, agent: { preset: 'explore', goal: { th: 'x', en: 'x' }, web: true }, fileTemplate: 'f' }
    const human = retype(ai, 'human')
    expect(human).not.toHaveProperty('capability')
    expect(human).not.toHaveProperty('agent')
    expect(human).not.toHaveProperty('fileTemplate')
    expect(retype({ ...human, role: 'REQUESTER' }, 'review').role).toBe('DEV')
  })
  it('groups tasks into rows that run side by side', () => {
    const s = def().steps[1]!
    s.tasks[1]!.dependsOn = []
    expect(parallelRows(s).map(r => r.map(x => x.key))).toEqual([['a', 'b'], ['c']])
  })
  it('locks the tasks a policy floor rests on', () => {
    const d = def()
    d.policyTags = ['production']
    const close = d.steps[2]!
    close.tasks.push(
      { key: 'qc-ok', type: 'approval', role: 'QC', title: { th: 'QC อนุมัติ', en: 'QC OK' }, instructions: { th: 'x', en: 'x' }, dependsOn: [] },
      { key: 'pm-ok', type: 'approval', role: 'PM', title: { th: 'PM อนุมัติ', en: 'PM OK' }, instructions: { th: 'x', en: 'x' }, dependsOn: [] },
    )
    const locked = floorTaskKeys(d)
    expect(locked.has('qc-ok')).toBe(true)
    expect(locked.has('a')).toBe(false)
    // The editor page passes its reactive copy; cloning a Proxy must not throw (it blanked the page before).
    expect(floorTaskKeys(reactive(d) as WorkflowTemplateDef).has('qc-ok')).toBe(true)
  })
  it('words problems, rules and errors from the editor keys, else the server message', () => {
    expect(problemText({ code: 'policy_floor', severity: 'error', params: { tag: 'production' }, message: 'm' }, t)).toContain('policyTag.production')
    expect(problemText({ code: 'something_new', severity: 'error', message: 'Server words' }, (k) => k)).toBe('Server words')
    expect(ruleText({ fact: 'priority', in: ['low'] }, t)).toContain('priority.low')
    expect(ruleText({ fact: 'no-repository' }, t)).toBe('workflowEditor.rule.no-repository')
    expect(workflowErrorText({ data: { reason: 'workflow_problems', problems: [{ code: 'optional_first_step', severity: 'error', message: 'x' }] } }, (k) => `T:${k}`))
      .toBe('T:workflowEditor.error.workflow_problems: T:workflowEditor.problem.optional_first_step')
  })
  it('every problem code, skip fact and change kind has Thai and English words', () => {
    const shared = ['work.ts', 'workflow-editor.ts'].map(f => readFileSync(new URL(`../../../packages/shared/src/${f}`, import.meta.url), 'utf8')).join('\n')
    const codes = [...new Set([...shared.matchAll(/(?:err\(|code: )'([a-z_]+)'/g)].map(m => m[1]!))]
    expect(codes.length).toBeGreaterThan(20)
    for (const lang of ['th', 'en']) {
      for (const c of codes) expect(typeof lookup(LOCALES[lang], `workflowEditor.problem.${c}`), `${lang} ${c}`).toBe('string')
      for (const f of SKIP_FACTS) expect(typeof lookup(LOCALES[lang], `workflowEditor.fact.${f}`), `${lang} ${f}`).toBe('string')
    }
  })
})

describe('retype and the task view (D3)', () => {
  it('drops a view the new type cannot show', () => {
    const task = { key: 'approve-design', title: { th: 'อนุมัติ', en: 'Approve' }, instructions: { th: '', en: '' }, type: 'approval', role: 'PM', view: 'approval' } as TemplateTask
    expect(retype(task, 'review').view).toBe('approval')
    expect(retype(task, 'human').view).toBeUndefined()
  })
})
