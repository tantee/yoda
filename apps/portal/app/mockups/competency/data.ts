import type {
  CareerTrack,
  CatalogueImportResult,
  CertPolicy,
  Competency,
  CompetencyContext,
  CycleDetail,
  DuplicateCheckResult,
  HrAiState,
  HrMe,
  Me,
  RubricDetail,
  RubricVersion,
  SkillDetail,
  SkillReleaseDetail,
  SkillRevision,
  SkillSummary,
} from '@yoda/shared'
import { hrMeFor as staffHrMeFor, mockApiFor as staffMockApiFor, PROFILES } from '../staff/data'

/**
 * Sample data for the competency screenshots (/_mockups/competency/<view>): an invented catalogue (DEMO-C…,
 * T-DEV…), invented skills and the invented people of the staff directory mockup. No organisation's real catalogue.
 */

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const at = (d: string, h = 3) => `${d}T${String(h).padStart(2, '0')}:00:00Z`

export const COMPETENCIES: Competency[] = [
  { id: id(2001), code: 'DEMO-C1', titleTh: 'การออกแบบระบบ', titleEn: 'System design', description: 'วางโครงสร้างระบบให้ตรงความต้องการและดูแลต่อได้', active: true },
  { id: id(2002), code: 'DEMO-C2', titleTh: 'คุณภาพซอฟต์แวร์', titleEn: 'Software quality', description: 'ทดสอบ ทบทวน และวัดคุณภาพของงาน', active: true },
  { id: id(2003), code: 'DEMO-C3', titleTh: 'การดูแลระบบให้พร้อมใช้', titleEn: 'Operations', description: 'ติดตั้ง เฝ้าระวัง และกู้คืนระบบ', active: true },
  { id: id(2004), code: 'DEMO-C4', titleTh: 'การสื่อสารและทำงานเป็นทีม', titleEn: 'Teamwork', description: 'สื่อสารชัดเจนและช่วยเพื่อนร่วมทีม', active: true },
  { id: id(2005), code: 'DEMO-C5', titleTh: 'การจัดการข้อมูลแบบเดิม', titleEn: 'Legacy data handling', description: '', active: false },
]

export const TRACKS: CareerTrack[] = [
  { id: id(2101), code: 'T-DEV', nameTh: 'สายพัฒนาระบบ', nameEn: 'Software development', groupCode: 'G-TECH', maxLevel: 4, active: true },
  { id: id(2102), code: 'T-OPS', nameTh: 'สายโครงสร้างพื้นฐาน', nameEn: 'Infrastructure', groupCode: 'G-TECH', maxLevel: 4, active: true },
  { id: id(2103), code: 'T-SUP', nameTh: 'สายบริการผู้ใช้', nameEn: 'User support', groupCode: 'G-SERVICE', maxLevel: 3, active: true },
]

export const RUBRICS: RubricVersion[] = [
  { id: id(2201), label: 'DEMO rubric 2027', state: 'draft', approvedBy: null, approvedAt: null, sourceHash: 'b3f1', createdAt: at('2026-12-10'), counts: { requirements: 36, criteria: 48, thresholds: 16 } },
  { id: id(2202), label: 'DEMO rubric 2026', state: 'approved', approvedBy: 'ปรียา บุคคล', approvedAt: at('2026-01-15'), sourceHash: 'a91c', createdAt: at('2026-01-10'), counts: { requirements: 36, criteria: 44, thresholds: 16 } },
  { id: id(2203), label: 'DEMO rubric 2025', state: 'retired', approvedBy: 'กมล วิชาการ', approvedAt: at('2025-01-12'), sourceHash: '77d0', createdAt: at('2025-01-05'), counts: { requirements: 30, criteria: 40, thresholds: 12 } },
]

