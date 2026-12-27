import type { CoordinatorAsk, CoordinatorLogEntry, CoordinatorPeriod, CoordinatorReview, CoordinatorView } from '@yoda/shared'

/**
 * Sample coordinator views for the phase A, B, C and D screenshots (/_mockups/coordinator-built/*) and the portal tests. Times are
 * relative to `now` so "52 minutes ago" stays true whenever the page is rendered.
 */
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

export function sampleView(now: Date, over: Partial<CoordinatorView> = {}): CoordinatorView {
  const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString()
  const log = (n: number, min: number, e: Partial<CoordinatorLogEntry>): CoordinatorLogEntry => ({
    id: id(100 + n),
    at: ago(min),
    kind: 'watch',
    code: 'signal_raised',
    level: 'info',
    phaseId: null,
    phaseNumber: null,
    signal: null,
    params: {},
    actorName: null,
    reason: null,
    ...e,
  })
  const extras = { hold: null, manual: false, counters: { retriesToday: 0, moves: 0 }, review: null, reviewOff: null, reviewGate: null, waiting: [], waitsForPeople: false, wait: null, dependsOn: [], periods: [] }
  /** Periods from minutes ago: [kind, from], each up to the next one, the last up to `end`. */
  const time = (end: number, ...l: [CoordinatorPeriod['kind'], number][]): CoordinatorPeriod[] => l.map(([kind, from], i) => ({ kind, from: ago(from), to: ago(l[i + 1]?.[1] ?? end) }))
  return {
    mode: 'propose',
    acting: 'yes',
    rulesOnly: false,
    replans: 0,
    asks: [],
    mergeOrder: null,
    releasePlan: null,
    assignees: [],
    applies: true,
    state: 'watching',
    paused: null,
    canControl: true,
    lastTickAt: ago(3),
    budget: { usd: 4.2, capUsd: 15, minutes: 212, capMinutes: 600 },
    signals: [],
    phases: [
      {
        ...extras,
        id: id(1), number: 1, title: 'ตารางนัดและ API วันว่าง', state: 'done', childId: id(11),
        runner: { name: 'lab-mac-02', online: true, running: false }, progress: { done: 3, total: 3 },
        lastActivityAt: ago(18 * 60), startedAt: ago(30 * 60), endedAt: ago(18 * 60),
        periods: time(18 * 60, ['work', 30 * 60], ['people', 27 * 60], ['work', 21 * 60], ['people', 20 * 60]),
        mr: { id: id(412), state: 'opened', iid: 412, url: 'https://git.example.invalid/opd/line/-/merge_requests/412', pipeline: 'success' }, signals: [],
      },
      {
        ...extras,
        id: id(2), number: 2, title: 'หน้าเลือกวันนัดใน LINE (LIFF)', state: 'running', childId: id(12),
        runner: { name: 'lab-mac-02', online: true, running: true }, progress: { done: 1, total: 3 },
        lastActivityAt: ago(4), startedAt: ago(20 * 60), endedAt: null,
        periods: time(0, ['idle', 20 * 60], ['work', 17 * 60], ['people', 12 * 60], ['work', 2 * 60]),
        mr: { id: id(418), state: 'opened', iid: 418, url: 'https://git.example.invalid/opd/line/-/merge_requests/418', pipeline: 'running' }, signals: [],
      },
      {
        ...extras,
        id: id(3), number: 3, title: 'ข้อความเตือนก่อนวันนัด', state: 'running', childId: id(13),
        runner: { name: 'build-linux-01', online: false, running: true }, progress: { done: 1, total: 3 },
        lastActivityAt: ago(52), startedAt: ago(16 * 60), endedAt: null,
        periods: time(0, ['work', 16 * 60], ['idle', 9 * 60], ['work', 3 * 60]),
        mr: { id: id(419), state: 'opened', iid: 419, url: 'https://git.example.invalid/opd/line/-/merge_requests/419', pipeline: 'failed' },
        signals: [
          { signal: 'run_held', level: 'warning', since: ago(31), params: { runner: 'build-linux-01', holdUntil: new Date(now.getTime() + 23 * 3600_000).toISOString() } },
          { signal: 'checks_failed', level: 'error', since: ago(55), params: { mrIid: 419 } },
        ],
      },
      {
        ...extras,
        id: id(4), number: 4, title: 'รายงานการเลื่อนนัดสำหรับคลินิก', state: 'planned', childId: null,
        runner: null, progress: { done: 0, total: 3 }, lastActivityAt: null, startedAt: null, endedAt: null, mr: null, signals: [], wait: 'depends_on', dependsOn: [2, 3],
      },
    ],
    questions: [
      { id: id(50), kind: 'proposal', proposalKind: 'step_advance', summary: 'เฟส 2 ตรวจโค้ดผ่านแล้ว พร้อมไปขั้นถัดไป', workItemId: id(12), phaseNumber: 2, createdAt: ago(40) },
    ],
    log: [
      log(1, 31, { level: 'warning', phaseId: id(3), phaseNumber: 3, signal: 'run_held', params: { runner: 'build-linux-01', holdUntil: new Date(now.getTime() + 23 * 3600_000).toISOString(), notified: 2 } }),
      log(2, 55, { level: 'error', phaseId: id(3), phaseNumber: 3, signal: 'checks_failed', params: { mrIid: 419, notified: 2 } }),
      log(3, 70, { code: 'phase_progress', phaseId: id(2), phaseNumber: 2, params: { done: 1, total: 3, phase: 2 } }),
      log(4, 18 * 60, { code: 'phase_state', phaseId: id(1), phaseNumber: 1, params: { from: 'running', to: 'done', phase: 1 } }),
      log(5, 19 * 60, { code: 'signal_cleared', phaseId: id(1), phaseNumber: 1, signal: 'no_progress', params: { runner: 'lab-mac-02', minutes: 35 } }),
      log(6, 22 * 60, { code: 'digest_sent', kind: 'system', params: { recipients: 4 } }),
      log(7, 30 * 60, { code: 'watch_started', kind: 'system', params: { phases: 4 } }),
    ],
    ...over,
  }
}

