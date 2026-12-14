import { z } from 'zod'
import type { ExpectedResult } from './handoffs.js'
import { TaskViewData, type TaskViewKey, viewChecks } from './task-views.js'

/**
 * Results made outside Yoda (docs/design/code-agent-handoff.md §14.3, D15, D17): the brief carries a `yoda-result`
 * template; the person pastes it back filled in (Markdown with one fenced `yoda-result` JSON block, or that JSON
 * alone, or for a text task plain Markdown). Yoda reads it, says what is missing, and puts it in the person's draft:
 * the person still submits the task in Yoda.
 */

export const YODA_RESULT_SCHEMA = 'yoda-result/1'
/** The largest paste accepted (characters). */
export const RESULT_BUNDLE_MAX = 200_000

export const ResultBundle = z.object({
  schema: z.literal(YODA_RESULT_SCHEMA),
  taskId: z.string().optional(),
  kind: z.string().optional(),
  data: z.unknown().optional(),
  text: z.string().max(50000).default(''),
  /** The names of files to attach on the task page. */
  files: z.array(z.string().max(300)).max(20).default([]),
})
export type ResultBundle = z.infer<typeof ResultBundle>

/** One thing the check found: blocking (the paste is not used) or a warning (used with a reason, D17). */
export type ResultIssue = { key: string; th: string; en: string; path?: string }

export type ResultCheck = {
  ok: boolean
  /** The form's fields, for a form task. */
  data: TaskViewData | null
  text: string
  files: string[]
  blocking: ResultIssue[]
  /** Quality hints (D17): the result is kept only with a reason, recorded on the timeline. */
  warnings: ResultIssue[]
  /** What the person still does in Yoda (decide, attach files); no reason needed. */
  notes: ResultIssue[]
}

/** POST /tasks/:id/outside/brief: the form's starting fields the page would show, used as the template. */
export const OutsideBriefInput = z.object({ seed: TaskViewData.nullable().default(null) })
export type OutsideBriefInput = z.infer<typeof OutsideBriefInput>

export type OutsideBrief = {
  markdown: string
  fileName: string
  /** A "do not send to AI" project: the brief is for a person only (D18), the page asks for a confirmation. */
  personOnly: boolean
  /** A sensitive item: the minimal pack; the report stays in Yoda. */
  sensitive: boolean
}

/** POST /tasks/:id/outside/result: the pasted text, and the reason when going on despite warnings (D17). */
export const OutsideResultInput = z.object({
  bundle: z.string().min(1).max(RESULT_BUNDLE_MAX),
  reason: z.string().trim().max(1000).optional(),
})
export type OutsideResultInput = z.infer<typeof OutsideResultInput>

export type OutsideResultOutcome = ResultCheck & {
  /** Put in the person's draft (the form now shows it). */
  applied: boolean
  /** Warnings were found and no reason was given. */
  needsReason: boolean
}

const issue = (key: string, th: string, en: string, path?: string): ResultIssue => ({ key, th, en, ...(path ? { path } : {}) })

const OPEN_FENCE = /^[ \t]*```+[ \t]*([A-Za-z-]*)/
const CLOSE_FENCE = /^[ \t]*```+[ \t]*$/

/**
 * The `yoda-result` JSON in a pasted text: the fenced `yoda-result` block, else a fenced `json` block holding
 * `"schema": "yoda-result/1"`, else the whole text when it is JSON. Null when there is none. One pass over the
 * lines (security review L6: no regex that rescans the paste from every opening fence).
 */
export function extractResultJson(raw: string): string | null {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  let json: string | null = null
  let open: { lang: string; from: number } | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (open) {
      if (!CLOSE_FENCE.test(line)) continue
      const body = lines.slice(open.from, i).join('\n').trim()
      if (open.lang === 'yoda-result') return body
      if (open.lang === 'json' && json === null && body.includes(YODA_RESULT_SCHEMA)) json = body
      open = null
      continue
    }
    const m = OPEN_FENCE.exec(line)
    if (m) open = { lang: m[1]!.toLowerCase(), from: i + 1 }
  }
  if (json !== null) return json
  const t = raw.trim()
  return t.startsWith('{') && t.endsWith('}') ? t : null
}

