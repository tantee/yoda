import type { WaitReason } from './runner-queue.js'
import { z } from 'zod'
import { AskOption } from './discussion-options.js'
import type { Attachment } from './knowledge.js'
import type { OutsideProposal } from './outside-results.js'
import type { TaskViewKey } from './task-views.js'
import { SessionDigest } from './work-sessions.js'

/**
 * Work done outside Yoda (docs/design/code-agent-handoff.md §14): a task marked **ทำนอก Yoda** is a person's task that
 * they do by hand or with any AI tool, then hand back. The code case (**ทำในโค้ดเอเจนต์**, §1-§11) takes the task to
 * the developer's own code agent with `yoda-runner take` and a task-scoped handoff token.
 */

/**
 * 1.117.15: what a person's own unsent draft of a task still holds (files, an AI's waiting result) when they hand the
 * task in from somewhere other than its page. It comes with 409 `draft_changed`, to that person only; sending the ids
 * back as `dropDraft` says they saw them and the hand-off may delete them.
 */
export type WaitingDraft = { taskId: string; files: { id: string; fileName: string }[]; proposalId: string | null; /** 1.125.1: text typed on the task page that a workspace's hand-off would delete (an id of exactly that text). */ typedId?: string | null }
export const DropDraft = z.array(z.string().uuid()).max(200).default([])

/** `code_agent`: a code task taken to a code agent (worktrees, token); `outside`: any other task (§14). */
export const OutsideMode = z.enum(['outside', 'code_agent'])
export type OutsideMode = z.infer<typeof OutsideMode>

export const OutsideSource = z.enum(['person', 'ai_suggested', 'rounds_limit'])
export type OutsideSource = z.infer<typeof OutsideSource>

/** One template task's mark on a work item (`work_items.outside_tasks[templateTaskKey]`), D13. */
export const OutsideMark = z.object({
  mode: OutsideMode,
  by: z.string().uuid(),
  at: z.string(),
  reason: z.string().max(500).nullable(),
  source: OutsideSource,
  /** The person who does it; null while it waits for a taker (รอรับไปทำ). */
  assigneeId: z.string().uuid().nullable(),
})
export type OutsideMark = z.infer<typeof OutsideMark>
export type OutsideTasks = Record<string, OutsideMark>

/** A planner or the assignee marks a task (PUT /tasks/:id/outside). */
export const OutsideMarkInput = z.object({
  mode: OutsideMode,
  reason: z.string().trim().max(500).optional(),
  /** Who does it; default: the task's assignee, else the caller when they are a member who may take it. */
  assigneeId: z.string().uuid().optional(),
  /**
   * Take the marked task as the caller (the task page's รับงานนี้), for a planner as well as a member whose role is the
   * task's (canTake): the mark stays as it is and its assignee becomes the caller. Never a decision or OWNER task, and
   * never a task already assigned to someone else. False or absent marks/re-marks as before.
   */
  take: z.boolean().optional(),
})
export type OutsideMarkInput = z.infer<typeof OutsideMarkInput>

/** The agents a developer may name (D5). Stated by the developer; shown on the task page. */
export const AGENT_KINDS = ['claude-code', 'codex', 'opencode', 'cursor', 'orca', 'other'] as const
export const AgentKind = z.enum(AGENT_KINDS)
export type AgentKind = z.infer<typeof AgentKind>

export const HandoffKind = z.enum(['code', 'form', 'files', 'decision', 'text'])
export type HandoffKind = z.infer<typeof HandoffKind>

export const HandoffState = z.enum(['issued', 'open', 'handed_back', 'released', 'revoked', 'expired'])
export type HandoffState = z.infer<typeof HandoffState>
/** The states that hold the task (one per task). */
export const LIVE_HANDOFF_STATES = ['issued', 'open'] as const satisfies readonly HandoffState[]

