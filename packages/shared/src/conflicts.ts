import { z } from 'zod'
import { RunTests } from './run-tests.js'

/**
 * Large projects phase D, §4.6 with the owner's D5 change: assisted conflict resolution. When branch health or the
 * release view finds a conflict, a person asks a runner agent (`resolve-conflicts`) to resolve it: the runner merges
 * the target into a copy of the item branch (`yoda/<id8>-resolve-<n>`), the agent resolves the conflicted files, the
 * runner runs the repository's checks in its sandbox and pushes, and core opens a resolution merge request into the
 * item branch. Yoda shows the resolution diff; a person confirms it (bound to the commits shown, for a limited time),
 * edits it (pushes to the resolve branch, then the checks run again), rejects it, or resolves it by hand on the host.
 * Only a confirmation makes Yoda merge the resolution into the item branch, through the host's sha-pinned merge.
 */

const uuid = z.string().uuid()

/** A resolve branch: the item branch's `yoda/<id8>` prefix, `-resolve-` and the attempt number. */
export const RESOLVE_BRANCH = /^yoda\/[0-9a-f]{8}-resolve-[0-9]{1,3}$/

export const resolveBranchName = (workItemId: string, n: number) => `yoda/${workItemId.replace(/-/g, '').slice(0, 8).toLowerCase()}-resolve-${n}`

/** How long a confirmed resolution stays good before Yoda applies it (re-confirm after, or after any push). */
export const RESOLUTION_CONFIRMATION_MINUTES = 60

/**
 * - `requested`: the runner task is queued or running;
 * - `checking`: the checks run again on the resolve branch (after a person's edit);
 * - `proposed`: the resolution is pushed, its checks passed at its head and the agent is confident: a person may confirm;
 * - `needs_attention`: pushed, but the checks failed (or did not run) at its head, or the agent is not confident:
 *   confirm stays off until a person edits the branch and the checks pass, or resolves it by hand;
 * - `applying`: confirmed; Yoda is merging it into the item branch;
 * - `applied`: merged into the item branch;
 * - `rejected`, `manual` (resolved by hand on the host), `failed` (the run or the merge failed), `superseded` (a
 *   newer resolution of the same merge request).
 */
export const ResolutionState = z.enum(['requested', 'checking', 'proposed', 'needs_attention', 'applying', 'applied', 'rejected', 'manual', 'failed', 'superseded'])
export type ResolutionState = z.infer<typeof ResolutionState>

export const LIVE_RESOLUTION_STATES: readonly ResolutionState[] = ['requested', 'checking', 'proposed', 'needs_attention', 'applying']

export const ResolutionDeltaReport = z.object({
  files: z.array(z.string().max(500)).max(500),
  diff: z.string().max(100_000),
  /** The diff or the file list was cut: a person cannot confirm what they cannot see. */
  truncated: z.boolean(),
})
export type ResolutionDeltaReport = z.infer<typeof ResolutionDeltaReport>

/** What the runner reports with a resolve run (runner 1.46+): the commits, the files, the checks at the head. */
export const ResolutionReport = z.object({
  /** The commit the runner pushed (the resolve branch head the checks ran on). */
  headSha: z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/),
  /** The item branch commit it started from, and the target commit it merged in (null on a checks-only run). */
  itemSha: z.string().max(64).nullable(),
  targetSha: z.string().max(64).nullable(),
  /** Files git reported as conflicted (the agent resolved each). */
  conflicted: z.array(z.string().max(500)).max(500).default([]),
  /** Per file, how it was resolved ("kept both: …", "took main's version because …"). */
  notes: z.array(z.object({ path: z.string().max(500), note: z.string().max(2000) })).max(200).default([]),
  /** The repository's checks in the runner's sandbox at `headSha`. */
  checks: RunTests,
  /** Where the checks ran: a throwaway container, this machine (an admin allowed it), or not at all. */
  sandbox: z.enum(['container', 'host', 'off']),
  /** A checks-only run after a person's edit (no merge, no agent). */
  checksOnly: z.boolean().default(false),
  /**
   * The resolution delta: what `headSha` changes against git's own merge of `itemSha` and `targetSha` (conflict
   * markers included). Null when the runner could not compute it. Only a delta limited to the conflicted files lets
   * the item's earlier code review count after the resolution is applied.
   */
  delta: ResolutionDeltaReport.nullable().default(null),
})
export type ResolutionReport = z.infer<typeof ResolutionReport>

