import { z } from 'zod'

/**
 * Actions from decisions (1.58). A topic decided, or the minutes of its agenda item recorded, leads on to actions: the
 * AI proposes them from the decision and the minutes, a person (the topic's raiser, the meeting's chair, a PM of the
 * project or an admin) confirms or edits them, and each then lives as one of:
 * - `work_item`: a new work item in a project (with a workflow, chosen like the AI workflow choice);
 * - `task`: a to-do on an existing work item (owner and due date; on the item's page and the owner's งานของฉัน);
 * - `topic`: a follow-up discussion topic;
 * - `todo`: a simple to-do with an owner and a due date, in the owner's งานของฉัน;
 * - `knowledge`: a ข้อตัดสินใจ (decision) knowledge entry, as a draft people confirm.
 * Each action links back to its topic, and to the meeting and agenda item it came from. A topic counts as finished
 * once its actions are done, or when someone closes it with a reason.
 */

const uuid = z.string().uuid()

export const ACTION_KINDS = ['work_item', 'task', 'topic', 'todo', 'knowledge'] as const
export const ActionKind = z.enum(ACTION_KINDS)
export type ActionKind = z.infer<typeof ActionKind>

/** `proposed` (waits for a person), `open` (confirmed, to be done), `done`, `cancelled` (dropped after confirming), `rejected` (a proposal turned down). */
export const ActionState = z.enum(['proposed', 'open', 'done', 'cancelled', 'rejected'])
export type ActionState = z.infer<typeof ActionState>

/** AI proposals at or above this confidence may be confirmed on their own in an `auto-assign` project. */
export const ACTION_AUTO_CONFIDENCE = 0.85
/** At most this many actions are proposed at once. */
export const ACTION_MAX_PROPOSED = 8
/** At most this many actions on one topic (rejected proposals not counted). */
export const ACTION_MAX_PER_TOPIC = 30
/** A person adds at most this many actions in an hour, across topics. */
export const ACTION_CREATE_PER_HOUR = 20
/** AI action-proposal runs per topic per day (automatic and asked for alike). */
export const ACTION_DAILY_RUNS = 5

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

export const TopicAction = z.object({
  id: uuid,
  discussionId: uuid,
  question: z.string(),
  agendaId: uuid.nullable(),
  agendaTitle: z.string().nullable(),
  agendaItemId: uuid.nullable(),
  projectId: uuid.nullable(),
  projectName: z.string().nullable(),
  kind: ActionKind,
  title: z.string(),
  details: z.string(),
  ownerId: uuid.nullable(),
  ownerName: z.string().nullable(),
  dueDate: date.nullable(),
  /** `task`: the existing work item; `work_item`: the one created on confirming. */
  workItemId: uuid.nullable(),
  workItemTitle: z.string().nullable(),
  /** `work_item`: the workflow it starts with. */
  templateKey: z.string().nullable(),
  /** `topic`: the follow-up topic created on confirming. */
  followDiscussionId: uuid.nullable(),
  /** `knowledge`: the decision entry created on confirming. */
  knowledgeId: uuid.nullable(),
  state: ActionState,
  /** Past its due date and not done. */
  overdue: z.boolean(),
  source: z.enum(['ai', 'person']),
  confidence: z.number().nullable(),
  /** Why it was applied on its own (`auto`) or why it stayed a proposal in an auto-assign project. */
  autoNote: z.string().nullable(),
  closedReason: z.string().nullable(),
  createdByName: z.string().nullable(),
  confirmedByName: z.string().nullable(),
  createdAt: z.string(),
  doneAt: z.string().nullable(),
})
export type TopicAction = z.infer<typeof TopicAction>

export const TopicActionCreate = z.object({
  kind: ActionKind,
  title: z.string().trim().min(1).max(300),
  details: z.string().max(4000).default(''),
  ownerId: uuid.nullable().default(null),
  dueDate: date.nullable().default(null),
  projectId: uuid.nullable().optional(),
  workItemId: uuid.nullable().optional(),
  templateKey: z.string().max(80).nullable().optional(),
  agendaItemId: uuid.nullable().optional(),
  /** Confirm at once (a person's own action needs no second look). */
  confirm: z.boolean().default(true),
})
export type TopicActionCreate = z.infer<typeof TopicActionCreate>

export const TopicActionPatch = z
  .object({
    kind: ActionKind,
    title: z.string().trim().min(1).max(300),
    details: z.string().max(4000),
    ownerId: uuid.nullable(),
    dueDate: date.nullable(),
    projectId: uuid.nullable(),
    workItemId: uuid.nullable(),
    templateKey: z.string().max(80).nullable(),
  })
  .partial()
export type TopicActionPatch = z.infer<typeof TopicActionPatch>

export const TopicActionClose = z.object({ reason: z.string().trim().min(1).max(1000) })
export type TopicActionClose = z.infer<typeof TopicActionClose>

/** `POST /discussions/:id/close`: finish a topic whose actions are not all done (or that has none), with a reason. */
export const TopicClose = z.object({ reason: z.string().trim().min(1).max(2000) })
export type TopicClose = z.infer<typeof TopicClose>

