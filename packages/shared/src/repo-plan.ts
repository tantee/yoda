import { z } from 'zod'
import { MergeRequestState, PipelineStatus } from './gitlab.js'

/**
 * Work across repositories (1.67.0). A work item links the project's repositories it may change; its plan says, per
 * repository, whether the change needs it (`change`) or not (`no_change`, always with the reason, shown on the task
 * page), and in what order. The planned set (`change`) is what planning decided this change needs; undecided (null)
 * repositories are not in it. A work item whose planned set has two or more repositories is never done while one of
 * them has no merge request.
 */

const uuid = z.string().uuid()

export const RepoScope = z.enum(['change', 'no_change'])
export type RepoScope = z.infer<typeof RepoScope>

/** Where a repository's part of the work stands. */
export const RepoWorkStatus = z.enum([
  /** Not in the planned set (planning has not put it in, or nobody decided yet): the work does not wait for it. */
  'undecided',
  /** Needs a change; no merge request yet. */
  'pending',
  /** Its merge request is open. */
  'in_review',
  /** Its merge request merged. */
  'merged',
  /** Needs no change (the reason is shown). */
  'no_change',
])
export type RepoWorkStatus = z.infer<typeof RepoWorkStatus>

export const WorkItemRepoView = z.object({
  repoId: uuid,
  path: z.string(),
  webUrl: z.string(),
  /** The project's words for the repository (project settings), or null. */
  role: z.string().nullable(),
  scope: RepoScope.nullable(),
  /** Why it needs no change, or what the change does there. */
  reason: z.string().nullable(),
  /** Its place in the order of work (1 first), or null. */
  order: z.number().int().nullable(),
  /** Who decided the scope: the AI, a person (name), or nobody yet. */
  decidedBy: z.object({ kind: z.enum(['ai', 'person']), name: z.string().nullable() }).nullable(),
  status: RepoWorkStatus,
  /** The phases that work it (a phased item), by number and title. */
  phases: z.array(z.object({ number: z.number().int(), title: z.string(), state: z.string() })),
  mrs: z.array(
    z.object({
      id: uuid,
      mrIid: z.number().int(),
      url: z.string(),
      state: MergeRequestState,
      pipeline: PipelineStatus,
      draft: z.boolean(),
      sourceBranch: z.string(),
      /** The phase item it belongs to, when not the item itself. */
      phaseNumber: z.number().int().nullable(),
    }),
  ),
})
export type WorkItemRepoView = z.infer<typeof WorkItemRepoView>

/** GET /work-items/:id/repos. */
export const WorkItemReposView = z.object({
  repos: z.array(WorkItemRepoView),
  /** May this person change the scope (PM, SA, DEV, stream lead or admin, while the item is active)? */
  canEdit: z.boolean(),
  /**
   * 1.70.0: may this person add a repository to the plan now? Like `canEdit`, and only while the item is at or before
   * its code step (also when it came back to it); past it the item must be sent back first (`code_step_passed`).
   */
  canAdd: z.boolean().default(false),
  /**
   * 1.70.0: nothing planned yet (two or more linked): what happens next. `before_code`: the AI decides before the code
   * runs; `code_ran`: code ran without a plan (an item from before 1.67, or planning failed): the AI decides before the
   * next code run; `past_code`: the item is past its code step; `no_ai`: the project does not send work to the AI, a
   * person plans. Null when something is planned.
   */
  unplanned: z.enum(['before_code', 'code_ran', 'past_code', 'no_ai']).nullable().default(null),
  /** Planned repositories (two or more planned) that still have no merge request. */
  pending: z.number().int(),
  /** How many repositories planning put in this change's planned set (`change`). */
  planned: z.number().int().default(0),
  /** A runner older than 1.67.0 stopped on this item: the PM must upgrade it (or a person does the rest). */
  runnerUpgrade: z.boolean().default(false),
  /**
   * The AI's decision of which repositories a change without phases needs: `deciding` (runners wait for it, up to a
   * few minutes), `timed_out` (no answer in time: the work goes on as before, on the first repository) or `failed`
   * (no decision: as before). Null once decided, or when none was asked.
   */
  decision: z
    .object({ state: z.enum(['deciding', 'timed_out', 'failed']), since: z.string().nullable(), reason: z.enum(['no_ai', 'failed', 'none', 'late']).nullable().default(null) })
    .nullable()
    .default(null),
})
export type WorkItemReposView = z.infer<typeof WorkItemReposView>

/** PUT /work-items/:id/repos/:repoId/scope: a person decides; `no_change` needs the reason. */
export const RepoScopeInput = z
  .object({ scope: RepoScope.nullable(), reason: z.string().trim().max(2000).default('') })
  .refine((v) => v.scope !== 'no_change' || v.reason.length >= 3, { message: 'a reason is required for no change', path: ['reason'] })
export type RepoScopeInput = z.infer<typeof RepoScopeInput>

/**
 * A runner's word on the repository it worked when it pushed nothing (runner 1.67+): why that repository needs no
 * change. Recorded as the repository's `no_change` reason, visible on the task page.
 */
export const NO_CHANGE_MARKER = 'YODA-NO-CHANGE:'

/** The reason after the marker on a line of the agent's summary (null when the summary has none). */
export function noChangeReason(text: string): string | null {
  for (const line of text.split('\n')) {
    const at = line.indexOf(NO_CHANGE_MARKER)
    if (at < 0) continue
    const reason = line.slice(at + NO_CHANGE_MARKER.length).trim()
    if (reason.length >= 3) return reason.slice(0, 2000)
  }
  return null
}