/** 1.128.2: every task of phase 1 is done, and only people can move it on (three discussion points); phase 2 waits for its merge. */
export function sampleWaitingView(now: Date, over: Partial<CoordinatorView> = {}): CoordinatorView {
  const base = sampleView(now)
  const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString()
  const [p1, p2, , p4] = base.phases
  const h = 60
  return {
    ...base,
    questions: [],
    phases: [
      {
        ...p1!, title: 'Backend: payer model, encounter APIs and cashier split', state: 'running', startedAt: ago(74 * h), endedAt: null, lastActivityAt: ago(2 * h),
        waitsForPeople: true,
        waiting: [
          { kind: 'discussions', discussions: [
            { id: id(81), question: 'ทีมบัญชี: ใบแจ้งหนี้หนึ่งใบที่มีผู้จ่ายหลายราย ระบบบัญชีแยกลูกหนี้ให้แต่ละรายหรือไม่?' },
            { id: id(82), question: 'ทีมบัญชี: รับฟิลด์ส่วนลดเฉพาะผู้จ่ายในข้อความใบแจ้งหนี้ได้หรือไม่?' },
            { id: id(83), question: 'ขอให้ผู้ขอยืนยันกฎ 3 ข้อที่ผู้ตรวจโค้ดถามไว้' },
          ] },
        ],
        review: { ...sampleReview(now, { round: 1, sentBack: false }), state: 'cancelled', verdict: null, findings: [], summary: '', reviewerRunner: null, reviewerModel: null, writerModel: null, endedAt: ago(45) },
        periods: [
          { kind: 'idle', from: ago(74 * h), to: ago(72 * h) },
          { kind: 'work', from: ago(72 * h), to: ago(69 * h) },
          { kind: 'people', from: ago(69 * h), to: ago(46 * h) },
          { kind: 'work', from: ago(46 * h), to: ago(44 * h) },
          { kind: 'people', from: ago(44 * h), to: ago(0) },
        ],
      },
      { ...p4!, number: 2, title: 'UI: payer list, cashier charges per payer and shift report', wait: 'merge', dependsOn: [1] },
      { ...p2!, id: id(5), number: 3, title: 'รายงานปิดกะ', waitsForPeople: true, waiting: [{ kind: 'task', taskId: id(90), title: { th: 'ตรวจโค้ด', en: 'Code review' }, person: 'สมชาย ใจดี' }, { kind: 'question', person: 'วิภา ทองดี' }] },
    ],
    ...over,
  }
}

