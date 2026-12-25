import { z } from 'zod'
import type { ExpectedResult } from './handoffs.js'
import { suggestedViewData } from './task-ai-draft.js'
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
  /** Warnings were found and no reason was given; for a posted result: the person must give one to use it. */
  needsReason: boolean
  /** 1.117.11, a hand-back link only: kept beside the draft; the person decides whether to use it. */
  proposed?: boolean
}

/** 1.117.11: POST /outside/handback. No reason: accepting a result despite its warnings is the person's choice (D17). */
export const OutsideLinkResultInput = OutsideResultInput.pick({ bundle: true })
export type OutsideLinkResultInput = z.infer<typeof OutsideLinkResultInput>

/** 1.117.11: a result posted through a hand-back link, waiting for the task's person. */
type StoredForm = Pick<ResultCheck, 'data' | 'text' | 'files' | 'warnings' | 'notes'> & { id: string; postedAt: string }
/** `needsReason`: using it takes a reason (`resultNeedsReason`). */
export type OutsideProposal = StoredForm & { needsReason: boolean }
/** As stored on the draft, with the link it came through; read it through `settleProposal`. */
export type StoredProposal = StoredForm & { linkId: string }

/**
 * 1.117.11: POST /tasks/:id/outside/proposal. `use` puts the waiting result `id` in the draft (with a reason when it has
 * warnings), `dismiss` drops it, `restore` brings back what the draft held before a result replaced it.
 */
export const OutsideProposalAction = z.discriminatedUnion('action', [
  z.object({ action: z.literal('use'), id: z.string().uuid(), reason: z.string().trim().max(1000).optional() }),
  z.object({ action: z.literal('dismiss'), id: z.string().uuid() }),
  z.object({ action: z.literal('restore') }),
])
export type OutsideProposalAction = z.infer<typeof OutsideProposalAction>

const issue = (key: string, th: string, en: string, path?: string): ResultIssue => ({ key, th, en, ...(path ? { path } : {}) })

const OPEN_FENCE = /^[ \t]*```+[ \t]*([A-Za-z-]*)/
const CLOSE_FENCE = /^[ \t]*```+[ \t]*$/

type ResultJsonCandidate = {
  body: string
  source: 'yoda-result' | 'json' | 'plain' | 'raw'
  /** Opening and closing fence line indexes (null for raw JSON). */
  from: number | null
  to: number | null
}

/**
 * Every JSON candidate in a pasted text, in priority order: fenced `yoda-result` blocks, fenced `json` blocks,
 * plain ``` blocks, then the whole paste when it is JSON. One pass over the lines (security review L6: no regex
 * that rescans the paste from every opening fence).
 */
function extractResultCandidates(raw: string): ResultJsonCandidate[] {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  const yoda: ResultJsonCandidate[] = []
  const json: ResultJsonCandidate[] = []
  const plain: ResultJsonCandidate[] = []
  let open: { lang: string; from: number } | null = null
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (open) {
      if (!CLOSE_FENCE.test(line)) continue
      const body = lines.slice(open.from, i).join('\n').trim()
      const c: ResultJsonCandidate = { body, source: open.lang === 'yoda-result' ? 'yoda-result' : open.lang === 'json' ? 'json' : 'plain', from: open.from - 1, to: i }
      if (open.lang === 'yoda-result') yoda.push(c)
      else if (open.lang === 'json') json.push(c)
      else if (open.lang === '') plain.push(c)
      open = null
      continue
    }
    const m = OPEN_FENCE.exec(line)
    if (m) open = { lang: m[1]!.toLowerCase(), from: i + 1 }
  }
  const t = raw.trim()
  const rawCandidate: ResultJsonCandidate[] = t.startsWith('{') || (t.startsWith('[') && t.endsWith(']')) ? [{ body: t, source: 'raw', from: null, to: null }] : []
  return [...yoda, ...json, ...plain, ...rawCandidate]
}

