import { z } from 'zod'

/**
 * Task views (docs/design/task-views-proposal.md): a page made for each kind of task. A view is a form whose fields
 * compose the task's result: `result.data` (the fields, below) and `result.text` (markdown written from them, plus
 * the person's own text, D1), so runners, the AI and later tasks keep reading text as before.
 */

export const TASK_VIEWS = [
  'text',
  'intake',
  'requirements',
  'questions',
  'design',
  'test-cases',
  'code-review',
  'verify',
  'approval',
  'deploy',
  'acceptance',
] as const
export const TaskViewKey = z.enum(TASK_VIEWS)
export type TaskViewKey = z.infer<typeof TaskViewKey>

/** The views with a form (phase A). Any other key shows the frame with the text box (`text`). */
export const BUILT_TASK_VIEWS: readonly TaskViewKey[] = ['requirements', 'questions', 'verify', 'approval']

/** Whether `view` has its own form in this version (else the page shows the text box). */
export function viewHasForm(view: TaskViewKey): boolean {
  return BUILT_TASK_VIEWS.includes(view)
}

/** One test case as a tester marked it (`TaskResult.cases`, and the verify view's rows). */
export const TestCaseMark = z.object({
  id: z.string().min(1).max(40),
  title: z.string().max(500).default(''),
  status: z.enum(['pass', 'fail', 'not-run']),
  note: z.string().max(2000).default(''),
})
export type TestCaseMark = z.infer<typeof TestCaseMark>

const line = (max: number) => z.string().max(max).default('')

export const AcceptanceCriterion = z.object({ id: z.string().max(20), text: line(2000) })
export type AcceptanceCriterion = z.infer<typeof AcceptanceCriterion>

export const UserStory = z.object({
  id: z.string().max(20),
  role: line(1000),
  want: line(2000),
  so: line(2000),
  ac: z.array(AcceptanceCriterion).max(30).default([]),
})
export type UserStory = z.infer<typeof UserStory>

/** ข้อกำหนด: user stories with acceptance criteria, what is out of scope, and questions still open. */
export const RequirementsData = z.object({
  view: z.literal('requirements'),
  version: z.literal(1),
  stories: z.array(UserStory).max(50).default([]),
  outOfScope: z.array(z.string().max(1000)).max(50).default([]),
  openQuestions: z.array(z.string().max(2000)).max(50).default([]),
})
export type RequirementsData = z.infer<typeof RequirementsData>

export const QuestionAnswer = z.object({
  question: z.string().min(1).max(2000),
  answer: line(4000),
  /** "ไม่แน่ใจ ให้ทีมตัดสิน": the requester leaves it to the team. */
  teamDecides: z.boolean().default(false),
})
export type QuestionAnswer = z.infer<typeof QuestionAnswer>

/** ถาม-ตอบ: the requester's answer to each question the team asked. */
export const QuestionsData = z.object({
  view: z.literal('questions'),
  version: z.literal(1),
  answers: z.array(QuestionAnswer).max(50).default([]),
})
export type QuestionsData = z.infer<typeof QuestionsData>

/** ทดสอบ / UAT: each test case marked pass, fail or not run (also kept in `TaskResult.cases`). */
export const VerifyData = z.object({
  view: z.literal('verify'),
  version: z.literal(1),
  cases: z.array(TestCaseMark).max(200).default([]),
})
export type VerifyData = z.infer<typeof VerifyData>

export const APPROVAL_REASONS = ['tests', 'risk', 'timing', 'scope', 'other'] as const
export const ApprovalReason = z.enum(APPROVAL_REASONS)
export type ApprovalReason = z.infer<typeof ApprovalReason>

/** อนุมัติ: the decision is `TaskResult.decision`; the view adds the reason chosen when not approving. */
export const ApprovalData = z.object({
  view: z.literal('approval'),
  version: z.literal(1),
  reason: ApprovalReason.nullable().default(null),
})
export type ApprovalData = z.infer<typeof ApprovalData>

/** The largest `result.data` accepted, as JSON (proposal §7.1). */
export const TASK_VIEW_DATA_MAX = 64 * 1024

export const TaskViewData = z
  .discriminatedUnion('view', [RequirementsData, QuestionsData, VerifyData, ApprovalData])
  .refine((d) => JSON.stringify(d).length <= TASK_VIEW_DATA_MAX, 'view data too large')
