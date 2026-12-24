import {
  DESIGN_SECTIONS,
  type DesignData,
  type DesignSectionKey,
  emptyViewData,
  isDefectWithheldDescription,
  intakeChipsFromText,
  testCasesFromRequirements,
  type Attachment,
  type BriefingDiagram,
  type BriefingSource,
  questionsFromText,
  viewChecks,
  viewHasForm,
  type LocalizedText,
  type QuestionsData,
  type RequirementsData,
  type TaskInput,
  type TaskViewData,
  type TaskViewKey,
  type TaskWithContext,
  type VerifyData,
  type ViewDiagram,
} from '@yoda/shared'
import { checklistCases } from '~/utils/testCases'

/**
 * Task views phase A (docs/design/task-views-proposal.md): the pure decisions behind the task page's frame: which
 * form a task shows, the data it starts from, its done-when items, the one next action and the plain briefing.
 */

type ViewTask = Pick<TaskWithContext, 'view' | 'type' | 'inputs' | 'checklist'> & Partial<Pick<TaskWithContext, 'delivery'>>

/** The key of the input that carries the request summary the requester confirmed (core `INTAKE_INPUT_KEY`). */
export const INTAKE_INPUT = 'ai-intake'

/** What a form needs from the page to start (labels and default steps in the reader's language). */
export type ViewStart = {
  lang: 'th' | 'en'
  /** รับเรื่อง without a confirmed summary: the chips to fill (key → label). */
  intakeChips?: { key: string; label: string }[]
  /** นำขึ้นระบบ: the runbook's default steps. */
  deploySteps?: string[]
}

/** The questions a ถาม-ตอบ task asks: an input's open questions (a requirements form), else those in the inputs' text. */
export function questionsOf(inputs: readonly TaskInput[]): string[] {
  for (const i of inputs) {
    const data = i.result.data
    if (data?.view === 'requirements' && data.openQuestions.some(q => q.trim())) return data.openQuestions.filter(q => q.trim())
  }
  for (const i of [...inputs].reverse()) {
    const found = questionsFromText(i.result.text)
    if (found.length) return found
  }
  return []
}

/** The forms that start from an earlier input's fields (`initialViewData`), so its prose would repeat them. */
const FORMS_FROM_INPUT: readonly TaskViewKey[] = ['requirements', 'test-cases']

/**
 * Whether an input's prose is folded away because its fields already fill the form the viewer works in (1.62): an AI
 * draft whose view data passed the server's checks (anything else arrives without `data`) and is the view of the form
 * on screen. Its prose says the same thing, so it shows only on request; a draft without valid fields shows its prose.
 */
export function draftInForm(input: Pick<TaskInput, 'executor' | 'result'>, formOnScreen: TaskViewKey | null): boolean {
  return input.executor === 'ai' && !!formOnScreen && FORMS_FROM_INPUT.includes(formOnScreen) && input.result.data?.view === formOnScreen
}

/**
 * The form the task shows, or null for the text box: the view must have a form in this version, a ถาม-ตอบ task needs
 * questions to answer and a testing task needs test cases to check.
 */
export function formViewOf(task: ViewTask, requester: boolean): TaskViewKey | null {
  // A person's task whose own view has no form yet (deploy, text…) still checks the test cases it is handed.
  if (!viewHasForm(task.view)) return task.type === 'human' && checklistCases(task.inputs, requester).length ? 'verify' : null
  if (task.view === 'questions' && !questionsOf(task.inputs).length) return null
  if (task.view === 'verify' && !checklistCases(task.inputs, requester).length) return null
  // An approval also needs a decision task (a template may name it on a person's task only by mistake).
  if (task.view === 'approval' && task.type !== 'review' && task.type !== 'approval') return null
  return task.view
}

/**
 * A plain copy of form data from the task's inputs. A JSON round-trip, not structuredClone: the page keeps its task in
 * a deep ref, so the data arrives as a reactive Proxy, which structuredClone refuses (DataCloneError, 1.90.3).
 */
