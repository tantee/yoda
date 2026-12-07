import { execFile } from 'node:child_process'
import { appendFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Executor, ExecutorInput, ExecutorResult } from './types.js'

export type FakeRun = (input: ExecutorInput) => Promise<ExecutorResult> | ExecutorResult

const git = (cwd: string, args: string[]) =>
  new Promise<void>((resolve, reject) => execFile('git', args, { cwd }, (err) => (err ? reject(err) : resolve())))

const resultNote = (meta: Record<string, unknown>) => `<!--yoda-result ${JSON.stringify(meta).replace(/-->/g, '--\\u003e')}-->`

/** The `TC-n` ids the prompt hands the agent (the test cases it must check), at most 20. */
export function testCaseIds(prompt: string): string[] {
  return [...new Set([...prompt.matchAll(/\bTC-(\d{1,3})\b/g)].map((m) => `TC-${m[1]}`))].slice(0, 20)
}

const page = (title: string, body: string) =>
  `<!doctype html><html lang="th"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>` +
  '<style>body{font-family:Tahoma,sans-serif;margin:0;background:#f6f7f9;color:#1f2937}header{background:#0f766e;color:#fff;padding:12px 16px}' +
  'main{padding:16px;max-width:960px;margin:auto}table{width:100%;border-collapse:collapse;background:#fff}td,th{border-bottom:1px solid #e5e7eb;padding:8px;text-align:left}' +
  '.chip{background:#ccfbf1;border-radius:12px;padding:2px 8px}</style></head><body>' +
  `<header>${title}</header><main>${body}</main></body></html>`

/**
 * Dev only (`executor: 'fake'`): does what the task asks in the shape a real agent would, without a model, for
 * checking the flows in a browser:
 * - a UI mockup writes two screens, `mock/screens.json` and `out/design-note.md`;
 * - an independent review hands back a clean verdict with one note;
 * - any other agent task hands back a short report (and `out/report.md` when it hands back files);
 * - a code task appends a line to README.md and commits it, and reports each `TC-n` of its prompt.
 * Every report ends with the `<!--yoda-result-->` note.
 */
export const devFakeRun: FakeRun = async ({ dir, prompt, agent }) => {
  if (agent?.mockup) {
    const mock = join(dir, 'mock')
    await mkdir(mock, { recursive: true })
    await mkdir(join(dir, 'out'), { recursive: true })
    await writeFile(
      join(mock, 'list.html'),
      page('รายการนัดวันพรุ่งนี้', '<table><tr><th>HN</th><th>คลินิก</th><th>เวลา</th><th>แจ้งเตือน</th></tr><tr><td>650012345</td><td>อายุรกรรม</td><td>09:00</td><td><span class="chip">ส่ง LINE แล้ว</span></td></tr><tr><td>640098765</td><td>ศัลยกรรม</td><td>10:30</td><td><span class="chip">SMS</span></td></tr></table>'),
    )
    await writeFile(join(mock, 'detail.html'), page('คำขอเลื่อนนัด', '<p>ผู้ป่วย HN 650012345 ขอเลื่อนนัดจาก 12 ธ.ค. เป็น 19 ธ.ค.</p><button>อนุมัติการเลื่อน</button> <button>ติดต่อผู้ป่วย</button>'))
    await writeFile(join(mock, 'screens.json'), JSON.stringify({ screens: [{ key: 'list', title: 'รายการนัดวันพรุ่งนี้', path: 'list.html' }, { key: 'detail', title: 'คำขอเลื่อนนัด', path: 'detail.html' }], flow: ['list', 'detail'] }, null, 2))
    await writeFile(join(dir, 'out', 'design-note.md'), '# บันทึกการออกแบบ\n\n- หน้ารายการนัดเพิ่มคอลัมน์สถานะแจ้งเตือน\n- หน้าคำขอเลื่อนนัดสำหรับเจ้าหน้าที่เวชระเบียน\n- ข้อมูลทั้งหมดเป็นข้อมูลสมมติ\n')
    return {
      ok: true,
      needsHuman: false,
      summary: `ออกแบบหน้าจอ 2 หน้า: รายการนัดวันพรุ่งนี้ และคำขอเลื่อนนัด (fake executor).\n\n${resultNote({ summary: 'ออกแบบหน้าจอ 2 หน้าตามความต้องการ', confidence: 'high', evidence: [], artifacts: [{ file: 'out/design-note.md', title: 'บันทึกการออกแบบ' }] })}`,
    }
  }
  if (agent && /independent review|ผู้ตรวจอิสระ|independent-review/i.test(prompt)) {
    const finding = { severity: 'note', title: 'ควรมี test กรณีนัดสองรายการในวันเดียว', file: 'src/appointments/reminder.ts', line: 3, scenario: 'ผู้ป่วยมีนัดสองคลินิกในวันเดียว', fix: 'เพิ่ม test ใน test/reminder.test.mjs' }
    return { ok: true, needsHuman: false, summary: `ตรวจแล้ว ไม่พบปัญหาที่ต้องแก้ก่อนคนตรวจ (fake executor).\n\n${resultNote({ summary: 'ไม่พบปัญหาร้ายแรง มีข้อสังเกต 1 ข้อ', confidence: 'high', verdict: 'clean', findings: [finding], evidence: [] })}` }
  }
  if (agent) {
    const artifacts = agent.files ? [{ file: 'out/report.md', title: 'รายงาน' }] : []
    if (agent.files) {
      await mkdir(join(dir, 'out'), { recursive: true })
      await writeFile(join(dir, 'out', 'report.md'), '# รายงาน\n\nสรุปผลการตรวจสอบจาก fake executor\n')
    }
    return { ok: true, needsHuman: false, summary: `สรุป: อ่านโค้ดใน src/appointments แล้ว ฟังก์ชัน dueTomorrow เลือกนัดของวันถัดไป (fake executor).\n\n${resultNote({ summary: 'อ่านโค้ดส่วนนัดหมายแล้ว', confidence: 'medium', evidence: [{ ref: 'src/appointments/reminder.ts:3', note: 'ฟังก์ชันเลือกนัด' }], ...(artifacts.length ? { artifacts } : {}) })}` }
  }
  await appendFile(join(dir, 'README.md'), `\n- yoda fake runner change at ${new Date().toISOString()}\n`)
  const cases = testCaseIds(prompt)
  if (cases.length) await writeFile(join(dir, 'test-cases.txt'), cases.map((c) => `${c}: pass (test/reminder.test.mjs)`).join('\n') + '\n')
  await git(dir, ['add', '-A'])
  await git(dir, ['commit', '--quiet', '-m', 'chore: yoda fake runner change'])
  const lines = ['Appended a line to README.md (fake executor).', 'Tests: node --test (passed)', ...cases.map((c) => `${c}: pass (test/reminder.test.mjs)`)]
  return { ok: true, summary: lines.join('\n'), needsHuman: false }
}

/** Runs `run` instead of an agent (tests supply it). A run that outlives the timeout is reported as failed. */
export function fakeExecutor(run: FakeRun = devFakeRun): Executor {
  return {
    name: 'fake',
    async run(input) {
      let timer: NodeJS.Timeout | undefined
      const timeout = new Promise<ExecutorResult>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, summary: 'fake executor timed out', needsHuman: false }), input.timeoutMs)
      })
      try {
        return await Promise.race([Promise.resolve(run(input)), timeout])
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
