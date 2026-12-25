import { shown, type WorkspaceModel, type WsChange, type WsKind, type WsOp, type WsStory } from '@yoda/shared'

/**
 * The requirements workspace's screen helpers (1.89.0, docs/design/requirements-workspace.md §8): the story map's grid,
 * the requirement tree, and the visual editor's form turned into operations (people change the model the same way
 * the AI does).
 */

export type MapColumn = { activity: string; step: string | null; activityTitle: string; stepTitle: string | null }
export type MapRow = { slice: string | null; title: string; stories: WsStory[][] }
export type StoryMap = { columns: MapColumn[]; rows: MapRow[]; unplaced: WsStory[] }

/**
 * The story map (§8.2): activities (and their steps) across, release slices down; a story sits in its activity's step
 * (or the activity's own column when it has no step) and its slice's row. Stories with no activity are listed apart;
 * stories with no slice go in a last row ("ยังไม่แบ่งรุ่น") when there are slices.
 */
export function storyMap(m: WorkspaceModel): StoryMap {
  const columns: MapColumn[] = []
  for (const a of m.activities) {
    if (!a.steps.length) columns.push({ activity: a.id, step: null, activityTitle: shown(a.title), stepTitle: null })
    for (const s of a.steps) columns.push({ activity: a.id, step: s.id, activityTitle: shown(a.title), stepTitle: shown(s.title) })
  }
  const col = (s: WsStory): number => {
    if (!s.activity) return -1
    const exact = columns.findIndex((c) => c.activity === s.activity && c.step === s.step)
    return exact >= 0 ? exact : columns.findIndex((c) => c.activity === s.activity)
  }
  const sliceIds = new Set(m.slices.map((x) => x.id))
  const rowKeys: (string | null)[] = m.slices.length ? [...m.slices.map((x) => x.id), null] : [null]
  const rows: MapRow[] = rowKeys.map((k) => ({
    slice: k,
    title: k ? shown(m.slices.find((x) => x.id === k)!.title) : '',
    stories: columns.map(() => []),
  }))
  const unplaced: WsStory[] = []
  for (const s of m.stories) {
    const c = col(s)
    if (c < 0) {
      unplaced.push(s)
      continue
    }
    const r = s.slice && sliceIds.has(s.slice) ? rowKeys.indexOf(s.slice) : rowKeys.length - 1
    rows[r]!.stories[c]!.push(s)
  }
  // The "no slice" row only when it holds something (or there are no slices at all).
  const shownRows = rows.filter((r, i) => i < rows.length - 1 || !m.slices.length || r.stories.some((x) => x.length))
  return { columns, rows: shownRows, unplaced }
}

export type ReqTreeNode = { id: string; kind: WsKind | 'criterion'; title: string; children: ReqTreeNode[] }

/** The requirement tree (§8.2): goal → feature → story → criteria and rules; what hangs on nothing goes last. */
export function requirementTree(m: WorkspaceModel): ReqTreeNode[] {
  const rulesOf = (storyId: string) => m.rules.filter((r) => r.stories.includes(storyId)).map((r): ReqTreeNode => ({ id: r.id, kind: 'rule', title: shown(r.title), children: [] }))
  const storyNode = (s: WsStory): ReqTreeNode => ({
    id: s.id,
    kind: 'story',
    title: shown(s.title) || shown(s.want),
    children: [...s.ac.map((c): ReqTreeNode => ({ id: c.id, kind: 'criterion', title: shown(c.text), children: [] })), ...rulesOf(s.id)],
  })
  const featureNode = (f: WorkspaceModel['features'][number]): ReqTreeNode => ({
    id: f.id,
    kind: 'feature',
    title: shown(f.title),
    children: m.stories.filter((s) => s.feature === f.id).map(storyNode),
  })
  const goalIds = new Set(m.goals.map((g) => g.id))
  const featureIds = new Set(m.features.map((f) => f.id))
  const out: ReqTreeNode[] = m.goals.map((g) => ({ id: g.id, kind: 'goal', title: shown(g.title), children: m.features.filter((f) => f.goal === g.id).map(featureNode) }))
  out.push(...m.features.filter((f) => !f.goal || !goalIds.has(f.goal)).map(featureNode))
  out.push(...m.stories.filter((s) => !s.feature || !featureIds.has(s.feature)).map(storyNode))
  const ruled = new Set(m.stories.map((s) => s.id))
  out.push(...m.rules.filter((r) => !r.stories.some((x) => ruled.has(x))).map((r): ReqTreeNode => ({ id: r.id, kind: 'rule', title: shown(r.title), children: [] })))
  return out
}