const plainCopy = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T

const story = (n: number) => ({ id: `US-${n}`, role: '', want: '', so: '', ac: [{ id: `AC-${n}.1`, text: '' }, { id: `AC-${n}.2`, text: '' }] })

/** The latest input's data of a view, when an earlier task filled that form. */
function inputData<V extends TaskViewData['view']>(inputs: readonly TaskInput[], view: V): Extract<TaskViewData, { view: V }> | undefined {
  return [...inputs].reverse().map(i => i.result.data).find((d): d is Extract<TaskViewData, { view: V }> => d?.view === view)
}

/** The data a form starts from: the earlier result's fields when there are some, else what the inputs give. */
export function initialViewData(task: ViewTask, requester: boolean, start: ViewStart = { lang: 'th' }): TaskViewData | null {
  const view = formViewOf(task, requester)
  if (!view) return null
  switch (view) {
    case 'intake': {
      const summary = task.inputs.find(i => i.templateTaskKey === INTAKE_INPUT)
      const fields = summary ? intakeChipsFromText(summary.result.text, start.lang) : []
      return {
        view,
        version: 1,
        fields: fields.length ? fields : (start.intakeChips ?? []).map(c => ({ ...c, value: '' })),
        gaps: (summary?.result.missing ?? []).filter(m => m.trim()).slice(0, 20).map(text => ({ text: text.slice(0, 500), ask: true })),
      }
    }
    case 'design': {
      const earlier = inputData(task.inputs, 'design')
      return { ...(emptyViewData('design') as DesignData), diagram: earlier?.diagram ? plainCopy(earlier.diagram) : null }
    }
    case 'test-cases': {
      const earlier = inputData(task.inputs, 'test-cases')
      if (earlier) return plainCopy(earlier)
      const req = inputData(task.inputs, 'requirements')
      const cases = req ? testCasesFromRequirements(req) : []
      return { view, version: 1, cases: cases.length ? cases : [{ id: 'TC-1', title: '', steps: '', expected: '', priority: 'medium', ac: [], uat: false }] }
    }
    case 'deploy':
      return { view, version: 1, steps: (start.deploySteps ?? []).map(text => ({ text, doneAt: null })), links: [], rollback: null }
    case 'acceptance':
      return { view, version: 1, items: (task.delivery?.items ?? []).map(text => ({ text: text.slice(0, 500), ok: false })), tried: false }
    case 'requirements': {
      const earlier = task.inputs.map(i => i.result.data).find((d): d is RequirementsData => d?.view === 'requirements')
      return earlier ? plainCopy(earlier) : { ...(emptyViewData('requirements') as RequirementsData), stories: [story(1)] }
    }
    case 'questions':
      return { view, version: 1, answers: questionsOf(task.inputs).map(question => ({ question, answer: '', teamDecides: false })) }
    case 'verify':
      return { view, version: 1, cases: checklistCases(task.inputs, requester).map(c => ({ id: c.id, title: c.title, status: 'not-run', note: '' })) }
    default:
      return emptyViewData(view)
  }
}

/**
 * A saved draft over the fresh start: the draft wins, but a list the inputs decide (questions, test cases) follows the
 * inputs, keeping what was filled for the items still there.
 */
export function mergeDraft(fresh: TaskViewData | null, draft: TaskViewData | null | undefined): TaskViewData | null {
  if (!fresh) return null
  if (!draft || draft.view !== fresh.view) return fresh
  if (fresh.view === 'questions') {
    const saved = (draft as QuestionsData).answers
    return { ...fresh, answers: fresh.answers.map(a => saved.find(s => s.question === a.question) ?? a) }
  }
  if (fresh.view === 'verify') {
    const saved = (draft as VerifyData).cases
    return { ...fresh, cases: fresh.cases.map(c => saved.find(s => s.id === c.id) ?? c) }
  }
  if (fresh.view === 'acceptance' && draft.view === 'acceptance' && fresh.items.length) {
    // The agreed list comes from the requirements: keep the ticks of the items still there.
    return { ...draft, items: fresh.items.map(i => draft.items.find(s => s.text === i.text) ?? i) }
  }
  return draft
}

