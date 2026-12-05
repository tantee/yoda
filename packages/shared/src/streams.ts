import { z } from 'zod'

/**
 * Large projects phase C (docs/design/large-project-proposal.md §3, §4): streams (สายงาน) inside a project (D1) with a
 * lead (D2), branch modes (D3: trunk by default, a stream branch opt-in), branch health and "update branch" (D4), and
 * releases (รุ่น) with the release view (D6 as the owner changed it, D7: semver and changelog).
 */

const uuid = z.string().uuid()

/** Branch, tag and key words that are safe in a git ref and a URL. */
export const STREAM_KEY = /^[a-z0-9][a-z0-9-]{0,39}$/

export const StreamStatus = z.enum(['planning', 'active', 'awaiting_release', 'released', 'paused'])
export type StreamStatus = z.infer<typeof StreamStatus>

/** D3: `trunk` (default): item branches from and merge into the default branch; `stream`: into `stream/<key>`. */
export const BranchMode = z.enum(['trunk', 'stream'])
export type BranchMode = z.infer<typeof BranchMode>

export const streamBranch = (key: string) => `stream/${key}`

export const Stream = z.object({
  id: uuid,
  projectId: uuid,
  key: z.string(),
  nameTh: z.string(),
  nameEn: z.string(),
  description: z.string(),
  leadId: uuid.nullable(),
  leadName: z.string().nullable(),
  status: StreamStatus,
  branchMode: BranchMode,
  /** `stream/<key>` once Yoda created it on the code host (stream mode only); null before. */
  branchCreatedAt: z.string().nullable(),
  /** Work items in the stream: all, still active, done. */
  counts: z.object({ total: z.number().int(), active: z.number().int(), done: z.number().int() }),
  /** Yoda's suggestion (§3.2): every item is done or merged and approved, so the lead may mark it "awaiting release". */
  suggestAwaitingRelease: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type Stream = z.infer<typeof Stream>

const names = {
  nameTh: z.string().trim().min(1).max(120),
  nameEn: z.string().trim().max(120).default(''),
  description: z.string().max(4000).default(''),
}

export const StreamCreate = z
  .object({
    key: z.string().regex(STREAM_KEY),
    ...names,
    leadId: uuid.nullable().default(null),
    branchMode: BranchMode.default('trunk'),
  })
  .strict()
export type StreamCreate = z.infer<typeof StreamCreate>

/** The key never changes (it names the branch); the branch mode only while the stream has no branch yet. */
export const StreamPatch = z
  .object({
    nameTh: names.nameTh.optional(),
    nameEn: z.string().trim().max(120).optional(),
    description: z.string().max(4000).optional(),
    leadId: uuid.nullable().optional(),
    status: StreamStatus.optional(),
    branchMode: BranchMode.optional(),
  })
  .strict()
export type StreamPatch = z.infer<typeof StreamPatch>

/** §4.3: a merge request's health, as the host last reported it. */
export const MrHealth = z.object({
  targetBranch: z.string().nullable(),
  /** Commits on the target the branch does not have; null when not checked yet. */
  behindBy: z.number().int().nullable(),
  conflicts: z.boolean(),
  /** Other open merge requests into the same target that change the same files ("เสี่ยงชนกัน"). */
  overlaps: z.array(z.object({ mergeRequestId: uuid, mrIid: z.number().int(), url: z.string(), workItemId: uuid.nullable(), files: z.array(z.string()) })),
  checkedAt: z.string().nullable(),
  /** Phase D (§4.6): the latest assisted conflict resolution of this merge request, if any. */
  resolution: z.object({ id: uuid, state: z.string() }).nullable().optional(),
})
export type MrHealth = z.infer<typeof MrHealth>

/** The chip the portal shows: up to date, behind, conflicts, or may conflict. */
export function healthState(h: Pick<MrHealth, 'behindBy' | 'conflicts' | 'overlaps' | 'checkedAt'>): 'unknown' | 'conflicts' | 'overlap' | 'behind' | 'up_to_date' {
  if (!h.checkedAt) return 'unknown'
  if (h.conflicts) return 'conflicts'
  if (h.overlaps.length) return 'overlap'
  if ((h.behindBy ?? 0) > 0) return 'behind'
  return 'up_to_date'
}

/* ---------------------------------------------------------------- releases */

export const ReleaseState = z.enum(['planning', 'frozen', 'testing', 'released'])
export type ReleaseState = z.infer<typeof ReleaseState>

/** Semver `x.y.z` (no prefix; the tag is `v<version>`). */
export const SEMVER = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/
export const Semver = z.string().regex(SEMVER)

export function parseSemver(v: string | null | undefined): [number, number, number] | null {
  const m = v ? SEMVER.exec(v.replace(/^v/, '')) : null
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null
}
export function compareSemver(a: string, b: string): number {
  const x = parseSemver(a) ?? [0, 0, 0]
  const y = parseSemver(b) ?? [0, 0, 0]
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]
}

/** D7: an item marked breaking → major; any feature → minor; only fixes (or nothing) → patch. */
export type ChangeKind = 'feature' | 'fix' | 'other'
export function suggestBump(items: { kind: ChangeKind; breaking: boolean }[]): 'major' | 'minor' | 'patch' {
  if (items.some((i) => i.breaking)) return 'major'
  if (items.some((i) => i.kind === 'feature')) return 'minor'
  return 'patch'
}
export function bumpVersion(prev: string | null, bump: 'major' | 'minor' | 'patch'): string {
  const p = parseSemver(prev)
  if (!p) return bump === 'major' ? '1.0.0' : '0.1.0'
  if (bump === 'major') return `${p[0] + 1}.0.0`
  if (bump === 'minor') return `${p[0]}.${p[1] + 1}.0`
  return `${p[0]}.${p[1]}.${p[2] + 1}`
}

/**
 * Where an item of a release stands (§4.4):
 * - `released_ready`: merged and its release approvals (QC/PM approvals after the code) done;
 * - `merged`: merged, approvals still to come (testing);
 * - `ready_to_merge`: its merge request is open, not a draft, green and without conflicts: Yoda may merge it;
 * - `pending`: still in an earlier step, or no merge request yet, or its pipeline is running;
 * - `blocked`: conflicts, a failed pipeline, a draft (failing checks), blocking defects;
 * - `held`: a person moved it out of this release (with a reason).
 */
export const ReleaseItemStatus = z.enum(['released_ready', 'merged', 'ready_to_merge', 'pending', 'blocked', 'held'])
export type ReleaseItemStatus = z.infer<typeof ReleaseItemStatus>

export const ReleaseMr = z.object({
  id: uuid,
  repoId: uuid,
  repoPath: z.string(),
  mrIid: z.number().int(),
  url: z.string(),
  state: z.string(),
  pipeline: z.string(),
  draft: z.boolean(),
  /** The commit the merge request's branch is at (what a person confirms Yoda may merge). */
  headSha: z.string().nullable(),
  health: MrHealth,
  /** Lines changed are not tracked; the number of files changed orders smaller changes first. */
  files: z.number().int(),
})
export type ReleaseMr = z.infer<typeof ReleaseMr>

export const ReleaseItem = z.object({
  workItemId: uuid,
  title: z.string(),
  streamId: uuid.nullable(),
  streamName: z.string().nullable(),
  kind: z.enum(['feature', 'fix', 'other']),
  breaking: z.boolean(),
  featureFlag: z.string().nullable(),
  state: z.string(),
  stepName: z.string().nullable(),
  status: ReleaseItemStatus,
  /**
   * The merge gate (security review of #113): what is still missing before Yoda may merge it, null when nothing is.
   * `review_missing` (a review or approval up to the code not done by a person), `review_pending` (one still open),
   * `rework_active` (the code task is being reworked), `review_stale` (commits pushed after the review),
   * `not_independent` (the reviewer is the implementer or the requester), `floor_missing` (a policy floor before the
   * code not approved by an independent person).
   */
  gate: z.string().nullable(),
  /** Why (a code the portal words: `in_step`, `no_mr`, `pipeline_running`, `conflicts`, `pipeline_failed`, `draft`, `blocking_defects`, `awaiting_approval`, `merged`, `approved`, `held`, `ready`). */
  reason: z.string(),
  heldReason: z.string().nullable(),
  /** The person's order in the plan (null: Yoda's suggestion applies). */
  position: z.number().int().nullable(),
  /** Done by hand on the host: Yoda will not merge it. */
  manual: z.boolean(),
  /** Phase D: carried over from an earlier release of the train (its version), else null. */
  carriedFrom: z.object({ id: uuid, version: z.string() }).nullable().optional(),
  mrs: z.array(ReleaseMr),
})
export type ReleaseItem = z.infer<typeof ReleaseItem>

export const ReleaseTag = z.object({ repoId: uuid, repoPath: z.string(), tag: z.string(), url: z.string().nullable(), byHand: z.boolean() })
export type ReleaseTag = z.infer<typeof ReleaseTag>

export const MergeRunState = z.enum(['idle', 'running', 'waiting', 'stopped', 'done'])
export type MergeRunState = z.infer<typeof MergeRunState>

export const Release = z.object({
  id: uuid,
  projectId: uuid,
  version: z.string(),
  name: z.string(),
  targetDate: z.string().nullable(),
  state: ReleaseState,
  /** `release/<x.y>` cut at freeze (projects with release branches); null otherwise. */
  branch: z.string().nullable(),
  changelogTh: z.string(),
  changelogEn: z.string(),
  tags: z.array(ReleaseTag),
  /** The merge run a person confirmed: its state, the order, what is merged, and why it stopped. */
  merge: z.object({
    state: MergeRunState,
    order: z.array(uuid),
    done: z.array(uuid),
    stoppedAt: uuid.nullable(),
    reason: z.string().nullable(),
    by: z.string().nullable(),
    /** When the person confirmed the plan, and when that confirmation lapses (re-confirm after). */
    confirmedAt: z.string().nullable(),
    expiresAt: z.string().nullable(),
  }),
  itemCount: z.number().int(),
  /** Phase D: the release train that opened it and the departure it is for (ISO), else null. */
  trainId: uuid.nullable().optional(),
  departure: z.string().nullable().optional(),
  createdAt: z.string(),
  releasedAt: z.string().nullable(),
})
export type Release = z.infer<typeof Release>

export const ReleaseCreate = z
  .object({
    version: Semver.optional(),
    name: z.string().trim().max(120).default(''),
    targetDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().default(null),
  })
  .strict()
export type ReleaseCreate = z.infer<typeof ReleaseCreate>

export const ReleasePatch = z
  .object({
    version: Semver.optional(),
    name: z.string().trim().max(120).optional(),
    targetDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    state: z.enum(['planning', 'testing']).optional(),
    changelogTh: z.string().max(20_000).optional(),
    changelogEn: z.string().max(20_000).optional(),
  })
  .strict()
export type ReleasePatch = z.infer<typeof ReleasePatch>

/** Add work items, or every item of a stream, to a release. */
export const ReleaseItemsAdd = z
  .object({ workItemIds: z.array(uuid).max(200).default([]), streamId: uuid.optional() })
  .strict()
  .refine((v) => v.workItemIds.length > 0 || !!v.streamId, 'nothing to add')
export type ReleaseItemsAdd = z.infer<typeof ReleaseItemsAdd>

export const ReleaseHold = z.object({ reason: z.string().trim().min(1).max(1000) }).strict()

export const COMMIT_SHA = /^[0-9a-f]{7,64}$/i

/** How long a confirmed plan stays good: past it (or after any push) the person confirms again. */
export const MERGE_CONFIRMATION_MINUTES = 60

/**
 * D6: the plan a person confirms: the order to merge in (their reorder of Yoda's suggestion), items skipped for this
 * release (held, with the reason), and items done by hand on the host (Yoda will not merge them). `heads` is the
 * commit of every open merge request of the ordered items as the page showed it: Yoda merges exactly those commits
 * (security review of #113), and a push since stops the run for a new confirmation.
 */
export const MergePlanInput = z
  .object({
    order: z.array(uuid).min(1).max(200),
    skip: z.array(z.object({ workItemId: uuid, reason: z.string().trim().min(1).max(1000) })).max(200).default([]),
    manual: z.array(uuid).max(200).default([]),
    heads: z.array(z.object({ mergeRequestId: uuid, headSha: z.string().regex(COMMIT_SHA) })).max(400),
  })
  .strict()
export type MergePlanInput = z.infer<typeof MergePlanInput>

/** D6/D7: the person's confirmed version and changelog; Yoda then tags every repo and creates the host release. */
export const ReleaseTagInput = z
  .object({
    version: Semver,
    changelogTh: z.string().max(20_000),
    changelogEn: z.string().max(20_000),
    /** The person saw that a repository is public (its release notes are readable by anyone) and goes on. */
    acknowledgePublic: z.boolean().default(false),
  })
  .strict()
export type ReleaseTagInput = z.infer<typeof ReleaseTagInput>

/** A tag a person made by hand on the host: Yoda records it (the commit it points at is read from the host). */
export const ManualTagInput = z.object({ repoId: uuid, tag: z.string().regex(/^[A-Za-z0-9._\-/]{1,100}$/) }).strict()

export const ReleaseAuditEntry = z.object({
  id: uuid,
  type: z.string(),
  at: z.string(),
  actorName: z.string().nullable(),
  workItemId: uuid.nullable(),
  payload: z.record(z.string(), z.unknown()),
})
export type ReleaseAuditEntry = z.infer<typeof ReleaseAuditEntry>

export const ReleaseView = z.object({
  release: Release,
  items: z.array(ReleaseItem),
  /** Yoda's suggestion: the order to merge the ready items in, each with why; the version; the bump. */
  suggestion: z.object({
    order: z.array(z.object({ workItemId: uuid, why: z.array(z.string()) })),
    version: z.string(),
    bump: z.enum(['major', 'minor', 'patch']),
    previous: z.string().nullable(),
  }),
  /** Feature flags of held items: nobody should turn them on for this release. */
  heldFlags: z.array(z.object({ workItemId: uuid, flag: z.string() })),
  audit: z.array(ReleaseAuditEntry),
  /** What the viewer may do: plan (PM or a stream lead), tag (PM or admin: the release approval stays with them). */
  can: z.object({ plan: z.boolean(), tag: z.boolean() }),
  /** Why tagging is not possible yet (`items_not_ready`, `merge_running`, `released`, `no_repos`), or null. */
  tagBlocked: z.string().nullable(),
  /** The project cuts release branches at freeze. */
  releaseBranches: z.boolean(),
  /** Phase D: the release train it belongs to. */
  train: z.object({ id: uuid, name: z.string() }).nullable().optional(),
})
export type ReleaseView = z.infer<typeof ReleaseView>