/** The editor's form of an element: plain strings, as a person writes them. */
export type ElementForm = Record<string, unknown>

/** The editor's starting form for an element (team-language texts). */
export function formOf(el: Record<string, unknown>): ElementForm {
  const out: ElementForm = {}
  for (const [k, v] of Object.entries(el)) {
    if (k === 'id') continue
    if (v && typeof v === 'object' && !Array.isArray(v) && 'team' in v) out[k] = shown(v as { team: string; en: string | null })
    else if (k === 'ac' && Array.isArray(v)) out.ac = (v as { id: string; text: { team: string; en: string | null } }[]).map((c) => ({ id: c.id, text: shown(c.text) }))
    else if (k === 'steps' && Array.isArray(v)) out.steps = (v as { id: string; title: { team: string; en: string | null } }[]).map((c) => ({ id: c.id, title: shown(c.title) }))
    else if (k === 'nodes' || k === 'edges') continue
    else if (ROWS[k] && Array.isArray(v)) out[k] = (v as Record<string, unknown>[]).map((r) => rowForm(k, r))
    else if (ROW_FIELDS.has(k) && Array.isArray(v)) out[k] = (v as Record<string, unknown>[]).map(designRowForm)
    else out[k] = v
  }
  return out
}

/** The design kinds' row lists (1.92.0): a component's uses, a sequence's messages, a table's columns, a decision's options. */
const ROW_FIELDS = new Set(['uses', 'messages', 'columns', 'options'])
/** Which field of each row list must be filled for the row to count (empty rows are dropped on save). */
const ROW_KEY: Record<string, string> = { uses: 'to', messages: 'label', columns: 'name', options: 'title' }
const designRowForm = (r: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v && typeof v === 'object' && 'team' in v ? shown(v as { team: string; en: string | null }) : v === null && ['label', 'group', 'note', 'why'].includes(k) ? '' : v]))
/** A form as it is sent: rows trimmed, empty rows dropped, an empty optional text in a row sent as null. */
function cleanDesignRows(form: ElementForm): ElementForm {
  const out: ElementForm = { ...form }
  for (const k of ROW_FIELDS) {
    if (!Array.isArray(out[k])) continue
    out[k] = (out[k] as Record<string, unknown>[])
      .map((r) => Object.fromEntries(Object.entries(r).map(([f, v]) => [f, typeof v === 'string' ? v.trim() : v])))
      .filter((r) => String(r[ROW_KEY[k]!] ?? '').trim())
      .map((r) => Object.fromEntries(Object.entries(r).map(([f, v]) => [f, v === '' && f !== ROW_KEY[k] ? null : v])))
  }
  return out
}

/** Only the fields the person changed (an unchanged text keeps its English for the AI). */
export function changedFields(before: ElementForm, after: ElementForm): ElementForm {
  const out: ElementForm = {}
  for (const [k, v] of Object.entries(after)) {
    const norm = (x: unknown) => JSON.stringify(typeof x === 'string' ? x.trim() : x ?? null)
    if (norm(v) !== norm(before[k])) out[k] = typeof v === 'string' ? v.trim() : v
  }
  return out
}