export const RUBRIC_DETAIL: RubricDetail = {
  ...RUBRICS[0]!,
  requirements: [
    { trackCode: 'T-DEV', competencyCode: 'DEMO-C1', careerLevel: 1, requiredLevel: 1 },
    { trackCode: 'T-DEV', competencyCode: 'DEMO-C1', careerLevel: 2, requiredLevel: 2 },
    { trackCode: 'T-DEV', competencyCode: 'DEMO-C2', careerLevel: 2, requiredLevel: 2 },
    { trackCode: 'T-OPS', competencyCode: 'DEMO-C3', careerLevel: 2, requiredLevel: 3 },
    { trackCode: 'T-SUP', competencyCode: 'DEMO-C4', careerLevel: 1, requiredLevel: 0 },
  ],
  criteria: [
    { competencyCode: 'DEMO-C1', variant: '', level: 2, code: 'DEMO-C1-L2-A', title: 'อธิบายทางเลือกการออกแบบอย่างน้อยสองแบบพร้อมข้อดีข้อเสีย', manualReview: false, rule: {} },
    { competencyCode: 'DEMO-C1', variant: '', level: 2, code: 'DEMO-C1-L2-B', title: 'มีเอกสารการออกแบบที่ทีมใช้ต่อได้', manualReview: true, rule: {} },
    { competencyCode: 'DEMO-C2', variant: '', level: 2, code: 'DEMO-C2-L2-A', title: 'งานที่ส่งมีการทดสอบอัตโนมัติครอบคลุมส่วนสำคัญ', manualReview: false, rule: {} },
  ],
  thresholds: [
    { competencyCode: 'DEMO-C1', variant: '', level: 2, minPercent: 60, operator: '>=' },
    { competencyCode: 'DEMO-C2', variant: '', level: 2, minPercent: 70, operator: '>=' },
  ],
}

export const POLICIES: CertPolicy[] = [
  { id: id(2301), version: 2, label: 'DEMO policy 2027', rules: { validityYears: { '1': null, '2': null, '3': 2, '4': 1 }, renewOnMajorUpdate: true, failStepDown: true, mandatorySitting: false, note: 'ตัวอย่างนโยบายสมมติ' }, createdBy: 'ปรียา บุคคล', createdAt: at('2026-12-01') },
  { id: id(2302), version: 1, label: 'DEMO policy 2026', rules: { validityYears: { '1': null, '2': null, '3': 2, '4': 2 }, renewOnMajorUpdate: false, failStepDown: true, mandatorySitting: false, note: '' }, createdBy: 'กมล วิชาการ', createdAt: at('2025-12-01') },
]

type S = [n: number, title: string, kind: 'hard' | 'soft', fc: string[], state: SkillSummary['state'], cur: number | null, draft: number | null, origin?: SkillSummary['draftOrigin'], aliases?: string[]]
const SKILLS_RAW: S[] = [
  [1, 'เขียนการทดสอบอัตโนมัติ', 'hard', ['DEMO-C2'], 'approved', 2, null, null, ['เขียน unit test']],
  [2, 'ทบทวนโค้ดของเพื่อนร่วมทีม', 'hard', ['DEMO-C2', 'DEMO-C4'], 'approved', 1, 2, 'human'],
  [3, 'ออกแบบโครงสร้างฐานข้อมูล', 'hard', ['DEMO-C1'], 'approved', 3, null],
  [4, 'เฝ้าระวังและแจ้งเตือนระบบ', 'hard', ['DEMO-C3'], 'approved', 1, null],
  [5, 'กู้คืนระบบจากข้อมูลสำรอง', 'hard', ['DEMO-C3'], 'draft', null, 1, 'ai'],
  [6, 'อธิบายเรื่องเทคนิคให้ผู้ใช้เข้าใจ', 'soft', ['DEMO-C4'], 'approved', 1, null],
  [7, 'วางแผนงานร่วมกับผู้ใช้', 'soft', ['DEMO-C4', 'DEMO-C1'], 'draft', null, 1, 'import'],
  [8, 'บันทึกข้อมูลด้วยแบบฟอร์มกระดาษ', 'hard', ['DEMO-C5'], 'obsolete', 1, null],
  [9, 'เขียน unit test', 'hard', ['DEMO-C2'], 'merged', 1, null],
]
export const SKILLS: SkillSummary[] = SKILLS_RAW.map(([n, title, kind, fc, state, cur, draft, origin, aliases]) => ({
  id: id(2400 + n), code: `SK-${String(n).padStart(4, '0')}`, title, kind, fcCodes: fc, aliases: aliases ?? [], state, currentSeq: cur, draftSeq: draft, draftOrigin: draft ? origin ?? 'human' : null,
  mergedInto: n === 9 ? { id: id(2401), code: 'SK-0001', title: 'เขียนการทดสอบอัตโนมัติ' } : null, updatedAt: at(n % 2 ? '2026-12-09' : '2026-12-10', 2 + n), version: 2,
}))

