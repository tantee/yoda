import type { MergeRequestState, PipelineStatus } from '@yoda/shared'

/**
 * The code host interface (docs/design/code-hosts-proposal.md §4.1): what core asks of a GitLab or a GitHub, in
 * host-neutral terms. Adapters: `gitlab/host.ts` (over `GitLabClient`) and `github/host.ts`. Every adapter error is
 * a `HostError` whose message never carries the token or the request URL.
 */

export type HostErrorCode = 'not_found' | 'forbidden' | 'unavailable' | 'bad_request'

/**
 * The outcome of a branch update (D4). `sha` (1.110.0): the merge commit the update made, when the host answers with
 * it (GitLab); absent when the host merges in the background (GitHub's `update-branch`).
 */
export type BranchUpdate = { updated: boolean; conflicts: boolean; moved?: boolean; sha?: string | null }

export class HostError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly code: HostErrorCode,
  ) {
    super(message)
    this.name = 'HostError'
  }
}

/** A repo as core addresses it: the host's numeric id, and its path (`group/sub/app`, `owner/repo`). */
export type HostRepoRef = { externalId: number; path: string; installationId?: number | null }

export type HostRepo = {
  externalId: number
  path: string
  webUrl: string
  /** Null for an empty repo (no commits yet). */
  defaultBranch: string | null
  lastActivityAt: string | null
  /** GitHub App: the installation that reaches it. */
  installationId?: number | null
}

export type HostIssue = { number: number; url: string; title: string; body: string }

/** A merge request (GitLab) or pull request (GitHub). */
export type HostChangeRequest = {
  /** The target repo's id. */
  repoExternalId: number
  number: number
  title: string
  url: string
  /** The host's own state word; `upsertMergeRequest` maps it (merged is final). */
  state: string
  sourceBranch: string
  body: string
  /** Where the branch lives; differs from `repoExternalId` for a fork, null when the host did not say. */
  sourceRepoExternalId: number | null
  headSha: string | null
  /** The commit that landed on the target branch (merge or squash commit), once merged; null when unknown. */
  mergeCommitSha?: string | null
  /** 1.128.5: when it merged, by the host's clock (ISO), when the host says. */
  mergedAt?: string | null
  draft: boolean
  /** 1.47.0 (imports): who opened it, the branch it merges into, and its CI state when the host gives them. */
  author?: string | null
  /** 1.47.0: the author's user id on the host. */
  authorId?: number | null
  targetBranch?: string | null
  pipeline?: PipelineStatus | null
}

export type HostEnvironment = { key: string; name: string; externalUrl: string | null; tier: string | null }
export type HostDeployment = { ref: string; sha: string; status: string; deployedAt: Date }

/** `draft` (D12): opened as a draft (GitLab: a `Draft:` title; GitHub: a draft pull request). */
export type OpenChangeRequest = { sourceBranch: string; targetBranch: string; title: string; body: string; draft?: boolean }

export interface CodeHost {
  readonly type: 'gitlab' | 'github'
  /** The account the credential acts as (cached by adapters; webhooks read the cache only). */
  whoami(): Promise<{ id: number; login: string }>
  /** A repo by path (`group/sub/app`, `owner/repo`) or numeric id. */
  getRepo(pathOrId: string | number): Promise<HostRepo>
  /** Repos the credential can see, most recently active first (the repository picker). */
  searchRepos(q: { search: string; page: number }): Promise<{ items: HostRepo[]; more: boolean }>

  createIssue(repo: HostRepoRef, input: { title: string; body: string }): Promise<HostIssue>
  /** An issue (GitHub: a pull request number is `not_found`). */
  getIssue(repo: HostRepoRef, n: number): Promise<HostIssue>
  /**
   * Request triage phase C (1.113.0, D12): open issues, newest first, 20 a page, matching `search` in the title or body
   * when given (the bulk import into the request inbox). Pull requests are never listed.
   */
  listOpenIssues?(repo: HostRepoRef, q: { search: string; page: number }): Promise<{ items: HostIssue[]; more: boolean }>
  updateIssueBody(repo: HostRepoRef, n: number, body: string): Promise<void>
  addIssueComment(repo: HostRepoRef, n: number, body: string): Promise<void>
  /** An issue whose body contains `q.contains` (the portal's marker), found by `q.search` and among the bot's own. */
  findIssueByMarker(repo: HostRepoRef, q: { search: string; contains: string }): Promise<HostIssue | null>