/**
 * The JSON text in a pasted result: a fenced `yoda-result` block, else a fenced `json` block, else a plain ``` block
 * that holds JSON, else the whole text when it is JSON. Null when there is none. Kept for callers that just need
 * the text; checkResult reads all candidates in order.
 */
export function extractResultJson(raw: string): string | null {
  const candidates = extractResultCandidates(raw)
  const strict = candidates.find((c) => c.source === 'yoda-result') ?? candidates.find((c) => c.source === 'json')
  if (strict) return strict.body
  for (const c of candidates) {
    if (c.source !== 'plain') continue
    try {
      JSON.parse(c.body)
      return c.body
    } catch {
      // A plain code fence in Markdown is not a result block.
    }
  }
  return candidates.find((c) => c.source === 'raw')?.body ?? null
}

/** The JSON string to keep as a text result when a JSON block is not a bundle or this task's form. */
function candidateText(raw: string, c: ResultJsonCandidate): string {
  if (c.source === 'raw' || c.from === null || c.to === null) return raw.trim()
  const lines = raw.replace(/\r\n?/g, '\n').split('\n')
  const outside = [...lines.slice(0, c.from), ...lines.slice(c.to + 1)].join('\n').trim()
  return outside ? raw.trim() : c.body
}

/** The forms that hold a person's own word (a checklist, a verdict, a reason, what was received). */
const ATTESTED_VIEWS: readonly TaskViewKey[] = ['code-review', 'design', 'approval', 'acceptance']

/**
 * A form without what its person attests (security review L8, D16): a result from outside, often an AI's, never ticks
 * the code review checklist, a design verdict or a delivery for them; comments and notes stay.
 */
function withoutAttestations(d: TaskViewData): TaskViewData {
  return ATTESTED_VIEWS.includes(d.view) ? suggestedViewData(d) : d
}

const clearedIssue = () =>
  issue(
    'attestations_cleared',
    'ช่องที่คุณต้องยืนยันเอง (เช่น รายการตรวจ) ไม่ได้ติ๊กให้จากผลงานที่ส่งมา ติ๊กเองในแบบฟอร์มหลังใช้ผลงานนี้',
    'What you confirm yourself (such as the checklist) is not ticked from this result: tick it in the form after you use the result',
  )

/**
 * A form as Yoda keeps it from outside, with what it warns about (D17). A check only the person can meet is no warning:
 * its fields are always cleared, so no result could avoid it (1.123.1).
 */
function settleForm(d: TaskViewData): { data: TaskViewData; cleared: boolean; attested: Set<string>; warnings: ResultIssue[] } {
  const data = withoutAttestations(d)
  const checks = viewChecks(data)
  return {
    data,
    cleared: JSON.stringify(data) !== JSON.stringify(d),
    attested: new Set(checks.filter((c) => c.attested).map((c) => `check:${c.key}`)),
    warnings: checks.filter((c) => !c.done && !c.attested).map((c) => issue(`check:${c.key}`, c.label.th, c.label.en)),
  }
}

/** D17, the one rule for the API and the page: a usable result is kept despite its warnings only with a reason. */
export function resultNeedsReason(check: Pick<ResultCheck, 'ok' | 'warnings'>, reason?: string | null): boolean {
  return check.ok && check.warnings.length > 0 && !reason?.trim()
}

/** A waiting result under today's rules, whichever version stored it (before 1.123.1 the cleared ticks were warnings). */
export function settleProposal<T extends StoredForm>(p: T): T & { needsReason: boolean } {
  if (!p.data) return { ...p, needsReason: resultNeedsReason({ ok: true, warnings: p.warnings }) }
  const { data, cleared, attested } = settleForm(p.data)
  const warnings = p.warnings.filter((w) => !attested.has(w.key))
  return { ...p, data, warnings, notes: cleared ? [clearedIssue(), ...p.notes] : p.notes, needsReason: resultNeedsReason({ ok: true, warnings }) }
}