const rev = (seq: number, title: string, over: Partial<SkillRevision> = {}): SkillRevision => ({
  id: id(2500 + seq), seq, kind: 'hard', title, description: 'ทบทวนการเปลี่ยนแปลงของเพื่อนร่วมทีมก่อนรวมเข้าระบบ ชี้จุดเสี่ยงและเสนอทางแก้อย่างสุภาพ',
  fcLinks: [{ code: 'DEMO-C2', rationale: 'ช่วยให้ข้อบกพร่องถูกพบก่อนถึงผู้ใช้' }, { code: 'DEMO-C4', rationale: 'การให้ความเห็นที่ชัดเจนและสุภาพ' }],
  levels: [
    { level: 1, expectation: 'อ่านและให้ความเห็นในงานเล็กได้ตามรายการตรวจของทีม', evidence: ['ความเห็นในคำขอรวมโค้ด 3 รายการ'] },
    { level: 2, expectation: 'ทบทวนงานทั่วไปได้เอง ชี้ปัญหาด้านความถูกต้องและการทดสอบ', evidence: ['คำขอรวมโค้ดที่ทบทวนแล้วพบข้อบกพร่องก่อนใช้งาน'] },
    { level: 3, expectation: 'ทบทวนงานที่กระทบหลายส่วน และสอนผู้อื่นให้ทบทวนได้', evidence: [] },
  ],
  origin: 'human', reason: '', contentHash: 'h' + seq, createdBy: 'ธนา บริการ', createdAt: at('2026-01-20'), ...over,
})
export const SKILL_DETAIL: SkillDetail = {
  ...SKILLS[1]!,
  current: rev(1, 'ทบทวนโค้ดของเพื่อนร่วมทีม'),
  draft: rev(2, 'ทบทวนโค้ดของเพื่อนร่วมทีม', {
    createdBy: 'วรา ระบบดี', createdAt: at('2026-12-10', 4), reason: 'เพิ่มระดับ 4 และหลักฐานที่ชัดขึ้น',
    levels: [...rev(1, '').levels, { level: 4, expectation: 'กำหนดแนวทางการทบทวนของฝ่าย และวัดผลว่าช่วยลดข้อบกพร่องได้', evidence: ['แนวทางการทบทวนที่ฝ่ายใช้'] }],
  }),
  revisions: [],
  decisions: [{ id: id(2601), decision: 'approve', revisionSeq: 1, reason: '', actorName: 'ปรียา บุคคล', actorRole: 'hr_admin', mergedInto: null, selfApproved: false, createdAt: at('2026-01-22') }],
  ownDraft: false,
}
SKILL_DETAIL.revisions = [SKILL_DETAIL.draft!, SKILL_DETAIL.current!]

export const DUPLICATES: DuplicateCheckResult = {
  ai: 'not_asked',
  candidates: [{ id: id(2401), code: 'SK-0001', title: 'เขียนการทดสอบอัตโนมัติ', state: 'approved', similarity: 0.62, verdict: null, verdictReason: null }],
}