/**
 * The AI's suggested fields over the form's fresh start (task-ai-draft.md). What the task itself decides stays: the
 * test cases to run, the intake chips, the five parts of a design and its diagram. A person's own marks (results,
 * verdicts, ticks, times) are never in the suggestion. Null when the fields are of another form.
 */
export function applyAiDraft(fresh: TaskViewData | null, ai: TaskViewData | null | undefined): TaskViewData | null {
  if (!fresh || !ai || ai.view !== fresh.view) return null
  const data = plainCopy(ai)
  if (fresh.view === 'verify' && data.view === 'verify') {
    return { ...fresh, cases: fresh.cases.map(c => ({ ...c, note: data.cases.find(x => x.id.toUpperCase() === c.id.toUpperCase())?.note || c.note })) }
  }
  if (fresh.view === 'intake' && data.view === 'intake') {
    const fields = fresh.fields.map(f => ({ ...f, value: f.value || data.fields.find(x => x.key === f.key)?.value || '' }))
    return { ...fresh, fields: fields.length ? fields : data.fields, gaps: data.gaps.length ? data.gaps : fresh.gaps }
  }
  if (fresh.view === 'design' && data.view === 'design') {
    return { ...fresh, sections: fresh.sections.map(s => ({ ...s, comment: data.sections.find(x => x.key === s.key)?.comment || s.comment })) }
  }
  return data
}

/** One done-when item: checked by the form (`auto`) or ticked by hand (`index` into the template's checklist). */
export type CheckItem = { key: string; label: string; done: boolean; auto: boolean; index?: number }

export function checkItems(task: Pick<TaskWithContext, 'checklist'>, data: TaskViewData | null, ticked: readonly number[], locale: string): CheckItem[] {
  const lang = locale === 'en' ? 'en' : 'th'
  return [
    ...viewChecks(data).map(c => ({ key: `view.${c.key}`, label: c.label[lang], done: c.done, auto: true })),
    ...task.checklist.map((l: LocalizedText, index) => ({ key: `tpl.${index}`, label: l[lang], done: ticked.includes(index), auto: false, index })),
  ]
}

/**
 * The one next action (proposal §3.1), as an i18n key and its values: the first unmet item, else "send" (or decide),
 * else "start" for a task not started. Done tasks have none.
 */
export function nextAction(
  task: Pick<TaskWithContext, 'state' | 'type'>,
  items: readonly CheckItem[],
  opts: { assignee: boolean; requester: boolean },
): { key: string; params?: Record<string, string> } | null {
  if (task.state !== 'open' && task.state !== 'in_progress') return null
  if (!opts.assignee) return { key: 'taskView.next.notYours' }
  const decides = task.type === 'review' || task.type === 'approval'
  const who = opts.requester ? 'requester' : 'staff'
  const todo = items.find(i => !i.done)
  if (todo) return { key: `taskView.next.${who}.finish`, params: { item: todo.label } }
  if (decides) return { key: `taskView.next.${who}.decide` }
  return { key: `taskView.next.${who}.send` }
}

/** The plain briefing (§5.5): built from the template and the inputs, without AI. */
export type PlainBriefing = { what: string; why: string; doneWhen: string[]; how: string[]; sources: { key: string; title: string; kind: string | null }[] }

/** The first paragraph of the work item's description: why the work exists. */
export function firstParagraph(text: string | null | undefined, max = 400): string {
  const para = (text ?? '').trim().split(/\n\s*\n/)[0]?.replace(/\s+/g, ' ').trim() ?? ''
  return para.length > max ? `${para.slice(0, max - 1)}…` : para
}