  /** Merge/pull requests the host relates to the issue (closing or mentioning it). */
  relatedChangeRequests(repo: HostRepoRef, issue: number): Promise<HostChangeRequest[]>
  /** Opens one; an open one for the same source branch is returned instead (idempotent). */
  openChangeRequest(repo: HostRepoRef, input: OpenChangeRequest): Promise<{ number: number; url: string; state: string; headSha: string | null }>
  /** 1.67.0: a comment on a change request (links the merge requests of one work item across repositories). */
  commentOnChangeRequest?(repo: HostRepoRef, n: number, body: string): Promise<void>
  /** The aggregated CI state of a commit (GitHub checks and statuses, §4.4); GitLab reports pipelines by webhook. */
  checksStatus?(repo: HostRepoRef, sha: string): Promise<PipelineStatus>
  /**
   * D10: what failed in a merge request's CI, for the automatic fix: each failed job or check with the tail of its
   * log (GitLab job traces; GitHub check run output). Best effort: the caller words a fallback without it.
   */
  failedChecks?(repo: HostRepoRef, at: { pipelineId: number | null; sha: string | null }, maxJobs?: number): Promise<HostFailedCheck[]>
  /** A change request's current state (the reconcile of known GitHub pull requests). */
  getChangeRequest?(repo: HostRepoRef, n: number): Promise<HostChangeRequest>
  /**
   * 1.47.0: one change request with its author, target branch and head pipeline (an import's preview). Separate from
   * `getChangeRequest`, whose presence turns on the reconcile's refresh of known requests (GitHub only).
   */
  readChangeRequest?(repo: HostRepoRef, n: number): Promise<HostChangeRequest>
  /**
   * Approves a change request as the connection's account (infra changes §6.3: approving a plan in Yoda approves its
   * MR, at the planned commit when given). The host's own rules still apply: it may refuse (an author approving
   * their own MR), and callers record that instead of failing.
   */
  approveChangeRequest?(repo: HostRepoRef, n: number, sha: string | null): Promise<void>
  /**
   * A change request's head commit and every path it changes (old and new names of a rename). Infra changes as code
   * bind an approval to that head and refuse files outside the paths the policy maps to the environment. More than
   * `max` files is refused (`bad_request`): such a change is never a routine infra change.
   */
  changeRequestFiles?(repo: HostRepoRef, n: number, max?: number): Promise<{ headSha: string; files: string[] }>
  /**
   * How the host protects production (infra changes D7, the readiness check): is the deploy `branch` protected (no
   * force push), is the `environment` protected, and how many approvals its deployments require. A branch or
   * environment the host does not know is unprotected (not an error).
   */
  productionProtection?(repo: HostRepoRef, input: { environment: string; branch: string }): Promise<ProductionProtection>