const phases: CycleDetail['phases'] = [
  { phase: 'skill_revision', opensOn: '2026-12-01', closesOn: '2026-12-31' },
  { phase: 'supervisor_planning', opensOn: '2027-01-04', closesOn: '2027-01-29' },
  { phase: 'portfolio', opensOn: '2027-02-01', closesOn: '2027-06-30' },
  { phase: 'submission', opensOn: '2027-07-01', closesOn: '2027-07-15' },
  { phase: 'supervisor_review', opensOn: '2027-07-16', closesOn: '2027-07-31' },
  { phase: 'committee_review', opensOn: '2027-08-02', closesOn: '2027-08-27' },
  { phase: 'results', opensOn: '2027-09-15', closesOn: '2027-09-30' },
  { phase: 'certification_effective', opensOn: '2027-10-01', closesOn: '2028-09-30' },
]
export const CYCLES: CycleDetail[] = [
  {
    id: id(2701), label: 'รอบปีงบประมาณ 2570', assessmentFy: 2027, certificationFy: 2028, state: 'published',
    policy: { id: id(2301), version: 2, label: 'DEMO policy 2027' }, rubric: { id: id(2202), label: 'DEMO rubric 2026', state: 'approved' },
    timelineRevision: 2, phases, releaseId: id(2801), version: 4, createdAt: at('2026-11-20'),
    revisions: [
      { revision: 2, publishedBy: 'ปรียา บุคคล', publishedAt: at('2026-11-28'), reason: 'เลื่อนช่วงหัวหน้างานวางแผนให้พ้นวันหยุดปีใหม่', phases },
      { revision: 1, publishedBy: 'ปรียา บุคคล', publishedAt: at('2026-11-21'), reason: '', phases: phases.map((p) => (p.phase === 'supervisor_planning' ? { ...p, opensOn: '2026-12-28' } : p)) },
    ],
  },
  {
    id: id(2702), label: 'รอบปีงบประมาณ 2569', assessmentFy: 2026, certificationFy: 2027, state: 'closed',
    policy: { id: id(2302), version: 1, label: 'DEMO policy 2026' }, rubric: { id: id(2202), label: 'DEMO rubric 2026', state: 'approved' },
    timelineRevision: 1, phases: [], releaseId: id(2802), version: 6, createdAt: at('2025-11-15'), revisions: [],
  },
]

export const RELEASE: SkillReleaseDetail = {
  id: id(2801), cycleId: id(2701), cycleLabel: 'รอบปีงบประมาณ 2570', frozenAt: at('2026-12-11', 2), frozenBy: 'ปรียา บุคคล', count: 5,
  previous: { id: id(2802), cycleLabel: 'รอบปีงบประมาณ 2569' },
  items: [
    { skillId: id(2401), code: 'SK-0001', title: 'เขียนการทดสอบอัตโนมัติ', seq: 2, change: 'updated', previousSeq: 1 },
    { skillId: id(2406), code: 'SK-0006', title: 'อธิบายเรื่องเทคนิคให้ผู้ใช้เข้าใจ', seq: 1, change: 'new', previousSeq: null },
    { skillId: id(2402), code: 'SK-0002', title: 'ทบทวนโค้ดของเพื่อนร่วมทีม', seq: 1, change: 'unchanged', previousSeq: 1 },
    { skillId: id(2403), code: 'SK-0003', title: 'ออกแบบโครงสร้างฐานข้อมูล', seq: 3, change: 'unchanged', previousSeq: 3 },
    { skillId: id(2404), code: 'SK-0004', title: 'เฝ้าระวังและแจ้งเตือนระบบ', seq: 1, change: 'unchanged', previousSeq: 1 },
  ],
  obsolete: [
    { skillId: id(2408), code: 'SK-0008', title: 'บันทึกข้อมูลด้วยแบบฟอร์มกระดาษ', previousSeq: 1, mergedInto: null },
    { skillId: id(2409), code: 'SK-0009', title: 'เขียน unit test', previousSeq: 1, mergedInto: 'SK-0001' },
  ],
  counts: { new: 1, updated: 1, unchanged: 3, obsolete: 2 },
}

const zero = { create: 0, update: 0, unchanged: 0, error: 0 }
export const IMPORT_RESULT: CatalogueImportResult = {
  dryRun: true, applied: false, fileError: null,
  counts: { competencies: { ...zero, create: 1, update: 1, unchanged: 3 }, tracks: { ...zero, unchanged: 3 }, rubric: { ...zero, create: 1 }, policy: zero, skills: { ...zero, create: 12 } },
  errors: [],
}

export const HR_AI: HrAiState = { enabled: true, model: 'self_hosted', hosts: [], draftModel: 'local/qwen3-32b', draftHost: '10.0.0.20', draftSelfHosted: true, draftProblem: null }

export type View = 'skills' | 'skill' | 'staff-skills' | 'catalogue' | 'rubrics' | 'policies' | 'cycles' | 'hr-ai'

