import { z } from 'zod'

const uuid = z.string().uuid()

/**
 * Import an existing branch or merge request (1.47.0): a work item continues a branch someone pushed outside Yoda, or
 * a merge request opened by hand. Yoda records the branch and its merge request on the item, and the item's code tasks
 * work on that branch instead of a `yoda/…` one.
 */

/**
 * A git branch name Yoda accepts for an import: what `git check-ref-format --branch` allows, a little narrower (no
 * spaces, no control characters, no `..`, `@{`, `//`, a leading `-` or `.`, a trailing `/`, `.` or `.lock`).
 */
export const IMPORT_BRANCH = /^(?!-)(?!.*\.\.)(?!.*@\{)(?!.*\/\/)(?!.*\/\.)(?!\.)(?!.*\.lock$)(?!.*[./]$)[A-Za-z0-9._\-/+]{1,200}$/

export const ImportBranchName = z.string().trim().regex(IMPORT_BRANCH)

/** What to import: a merge/pull request URL, or one of the project's repos and a branch (its open MR is found). */
export const BranchImportSource = z
  .object({
    url: z.string().trim().url().max(500).optional(),
    repoId: uuid.optional(),
    branch: ImportBranchName.optional(),
  })
  .refine((v) => !!v.url !== !!(v.repoId && v.branch), { message: 'give a merge request url, or a repo and a branch' })
export type BranchImportSource = z.infer<typeof BranchImportSource>

/** Why an import is refused (the preview lists them; the import answers 422 `import_refused` with the first). */
export const BranchImportProblem = z.enum([
  /** The URL is not a merge/pull request of a repo linked to this project. */
  'repo_not_linked',
  /** The merge request comes from a fork (another repo): its branch is not the project's to write. */
  'fork',
  /** The default branch, a protected branch, a release or stream branch. */
  'default_branch',
  'protected_branch',
  'release_branch',
  /** The branch (or its merge request) belongs to another work item. */
  'linked_elsewhere',
  /** The host does not have the branch (any more). */
  'branch_missing',
  /** The merge request is merged or closed: there is nothing to continue. */
  'mr_not_open',
])
export type BranchImportProblem = z.infer<typeof BranchImportProblem>

export const BranchImportCommit = z.object({ sha: z.string(), title: z.string(), author: z.string().nullable() })
export type BranchImportCommit = z.infer<typeof BranchImportCommit>

/** POST /projects/:id/branch-imports/preview: what Yoda found on the host, before anything is recorded. */
export const BranchImportPreview = z.object({
  repoId: uuid,
  pathWithNamespace: z.string(),
  hostType: z.enum(['gitlab', 'github']),
  branch: z.string(),
  headSha: z.string().nullable(),
  baseBranch: z.string().nullable(),
  mergeRequest: z
    .object({
      number: z.number().int(),
      title: z.string(),
      url: z.string(),
      state: z.enum(['opened', 'merged', 'closed']),
      draft: z.boolean(),
      author: z.string().nullable(),
      description: z.string(),
    })
    .nullable(),
  /** Who wrote the branch: the merge request's author, else the head commit's. */
  author: z.string().nullable(),
  /** Commits on the branch that the base does not have (newest first, at most 50). */
  commits: z.array(BranchImportCommit),
  commitsTruncated: z.boolean(),
  files: z.array(z.string()),
  filesTruncated: z.boolean(),
  /** Blocking problems (empty: it can be imported). */
  problems: z.array(BranchImportProblem),
  /**
   * The project lets runners write this repo (its agent-write repo list). When not, the import still tracks the branch
   * and its merge request, but runners never take the item's code tasks: people push.
   */
  writable: z.boolean(),
})
export type BranchImportPreview = z.infer<typeof BranchImportPreview>

/** Import into an existing work item; `startStep` moves the item (absent: where it is). */
export const BranchImportInput = z.object({
  source: BranchImportSource,
  /** The head the person saw in the preview: an import refuses a branch that moved since (`head_moved`). */
  headSha: z.string().min(7).max(64).nullable(),
  startStep: z.string().min(1).max(100).optional(),
})
export type BranchImportInput = z.infer<typeof BranchImportInput>

/** A new work item from a merge request or branch (title and description default to the merge request's). */
export const BranchImportCreate = z.object({
  source: BranchImportSource,
  headSha: z.string().min(7).max(64).nullable(),
  templateKey: z.string().min(1),
  title: z.string().trim().min(1).max(300).optional(),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
  startStep: z.string().min(1).max(100).optional(),
})
export type BranchImportCreate = z.infer<typeof BranchImportCreate>

/** The item's imported branch, on its Code card (`WorkItemCode.imported`). */
export const ImportedBranch = z.object({
  repoId: uuid,
  pathWithNamespace: z.string(),
  branch: z.string(),
  headSha: z.string().nullable(),
  author: z.string().nullable(),
  importedById: uuid.nullable(),
  importedByName: z.string().nullable(),
  importedAt: z.string(),
  /** The runner may push to it (the repo is on the project's agent-write list); else people push and the AI only reads. */
  writable: z.boolean(),
  /** Whether the AI summary of what the branch already does is ready (a knowledge entry on the item). */
  summaryEntryId: uuid.nullable(),
})
export type ImportedBranch = z.infer<typeof ImportedBranch>

/** The steps an import may start from: up to the code step, never past a step that holds a policy floor. */
export const ImportStartSteps = z.object({ steps: z.array(z.object({ key: z.string(), name: z.object({ th: z.string(), en: z.string() }) })), current: z.string().nullable() })
export type ImportStartSteps = z.infer<typeof ImportStartSteps>