/** One file of the resolution diff (from the host's compare of the item branch and the resolve branch). */
export const ResolutionFile = z.object({
  path: z.string(),
  oldPath: z.string().nullable(),
  status: z.enum(['added', 'modified', 'deleted', 'renamed']),
  /** The unified diff, cut at a size the page can show (`truncated`). */
  diff: z.string(),
  truncated: z.boolean(),
  conflicted: z.boolean(),
  note: z.string().nullable(),
})
export type ResolutionFile = z.infer<typeof ResolutionFile>

export const ConflictResolution = z.object({
  id: uuid,
  projectId: uuid,
  workItemId: uuid,
  workItemTitle: z.string(),
  mergeRequestId: uuid,
  mrIid: z.number().int(),
  mrUrl: z.string(),
  repoId: uuid,
  repoPath: z.string(),
  itemBranch: z.string(),
  targetBranch: z.string(),
  branch: z.string(),
  attempt: z.number().int(),
  state: ResolutionState,
  /** The agent task (its run, report and session). */
  agentTaskId: uuid.nullable(),
  /** The resolution merge request into the item branch. */
  resolutionMr: z.object({ iid: z.number().int(), url: z.string() }).nullable(),
  /** The resolve branch head Yoda knows, the item branch commit it started from, and the target commit merged in. */
  headSha: z.string().nullable(),
  itemSha: z.string().nullable(),
  targetSha: z.string().nullable(),
  confidence: z.enum(['high', 'medium', 'low']).nullable(),
  summary: z.string().nullable(),
  conflicted: z.array(z.string()),
  /** The checks at their commit; `current` when that commit is the resolve branch head now. */
  checks: z
    .object({ sha: z.string(), status: z.enum(['passing', 'failing', 'not_run']), sandbox: z.enum(['container', 'host', 'off']), current: z.boolean(), items: RunTests.shape.checks })
    .nullable(),
  /** Why confirm is off (`checks_failed`, `checks_stale`, `checks_not_run`, `low_confidence`, `not_independent`, `diff_incomplete`, `editor_unknown`, …), or null. */
  confirmBlocked: z.string().nullable(),
  confirmation: z.object({ by: z.string(), byName: z.string(), at: z.string(), expiresAt: z.string() }).nullable(),
  reason: z.string().nullable(),
  requestedByName: z.string().nullable(),
  /** People who pushed edits to the resolve branch (they do not confirm it). */
  editorNames: z.array(z.string()).default([]),
  /** `delta`: the files are the resolution delta (against git's own merge); `compare`: the item commit → the head. */
  diffSource: z.enum(['delta', 'compare']).default('compare'),
  /**
   * Whether the resolution changes anything beyond the conflicted files. `known` false: Yoda could not tell. Only a
   * known, empty `outside` lets the item's earlier code review count after it is applied; else it needs a new review.
   */
  scope: z.object({ known: z.boolean(), outside: z.array(z.string()) }).default({ known: false, outside: [] }),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** What the viewer may do: confirm, reject, mark manual, run the checks again. */
  can: z.object({ confirm: z.boolean(), reject: z.boolean(), manual: z.boolean(), recheck: z.boolean() }),
  audit: z.array(z.object({ id: uuid, type: z.string(), at: z.string(), actorName: z.string().nullable(), reason: z.string().nullable() })),
})
export type ConflictResolution = z.infer<typeof ConflictResolution>

export const ConflictResolutionView = z.object({ resolution: ConflictResolution, files: z.array(ResolutionFile), filesError: z.string().nullable() })
export type ConflictResolutionView = z.infer<typeof ConflictResolutionView>

/** A person confirms the resolution diff they saw: the resolve branch head and the item branch head on the page. */
export const ResolutionConfirmInput = z
  .object({
    headSha: z.string().regex(/^[0-9a-f]{7,64}$/i),
    itemSha: z.string().regex(/^[0-9a-f]{7,64}$/i),
  })
  .strict()
export type ResolutionConfirmInput = z.infer<typeof ResolutionConfirmInput>

export const ResolutionReasonInput = z.object({ reason: z.string().trim().min(1).max(1000) }).strict()
export type ResolutionReasonInput = z.infer<typeof ResolutionReasonInput>