/** The form fields to fill outside, for the brief's template: none that would be cleared. Null when none are left. */
export function templateData(seed: TaskViewData): Record<string, unknown> | null {
  switch (seed.view) {
    case 'code-review': {
      const { checks: _checks, ...rest } = seed
      return rest
    }
    case 'design':
      return { ...seed, sections: seed.sections.map(({ verdict: _verdict, ...s }) => s) }
    case 'acceptance': {
      const { tried: _tried, ...rest } = seed
      return { ...rest, items: seed.items.map(({ ok: _ok, ...i }) => i) }
    }
    case 'approval':
      return null
    default:
      return seed
  }
}

/** The path of a zod issue as people read it (`stories[0].ac[1].text`). */
function pathOf(path: (string | number)[]): string {
  return path.map((p, i) => (typeof p === 'number' ? `[${p}]` : i ? `.${p}` : p)).join('')
}

/** The fields each view's form holds (for recognizing bare form JSON and naming wrong-view fields). */
const VIEW_FIELDS: Record<TaskViewKey, readonly string[]> = {
  text: [],
  intake: ['fields', 'gaps'],
  requirements: ['stories', 'outOfScope', 'openQuestions'],
  questions: ['answers'],
  design: ['sections', 'diagram'],
  'test-cases': ['cases'],
  'code-review': ['checks', 'comments'],
  verify: ['cases'],
  approval: ['reason'],
  deploy: ['steps', 'links', 'rollback'],
  acceptance: ['items', 'tried'],
}
const WRAPPER_KEYS = new Set(['taskId', 'kind', 'data', 'text', 'files'])

const wrongTaskIssue = () => issue('wrong_task', 'ผลงานนี้ทำไว้สำหรับงานอื่น', 'This result was made for another task')
const wrongViewIssue = (view: TaskViewKey, path = 'data.view'): ResultIssue =>
  issue('wrong_view', `แบบฟอร์มไม่ตรงกับงานนี้ (ต้องเป็น ${view})`, `The form is for another kind of task (expected ${view})`, path)
const shapeIssue = (detail: string): ResultIssue =>
  issue('shape', 'ผลงาน JSON ไม่ตรงกับรูปแบบของงานนี้', `The result JSON is not usable: ${detail}`)
const bundleIssues = (err: z.ZodError): ResultIssue[] =>
  err.issues
    .slice(0, 20)
    .map((i) => issue('bundle', 'ส่วนหัวของ yoda-result ไม่ถูกต้อง', `The result JSON header is invalid: ${i.message}`, pathOf(i.path)))

type NormalizedForm = { ok: true; data: TaskViewData } | { ok: false; issues: ResultIssue[] }

/** Reads a view's form object, adding `view`/`version` for bare fields and checking the view matches the task. */
function normalizeFormValue(inner: unknown, view: TaskViewKey | null): NormalizedForm {
  if (inner === undefined || inner === null) {
    return { ok: false, issues: [issue('no_data', 'ไม่มีข้อมูลแบบฟอร์ม (data)', 'The form fields (data) are missing')] }
  }
  if (typeof inner !== 'object' || Array.isArray(inner)) {
    return { ok: false, issues: [issue('form', 'ข้อมูลแบบฟอร์มต้องเป็น JSON object', 'The form data must be a JSON object', 'data')] }
  }
  const obj = inner as Record<string, unknown>
  const has = (k: string) => Object.prototype.hasOwnProperty.call(obj, k)
  let candidate: Record<string, unknown>
  if (has('view')) {
    if (view && typeof obj.view === 'string' && obj.view !== view) return { ok: false, issues: [wrongViewIssue(view)] }
    candidate = { ...(has('version') ? {} : { version: 1 }), ...obj }
  } else {
    if (!view) return { ok: false, issues: [issue('no_data', 'ไม่มีข้อมูลแบบฟอร์ม (data)', 'The form fields (data) are missing')] }
    const allowed = VIEW_FIELDS[view]
    const keys = Object.keys(obj)
    const foreign = keys.filter((k) => k !== 'version' && !allowed.includes(k))
    const hasExpected = keys.some((k) => allowed.includes(k))
    if (!hasExpected) {
      const otherView = foreign.length > 0 && foreign.every((k) => Object.entries(VIEW_FIELDS).some(([v, fs]) => v !== view && fs.includes(k)))
      if (otherView) return { ok: false, issues: [wrongViewIssue(view, 'data')] }
      return { ok: false, issues: [issue('no_data', 'ไม่มีข้อมูลแบบฟอร์ม (data)', 'The form fields (data) are missing')] }
    }
    if (foreign.length) {
      const key = foreign[0]!
      if (WRAPPER_KEYS.has(key)) return { ok: false, issues: [issue('no_data', 'ไม่มีข้อมูลแบบฟอร์ม (data)', 'The form fields (data) are missing')] }
      return {
        ok: false,
        issues: [issue('form', 'ข้อมูลไม่ตรงกับแบบฟอร์ม', `Unexpected field for this form (${view}): ${key}`, `data.${key}`)],
      }
    }
    candidate = { ...(has('version') ? {} : { version: 1 }), view, ...obj }
  }
  const d = TaskViewData.safeParse(candidate)
  if (!d.success) {
    return {
      ok: false,
      issues: d.error.issues
        .slice(0, 20)
        .map((i) => issue('form', 'ข้อมูลไม่ตรงกับแบบฟอร์ม', i.message, `data${i.path.length ? '.' : ''}${pathOf(i.path)}`)),
    }
  }
  if (view && d.data.view !== view) return { ok: false, issues: [wrongViewIssue(view)] }
  return { ok: true, data: d.data }
}