export const HANDOFF_TOKEN_PREFIX = 'yoda_ht_'
/** `yoda_ht_` followed by 32 random bytes in base64url (43 characters). */
export const HANDOFF_TOKEN_RE = /^yoda_ht_[A-Za-z0-9_-]{43}$/
/** The one-time code: 8 characters of Crockford-like base32 (no 0/O, 1/I/L), shown as `XXXX-XXXX`. */
export const HANDOFF_CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'
export const HANDOFF_CODE_RE = /^[2-9A-HJKMNP-Z]{4}-?[2-9A-HJKMNP-Z]{4}$/
export function normalizeHandoffCode(code: string): string {
  return code.trim().toUpperCase().replace(/[\s-]/g, '')
}

/** D7: the code lives 15 minutes; the token 8 hours idle (renewed by use) and 7 days at most. */
export const HANDOFF_CODE_MINUTES = 15
export const HANDOFF_IDLE_HOURS = 8
export const HANDOFF_ABSOLUTE_DAYS = 7

export const HandoffIssueInput = z.object({ agentKind: AgentKind })
export type HandoffIssueInput = z.infer<typeof HandoffIssueInput>

/** The portal's answer to issuing a handoff: the code is shown once. */
export type HandoffIssued = {
  handoffId: string
  code: string
  codeExpiresAt: string
  command: string
}

export const HandoffRedeemInput = z.object({ code: z.string().trim().min(8).max(12) })

/** What the task page shows about a handoff. Never the token or the code. */
export type HandoffView = {
  id: string
  kind: HandoffKind
  state: HandoffState
  personId: string
  personName: string
  agentKind: AgentKind | null
  createdAt: string
  startedAt: string | null
  lastSeenAt: string | null
  idleExpiresAt: string | null
  absoluteExpiresAt: string | null
  codeExpiresAt: string | null
  handedBackAt: string | null
  revokeReason: string | null
  summary: string | null
}

// ---------------------------------------------------------------------------------------------------------------
// The expected result (§14.2): derived from the template task.

export type ExpectedOutput =
  | { kind: 'repos'; repos: { repoId: string; path: string; planned: boolean }[] }
  | { kind: 'form'; view: TaskViewKey }
  | { kind: 'files'; files: { name: string; format: string }[] }
  | { kind: 'decision' }
  | { kind: 'text' }

export type ExpectedResult = {
  schema: 'yoda-expected/1'
  kind: HandoffKind
  outputs: ExpectedOutput[]
  /** What Yoda checks at hand-back, in words (Thai first, English after). */
  checks: { th: string; en: string }[]
  /** The step's done-when, when the template has one. */
  doneWhen: string | null
  /** People's text in this language; code and identifiers as they are. */
  language: { team: string; work: string }
}

/** The parts of a template task the contract reads (a structural subset of `TemplateTask`). */
export type ContractTask = {
  type: 'ai' | 'human' | 'review' | 'approval'
  capability?: string | null
  /** The resolved view (the template's, else `inferTaskView`'s). */
  view?: TaskViewKey
  /** A library file template's key the result fills (`fileTemplate`). */
  fileTemplate?: string | null
  /** Done-when items (`checklist`), in Thai. */
  checklist?: { th: string; en: string }[] | null
}

/** Default languages until the language settings (#166) are in: the team reads Thai, the AI works in English. */
export const DEFAULT_OUTSIDE_LANGUAGE = { team: 'th', work: 'en' } as const

/**
 * The expected result of a task (D14): what it must produce, derived from its template task. A code change: every
 * planned repository's branch and merge request or `YODA-NO-CHANGE`. A task view with a form: the view's fields.
 * Step file templates: the named files. Reviews and approvals: a decision (D16: submitted by a person in Yoda).
 */