export type TaskViewData = z.infer<typeof TaskViewData>

/** The view of a built-in task key (proposal §4 table), before the task's type decides. */
const VIEW_OF_KEY: Record<string, TaskViewKey> = {
  'accept-intake': 'intake',
  'accept-bug': 'intake',
  'triage-defect': 'intake',
  acknowledge: 'intake',
  'clarify-requirements': 'requirements',
  'answer-questions': 'questions',
  'review-feasibility': 'design',
  'approve-design': 'design',
  'review-code': 'code-review',
  'review-fix': 'code-review',
  verify: 'verify',
  uat: 'verify',
  'requester-check': 'verify',
  retest: 'verify',
  'smoke-check': 'verify',
  'confirm-restored': 'verify',
  'deploy-production': 'deploy',
  'infra-change': 'deploy',
  'accept-delivery': 'acceptance',
  'confirm-access': 'acceptance',
  'confirm-effect': 'acceptance',
}

type TaskShape = { key: string; type: 'ai' | 'human' | 'review' | 'approval'; role: string; view?: TaskViewKey | undefined }

/** Why a view does not fit a task (`null`: it fits). Used by template validation and inference alike. */
export function viewMisfit(task: TaskShape, view: TaskViewKey): 'view_ai' | 'view_decision' | 'view_requester' | 'view_not_decision' | null {
  if (task.type === 'ai') return view === 'text' ? null : 'view_ai'
  const decides = task.type === 'review' || task.type === 'approval'
  // Views that are a decision; intake and acceptance also take a person's acknowledgement or confirmation.
  if ((view === 'approval' || view === 'design' || view === 'code-review') && !decides) return 'view_decision'
  // Views whose fields are the work itself.
  if ((view === 'requirements' || view === 'questions' || view === 'test-cases' || view === 'verify' || view === 'deploy') && decides) return 'view_not_decision'
  if ((view === 'questions' || view === 'acceptance') && task.role !== 'REQUESTER') return 'view_requester'
  return null
}

/**
 * The view a task shows (D3): the template's `view`, else the built-in key's view when it fits, else `approval` for
 * reviews and approvals and `text` for the rest. AI tasks have none (`text`). `testCases`: the task has a test-case
 * input, which makes a person's task a testing task (the checklist of 1.48).
 */
export function inferTaskView(task: TaskShape, opts: { testCases?: boolean } = {}): TaskViewKey {
  if (task.type === 'ai') return 'text'
  if (task.view && !viewMisfit(task, task.view)) return task.view
  const byKey = VIEW_OF_KEY[task.key]
  if (byKey && !viewMisfit(task, byKey)) return byKey
  if (task.type === 'review' || task.type === 'approval') return 'approval'
  return opts.testCases ? 'verify' : 'text'
}

/** The words the composed text uses, per language (the department's default is Thai). */
const WORDS = {
  th: {
    as: 'ในฐานะ',
    want: 'ฉันต้องการ',
    so: 'เพื่อ',
    ac: 'เกณฑ์ยอมรับ',
    outOfScope: 'ไม่อยู่ในขอบเขต',
    openQuestions: 'คำถามค้าง',
    answer: 'คำตอบ',
    teamDecides: 'ให้ทีมตัดสิน',
    noAnswer: '(ยังไม่ตอบ)',
    case: 'กรณี',
    result: 'ผล',
    note: 'หมายเหตุ',
    status: { pass: 'ผ่าน', fail: 'ไม่ผ่าน', 'not-run': 'ยังไม่ทดสอบ' },
    summary: (p: number, t: number, f: number, n: number) => `กรณีทดสอบ: ผ่าน ${p} จาก ${t} ไม่ผ่าน ${f} ยังไม่ทดสอบ ${n}`,
    reason: 'เหตุผลที่ไม่อนุมัติ',
    reasons: { tests: 'ผลทดสอบยังไม่พอ', risk: 'ความเสี่ยงสูงเกินไป', timing: 'ช่วงเวลาไม่เหมาะ', scope: 'ขอบเขตไม่ตรงกับที่ขอ', other: 'อื่น ๆ' },
  },
  en: {
    as: 'As',
    want: 'I want',
    so: 'so that',
    ac: 'Acceptance criteria',
    outOfScope: 'Out of scope',
    openQuestions: 'Open questions',
    answer: 'Answer',
    teamDecides: 'Left to the team',
    noAnswer: '(not answered)',
    case: 'Case',
    result: 'Result',
    note: 'Notes',
    status: { pass: 'Pass', fail: 'Fail', 'not-run': 'Not run' },
    summary: (p: number, t: number, f: number, n: number) => `Test cases: ${p} of ${t} passed, ${f} failed, ${n} not run.`,
    reason: 'Reason for not approving',
    reasons: { tests: 'Not enough test evidence', risk: 'Risk too high', timing: 'Wrong time', scope: 'Scope differs from the request', other: 'Other' },
  },
} as const
export type ViewLang = keyof typeof WORDS

