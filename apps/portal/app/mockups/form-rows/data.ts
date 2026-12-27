import { reactive } from '#imports'
import type {
  Agenda,
  AgentTask,
  ApplicationDetail,
  DepartmentAiSettings,
  DeployData,
  ExamGroup,
  Me,
  MyAssessment,
  MyPortfolio,
  OutsideResultOutcome,
  PlanningContext,
  ProjectDetail,
  Proposal,
  RunnerMinutesUse,
  RunnerQueue,
  TemplateTask,
  TestCaseMark,
  TimesheetPrefs,
  TimesheetSuggestion,
} from '@yoda/shared'

/** Sample data for /_mockups/form-rows/<view>: screens with a button beside a field. Made-up names; nothing is saved. */
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const AT = '2026-12-23T03:15:00.000Z'
export const PROJECT = id(2)
const CYCLE = id(30)
export const me: Me = { id: id(1), username: 'wipa', displayName: 'วิภา ทองดี', email: null, isStaff: true, isAdmin: true }

const context = {
  cycles: [{ id: CYCLE, label: 'รอบประเมินประจำปีงบประมาณ', state: 'open', assessmentFy: 2027 }],
  window: null, supervisor: true, reader: true, manage: true, minSkills: 2, aiBlock: null,
} as unknown as PlanningContext

const cutoff = { opensOn: '2026-10-01', closesOn: '2027-03-31', open: true }
const portfolio = {
  cycles: [{ id: CYCLE, label: 'รอบประเมินประจำปีงบประมาณ', state: 'open' }], cycleId: CYCLE, closed: [], suggested: null, cutoff,
  portfolio: { id: id(31), staffId: id(1), cycleId: CYCLE, cycleLabel: 'รอบประเมิน', trackId: id(32), trackCode: 'SWE', trackName: 'วิศวกรซอฟต์แวร์', targetLevel: 2, state: 'open', noAi: false, version: 1, cutoff, evidence: [], coverage: { rubricVersionId: null, competencies: [], skills: [], criteriaMet: 0, criteria: 0, staleCount: 0, gaps: [] }, canEdit: true, aiBlock: null, createdAt: AT },
} as unknown as MyPortfolio

const application = {
  id: id(5), cycleId: CYCLE, cycleLabel: 'รอบประเมิน', staffId: id(20), name: 'ประยุทธ์ ศรีสุข', employeeId: '10234', trackId: id(32), trackCode: 'SWE', trackGroup: 'tech', targetLevel: 2, kind: 'new', state: 'submitted',
  autoSubmitted: false, submittedAt: AT, flaggedCount: 0, examGroupId: null, portfolioId: id(31), snapshotHash: 'a'.repeat(64), rubricVersionId: null, evidence: [], decisions: [], result: null,
  can: { withdraw: false, supervisor: false, committee: true, score: true },
  score: { passes: false, pendingManual: 1, competencies: [{ competencyId: id(40), code: 'FC1', title: 'การออกแบบระบบ', requiredLevel: 2, points: 4, maxPoints: 10, percent: 40, threshold: null, reaches: null, criteria: [{ criterionId: id(41), code: 'FC1.1', title: 'อธิบายเหตุผลของการออกแบบ', manualReview: true, evidenceCount: 2, points: 0, maxPoints: 5, pendingManual: true }] }] },
} as unknown as ApplicationDetail

export const examGroup = {
  id: id(50), cycleId: CYCLE, trackGroup: 'tech', mode: 'written', title: 'สอบกลุ่มเทคนิค', config: null, sessions: [], candidates: [], eligible: [], canManage: true,
  draft: { id: id(51), version: 1, components: [{ id: id(52), ordinal: 1, name: 'ข้อเขียน', maxScore: 100, weight: 100, minPercent: null }], passRules: { '1': { minTotal: 60, operator: '>=' } }, publishedAt: null, reason: '' },
} as unknown as ExamGroup

const suggestion = (key: string, s: Partial<TimesheetSuggestion>): TimesheetSuggestion => ({ key, kind: 'task', date: '2026-12-25', projectId: PROJECT, projectName: 'ระบบนัดหมาย', workItemId: null, workItemTitle: null, taskId: null, taskLabel: null, agendaId: null, category: 'dev', description: 'ตรวจแบบฟอร์มนัดหมายผู้ป่วยนอก', minutes: null, runnerMinutes: 24, ...s } as TimesheetSuggestion)
const prefs: TimesheetPrefs = { reminder: true, reminderTime: '17:30', weekly: true, days: [1, 2, 3, 4, 5] }