/** The editor's save as operations: an add for a new element, else an update with what changed (none: nothing). */
export function editOps(kind: WsKind, id: string | null, before: ElementForm, after: ElementForm): WsOp[] {
  before = cleanDesignRows(before)
  const cleaned = Object.fromEntries(Object.entries(cleanDesignRows(after)).map(([k, v]) => [k, typeof v === 'string' ? v.trim() : v]).filter(([k, v]) => !(k === 'ac' || k === 'steps') || Array.isArray(v)))
  if (Array.isArray(cleaned.ac)) cleaned.ac = (cleaned.ac as { id?: string; text: string }[]).filter((c) => c.text.trim())
  if (Array.isArray(cleaned.steps)) cleaned.steps = (cleaned.steps as { id?: string; title: string }[]).filter((c) => c.title.trim())
  for (const k of Object.keys(ROWS)) if (Array.isArray(cleaned[k])) cleaned[k] = cleanRows(k, cleaned[k] as Record<string, unknown>[])
  if (!id) return [{ op: 'add', kind, fields: Object.fromEntries(Object.entries(cleaned).filter(([, v]) => v !== '' && v !== null && v !== undefined)) }]
  const fields = changedFields(before, cleaned)
  return Object.keys(fields).length ? [{ op: 'update', id, fields }] : []
}

/** The colour class of an element under the change marks (new / changed in the version looked at). */
export const changeClass = (changes: Map<string, WsChange> | null | undefined, id: string): string | null => {
  const c = changes?.get(id)
  return c === 'added' ? 'ws-new' : c === 'changed' ? 'ws-changed' : null
}

/** The fields the editor shows per kind (the others are kept as they are). */
export const EDIT_FIELDS: Record<WsKind, string[]> = {
  goal: ['title', 'detail'],
  actor: ['title', 'detail', 'system'],
  feature: ['title', 'detail', 'goal'],
  story: ['title', 'role', 'want', 'so', 'ac', 'priority', 'feature', 'activity', 'step', 'slice', 'detail'],
  rule: ['title', 'detail', 'stories'],
  useCase: ['title', 'detail', 'actors', 'stories'],
  flow: ['title', 'detail', 'stories'],
  nfr: ['title', 'detail', 'category'],
  question: ['title', 'to', 'answer', 'blocks', 'detail'],
  outOfScope: ['title', 'detail'],
  term: ['title', 'detail'],
  activity: ['title', 'steps', 'detail'],
  slice: ['title', 'detail'],
  entity: ['title', 'detail', 'owner', 'attributes', 'relations'],
  stateMachine: ['title', 'detail', 'entity', 'states', 'initial', 'finals', 'transitions'],
  screen: ['title', 'detail', 'stories', 'states'],
  component: ['title', 'type', 'tech', 'uses', 'stories', 'detail'],
  sequence: ['title', 'participants', 'messages', 'stories', 'detail'],
  table: ['title', 'existing', 'columns', 'stories', 'detail'],
  api: ['style', 'apiKind', 'method', 'path', 'name', 'title', 'change', 'extends', 'returns', 'args', 'members', 'statuses', 'component', 'consumers', 'stories', 'example', 'request', 'response', 'errors', 'detail'],
  decision: ['title', 'status', 'context', 'options', 'consequences', 'detail'],
  risk: ['title', 'level', 'mitigation', 'detail'],
  impact: ['title', 'area', 'change', 'detail'],
}

/**
 * The list fields edited as rows (1.93.0: an entity's attributes and relations, a lifecycle's states and transitions,
 * a screen's states). `key` is the column a row needs to be kept; `texts` are the columns kept as team-language text
 * (empty: none); `grid` is the row's CSS grid.
 */