const WINDOW = { cycleId: id(2701), label: 'รอบปีงบประมาณ 2570', opensOn: '2026-12-01', closesOn: '2026-12-31' }

/** Who looks: a supervisor in the skill revision window, a staff member, the HR admin, or a Yoda administrator. */
export function contextFor(view: View): CompetencyContext {
  if (view === 'skills' || view === 'skill') return { manage: false, reader: false, seesDrafts: true, canDraft: true, canDecide: true, window: WINDOW, aiBlock: null }
  if (view === 'staff-skills') return { manage: false, reader: false, seesDrafts: false, canDraft: false, canDecide: false, window: WINDOW, aiBlock: null }
  return { manage: true, reader: true, seesDrafts: true, canDraft: true, canDecide: true, window: WINDOW, aiBlock: null }
}

export function meFor(view: View): Me {
  if (view === 'hr-ai') return { id: id(101), username: 'kamol', displayName: 'กมล วิชาการ', email: null, isStaff: true, isAdmin: true } as Me
  if (view === 'staff-skills') return { id: id(102), username: 'somying', displayName: 'สมหญิง ใจดี', email: null, isStaff: true, isAdmin: false } as Me
  if (view === 'skills' || view === 'skill') return { id: id(103), username: 'thana', displayName: 'ธนา บริการ', email: null, isStaff: true, isAdmin: false } as Me
  return { id: id(104), username: 'preeya', displayName: 'ปรียา บุคคล', email: null, isStaff: true, isAdmin: false } as Me
}

export function hrMeFor(view: View): HrMe {
  if (view === 'hr-ai') return staffHrMeFor('admin')
  if (view === 'staff-skills') return staffHrMeFor('me')
  if (view === 'skills' || view === 'skill') return staffHrMeFor('team')
  return staffHrMeFor('directory')
}

export function mockApiFor(view: View) {
  const staffApi = staffMockApiFor(view === 'hr-ai' ? 'admin' : 'directory')
  const skills = view === 'staff-skills' ? SKILLS.filter((s) => s.state === 'approved').map((s) => ({ ...s, draftSeq: null, draftOrigin: null })) : SKILLS
  return async (path: string, opts: { method?: string; body?: unknown } = {}): Promise<unknown> => {
    const clean = path.split('?')[0]!
    const method = opts.method ?? 'GET'
    if (method === 'POST' && clean === '/hr/catalogue/import') return structuredClone(IMPORT_RESULT)
    if (method === 'POST' && clean === '/hr/skills/duplicates') return structuredClone(DUPLICATES)
    const routes: [RegExp, (m: RegExpMatchArray) => unknown][] = [
      [/^\/hr\/competency\/context$/, () => contextFor(view)],
      [/^\/hr\/competencies$/, () => COMPETENCIES],
      [/^\/hr\/tracks$/, () => TRACKS],
      [/^\/hr\/rubrics$/, () => RUBRICS],
      [/^\/hr\/rubrics\/[^/]+$/, () => RUBRIC_DETAIL],
      [/^\/hr\/policies$/, () => POLICIES],
      [/^\/hr\/skills$/, () => skills],
      [/^\/hr\/skills\/([^/]+)$/, () => SKILL_DETAIL],
      [/^\/hr\/cycles$/, () => CYCLES.map(({ revisions: _r, ...c }) => c)],
      [/^\/hr\/cycles\/([^/]+)$/, (m) => CYCLES.find((c) => c.id === m[1])],
      [/^\/hr\/releases\/([^/]+)$/, (m) => (m[1] === RELEASE.id ? RELEASE : { ...RELEASE, id: m[1], cycleId: id(2702), cycleLabel: 'รอบปีงบประมาณ 2569', previous: null, items: RELEASE.items.map((i) => ({ ...i, change: 'new', previousSeq: null })), obsolete: [], counts: { new: 5, updated: 0, unchanged: 0, obsolete: 0 } })],
      [/^\/admin\/hr-ai$/, () => HR_AI],
    ]
    if (method === 'GET') {
      for (const [re, fn] of routes) {
        const m = clean.match(re)
        if (m) {
          const out = fn(m)
          if (out !== undefined) return structuredClone(out)
        }
      }
    }
    return staffApi(path, opts)
  }
}

export { PROFILES }
