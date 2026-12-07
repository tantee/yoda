import type { CoordinatorLogEntry, CoordinatorView } from '@yoda/shared'

/**
 * Sample coordinator views for the phase A screenshots (/_mockups/coordinator/built-*) and the portal tests. Times are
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
  return {
    applies: true,
    state: 'watching',
    paused: null,
    canControl: true,
    lastTickAt: ago(3),
    budget: { usd: 4.2, capUsd: 15, minutes: 212, capMinutes: 600 },
    signals: [],
    phases: [
      {
        id: id(1), number: 1, title: 'ตารางนัดและ API วันว่าง', state: 'done', childId: id(11),
        runner: { name: 'lab-mac-02', online: true, running: false }, progress: { done: 3, total: 3 },
        lastActivityAt: ago(18 * 60), startedAt: ago(30 * 60), endedAt: ago(18 * 60),
        mr: { iid: 412, url: 'https://git.example.invalid/opd/line/-/merge_requests/412', pipeline: 'success' }, signals: [],
      },
      {
        id: id(2), number: 2, title: 'หน้าเลือกวันนัดใน LINE (LIFF)', state: 'running', childId: id(12),
        runner: { name: 'lab-mac-02', online: true, running: true }, progress: { done: 1, total: 3 },
        lastActivityAt: ago(4), startedAt: ago(20 * 60), endedAt: null,
        mr: { iid: 418, url: 'https://git.example.invalid/opd/line/-/merge_requests/418', pipeline: 'running' }, signals: [],
      },
      {
        id: id(3), number: 3, title: 'ข้อความเตือนก่อนวันนัด', state: 'running', childId: id(13),
        runner: { name: 'build-linux-01', online: false, running: true }, progress: { done: 1, total: 3 },
        lastActivityAt: ago(52), startedAt: ago(16 * 60), endedAt: null,
        mr: { iid: 419, url: 'https://git.example.invalid/opd/line/-/merge_requests/419', pipeline: 'failed' },
        signals: [
          { signal: 'run_held', level: 'warning', since: ago(31), params: { runner: 'build-linux-01', holdUntil: new Date(now.getTime() + 23 * 3600_000).toISOString() } },
          { signal: 'checks_failed', level: 'error', since: ago(55), params: { mrIid: 419 } },
        ],
      },
      {
        id: id(4), number: 4, title: 'รายงานการเลื่อนนัดสำหรับคลินิก', state: 'planned', childId: null,
        runner: null, progress: { done: 0, total: 3 }, lastActivityAt: null, startedAt: null, endedAt: null, mr: null, signals: [],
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