export const ROWS: Record<string, { key: string; cols: { k: string; type: 'text' | 'select' | 'check' }[]; texts: string[]; grid: string }> = {
  attributes: {
    key: 'name',
    cols: [
      { k: 'name', type: 'text' },
      { k: 'type', type: 'select' },
      { k: 'required', type: 'check' },
      { k: 'label', type: 'text' },
      { k: 'example', type: 'text' },
    ],
    texts: ['label'],
    grid: '1fr 110px 44px 1.4fr 1fr auto',
  },
  relations: {
    key: 'to',
    cols: [
      { k: 'card', type: 'select' },
      { k: 'to', type: 'select' },
      { k: 'label', type: 'text' },
    ],
    texts: ['label'],
    grid: '150px 1fr 1fr auto',
  },
  states: {
    key: 'id',
    cols: [
      { k: 'id', type: 'text' },
      { k: 'label', type: 'text' },
    ],
    texts: ['label'],
    grid: '140px 1fr auto',
  },
  // 1.100.0: an API's arguments (REST parameters with their place), its fields or values, its status codes.
  args: {
    key: 'name',
    cols: [
      { k: 'name', type: 'text' },
      { k: 'type', type: 'text' },
      { k: 'required', type: 'check' },
      { k: 'in', type: 'select' },
      { k: 'description', type: 'text' },
    ],
    texts: ['description'],
    grid: '1fr 1.3fr 44px 100px 1.4fr auto',
  },
  members: {
    key: 'name',
    cols: [
      { k: 'name', type: 'text' },
      { k: 'type', type: 'text' },
      { k: 'required', type: 'check' },
      { k: 'mark', type: 'select' },
      { k: 'description', type: 'text' },
    ],
    texts: ['description'],
    grid: '1fr 1.3fr 44px 110px 1.4fr auto',
  },
  statuses: {
    key: 'code',
    cols: [
      { k: 'code', type: 'text' },
      { k: 'description', type: 'text' },
    ],
    texts: ['description'],
    grid: '90px 1fr auto',
  },
  transitions: {
    key: 'from',
    cols: [
      { k: 'from', type: 'select' },
      { k: 'to', type: 'select' },
      { k: 'event', type: 'text' },
      { k: 'rule', type: 'select' },
    ],
    texts: ['event'],
    grid: '1fr 1fr 1.3fr 1fr auto',
  },
}

/**
 * Which of an API's fields the editor shows for its style and kind (1.100.0): a REST endpoint its method, path,
 * parameters and status codes; a GraphQL operation its name, arguments and return type; a type its fields; an event
 * its topic, payload, producer and consumers. Fields the style does not use are kept as they are.
 */
export function apiFieldShown(k: string, form: ElementForm): boolean {
  const style = String(form.style ?? 'rest')
  const kind = form.apiKind as string | null | undefined
  const type = kind === 'type' || kind === 'input' || kind === 'enum' || (style === 'grpc' && kind === 'message')
  switch (k) {
    case 'apiKind':
      return style !== 'rest'
    case 'method':
    case 'statuses':
      return style === 'rest'
    case 'request':
    case 'response':
    case 'errors':
      // The free-text fields of a design from before 1.100.0: shown while they hold something.
      return style === 'rest' && !!String(form[k] ?? '').trim()
    case 'path':
      return style === 'rest' || style === 'websocket'
    case 'args':
      return !type && kind !== 'event'
    case 'returns':
      return !type
    case 'consumers':
      return style === 'event' || style === 'websocket'
    case 'stories':
      return !type
    default:
      return true
  }
}

/** A row of a list field as the form edits it (texts as plain strings). */
function rowForm(field: string, r: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(r)) out[k] = ROWS[field]!.texts.includes(k) || (v && typeof v === 'object' && 'team' in v) ? shown(v as { team: string; en: string | null } | null) : v
  return out
}
/** A blank row of a list field. */
export function blankRow(field: string): Record<string, unknown> {
  return Object.fromEntries(ROWS[field]!.cols.map((c) => [c.k, c.type === 'check' ? false : c.k === 'type' && c.type === 'select' ? 'text' : c.k === 'card' ? 'one-many' : c.k === 'mark' ? 'new' : c.type === 'select' ? null : '']))
}
/** The rows to send: without the ones missing their key, with texts trimmed and empty optional texts as null. */
function cleanRows(field: string, rows: Record<string, unknown>[]): Record<string, unknown>[] {
  const def = ROWS[field]!
  return rows
    .filter((r) => (typeof r[def.key] === 'string' && (r[def.key] as string).trim()) || typeof r[def.key] === 'number')
    // A status code is a number (1.100.0): typed into a text field, it is sent as one.
    .map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, field === 'statuses' && k === 'code' ? Number(v) : typeof v === 'string' ? (v.trim() || (k === def.key || field === 'states' ? v.trim() : null)) : v])))
}