export function expectedResultFor(
  t: ContractTask,
  o: { repos?: { repoId: string; path: string; planned: boolean }[]; language?: { team: string; work: string } } = {},
): ExpectedResult {
  const outputs: ExpectedOutput[] = []
  const checks: ExpectedResult['checks'] = []
  let kind: HandoffKind
  if (t.capability === 'code-change') {
    kind = 'code'
    outputs.push({ kind: 'repos', repos: o.repos ?? [] })
    checks.push(
      { th: 'ทุก repository ที่อยู่ในแผนมี branch ที่ push แล้ว หรือระบุว่าไม่ต้องแก้พร้อมเหตุผล', en: 'Every planned repository has a pushed branch, or says it needs no change and why' },
      { th: 'branch ที่ส่งคืนอยู่บน code host ที่ commit ที่ระบุ', en: 'Each branch is on the code host at the commit given' },
      { th: 'มีสรุปงาน: แก้อะไร ทำไม ทดสอบอย่างไร เหลืออะไร', en: 'A summary: what changed, why, how it was tested, what is left' },
    )
  } else if (t.type === 'review' || t.type === 'approval') {
    kind = 'decision'
    outputs.push({ kind: 'decision' })
    checks.push({ th: 'ผู้รับผิดชอบเป็นคนกดตัดสินใน Yoda เอง', en: 'The person submits the decision in Yoda' })
  } else if (t.view && t.view !== 'text') {
    kind = 'form'
    outputs.push({ kind: 'form', view: t.view })
    checks.push({ th: 'ข้อมูลตรงตามแบบฟอร์มของงานนี้ และส่วนที่จำเป็นไม่ว่าง', en: "The data fits this task's form, and its required parts are filled" })
  } else {
    kind = 'text'
    outputs.push({ kind: 'text' })
    checks.push({ th: 'มีผลงานเป็นข้อความ', en: 'The result has text' })
  }
  if (t.fileTemplate) {
    if (kind === 'text') kind = 'files'
    outputs.push({ kind: 'files', files: [{ name: t.fileTemplate, format: 'template' }] })
    checks.push({ th: 'มีไฟล์ที่กรอกตามแม่แบบ', en: 'The filled copy of the file template is there' })
  }
  const doneWhen = (t.checklist ?? []).map((c) => `- ${c.th}${c.en && c.en !== c.th ? ` / ${c.en}` : ''}`).join('\n')
  return { schema: 'yoda-expected/1', kind, outputs, checks, doneWhen: doneWhen || null, language: o.language ?? { ...DEFAULT_OUTSIDE_LANGUAGE } }
}

// ---------------------------------------------------------------------------------------------------------------
// The CLI's calls (`/handoff/*`, handoff token).

export type HandoffRepo = {
  repoId: string
  path: string
  webUrl: string
  /** Where the developer's clone fetches from (https). */
  cloneUrl: string | null
  defaultBranch: string | null
  /** The branch to start from: the stream or stacked phase's base, else the default branch. */
  baseBranch: string | null
  planned: boolean
  role: string | null
  scopeReason: string | null
  devProfile: Record<string, unknown> | null
  /**
   * Dev profile commands left out of `devProfile` because the stored value needs a fix (security re-reviews F1, G1):
   * named at hand-back and on the task, so a shorter list of checks is never read as a passing one. Absent from an
   * older core.
   */
  devProfileLeftOut?: string[]
  /** The worktree's folder in the work folder (the path's last part, made unique). */
  folder: string
}

/** A file of the work folder the bundle writes (paths relative to the folder; never absolute, never `..`). */
export type HandoffFile = { path: string; content: string }

export type HandoffBundle = {
  handoffId: string
  taskId: string
  workItemId: string
  workItemKey: string
  title: string
  kind: HandoffKind
  branch: string
  repos: HandoffRepo[]
  files: HandoffFile[]
  /** The first prompt for the agent. */
  prompt: string
  expected: ExpectedResult
  portalUrl: string
  mcpUrl: string
  idleExpiresAt: string
  absoluteExpiresAt: string
}

export type HandoffRedeemed = { token: string; handoffId: string; idleExpiresAt: string; absoluteExpiresAt: string }

const Sha = z.string().regex(/^[0-9a-f]{40}$/i)
const Branch = z.string().min(1).max(200)

export const HandBackRepo = z.union([
  z.object({ repoId: z.string().uuid(), branch: Branch, headSha: Sha }).strict(),
  z.object({ repoId: z.string().uuid(), noChange: z.string().trim().min(3).max(1000) }).strict(),
])
export type HandBackRepo = z.infer<typeof HandBackRepo>

