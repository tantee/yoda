import { describe, expect, it } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { checkWorkflow, CUSTOM_KEY_PREFIX, diffWorkflows, floorApprovalKeys, WorkflowKey, WorkflowTemplateDef as Def, effectiveTypeFloors, starterWorkflow, withoutOptional, workflowProblems, type WorkflowTemplateDef } from '../src/index.js'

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

  it('send-back edges (1.42): only to earlier steps, each once, and survive the schema', () => {
    const d = starter()
    const [first, middle, last] = d.steps.map((s) => s.key) as [string, string, string]
    d.steps[2]!.sendBackTo = [middle, first]
    d.steps[2]!.maxSendBacks = 2
    expect(codes(d)).toEqual([])
    expect(Def.parse(d).steps[2]).toMatchObject({ sendBackTo: [middle, first], maxSendBacks: 2 })
    d.steps[1]!.sendBackTo = [last, 'nope', first, first]
    expect(codes(d)).toEqual(expect.arrayContaining(['send_back_not_earlier', 'duplicate_send_back']))
    expect(checkWorkflow(d, { lockedTags: [] }).filter((p) => p.code === 'send_back_not_earlier').map((p) => p.params?.to)).toEqual([last, 'nope'])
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

describe('security review of PR #101', () => {
  const dir = new URL('../../../apps/core/src/workflow/templates/', import.meta.url)
  const builtins = readdirSync(dir).map((f) => Def.parse(JSON.parse(readFileSync(new URL(f, dir), 'utf8'))))
  it('custom keys live in their own namespace, which no built-in key enters', () => {
    expect(WorkflowKey.safeParse('x-pharmacy').success).toBe(true)
    expect(WorkflowKey.safeParse('bug-fix').success).toBe(false)
    expect(WorkflowKey.safeParse('pharmacy').success).toBe(false)
    for (const d of builtins) expect(d.key.startsWith(CUSTOM_KEY_PREFIX), d.key).toBe(false)
  })
  it('every built-in keeps its floors with approvals after the work, outside intake', () => {
    const keys = Object.fromEntries(builtins.map((d) => [d.key, [...floorApprovalKeys(d)].sort()]))
    expect(keys['software-change']).toEqual(['approve-release', 'close'])
    expect(keys['bug-fix']).toEqual(['approve-release', 'close-bug'])
    expect(keys['access-request']).toEqual(['approve-access'])
    for (const d of builtins) {
      expect(workflowProblems(d), d.key).toEqual([])
      // No intake (first step) PM approval ever counts for a floor: the AI may complete those.
      for (const t of d.steps[0]!.tasks) if (t.role === 'PM') expect(floorApprovalKeys(d).has(t.key), `${d.key} ${t.key}`).toBe(false)
    }
  })
})