export function plainBriefing(
  task: Pick<TaskWithContext, 'instructions' | 'inputs'>,
  opts: { description?: string | null; items: readonly CheckItem[]; how: string[]; locale: string; withheldWhy?: string },
): PlainBriefing {
  const lang = opts.locale === 'en' ? 'en' : 'th'
  return {
    what: task.instructions[lang],
    // A sensitive defect's description is only the withheld-text marker (1.62): a neutral line says where the text is.
    why: isDefectWithheldDescription(opts.description) ? (opts.withheldWhy ?? '') : firstParagraph(opts.description),
    doneWhen: opts.items.map(i => i.label),
    how: opts.how,
    sources: task.inputs.map(i => ({ key: i.templateTaskKey, title: i.title[lang], kind: i.kind ?? null })),
  }
}

/** The anchor of an input card, for the briefing's links. */
export const inputAnchor = (key: string) => `input-${key}`

/** Where a briefing source opens (phase B): an input's card, the work item, a knowledge entry, or the inputs. */
export function sourceLink(s: Pick<BriefingSource, 'kind' | 'key' | 'entryId'> & { department?: boolean }, ctx: { workItemId: string; projectId: string }): { to?: string; href?: string } {
  switch (s.kind) {
    case 'input':
      return s.key ? { href: `#${inputAnchor(s.key)}` } : { href: '#task-inputs' }
    case 'request':
      return { to: `/work-items/${ctx.workItemId}` }
    case 'knowledge':
      if (!s.entryId) return {}
      // A department entry belongs to no project: it opens in the shared space's knowledge tab.
      return s.department ? { to: `/shared?tab=knowledge&entry=${s.entryId}` } : { to: `/projects/${ctx.projectId}/knowledge/${s.entryId}` }
    case 'attachment':
      return { href: '#task-inputs' }
    default:
      return { href: '#task-instructions' }
  }
}

/** The icon of a briefing source. */
export const SOURCE_ICONS: Record<BriefingSource['kind'], string> = {
  request: 'mdi-message-text-outline',
  feedback: 'mdi-undo-variant',
  input: 'mdi-file-document-outline',
  attachment: 'mdi-paperclip',
  knowledge: 'mdi-book-open-variant',
}

/**
 * A small diagram laid out in columns (phase B, D8): each node one column right of its furthest parent, so a flow
 * reads left to right; a cycle stops at the node count. Positions are in grid cells.
 */
export function diagramLayout(d: BriefingDiagram): { nodes: (BriefingDiagram['nodes'][number] & { col: number; row: number })[]; cols: number; rows: number } {
  const level = new Map(d.nodes.map(n => [n.id, 0]))
  for (let pass = 0; pass < d.nodes.length; pass++) {
    let moved = false
    for (const e of d.edges) {
      const want = (level.get(e.from) ?? 0) + 1
      if (want < d.nodes.length && want > (level.get(e.to) ?? 0)) {
        level.set(e.to, want)
        moved = true
      }
    }
    if (!moved) break
  }
  const rowsUsed = new Map<number, number>()
  const nodes = d.nodes.map((n) => {
    const col = level.get(n.id) ?? 0
    const row = rowsUsed.get(col) ?? 0
    rowsUsed.set(col, row + 1)
    return { ...n, col, row }
  })
  return { nodes, cols: Math.max(...nodes.map(n => n.col)) + 1, rows: Math.max(...rowsUsed.values()) }
}

/** The parts of a design text, by its headings (การออกแบบ §4.4): text before any known heading is the overview. */
const SECTION_WORDS: Record<DesignSectionKey, RegExp> = {
  overview: /ภาพรวม|overview|summary|สรุป|บทนำ|introduction/i,
  screens: /หน้าจอ|screen|\bui\b|ux|mockup|wireframe/i,
  data: /ข้อมูล|data|database|ตาราง|schema|model/i,
  api: /api|ระบบที่เชื่อม|integration|เชื่อมต่อ|interface|endpoint|service/i,
  risks: /ความเสี่ยง|risk|ข้อควรระวัง|concern/i,
}
/**
 * `own`: the text is a design document Yoda wrote from a workspace (1.100.0 re-review RL2). It is cut only at its own
 * section headings (`## `), never at an element's heading (`#### API-1 \`QUERY riskScore\``, `### \`risk_register\``), so
 * an element whose name holds a section word stays in its section. A design a person wrote keeps the word heuristic.
 */
