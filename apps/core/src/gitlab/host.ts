import { decodeFile, HostError, FAILED_LOG_CHARS, logTail, READ_FILE_MAX_BYTES, type HostFailedCheck, type CodeHost, type HostChangeRequest, type HostEnvironment, type HostRepo, type HostRepoRef, type HostTreeEntry, type HostCodeHit, type ProductionProtection, type HostChangeRequestHealth, type HostDiffFile, type HostCompare, emailsOf } from '../code-hosts/host.js'
import type { PipelineStatus } from '@yoda/shared'
import { GitLabError, type GitLabClient, type GitLabMergeRequestFull } from './client.js'
import { PIPELINE_STATES, type BranchUpdate, type HostBranch, type HostReviewNote } from '../code-hosts/host.js'

/**
 * The `CodeHost` adapter over `GitLabClient` (behaviour as before 1.14: the same calls, the same retries). GitLab
 * addresses a project by its numeric id; issue and merge request numbers are their `iid`s.
 */
/** Issues per page of the bulk import's list. */
const ISSUES_PER_PAGE = 20

/** The commit that reached the target branch: the merge or squash commit, or (a fast-forward merge) the head. */
const landedCommit = (m: { state: string; sha?: string | null; merge_commit_sha?: string | null; squash_commit_sha?: string | null }): string | null =>
  m.merge_commit_sha ?? m.squash_commit_sha ?? (m.state === 'merged' ? (m.sha ?? null) : null)

export class GitLabHost implements CodeHost {
  readonly type = 'gitlab' as const

  /** How long to wait between GitLab's mergeability checks (tests use 0). */
  pollMs = 1000
  constructor(readonly client: GitLabClient) {}

  async whoami() {
    const u = this.client.botUser ?? (await this.client.currentUser())
    return { id: u.id, login: u.username }
  }

  async getRepo(pathOrId: string | number): Promise<HostRepo> {
    const p = await this.client.getProject(pathOrId)
    return { externalId: p.id, path: p.path_with_namespace, webUrl: p.web_url, defaultBranch: p.default_branch ?? null, lastActivityAt: null }
  }

  async searchRepos(q: { search: string; page: number }) {
    const r = await this.client.searchProjects(q)
    return {
      items: r.items.map((p) => ({ externalId: p.id, path: p.path_with_namespace, webUrl: p.web_url, defaultBranch: p.default_branch, lastActivityAt: p.last_activity_at })),
      more: r.more,
    }
  }

  async createIssue(repo: HostRepoRef, input: { title: string; body: string }) {
    const i = await this.client.createIssue(repo.externalId, { title: input.title, description: input.body })
    return { number: i.iid, url: i.web_url, title: input.title, body: i.description ?? '' }
  }

  async getIssue(repo: HostRepoRef, n: number) {
    const i = await this.client.getIssue(repo.externalId, n)
    return { number: i.iid, url: i.web_url, title: i.title ?? '', body: i.description ?? '' }
  }

  async listOpenIssues(repo: HostRepoRef, q: { search: string; page: number }) {
    const list = await this.client.listOpenIssues(repo.externalId, { ...q, perPage: ISSUES_PER_PAGE })
    // A full page says another may follow (an empty next page is shown as the end).
    return { items: list.map((i) => ({ number: i.iid, url: i.web_url, title: i.title ?? '', body: i.description ?? '' })), more: list.length === ISSUES_PER_PAGE }
  }

  async updateIssueBody(repo: HostRepoRef, n: number, body: string) {
    await this.client.updateIssue(repo.externalId, n, { description: body })
  }

  async addIssueComment(repo: HostRepoRef, n: number, body: string) {
    await this.client.addIssueNote(repo.externalId, n, body)
  }

  async commentOnChangeRequest(repo: HostRepoRef, n: number, body: string) {
    await this.client.addMergeRequestNote(repo.externalId, n, body)
  }

