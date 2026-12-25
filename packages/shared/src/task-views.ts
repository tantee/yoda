import { z } from 'zod'
import { Attachment } from './knowledge.js'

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

/** The views with a form: all of them since phase C (`text` is the text box itself). */
export const BUILT_TASK_VIEWS: readonly TaskViewKey[] = TASK_VIEWS.filter((v) => v !== 'text')

/** Whether `view` has its own form in this version (else the page shows the text box). */
export function viewHasForm(view: TaskViewKey): boolean {
  return BUILT_TASK_VIEWS.includes(view)
}

const uuid = z.string().uuid()

/**
 * One test case as a tester marked it (`TaskResult.cases`, and the verify view's rows). Phase C adds its evidence:
 * files attached to the result (screenshots) and defects filed with Yoda Tester while testing the item.
 */
export const TestCaseMark = z.object({
  id: z.string().min(1).max(40),
  title: z.string().max(500).default(''),
  status: z.enum(['pass', 'fail', 'not-run']),
  note: z.string().max(2000).default(''),
  /** Attachments of the result that show this case (each must also be in `attachmentIds`). */
  evidence: z.array(uuid).max(5).optional(),
  /** Defects found while testing the item (Yoda Tester) that belong to this case, by work item id. */
  defects: z.array(uuid).max(5).optional(),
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

/** รับเรื่อง (phase C): the request's summary as fields (chips), and what is still missing, to ask the requester. */
export const IntakeChip = z.object({
  key: z.string().min(1).max(40),
  label: z.string().max(100),
  value: line(2000),
})
export type IntakeChip = z.infer<typeof IntakeChip>

export const IntakeGap = z.object({ text: z.string().max(500), ask: z.boolean().default(true) })
export type IntakeGap = z.infer<typeof IntakeGap>

export const IntakeData = z.object({
  view: z.literal('intake'),
  version: z.literal(1),
  fields: z.array(IntakeChip).max(20).default([]),
  gaps: z.array(IntakeGap).max(20).default([]),
})
export type IntakeData = z.infer<typeof IntakeData>

/** The parts a design is read by (การออกแบบ, §4.4). */
export const DESIGN_SECTIONS = ['overview', 'screens', 'data', 'api', 'risks'] as const
export const DesignSectionKey = z.enum(DESIGN_SECTIONS)
export type DesignSectionKey = z.infer<typeof DesignSectionKey>
export const DESIGN_VERDICTS = ['ok', 'comments', 'no'] as const
export const DesignVerdict = z.enum(DESIGN_VERDICTS)
export type DesignVerdict = z.infer<typeof DesignVerdict>

export const DesignSection = z.object({
  key: DesignSectionKey,
  verdict: DesignVerdict.nullable().default(null),
  comment: line(2000),
})
export type DesignSection = z.infer<typeof DesignSection>

/** A small boxes-and-arrows diagram a person draws in the design view; drawn by our own SVG (D8). */
export const ViewDiagram = z.object({
  nodes: z.array(z.object({ id: z.string().min(1).max(24), label: z.string().max(60) })).max(10).default([]),
  edges: z.array(z.object({ from: z.string().max(24), to: z.string().max(24), label: z.string().max(40).nullable().default(null) })).max(12).default([]),
})
export type ViewDiagram = z.infer<typeof ViewDiagram>

/** การออกแบบ: a verdict and a comment per part of the design, and an optional diagram. */
export const DesignData = z.object({
  view: z.literal('design'),
  version: z.literal(1),
  sections: z.array(DesignSection).max(DESIGN_SECTIONS.length).default([]),
  diagram: ViewDiagram.nullable().default(null),
})
export type DesignData = z.infer<typeof DesignData>

export const TEST_PRIORITIES = ['high', 'medium', 'low'] as const
export const TestCaseRow = z.object({
  id: z.string().min(1).max(20),
  title: line(500),
  steps: line(2000),
  expected: line(2000),
  priority: z.enum(TEST_PRIORITIES).default('medium'),
  /** The acceptance criteria it covers (`AC-1.1`…). */
  ac: z.array(z.string().max(20)).max(10).default([]),
  /** For the requester to try in UAT. */
  uat: z.boolean().default(false),
})
export type TestCaseRow = z.infer<typeof TestCaseRow>

/** กรณีทดสอบ: the test cases, each with the acceptance criteria it covers. */
export const TestCasesData = z.object({
  view: z.literal('test-cases'),
  version: z.literal(1),
  cases: z.array(TestCaseRow).max(200).default([]),
})
export type TestCasesData = z.infer<typeof TestCasesData>

/** The code review checklist (ตรวจโค้ด, §4.6), ticked by the reviewer. */
export const CODE_REVIEW_CHECKS = ['design', 'tests', 'noPatientData', 'pipeline'] as const
export type CodeReviewCheck = (typeof CODE_REVIEW_CHECKS)[number]

export const CodeReviewComment = z.object({
  file: z.string().max(500).default(''),
  line: z.number().int().min(1).max(1_000_000).nullable().default(null),
  text: line(2000),
})
export type CodeReviewComment = z.infer<typeof CodeReviewComment>

/** ตรวจโค้ด: the reviewer's checklist and the comments to send to the AI with "request changes". */
export const CodeReviewData = z.object({
  view: z.literal('code-review'),
  version: z.literal(1),
  checks: z.array(z.enum(CODE_REVIEW_CHECKS)).max(CODE_REVIEW_CHECKS.length).default([]),
  comments: z.array(CodeReviewComment).max(50).default([]),
})
export type CodeReviewData = z.infer<typeof CodeReviewData>

/** A link a person adds: http(s) only, so it never runs script or opens a local scheme. */
export const SafeUrl = z
  .string()
  .max(2000)
  .refine((u) => safeUrl(u) !== null, 'only http and https links')

/** `u` as a link the page may open (http or https, parsed), else null. */
export function safeUrl(u: string): string | null {
  const t = u.trim()
  if (!/^https?:\/\//i.test(t)) return null
  try {
    const url = new URL(t)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null
  } catch {
    return null
  }
}

export const DeployStep = z.object({
  text: line(500),
  /** When it was ticked; null while not done. */
  doneAt: z.string().datetime({ offset: true }).nullable().default(null),
})
export type DeployStep = z.infer<typeof DeployStep>

export const DeployLink = z.object({ title: line(200), url: SafeUrl })
export type DeployLink = z.infer<typeof DeployLink>

/** นำขึ้นระบบ: the runbook as a timed checklist, its links, and a rollback with its reason. */
export const DeployData = z.object({
  view: z.literal('deploy'),
  version: z.literal(1),
  steps: z.array(DeployStep).max(30).default([]),
  links: z.array(DeployLink).max(10).default([]),
  rollback: z.object({ reason: line(2000), at: z.string().datetime({ offset: true }) }).nullable().default(null),
})
export type DeployData = z.infer<typeof DeployData>

export const AcceptanceItem = z.object({ text: z.string().max(500), ok: z.boolean().default(false) })
export type AcceptanceItem = z.infer<typeof AcceptanceItem>

/** ส่งมอบ / ตรวจรับ (requester): one tick per thing delivered, and whether they tried it. */
export const AcceptanceData = z.object({
  view: z.literal('acceptance'),
  version: z.literal(1),
  items: z.array(AcceptanceItem).max(50).default([]),
  tried: z.boolean().default(false),
})
export type AcceptanceData = z.infer<typeof AcceptanceData>

/** The largest `result.data` accepted, as JSON (proposal §7.1). */
export const TASK_VIEW_DATA_MAX = 64 * 1024

export const TaskViewData = z
  .discriminatedUnion('view', [
    RequirementsData,
    QuestionsData,
    VerifyData,
    ApprovalData,
    IntakeData,
    DesignData,
    TestCasesData,
    CodeReviewData,
    DeployData,
    AcceptanceData,
  ])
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
    evidence: (f: number, d: number) => [f && `หลักฐาน ${f} ไฟล์`, d && `ข้อบกพร่อง ${d} รายการ`].filter(Boolean).join(' · '),
    intakeSummary: 'สรุปคำขอ',
    intakeAsk: 'ขอข้อมูลเพิ่มจากผู้ขอ',
    notGiven: '(ยังไม่มี)',
    sections: { overview: 'ภาพรวม', screens: 'หน้าจอ', data: 'ข้อมูล', api: 'API และระบบที่เชื่อม', risks: 'ความเสี่ยง' },
    verdicts: { ok: 'ทำได้', comments: 'มีความเห็น', no: 'ทำไม่ได้' },
    designReview: 'ผลการตรวจแบบ',
    diagram: 'แผนภาพ',
    caseHead: ['รหัส', 'กรณีทดสอบ', 'ขั้นตอน', 'ผลที่คาดหวัง', 'ความสำคัญ', 'เกณฑ์'],
    priorities: { high: 'สูง', medium: 'กลาง', low: 'ต่ำ' },
    reviewChecks: { design: 'ตรงกับแบบระบบ', tests: 'มีเทสต์', noPatientData: 'ไม่มีข้อมูลผู้ป่วยในล็อก', pipeline: 'pipeline ผ่าน' },
    reviewList: 'รายการตรวจ',
    reviewComments: 'ความเห็นที่ต้องแก้',
    deploySteps: 'ขั้นตอนนำขึ้นระบบ',
    doneAt: 'เสร็จ',
    links: 'ลิงก์',
    rollback: 'ถอยกลับ',
    delivered: 'ได้อะไรบ้าง',
    notYet: 'ยังไม่ได้',
    tried: 'ลองใช้งานแล้ว',
    notTried: 'ยังไม่ได้ลองใช้งาน',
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
    evidence: (f: number, d: number) => [f && `${f} evidence file(s)`, d && `${d} defect(s)`].filter(Boolean).join(' · '),
    intakeSummary: 'Request summary',
    intakeAsk: 'To ask the requester',
    notGiven: '(not given)',
    sections: { overview: 'Overview', screens: 'Screens', data: 'Data', api: 'APIs and connected systems', risks: 'Risks' },
    verdicts: { ok: 'Feasible', comments: 'Has comments', no: 'Not feasible' },
    designReview: 'Design review',
    diagram: 'Diagram',
    caseHead: ['ID', 'Test case', 'Steps', 'Expected result', 'Priority', 'Criteria'],
    priorities: { high: 'High', medium: 'Medium', low: 'Low' },
    reviewChecks: { design: 'Matches the design', tests: 'Has tests', noPatientData: 'No patient data in logs', pipeline: 'Pipeline passed' },
    reviewList: 'Checklist',
    reviewComments: 'Comments to fix',
    deploySteps: 'Deployment steps',
    doneAt: 'done',
    links: 'Links',
    rollback: 'Rolled back',
    delivered: 'What was delivered',
    notYet: 'not yet',
    tried: 'Tried it',
    notTried: 'Not tried yet',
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
  const rows = marks.map((m) => {
    const ev = w.evidence(m.evidence?.length ?? 0, m.defects?.length ?? 0)
    const note = [m.note, ev && `(${ev})`].filter((x) => x && x.trim()).join(' ')
    return `| ${cell(m.title ? `${m.id}: ${m.title}` : m.id)} | ${w.status[m.status]} | ${cell(note)} |`
  })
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
    case 'intake': {
      const fields = data.fields.map((f) => `- **${flat(f.label || f.key)}**: ${f.value.trim() ? flat(f.value) : w.notGiven}`)
      const asked = data.gaps.filter((g) => g.ask && g.text.trim()).map((g) => `- ${flat(g.text)}`)
      return [fields.length ? `### ${w.intakeSummary}\n\n${fields.join('\n')}` : '', asked.length ? `### ${w.intakeAsk}\n\n${asked.join('\n')}` : ''].filter(Boolean).join('\n\n')
    }
    case 'design': {
      const rows = DESIGN_SECTIONS.map((k) => data.sections.find((x) => x.key === k))
        .filter((x): x is DesignSection => !!x && (!!x.verdict || !!x.comment.trim()))
        .map((x) => `- **${w.sections[x.key]}**: ${x.verdict ? w.verdicts[x.verdict] : '-'}${x.comment.trim() ? ` · ${flat(x.comment)}` : ''}`)
      const d = data.diagram
      const labelOf = (id: string) => flat(d?.nodes.find((n) => n.id === id)?.label || id)
      const edges = d && d.nodes.length >= 2 ? d.edges.map((e) => `- ${labelOf(e.from)} → ${labelOf(e.to)}${e.label?.trim() ? ` (${flat(e.label)})` : ''}`) : []
      return [rows.length ? `### ${w.designReview}\n\n${rows.join('\n')}` : '', edges.length ? `### ${w.diagram}\n\n${edges.join('\n')}` : ''].filter(Boolean).join('\n\n')
    }
    case 'test-cases': {
      if (!data.cases.length) return ''
      const h = w.caseHead
      const rows = data.cases.map((c) => `| ${cell(c.id)} | ${cell(c.title.replace(/\[UAT\]/gi, ''))}${c.uat ? ' [UAT]' : ''} | ${cell(c.steps)} | ${cell(c.expected)} | ${w.priorities[c.priority]} | ${cell(c.ac.join(', '))} |`)
      return [`| ${h.join(' | ')} |`, `|${' --- |'.repeat(h.length)}`, ...rows].join('\n')
    }
    case 'code-review': {
      const checks = CODE_REVIEW_CHECKS.map((k) => `- [${data.checks.includes(k) ? 'x' : ' '}] ${w.reviewChecks[k]}`)
      const comments = data.comments.filter((c) => c.text.trim()).map((c) => {
        const at = c.file.trim() ? `\`${flat(c.file).replace(/`/g, "'")}${c.line ? `:${c.line}` : ''}\` ` : ''
        return `- ${at}${flat(c.text)}`
      })
      return [`### ${w.reviewList}\n\n${checks.join('\n')}`, comments.length ? `### ${w.reviewComments}\n\n${comments.join('\n')}` : ''].filter(Boolean).join('\n\n')
    }
    case 'deploy': {
      const steps = data.steps.filter((x) => x.text.trim()).map((x) => `- [${x.doneAt ? 'x' : ' '}] ${flat(x.text)}${x.doneAt ? ` (${w.doneAt} ${bangkokTime(x.doneAt)})` : ''}`)
      const links = data.links.map((l) => ({ title: flat(l.title), url: safeUrl(l.url) })).filter((l) => l.url).map((l) => `- ${l.title ? `${l.title}: ` : ''}<${l.url}>`)
      return [
        steps.length ? `### ${w.deploySteps}\n\n${steps.join('\n')}` : '',
        links.length ? `### ${w.links}\n\n${links.join('\n')}` : '',
        data.rollback ? `### ${w.rollback} (${bangkokTime(data.rollback.at)})\n\n${flat(data.rollback.reason)}` : '',
      ].filter(Boolean).join('\n\n')
    }
    case 'acceptance': {
      const items = data.items.filter((i) => i.text.trim()).map((i) => `- [${i.ok ? 'x' : ' '}] ${flat(i.text)}${i.ok ? '' : ` (${w.notYet})`}`)
      return [items.length ? `### ${w.delivered}\n\n${items.join('\n')}` : '', data.tried ? w.tried : w.notTried].filter(Boolean).join('\n\n')
    }
  }
}