/** 1.128.5: phase 1 is done and phase 2 waits for its merge request to merge. */
export function sampleMergeWaitView(now: Date, over: Partial<CoordinatorView> = {}): CoordinatorView {
  const base = sampleWaitingView(now)
  const [p1, p2] = base.phases
  return {
    ...base,
    signals: [],
    phases: [{ ...p1!, state: 'done', progress: { done: 3, total: 3 }, endedAt: new Date(now.getTime() - 60 * 60_000).toISOString(), waitsForPeople: false, waiting: [], signals: [] }, p2!],
    mergeOrder: { updatesBranches: false, steps: [{ phaseId: p1!.id, phaseNumber: 1, title: p1!.title, position: 1, mr: { id: id(412), iid: 412, url: p1!.mr!.url, pipeline: 'success', state: 'opened' }, ready: true, needs: [], why: ['ready'] }] },
    ...over,
  }
}

/** Phase B: the same item while the coordinator acts and asks (re-queued phase 2, phase 3 held on a question). */
export function sampleActView(now: Date, over: Partial<CoordinatorView> = {}): CoordinatorView {
  const base = sampleView(now)
  const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString()
  const ask: CoordinatorAsk = {
    id: id(60),
    workItemId: id(10),
    phaseId: id(3),
    phaseNumber: 3,
    reason: 'checks_failing',
    params: { phase: 3, checks: 2, attempts: 2, runner: 'build-linux-01' },
    state: 'open',
    askedToId: id(70),
    askedToName: 'สมชาย ใจดี',
    askedAt: ago(35),
    remindedAt: null,
    escalatedAt: null,
    choices: ['retry', 'take_over', 'send_back', 'split'],
    recommended: 'split',
    recommendedBy: 'ai',
    aiReason: 'ข้อความเตือนกับการตั้งเวลาส่งเป็นสองเรื่องที่แยกกันได้ การตรวจล้มที่ส่วนตั้งเวลาทั้งสองครั้ง แบ่งเฟสจะช่วยให้ส่วนข้อความผ่านก่อน',
    replan: null,
    split: { first: { title: 'ข้อความเตือน (แม่แบบและการแสดงผล)', scope: 'แม่แบบข้อความเตือนก่อนวันนัดและหน้าตัวอย่าง', acceptance: '', testCases: '' }, second: { title: 'ตั้งเวลาส่งข้อความเตือน', scope: 'งานตั้งเวลาส่ง 1 วันก่อนนัด และการส่งซ้ำเมื่อส่งไม่สำเร็จ', acceptance: '', testCases: '' } },
    answer: null,
    note: null,
    answeredByName: null,
    answeredAt: null,
    canAnswer: true,
    canPlan: true,
    createdAt: ago(35),
  }
  const answered: CoordinatorAsk = {
    ...ask,
    id: id(61),
    phaseId: id(2),
    phaseNumber: 2,
    reason: 'runner_gone',
    params: { phase: 2, runner: 'lab-mac-05' },
    state: 'answered',
    askedToName: 'วิภา ทองดี',
    askedAt: ago(26 * 60),
    choices: ['move_now', 'wait'],
    recommended: 'move_now',
    recommendedBy: 'rules',
    aiReason: null,
    split: null,
    answer: 'move_now',
    answeredByName: 'วิภา ทองดี',
    answeredAt: ago(25 * 60),
    canAnswer: false,
    canPlan: false,
  }
  const log = (n: number, min: number, e: Partial<CoordinatorLogEntry>): CoordinatorLogEntry => ({
    id: id(200 + n), at: ago(min), kind: 'auto', code: 'acted', level: 'info', phaseId: null, phaseNumber: null, signal: null, params: {}, actorName: null, reason: null, ...e,
  })
  return {
    ...base,
    asks: [ask, answered],
    phases: base.phases.map((p) =>
      p.number === 3
        ? { ...p, hold: { at: ago(35), byName: null, reason: 'question' } }
        : p.number === 2
          ? { ...p, counters: { retriesToday: 1, moves: 1 } }
          : p,
    ),
    log: [
      log(1, 35, { kind: 'propose', code: 'asked', level: 'warning', phaseId: id(3), phaseNumber: 3, params: { reason: 'checks_failing', person: 'สมชาย ใจดี', phase: 3 } }),
      log(2, 48, { phaseId: id(2), phaseNumber: 2, params: { action: 'retry', runner: 'lab-mac-02', minutes: 64, phase: 2 } }),
      log(3, 80, { phaseId: id(2), phaseNumber: 2, params: { action: 'nudge', runner: 'lab-mac-02', minutes: 34, phase: 2 } }),
      log(4, 25 * 60, { kind: 'person', actorName: 'วิภา ทองดี', phaseId: id(2), phaseNumber: 2, params: { action: 'move', runner: 'lab-mac-05', phase: 2 } }),
      log(5, 25 * 60 + 1, { kind: 'person', code: 'answered', actorName: 'วิภา ทองดี', phaseId: id(2), phaseNumber: 2, params: { choice: 'move_now', reason: 'runner_gone', phase: 2 } }),
      ...base.log,
    ],
    ...over,
  }
}