  async findIssueByMarker(repo: HostRepoRef, q: { search: string; contains: string }) {
    const i = await this.client.findIssueByMarker(repo.externalId, q)
    return i ? { number: i.iid, url: i.web_url, title: '', body: i.description } : null
  }

  async relatedChangeRequests(repo: HostRepoRef, issue: number): Promise<HostChangeRequest[]> {
    const list = await this.client.relatedMergeRequests(repo.externalId, issue)
    return list.map((m) => ({
      repoExternalId: m.project_id,
      number: m.iid,
      title: m.title,
      url: m.web_url,
      state: m.state,
      sourceBranch: m.source_branch,
      body: m.description,
      sourceRepoExternalId: m.source_project_id ?? null,
      // The final head of a merged one; an open one's may move while this is read (its webhook and health check say it).
      headSha: m.state === 'merged' ? (m.sha ?? null) : null,
      mergeCommitSha: landedCommit(m),
      mergedAt: m.merged_at ?? null,
      draft: false,
    }))
  }

  async openChangeRequest(repo: HostRepoRef, input: { sourceBranch: string; targetBranch: string; title: string; body: string; draft?: boolean }) {
    const mr = await this.client.createMergeRequest(repo.externalId, {
      sourceBranch: input.sourceBranch,
      targetBranch: input.targetBranch,
      title: input.draft ? `Draft: ${input.title}` : input.title,
      description: input.body,
      removeSourceBranch: true,
    })
    return { number: mr.iid, url: mr.webUrl, state: mr.state, headSha: mr.sha }
  }

  async changeRequestFiles(repo: HostRepoRef, n: number, max = 300): Promise<{ headSha: string; files: string[] }> {
    return this.client.mergeRequestFiles(repo.externalId, n, max)
  }

  async approveChangeRequest(repo: HostRepoRef, n: number, sha: string | null): Promise<void> {
    await this.client.approveMergeRequest(repo.externalId, n, sha)
  }

  async changeRequestHealth(repo: HostRepoRef, n: number): Promise<HostChangeRequestHealth> {
    const mr = await this.client.mergeRequestHealth(repo.externalId, n)
    const status = mr.detailed_merge_status ?? mr.merge_status ?? ''
    // GitLab computes conflicts lazily: while it is still checking, say "not known".
    const checking = /checking|unchecked|preparing/.test(status)
    return {
      targetBranch: mr.target_branch,
      behindBy: typeof mr.diverged_commits_count === 'number' ? mr.diverged_commits_count : null,
      conflicts: checking ? null : !!mr.has_conflicts || status === 'conflict' || status === 'cannot_be_merged',
      headSha: mr.sha ?? null,
      state: mr.state,
      ...headPipelineOf(mr),
    }
  }

