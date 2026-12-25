import { describe, expect, it } from 'vitest'
import { expectedResultFor } from '../src/handoffs.js'
import { checkResult, extractResultJson, settleProposal, type StoredProposal, templateData, VIEW_FIELD_GUIDE } from '../src/outside-results.js'
import { TaskViewData } from '../src/task-views.js'

/** 1.86: results made outside Yoda, pasted back (docs/design/code-agent-handoff.md §14.3, D15-D17). */

const TASK = '11111111-2222-4333-8444-555555555555'
const fence = (o: unknown) => `Here is the result.\n\n\`\`\`yoda-result\n${JSON.stringify(o, null, 2)}\n\`\`\`\n\nThanks!`
const bundle = (o: Record<string, unknown>) => ({ schema: 'yoda-result/1', taskId: TASK, ...o })

const form = (view: Parameters<typeof expectedResultFor>[0]['view']) => expectedResultFor({ type: 'human', view })
const story = (ac: number) => ({ id: 'US-1', role: 'ward nurse', want: 'to see the bed list', so: 'I can plan rounds', ac: Array.from({ length: ac }, (_, i) => ({ id: `AC-1.${i + 1}`, text: `criterion ${i + 1}` })) })

describe('extractResultJson', () => {
  it('reads a fenced yoda-result block, a fenced json block, a plain JSON fence, or bare JSON', () => {
    expect(extractResultJson(fence({ a: 1 }))).toBe('{\n  "a": 1\n}')
    expect(extractResultJson('text\n```json\n{"schema": "yoda-result/1"}\n```')).toBe('{"schema": "yoda-result/1"}')
    expect(extractResultJson('```json\n{"other": 1}\n```')).toBe('{"other": 1}')
    expect(extractResultJson('```\n{"a": 2}\n```')).toBe('{"a": 2}')
    expect(extractResultJson('```\nnot json\n```')).toBeNull()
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
    expect(checkResult(form('design'), fence(bundle({ data: design })), { taskId: TASK, view: 'design' })).toMatchObject({ ok: true, warnings: [], data: { sections: [{ verdict: null }] } })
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

describe('pasted JSON shapes (1.117.10)', () => {
  it('raw ResultBundle works for form and text; missing taskId is allowed', () => {
    const req = form('requirements')
    const rawBundle = JSON.stringify(bundle({ data: { view: 'requirements', version: 1, stories: [story(2)] }, text: 'raw bundle' }))
    const r = checkResult(req, rawBundle, { taskId: TASK, view: 'requirements' })
    expect(r).toMatchObject({ ok: true, text: 'raw bundle' })
    expect(r.data).toMatchObject({ view: 'requirements', stories: [{ id: 'US-1' }] })
    const noTask = JSON.stringify({ schema: 'yoda-result/1', data: { view: 'requirements', version: 1, stories: [story(2)] }, text: 'no id' })
    expect(checkResult(req, noTask, { taskId: TASK, view: 'requirements' })).toMatchObject({ ok: true, text: 'no id' })
    const text = expectedResultFor({ type: 'human', view: 'text' })
    expect(checkResult(text, JSON.stringify(bundle({ text: 'Text from raw bundle' })), { taskId: TASK, view: 'text' })).toMatchObject({ ok: true, text: 'Text from raw bundle' })
  })

  it('fenced json bundle: schema marker required for a ResultBundle; bare data/{data} accepted without it', () => {
    const req = form('requirements')
    const jsonFence = `Answer:\n\`\`\`json\n${JSON.stringify(bundle({ data: { view: 'requirements', version: 1, stories: [story(2)] }, text: 'fenced bundle' }))}\n\`\`\``
    expect(checkResult(req, jsonFence, { taskId: TASK, view: 'requirements' })).toMatchObject({ ok: true, text: 'fenced bundle' })
    const wrap = { data: { view: 'requirements', version: 1, stories: [story(2)] }, text: 'wrap notes' }
    expect(checkResult(req, `\`\`\`json\n${JSON.stringify(wrap)}\n\`\`\``, { taskId: TASK, view: 'requirements' })).toMatchObject({ ok: true, text: 'wrap notes' })
    const bad = checkResult(req, `\`\`\`json\n${JSON.stringify({ schema: 'yoda-result/2', data: { view: 'requirements', version: 1 } })}\n\`\`\``, { taskId: TASK, view: 'requirements' })
    expect(bad.blocking.map((b) => b.key)).toEqual(['bundle'])
    // Without the schema marker a text task keeps the JSON as its text, not a bundle's text field.
    const text = expectedResultFor({ type: 'human', view: 'text' })
    const t = checkResult(text, '```json\n{"text":"inner","other":1}\n```', { taskId: TASK, view: 'text' })
    expect(t).toMatchObject({ ok: true, text: '{"text":"inner","other":1}' })
  })

  it('raw and fenced bare form data, with or without view/version', () => {
    const req = form('requirements')
    expect(checkResult(req, JSON.stringify({ view: 'requirements', version: 1, stories: [story(2)] }), { taskId: TASK, view: 'requirements' })).toMatchObject({ ok: true })
    expect(checkResult(req, JSON.stringify({ view: 'requirements', stories: [story(2)] }), { taskId: TASK, view: 'requirements' })).toMatchObject({ ok: true })
    expect(checkResult(req, JSON.stringify({ stories: [story(2)], outOfScope: [], openQuestions: [] }), { taskId: TASK, view: 'requirements' })).toMatchObject({ ok: true })
    expect(checkResult(req, `\`\`\`json\n${JSON.stringify({ stories: [story(2)] })}\n\`\`\``, { taskId: TASK, view: 'requirements' })).toMatchObject({ ok: true })
    expect(checkResult(req, `\n\n\`\`\`\n${JSON.stringify({ view: 'requirements', stories: [story(2)] })}\n\`\`\``, { taskId: TASK, view: 'requirements' })).toMatchObject({ ok: true })
  })

  it('multiple fences: yoda-result wins; json/plain candidates are scanned', () => {
    const req = form('requirements')
    const md = `Example:\n\`\`\`bash\nls\n\`\`\`\n\`\`\`json\n{"note":"not a form"}\n\`\`\`\n\`\`\`yoda-result\n${JSON.stringify(bundle({ data: { view: 'requirements', version: 1, stories: [story(2)] }, text: 'from yoda' }))}\n\`\`\``
    expect(checkResult(req, md, { taskId: TASK, view: 'requirements' })).toMatchObject({ ok: true, text: 'from yoda' })
    const multi = `\`\`\`json\n{"not":"form"}\n\`\`\`\n\`\`\`json\n${JSON.stringify({ view: 'requirements', version: 1, stories: [story(2)] })}\n\`\`\``
    expect(checkResult(req, multi, { taskId: TASK, view: 'requirements' })).toMatchObject({ ok: true })
  })

  it('malformed or wrong shape blocks with a clear reason', () => {
    const req = form('requirements')
    const malformed = checkResult(req, '```json\n{ broken }\n```', { taskId: TASK, view: 'requirements' })
    expect(malformed.ok).toBe(false)
    expect(malformed.blocking[0]).toMatchObject({ key: 'bad_json' })
    expect(malformed.blocking[0]!.en).toContain('not valid JSON')
    const rawMalformed = checkResult(req, '{"stories": [', { taskId: TASK, view: 'requirements' })
    expect(rawMalformed.blocking[0]).toMatchObject({ key: 'bad_json' })
    const wrongView = checkResult(req, JSON.stringify({ view: 'test-cases', version: 1, cases: [] }), { taskId: TASK, view: 'requirements' })
    expect(wrongView.blocking[0]).toMatchObject({ key: 'wrong_view' })
    expect(wrongView.blocking[0]!.en).toContain('requirements')
    const fieldsWrongView = checkResult(req, JSON.stringify({ cases: [] }), { taskId: TASK, view: 'requirements' })
    expect(fieldsWrongView.blocking[0]).toMatchObject({ key: 'wrong_view' })
    expect(checkResult(req, JSON.stringify({ text: 'only notes' }), { taskId: TASK, view: 'requirements' }).blocking.map((b) => b.key)).toEqual(['no_data'])
    expect(checkResult(req, '{}', { taskId: TASK, view: 'requirements' }).blocking.map((b) => b.key)).toEqual(['no_data'])
    const array = checkResult(req, '[1,2]', { taskId: TASK, view: 'requirements' })
    expect(array.ok).toBe(false)
    expect(array.blocking[0]).toMatchObject({ key: 'shape' })
    const wrongTask = checkResult(req, JSON.stringify(bundle({ taskId: 'other-task', data: { view: 'requirements', version: 1, stories: [story(2)] } })), { taskId: TASK, view: 'requirements' })
    expect(wrongTask.blocking.map((b) => b.key)).toEqual(['wrong_task'])
  })

  it('text task: plain Markdown and bare JSON stay text', () => {
    const text = expectedResultFor({ type: 'human', view: 'text' })
    expect(checkResult(text, '## Notes\n\n- plain markdown', { taskId: TASK, view: 'text' })).toMatchObject({ ok: true, text: '## Notes\n\n- plain markdown' })
    const bare = '{"summary":"Done","items":[1,2]}'
    expect(checkResult(text, bare, { taskId: TASK, view: 'text' })).toMatchObject({ ok: true, text: bare })
    const arr = '["a","b"]'
    expect(checkResult(text, arr, { taskId: TASK, view: 'text' })).toMatchObject({ ok: true, text: arr })
    expect(checkResult(text, '```json\n{"summary":"Done"}\n```', { taskId: TASK, view: 'text' })).toMatchObject({ ok: true, text: '{"summary":"Done"}' })
    const prose = 'Report:\n\n```json\n{"example":1}\n```\n\nDone.'
    expect(checkResult(text, prose, { taskId: TASK, view: 'text' })).toMatchObject({ ok: true, text: prose.trim() })
  })

  it('decision: bare form data is wrapped and attestations are cleared', () => {
    const review = expectedResultFor({ type: 'review', view: 'code-review' })
    const r = checkResult(review, JSON.stringify({ view: 'code-review', version: 1, checks: ['design', 'tests'], comments: [{ file: 'a.ts', line: 2, text: 'fix' }] }), { taskId: TASK, view: 'code-review' })
    expect(r.ok).toBe(true)
    expect(r.data).toMatchObject({ view: 'code-review', checks: [], comments: [{ text: 'fix' }] })
    expect(r.notes.map((n) => n.key)).toEqual(['attestations_cleared', 'decide_in_yoda'])
    const design = expectedResultFor({ type: 'approval', view: 'design' })
    const d = checkResult(design, JSON.stringify({ data: { view: 'design', version: 1, sections: [{ key: 'overview', verdict: 'ok', comment: 'fine' }] } }), { taskId: TASK, view: 'design' })
    expect(d.ok).toBe(true)
    expect(d.data).toMatchObject({ sections: [{ key: 'overview', verdict: null, comment: 'fine' }] })
    expect(d.notes.map((n) => n.key)).toContain('attestations_cleared')
    expect(d.notes.map((n) => n.key)).toContain('decide_in_yoda')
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


describe('1.123.1: what only a person can say never warns and is never filled from outside', () => {
  const read = (type: 'human' | 'review' | 'approval', data: Record<string, unknown>) => {
    const view = data.view as TaskViewData['view']
    return checkResult(expectedResultFor({ type, view }), fence(bundle({ data: { version: 1, ...data } })), { taskId: TASK, view })
  }
  const items = [{ text: 'Bed list', ok: true }]

  it.each([
    ['review', { view: 'code-review', checks: ['design', 'tests', 'noPatientData', 'pipeline'] }, { checks: [] }],
    ['approval', { view: 'design', sections: [{ key: 'api', verdict: 'no', comment: 'no paging' }] }, { sections: [{ key: 'api', verdict: null, comment: 'no paging' }] }],
    ['review', { view: 'approval', reason: 'risk' }, { reason: null }],
    ['approval', { view: 'acceptance', items, tried: true }, { items: [{ text: 'Bed list', ok: false }], tried: false }],
    ['human', { view: 'acceptance', items, tried: true }, { items: [{ text: 'Bed list', ok: false }], tried: false }],
  ] as const)('%s %o', (type, data, kept) => {
    const r = read(type, data)
    expect(r).toMatchObject({ ok: true, warnings: [], data: kept })
    expect(r.notes.map((n) => n.key)).toContain('attestations_cleared')
  })

  it('what the result itself must hold still warns, in a decision too', () => {
    expect(read('review', { view: 'intake', fields: [{ key: 'who', label: 'Who', value: '' }] }).warnings.map((w) => w.key)).toEqual(['check:fields'])
    expect(read('human', { view: 'verify', cases: [{ id: 'TC-1', status: 'not-run' }] }).warnings.map((w) => w.key)).toEqual(['check:run'])
    expect(read('human', { view: 'deploy', steps: [{ text: 'Migrate' }] }).warnings.map((w) => w.key)).toEqual(['check:steps'])
  })

  it('the template and the guide ask for nothing that is taken out, and the template still fits the form', () => {
    const at = '2026-12-14T10:00:00+07:00'
    const of = (d: Record<string, unknown>) => templateData(TaskViewData.parse({ version: 1, ...d }))
    expect(of({ view: 'code-review' })).toEqual({ view: 'code-review', version: 1, comments: [] })
    expect(of({ view: 'design', sections: [{ key: 'api' }] })).toEqual({ view: 'design', version: 1, sections: [{ key: 'api', comment: '' }], diagram: null })
    expect(of({ view: 'acceptance', items })).toEqual({ view: 'acceptance', version: 1, items: [{ text: 'Bed list' }] })
    expect(of({ view: 'approval' })).toBeNull()
    expect(of({ view: 'deploy', steps: [{ text: 's', doneAt: at }] })).toMatchObject({ steps: [{ doneAt: at }] })
    for (const d of [{ view: 'code-review' }, { view: 'design', sections: [{ key: 'api' }] }, { view: 'acceptance', items }]) expect(TaskViewData.safeParse(of(d)).success).toBe(true)
    expect(VIEW_FIELD_GUIDE['code-review']).not.toContain('data.checks')
    expect(VIEW_FIELD_GUIDE.design).not.toContain('`verdict`')
    expect(VIEW_FIELD_GUIDE.acceptance).not.toContain('data.tried')
  })

  it('a waiting result from an earlier version: its ticks go, with the note that says so', () => {
    const waiting: StoredProposal = { id: 'x', linkId: 'l', postedAt: '', data: null, text: 'a', files: [], warnings: [], notes: [] }
    const data = TaskViewData.parse({ view: 'acceptance', version: 1, items, tried: true })
    const p = settleProposal({ ...waiting, data, warnings: [{ key: 'check:tried', th: '', en: '' }] })
    expect(p).toMatchObject({ needsReason: false, warnings: [], data: { items: [{ ok: false }], tried: false } })
    expect(p.notes.map((n) => n.key)).toEqual(['attestations_cleared'])
    // Text only: nothing to settle.
    expect(settleProposal(waiting)).toMatchObject({ needsReason: false, notes: [] })
  })
})