export const HandBackCheck = z.object({
  repoId: z.string().uuid().optional(),
  name: z.string().min(1).max(40),
  command: z.string().max(500),
  exitCode: z.number().int().nullable(),
  /** The last lines of the output, already cut by the CLI (cut again by core). */
  output: z.string().max(8000).default(''),
  sandboxed: z.boolean().default(false),
})
export type HandBackCheck = z.infer<typeof HandBackCheck>

/** What the session decided, tried and left open: the next round (a runner's or a person's) starts from it. */
export const HandBackDigest = SessionDigest
export type HandBackDigest = SessionDigest

export const HandBackInput = z.object({
  repos: z.array(HandBackRepo).min(1).max(20),
  summary: z.string().trim().min(10).max(20000),
  checks: z.array(HandBackCheck).max(40).default([]),
  digest: HandBackDigest.optional(),
  /** The developer saw failing checks and hands back anyway. */
  confirmFailing: z.boolean().default(false),
})
export type HandBackInput = z.infer<typeof HandBackInput>

export type HandBackResult = {
  outcome: 'submitted' | 'repos_pending'
  mergeRequests: { repoId: string; path: string; url: string; mrIid: number }[]
  /** The planned repositories (paths) that still have neither a merge request nor "no change". */
  pending?: string[]
}

/** 1.117.11: a temporary hand-back link (return URL + bearer token) for an AI assistant, one task and person. */
export const OUTSIDE_LINK_TOKEN_PREFIX = 'yoda_ob_'
/** `yoda_ob_` followed by 32 random bytes in base64url (43 characters). */
export const OUTSIDE_LINK_TOKEN_RE = /^yoda_ob_[A-Za-z0-9_-]{43}$/
/** The link lives 24 hours from creation; regenerate to get a new one. */
export const OUTSIDE_LINK_TTL_HOURS = 24
/** At most this many files a link may upload (and draft results may hold). */
export const OUTSIDE_LINK_MAX_FILES = 20
/** At most this many bytes a link may upload in total. */
export const OUTSIDE_LINK_MAX_TOTAL_BYTES = 100 * 1024 * 1024

export const OutsideLinkState = z.enum(['active', 'revoked', 'expired'])
export type OutsideLinkState = z.infer<typeof OutsideLinkState>

/** What the task page may show about a hand-back link: never the token or its hash. */
export type OutsideLinkView = {
  id: string
  state: OutsideLinkState
  createdAt: string
  expiresAt: string
  revokedAt: string | null
  revokedReason: string | null
  /** When a result was last posted through the link; the person still reviews and submits in Yoda. */
  resultPostedAt: string | null
  fileCount: number
  maxFiles: number
}

/** POST /tasks/:id/outside/link: the token and URL are shown once (only their hash is stored). */
export type OutsideLinkIssued = {
  link: OutsideLinkView
  token: string
  /** The address without the token, which goes in `Authorization: Bearer`. */
  url: string
  /** The same address with the token in it, for a tool that cannot send headers (proxies may log it). */
  tokenUrl: string
  /** Copyable instruction for the AI assistant: what to POST, limits, expiry, and what it cannot do. */
  instruction: string
}

/** GET /outside/handback/:token: status without task data. */
export type OutsideLinkStatus = {
  active: true
  expiresAt: string
  resultPostedAt: string | null
  fileCount: number
  maxFiles: number
  maxFileBytes: number
  maxTotalBytes: number
  allowedTypes: string[]
}

/** The task page's outside-work panel (GET /tasks/:id/outside). */
/**
 * 1.128.1: sending a task a person holds to a runner, in any round. `do`: the runner does the task (its workflow gives it
 * to the AI); `draft`: Yoda's own AI drafts it; `review`: a runner reads the merge request for the person's code review
 * (their AI draft), and the person still decides.
 */
