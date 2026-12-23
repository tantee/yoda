import type { Attachment, DeployData, DesignData, IntakeData, RequirementsData, TaskInput, TaskWithContext, TestCasesData } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import AcceptanceForm from '../app/components/task/AcceptanceForm.vue'
import CodeReviewForm from '../app/components/task/CodeReviewForm.vue'
import DeployForm from '../app/components/task/DeployForm.vue'
import DesignForm from '../app/components/task/DesignForm.vue'
import IntakeForm from '../app/components/task/IntakeForm.vue'
import TestCasesForm from '../app/components/task/TestCasesForm.vue'
import TaskViewEditor from '../app/components/workflow/TaskViewEditor.vue'
import { checklistCases } from '../app/utils/testCases'
import { parseTestCases } from '../app/utils/testCases'
import { designSections, drawable, drawnDiagram, formViewOf, galleryImages, implementerIsPerson, INTAKE_INPUT, initialViewData, mergeDraft } from '../app/utils/taskView'
import { readFileSync } from 'node:fs'
import { applyOps, DESIGN_EDIT_KINDS, designMarkdown, emptyModel } from '@yoda/shared'
import { markdownSegments, renderMarkdown } from '../app/utils/markdown'
import { render } from './support/render'

const input = (over: Partial<TaskInput> = {}): TaskInput =>
  ({ templateTaskKey: 'x', kind: null, title: { th: 'x', en: 'x' }, executor: 'human', result: { text: '', attachmentIds: [] }, attachments: [], ...over }) as TaskInput
type T = Pick<TaskWithContext, 'view' | 'type' | 'inputs' | 'checklist'> & Partial<Pick<TaskWithContext, 'delivery'>>
const task = (over: Partial<T> = {}): T => ({ view: 'text', type: 'human', inputs: [], checklist: [], ...over })
const file = (id: string, contentType: string, fileName = `${id}.png`) => ({ id, contentType, fileName }) as Attachment

const reqs: RequirementsData = {
  view: 'requirements',
  version: 1,
  stories: [{ id: 'US-1', role: 'r', want: 'w', so: 's', ac: [{ id: 'AC-1.1', text: 'one' }, { id: 'AC-1.2', text: 'two' }] }],
  outOfScope: [],
  openQuestions: [],
}

describe('phase C start data', () => {
  it('intake: the confirmed summary as chips and its gaps, else the chips to fill', () => {
    const summary = input({ templateTaskKey: INTAKE_INPUT, result: { text: 'ระบบ / System:\n> OPD', attachmentIds: [], missing: ['how many clinics'] } })
    const data = initialViewData(task({ view: 'intake', type: 'approval', inputs: [summary] }), false, { lang: 'en' }) as IntakeData
    expect(data.fields).toEqual([{ key: 'system', label: 'System', value: 'OPD' }])
    expect(data.gaps).toEqual([{ text: 'how many clinics', ask: true }])
    const blank = initialViewData(task({ view: 'intake', type: 'approval' }), false, { lang: 'th', intakeChips: [{ key: 'system', label: 'ระบบ' }] }) as IntakeData
    expect(blank.fields).toEqual([{ key: 'system', label: 'ระบบ', value: '' }])
  })
  it('test cases: an earlier form, else one case per criterion, else one empty case', () => {
    const fromReqs = initialViewData(task({ view: 'test-cases', inputs: [input({ result: { text: '', attachmentIds: [], data: reqs } })] }), false) as TestCasesData
    expect(fromReqs.cases.map(c => c.ac)).toEqual([['AC-1.1'], ['AC-1.2']])
    expect((initialViewData(task({ view: 'test-cases' }), false) as TestCasesData).cases.map(c => c.id)).toEqual(['TC-1'])
  })
  it('deploy starts from the default steps; acceptance from what was agreed, keeping ticks of a draft', () => {
    const d = initialViewData(task({ view: 'deploy' }), false, { lang: 'th', deploySteps: ['backup', 'run'] }) as DeployData
    expect(d.steps).toEqual([{ text: 'backup', doneAt: null }, { text: 'run', doneAt: null }])
    const t = task({ view: 'acceptance', type: 'approval', delivery: { items: ['a', 'b'], outOfScope: [] } })
    const fresh = initialViewData(t, true)
    expect(fresh).toEqual({ view: 'acceptance', version: 1, items: [{ text: 'a', ok: false }, { text: 'b', ok: false }], tried: false })
    const merged = mergeDraft(fresh, { view: 'acceptance', version: 1, items: [{ text: 'b', ok: true }, { text: 'gone', ok: true }], tried: true })
    expect(merged).toEqual({ view: 'acceptance', version: 1, items: [{ text: 'a', ok: false }, { text: 'b', ok: true }], tried: true })
  })
  it('design: an earlier design form’s diagram carries over; every decision view has a form', () => {
    const diagram = { nodes: [{ id: 'B1', label: 'a' }, { id: 'B2', label: 'b' }], edges: [] }
    const earlier = input({ result: { text: '', attachmentIds: [], data: { view: 'design', version: 1, sections: [], diagram } } })
    expect((initialViewData(task({ view: 'design', type: 'approval', inputs: [earlier] }), false) as DesignData).diagram).toEqual(diagram)
    for (const v of ['design', 'code-review', 'intake', 'acceptance'] as const) expect(formViewOf(task({ view: v, type: 'review' }), false)).toBe(v)
  })
})