/** Why the chat is closed, as an i18n key (null: open). */
export function chatClosedKey(ai: { available: boolean; reason: string | null; turnsLeft: number }): string | null {
  if (ai.available) return ai.turnsLeft > 0 ? null : 'workspace.chat.closed.limit'
  switch (ai.reason) {
    case 'no_ai':
      return 'workspace.chat.closed.noAi'
    case 'sensitive':
    case 'restricted':
      return 'workspace.chat.closed.restricted'
    case 'not_editor':
      return 'workspace.chat.closed.readOnly'
    case 'item_done':
    case 'item_cancelled':
    case 'project_archived':
      return `workspace.readOnly.${ai.reason}`
    default:
      return 'workspace.chat.closed.unavailable'
  }
}

/** The message for a failed turn or edit (the core's reason), as an i18n key. */
/** What a refused hand edit of a mock page says (1.96.0): the page moved on, or the shared reasons. */
export function handErrorKey(reason: string | undefined, status?: number): string {
  if (reason === 'screen_changed') return 'workspace.handEdit.error.changed'
  if (reason === 'screen_busy') return 'workspace.handEdit.error.busy'
  if (reason === 'screen_locked') return 'workspace.team.error.screenLocked'
  if (reason === 'changed_since') return 'workspace.handEdit.error.modelChanged'
  if (reason === 'mock_too_large' || reason === 'mock_too_complex' || reason === 'mock_timeout') return 'workspace.handEdit.error.tooLarge'
  if (reason === 'mock_busy' || reason === 'hand_saving') return 'workspace.handEdit.error.later'
  if (status === 413) return 'workspace.handEdit.error.tooLarge'
  return workspaceErrorKey(reason, status)
}

/**
 * Did core take the prompt although its request failed? 1.117.22: a turn goes on when only the connection is lost (the
 * network, or a proxy's timeout). True when the failure is no answer of core's and the chat, read again, has a message
 * of the writer's that was not there before sending (`tempId`: the page's own optimistic copy, which proves nothing).
 */
export function promptTaken(reason: string | undefined, status: number | undefined, known: ReadonlySet<string>, messages: readonly { id: string; authorKind: string; authorId?: string | null }[] | undefined, meId: string | null, tempId: string): boolean {
  if (reason || (status && ![502, 503, 504].includes(status))) return false
  return !!meId && !!messages?.some((m) => m.authorKind === 'person' && m.authorId === meId && m.id !== tempId && !known.has(m.id))
}