/**
 * A decision's form without what the reviewer attests (security review L8): a pasted result, often an AI's, never
 * ticks the code review checklist or a design verdict for the person; their comments and notes stay.
 */
function withoutAttestations(d: TaskViewData): TaskViewData {
  if (d.view === 'code-review' && d.checks.length) return { ...d, checks: [] }
  if (d.view === 'design' && d.sections.some((x) => x.verdict !== null)) return { ...d, sections: d.sections.map((x) => ({ ...x, verdict: null })) }
  if (d.view === 'approval' && d.reason !== null) return { ...d, reason: null }
  return d
}

/** The path of a zod issue as people read it (`stories[0].ac[1].text`). */
function pathOf(path: (string | number)[]): string {
  return path.map((p, i) => (typeof p === 'number' ? `[${p}]` : i ? `.${p}` : p)).join('')
}

/**
 * Reads a pasted result against the task's expected result. `view` is the task's form (for a `form` task);
 * `taskId` refuses a result made for another task.
 */
export function checkResult(expected: ExpectedResult, raw: string, o: { taskId: string; view: TaskViewKey | null }): ResultCheck {
  const blocking: ResultIssue[] = []
  const warnings: ResultIssue[] = []
  const notes: ResultIssue[] = []
  const out = (data: TaskViewData | null, text: string, files: string[]): ResultCheck => ({ ok: !blocking.length, data, text, files, blocking, warnings, notes })

  if (expected.kind === 'code') {
    blocking.push(issue('code_uses_cli', 'งานโค้ดส่งคืนด้วย yoda-runner hand-back ไม่ใช่การวางผลงาน', 'A code step is handed back with yoda-runner hand-back, not pasted'))
    return out(null, '', [])
  }
  const json = extractResultJson(raw)
  let bundle: ResultBundle
  if (json === null) {
    // Plain Markdown is a whole result only where text is the result.
    if (expected.kind === 'text' || expected.kind === 'files' || expected.kind === 'decision') {
      bundle = { schema: YODA_RESULT_SCHEMA, text: raw.trim().slice(0, 50000), files: [] }
    } else {
      blocking.push(issue('no_block', 'ไม่พบบล็อก yoda-result ในข้อความที่วาง', 'No yoda-result block in the pasted text'))
      return out(null, '', [])
    }
  } else {
    let parsed: unknown
    try {
      parsed = JSON.parse(json)
    } catch (err) {
      blocking.push(issue('bad_json', 'บล็อก yoda-result ไม่ใช่ JSON ที่ถูกต้อง', `The yoda-result block is not valid JSON: ${err instanceof Error ? err.message : String(err)}`))
      return out(null, '', [])
    }
    const b = ResultBundle.safeParse(parsed)
    if (!b.success) {
      for (const i of b.error.issues.slice(0, 20)) blocking.push(issue('bundle', 'ส่วนหัวของ yoda-result ไม่ถูกต้อง', i.message, pathOf(i.path)))
      return out(null, '', [])
    }
    bundle = b.data
  }
  if (bundle.taskId && bundle.taskId !== o.taskId) {
    blocking.push(issue('wrong_task', 'ผลงานนี้ทำไว้สำหรับงานอื่น', 'This result was made for another task'))
    return out(null, '', [])
  }

  let data: TaskViewData | null = null
  // A decision task with a form (design review, approval reasons) may bring its fields too; the decision stays in Yoda.
  const formData = expected.kind === 'form' || (expected.kind === 'decision' && o.view !== null && o.view !== 'text' && bundle.data != null)
  if (formData) {
    if (bundle.data === undefined || bundle.data === null) {
      blocking.push(issue('no_data', 'ไม่มีข้อมูลแบบฟอร์ม (data)', 'The form fields (data) are missing'))
    } else {
      const d = TaskViewData.safeParse(bundle.data)
      if (!d.success) {
        for (const i of d.error.issues.slice(0, 20)) blocking.push(issue('form', 'ข้อมูลไม่ตรงกับแบบฟอร์ม', i.message, `data${i.path.length ? '.' : ''}${pathOf(i.path)}`))
      } else if (o.view && d.data.view !== o.view) {
        blocking.push(issue('wrong_view', `แบบฟอร์มไม่ตรงกับงานนี้ (ต้องเป็น ${o.view})`, `The form is for another kind of task (expected ${o.view})`, 'data.view'))
      } else {
        data = expected.kind === 'decision' ? withoutAttestations(d.data) : d.data
        if (data !== d.data) notes.push(issue('attestations_cleared', 'ช่องที่ผู้ตรวจต้องยืนยันเอง (เช่น รายการตรวจ) ไม่ได้ติ๊กจากผลงานที่วาง', 'What the reviewer attests (the checklist) is left unticked from a pasted result'))
        // D17: what the form itself checks warns; a person may go on with a reason.
        for (const c of viewChecks(data)) if (!c.done) warnings.push(issue(`check:${c.key}`, c.label.th, c.label.en))
      }
    }
  }
  if (expected.kind === 'decision') {
    // D16: the work may be prepared outside; the decision is the person's, in Yoda.
    notes.push(issue('decide_in_yoda', 'ข้อความจะใส่ในร่าง ส่วนการตัดสิน (อนุมัติหรือขอแก้) ต้องกดใน Yoda เอง', 'The text goes into your draft; approve or ask for changes in Yoda yourself'))
  } else if (expected.kind === 'text' && !bundle.text.trim()) {
    blocking.push(issue('empty_text', 'ไม่มีข้อความผลงาน', 'The result has no text'))
  }

  for (const o2 of expected.outputs) {
    if (o2.kind !== 'files') continue
    for (const f of o2.files) {
      notes.push(issue('attach_file', `แนบไฟล์ ${f.name} ที่หน้างานก่อนส่งงาน`, `Attach ${f.name} on the task page before you submit`))
    }
  }
  if (bundle.files.length) {
    notes.push(issue('attach_named', `แนบไฟล์ที่ผลงานอ้างถึงที่หน้างาน: ${bundle.files.join(', ')}`, `Attach the files the result names on the task page: ${bundle.files.join(', ')}`))
  }
  return out(data, bundle.text.trim(), bundle.files)
}