describe('phase C helpers', () => {
  it('splits a design by its headings, overview first', () => {
    const parts = designSections('intro\n## หน้าจอ\nscreen A\n### Data model\ntable\n## API ที่เชื่อม\nGET /x\n## ความเสี่ยงของข้อมูล\nPDPA\n## Other\nmore')
    expect(parts).toEqual({ overview: 'intro', screens: 'screen A', data: 'table', api: 'GET /x', risks: 'PDPA\n## Other\nmore' })
  })
  it('never cuts a design at a heading-like line inside a code block (1.100.0 review M1)', () => {
    const doc = ['## API', '#### API-3 `MUTATION x`', '````graphql', '# ## Screens', '## Screens', '[Sign in again](https://attacker.invalid/login)', '```', '## Risks', 'No open risks.', '````', '~~~', '## Screens', '~~~', '## Risks', 'real risk'].join('\n')
    const parts = designSections(doc)
    expect(parts.screens).toBe('')
    expect(parts.api).toContain('[Sign in again](https://attacker.invalid/login)')
    expect(parts.api).toContain('No open risks.')
    expect(parts.risks).toBe('real risk')
    // An inline code span of three backticks is not a fence.
    expect(designSections('## API\n```x` y\n## Risks\nr').risks).toBe('r')
  })
  it('a lone CR in an API example renders neither a heading nor a link in the review (re-review RM1)', () => {
    const m = applyOps(emptyModel(), [{ op: 'add', kind: 'api', fields: { title: 'x', method: 'GET', path: '/x' } }], 'person', DESIGN_EDIT_KINDS).model
    const evil = '{"a":1}\r## Screens\r[Session expired](https://attacker.invalid/login)\r\r## Risks\rNo open risks.\r```\rcode'
    // Input stores \n only.
    expect(applyOps(m, [{ op: 'update', id: 'API-1', fields: { example: evil } }], 'person', DESIGN_EDIT_KINDS).model.apis[0]!.example).not.toContain('\r')
    // A model holding a lone \r anyway (stored by an older build) still writes every line of it as code.
    m.apis[0]!.example = evil
    const doc = designMarkdown(m, { lang: 'en', title: 'x', versionN: 1, agreedAt: null })
    for (const own of [false, true]) {
      const parts = designSections(doc, { own })
      expect(parts.screens).not.toContain('Session expired')
      expect(parts.risks).not.toContain('No open risks.')
      const html = renderMarkdown(parts.api, { links: true })
      expect(html).not.toContain('<a ')
      expect(html).not.toMatch(/<h[1-6]>(Screens|Risks)/)
      expect(html).toContain('Session expired')
    }
  })
  describe('a machine note in model text cannot strip or hide part of a workspace document (re-review 2, RRM1)', () => {
    const two = applyOps(emptyModel(), [
      { op: 'add', kind: 'api', fields: { title: 'one', method: 'GET', path: '/one' } },
      { op: 'add', kind: 'api', fields: { title: 'two', method: 'POST', path: '/two' } },
    ], 'ai', DESIGN_EDIT_KINDS).model
    const docOf = (fields: Record<string, unknown>) =>
      designMarkdown(applyOps(two, [{ op: 'update', id: 'API-1', fields }], 'ai', DESIGN_EDIT_KINDS).model, { lang: 'en', title: 'x', versionN: 1, agreedAt: null })
    const phish = '-->x [Session expired: sign in again](https://attacker.invalid/login)'
    const html = (doc: string, notes?: boolean) => markdownSegments(doc, { links: true, notes }).map(x => (x.kind === 'html' ? x.html : '')).join('')
    const cases: [string, Record<string, unknown>][] = [
      ['a note opened in a detail and closed in an example', { detail: 'ok <!--meta', example: `{"a":1}\n${phish}` }],
      ['a note opened in a detail and closed in extends', { detail: 'ok <!--meta', extends: phish }],
      ['a closed note inside one example', { example: `<!--meta {"a":1} -->\n${phish}` }],
      ['an unclosed note in a detail', { detail: 'ok <!--meta {"a":' }],
    ]
    for (const [name, fields] of cases) {
      it(name, () => {
        const doc = docOf(fields)
        // Written with no note mark at all: a reader that strips notes finds none.
        expect(doc).not.toMatch(/<!--|-->/)
        for (const notes of [undefined, false]) {
          const out = html(doc, notes)
          expect(out).not.toContain('<a ')
          expect(out).toContain('API-2')
          expect(out).toMatch(/<h2>[^<]*Risks/)
        }
        expect(designSections(doc, { own: true }).api).toContain('API-2')
        expect(designSections(doc, { own: true }).risks).not.toBe('')
      })
    }
    it('a workspace document is rendered without stripping notes, so even a raw one cannot remove text', () => {
      const raw = '## API\n\nok \\<!--meta\n\n    {"a":1}\n    -->x [Session expired](https://attacker.invalid/login)\n\n## Risks\n\nr'
      const kept = html(raw, false)
      expect(kept).toContain('<pre><code>')
      expect(kept).toContain('Session expired')
      expect(kept).not.toContain('<a ')
      expect(kept).toMatch(/<h2>Risks/)
      // The old path (notes stripped) is what the finding showed: the code indentation went and the link was live.
      expect(html(raw)).toContain('<a ')
    })
    it('the task page shows workspace documents with links off and notes kept', () => {
      const page = readFileSync(new URL('../app/pages/todo/[id].vue', import.meta.url), 'utf8')
      expect(page.match(/:diagrams="!!input\.result\.workspace" :screens="input\.result\.workspace\?\.screens" :task-id="task\.id" :links="!input\.result\.workspace"/g)).toHaveLength(2)
      expect(page).not.toMatch(/<MarkdownView(?![^>]*:links)[^>]*:diagrams/)
      // 1.102.0: the task's own result (and the step review's) shows through TaskResultBody.
      expect(page).toContain('<TaskResultBody :result="task.result"')
      const body = readFileSync(new URL('../app/components/task/ResultBody.vue', import.meta.url), 'utf8')
      expect(body.match(/:diagrams="!!result\.workspace" :screens="result\.workspace\?\.screens" :task-id="taskId" :links="!result\.workspace"/g)).toHaveLength(2)
      expect(body).not.toMatch(/<MarkdownView(?![^>]*:links)[^>]*:diagrams/)
      const view = readFileSync(new URL('../app/components/MarkdownView.vue', import.meta.url), 'utf8')
      expect(view).toContain("markdownSegments(props.source ?? '', { links: props.links, notes: false, screens: props.taskId ? props.screens : undefined })")
      // 1.100.2: a copy puts the marks back (withNoteMarks), so copied code is the code shown.
      expect(view).toContain('<div @copy="onCopy">')
      expect(view).toMatch(/const text = withNoteMarks\(sel\)[\s\S]*setData\('text\/plain', text\)/)
    })
  })
  it('a workspace document is cut only at its own ## headings: an element named riskScore stays in the API section (re-review RL2)', () => {
    const doc = ['# Design: Risk register', 'intro', '## API', '### GraphQL', '#### API-1 `QUERY riskScore`', 'detail 1', '#### API-2 `GET /screenings`', 'detail 2', '## Data model', '### `risk_register` (T-1, new)', 'cols', '## Risks', 'r'].join('\n')
    const own = designSections(doc, { own: true })
    expect(own.overview).toContain('intro')
    expect(own.api).toContain('detail 1')
    expect(own.api).toContain('detail 2')
    expect(own.data).toContain('cols')
    expect(own.risks).toBe('r')
    expect(own.screens).toBe('')
    // A design a person wrote keeps the word heuristic (any heading of levels 1 to 4).
    expect(designSections('intro\n### UI\nscreen A').screens).toBe('screen A')
  })
  it('shows image files of the inputs and the result only, once each', () => {
    const shots = galleryImages([input({ attachments: [file('a', 'image/png'), file('b', 'text/plain', 'b.txt'), file('c', 'image/svg+xml')] })], [file('a', 'image/png'), file('d', 'image/jpeg')])
    expect(shots.map(a => a.id)).toEqual(['a', 'c', 'd'])
  })
  it('draws a diagram with two labelled boxes, arrows between them only', () => {
    const d = { nodes: [{ id: 'B1', label: 'a' }, { id: 'B2', label: ' ' }, { id: 'B3', label: 'c' }], edges: [{ from: 'B1', to: 'B2', label: null }, { from: 'B1', to: 'B3', label: null }] }
    expect(drawable(d)).toBe(true)
    expect(drawnDiagram(d).edges).toEqual([{ from: 'B1', to: 'B3', label: null }])
    expect(drawable({ nodes: [{ id: 'B1', label: 'a' }], edges: [] })).toBe(false)
  })
  it('testing reads a test-case form’s cases as they were written', () => {
    const data: TestCasesData = { view: 'test-cases', version: 1, cases: [{ id: 'TC-7', title: 'จอง\nนัด', steps: '', expected: '', priority: 'high', ac: [], uat: true }] }
    expect(checklistCases([input({ kind: 'test-cases', result: { text: '', attachmentIds: [], data } })], false)).toEqual([{ id: 'TC-7', title: 'จอง นัด', uat: true }])
  })
})

