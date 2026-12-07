/**
 * Sample data for the phase coordinator mockups (docs/design/phase-coordinator-proposal.md). Nothing here is read by
 * the portal itself; the pages under /_mockups/coordinator draw it with Vuetify and the portal's own shell.
 */

export type PhaseCard = {
  n: number
  title: string
  state: 'done' | 'running' | 'stalled' | 'review' | 'waiting'
  stateLabel: string
  runner: string | null
  progress: number
  lastActivity: string
  mr: string | null
  checks: 'passed' | 'failed' | 'running' | null
  warning?: string
  note?: string
  waitsFor?: string
}

export const ITEM = {
  key: 'OPD-214',
  title: 'นัดและเลื่อนนัดผ่าน LINE',
  project: 'OPD Digital',
  step: 'พัฒนา (เฟส 2/4)',
}

export const PHASES: PhaseCard[] = [
  {
    n: 1,
    title: 'ตารางนัดและ API วันว่าง',
    state: 'done',
    stateLabel: 'รวมแล้ว',
    runner: 'lab-mac-02',
    progress: 100,
    lastActivity: 'เมื่อวาน 16:40',
    mr: '!412',
    checks: 'passed',
    note: 'ผู้ตรวจอิสระผ่าน รอบ 2 · ตรวจโค้ดโดย ประยุทธ์',
  },
  {
    n: 2,
    title: 'หน้าเลือกวันนัดใน LINE (LIFF)',
    state: 'running',
    stateLabel: 'กำลังพัฒนา',
    runner: 'lab-mac-02',
    progress: 60,
    lastActivity: '4 นาทีที่แล้ว · แก้ test ของ AC-1.1',
    mr: '!418',
    checks: 'running',
  },
  {
    n: 3,
    title: 'ข้อความเตือนก่อนวันนัด',
    state: 'stalled',
    stateLabel: 'ไม่มีความคืบหน้า',
    runner: 'build-linux-01',
    progress: 35,
    lastActivity: '52 นาทีที่แล้ว',
    mr: '!419',
    checks: 'failed',
    warning: 'runner ออฟไลน์ · พักงานไว้ให้ runner นี้ (เหลือ 23 ชม.) · ผู้ประสานงานจะย้ายไป lab-mac-05 ใน 1 ชม. ถ้ายังไม่กลับมา',
  },
  {
    n: 4,
    title: 'รายงานการเลื่อนนัดสำหรับคลินิก',
    state: 'waiting',
    stateLabel: 'รอเฟส 2 รวม',
    runner: null,
    progress: 0,
    lastActivity: '—',
    mr: null,
    checks: null,
    waitsFor: 'เริ่มเมื่อ !418 รวมเข้า main',
  },
]

export type LogEntry = { at: string; icon: string; color: string; text: string; detail?: string; who: string; kind: 'auto' | 'proposed' | 'person' | 'watch' }

export const LOG: LogEntry[] = [
  { at: '10:42', icon: 'mdi-help-circle-outline', color: 'warning', kind: 'proposed', who: 'ผู้ประสานงาน', text: 'ถาม วิภา (SA): เฟส 2 พบงานเพิ่ม — ตาราง audit ของการเลื่อนนัด', detail: 'แนะนำ: แยกเป็นเฟส 2b หลังเฟส 2 · รอคำตอบ' },
  { at: '10:31', icon: 'mdi-lan-disconnect', color: 'error', kind: 'watch', who: 'ผู้ประสานงาน', text: 'เฟส 3: runner build-linux-01 ขาดการติดต่อ 40 นาที', detail: 'พักงานไว้ตามกติกา 24 ชม. (1.25) · ตั้งเวลาย้าย runner 11:31 ถ้ายังไม่กลับ' },
  { at: '10:05', icon: 'mdi-refresh', color: 'info', kind: 'auto', who: 'ผู้ประสานงาน', text: 'เฟส 3: pipeline ล้ม (lint) → ส่งให้ AI แก้อัตโนมัติ ครั้งที่ 1/2', detail: 'ล้มที่ eslint no-unused-vars · ไม่ใช่ปัญหาเครือข่าย' },
  { at: '09:58', icon: 'mdi-shield-check-outline', color: 'success', kind: 'auto', who: 'ผู้ตรวจอิสระ', text: 'เฟส 1: ตรวจรอบ 2 ผ่าน ไม่มีข้อบล็อก', detail: 'Claude Sonnet 5.5 · 2 ข้อแนะนำ ส่งไปที่ MR เป็นความเห็น' },
  { at: '09:40', icon: 'mdi-source-merge', color: 'primary', kind: 'person', who: 'ประยุทธ์ (PM)', text: 'ยืนยันลำดับรวม: เฟส 1 → เฟส 2 → เฟส 3', detail: 'ผู้ประสานงานเสนอ · เฟส 3 ต้อง อัปเดตจาก main หลังเฟส 2 รวม' },
  { at: '09:12', icon: 'mdi-swap-horizontal', color: 'info', kind: 'auto', who: 'ผู้ประสานงาน', text: 'เฟส 3 → build-linux-01 (เฟส 2 ใช้ lab-mac-02 อยู่, งานนี้ไม่ต้องใช้ iOS simulator)', detail: 'กระจายงานตามความสามารถของ runner' },
]

export const DIGEST = {
  date: 'จันทร์ 7 ธ.ค. 2569',
  lines: [
    { icon: 'mdi-check-circle', color: 'success', text: 'เฟส 1 รวมเข้า main แล้ว (!412) หลังผู้ตรวจอิสระผ่านรอบ 2' },
    { icon: 'mdi-progress-wrench', color: 'primary', text: 'เฟส 2 คืบหน้า 60% · เหลือ AC-1.1 และหน้าวันเต็ม' },
    { icon: 'mdi-alert', color: 'error', text: 'เฟส 3 หยุดเพราะ runner build-linux-01 ออฟไลน์ ย้ายไป lab-mac-05 แล้วเมื่อ 11:31' },
    { icon: 'mdi-help-circle', color: 'warning', text: '1 คำถามรอ วิภา: แยกงาน audit เป็นเฟส 2b หรือไม่' },
  ],
  spent: { usd: 4.2, cap: 15, runnerMin: 212 },
}
