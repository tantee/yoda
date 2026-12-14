import { describe, expect, it } from 'vitest'
import { expectedResultFor } from '../src/handoffs.js'
import { checkResult, extractResultJson } from '../src/outside-results.js'

/** 1.86: results made outside Yoda, pasted back (docs/design/code-agent-handoff.md §14.3, D15-D17). */

const TASK = '11111111-2222-4333-8444-555555555555'
const fence = (o: unknown) => `Here is the result.\n\n\`\`\`yoda-result\n${JSON.stringify(o, null, 2)}\n\`\`\`\n\nThanks!`
const bundle = (o: Record<string, unknown>) => ({ schema: 'yoda-result/1', taskId: TASK, ...o })

const form = (view: Parameters<typeof expectedResultFor>[0]['view']) => expectedResultFor({ type: 'human', view })
const story = (ac: number) => ({ id: 'US-1', role: 'ward nurse', want: 'to see the bed list', so: 'I can plan rounds', ac: Array.from({ length: ac }, (_, i) => ({ id: `AC-1.${i + 1}`, text: `criterion ${i + 1}` })) })

describe('extractResultJson', () => {
  it('reads the fenced yoda-result block, a json block that names the schema, or bare JSON', () => {
    expect(extractResultJson(fence({ a: 1 }))).toBe('{\n  "a": 1\n}')
    expect(extractResultJson('text\n```json\n{"schema": "yoda-result/1"}\n```')).toBe('{"schema": "yoda-result/1"}')
    expect(extractResultJson('```json\n{"other": 1}\n```')).toBeNull()
    expect(extractResultJson('  {"schema":"yoda-result/1"}  ')).toBe('{"schema":"yoda-result/1"}')
    expect(extractResultJson('just words')).toBeNull()
    // A chat window's CRLF line ends.
    expect(extractResultJson('```yoda-result\r\n{"a":2}\r\n```')).toBe('{"a":2}')
  })
})