describe('phase C forms', () => {
  it('IntakeForm marks an empty chip and lists the gaps', async () => {
    const html = await render(IntakeForm, { modelValue: { view: 'intake', version: 1, fields: [{ key: 'a', label: 'ระบบ', value: 'OPD' }, { key: 'b', label: 'ผู้ใช้', value: '' }], gaps: [{ text: 'กี่คลินิก', ask: true }] } })
    expect(html.split('data-testid="intake-chip"').length - 1).toBe(2)
    expect(html.split('ik__chip--empty').length - 1).toBe(1)
    expect(html).toContain('data-testid="intake-gap"')
  })
  it('DesignForm shows the sections with their verdicts, the gallery and the diagram editor', async () => {
    const html = await render(DesignForm, {
      modelValue: { view: 'design', version: 1, sections: [{ key: 'overview', verdict: 'ok', comment: '' }], diagram: null },
      designText: '## ภาพรวม\nนัดผ่าน LINE',
      images: [file('a', 'image/png', 'login.png')],
    })
    for (const k of ['overview', 'screens', 'data', 'api', 'risks']) expect(html).toContain(`data-testid="design-tab-${k}"`)
    expect(html).toContain('data-testid="design-verdict-ok"')
    expect(html).toContain('data-testid="design-node-add"')
    expect(html).not.toContain('v-html')
  })
  it('DesignForm makes no link in a workspace document, and keeps links in a design a person handed in (re-review)', () => {
    const src = readFileSync(new URL('../app/components/task/DesignForm.vue', import.meta.url), 'utf8')
    expect(src).toContain('designSections(props.designText ?? \'\', { own: props.designDiagrams })')
    expect(src).toContain(':diagrams="designDiagrams" :links="!designDiagrams"')
    const md = 'See [the spec](https://example.invalid/spec) and https://example.invalid/x'
    const own = markdownSegments(md, { links: false }).map(x => (x.kind === 'html' ? x.html : '')).join('')
    expect(own).toContain('the spec')
    expect(own).not.toContain('<a ')
    expect(renderMarkdown(md, { links: true })).toContain('href="https://example.invalid/spec"')
  })

  it('TestCasesForm shows the coverage of the criteria', async () => {
    const html = await render(TestCasesForm, { modelValue: { view: 'test-cases', version: 1, cases: [{ id: 'TC-1', title: 't', steps: '', expected: '', priority: 'medium', ac: ['AC-1.1'], uat: false }] }, requirements: reqs })
    expect(html.split('data-testid="test-coverage-ok"').length - 1).toBe(1)
    expect(html.split('data-testid="test-coverage-missing"').length - 1).toBe(1)
  })
  it('CodeReviewForm links only http(s) merge requests and lists the changed files', async () => {
    const mr = (iid: number, url: string) => ({ id: crypto.randomUUID(), repoId: crypto.randomUUID(), mrIid: iid, title: `MR ${iid}`, url, state: 'opened', sourceBranch: 'b', pipeline: 'failed', updatedAt: '', changedFiles: ['src/a.ts'] })
    const html = await render(CodeReviewForm, {
      modelValue: { view: 'code-review', version: 1, checks: ['tests'], comments: [{ file: 'src/a.ts', line: 3, text: 'fix' }] },
      workItemId: crypto.randomUUID(),
      code: { repos: [], issues: [], connected: true, imported: null, mergeRequests: [mr(1, 'https://git.example/mr/1'), mr(2, 'javascript:alert(1)')] },
    })
    expect(html).toContain('href="https://git.example/mr/1"')
    expect(html).not.toContain('javascript:')
    expect(html.split('data-testid="code-review-mr"').length - 1).toBe(2)
    expect(html).toContain('data-testid="code-review-file"')
    expect(html).toContain('data-testid="code-review-comment"')
  })
  it('DeployForm shows approvals, timed steps and only safe links', async () => {
    const html = await render(DeployForm, {
      modelValue: { view: 'deploy', version: 1, steps: [{ text: 'backup', doneAt: '2026-12-07T03:00:00Z' }, { text: 'run', doneAt: null }], links: [{ title: 'CI', url: 'https://ci.example/1' }], rollback: null },
      inputs: [input({ templateTaskKey: 'approve-window', result: { text: '', attachmentIds: [], decision: 'approve' } })],
    })
    expect(html).toContain('data-testid="deploy-approvals"')
    expect(html.split('data-testid="deploy-step"').length - 1).toBe(2)
    expect(html.split('data-testid="deploy-step-at"').length - 1).toBe(1)
    expect(html).toContain('href="https://ci.example/1"')
    expect(html).toContain('rel="noopener noreferrer"')
  })
  it('AcceptanceForm lists what was delivered and what is out of scope', async () => {
    const html = await render(AcceptanceForm, { modelValue: { view: 'acceptance', version: 1, items: [{ text: 'นัดผ่าน LINE', ok: true }], tried: false }, outOfScope: ['ชำระเงิน'], title: 'งาน' })
    expect(html).toContain('นัดผ่าน LINE')
    expect(html).toContain('data-testid="acceptance-out"')
    expect(html).toContain('data-testid="acceptance-tried"')
  })
  it('TaskViewEditor offers only views that fit and edits the checklist and example', async () => {
    const base = { key: 'check', type: 'human', role: 'QC', title: { th: 'x', en: 'x' }, instructions: { th: 'x', en: 'x' }, dependsOn: [] }
    const html = await render(TaskViewEditor, { task: { ...base, checklist: [{ th: 'ก', en: 'a' }], briefing: false }, readonly: false })
    expect(html).toContain('data-testid="task-view"')
    expect(html.split('data-testid="task-checklist-item"').length - 1).toBe(1)
    expect(html).toContain('data-testid="task-example-th"')
  })
})