export function workspaceErrorKey(reason: string | undefined, status?: number): string {
  if (reason === 'nothing_to_undo') return 'workspace.error.nothingToUndo'
  if (reason === 'not_latest') return 'workspace.error.notLatest'
  if (reason === 'not_your_turn') return 'workspace.error.notYourTurn'
  if (reason === 'has_side_effects') return 'workspace.error.hasSideEffects'
  if (reason === 'version_agreed') return 'workspace.error.versionAgreed'
  if (reason === 'turn_running') return 'workspace.error.turnRunning'
  // 1.116.2: a finished or cancelled item's workspace, or an archived project's, is read only (core refuses changes).
  if (reason === 'item_done' || reason === 'item_cancelled' || reason === 'project_archived') return `workspace.readOnly.${reason}`
  // 1.98.0, teammates.
  if (reason === 'not_project_member') return 'workspace.team.error.notMember'
  if (reason === 'already_owner') return 'workspace.team.error.owner'
  if (reason === 'already_member') return 'workspace.team.error.already'
  if (reason === 'team_full') return 'workspace.team.error.full'
  // 1.106.0: a task that takes no teammates.
  if (reason === 'requester_task' || reason === 'ai_task' || reason === 'closed') return `task.team.blocked.${reason}`
  if (reason === 'screen_locked') return 'workspace.team.error.screenLocked'
  if (reason === 'no_turn') return 'workspace.team.error.noTurn'
  if (reason === 'turn_starting') return 'workspace.team.error.turnStarting'
  if (reason === 'rev_required') return 'workspace.team.error.revRequired'
  if (reason === 'rate_limited') return 'workspace.error.tooFast'
  if (reason === 'too_many_versions') return 'workspace.error.tooManyVersions'
  if (reason === 'model_too_large') return 'workspace.error.tooLarge'
  if (reason === 'document_outdated') return 'workspace.error.documentOutdated'
  if (reason === 'not_newest_agreed') return 'workspace.error.notNewestAgreed'
  if (reason === 'sketch_limit') return 'workspace.error.sketchLimit'
  if (reason === 'too_many_alternatives') return 'workspace.error.tooManyAlternatives'
  if (reason === 'alternative_closed') return 'workspace.error.alternativeClosed'
  if (reason === 'not_main_line') return 'workspace.error.notMainLine'
  if (reason === 'too_many_pins') return 'workspace.error.tooManyPins'
  if (reason === 'polish_running') return 'workspace.error.polishRunning'
  if (reason === 'mock_too_large' || reason === 'mock_too_complex' || reason === 'mock_timeout') return 'workspace.error.mockTooLarge'
  if (reason === 'unknown_screen') return 'workspace.error.unknownScreen'
  if (reason === 'no_requester') return 'workspace.error.noRequester'
  if (reason === 'no_open_questions') return 'workspace.error.noOpenQuestions'
  if (reason === 'unknown_question') return 'workspace.error.unknownQuestion'
  if (reason === 'handed_off') return 'workspace.error.handedOff'
  if (reason === 'ask_limit') return 'workspace.error.askLimit'
  if (reason === 'head_moved') return 'workspace.error.headMoved'
  if (reason === 'ask_too_large') return 'workspace.error.askTooLarge'
  if (reason === 'turn_limit' || status === 429) return 'workspace.error.turnLimit'
  if (reason === 'changed_since') return 'workspace.error.changedSince'
  if (reason === 'ops_refused') return 'workspace.error.opsRefused'
  if (reason === 'not_agreed') return 'workspace.error.notAgreed'
  if (reason === 'task_changed') return 'workspace.error.taskChanged'
  if (reason === 'no_ai' || reason === 'sensitive' || reason === 'restricted') return 'workspace.chat.closed.noAi'
  if (reason === 'budget_exceeded') return 'workspace.error.budget'
  if (reason === 'no_new_answers') return 'workspace.error.noNewAnswers'
  if (reason === 'nothing_newer') return 'workspace.error.nothingNewer'
  if (reason === 'unknown_element') return 'workspace.error.unknownElement'
  if (reason === 'not_a_requirement') return 'workspace.error.notARequirement'
  if (reason === 'no_workspace') return 'workspace.error.noWorkspace'
  return 'workspace.error.failed'
}

/**
 * A chat step's label with each long path cut to its end (1.100.0): "อ่านไฟล์ …/graphql/patientAllergy.graphqls". The
 * full label goes in the title (hover); the panel never scrolls sideways for a path.
 */
export function shortStepLabel(label: string, max = 44): string {
  return label.replace(/(?:[\w.@~+-]+\/)+[\w.@~+-]*/g, (p) => {
    if (p.length <= max) return p
    const parts = p.split('/').filter(Boolean)
    let tail = parts.pop() ?? ''
    while (parts.length && tail.length + parts.at(-1)!.length + 1 <= max - 2) tail = `${parts.pop()}/${tail}`
    if (tail.length > max - 2) tail = `${tail.slice(0, Math.ceil((max - 3) / 2))}…${tail.slice(-Math.floor((max - 3) / 2))}`
    return `…/${tail}`
  })
}