export const RUNNER_OFFER_BLOCKS = [
  'no_ai',
  'project_archived',
  // Who may start it: the assignee or a planner; only a planner once the runners gave up or the assignment waits for one.
  'not_yours',
  'attempts',
  'needs_pm',
  'phase_taken_over',
  'no_repo',
  'no_agent_runner',
  // A review of code.
  'needs_assignee',
  'withheld',
  'no_mr',
  'review_limit',
  'minutes_budget',
  'no_runner_online',
  'runner_old',
  'runner_repo',
] as const
export type RunnerOfferBlock = (typeof RUNNER_OFFER_BLOCKS)[number]
export type RunnerOffer = {
  kind: 'do' | 'draft' | 'review'
  /** The task's round (its attempt), and how the round before it was done. */
  round: number
  last: 'runner' | 'outside' | 'person' | null
  can: boolean
  /** Why it cannot be sent now, by the viewer or by anyone. */
  blocked: RunnerOfferBlock | null
  /** What a runner would wait for once it is sent (the runner queue's reasons); empty when nothing is in the way. */
  waits: WaitReason[]
  /** `review`: a runner (or the AI) is on it now. */
  running: boolean
}

export const ToRunnerInput = z.object({
  /** What the caller agreed to lose from their own draft (409 `draft_changed` lists it). */
  drop: z.array(z.string().uuid()).max(100).optional(),
})
export type ToRunnerInput = z.infer<typeof ToRunnerInput>

export type OutsideView = {
  taskId: string
  templateTaskKey: string
  mark: (OutsideMark & { byName: string | null; assigneeName: string | null }) | null
  expected: ExpectedResult
  /** Why it cannot be done outside, if it cannot (`no_ai`, `sensitive`, `decision`, `not_active`). */
  blocked: string | null
  /** 1.117.11: a "do not send to AI" project; its brief is for a person only and no hand-back link is offered. */
  noAi: boolean
  canMark: boolean
  canTake: boolean
  canIssue: boolean
  /** 1.86: the brief for working outside (a task marked `outside`; its assignee or a planner). */
  canBrief: boolean
  /** 1.86: วางผลงาน, paste a result into the draft (the assignee of a task marked `outside`). */
  canPaste: boolean
  /** 1.117.11: create/regenerate a temporary hand-back link (the assignee, non-code, not no-AI, not archived). */
  canLink: boolean
  /** 1.117.11: the latest hand-back link's status (no token). */
  link: OutsideLinkView | null
  /** 1.117.11: may end the active link (the assignee, a planner or an admin). */
  canRevokeLink: boolean
  /** 1.117.11: a result the AI posted, waiting for the caller to use or dismiss it (the assignee only). */
  proposal: OutsideProposal | null
  /** 1.117.11: the caller's draft from before a result replaced it can be brought back. */
  canRestore: boolean
  /** 1.117.11: files already added to the caller's draft for this task. */
  draftFiles: Attachment[]
  handoff: HandoffView | null
  /** 1.128.1: sending this task to a runner; null when it does not apply (a person's own task, or a runner has it). */
  runner: RunnerOffer | null
}

// ---------------------------------------------------------------------------------------------------------------
// The handoff's MCP tools (§9.3): bound to the handoff, so no run id.

export const HandoffProgressInput = z.object({ note: z.string().min(1).max(4000) })
export const HandoffAskInput = z.object({ question: z.string().min(1).max(500), details: z.string().max(4000), options: z.array(AskOption).max(5).optional() })
export const HandoffSearchInput = z.object({ query: z.string().min(1).max(500), limit: z.number().int().min(1).max(20).optional() })
/** Facts and documents only; shared memory waits for the baseline's memory gate (#164). */
export const HandoffKnowledgeInput = z.object({
  type: z.enum(['fact', 'document']),
  title: z.string().min(1).max(200),
  body: z.string().min(1).max(20000),
})
export const HandoffDraftInput = z.object({ summary: z.string().trim().min(10).max(20000), digest: HandBackDigest.optional() })
export type HandoffDraftInput = z.infer<typeof HandoffDraftInput>
/** At most this many knowledge drafts per handoff. */
export const HANDOFF_KNOWLEDGE_MAX = 10
/** At most this many progress notes and questions to the team per handoff (security review L5). */
export const HANDOFF_PROGRESS_MAX = 50
export const HANDOFF_QUESTIONS_MAX = 10

/** How a left-out dev profile command is said at hand-back and on the task (security re-review 4, G1). */
export function skippedCheckLine(command: string, path?: string): string {
  return `${command} was skipped${path ? ` (${path})` : ''}: the stored command needs a fix on the project's dev profile page`
}