/** The approval reasons in a language (for the chips and the text). */
export function approvalReasonLabel(reason: ApprovalReason, lang: ViewLang): string {
  return WORDS[lang].reasons[reason]
}

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s*[\r\n]+\s*/g, ' ').trim()
const flat = (s: string) => s.replace(/\s*[\r\n]+\s*/g, ' ').trim()

/** The verify checklist as text: a summary line and a table (case, result, notes). Empty with no cases. */
export function casesText(marks: readonly TestCaseMark[], lang: ViewLang): string {
  if (!marks.length) return ''
  const w = WORDS[lang]
  const n = { pass: 0, fail: 0, 'not-run': 0 }
  for (const m of marks) n[m.status]++
  const rows = marks.map((m) => `| ${cell(m.title ? `${m.id}: ${m.title}` : m.id)} | ${w.status[m.status]} | ${cell(m.note)} |`)
  return [w.summary(n.pass, marks.length, n.fail, n['not-run']), [`| ${w.case} | ${w.result} | ${w.note} |`, '| --- | --- | --- |', ...rows].join('\n')].join('\n\n')
}

/** The markdown a view's data reads as (proposal §7.2). */
export function viewText(data: TaskViewData, lang: ViewLang = 'th'): string {
  const w = WORDS[lang]
  switch (data.view) {
    case 'requirements': {
      const parts: string[] = []
      for (const s of data.stories) {
        const head = `### ${flat(s.id)}`
        const story = [s.role && `**${w.as}** ${flat(s.role)}`, s.want && `**${w.want}** ${flat(s.want)}`, s.so && `**${w.so}** ${flat(s.so)}`].filter(Boolean).join(' ')
        const ac = s.ac.filter((a) => a.text.trim()).map((a) => `- ${flat(a.id)} ${flat(a.text)}`)
        parts.push([head, story, ac.length ? `${w.ac}:\n${ac.join('\n')}` : ''].filter(Boolean).join('\n\n'))
      }
      const list = (title: string, items: string[]) => {
        const shown = items.map(flat).filter(Boolean)
        return shown.length ? `### ${title}\n\n${shown.map((i) => `- ${i}`).join('\n')}` : ''
      }
      parts.push(list(w.outOfScope, data.outOfScope), list(w.openQuestions, data.openQuestions))
      return parts.filter(Boolean).join('\n\n')
    }
    case 'questions':
      return data.answers
        .map((a, i) => `${i + 1}. **${flat(a.question)}**\n   ${w.answer}: ${a.teamDecides ? w.teamDecides : a.answer.trim() ? flat(a.answer) : w.noAnswer}`)
        .join('\n')
    case 'verify':
      return casesText(data.cases, lang)
    case 'approval':
      return data.reason ? `${w.reason}: ${w.reasons[data.reason]}` : ''
  }
}

/**
 * The result text of a form (D1): the view's text, then the person's own text. Without data, the person's text alone.
 * An approval's reason only counts when not approving.
 */
export function composeResultText(data: TaskViewData | null | undefined, own: string, lang: ViewLang = 'th', decision?: 'approve' | 'changes'): string {
  const mine = own.trim()
  if (!data || (data.view === 'approval' && decision !== 'changes')) return mine
  return [viewText(data, lang), mine].filter(Boolean).join('\n\n')
}

/** One done-when item a view checks itself ("ตรวจจากแบบฟอร์ม"). */
export type ViewCheck = { key: string; label: { th: string; en: string }; done: boolean }

