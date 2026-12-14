import { z } from 'zod'
import { MrHealth } from './streams.js'
import { DEV_PROFILE_COMMANDS, DevProfile, StoredDevProfile } from './run-tests.js'
import { ImportedBranch } from './branch-import.js'

const uuid = z.string().uuid()

export const Repo = z.object({
  id: uuid,
  projectId: uuid,
  /** The host's id of the repo: GitLab project id or GitHub repository id. */
  externalId: z.number().int(),
  /** Deprecated (1.14): `externalId`, kept one release for API clients. */
  gitlabProjectId: z.number().int(),
  pathWithNamespace: z.string(),
  webUrl: z.string().url(),
  /** Null for an empty GitLab project (no commits yet). */
  defaultBranch: z.string().nullable(),
  /** The code host connection the repo was linked through (null only before the 1.9.0 backfill ran). */
  connection: z.object({ id: uuid, slug: z.string(), name: z.string(), type: z.enum(['gitlab', 'github']) }).nullable(),
  /** D11: the dev profile set in Yoda (a `.yoda/dev.yml` in the repository wins); null when none. */
  devProfile: StoredDevProfile.nullable().default(null),
  /**
   * Security re-review 3 (F1): commands stored before 1.85.0 that the rule now refuses (Thai text, a tab, aligned
   * spaces). They are left out of what runs and is offered until a PM fixes them.
   */
  devProfileNeedsFix: z.array(z.object({ command: z.enum(DEV_PROFILE_COMMANDS), problem: z.enum(['not_plain_ascii', 'long_space_run']) })).default([]),
  /**
   * 1.67.0: what the repository is in the project, in a person's words (e.g. "GraphQL backend: the schema source" or
   * "web UI: runs codegen against the backend's schema"). Planning reads it to tell which repositories a change needs
   * and in what order. Null when not set.
   */
  role: z.string().nullable().default(null),
  createdAt: z.string(),
})

/** PUT /projects/:id/repos/:repoId/role (a PM or admin: `canManageProject`): the repository's role, or empty to clear it. */
export const RepoRoleInput = z.object({ role: z.string().trim().max(500) })
export type RepoRoleInput = z.infer<typeof RepoRoleInput>

/** PUT /projects/:id/repos/:repoId/dev-profile (a PM or admin): the repo's dev profile, or null to clear it. */
export const RepoDevProfileInput = z.object({ devProfile: DevProfile.nullable() })
export type RepoDevProfileInput = z.infer<typeof RepoDevProfileInput>
export type Repo = z.infer<typeof Repo>

/**
 * Links a GitLab project to a portal project: by `path` (`group/sub/app`) through `connectionId` (default: the
 * default connection), or by its web `url`, whose host picks the connection.
 */
export const RepoLink = z
  .object({
    connectionId: uuid.optional(),
    // No `.` or `..` segment: a path is never allowed to climb out of the host's repo API.
    path: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .refine((p) => !p.split('/').some((s) => s === '.' || s === '..'), { message: 'invalid path' })
      .optional(),
    url: z.string().trim().url().max(500).optional(),
  })
  .refine((v) => !!v.path !== !!v.url, { message: 'give a path or a url' })
export type RepoLink = z.infer<typeof RepoLink>

export const IssueSyncStatus = z.enum(['pending', 'synced', 'failed'])
export type IssueSyncStatus = z.infer<typeof IssueSyncStatus>

export const IssueSync = z.object({
  repoId: uuid,
  pathWithNamespace: z.string(),
  issueIid: z.number().int().nullable(),
  issueUrl: z.string().nullable(),
  status: IssueSyncStatus,
  lastSyncedAt: z.string().nullable(),
  error: z.string().nullable(),
})
export type IssueSync = z.infer<typeof IssueSync>

export const MergeRequestState = z.enum(['opened', 'merged', 'closed'])
export type MergeRequestState = z.infer<typeof MergeRequestState>
export const PipelineStatus = z.enum(['none', 'pending', 'running', 'success', 'failed', 'canceled'])
export type PipelineStatus = z.infer<typeof PipelineStatus>

export const MergeRequest = z.object({
  id: uuid,
  repoId: uuid,
  mrIid: z.number().int(),
  title: z.string(),
  url: z.string(),
  state: MergeRequestState,
  sourceBranch: z.string(),
  pipeline: PipelineStatus.default('none'),
  updatedAt: z.string(),
  /** Large projects §4.3: behind, conflicts, overlaps with other open merge requests (absent from older responses). */
  health: MrHealth.optional(),
  /** The paths it changes, as the host last reported them (the code review view's file list; absent from older responses). */
  changedFiles: z.array(z.string()).optional(),
})
export type MergeRequest = z.infer<typeof MergeRequest>

export const WorkItemCode = z.object({
  repos: z.array(Repo),
  issues: z.array(IssueSync),
  mergeRequests: z.array(MergeRequest),
  connected: z.boolean(),
  /** 1.47.0: the branch imported into the item (its code tasks work on it instead of a `yoda/…` branch), or null. */
  imported: ImportedBranch.nullable().default(null),
})
export type WorkItemCode = z.infer<typeof WorkItemCode>

export const WorkItemReposPut = z.object({ repoIds: z.array(uuid).max(20) })
export type WorkItemReposPut = z.infer<typeof WorkItemReposPut>

export const GitLabStatus = z.object({
  configured: z.boolean(),
  reachable: z.boolean().nullable(),
  botUsername: z.string().nullable(),
  lastWebhookAt: z.string().nullable(),
})
export type GitLabStatus = z.infer<typeof GitLabStatus>

/** Creates a work item from an existing GitLab issue in one of the project's linked repos. */
export const IssueImport = z.object({
  repoId: uuid,
  issueIid: z.number().int().positive(),
  templateKey: z.string().min(1).optional(),
})
export type IssueImport = z.infer<typeof IssueImport>