export function designSections(text: string, opts: { own?: boolean } = {}): Record<DesignSectionKey, string> {
  const out = Object.fromEntries(DESIGN_SECTIONS.map(k => [k, ''])) as Record<DesignSectionKey, string>
  let current: DesignSectionKey = 'overview'
  /** The fence a code block opened (its character and length), until a line of at least as many of it closes it. */
  let fence: { ch: string; len: number } | null = null
  // Lines cut where Markdown cuts them: a lone \r is a line break too (1.100.0 re-review RM1).
  for (const line of text.split(/\r\n?|\n/)) {
    // A heading-like line inside a code block is code, never a section break (1.100.0 review M1): an API example or a
    // spec comment holding "## Risks" must stay where the design put it.
    const f = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (f && f[1]![0] === fence.ch && f[1]!.length >= fence.len && /^[ \t]*$/.test(f[2]!)) fence = null
      out[current] += `${line}\n`
      continue
    }
    if (f && !(f[1]![0] === '`' && f[2]!.includes('`'))) {
      fence = { ch: f[1]![0]!, len: f[1]!.length }
      out[current] += `${line}\n`
      continue
    }
    const h = (opts.own ? /^##[ \t]+(.+?)[ \t]*#*[ \t]*$/ : /^\s{0,3}#{1,4}\s+(.+?)\s*#*\s*$/).exec(line)
    if (h) {
      // Risks before data: "ความเสี่ยงของข้อมูล" is a risk; API before data: "ข้อมูลที่ส่งผ่าน API" is an API part.
      const key = (['risks', 'screens', 'api', 'data', 'overview'] as const).find(k => SECTION_WORDS[k].test(h[1]!))
      if (key) {
        current = key
        continue
      }
    }
    out[current] += `${line}\n`
  }
  for (const k of DESIGN_SECTIONS) out[k] = out[k].trim()
  return out
}

/** Pictures a design view shows as its gallery: the image files of the inputs (UI mockups, 1.52) and of this result. */
const IMAGE = /^image\/(png|jpe?g|gif|webp|svg\+xml)$/i
export function galleryImages(inputs: readonly TaskInput[], own: readonly Attachment[] = []): Attachment[] {
  const seen = new Set<string>()
  return [...inputs.flatMap(i => i.attachments), ...own].filter(a => IMAGE.test(a.contentType) && !seen.has(a.id) && seen.add(a.id)).slice(0, 24)
}

/** A diagram worth drawing: two or more boxes (the editor keeps half-made ones in the draft). */
export const drawable = (d: ViewDiagram | null | undefined): d is ViewDiagram => !!d && d.nodes.filter(n => n.label.trim()).length >= 2

/** The diagram as the drawing component takes it: labelled boxes only, arrows between them. */
export function drawnDiagram(d: ViewDiagram): ViewDiagram {
  const nodes = d.nodes.filter(n => n.label.trim())
  const ids = new Set(nodes.map(n => n.id))
  return { nodes, edges: d.edges.filter(e => ids.has(e.from) && ids.has(e.to) && e.from !== e.to) }
}

/**
 * Whether a code review's comments go back to a person (the implementer's tasks among the inputs, those that are not
 * requirements, design or test cases, were all done by people): the page then says "ส่งกลับให้ผู้พัฒนา", not "send to AI".
 */
export function implementerIsPerson(inputs: readonly Pick<TaskInput, 'kind' | 'executor'>[]): boolean {
  const code = inputs.filter(i => !i.kind)
  return code.length > 0 && code.every(i => i.executor === 'human')
}