  /** Every available environment, or null when the list was cut off (then nothing may be pruned). */
  listEnvironments(repo: HostRepoRef): Promise<HostEnvironment[] | null>
  lastDeployment(repo: HostRepoRef, env: HostEnvironment): Promise<HostDeployment | null>
  /**
   * Whether commit `ancestor` is contained in `head` (test environments: is a merged change in the deployed
   * commit). A `HostError` `not_found` means the host does not know one of the commits.
   */
  commitContains(repo: HostRepoRef, ancestor: string, head: string): Promise<boolean>
  /**
   * A file's text at `ref` (infra assets: compose files). `not_found` when the file or ref does not exist; files over
   * `maxBytes` are refused (`bad_request`).
   */
  readFile(repo: HostRepoRef, path: string, ref: string, maxBytes?: number): Promise<string>
  /**
   * One directory's entries at `ref` (chat repository tools), at most `max`; `truncated` when there were more.
   * `not_found` when the directory or ref does not exist.
   */
  listDir?(repo: HostRepoRef, path: string, ref: string, max: number): Promise<{ entries: HostTreeEntry[]; truncated: boolean }>
  /** Code search in one repo (the host's own index: default branch), at most `max` hits with a short fragment each. */
  searchCode?(repo: HostRepoRef, query: string, max: number): Promise<HostCodeHit[]>
  /* Large projects phase C (§4.3, §4.4): branch health, update branch (D4), and Yoda's merges, branches and tags (D6). */
  /** A change request's target branch, how far its branch is behind it, and whether it conflicts (null: not known yet). */
  changeRequestHealth?(repo: HostRepoRef, n: number): Promise<HostChangeRequestHealth>
  /**
   * D4: merges the target into the change request's branch (a merge commit, no force push). `conflicts` when the host
   * could not merge cleanly (nothing changed then); `moved` when the branch is no longer at `headSha` (nothing changed:
   * someone pushed since it was read); a host refusal is a `HostError`.
   */
  updateChangeRequestBranch?(repo: HostRepoRef, n: number, input: { sourceBranch: string; targetBranch: string; headSha: string | null }): Promise<BranchUpdate>
  /** D6: merges a change request (at `sha` when given). The host's approval rules and protected branches apply: a refusal is a `HostError`. */
  mergeChangeRequest?(repo: HostRepoRef, n: number, sha: string | null): Promise<{ sha: string | null }>
  /** Creates `name` from `ref` (stream and release branches); `created: false` when it already exists. */
  createBranch?(repo: HostRepoRef, name: string, ref: string): Promise<{ created: boolean }>
  /** Creates the tag `tag` at `ref` (a branch or a commit); returns the commit it points at. */
  createTag?(repo: HostRepoRef, tag: string, ref: string, message: string): Promise<{ sha: string | null }>
  /** Creates the host release of an existing tag, with its notes; returns its page. */
  createRelease?(repo: HostRepoRef, tag: string, name: string, notes: string): Promise<{ url: string | null }>
  /** The commit a tag points at (a tag a person made by hand); `not_found` when there is no such tag. */
  tagCommit?(repo: HostRepoRef, tag: string): Promise<string>
  /** The commit a branch is at now; `not_found` when there is no such branch. */
  branchHead?(repo: HostRepoRef, branch: string): Promise<string>
  /** Whether anyone can read the repository (its releases and their notes): GitLab `public`, GitHub not private. */
  repoIsPublic?(repo: HostRepoRef): Promise<boolean>
  /* Large projects phase D (§4.5): conflict resolutions. */
  /**
   * What `to` changes against `from` (`from..to`, the resolution's own diff), at most `maxFiles` files; `truncated`
   * when the host or the cap cut the list. `mergeBase`: against the merge base of the two (`from...to`, what `to`'s
   * side changed). `commits`: the commits of `from..to` with their author and committer emails (lowercase).
   */
  compareDiff?(repo: HostRepoRef, from: string, to: string, maxFiles: number, opts?: { mergeBase?: boolean }): Promise<HostCompare>
  /** Closes a change request without merging (a rejected resolution; 1.110.0: a cancelled work item's). */
  closeChangeRequest?(repo: HostRepoRef, n: number): Promise<void>
  /**
   * 1.110.0: deletes a branch (a cancelled work item's, which Yoda created). `not_found` when there is no such branch;
   * the host refuses a protected or default branch (a `HostError`). Callers read `branchInfo` first: neither host can
   * delete only while the branch is still at a given commit.
   */
  deleteBranch?(repo: HostRepoRef, branch: string): Promise<void>
  /**
   * 1.110.0: the numbers of the open change requests from or into `branch` in this repo, as the host has them (one
   * Yoda never heard of included: a missed webhook, a repo without one). A branch still in use is never deleted.
   */
  openChangeRequestsOn?(repo: HostRepoRef, branch: string): Promise<number[]>
  /* 1.47.0: importing a branch or merge request made outside Yoda. */
  /** A branch: its head, whether the host protects it (wildcard rules included), and the head commit's author. `not_found` when absent. */
  branchInfo?(repo: HostRepoRef, branch: string): Promise<HostBranch>
  /** The open change request from `branch` in this repo (a fork's never), else the most recent one; null when none. */
  changeRequestForBranch?(repo: HostRepoRef, branch: string): Promise<HostChangeRequest | null>
  /** Review comments already on a change request (notes, reviews, review comments), oldest first, at most `max`. */
  changeRequestComments?(repo: HostRepoRef, n: number, max: number): Promise<HostReviewNote[]>
  /** Branch names matching `search` (the import picker), at most `max`. */
  listBranches?(repo: HostRepoRef, search: string, max: number): Promise<string[]>
}