  /**
   * D4 on GitLab: GitLab has no "merge the target in" call, so Yoda opens a merge request from the target into the item
   * branch and merges it (a merge commit, no force push); with conflicts it is closed again and nothing changes. With
   * `headSha`, the item's merge request must still be at it, before the temporary one opens and again right before it
   * merges: someone pushed meanwhile, and nothing is merged (`moved`).
   */
  async updateChangeRequestBranch(repo: HostRepoRef, n: number, input: { sourceBranch: string; targetBranch: string; headSha?: string | null }): Promise<BranchUpdate> {
    const expected = input.headSha?.toLowerCase() ?? null
    const moved = async () => !!expected && (await this.changeRequestHealth(repo, n)).headSha?.toLowerCase() !== expected
    if (await moved()) return { updated: false, conflicts: false, moved: true }
    const tmp = await this.client.openUpdateMergeRequest(repo.externalId, {
      sourceBranch: input.targetBranch,
      targetBranch: input.sourceBranch,
      title: `Yoda: update ${input.sourceBranch} from ${input.targetBranch}`,
    })
    try {
      for (let i = 0; i < 6; i++) {
        const h = await this.changeRequestHealth(repo, tmp.iid)
        if (h.conflicts === true) {
          await this.client.closeMergeRequest(repo.externalId, tmp.iid).catch(() => undefined)
          return { updated: false, conflicts: true }
        }
        if (h.conflicts === false) break
        await new Promise((r) => setTimeout(r, this.pollMs))
      }
      if (await moved()) {
        await this.client.closeMergeRequest(repo.externalId, tmp.iid).catch(() => undefined)
        return { updated: false, conflicts: false, moved: true }
      }
      const merged = await this.client.mergeMergeRequest(repo.externalId, tmp.iid, { removeSource: false })
      // The merge commit is the branch's new head (no fast-forward: a fast-forward made no commit of Yoda's). It is
      // reported as Yoda's only when its first parent is the head the update was made from: a person's push in the round
      // trip since the last check is under it otherwise (and the branch is then kept as moved, never deleted with it).
      const sha = merged.merge_commit_sha?.toLowerCase() ?? null
      const parent = sha && expected ? await this.client.commitParents(repo.externalId, sha).then((p) => p[0] ?? null, () => null) : null
      return { updated: true, conflicts: false, sha: sha && expected && parent === expected ? sha : null }
    } catch (err) {
      await this.client.closeMergeRequest(repo.externalId, tmp.iid).catch(() => undefined)
      throw err
    }
  }

  async mergeChangeRequest(repo: HostRepoRef, n: number, sha: string | null): Promise<{ sha: string | null }> {
    const mr = await this.client.mergeMergeRequest(repo.externalId, n, { sha, removeSource: true })
    // The merge commit only: the MR's `sha` is its head, not what the target is at now (a fast-forward merge has no
    // merge commit; the caller then reads the branch).
    return { sha: mr.merge_commit_sha ?? null }
  }

  async branchHead(repo: HostRepoRef, branch: string): Promise<string> {
    const b = await this.client.getBranch(repo.externalId, branch)
    if (!b.commit?.id) throw new HostError('branch without a commit', 404, 'not_found')
    return b.commit.id
  }

  async compareDiff(repo: HostRepoRef, from: string, to: string, maxFiles: number, opts: { mergeBase?: boolean } = {}): Promise<HostCompare> {
    const cmp = await this.client.compare(repo.externalId, from, to, !opts.mergeBase)
    const diffs = cmp.diffs ?? []
    const files = diffs.slice(0, maxFiles).map(
      (d): HostDiffFile => ({
        path: d.new_path,
        oldPath: d.renamed_file ? d.old_path : null,
        status: d.new_file ? 'added' : d.deleted_file ? 'deleted' : d.renamed_file ? 'renamed' : 'modified',
        diff: d.diff ?? '',
      }),
    )
    const commits = (cmp.commits ?? []).map((c) => ({ sha: c.id.toLowerCase(), emails: emailsOf(c.author_email, c.committer_email), title: c.title ?? '', author: c.author_name ?? null }))
    return { files, truncated: diffs.length > maxFiles || !!cmp.compare_timeout, commits, commitsTruncated: !!cmp.compare_timeout }
  }

  /* 1.47.0: imports. */

  private changeRequestOf(m: GitLabMergeRequestFull): HostChangeRequest {
    // 1.79.2 (security re-review L1): GitLab leaves `head_pipeline` out when the token cannot read pipelines: unknown,
    // never "none" (headPipelineOf).
    const pipeline = headPipelineOf(m).pipeline ?? null
    return {
      repoExternalId: m.project_id,
      number: m.iid,
      title: m.title,
      url: m.web_url,
      state: m.state,
      sourceBranch: m.source_branch,
      body: m.description ?? '',
      sourceRepoExternalId: m.source_project_id ?? null,
      headSha: m.sha ?? null,
      mergeCommitSha: landedCommit(m),
      mergedAt: m.merged_at ?? null,
      draft: !!(m.draft ?? m.work_in_progress),
      author: m.author?.username ?? null,
      authorId: m.author?.id ?? null,
      targetBranch: m.target_branch,
      pipeline,
    }
  }