/** The follow-through of a topic, shown on its page and in lists. */
export const TopicFollowUp = z.object({
  /** `none`: undecided, or decided with no actions yet; `following`: actions still open; `finished`: all done or closed. */
  stage: z.enum(['none', 'proposed', 'following', 'finished']),
  open: z.number().int(),
  done: z.number().int(),
  proposed: z.number().int(),
  overdue: z.number().int(),
  closedAt: z.string().nullable(),
  closedReason: z.string().nullable(),
  closedByName: z.string().nullable(),
  /** The AI is proposing actions now. */
  proposing: z.boolean(),
  canManage: z.boolean(),
})
export type TopicFollowUp = z.infer<typeof TopicFollowUp>

/** What the model is asked for (lenient; `cleanActions` trims it). */
export const ActionModelOutput = z.object({
  actions: z.array(
    z.object({
      kind: z.string(),
      title: z.string(),
      details: z.string().nullable().optional(),
      /** A person's id from the list given (P1, P2…), or null. */
      owner: z.string().nullable().optional(),
      due: z.string().nullable().optional(),
      /** A project id from the list given (J1…), or null for the topic's own. */
      project: z.string().nullable().optional(),
      /** `task`: a work item id from the list given (W1…). */
      workItem: z.string().nullable().optional(),
      /** `work_item`: a workflow key from the list given. */
      workflow: z.string().nullable().optional(),
      confidence: z.number().nullable().optional(),
    }),
  ),
})
export type ActionModelOutput = z.infer<typeof ActionModelOutput>

export type ActionChoices = {
  people: ReadonlyMap<string, string>
  projects: ReadonlyMap<string, string>
  workItems: ReadonlyMap<string, { id: string; projectId: string }>
  workflows: ReadonlySet<string>
  /** Today (Bangkok), YYYY-MM-DD: a due date before it is dropped. */
  today: string
  defaultProjectId: string | null
}

export type CleanAction = {
  kind: ActionKind
  title: string
  details: string
  ownerId: string | null
  dueDate: string | null
  projectId: string | null
  workItemId: string | null
  templateKey: string | null
  confidence: number
}

const KIND_ALIASES: Record<string, ActionKind> = {
  workitem: 'work_item',
  'work-item': 'work_item',
  project_work: 'work_item',
  new_work: 'work_item',
  subtask: 'task',
  follow_up: 'topic',
  discussion: 'topic',
  followup: 'topic',
  'to-do': 'todo',
  action: 'todo',
  decision: 'knowledge',
  knowledge_entry: 'knowledge',
}

const line = (s: string | null | undefined, max: number) => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > max ? `${t.slice(0, max - 1)}…` : t
}

/**
 * The model's proposals trimmed: a kind it does not know becomes `todo`; an owner, project, work item or workflow
 * not in the lists given is dropped (a `task` without its work item becomes a `todo`, a `work_item` without a
 * workflow keeps none, for the person to choose); a due date that is not a real date, or before today, is dropped;
 * confidence is clamped to 0–1 (missing: 0.5). At most ACTION_MAX_PROPOSED, untitled ones dropped.
 */
export function cleanActions(raw: ActionModelOutput, c: ActionChoices): CleanAction[] {
  const out: CleanAction[] = []
  for (const a of raw.actions) {
    const title = line(a.title, 300)
    if (!title) continue
    const k = a.kind.trim().toLowerCase().replace(/\s+/g, '_')
    let kind: ActionKind = (ACTION_KINDS as readonly string[]).includes(k) ? (k as ActionKind) : (KIND_ALIASES[k] ?? 'todo')
    const ownerId = a.owner ? (c.people.get(a.owner.trim().toUpperCase()) ?? null) : null
    let projectId = a.project ? (c.projects.get(a.project.trim().toUpperCase()) ?? null) : null
    const wi = a.workItem ? c.workItems.get(a.workItem.trim().toUpperCase()) : undefined
    let workItemId: string | null = null
    if (kind === 'task') {
      if (wi) {
        workItemId = wi.id
        projectId = wi.projectId
      } else kind = 'todo'
    }
    projectId ??= c.defaultProjectId
    const wf = a.workflow?.trim() ?? ''
    const templateKey = kind === 'work_item' && c.workflows.has(wf) ? wf : null
    const due = a.due?.trim() ?? ''
    const real = /^\d{4}-\d{2}-\d{2}$/.test(due) && !Number.isNaN(Date.parse(`${due}T00:00:00Z`)) && new Date(`${due}T00:00:00Z`).toISOString().slice(0, 10) === due
    const dueDate = real && due >= c.today ? due : null
    const conf = typeof a.confidence === 'number' && Number.isFinite(a.confidence) ? Math.min(1, Math.max(0, a.confidence)) : 0.5
    out.push({ kind, title, details: line(a.details, 4000), ownerId, dueDate, projectId, workItemId, templateKey, confidence: conf })
    if (out.length >= ACTION_MAX_PROPOSED) break
  }
  return out
}

/**
 * Whether an AI proposal may be confirmed on its own in an `auto-assign` project: only a to-do or a task, with an owner
 * and a due date, at high confidence. A new work item, a new topic or a knowledge entry always waits for a person.
 */
export function autoConfirmable(a: Pick<CleanAction, 'kind' | 'confidence' | 'ownerId' | 'dueDate'>): boolean {
  if (a.kind !== 'todo' && a.kind !== 'task') return false
  if (a.confidence < ACTION_AUTO_CONFIDENCE) return false
  return !!a.ownerId && !!a.dueDate
}

/** Whether an action is past due on `today` (YYYY-MM-DD). */
export const isOverdue = (a: { state: ActionState; dueDate: string | null }, today: string) => a.state === 'open' && !!a.dueDate && a.dueDate < today