const outcome: OutsideResultOutcome = { ok: true, data: null, text: 'สรุปผล', files: [], blocking: [], notes: [], applied: false, needsReason: true, warnings: [{ path: 'summary', th: 'สรุปสั้นกว่าที่ควร', en: 'The summary is shorter than expected' }] as OutsideResultOutcome['warnings'] }
const queue = { all: true, items: [], runners: [] } as unknown as RunnerQueue

export const proposal = { id: id(60), kind: 'create_work_item', projectId: null, status: 'pending', payload: { title: 'เพิ่มช่องค้นหา' } } as unknown as Proposal
export const project = { id: PROJECT, name: 'ระบบนัดหมาย', noAi: false, webEnabled: true, webBlockedDomains: [], webAllowedDomains: [], knowledgeRefresh: true, knowledgeReviewDays: 90, agentWriteRepoIds: [] } as unknown as ProjectDetail
export const minutesSettings = reactive({ projectRunnerMinutes: 3000, runnerMinutesBudget: 2000, runnerMinutes: 1240 } as unknown as DepartmentAiSettings)
export const minutesProject = reactive({ id: PROJECT, name: 'ระบบนัดหมาย', runnerMinutesSource: 'default', runnerMinutesBudget: 3000, runnerMinutesDefault: 3000 } as unknown as ProjectDetail)
const minutesUse: RunnerMinutesUse = { projectId: PROJECT, used: 3012, limit: 3000, source: 'default', level: 'used_up', department: { used: 6410, limit: 8000, level: 'near' }, canChange: true }
/** A task that stopped for the runner minutes, and one that waits for them (an admin's view; the second as a PM sees it). */
const minutesTask = (n: number, projectId: string, over: object) => ({ id: id(n), projectId, workItemId: null, taskId: null, presetKey: 'investigate', presetTitle: { th: 'หาสาเหตุ', en: 'Investigate' }, goal: 'หาสาเหตุที่หน้านัดหมายโหลดช้า', origin: 'person', route: 'runner', repos: [], outputs: ['report'], exec: false, web: false, maxCostUsd: 5, knowledgeIds: [], knowledgeLeft: 0, needs: [], attachments: [], artifacts: [], shares: [], write: null, createdAt: AT, createdById: id(1), createdByName: 'วิภา ทองดี', run: null, result: null, reason: null, ...over }) as unknown as AgentTask
export const minutesTasks = [minutesTask(81, PROJECT, { state: 'failed', reason: 'budget_exceeded' }), minutesTask(82, id(83), { state: 'queued', waitReasons: [{ code: 'minutes_budget' }] })]
export const deploy: DeployData = { view: 'deploy', version: 1, steps: [{ text: 'สำรองฐานข้อมูล', doneAt: null }], links: [], rollback: null }
export const marks: TestCaseMark[] = [{ id: 'TC-01', title: 'เลือกวันนัด', status: 'fail', note: 'ปุ่มไม่ตอบสนอง' } as TestCaseMark]
export const templateTask = { key: 'design', title: { th: 'ออกแบบ', en: 'Design' }, executor: 'person', assignee: 'staff', checklist: [{ th: 'ตรวจกับผู้ใช้แล้ว', en: 'Checked with a user' }, { th: 'แนบภาพหน้าจอ', en: 'Screens attached' }] } as unknown as TemplateTask

const agenda = {
  id: id(70), title: 'ประชุมติดตามงานประจำสัปดาห์', meetingAt: AT, endsAt: '2026-12-23T04:15:00.000Z', createdById: id(20), createdByName: 'ประยุทธ์ ศรีสุข', chairId: id(20), chairName: 'ประยุทธ์ ศรีสุข',
  attendees: [], projectId: PROJECT, projectName: 'ระบบนัดหมาย', location: 'ห้องประชุม 2', onlineUrl: null, description: '', extraPoints: [], generalNotes: '', state: 'scheduled', visibility: 'staff',
  reminderMinutes: [15], myResponse: 'pending', canEdit: false, limited: false, series: null, occurrenceDate: null, items: [],
} as unknown as Agenda