/** Phase C: an independent review round of phase 2 (round 2 of 3 found a blocking issue and sent the code back). */
export function sampleReview(now: Date, over: Partial<CoordinatorReview> = {}): CoordinatorReview {
  const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString()
  return {
    id: id(80),
    round: 2,
    maxRounds: 3,
    state: 'blocking',
    verdict: 'blocking',
    headSha: '4f1c2a9d7e3b',
    findings: [
      { severity: 'blocking', file: 'apps/liff/src/api/slots.ts', line: 42, title: 'Slot API returns other patients\' bookings', scenario: 'A user opens the LIFF page with ?clinic=other and the API returns every booked slot of that clinic with the patient names, because the query never filters by the signed-in LINE user.', fix: 'Filter by the signed-in user and return only free/busy for other bookings.' },
      { severity: 'should_fix', file: 'apps/liff/src/pages/pick.vue', line: 88, title: 'Double submit books twice', scenario: 'Tapping "จอง" twice on a slow network sends two POSTs; both succeed and the patient holds two slots.', fix: 'Disable the button while the request runs and make the POST idempotent.' },
      { severity: 'note', file: 'apps/liff/src/api/slots.ts', line: null, title: 'No test for a fully booked day', scenario: '', fix: '' },
    ],
    summary: 'The slot listing leaks other bookings; the rest of the change matches the phase scope.',
    writerModel: 'claude-sonnet-5-5',
    reviewerModel: 'claude-opus-5-5',
    reviewerRunner: 'build-linux-01',
    sameModel: false,
    sentBack: true,
    attached: false,
    agentTaskId: id(81),
    startedAt: ago(42),
    endedAt: ago(31),
    ...over,
  }
}

