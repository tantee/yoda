import { describe, expect, it } from 'vitest'
import {
  BUILT_TASK_VIEWS,
  TASK_VIEWS,
  cleanViewData,
  composeResultText,
  emptyViewData,
  intakeChipsFromText,
  safeUrl,
  stampDeploy,
  TaskViewData,
  testCasesFromRequirements,
  uncoveredCriteria,
  viewChecks,
  viewHasForm,
  viewText,
  TemplateTask,
  type RequirementsData,
} from '../src/index.js'

const REQS: RequirementsData = {
  view: 'requirements',
  version: 1,
  stories: [
    { id: 'US-1', role: 'ผู้ป่วย', want: 'นัดเอง', so: 'ไม่ต้องโทร', ac: [{ id: 'AC-1.1', text: 'เสนอวันว่าง 3 วัน' }, { id: 'AC-1.2', text: '' }] },
    { id: 'US-2', role: 'ผู้ป่วย', want: 'ยกเลิกนัด', so: '', ac: [{ id: 'AC-2.1', text: 'ยกเลิกได้ก่อน 24 ชม.' }] },
  ],
  outOfScope: [],
  openQuestions: [],
}

describe('phase C views', () => {
  it('has a form for every view but the text box', () => {
    expect(BUILT_TASK_VIEWS).toEqual(TASK_VIEWS.filter((v) => v !== 'text'))
    for (const v of TASK_VIEWS) expect(viewHasForm(v)).toBe(v !== 'text')
    for (const v of BUILT_TASK_VIEWS) {
      const empty = emptyViewData(v)
      expect(empty?.view).toBe(v)
      expect(TaskViewData.parse(empty)).toEqual(empty)
    }
  })

  it('writes intake chips and only the gaps to ask', () => {
    const data = TaskViewData.parse({ view: 'intake', version: 1, fields: [{ key: 'system', label: 'System', value: 'OPD\nbooking' }], gaps: [{ text: 'How many clinics?' }, { text: 'skip', ask: false }] })
    expect(viewText(data, 'en')).toBe('### Request summary\n\n- **System**: OPD booking\n\n### To ask the requester\n\n- How many clinics?')
    expect(viewChecks(data).map((c) => c.done)).toEqual([true, true])
  })

  it('writes design verdicts in section order and the diagram as arrows', () => {
    const data = TaskViewData.parse({
      view: 'design',
      version: 1,
      sections: [{ key: 'risks', verdict: 'no', comment: '' }, { key: 'overview', verdict: 'ok' }],
      diagram: { nodes: [{ id: 'B1', label: 'A' }, { id: 'B2', label: 'B' }], edges: [{ from: 'B1', to: 'B2' }] },
    })
    expect(viewText(data, 'en')).toBe('### Design review\n\n- **Overview**: Feasible\n- **Risks**: Not feasible\n\n### Diagram\n\n- A → B')
    const checks = viewChecks(data)
    expect(checks.find((c) => c.key === 'verdicts')?.done).toBe(false)
    expect(checks.find((c) => c.key === 'comments')?.done).toBe(false)
  })

  it('writes test cases as the table the testing checklist reads, and prefills them from criteria', () => {
    const cases = testCasesFromRequirements(REQS)
    expect(cases.map((c) => [c.id, c.title, c.ac])).toEqual([
      ['TC-1', 'เสนอวันว่าง 3 วัน', ['AC-1.1']],
      ['TC-2', 'ยกเลิกได้ก่อน 24 ชม.', ['AC-2.1']],
    ])
    expect(uncoveredCriteria(REQS, cases.slice(0, 1))).toEqual(['AC-2.1'])
    const text = viewText({ view: 'test-cases', version: 1, cases: [{ ...cases[0]!, title: 'a | b', uat: true, expected: 'ok' }] }, 'th')
    expect(text.split('\n')[2]).toBe('| TC-1 | a \\| b [UAT] |  | ok | กลาง | AC-1.1 |')
  })

  it('writes the code review checklist and the comments for the AI, ticks unique', () => {
    const data = cleanViewData(
      TaskViewData.parse({ view: 'code-review', version: 1, checks: ['tests', 'tests'], comments: [{ file: 'a`b.ts', line: 3, text: 'fix' }, { text: ' ' }] }),
      { attachmentIds: [], defectIds: [] },
    )
    expect(data.view === 'code-review' && data.checks).toEqual(['tests'])
    expect(viewText(data, 'en')).toBe('### Checklist\n\n- [ ] Matches the design\n- [x] Has tests\n- [ ] No patient data in logs\n- [ ] Pipeline passed\n\n### Comments to fix\n\n- `a\'b.ts:3` fix')
  })

  it('accepts only http and https links, and writes the runbook with Bangkok times', () => {
    expect(safeUrl('https://ci.example/a?b=1')).toBe('https://ci.example/a?b=1')
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', '//evil.example', 'http//x', ' vbscript:x']) expect(safeUrl(bad)).toBeNull()
    expect(TaskViewData.safeParse({ view: 'deploy', version: 1, links: [{ title: 'x', url: 'javascript:alert(1)' }] }).success).toBe(false)
    const data = TaskViewData.parse({ view: 'deploy', version: 1, steps: [{ text: 'backup', doneAt: '2026-12-07T17:30:00Z' }], rollback: { reason: 'slow', at: '2026-12-07T18:00:00Z' } })
    expect(viewText(data, 'en')).toBe('### Deployment steps\n\n- [x] backup (done 2026-12-08 00:30)\n\n### Rolled back (2026-12-08 01:00)\n\nslow')
    expect(viewChecks(data).map((c) => c.key)).toEqual(['steps', 'rollback'])
  })

  it('writes what was delivered and whether it was tried', () => {
    const data = TaskViewData.parse({ view: 'acceptance', version: 1, items: [{ text: 'booking', ok: true }, { text: 'reminder' }] })
    expect(composeResultText(data, 'thanks', 'en', 'approve')).toBe('### What was delivered\n\n- [x] booking\n- [ ] reminder (not yet)\n\nNot tried yet\n\nthanks')
    expect(viewChecks(data).every((c) => !c.done)).toBe(true)
  })

  it('keeps only evidence from the result’s files and the item’s defects', () => {
    const [a, b, d] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()]
    const data = TaskViewData.parse({ view: 'verify', version: 1, cases: [{ id: 'TC-1', status: 'fail', note: 'x', evidence: [a, b, a], defects: [d, crypto.randomUUID()] }, { id: 'TC-2', status: 'pass' }] })
    const clean = cleanViewData(data, { attachmentIds: [a], defectIds: [d] })
    expect(clean.view === 'verify' && clean.cases).toEqual([
      { id: 'TC-1', title: '', status: 'fail', note: 'x', evidence: [a], defects: [d] },
      { id: 'TC-2', title: '', status: 'pass', note: '' },
    ])
    expect(viewText(clean, 'en')).toContain('| TC-1 | Fail | x (1 evidence file(s) · 1 defect(s)) |')
  })

  it('reads the chips of a confirmed intake summary', () => {
    const text = [
      'ผู้ป่วยอยากนัดเองผ่าน LINE',
      'ประเภท / Type: ขอระบบใหม่ / New system\nความเร่งด่วน / Urgency: ปกติ / normal',
      'ระบบที่เกี่ยวข้อง / System:\n> นัดหมาย OPD\n> และ LINE OA',
      'ผู้ใช้ / Users:\n(ผู้ขอไม่ทราบ / not known)',
      'ไฟล์แนบ / Files: a.png',
      '(สรุปโดยผู้ช่วย AI และผู้ขอยืนยันแล้ว / Summarised by the AI assistant and confirmed by the requester.)',
      'สรุปบทสนทนาก่อนหน้า (AI) / Earlier conversation summary (AI):\nหัวข้อ / Topic: x',
    ].join('\n\n')
    expect(intakeChipsFromText(text, 'th')).toEqual([
      { key: 'type', label: 'ประเภท', value: 'ขอระบบใหม่ / New system' },
      { key: 'urgency', label: 'ความเร่งด่วน', value: 'ปกติ / normal' },
      { key: 'system', label: 'ระบบที่เกี่ยวข้อง', value: 'นัดหมาย OPD\nและ LINE OA' },
      { key: 'users', label: 'ผู้ใช้', value: '' },
    ])
    expect(intakeChipsFromText('just prose: no fields here', 'en')).toEqual([])
  })

  it('lets a template turn the AI briefing off', () => {
    const base = { key: 'x', type: 'human', role: 'BA', title: { th: 'x', en: 'x' }, instructions: { th: 'x', en: 'x' }, dependsOn: [] }
    expect(TemplateTask.parse({ ...base, briefing: false }).briefing).toBe(false)
    expect(TemplateTask.safeParse({ ...base, briefing: true }).success).toBe(false)
  })

  it('keeps a half-filled done-when item or example in the other language, drops empty ones, and caps their length', () => {
    const base = { key: 'x', type: 'human', role: 'BA', title: { th: 'x', en: 'x' }, instructions: { th: 'x', en: 'x' }, dependsOn: [] }
    const t = TemplateTask.parse({ ...base, checklist: [{ th: 'มีเทสต์', en: '' }, { th: ' ', en: '' }, { en: 'Logged' }], example: { th: '', en: 'Like this' } })
    expect(t.checklist).toEqual([{ th: 'มีเทสต์', en: 'มีเทสต์' }, { th: 'Logged', en: 'Logged' }])
    expect(t.example).toEqual({ th: 'Like this', en: 'Like this' })
    expect(TemplateTask.parse({ ...base, example: { th: '', en: '' } }).example).toBeUndefined()
    expect(TemplateTask.safeParse({ ...base, checklist: [{ th: 'x'.repeat(301), en: '' }] }).success).toBe(false)
    expect(TemplateTask.safeParse({ ...base, example: { th: 'x'.repeat(2001), en: '' } }).success).toBe(false)
    expect(TemplateTask.parse(TemplateTask.parse({ ...base, checklist: [{ th: 'a', en: 'b' }] })).checklist).toEqual([{ th: 'a', en: 'b' }])
  })

  it('stamps runbook times on the server: kept while ticked, now when newly ticked or the rollback changes', () => {
    const old = '2026-12-07T01:00:00.000Z'
    const now = '2026-12-07T02:00:00.000Z'
    const prev = TaskViewData.parse({ view: 'deploy', version: 1, steps: [{ text: 'a', doneAt: old }, { text: 'b', doneAt: old }], rollback: { reason: 'slow', at: old } })
    if (prev.view !== 'deploy') throw new Error('deploy')
    const forged = '2020-01-01T00:00:00.000Z'
    const next = TaskViewData.parse({ view: 'deploy', version: 1, steps: [{ text: 'a', doneAt: forged }, { text: 'b', doneAt: null }, { text: 'c', doneAt: forged }], rollback: { reason: 'slow', at: forged } })
    if (next.view !== 'deploy') throw new Error('deploy')
    const out = stampDeploy(next, prev, now)
    expect(out.steps.map((x) => x.doneAt)).toEqual([old, null, now])
    expect(out.rollback).toEqual({ reason: 'slow', at: old })
    expect(stampDeploy({ ...next, rollback: { reason: 'slower', at: forged } }, prev, now).rollback?.at).toBe(now)
    expect(stampDeploy(next, null, now).steps.map((x) => x.doneAt)).toEqual([now, null, now])
  })

  it('keeps the first of each test case id, and writes [UAT] only from the case’s own flag', () => {
    const data = cleanViewData(
      TaskViewData.parse({ view: 'test-cases', version: 1, cases: [{ id: 'TC-1', title: 'a [UAT]' }, { id: ' tc-1', title: 'b' }] }),
      { attachmentIds: [], defectIds: [] },
    )
    expect(data.view === 'test-cases' && data.cases.map((c) => c.title)).toEqual(['a [UAT]'])
    expect(viewText(data, 'en')).not.toContain('[UAT]')
  })
})