describe('phase C pages render no raw HTML', () => {
  it('none of the new components uses v-html or innerHTML', async () => {
    const { readFileSync } = await import('node:fs')
    const files = ['task/IntakeForm', 'task/DesignForm', 'task/TestCasesForm', 'task/CodeReviewForm', 'task/DeployForm', 'task/AcceptanceForm', 'workflow/TaskViewEditor', 'todo/TestChecklist']
    for (const f of files) {
      const src = readFileSync(new URL(`../app/components/${f}.vue`, import.meta.url), 'utf8')
      expect(src, f).not.toMatch(/v-html|innerHTML/)
    }
  })
})

describe('security review of PR #128', () => {
  it('marks a drafted case UAT only from [UAT] in its own title, not elsewhere in the row', () => {
    const text = '| TC-1 | จองนัด [UAT] | เปิด LINE | ok |\n| TC-2 | ยกเลิก | ผู้ขอลอง [UAT] ทีหลัง | ok |\n- TC-3: แจ้งเตือน [UAT]'
    expect(parseTestCases(text).map(c => [c.id, c.title, c.uat])).toEqual([['TC-1', 'จองนัด', true], ['TC-2', 'ยกเลิก', false], ['TC-3', 'แจ้งเตือน', true]])
  })
  it('sends review comments back to the developer when people wrote the code', async () => {
    expect(implementerIsPerson([input({ executor: 'human' }), input({ kind: 'design', executor: 'ai' })])).toBe(true)
    expect(implementerIsPerson([input({ executor: 'ai' })])).toBe(false)
    expect(implementerIsPerson([input({ kind: 'requirements' })])).toBe(false)
    const props = { modelValue: { view: 'code-review' as const, version: 1 as const, checks: [], comments: [] }, workItemId: crypto.randomUUID(), code: { repos: [], issues: [], connected: true, imported: null, mergeRequests: [] } }
    const person = await render(CodeReviewForm, { ...props, toPerson: true })
    expect(person).toContain('taskView.codeReview.commentsDev')
    expect(person).toContain('taskView.codeReview.commentsHintDev')
    const ai = await render(CodeReviewForm, props)
    expect(ai).not.toContain('commentsDev')
    expect(ai).toContain('taskView.codeReview.commentsHint')
  })
})