  async readChangeRequest(repo: HostRepoRef, n: number): Promise<HostChangeRequest> {
    return this.changeRequestOf(await this.client.getMergeRequest(repo.externalId, n))
  }

  async changeRequestForBranch(repo: HostRepoRef, branch: string): Promise<HostChangeRequest | null> {
    const list = (await this.client.mergeRequestsForBranch(repo.externalId, branch)).filter((m) => (m.source_project_id ?? m.project_id) === repo.externalId && m.source_branch === branch)
    const pick = list.find((m) => m.state === 'opened') ?? list[0]
    // The list leaves out the head pipeline: read the one picked.
    return pick ? this.readChangeRequest(repo, pick.iid) : null
  }

  async openChangeRequestsOn(repo: HostRepoRef, branch: string): Promise<number[]> {
    const [from, into] = await Promise.all([this.client.openMergeRequestsOn(repo.externalId, branch, 'source'), this.client.openMergeRequestsOn(repo.externalId, branch, 'target')])
    return [...new Set([...from, ...into])]
  }

  async branchInfo(repo: HostRepoRef, branch: string): Promise<HostBranch> {
    const b = await this.client.branchDetail(repo.externalId, branch)
    if (!b.commit?.id) throw new HostError('branch without a commit', 404, 'not_found')
    return { name: b.name, sha: b.commit.id, protected: !!b.protected, author: b.commit.author_name ?? null }
  }

  listBranches(repo: HostRepoRef, search: string, max: number): Promise<string[]> {
    return this.client.searchBranches(repo.externalId, search, max)
  }

  async changeRequestComments(repo: HostRepoRef, n: number, max: number): Promise<HostReviewNote[]> {
    const notes = await this.client.mergeRequestNotes(repo.externalId, n, max * 2)
    return notes
      .filter((x) => !x.system)
      .slice(0, max)
      .map((x) => ({
        id: String(x.id),
        body: x.body,
        author: { id: x.author.id, login: x.author.username },
        path: x.position?.new_path ?? x.position?.old_path ?? null,
        line: x.position?.new_line ?? x.position?.old_line ?? null,
        url: null,
      }))
  }

  async closeChangeRequest(repo: HostRepoRef, n: number): Promise<void> {
    await this.client.closeMergeRequest(repo.externalId, n)
  }

  async repoIsPublic(repo: HostRepoRef): Promise<boolean> {
    return (await this.client.getProject(repo.externalId)).visibility === 'public'
  }

  createBranch(repo: HostRepoRef, name: string, ref: string): Promise<{ created: boolean }> {
    return this.client.createBranch(repo.externalId, name, ref)
  }

  deleteBranch(repo: HostRepoRef, branch: string): Promise<void> {
    return this.client.deleteBranch(repo.externalId, branch)
  }

  async createTag(repo: HostRepoRef, tag: string, ref: string, message: string): Promise<{ sha: string | null }> {
    const t = await this.client.createTag(repo.externalId, tag, ref, message)
    return { sha: t.commit?.id ?? null }
  }

  async createRelease(repo: HostRepoRef, tag: string, name: string, notes: string): Promise<{ url: string | null }> {
    const r = await this.client.createRelease(repo.externalId, { tag, name, description: notes })
    return { url: r._links?.self ?? null }
  }

  async tagCommit(repo: HostRepoRef, tag: string): Promise<string> {
    const t = await this.client.getTag(repo.externalId, tag)
    if (!t.commit?.id) throw new GitLabError('tag has no commit', 404, 'not_found')
    return t.commit.id
  }