export type HostBranch = { name: string; sha: string; protected: boolean; author: string | null }

/** A review comment as the host has it (the same shape the webhooks record, `recordMrNote`). */
export type HostReviewNote = { id: string; body: string; author: { id: number; login: string }; path: string | null; line: number | null; url: string | null }

export type HostCompare = {
  files: HostDiffFile[]
  truncated: boolean
  /**
   * Oldest first; `title` and `author` (1.47.0, a name for display) when the host gives them, and the author's host
   * login and user id when the host links the commit to an account (GitHub).
   */
  commits: { sha: string; emails: string[]; title?: string; author?: string | null; authorLogin?: string | null; authorId?: number | null }[]
  commitsTruncated: boolean
}

export type HostDiffFile = { path: string; oldPath: string | null; status: 'added' | 'modified' | 'deleted' | 'renamed'; diff: string }

export type HostChangeRequestHealth = {
  targetBranch: string
  behindBy: number | null
  conflicts: boolean | null
  headSha: string | null
  state: string
  /**
   * 1.79.2: the pipeline of the head commit (`headSha`), when the host gives it with the change request (GitLab's
   * `head_pipeline`): `none` when it has none; undefined when the host does not say (GitHub: `checksStatus`).
   */
  pipeline?: PipelineStatus
}

export type HostFailedCheck = { name: string; url: string | null; log: string }

/** Characters of a failed job's log kept for the automatic fix (its tail). */
export const FAILED_LOG_CHARS = 3000

/** The last `maxChars` of a log, from a line start. */
export function logTail(log: string, maxChars: number): string {
  if (log.length <= maxChars) return log
  const cut = log.slice(-maxChars)
  const nl = cut.indexOf('\n')
  return nl >= 0 && nl < 200 ? cut.slice(nl + 1) : cut
}

export type HostTreeEntry = { path: string; type: 'file' | 'dir' }
export type HostCodeHit = { path: string; line: number | null; fragment: string }

/** Largest file `readFile` returns by default (compose files are small). */
export const READ_FILE_MAX_BYTES = 512 * 1024

/** Decodes a base64 file body from a host's API, refusing one over `maxBytes`. */
export function decodeFile(content: string, size: number | undefined, maxBytes: number): string {
  if ((size ?? 0) > maxBytes) throw new HostError('file too large', null, 'bad_request')
  const buf = Buffer.from(content.replace(/\s+/g, ''), 'base64')
  if (buf.length > maxBytes) throw new HostError('file too large', null, 'bad_request')
  return buf.toString('utf8')
}

/** GitLab's pipeline statuses as Yoda reads them (webhooks and imports). */
export const PIPELINE_STATES: Record<string, PipelineStatus> = {
  created: 'pending',
  waiting_for_resource: 'pending',
  preparing: 'pending',
  pending: 'pending',
  scheduled: 'pending',
  manual: 'pending',
  running: 'running',
  success: 'success',
  failed: 'failed',
  canceled: 'canceled',
  skipped: 'canceled',
}

/** How a host's change request state reads in Yoda (GitHub's `closed` with a merge is `merged` already). */
export const CHANGE_REQUEST_STATES: Record<string, MergeRequestState> = { opened: 'opened', locked: 'opened', reopened: 'opened', merged: 'merged', closed: 'closed' }

/** What the code host enforces for production deploys (`productionProtection`). */
export type ProductionProtection = { branchProtected: boolean; environmentProtected: boolean; requiredApprovals: number }

/** A commit's author and committer emails, lowercase, without blanks or duplicates. */
export const emailsOf = (...emails: (string | null | undefined)[]): string[] => [...new Set(emails.map((e) => (e ?? '').trim().toLowerCase()).filter(Boolean))]