/** Phase C: the panel with the independent review on phases 1 (clean) and 2 (blocking, sent back), and its log. */
export function sampleReviewView(now: Date, over: Partial<CoordinatorView> = {}): CoordinatorView {
  const base = sampleActView(now)
  const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString()
  const log = (n: number, min: number, e: Partial<CoordinatorLogEntry>): CoordinatorLogEntry => ({
    id: id(300 + n), at: ago(min), kind: 'auto', code: 'acted', level: 'info', phaseId: id(2), phaseNumber: 2, signal: null, params: {}, actorName: null, reason: null, ...e,
  })
  return {
    ...base,
    phases: base.phases.map((p) =>
      p.number === 1
        ? { ...p, review: sampleReview(now, { id: id(82), round: 1, state: 'clean', verdict: 'clean', findings: [{ severity: 'note', file: 'apps/core/src/slots.ts', line: 12, title: 'Magic number for the slot length', scenario: '', fix: '' }], sentBack: false, startedAt: ago(19 * 60), endedAt: ago(18 * 60 + 40) }), reviewGate: { state: 'open' as const, since: ago(18 * 60 + 38), reason: 'clean' as const, byName: null, note: null, canSkip: false } }
        : p.number === 2
          ? { ...p, review: sampleReview(now), reviewGate: { state: 'held' as const, since: ago(55), reason: null, byName: null, note: null, canSkip: true } }
          : p,
    ),
    log: [
      log(1, 30, { params: { action: 'review_fix', round: 2, findings: 2, phase: 2 } }),
      log(2, 31, { code: 'review_done', level: 'warning', params: { verdict: 'blocking', round: 2, max: 3, blocking: 1, shouldFix: 1, notes: 1, phase: 2 } }),
      log(3, 42, { code: 'review_started', params: { round: 2, max: 3, phase: 2 } }),
      ...base.log,
    ].sort((a, b) => b.at.localeCompare(a.at)),
    ...over,
  }
}

/**
 * Phase D: phase 3 was split, so the coordinator proposes a revised plan (asked of the PM), works out the merge order of
 * the open phase merge requests, and proposes the release with its blockers and draft notes.
 */