type BareForm =
  | { ok: true; data: TaskViewData; taskId?: string; kind?: string; text: string; files: string[] }
  | { ok: false; issues: ResultIssue[] }

/** Bare form JSON for a form/decision task: `{ data: … }` or the view's fields, with or without `view`/`version`. */
function resolveBareForm(obj: Record<string, unknown>, view: TaskViewKey | null): BareForm {
  if (Object.prototype.hasOwnProperty.call(obj, 'data')) {
    const b = ResultBundle.safeParse({ ...obj, schema: YODA_RESULT_SCHEMA })
    if (!b.success) return { ok: false, issues: bundleIssues(b.error) }
    const n = normalizeFormValue(b.data.data, view)
    if (!n.ok) return n
    return { ok: true, data: n.data, taskId: b.data.taskId, kind: b.data.kind, text: b.data.text, files: b.data.files }
  }
  const n = normalizeFormValue(obj, view)
  if (!n.ok) return n
  return { ok: true, data: n.data, text: '', files: [] }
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
  const view = o.view
  const canForm = expected.kind === 'form' || (expected.kind === 'decision' && view !== null && view !== 'text')
  const textLike = expected.kind === 'text' || expected.kind === 'files' || expected.kind === 'decision'
  let bundle: ResultBundle | null = null
  let firstIssues: ResultIssue[] | null = null
  let malformed: ResultIssue | null = null
  const setFirst = (issues: ResultIssue[]) => {
    if (!firstIssues) firstIssues = issues
  }
  const block = (issues: ResultIssue[]) => {
    blocking.push(...issues)
    return out(null, '', [])
  }

  for (const c of extractResultCandidates(raw)) {
    let parsed: unknown
    try {
      parsed = JSON.parse(c.body)
    } catch (err) {
      if (c.source === 'plain') continue
      const bad = issue('bad_json', 'ผลงานที่วางไม่ใช่ JSON ที่ถูกต้อง', `The pasted result is not valid JSON: ${err instanceof Error ? err.message : String(err)}`)
      if (c.source === 'yoda-result') return block([bad])
      if (!malformed) malformed = bad
      continue
    }
    if (Array.isArray(parsed)) {
      if (expected.kind === 'text' || expected.kind === 'files') {
        const text = c.source === 'raw' ? raw.trim() : candidateText(raw, c)
        bundle = { schema: YODA_RESULT_SCHEMA, text: text.slice(0, 50000), files: [] }
        break
      }
      const shape = shapeIssue(view ? `expected a JSON object with the form fields for ${view}, not an array` : 'expected a JSON object, not an array')
      if (c.source === 'yoda-result') return block([shape])
      setFirst([shape])
      continue
    }
    if (!parsed || typeof parsed !== 'object') {
      if (c.source === 'plain') continue
      const shape = shapeIssue('expected a JSON object')
      if (c.source === 'yoda-result') return block([shape])
      setFirst([shape])
      continue
    }
    const obj = parsed as Record<string, unknown>
    if (Object.prototype.hasOwnProperty.call(obj, 'schema')) {
      const b = ResultBundle.safeParse(obj)
      if (!b.success) return block(bundleIssues(b.error))
      if (b.data.taskId && b.data.taskId !== o.taskId) return block([wrongTaskIssue()])
      bundle = b.data
      break
    }
    if (canForm) {
      const res = resolveBareForm(obj, view)
      if (res.ok) {
        if (res.taskId && res.taskId !== o.taskId) return block([wrongTaskIssue()])
        bundle = {
          schema: YODA_RESULT_SCHEMA,
          ...(res.taskId ? { taskId: res.taskId } : {}),
          ...(res.kind ? { kind: res.kind } : {}),
          data: res.data,
          text: res.text,
          files: res.files,
        }
        break
      }
      if (c.source === 'yoda-result') return block(res.issues)
      setFirst(res.issues)
      continue
    }
    if (textLike) {
      if (c.source === 'yoda-result') {
        const b = ResultBundle.safeParse(obj)
        if (!b.success) return block(bundleIssues(b.error))
        bundle = b.data
        break
      }
      const text = c.source === 'raw' ? raw.trim() : candidateText(raw, c)
      bundle = { schema: YODA_RESULT_SCHEMA, text: text.slice(0, 50000), files: [] }
      break
    }
  }
  if (!bundle) {
    if (malformed) return block([malformed])
    if (firstIssues) return block(firstIssues)
    if (textLike) {
      // Plain Markdown is a whole result only where text is the result.
      bundle = { schema: YODA_RESULT_SCHEMA, text: raw.trim().slice(0, 50000), files: [] }
    } else {
      blocking.push(issue('no_block', 'ไม่พบบล็อก yoda-result หรือ JSON ของแบบฟอร์มในข้อความที่วาง', 'No yoda-result block or form JSON in the pasted text'))
      return out(null, '', [])
    }
  }
  if (bundle.taskId && bundle.taskId !== o.taskId) {
    blocking.push(wrongTaskIssue())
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
        const settled = settleForm(d.data)
        data = settled.data
        if (settled.cleared) notes.push(clearedIssue())
        // D17: what the form itself checks warns; a person may go on with a reason.
        warnings.push(...settled.warnings)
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
  design: '`data.sections`: for each part (`overview`, `screens`, `data`, `api`, `risks`) a `comment`: what you found, what must change, or that it holds. The verdict on each part is chosen by the reviewer in Yoda: do not send one. `data.diagram`: optional boxes and arrows.',
  'test-cases': '`data.cases`: test cases `{ id: "TC-1", title, steps, expected, priority: "high"|"medium"|"low", ac: ["AC-1.1"], uat }`; every case has a title and an expected result.',
  'code-review': '`data.comments`: `{ file, line, text }` per comment to fix. `text`: what you looked at and found for each point the reviewer ticks in Yoda (matches the design, has tests, no patient data in logs, pipeline passed), and what you could not check. The reviewer ticks them: do not send them.',
  verify: '`data.cases`: one `{ id, title, status: "pass"|"fail"|"not-run", note }` per listed case (keep the ids); a failed case needs a note.',
  approval: 'The decision is made in Yoda. `text`: what you found, for the person deciding.',
  deploy: '`data.steps`: the runbook `{ text, doneAt }` (`doneAt`: an ISO time when done, else null). `data.links`: `{ title, url }` (https). `data.rollback`: null, or `{ reason, at }`.',
  acceptance: '`data.items`: one `{ text }` per item agreed (keep the texts). `text`: what you checked for each. Whether each item was received and tried is confirmed by the person in Yoda: do not send it.',
}
