import { describe, expect, it } from 'vitest'
import { checkWorkflow, diffWorkflows, effectiveTypeFloors, starterWorkflow, withoutOptional, workflowProblems, type WorkflowTemplateDef } from '../src/index.js'

const name = (th: string) => ({ th, en: th })
const starter = () => starterWorkflow('team-flow', name('งานทีม'))
const codes = (def: WorkflowTemplateDef, locked: string[] = []) => checkWorkflow(def, { lockedTags: locked as never }).map((p) => p.code)

describe('checkWorkflow', () => {
  it('passes the starter', () => {
    expect(codes(starter())).toEqual([])
  })

  it('refuses optional first or last steps and skip rules on required parts', () => {
    const d = starter()
    d.steps[0]!.optional = true
    d.steps[2]!.optional = true
    d.steps[1]!.skipWhen = [{ fact: 'no-repository' }]
    expect(codes(d)).toEqual(expect.arrayContaining(['optional_first_step', 'optional_last_step', 'skip_not_optional', 'no_requester_close']))
  })

  it('needs a requester or PM approval at the end, also when optional tasks are skipped', () => {
    const d = starter()
    d.steps[2]!.tasks[0]!.optional = true
    d.steps[2]!.tasks[0]!.skipWhen = [{ fact: 'priority', in: ['low'] }]
    expect(codes(d)).toContain('no_requester_close')
  })

  it('keeps locked tags and the department floors of the request types served', () => {
    const d = starter()
    expect(codes(d, ['access'])).toContain('locked_tag_removed')
    d.intake = { step: 'intake', types: [{ type: 'document', label: name('เอกสาร'), fields: [{ key: 'what', label: name('อะไร'), kind: 'text', required: true, choices: [] }] }] }
    const floors = effectiveTypeFloors({ requestTypeFloors: { document: ['patient-data'] }, hidden: [] })
    expect(workflowProblems(d, floors).map((p) => p.code)).toContain('request_type_floor')
    expect(floors.access).toEqual(['access'])
  })

  it('warns, without refusing, about roles nobody holds, and refuses unknown presets', () => {
    const d = starter()
    d.steps[1]!.tasks.push({ key: 'look', type: 'ai', role: 'SA', capability: 'agent', agent: { preset: 'nope', goal: name('ดู'), web: true }, title: name('ดู'), instructions: name('ดู'), dependsOn: [] })
    const ps = checkWorkflow(d, { lockedTags: [], presets: ['explore'], staffedRoles: ['PM', 'DEV'] })
    expect(ps.find((p) => p.code === 'unknown_preset')?.severity).toBe('error')
    expect(ps.find((p) => p.code === 'role_unstaffed')).toMatchObject({ severity: 'warning', params: { role: 'SA' } })
  })

  it('withoutOptional removes optional steps and tasks', () => {
    const d = starter()
    d.steps[1]!.optional = true
    expect(withoutOptional(d).steps.map((s) => s.key)).toEqual(['intake', 'close'])
  })
})

describe('diffWorkflows', () => {
  it('names added, removed and changed steps and tasks', () => {
    const a = starter()
    const b = structuredClone(a)
    b.steps[1]!.tasks[0]!.role = 'QC'
    b.steps.splice(2, 0, { key: 'check', name: name('ตรวจ'), tasks: [{ key: 'qc', type: 'review', role: 'QC', title: name('ตรวจ'), instructions: name('ตรวจ'), dependsOn: [] }] })
    b.steps[0]!.tasks.pop()
    b.steps[0]!.tasks.push({ key: 'accept2', type: 'approval', role: 'PM', title: name('รับ'), instructions: name('รับ'), dependsOn: [] })
    const kinds = diffWorkflows(a, b).map((c) => `${c.kind}:${c.task ?? c.step}`)
    expect(kinds).toEqual(expect.arrayContaining(['task_changed:do', 'step_added:check', 'task_removed:accept', 'task_added:accept2']))
    expect(diffWorkflows(a, a)).toEqual([])
  })
})