/** An ISO time as Bangkok wall-clock time (`2026-12-07 10:42`); Thailand has no daylight saving. */
export function bangkokTime(iso: string): string {
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? new Date(ms + 7 * 3600_000).toISOString().slice(0, 16).replace('T', ' ') : ''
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
export type ViewCheck = {
  key: string
  label: { th: string; en: string }
  done: boolean
  /** Only the task's person can meet it (`withoutAttestations` clears it), so a result from outside is never asked for it. */
  attested?: true
}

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
    case 'intake':
      return [
        { key: 'fields', label: { th: 'สรุปคำขอครบทุกช่อง', en: 'Every summary field filled' }, done: data.fields.length > 0 && data.fields.every((f) => f.value.trim()) },
        { key: 'gaps', label: { th: 'ตัดสินแล้วว่าจะถามผู้ขอเรื่องที่ขาดหรือไม่', en: 'Decided which gaps to ask about' }, done: data.gaps.every((g) => g.text.trim()) },
      ]
    case 'design': {
      const of = (k: DesignSectionKey) => data.sections.find((x) => x.key === k)
      return [
        { key: 'verdicts', label: { th: 'ทุกส่วนของแบบมีผลการตรวจ', en: 'Every part of the design has a verdict' }, done: DESIGN_SECTIONS.every((k) => !!of(k)?.verdict), attested: true },
        { key: 'comments', label: { th: 'ส่วนที่มีความเห็นหรือทำไม่ได้ มีคำอธิบาย', en: 'Parts with comments or not feasible are explained' }, done: data.sections.every((x) => x.verdict !== 'comments' && x.verdict !== 'no' ? true : !!x.comment.trim()) },
      ]
    }
    case 'test-cases': {
      const filled = data.cases.length > 0 && data.cases.every((c) => c.title.trim() && c.expected.trim())
      return [
        { key: 'cases', label: { th: 'มีกรณีทดสอบอย่างน้อย 1 กรณี', en: 'At least one test case' }, done: data.cases.length > 0 },
        { key: 'expected', label: { th: 'ทุกกรณีมีชื่อและผลที่คาดหวัง', en: 'Every case has a title and an expected result' }, done: filled },
      ]
    }
    case 'code-review':
      return CODE_REVIEW_CHECKS.map((k) => ({
        key: k,
        label: { th: WORDS.th.reviewChecks[k], en: WORDS.en.reviewChecks[k] },
        done: data.checks.includes(k),
        attested: true,
      }))
    case 'deploy': {
      const steps = data.steps.filter((x) => x.text.trim())
      return [
        { key: 'steps', label: { th: 'ทำครบทุกขั้นตอน', en: 'Every step done' }, done: steps.length > 0 && steps.every((x) => !!x.doneAt) },
        ...(data.rollback ? [{ key: 'rollback', label: { th: 'การถอยกลับมีเหตุผล', en: 'The rollback has a reason' }, done: !!data.rollback.reason.trim() }] : []),
      ]
    }
    case 'acceptance':
      return [
        { key: 'items', label: { th: 'ได้ครบทุกข้อที่ตกลงไว้', en: 'Everything agreed was delivered' }, done: data.items.length > 0 && data.items.every((i) => i.ok), attested: true },
        { key: 'tried', label: { th: 'ลองใช้งานแล้ว', en: 'Tried it' }, done: data.tried, attested: true },
      ]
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
    case 'intake':
      return { view, version: 1, fields: [], gaps: [] }
    case 'design':
      return { view, version: 1, sections: DESIGN_SECTIONS.map((key) => ({ key, verdict: null, comment: '' })), diagram: null }
    case 'test-cases':
      return { view, version: 1, cases: [] }
    case 'code-review':
      return { view, version: 1, checks: [], comments: [] }
    case 'deploy':
      return { view, version: 1, steps: [], links: [], rollback: null }
    case 'acceptance':
      return { view, version: 1, items: [], tried: false }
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

/**
 * PUT /tasks/:id/draft. `basis` (1.117.11): the `appliedId` of the draft the page started from. When a result from
 * outside Yoda has replaced the draft since, the save is refused (409 `draft_changed`) instead of overwriting it.
 */
export const TaskDraftSave = TaskDraftInput.extend({ basis: z.string().uuid().nullable().default(null) })
export type TaskDraftSave = z.infer<typeof TaskDraftSave>

/** GET /tasks/:id/draft: the caller's draft of the task, null when there is none. */
export const TaskDraftResponse = z.object({
  draft: TaskDraftInput.extend({
    updatedAt: z.string(),
    /** 1.117.11: set once a result from outside replaced the draft; sent back as `basis` when saving. */
    appliedId: z.string().uuid().nullable().optional(),
    /** 1.117.11: files uploaded for the draft (present when there are any). */
    attachmentIds: z.array(z.string().uuid()).optional(),
    attachments: z.array(Attachment).optional(),
  }).nullable(),
})
export type TaskDraftResponse = z.infer<typeof TaskDraftResponse>

const LABEL_LINE = /^([^:\n/]{1,60}?)\s+\/\s+([^:\n]{1,60}?):\s*(.*)$/
const UNKNOWN = /^\(ผู้ขอไม่ทราบ \/ not known\)$/
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'field'

/**
 * รับเรื่อง: the fields of the summary the requester confirmed with the secretary (the work item's intake text), as
 * chips. Reads the `Label th / Label en: value` lines and the `Label th / Label en:` blocks of quoted answers; the
 * secretary's own description, files and the conversation summary are not fields. A skipped answer is an empty chip.
 */
export function intakeChipsFromText(text: string, lang: ViewLang): IntakeChip[] {
  const out: IntakeChip[] = []
  const seen = new Set<string>()
  const add = (th: string, en: string, value: string) => {
    if (/^(ไฟล์แนบ|files)$/i.test(th.trim()) || out.length >= 20) return
    let key = slug(en)
    for (let n = 2; seen.has(key); n++) key = `${slug(en).slice(0, 36)}-${n}`
    seen.add(key)
    out.push({ key, label: (lang === 'th' ? th : en).trim().slice(0, 100), value: value.trim().slice(0, 2000) })
  }
  const blocks = text.split(/\r?\n\s*\r?\n/)
  for (const block of blocks) {
    const lines = block.split(/\r?\n/).map((l) => l.trimEnd())
    if (/^สรุปบทสนทนาก่อนหน้า/.test(lines[0] ?? '')) break
    const first = LABEL_LINE.exec(lines[0] ?? '')
    if (!first) continue
    if (!first[3] && lines.length > 1) {
      // A field block: its answer quoted on the following lines, or "not known".
      const rest = lines.slice(1)
      if (rest.length === 1 && UNKNOWN.test(rest[0]!.trim())) add(first[1]!, first[2]!, '')
      else if (rest.every((l) => /^>\s?/.test(l))) add(first[1]!, first[2]!, rest.map((l) => l.replace(/^>\s?/, '')).join('\n'))
      continue
    }
    // The head: one field per line.
    for (const l of lines) {
      const m = LABEL_LINE.exec(l)
      if (m && m[3]) add(m[1]!, m[2]!, m[3])
    }
  }
  return out
}

/** กรณีทดสอบ: one draft case per acceptance criterion of a requirements form (prefill, §7.3). */
export function testCasesFromRequirements(req: RequirementsData): TestCaseRow[] {
  const out: TestCaseRow[] = []
  for (const s of req.stories) {
    for (const a of s.ac) {
      if (!a.text.trim() || out.length >= 200) continue
      out.push({ id: `TC-${out.length + 1}`, title: flat(a.text).slice(0, 500), steps: '', expected: '', priority: 'medium', ac: [a.id.slice(0, 20)], uat: false })
    }
  }
  return out
}

/** The acceptance criteria of a requirements form not covered by any test case (กรณีทดสอบ coverage). */
export function uncoveredCriteria(req: RequirementsData | null | undefined, cases: readonly TestCaseRow[]): string[] {
  if (!req) return []
  const covered = new Set(cases.flatMap((c) => c.ac))
  return req.stories.flatMap((s) => s.ac.filter((a) => a.text.trim() && !covered.has(a.id)).map((a) => a.id))
}

/** Keeps the first of each test case id (`TC-1` and `tc-1 ` are the same case). */
function firstOfEach<T extends { id: string }>(list: readonly T[]): T[] {
  const seen = new Set<string>()
  return list.filter((c) => {
    const id = c.id.trim().toUpperCase()
    return !seen.has(id) && !!seen.add(id)
  })
}

/**
 * A runbook's times come from the server, never the browser (security review of PR #128): a step ticked now gets
 * `now`, a step that stays ticked keeps the time it was ticked before (the earlier step with the same text), and an
 * unticked one has none. A rollback keeps its time while its reason is unchanged; a new or edited one gets `now`.
 */
export function stampDeploy(next: DeployData, previous: DeployData | null | undefined, now: string): DeployData {
  const before = (previous?.steps ?? []).filter((s) => s.doneAt)
  const used = new Set<number>()
  const steps = next.steps.map((s) => {
    if (!s.doneAt) return { ...s, doneAt: null }
    const i = before.findIndex((b, n) => !used.has(n) && b.text.trim() === s.text.trim())
    if (i < 0) return { ...s, doneAt: now }
    used.add(i)
    return { ...s, doneAt: before[i]!.doneAt }
  })
  const was = previous?.rollback
  const rollback = next.rollback ? { reason: next.rollback.reason, at: was && was.reason.trim() === next.rollback.reason.trim() ? was.at : now } : null
  return { ...next, steps, rollback }
}

/**
 * A view's data made safe to keep (the server runs it on submit and on every draft save): a test case's evidence must
 * be among the given files and its defects among those found testing the item; test case ids are unique (the first
 * kept); a diagram keeps unique boxes and only arrows between them; checklist ticks are unique; a runbook's times are
 * the server's (`stampDeploy`, against `previous`, at `now`).
 */
export function cleanViewData(
  data: TaskViewData,
  opts: { attachmentIds: readonly string[]; defectIds: readonly string[]; previous?: TaskViewData | null; now?: string },
): TaskViewData {
  switch (data.view) {
    case 'test-cases':
      return { ...data, cases: firstOfEach(data.cases) }
    case 'deploy':
      return stampDeploy(data, opts.previous?.view === 'deploy' ? opts.previous : null, opts.now ?? new Date().toISOString())
    case 'verify': {
      const files = new Set(opts.attachmentIds)
      const defects = new Set(opts.defectIds)
      return {
        ...data,
        cases: firstOfEach(data.cases).map((c) => {
          const { evidence, defects: found, ...rest } = c
          const ev = [...new Set(evidence ?? [])].filter((id) => files.has(id))
          const df = [...new Set(found ?? [])].filter((id) => defects.has(id))
          return { ...rest, ...(ev.length ? { evidence: ev } : {}), ...(df.length ? { defects: df } : {}) }
        }),
      }
    }
    case 'design': {
      if (!data.diagram) return data
      const seen = new Set<string>()
      const nodes = data.diagram.nodes.filter((n) => n.id.trim() && !seen.has(n.id) && seen.add(n.id))
      const edges = data.diagram.edges.filter((e) => seen.has(e.from) && seen.has(e.to) && e.from !== e.to)
      return { ...data, diagram: nodes.length ? { nodes, edges } : null }
    }
    case 'code-review':
      return { ...data, checks: [...new Set(data.checks)] }
    default:
      return data
  }
}