/** The view's own done-when checks over its data (proposal §3.4); none for views without a form. */
export function viewChecks(data: TaskViewData | null | undefined): ViewCheck[] {
  if (!data) return []
  switch (data.view) {
    case 'requirements': {
      const stories = data.stories
      return [
        { key: 'stories', label: { th: 'มี user story อย่างน้อย 1 เรื่อง', en: 'At least one user story' }, done: stories.length > 0 },
        { key: 'parts', label: { th: 'ทุกเรื่องมี ในฐานะ / ฉันต้องการ / เพื่อ', en: 'Every story has as / want / so that' }, done: stories.length > 0 && stories.every((s) => s.role.trim() && s.want.trim() && s.so.trim()) },
        { key: 'ac', label: { th: 'ทุกเรื่องมีเกณฑ์ยอมรับ 2 ข้อขึ้นไป', en: 'Every story has two or more acceptance criteria' }, done: stories.length > 0 && stories.every((s) => s.ac.filter((a) => a.text.trim()).length >= 2) },
        { key: 'questions', label: { th: 'ไม่มีคำถามค้าง', en: 'No open questions' }, done: data.openQuestions.every((q) => !q.trim()) },
      ]
    }
    case 'questions':
      return [
        { key: 'answered', label: { th: 'ตอบครบทุกข้อ', en: 'Every question answered' }, done: data.answers.every((a) => a.teamDecides || a.answer.trim()) },
      ]
    case 'verify':
      return [
        { key: 'run', label: { th: 'ทดสอบครบทุกกรณี', en: 'Every case tested' }, done: data.cases.length > 0 && data.cases.every((c) => c.status !== 'not-run') },
        { key: 'failNotes', label: { th: 'กรณีที่ไม่ผ่านมีหมายเหตุ', en: 'Failed cases have a note' }, done: data.cases.every((c) => c.status !== 'fail' || c.note.trim()) },
      ]
    case 'approval':
      return []
  }
}

/** The empty data a view starts from. */
export function emptyViewData(view: TaskViewKey): TaskViewData | null {
  switch (view) {
    case 'requirements':
      return { view, version: 1, stories: [], outOfScope: [], openQuestions: [] }
    case 'questions':
      return { view, version: 1, answers: [] }
    case 'verify':
      return { view, version: 1, cases: [] }
    case 'approval':
      return { view, version: 1, reason: null }
    default:
      return null
  }
}

const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s+(.+?)\s*$/
const HEADING = /^\s*#{1,6}\s+(.+?)\s*$|^\s*\*\*(.+?)\*\*\s*:?\s*$/
const QUESTION_HEADING = /คำถาม|question/i
const ASKS = /[?？]\s*$|(ไหม|หรือไม่|หรือเปล่า|อย่างไร|ยังไง|เท่าไร|เท่าไหร่|อะไร|เมื่อไร|เมื่อไหร่|ที่ไหน|กี่|ใคร)\s*\S{0,3}$/

/**
 * The questions in an earlier result's text, for the ถาม-ตอบ view: the list items under a heading about questions
 * ("คำถาม", "Questions"), else the list items that ask something (end with ?, ไหม, อย่างไร, …). At most 50, unique.
 */
export function questionsFromText(text: string): string[] {
  const lines = text.split(/\r?\n/)
  const under: string[] = []
  const asking: string[] = []
  let inQuestions = false
  for (const l of lines) {
    const h = HEADING.exec(l)
    if (h) {
      inQuestions = QUESTION_HEADING.test(h[1] ?? h[2] ?? '')
      continue
    }
    const m = LIST_ITEM.exec(l)
    if (!m) continue
    const item = m[1]!.replace(/\*\*|__|`/g, '').trim()
    if (!item) continue
    if (inQuestions) under.push(item)
    else if (ASKS.test(item)) asking.push(item)
  }
  const out = under.length ? under : asking
  return [...new Set(out.map((q) => q.slice(0, 2000)))].slice(0, 50)
}

/** PUT /tasks/:id/draft (D12): the view's fields, the person's own text and the hand-ticked items (their indexes). */
export const TaskDraftInput = z.object({
  data: TaskViewData.nullable().default(null),
  text: z.string().max(50000).default(''),
  checks: z.array(z.number().int().min(0).max(9)).max(10).default([]),
})
export type TaskDraftInput = z.infer<typeof TaskDraftInput>

/** GET /tasks/:id/draft: the caller's draft of the task, null when there is none. */
export const TaskDraftResponse = z.object({
  draft: TaskDraftInput.extend({ updatedAt: z.string() }).nullable(),
})
export type TaskDraftResponse = z.infer<typeof TaskDraftResponse>