/** Rows with a chip on the title's line and buttons beside it (/_mockups/form-rows/lines, 1.128.3). */
const LONG = 'แบบฟอร์มสรุปผลการทดสอบระบบนัดหมายผู้ป่วยนอกสำหรับคณะกรรมการเทคโนโลยีสารสนเทศ'
const template = (n: number, name: string, noAi: boolean) => ({ id: id(n), projectId: PROJECT, scope: 'project', key: `form-${n}`, name, description: '', format: 'docx', fileName: 'form.docx', sizeBytes: 48_000, version: 2, noAi, updatedByName: 'วิภา ทองดี', updatedAt: AT })
const templates = { canEdit: true, templates: [template(90, 'รายงานผลทดสอบ', true), template(91, LONG, true), template(92, 'แบบคำขอ', false)] }
const train = (n: number, name: string, active: boolean) => ({ id: id(n), projectId: PROJECT, streamId: null, streamName: null, name, cadence: 'weekly', day: 3, time: '10:00', leadDays: 2, active, nextDeparture: active ? '2026-12-30T03:00:00.000Z' : null, openRelease: null })
const trains = [train(93, 'รุ่นประจำสัปดาห์', true), train(94, 'รุ่นใหญ่ปลายเดือนของระบบนัดหมายผู้ป่วยนอก', false)]
const phase = (n: number, title: string, state: string) => ({ id: id(n), number: n - 94, title, scope: 'หน้าเลือกวันและเวลานัด', acceptance: '', testCases: '', dependsOn: [], shipsSeparately: false, featureFlag: null, branchMode: null, repos: [], state, wait: null, cancelReason: null, child: null, mrs: [] })
const phases = {
  stepKey: 'develop', stepName: { th: 'พัฒนา', en: 'Develop' }, stepStarted: true, canPlan: true, repos: [], phases: [phase(95, 'เลือกวันนัด', 'planned'), phase(96, 'เลื่อนนัดและแจ้งเตือนผู้ป่วยผ่าน LINE พร้อมบันทึกเหตุผลของการเลื่อน', 'planned')],
  plan: { state: 'confirmed', branchMode: 'after-merge', reason: null, confirmedByName: 'วิภา ทองดี' },
}

/** Answers the pages' API calls. An unknown call gets an empty list and is named in the console. */
export async function mockApi(path: string, opts?: { method?: string; body?: Record<string, unknown> }): Promise<unknown> {
  const p = path.split('?')[0]!
  if (p === '/admin/ai-settings') return { ...minutesSettings, ...opts?.body }
  if (p.endsWith('/runner-minutes')) return p.includes(PROJECT) ? minutesUse : { ...minutesUse, department: null, canChange: false }
  if (p === `/projects/${PROJECT}` && opts?.method === 'PATCH') {
    const v = opts.body?.runnerMinutesBudget
    return Object.assign(minutesProject, v === 'default' ? { runnerMinutesSource: 'default', runnerMinutesBudget: 3000 } : { runnerMinutesSource: v === null ? 'none' : 'own', runnerMinutesBudget: v })
  }
  if (p.endsWith('/file-templates')) return templates
  if (p.endsWith('/release-trains')) return trains
  if (p.endsWith('/phases')) return phases
  if (/\/(step-run|step-runs|work-log)/.test(p)) return null
  if (p === '/hr/planning') return context
  if (p === '/hr/portfolio/settings') return { evidenceRetentionYears: 3 }
  if (p === '/hr/portfolio/mine') return portfolio
  if (p === '/hr/assessment/mine') return { cycleId: CYCLE, submitBy: null, canSubmit: false, mandatory: false, application: null, exam: null, results: [] } satisfies MyAssessment
  if (p.startsWith('/hr/applications/')) return application
  if (p === '/hr/planning/tracks') return [{ id: id(32), code: 'SWE', nameTh: 'วิศวกรซอฟต์แวร์', maxLevel: 4 }]
  if (p === '/timesheet/entries') return { entries: [], editableFrom: '2026-01-01', today: '2026-12-25' }
  if (p === '/timesheet/suggestions') return { date: '2026-12-25', suggestions: [suggestion('a', {}), suggestion('b', { description: 'ประชุมติดตามงานประจำสัปดาห์', minutes: 60, kind: 'meeting' })] }
  if (p === '/timesheet/scope') return { canViewTeam: false, admin: false, projects: [], streams: [], people: [] }
  if (p === '/timesheet/prefs') return prefs
  if (p.endsWith('/outside/result')) return outcome
  if (p === '/runner-queue') return queue
  if (p === '/projects') return [{ id: PROJECT, name: 'ระบบนัดหมาย', status: 'active' }]
  if (p === '/people') return [{ id: id(1), username: 'wipa', displayName: 'วิภา ทองดี', isStaff: true }, { id: id(20), username: 'prayut', displayName: 'ประยุทธ์ ศรีสุข', isStaff: true }]
  if (p === '/me') return me
  if (p.startsWith('/agendas/')) return p.endsWith('/permissions') ? { canEdit: false, canCreate: true } : agenda
  if (p === `/projects/${PROJECT}/repos`) return []
  if (!['/hr/skills', '/hr/plans', '/hr/portfolios', '/hr/applications', '/timesheet/audit', `/projects/${PROJECT}/request-labels`].includes(p)) console.info(`[form-rows mockup] ${path}`)
  return []
}
