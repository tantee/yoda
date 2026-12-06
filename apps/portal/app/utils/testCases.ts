import type { TaskInput, TestCaseMark } from '@yoda/shared'

/** One test case read from a test-case input (`TC-1: …`). `uat`: marked for the requester to try ([UAT] in its own title, not elsewhere in the row). */
export type TestCase = { id: string; title: string; uat: boolean }

const LIST = /^\s*(?:[-*+]\s+|\d+[.)]\s+)?(?:#{1,6}\s+)?(?:\*\*|__)?\s*(TC[-\s]?\d+[a-z]?)\s*(?:\*\*|__)?\s*[:.)–—-]\s*(.*)$/i
const ROW = /^\s*\|\s*(?:\*\*)?\s*(TC[-\s]?\d+[a-z]?)\s*(?:\*\*)?\s*\|\s*([^|]*)\|/i
const clean = (s: string) => s.replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim()

/**
 * The test cases of a drafted test-case text: list items or headings that start with an id (`TC-1: name`, `- **TC-2**
 * – name`, `### TC-3. name`) and table rows whose first cell is one. Ids are normalised (`TC 1` → `TC-1`), the first
 * occurrence of each kept, in order. Empty when the text has none (the checklist is then not shown).
 */
export function parseTestCases(text: string): TestCase[] {
  const out: TestCase[] = []
  const seen = new Set<string>()
  for (const line of text.split(/\r?\n/)) {
    const m = ROW.exec(line) ?? LIST.exec(line)
    if (!m) continue
    const id = m[1]!.toUpperCase().replace(/^TC[-\s]?/, 'TC-')
    if (seen.has(id)) continue
    seen.add(id)
    const title = clean(m[2] ?? '').slice(0, 500)
    out.push({ id, title: title.replace(/\s*\[UAT\]\s*/gi, ' ').trim(), uat: /\[UAT\]/i.test(m[2] ?? '') })
  }
  return out
}

/**
 * The cases a testing task checks: those of its first test-case input. A requester's task (UAT) gets the cases marked
 * [UAT] when there are any, else all of them.
 */
export function checklistCases(inputs: readonly TaskInput[], requester: boolean): TestCase[] {
  const input = inputs.find(i => i.kind === 'test-cases' && (i.result.text.trim() || i.result.data?.view === 'test-cases'))
  if (!input) return []
  // A กรณีทดสอบ form's cases as they were written (staff; a requester reads the text, composed from them).
  const data = input.result.data
  const all = data?.view === 'test-cases'
    ? data.cases.map(c => ({ id: c.id, title: c.title.replace(/\s+/g, ' ').trim(), uat: c.uat }))
    : parseTestCases(input.result.text)
  const uat = all.filter(c => c.uat)
  return requester && uat.length ? uat : all
}

const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\s*[\r\n]+\s*/g, ' ').trim()

/**
 * The checklist as result text: a summary line, a Markdown table (case, result, notes) and the person's comment after
 * it. `labels` words the results in the reader's language.
 */
export function checklistText(marks: readonly TestCaseMark[], comment: string, labels: { summary: string; head: [string, string, string]; status: Record<TestCaseMark['status'], string> }): string {
  if (!marks.length) return comment
  const rows = marks.map(m => `| ${cell(m.title ? `${m.id}: ${m.title}` : m.id)} | ${labels.status[m.status]} | ${cell(m.note)} |`)
  const table = [`| ${labels.head[0]} | ${labels.head[1]} | ${labels.head[2]} |`, '| --- | --- | --- |', ...rows].join('\n')
  return [labels.summary, table, comment.trim()].filter(Boolean).join('\n\n')
}

/** Counts of a checklist: passed, failed, not run, and the ids that failed. */
export function checklistCounts(marks: readonly TestCaseMark[]) {
  return {
    pass: marks.filter(m => m.status === 'pass').length,
    fail: marks.filter(m => m.status === 'fail').length,
    notRun: marks.filter(m => m.status === 'not-run').length,
    failed: marks.filter(m => m.status === 'fail').map(m => m.id),
  }
}