export function sampleReleaseView(now: Date, over: Partial<CoordinatorView> = {}): CoordinatorView {
  const base = sampleReviewView(now)
  const ago = (min: number) => new Date(now.getTime() - min * 60_000).toISOString()
  const mr = (iid: number) => `https://git.example.invalid/opd/line/-/merge_requests/${iid}`
  const replan: CoordinatorAsk = {
    ...base.asks[0]!,
    id: id(62),
    phaseId: id(3),
    phaseNumber: 3,
    reason: 'replan',
    params: { phase: 3, trigger: 'split', changes: 2 },
    askedToName: 'วิภา ทองดี',
    askedAt: ago(9),
    choices: ['apply_replan', 'keep_plan'],
    recommended: 'apply_replan',
    recommendedBy: 'ai',
    aiReason: null,
    split: null,
    replan: {
      trigger: 'split',
      reason: 'เฟส 3 ถูกแบ่งเป็นแม่แบบข้อความกับการตั้งเวลาส่ง รายงานการเลื่อนนัดใช้ข้อมูลการส่งซ้ำ จึงควรทำหลังการตั้งเวลาส่ง และควรมีเฟสทดสอบกับคลินิกนำร่องก่อนเปิดใช้',
      changes: [
        { op: 'move', title: 'รายงานการเลื่อนนัดสำหรับคลินิก', from: null, position: 5, why: 'ใช้ข้อมูลการส่งซ้ำจากเฟสตั้งเวลาส่ง' },
        { op: 'add', title: 'ทดสอบกับคลินิกนำร่อง', from: null, position: null, why: 'ยืนยันข้อความเตือนกับผู้ป่วยจริงก่อนเปิดทุกคลินิก' },
      ],
      phases: [
        { title: 'ตารางนัดและ API วันว่าง', started: true, isNew: false },
        { title: 'หน้าเลือกวันนัดใน LINE (LIFF)', started: true, isNew: false },
        { title: 'ข้อความเตือน (แม่แบบและการแสดงผล)', started: true, isNew: false },
        { title: 'ตั้งเวลาส่งข้อความเตือน', started: false, isNew: false },
        { title: 'รายงานการเลื่อนนัดสำหรับคลินิก', started: false, isNew: false },
        { title: 'ทดสอบกับคลินิกนำร่อง', started: false, isNew: true },
      ],
    },
  }
  const log = (n: number, min: number, e: Partial<CoordinatorLogEntry>): CoordinatorLogEntry => ({
    id: id(400 + n), at: ago(min), kind: 'watch', code: 'merge_order', level: 'info', phaseId: null, phaseNumber: null, signal: null, params: {}, actorName: null, reason: null, ...e,
  })
  return {
    ...base,
    replans: 1,
    asks: [replan, ...base.asks.filter((a) => a.state !== 'open')],
    mergeOrder: {
      updatesBranches: false,
      steps: [
        { phaseId: id(1), phaseNumber: 1, title: 'ตารางนัดและ API วันว่าง', position: 1, mr: { id: id(412), iid: 412, url: mr(412), pipeline: 'success', state: 'opened' }, ready: true, needs: [], why: ['depends', 'ready'] },
        { phaseId: id(2), phaseNumber: 2, title: 'หน้าเลือกวันนัดใน LINE (LIFF)', position: 2, mr: { id: id(418), iid: 418, url: mr(418), pipeline: 'running', state: 'opened' }, ready: false, needs: [{ code: 'after_phase', params: { phase: 1 } }, { code: 'review_open', params: {} }, { code: 'checks_running', params: {} }], why: ['depends'] },
        { phaseId: id(3), phaseNumber: 3, title: 'ข้อความเตือนก่อนวันนัด', position: 3, mr: { id: id(419), iid: 419, url: mr(419), pipeline: 'failed', state: 'opened' }, ready: false, needs: [{ code: 'stacked_on', params: { phase: 2 } }, { code: 'checks_failing', params: {} }, { code: 'behind', params: { by: 4 } }, { code: 'migration_collision', params: { number: '0031', phase: 1 } }], why: ['stacked', 'migration'] },
      ],
    },
    releasePlan: {
      groups: [
        {
          kind: 'with_item',
          phases: [
            { id: id(1), number: 1, title: 'ตารางนัดและ API วันว่าง', flag: null },
            { id: id(2), number: 2, title: 'หน้าเลือกวันนัดใน LINE (LIFF)', flag: null },
            { id: id(3), number: 3, title: 'ข้อความเตือนก่อนวันนัด', flag: null },
          ],
          release: { id: id(90), version: '2.4.0', state: 'planning', proposed: true, train: 'รอบ ม.ค.' },
          blockers: [
            { code: 'approvals', phaseNumber: null, params: {} },
            { code: 'review_open', phaseNumber: 2, params: {} },
            { code: 'checks', phaseNumber: 3, params: {} },
            { code: 'behind', phaseNumber: 3, params: { by: 4 } },
          ],
        },
        {
          kind: 'alone',
          phases: [{ id: id(4), number: 4, title: 'รายงานการเลื่อนนัดสำหรับคลินิก', flag: 'clinic_reschedule_report' }],
          release: { id: id(90), version: '2.4.0', state: 'planning', proposed: true, train: 'รอบ ม.ค.' },
          blockers: [{ code: 'not_merged', phaseNumber: 4, params: {} }, { code: 'flag_depends', phaseNumber: 4, params: { phase: 3 } }],
        },
      ],
      notes: {
        th: '- เฟส 1: ตารางนัดและ API วันว่าง\n- เฟส 2: หน้าเลือกวันนัดใน LINE (LIFF)\n- เฟส 3: ข้อความเตือนก่อนวันนัด\n- เฟส 4: รายงานการเลื่อนนัดสำหรับคลินิก (flag clinic_reschedule_report)',
        en: '- Phase 1: Appointment slots and the free-slot API\n- Phase 2: Pick a date in LINE (LIFF)\n- Phase 3: Reminder before the appointment\n- Phase 4: Reschedule report for clinics (flag clinic_reschedule_report)',
      },
    },
    log: [
      log(1, 9, { kind: 'propose', code: 'replan', phaseId: id(3), phaseNumber: 3, params: { outcome: 'proposed', trigger: 'split', changes: 2, phase: 3 } }),
      log(2, 10, { params: { order: '1,2,3', ready: 1, waiting: 2, behind: 1 } }),
      log(3, 10, { code: 'release_plan', params: { groups: 2, blockers: 6 } }),
      ...base.log,
    ].sort((a, b) => b.at.localeCompare(a.at)),
    ...over,
  }
}