  /** Protected branch (no force push) and protected environment; approvals: the larger of the count and the rules' sum. */
  async productionProtection(repo: HostRepoRef, input: { environment: string; branch: string }): Promise<ProductionProtection> {
    const [branch, env] = await Promise.all([this.client.protectedBranch(repo.externalId, input.branch), this.client.protectedEnvironment(repo.externalId, input.environment)])
    const rules = (env?.approval_rules ?? []).reduce((n, r) => n + (r.required_approvals ?? 0), 0)
    return { branchProtected: !!branch && !branch.allow_force_push, environmentProtected: !!env, requiredApprovals: Math.max(env?.required_approval_count ?? 0, rules) }
  }

  async listEnvironments(repo: HostRepoRef): Promise<HostEnvironment[] | null> {
    const envs = await this.client.listEnvironments(repo.externalId)
    return envs === null ? null : envs.map((e) => ({ key: String(e.id), name: e.name, externalUrl: e.external_url ?? null, tier: e.tier ?? null }))
  }

  lastDeployment(repo: HostRepoRef, env: HostEnvironment) {
    return this.client.lastDeployment(repo.externalId, Number(env.key))
  }

  /** `ancestor` is in `head` when it is their merge base (short ids compare by prefix). */
  async commitContains(repo: HostRepoRef, ancestor: string, head: string): Promise<boolean> {
    const base = (await this.client.mergeBase(repo.externalId, ancestor, head)).toLowerCase()
    const a = ancestor.toLowerCase()
    return base === a || (a.length >= 7 && base.startsWith(a))
  }

  async failedChecks(repo: HostRepoRef, at: { pipelineId: number | null; sha: string | null }, maxJobs = 3): Promise<HostFailedCheck[]> {
    if (!at.pipelineId) return []
    const jobs = await this.client.pipelineFailedJobs(repo.externalId, at.pipelineId, maxJobs)
    const out: HostFailedCheck[] = []
    for (const j of jobs.slice(0, maxJobs)) {
      const log = await this.client.jobTrace(repo.externalId, j.id).catch(() => '')
      out.push({ name: j.stage ? `${j.stage}: ${j.name}` : j.name, url: j.web_url ?? null, log: logTail(log, FAILED_LOG_CHARS) })
    }
    return out
  }

  async readFile(repo: HostRepoRef, path: string, ref: string, maxBytes = READ_FILE_MAX_BYTES): Promise<string> {
    const f = await this.client.getFile(repo.externalId, path, ref)
    return decodeFile(f.content, f.size, maxBytes)
  }

  async listDir(repo: HostRepoRef, path: string, ref: string, max: number): Promise<{ entries: HostTreeEntry[]; truncated: boolean }> {
    const rows = await this.client.listTree(repo.externalId, path, ref, 100)
    const entries = rows.map((r) => ({ path: r.path, type: r.type === 'tree' ? ('dir' as const) : ('file' as const) }))
    return { entries: entries.slice(0, max), truncated: entries.length > max || rows.length >= 100 }
  }

  async searchCode(repo: HostRepoRef, query: string, max: number): Promise<HostCodeHit[]> {
    const rows = await this.client.searchBlobs(repo.externalId, query, max)
    return rows.slice(0, max).map((r) => ({ path: r.path, line: typeof r.startline === 'number' ? r.startline : null, fragment: r.data ?? '' }))
  }
}

/**
 * 1.79.2: the pipeline of a merge request's head from GitLab's `head_pipeline` (the API gives only a pipeline of the
 * current diff head, its merged-results pipeline included; null when that head has none yet). Not given (an older GitLab,
 * a partial answer) or a status Yoda does not read says nothing.
 */
export function headPipelineOf(mr: { sha?: string | null; head_pipeline?: { status?: string | null; sha?: string | null } | null }): { pipeline?: PipelineStatus } {
  if (!('head_pipeline' in mr) || mr.head_pipeline === undefined) return {}
  if (mr.head_pipeline === null) return mr.sha ? { pipeline: 'none' } : {}
  const status = mr.head_pipeline.status ? PIPELINE_STATES[mr.head_pipeline.status] : undefined
  return status ? { pipeline: status } : {}
}