/** What each form's fields mean, for the person or AI filling the template (English; the values in the team language). */
export const VIEW_FIELD_GUIDE: Record<TaskViewKey, string> = {
  text: '`text`: the result in Markdown.',
  intake: '`data.fields`: the request summary, one `{ key, label, value }` per field (fill every `value`). `data.gaps`: what is still unknown, `{ text, ask }` (`ask: true` to ask the requester).',
  requirements:
    '`data.stories`: user stories `{ id: "US-1", role, want, so, ac: [{ id: "AC-1.1", text }] }`, two or more acceptance criteria each. `data.outOfScope`: what is not included. `data.openQuestions`: questions still open (empty when none).',
  questions: '`data.answers`: one `{ question, answer, teamDecides }` per question, as listed (do not change the questions; `teamDecides: true` leaves it to the team).',
  design: '`data.sections`: for each part (`overview`, `screens`, `data`, `api`, `risks`) a `verdict` (`ok`, `comments` or `no`) and a `comment` (required unless `ok`). `data.diagram`: optional boxes and arrows.',
  'test-cases': '`data.cases`: test cases `{ id: "TC-1", title, steps, expected, priority: "high"|"medium"|"low", ac: ["AC-1.1"], uat }`; every case has a title and an expected result.',
  'code-review': '`data.checks`: the items checked, from `design`, `tests`, `noPatientData`, `pipeline`. `data.comments`: `{ file, line, text }` per comment.',
  verify: '`data.cases`: one `{ id, title, status: "pass"|"fail"|"not-run", note }` per listed case (keep the ids); a failed case needs a note.',
  approval: 'The decision is made in Yoda. `text`: what you found, for the person deciding.',
  deploy: '`data.steps`: the runbook `{ text, doneAt }` (`doneAt`: an ISO time when done, else null). `data.links`: `{ title, url }` (https). `data.rollback`: null, or `{ reason, at }`.',
  acceptance: '`data.items`: one `{ text, ok }` per item agreed (keep the texts). `data.tried`: true when the requester tried it.',
}