describe('checkResult per task kind', () => {
  it('requirements (form): kept when it fits the form; the form checks warn (D17)', () => {
    const ok = checkResult(form('requirements'), fence(bundle({ kind: 'form', data: { view: 'requirements', version: 1, stories: [story(2)] }, text: 'Notes' })), { taskId: TASK, view: 'requirements' })
    expect(ok).toMatchObject({ ok: true, warnings: [], blocking: [], text: 'Notes' })
    expect(ok.data).toMatchObject({ view: 'requirements', stories: [{ id: 'US-1' }], outOfScope: [], openQuestions: [] })

    const thin = checkResult(form('requirements'), fence(bundle({ data: { view: 'requirements', version: 1, stories: [story(1)], openQuestions: ['who signs?'] } })), { taskId: TASK, view: 'requirements' })
    expect(thin.ok).toBe(true)
    expect(thin.warnings.map((w) => w.key)).toEqual(['check:ac', 'check:questions'])
  })

  it('a form that does not fit blocks, with where', () => {
    const bad = checkResult(form('test-cases'), fence(bundle({ data: { view: 'test-cases', version: 1, cases: [{ id: '', title: 'x' }] } })), { taskId: TASK, view: 'test-cases' })
    expect(bad.ok).toBe(false)
    expect(bad.blocking[0]).toMatchObject({ key: 'form', path: 'data.cases[0].id' })

    const other = checkResult(form('test-cases'), fence(bundle({ data: { view: 'requirements', version: 1 } })), { taskId: TASK, view: 'test-cases' })
    expect(other.blocking.map((b) => b.key)).toEqual(['wrong_view'])
    expect(checkResult(form('test-cases'), fence(bundle({ text: 'no data' })), { taskId: TASK, view: 'test-cases' }).blocking.map((b) => b.key)).toEqual(['no_data'])
    expect(checkResult(form('test-cases'), 'only prose', { taskId: TASK, view: 'test-cases' }).blocking.map((b) => b.key)).toEqual(['no_block'])
  })

  it('test cases, design, deploy, intake, questions, verify, acceptance: each read by its own form', () => {
    const cases = { view: 'test-cases', version: 1, cases: [{ id: 'TC-1', title: 'Bed list loads', steps: 'Open the ward', expected: 'All beds show' }] }
    expect(checkResult(form('test-cases'), fence(bundle({ data: cases })), { taskId: TASK, view: 'test-cases' })).toMatchObject({ ok: true, warnings: [] })
    const design = { view: 'design', version: 1, sections: [{ key: 'overview', verdict: 'comments', comment: '' }] }
    expect(checkResult(form('design'), fence(bundle({ data: design })), { taskId: TASK, view: 'design' }).warnings.map((w) => w.key)).toEqual(['check:verdicts', 'check:comments'])
    const deploy = { view: 'deploy', version: 1, steps: [{ text: 'Run the migration', doneAt: '2026-12-14T10:00:00+07:00' }], links: [{ title: 'Pipeline', url: 'javascript:alert(1)' }] }
    expect(checkResult(form('deploy'), fence(bundle({ data: deploy })), { taskId: TASK, view: 'deploy' }).blocking[0]).toMatchObject({ key: 'form', path: 'data.links[0].url' })
    const intake = { view: 'intake', version: 1, fields: [{ key: 'what', label: 'What', value: 'A report' }] }
    expect(checkResult(form('intake'), fence(bundle({ data: intake })), { taskId: TASK, view: 'intake' })).toMatchObject({ ok: true, warnings: [] })
    const questions = { view: 'questions', version: 1, answers: [{ question: 'Which wards?', answer: '' }] }
    expect(checkResult(form('questions'), fence(bundle({ data: questions })), { taskId: TASK, view: 'questions' }).warnings.map((w) => w.key)).toEqual(['check:answered'])
    const verify = { view: 'verify', version: 1, cases: [{ id: 'TC-1', title: 'Loads', status: 'fail', note: '' }] }
    expect(checkResult(form('verify'), fence(bundle({ data: verify })), { taskId: TASK, view: 'verify' }).warnings.map((w) => w.key)).toEqual(['check:failNotes'])
    const acceptance = { view: 'acceptance', version: 1, items: [{ text: 'Bed list', ok: true }], tried: true }
    expect(checkResult(form('acceptance'), fence(bundle({ data: acceptance })), { taskId: TASK, view: 'acceptance' })).toMatchObject({ ok: true, warnings: [] })
  })

  it('text: plain Markdown is the whole result; empty text blocks', () => {
    const text = expectedResultFor({ type: 'human', view: 'text' })
    expect(checkResult(text, '## Done\n\nThe server was restarted.', { taskId: TASK, view: 'text' })).toMatchObject({ ok: true, text: '## Done\n\nThe server was restarted.' })
    expect(checkResult(text, fence(bundle({ text: '  ' })), { taskId: TASK, view: 'text' }).blocking.map((b) => b.key)).toEqual(['empty_text'])
  })

  it('files: the template file is a note to attach it on the task page', () => {
    const files = expectedResultFor({ type: 'human', view: 'text', fileTemplate: 'minutes.docx' })
    expect(files.kind).toBe('files')
    const r = checkResult(files, fence(bundle({ text: 'Minutes attached', files: ['minutes.docx'] })), { taskId: TASK, view: 'text' })
    expect(r).toMatchObject({ ok: true, warnings: [], files: ['minutes.docx'] })
    expect(r.notes.map((n) => n.key)).toEqual(['attach_file', 'attach_named'])
  })

  it('decision: the text and the form are prepared outside; the decision is made in Yoda (D16)', () => {
    const decision = expectedResultFor({ type: 'approval', view: 'design' })
    const r = checkResult(decision, fence(bundle({ decision: 'approve', text: 'Looks feasible', data: { view: 'design', version: 1, sections: [] } })), { taskId: TASK, view: 'design' })
    expect(r.ok).toBe(true)
    expect(r.notes.map((n) => n.key)).toEqual(['decide_in_yoda'])
    expect(r).not.toHaveProperty('decision')
    expect(r.text).toBe('Looks feasible')
  })

  it('code is handed back by the CLI; another task, a bad header or bad JSON blocks', () => {
    expect(checkResult(expectedResultFor({ type: 'ai', capability: 'code-change' }), fence(bundle({})), { taskId: TASK, view: null }).blocking.map((b) => b.key)).toEqual(['code_uses_cli'])
    const text = expectedResultFor({ type: 'human', view: 'text' })
    expect(checkResult(text, fence({ schema: 'yoda-result/1', taskId: 'another', text: 'x' }), { taskId: TASK, view: 'text' }).blocking.map((b) => b.key)).toEqual(['wrong_task'])
    expect(checkResult(text, fence({ schema: 'yoda-result/2', text: 'x' }), { taskId: TASK, view: 'text' }).blocking.map((b) => b.key)).toEqual(['bundle'])
    expect(checkResult(text, '```yoda-result\n{ not json }\n```', { taskId: TASK, view: 'text' }).blocking.map((b) => b.key)).toEqual(['bad_json'])
  })
})

describe('security review (1.86.0)', () => {
  it('L6: a paste of thousands of unclosed fences is read in linear time', () => {
    const evil = '```yoda-result\n'.repeat(12000)
    const t0 = performance.now()
    expect(extractResultJson(evil)).toBeNull()
    expect(extractResultJson('```json\n'.repeat(12000) + 'x')).toBeNull()
    expect(performance.now() - t0).toBeLessThan(500)
    // Fences still read as before: the first yoda-result block wins over an earlier json one.
    expect(extractResultJson('```json\n{"schema":"yoda-result/1","a":1}\n```\n```yoda-result\n{"b":2}\n```')).toBe('{"b":2}')
  })

  it('L8: a pasted decision never ticks what the reviewer attests', () => {
    const review = expectedResultFor({ type: 'review', view: 'code-review' })
    const r = checkResult(review, fence(bundle({ text: 'Looks fine', data: { view: 'code-review', version: 1, checks: ['design', 'tests', 'noPatientData', 'pipeline'], comments: [{ file: 'a.ts', line: 3, text: 'rename' }] } })), { taskId: TASK, view: 'code-review' })
    expect(r.ok).toBe(true)
    expect(r.data).toMatchObject({ view: 'code-review', checks: [], comments: [{ text: 'rename' }] })
    expect(r.notes.map((n) => n.key)).toEqual(['attestations_cleared', 'decide_in_yoda'])
    const design = expectedResultFor({ type: 'approval', view: 'design' })
    const d = checkResult(design, fence(bundle({ data: { view: 'design', version: 1, sections: [{ key: 'overview', verdict: 'ok', comment: 'fine' }] } })), { taskId: TASK, view: 'design' })
    expect(d.data).toMatchObject({ sections: [{ key: 'overview', verdict: null, comment: 'fine' }] })
  })
})

