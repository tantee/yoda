import { z } from 'zod'

/**
 * 1.94.0: the BA asks the requester from the requirements workspace (docs/design/requirements-workspace.md, "The BA
 * step as one workspace"). An ask is the open questions sent to the requester; the requester answers them on a page
 * that shows only those questions and the elements they block (never the rest of the workspace), and the answers come
 * into the model as one version. It replaces the separate "answer the questions" task of older workflow versions.
 */

/** Questions one ask may carry. */
export const WORKSPACE_ASK_QUESTIONS_MAX = 30
/** Elements a question shows the requester (what it blocks). */
export const WORKSPACE_ASK_BLOCKS_MAX = 8
/** Asks a workspace may send a day (each one notifies the requester). */
export const WORKSPACE_ASKS_PER_DAY = 10
/** Characters of one line of an element the requester reads (longer lines end in "…"). */
export const WORKSPACE_ASK_LINE_MAX = 500
/** Characters of one element the requester reads (title and lines; security re-review of PR #182, N2). */
export const WORKSPACE_ASK_ELEMENT_MAX = 4000
/** Bytes of an ask's stored snapshot (JSON); a send above it is refused with `ask_too_large`. */
export const WORKSPACE_ASK_SNAPSHOT_MAX_BYTES = 256 * 1024

export const WorkspaceAskState = z.enum(['open', 'answered', 'closed'])
export type WorkspaceAskState = z.infer<typeof WorkspaceAskState>

/** The workspace's view of its newest ask (the BA's page). */
export const WorkspaceAskSummary = z.object({
  id: z.string().uuid(),
  state: WorkspaceAskState,
  questionIds: z.array(z.string()),
  sentAt: z.string(),
  answeredAt: z.string().nullable(),
  /** The version the answers made (null: none yet, or nothing changed). */
  answeredN: z.number().int().nullable(),
})
export type WorkspaceAskSummary = z.infer<typeof WorkspaceAskSummary>

/**
 * `POST /workspaces/:id/asks`: send these open questions to the requester. Named one by one: the BA ticks each after
 * reading it as the requester will (the preview), never "all" (security review of PR #182, M2).
 */
export const WorkspaceAskInput = z.object({
  questionIds: z.array(z.string().max(24)).min(1).max(WORKSPACE_ASK_QUESTIONS_MAX),
  /**
   * The head version the BA read the preview at (`WorkspaceAskPreview.headN`). A send after the head moved is refused
   * with 409 `head_moved`, so the requester never gets text the BA did not read (security re-review of PR #182, N1).
   */
  baseN: z.number().int().min(0),
  /** A line from the BA shown above the questions. */
  note: z.string().trim().max(1000).optional(),
})
export type WorkspaceAskInput = z.infer<typeof WorkspaceAskInput>

/** An element a question blocks, in plain words (the team language). */
export const AskElement = z.object({
  id: z.string(),
  kind: z.string(),
  title: z.string(),
  lines: z.array(z.string()),
})
export type AskElement = z.infer<typeof AskElement>

/** A question as the requester will read it: its text and the elements it blocks, in plain words. */
export const AskPreviewQuestion = z.object({ id: z.string(), question: z.string(), blocks: z.array(AskElement) })
export type AskPreviewQuestion = z.infer<typeof AskPreviewQuestion>

/**
 * `GET /workspaces/:id/asks/preview`: the open questions for the requester not yet waiting in an open ask (at most
 * `WORKSPACE_ASK_QUESTIONS_MAX`), exactly as the answer page would show them, and the head version they were read at.
 */
export const WorkspaceAskPreview = z.object({ headN: z.number().int(), questions: z.array(AskPreviewQuestion) })
export type WorkspaceAskPreview = z.infer<typeof WorkspaceAskPreview>

export const RequesterAskQuestion = z.object({
  id: z.string(),
  question: z.string(),
  blocks: z.array(AskElement),
  /** The answer given (after the ask was answered). */
  answer: z.string().nullable(),
  teamDecides: z.boolean(),
})
export type RequesterAskQuestion = z.infer<typeof RequesterAskQuestion>

/** `GET /me/asks/:id`: what the requester sees, and nothing else of the workspace. */
export const RequesterAsk = z.object({
  id: z.string().uuid(),
  state: WorkspaceAskState,
  workItemId: z.string().uuid(),
  workItemTitle: z.string(),
  projectName: z.string(),
  askedBy: z.string().nullable(),
  note: z.string().nullable(),
  sentAt: z.string(),
  answeredAt: z.string().nullable(),
  questions: z.array(RequesterAskQuestion),
})
export type RequesterAsk = z.infer<typeof RequesterAsk>

/** `GET /me/asks`: the requester's open asks (the list on "Things I need to answer"). */
export const RequesterAskListItem = z.object({
  id: z.string().uuid(),
  workItemId: z.string().uuid(),
  workItemTitle: z.string(),
  projectName: z.string(),
  askedBy: z.string().nullable(),
  count: z.number().int(),
  sentAt: z.string(),
})
export type RequesterAskListItem = z.infer<typeof RequesterAskListItem>

/** `POST /me/asks/:id/answers`: the requester's answers, sent once (a blank answer leaves its question open). */
export const RequesterAskAnswerInput = z.object({
  answers: z
    .array(
      z.object({
        id: z.string().max(24),
        answer: z.string().trim().max(2000).default(''),
        teamDecides: z.boolean().default(false),
      }),
    )
    .min(1)
    .max(WORKSPACE_ASK_QUESTIONS_MAX),
})
export type RequesterAskAnswerInput = z.infer<typeof RequesterAskAnswerInput>
