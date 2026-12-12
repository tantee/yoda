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

/**
 * 1.79.0: is a repository's part of the work ready for the repositories that wait for it (docs/design/
 * repo-order-and-mr-watch.md)? `ready`: its merge request is open, not a draft, without conflicts and its pipeline
 * passed (or it has no pipeline once the grace period passed); `merged`; otherwise why not.
 */
export const RepoReadiness = z.enum([
  'ready',
  'merged',
  /** No open or merged merge request yet. */
  'no_mr',
  /** A draft (the runner's checks failed). */
  'draft',
  /** It conflicts with its target branch. */
  'conflict',
  /** Its pipeline failed or was cancelled. */
  'pipeline_failed',
  /** Its pipeline is pending or running. */
  'pipeline_running',
  /** No pipeline reported yet (Yoda waits a few minutes for one to start). */
  'pipeline_waiting',
  /**
   * 1.79.2: Yoda does not know the pipeline of the merge request's current head yet (never read, or a new push): it
   * reads it from the host. Never ready until it knows.
   */
  'pipeline_checking',
])
export type RepoReadiness = z.infer<typeof RepoReadiness>

/** Readiness that lets the repositories after it start. */
export const repoReadyFor = (r: RepoReadiness): boolean => r === 'ready' || r === 'merged'

/** What a waiting repository waits for: an earlier repository that is not ready yet. */
export const RepoWaitOn = z.object({
  repoId: uuid,
  path: z.string(),
  readiness: RepoReadiness,
  mrUrl: z.string().nullable(),
  /** The merge request and head commit the readiness is about (what a PM's "go on" is given for). */
  mrId: uuid.nullable().default(null),
  headSha: z.string().nullable().default(null),
  /**
   * 1.79.1: every open merge request of the repository (the item's and its phases') with its head, as the PM sees them:
   * a "go on" sends them back, and holds only for exactly these.
   */
  open: z.array(z.object({ mrId: uuid, headSha: z.string().nullable() })).default([]),
})
export type RepoWaitOn = z.infer<typeof RepoWaitOn>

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
  /**
   * 1.79.0: the planned repositories it waits for before its work starts (ids). Null: the ones before it in the order
   * (the default); empty: none (it may run in parallel).
   */
  after: z.array(uuid).nullable().default(null),
  /** 1.79.0: its readiness for the repositories after it (planned repositories only, else null). */
  readiness: RepoReadiness.nullable().default(null),
  /** 1.79.0: a PM let the work after it go on although it is not ready. */
  proceeded: z.object({ by: z.string().nullable(), at: z.string(), reason: z.string(), expired: z.boolean().default(false) }).nullable().default(null),
  /** The phases that work it (a phased item), by number and title. */
  phases: z.array(z.object({ number: z.number().int(), title: z.string(), state: z.string() })),
  mrs: z.array(
    z.object({
      id: uuid,
      mrIid: z.number().int(),
      url: z.string(),
      state: MergeRequestState,
      pipeline: PipelineStatus,
      /**
       * 1.79.2: `pipeline` was read for the merge request's current head. False: Yoda is checking it with the host (the
       * order of work across repositories never treats it as ready meanwhile).
       */
      pipelineKnown: z.boolean().default(true),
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
  /**
   * 1.79.0: the next repository's work waits for earlier ones that are not ready (runners are not offered it until they
   * are, or a PM lets it go on). Null when nothing waits.
   */
  waiting: z.object({ repoId: uuid, path: z.string(), on: z.array(RepoWaitOn) }).nullable().default(null),
  /** 1.79.0: may this person let waiting work go on (PM, stream lead or admin)? */
  canProceed: z.boolean().default(false),
  /**
   * 1.79.0: merge requests whose automatic fixes ran out (the coordinator asks a person). Per merge request: the
   * attempts made and the limit.
   */
  fixesExhausted: z.array(z.object({ mrId: uuid, path: z.string(), mrIid: z.number().int(), attempts: z.number().int() })).default([]),
})
export type WorkItemReposView = z.infer<typeof WorkItemReposView>

/** PUT /work-items/:id/repos/:repoId/scope: a person decides; `no_change` needs the reason. */
export const RepoScopeInput = z
  .object({
    scope: RepoScope.nullable(),
    reason: z.string().trim().max(2000).default(''),
    /** 1.79.0: the planned repositories it waits for (null: the ones before it; []: none). Left out: unchanged. */
    after: z.array(uuid).max(50).nullable().optional(),
  })
  .refine((v) => v.scope !== 'no_change' || v.reason.length >= 3, { message: 'a reason is required for no change', path: ['reason'] })
export type RepoScopeInput = z.infer<typeof RepoScopeInput>

/** POST /work-items/:id/repos/:repoId/proceed (1.79.0): a PM lets the work after this repository go on; why. */
/**
 * The merge request and head commit the PM saw (null: none), and (1.79.1) every open merge request of the repository
 * with the head the PM saw (`open`, the waiting entry's). When the repository's open merge requests or their heads are
 * different now, the request is refused (409 `repo_changed`), so a "go on" is never given for a state the PM did not see.
 */
export const RepoProceedInput = z.object({
  reason: z.string().trim().min(3).max(500),
  mrId: uuid.nullable(),
  headSha: z.string().max(100).nullable(),
  open: z.array(z.object({ mrId: uuid, headSha: z.string().max(100).nullable() })).max(100),
})
export type RepoProceedInput = z.infer<typeof RepoProceedInput>

/**
 * 1.79.0 (Orca's "fix attempt k of 2"): how many times Yoda sends one merge request's failed pipeline back to the AI
 * by itself before it asks a person. Counted per merge request over its life, besides the daily limit per item.
 */
export const AUTO_FIX_PER_MR = 2

/**
 * 1.79.0: how long an open merge request without any pipeline waits before it counts as ready. 1.79.2: "without any
 * pipeline" means the host said so for its current head twice, this far apart (a webhook that never came is not "none").
 */
export const PIPELINE_GRACE_MS = 10 * 60 * 1000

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
