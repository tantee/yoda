import { OutboundError, outboundFetch, type OutboundPolicy } from '../settings/outbound.js'
import { HostError, type HostErrorCode } from '../code-hosts/host.js'

export type GitLabErrorCode = HostErrorCode

/** Thrown for every failed GitLab call. The message never contains the token or the request URL. */
export class GitLabError extends HostError {
  constructor(message: string, status: number | null, code: GitLabErrorCode) {
    super(message, status, code)
    this.name = 'GitLabError'
  }
}

export type GitLabClientOptions = {
  baseUrl: string
  token: string
  /**
   * The outbound rules every request goes through (`safeFetch`, as the settings test): no metadata, link-local or
   * compose addresses, DNS pinned, no redirects. Ignored when `fetch` is given (tests).
   */
  policy: OutboundPolicy
  fetch?: typeof fetch
  timeoutMs?: number
  /** Base of the exponential backoff between retries (default 500 ms); tests lower it. */
  retryBaseMs?: number
}

const MAX_RETRIES = 2
/** A page of 100 issues, MRs or environments stays well under this. */
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const MAX_RETRY_AFTER_MS = 30_000

function codeFor(status: number): GitLabErrorCode {
  if (status === 401 || status === 403) return 'forbidden'
  if (status === 404) return 'not_found'
  if (status === 429 || status >= 500) return 'unavailable'
  return 'bad_request'
}

function retryAfterMs(res: Response): number | null {
  const raw = res.headers.get('retry-after')
  if (!raw) return null
  const secs = Number(raw)
  if (!Number.isFinite(secs) || secs < 0) return null
  return Math.min(secs * 1000, MAX_RETRY_AFTER_MS)
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

export type GitLabMergeRequest = {
  project_id: number
  /** Differs from `project_id` for an MR from a fork. */
  source_project_id?: number | null
  iid: number
  title: string
  web_url: string
  state: string
  source_branch: string
  description: string
  merge_commit_sha?: string | null
  squash_commit_sha?: string | null
  /** The head commit. */
  sha?: string | null
  merged_at?: string | null
}

/** A merge request as `GET …/merge_requests/:iid` returns it (the fields imports read). */
export type GitLabMergeRequestFull = GitLabMergeRequest & {
  target_branch: string
  draft?: boolean
  work_in_progress?: boolean
  author?: { id?: number | null; username?: string | null } | null
  head_pipeline?: { status?: string | null } | null
  description: string | null
}

export type GitLabNote = {
  id: number
  body: string
  system?: boolean
  author: { id: number; username: string }
  position?: { new_path?: string | null; old_path?: string | null; new_line?: number | null; old_line?: number | null } | null
}

export class GitLabClient {
  private readonly api: string
  private readonly token: string
  private readonly fetchFn: typeof fetch
  private readonly timeoutMs: number
  private readonly retryBaseMs: number
  /**
   * The bot user, once any `currentUser()` call has succeeded (at boot, or the admin status page). The webhook
   * reads only this cache and never calls GitLab itself.
   */
  botUser: { id: number; username: string } | null = null

  constructor(opts: GitLabClientOptions) {
    this.api = `${opts.baseUrl.replace(/\/+$/, '')}/api/v4`
    this.token = opts.token
    this.timeoutMs = opts.timeoutMs ?? 10_000
    this.fetchFn = opts.fetch ?? outboundFetch(opts.policy, { timeoutMs: this.timeoutMs, maxBytes: MAX_RESPONSE_BYTES })
    this.retryBaseMs = opts.retryBaseMs ?? 500
  }

  private async request<T>(method: string, path: string, body?: unknown, opts: { text?: boolean } = {}): Promise<T> {
    const url = `${this.api}${path}`
    for (let attempt = 0; ; attempt++) {
      let res: Response | null = null
      let refused: string | null = null
      try {
        res = await this.fetchFn(url, {
          method,
          headers: {
            'PRIVATE-TOKEN': this.token,
            accept: opts.text ? 'text/plain' : 'application/json',
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        })
      } catch (err) {
        // Network failure or timeout: the underlying error may embed the URL, so it is dropped. An outbound refusal
        // keeps its short code (no address or URL in it); it is never retried.
        res = null
        if (err instanceof OutboundError && err.code !== 'timeout' && err.code !== 'connect_failed' && err.code !== 'dns_failed') refused = err.code
      }
      if (refused) throw new GitLabError(`GitLab ${method} request refused by the outbound rules (${refused})`, null, 'unavailable')
      if (res && res.ok) {
        if (res.status === 204) return undefined as T
        if (opts.text) return (await res.text()) as T
        try {
          return (await res.json()) as T
        } catch {
          throw new GitLabError('GitLab returned an unreadable response', res.status, 'unavailable')
        }
      }
      const status = res ? res.status : null
      const code = status === null ? 'unavailable' : codeFor(status)
      // POST is not idempotent: a 5xx/timeout may have succeeded server-side, so only 429 (never processed) is retried.
      // Nor is DELETE (1.110.0): a branch recreated after a delete that did go through must not be deleted blindly.
      const retryable = method === 'POST' || method === 'DELETE' ? status === 429 : code === 'unavailable'
      if (retryable && attempt < MAX_RETRIES) {
        const wait = (res && retryAfterMs(res)) ?? this.retryBaseMs * 2 ** attempt
        await res?.body?.cancel().catch(() => {})
        await sleep(wait)
        continue
      }
      await res?.body?.cancel().catch(() => {})
      throw new GitLabError(
        status === null ? `GitLab ${method} request failed (network or timeout)` : `GitLab ${method} request failed with status ${status}`,
        status,
        code,
      )
    }
  }

  private proj(id: number | string): string {
    return encodeURIComponent(String(id))
  }

  async currentUser(): Promise<{ id: number; username: string }> {
    const u = await this.request<{ id: number; username: string }>('GET', '/user')
    this.botUser = { id: u.id, username: u.username }
    return u
  }

  getProject(pathOrId: string | number): Promise<{ id: number; path_with_namespace: string; web_url: string; default_branch: string | null; visibility?: string }> {
    return this.request('GET', `/projects/${this.proj(pathOrId)}`)
  }

  /**
   * Projects the token's user is a member of, most recently active first (the repository picker). `more` is a
   * guess from a full page; GitLab's total headers are not relied on (they are dropped on large instances).
   */
  async searchProjects(q: { search: string; page: number; perPage?: number }): Promise<{
    items: { id: number; path_with_namespace: string; web_url: string; default_branch: string | null; last_activity_at: string | null }[]
    more: boolean
  }> {
    const per = q.perPage ?? 20
    const params = new URLSearchParams({ membership: 'true', simple: 'true', order_by: 'last_activity_at', per_page: String(per), page: String(q.page) })
    if (q.search) params.set('search', q.search)
    const items = await this.request<{ id: number; path_with_namespace: string; web_url: string; default_branch?: string | null; last_activity_at?: string | null }[]>(
      'GET',
      `/projects?${params.toString()}`,
    )
    return {
      items: items.map((p) => ({ id: p.id, path_with_namespace: p.path_with_namespace, web_url: p.web_url, default_branch: p.default_branch ?? null, last_activity_at: p.last_activity_at ?? null })),
      more: items.length === per,
    }
  }

  /**
   * Every available environment (Yoda Reporter URL mapping), page by page. Null when the list is cut off at
   * `maxPages` (the caller then must not treat it as complete).
   */
  async listEnvironments(projectId: number, maxPages = 20): Promise<{ id: number; name: string; external_url: string | null; tier: string | null }[] | null> {
    type Env = { id: number; name: string; external_url: string | null; tier: string | null }
    const out: Env[] = []
    for (let page = 1; page <= maxPages; page++) {
      const batch = await this.request<Env[]>('GET', `/projects/${this.proj(projectId)}/environments?states=available&per_page=100&page=${page}`)
      out.push(...batch)
      if (batch.length < 100) return out
    }
    return null
  }

  /** The merge base of two commits (`repository/merge_base`): its full id. */
  /** The failed jobs of a pipeline (`scope[]=failed`), at most `max`. */
  pipelineFailedJobs(projectId: number, pipelineId: number, max = 5): Promise<{ id: number; name: string; stage?: string; web_url?: string }[]> {
    return this.request('GET', `/projects/${this.proj(projectId)}/pipelines/${encodeURIComponent(String(pipelineId))}/jobs?scope[]=failed&per_page=${Math.min(20, max)}`)
  }

  /** A job's log (`jobs/:id/trace`), as text. */
  jobTrace(projectId: number, jobId: number): Promise<string> {
    return this.request('GET', `/projects/${this.proj(projectId)}/jobs/${encodeURIComponent(String(jobId))}/trace`, undefined, { text: true })
  }

  async mergeBase(projectId: number, a: string, b: string): Promise<string> {
    const q = `refs[]=${encodeURIComponent(a)}&refs[]=${encodeURIComponent(b)}`
    return (await this.request<{ id: string }>('GET', `/projects/${this.proj(projectId)}/repository/merge_base?${q}`)).id
  }

  /** A repository file at `ref` (base64 content; `repository/files`). */
  /** One directory of the repository tree (not recursive), one page of up to 100 entries. */
  listTree(projectId: number, path: string, ref: string, perPage = 100): Promise<{ path: string; type: string }[]> {
    const q = new URLSearchParams({ ref, per_page: String(Math.min(100, perPage)) })
    if (path) q.set('path', path)
    return this.request('GET', `/projects/${this.proj(projectId)}/repository/tree?${q}`)
  }

  /** Code search in a project (`scope=blobs`): matching fragments with their path and first line. */
  searchBlobs(projectId: number, query: string, perPage = 20): Promise<{ path: string; startline?: number; data?: string }[]> {
    const q = new URLSearchParams({ scope: 'blobs', search: query, per_page: String(Math.min(100, perPage)) })
    return this.request('GET', `/projects/${this.proj(projectId)}/search?${q}`)
  }

  getFile(projectId: number, path: string, ref: string): Promise<{ content: string; size?: number }> {
    return this.request('GET', `/projects/${this.proj(projectId)}/repository/files/${encodeURIComponent(path)}?ref=${encodeURIComponent(ref)}`)
  }

  /** An environment's last deployment, when it has one. */
  async lastDeployment(projectId: number, envId: number): Promise<{ ref: string; sha: string; status: string; deployedAt: Date } | null> {
    const env = await this.request<{
      last_deployment?: { ref: string; sha: string; status: string; created_at: string; updated_at?: string | null; deployable?: { finished_at?: string | null } | null } | null
    }>('GET', `/projects/${this.proj(projectId)}/environments/${encodeURIComponent(String(envId))}`)
    const d = env.last_deployment
    if (!d) return null
    const at = new Date(d.deployable?.finished_at ?? d.updated_at ?? d.created_at)
    return { ref: d.ref, sha: d.sha, status: d.status, deployedAt: Number.isNaN(at.getTime()) ? new Date(d.created_at) : at }
  }

  createIssue(projectId: number, input: { title: string; description: string }): Promise<{ iid: number; web_url: string; description: string }> {
    return this.request('POST', `/projects/${this.proj(projectId)}/issues`, input)
  }

  /**
   * Opens an MR (a POST: retried only on 429). GitLab answers 409 when an open MR already exists for the source
   * branch; that MR is looked up and returned, so the call is idempotent.
   */
  async createMergeRequest(
    projectId: number,
    input: { sourceBranch: string; targetBranch: string; title: string; description: string; removeSourceBranch: true },
  ): Promise<{ iid: number; webUrl: string; state: string; sha: string | null }> {
    // `sha`: the source branch's head when GitLab answers (the webhook that also carries it is never retried).
    type Mr = { iid: number; web_url: string; state: string; sha?: string | null }
    const base = `/projects/${this.proj(projectId)}/merge_requests`
    try {
      const mr = await this.request<Mr>('POST', base, {
        source_branch: input.sourceBranch,
        target_branch: input.targetBranch,
        title: input.title,
        description: input.description,
        remove_source_branch: input.removeSourceBranch,
      })
      return { iid: mr.iid, webUrl: mr.web_url, state: mr.state, sha: mr.sha ?? null }
    } catch (err) {
      if (!(err instanceof GitLabError) || err.status !== 409) throw err
      const open = await this.request<Mr[]>('GET', `${base}?source_branch=${encodeURIComponent(input.sourceBranch)}&state=opened&per_page=1`)
      const mr = open[0]
      if (!mr) throw err
      return { iid: mr.iid, webUrl: mr.web_url, state: mr.state, sha: mr.sha ?? null }
    }
  }

  getIssue(projectId: number, iid: number): Promise<{ iid: number; title?: string; description: string | null; web_url: string; state: string }> {
    return this.request('GET', `/projects/${this.proj(projectId)}/issues/${iid}`)
  }

  /** Open issues, newest first (request triage phase C: the bulk import into the inbox). */
  listOpenIssues(projectId: number, q: { search: string; page: number; perPage: number }): Promise<{ iid: number; title: string; description: string | null; web_url: string }[]> {
    const search = q.search.trim() ? `&search=${encodeURIComponent(q.search.trim())}` : ''
    return this.request('GET', `/projects/${this.proj(projectId)}/issues?state=opened&order_by=created_at&sort=desc&per_page=${q.perPage}&page=${q.page}${search}`)
  }

  /** A merge request's head commit and changed paths (`/diffs`, paged; refused over `max` files). */
  async mergeRequestFiles(projectId: number, iid: number, max: number): Promise<{ headSha: string; files: string[] }> {
    const base = `/projects/${this.proj(projectId)}/merge_requests/${iid}`
    const mr = await this.request<{ sha?: string | null; diff_refs?: { head_sha?: string | null } | null }>('GET', base)
    const headSha = mr.diff_refs?.head_sha ?? mr.sha ?? null
    if (!headSha) throw new GitLabError('merge request has no head commit', 404, 'not_found')
    const files = new Set<string>()
    for (let page = 1; page <= 20; page++) {
      const diffs = await this.request<{ old_path: string; new_path: string }[]>('GET', `${base}/diffs?per_page=100&page=${page}`)
      for (const d of diffs) {
        files.add(d.old_path)
        files.add(d.new_path)
      }
      if (files.size > max) throw new GitLabError('too many files', 400, 'bad_request')
      if (diffs.length < 100) return { headSha, files: [...files] }
    }
    throw new GitLabError('too many files', 400, 'bad_request')
  }

  /** A protected branch's rules, or null when the branch is not protected. */
  async protectedBranch(projectId: number, name: string): Promise<{ allow_force_push?: boolean } | null> {
    try {
      return await this.request('GET', `/projects/${this.proj(projectId)}/protected_branches/${encodeURIComponent(name)}`)
    } catch (err) {
      if (err instanceof GitLabError && err.status === 404) return null
      throw err
    }
  }

  /** A protected environment's rules (deploy access and approvals), or null when it is not protected. */
  async protectedEnvironment(
    projectId: number,
    name: string,
  ): Promise<{ required_approval_count?: number | null; approval_rules?: { required_approvals?: number | null }[] | null } | null> {
    try {
      return await this.request('GET', `/projects/${this.proj(projectId)}/protected_environments/${encodeURIComponent(name)}`)
    } catch (err) {
      if (err instanceof GitLabError && err.status === 404) return null
      throw err
    }
  }

  /** A merge request with its target, conflict flag and commits behind its target (large projects §4.3). */
  mergeRequestHealth(projectId: number, iid: number): Promise<{ target_branch: string; source_branch: string; has_conflicts?: boolean; detailed_merge_status?: string; merge_status?: string; diverged_commits_count?: number | null; sha?: string | null; state: string; head_pipeline?: { status?: string | null; sha?: string | null } | null }> {
    return this.request('GET', `/projects/${this.proj(projectId)}/merge_requests/${iid}?include_diverged_commits_count=true`)
  }

  /** Opens a merge request (no source removal) and returns it; used to merge a target into an item branch (D4). */
  openUpdateMergeRequest(projectId: number, input: { sourceBranch: string; targetBranch: string; title: string }): Promise<{ iid: number }> {
    return this.request('POST', `/projects/${this.proj(projectId)}/merge_requests`, {
      source_branch: input.sourceBranch,
      target_branch: input.targetBranch,
      title: input.title,
      remove_source_branch: false,
      squash: false,
    })
  }

  closeMergeRequest(projectId: number, iid: number): Promise<unknown> {
    return this.request('PUT', `/projects/${this.proj(projectId)}/merge_requests/${iid}`, { state_event: 'close' })
  }

  /** Merges a merge request (at `sha` when given); GitLab's approval rules and protected branches apply. */
  mergeMergeRequest(projectId: number, iid: number, input: { sha?: string | null; removeSource: boolean }): Promise<{ state: string; merge_commit_sha?: string | null; sha?: string | null }> {
    return this.request('PUT', `/projects/${this.proj(projectId)}/merge_requests/${iid}/merge`, {
      ...(input.sha ? { sha: input.sha } : {}),
      should_remove_source_branch: input.removeSource,
      squash: false,
    })
  }

  async createBranch(projectId: number, branch: string, ref: string): Promise<{ created: boolean }> {
    try {
      await this.request('POST', `/projects/${this.proj(projectId)}/repository/branches?branch=${encodeURIComponent(branch)}&ref=${encodeURIComponent(ref)}`)
      return { created: true }
    } catch (err) {
      if (err instanceof GitLabError && err.status === 400) {
        // "Branch already exists" is the usual 400: check it is there.
        await this.request('GET', `/projects/${this.proj(projectId)}/repository/branches/${encodeURIComponent(branch)}`)
        return { created: false }
      }
      throw err
    }
  }

  /** 1.110.0: deletes a branch (GitLab refuses a protected or the default branch). */
  async deleteBranch(projectId: number, branch: string): Promise<void> {
    await this.request('DELETE', `/projects/${this.proj(projectId)}/repository/branches/${encodeURIComponent(branch)}`)
  }

  createTag(projectId: number, tag: string, ref: string, message: string): Promise<{ commit?: { id?: string } | null }> {
    return this.request('POST', `/projects/${this.proj(projectId)}/repository/tags`, { tag_name: tag, ref, message })
  }

  getBranch(projectId: number, branch: string): Promise<{ commit?: { id?: string } | null }> {
    return this.request('GET', `/projects/${this.proj(projectId)}/repository/branches/${encodeURIComponent(branch)}`)
  }

  compare(
    projectId: number,
    from: string,
    to: string,
    straight = true,
  ): Promise<{
    diffs?: { old_path: string; new_path: string; new_file?: boolean; deleted_file?: boolean; renamed_file?: boolean; diff?: string }[]
    commits?: { id: string; title?: string | null; author_name?: string | null; author_email?: string | null; committer_email?: string | null }[]
    compare_timeout?: boolean
  }> {
    return this.request('GET', `/projects/${this.proj(projectId)}/repository/compare?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&straight=${straight}`)
  }

  getTag(projectId: number, tag: string): Promise<{ commit?: { id?: string } | null }> {
    return this.request('GET', `/projects/${this.proj(projectId)}/repository/tags/${encodeURIComponent(tag)}`)
  }

  createRelease(projectId: number, input: { tag: string; name: string; description: string }): Promise<{ _links?: { self?: string } | null }> {
    return this.request('POST', `/projects/${this.proj(projectId)}/releases`, { tag_name: input.tag, name: input.name, description: input.description })
  }

  /** Approves a merge request (at `sha` when given: GitLab refuses if the head moved). */
  async approveMergeRequest(projectId: number, iid: number, sha: string | null): Promise<void> {
    await this.request('POST', `/projects/${this.proj(projectId)}/merge_requests/${iid}/approve`, sha ? { sha } : {})
  }

  async updateIssue(projectId: number, iid: number, input: { description: string }): Promise<void> {
    await this.request('PUT', `/projects/${this.proj(projectId)}/issues/${iid}`, input)
  }

  /** 1.67.0: a note on a merge request (links a work item's merge requests across repositories). */
  async addMergeRequestNote(projectId: number, iid: number, body: string): Promise<void> {
    await this.request('POST', `/projects/${this.proj(projectId)}/merge_requests/${iid}/notes`, { body })
  }

  async addIssueNote(projectId: number, iid: number, body: string): Promise<void> {
    await this.request('POST', `/projects/${this.proj(projectId)}/issues/${iid}/notes`, { body })
  }

  /**
   * Finds an issue whose description contains `q.contains`: GitLab's word search for `q.search` (a single
   * alphanumeric word, see `markerQuery`), then the bot's 50 most recent issues in the project (older markers
   * have no searchable word, and search indexes may lag). Matches are always confirmed in the body.
   */
  async findIssueByMarker(projectId: number, q: { search: string; contains: string }): Promise<{ iid: number; web_url: string; description: string } | null> {
    type Hit = { iid: number; web_url: string; description: string | null }
    const pick = (list: Hit[]) => {
      const hit = list.find((i) => (i.description ?? '').includes(q.contains))
      return hit ? { iid: hit.iid, web_url: hit.web_url, description: hit.description ?? '' } : null
    }
    const issues = `/projects/${this.proj(projectId)}/issues`
    const found = pick(await this.request<Hit[]>('GET', `${issues}?search=${encodeURIComponent(q.search)}&in=description&per_page=20`))
    if (found) return found
    return pick(await this.request<Hit[]>('GET', `${issues}?scope=created_by_me&order_by=created_at&sort=desc&per_page=50`))
  }

  /** Merge requests GitLab relates to the issue (closing or mentioning it), from any project the bot can see. */
  async relatedMergeRequests(projectId: number, iid: number): Promise<GitLabMergeRequest[]> {
    const list = await this.request<(Omit<GitLabMergeRequest, 'description'> & { description: string | null })[]>(
      'GET',
      `/projects/${this.proj(projectId)}/issues/${iid}/related_merge_requests?per_page=100`,
    )
    return list.map((m) => ({ ...m, description: m.description ?? '' }))
  }

  /* 1.47.0: importing a branch or merge request made outside Yoda. */

  /** One merge request with its author, target and head pipeline. */
  getMergeRequest(projectId: number, iid: number): Promise<GitLabMergeRequestFull> {
    return this.request('GET', `/projects/${this.proj(projectId)}/merge_requests/${iid}`)
  }

  /** Merge requests from `branch` into this project, newest first (at most 20). */
  mergeRequestsForBranch(projectId: number, branch: string): Promise<GitLabMergeRequestFull[]> {
    return this.request('GET', `/projects/${this.proj(projectId)}/merge_requests?source_branch=${encodeURIComponent(branch)}&order_by=updated_at&sort=desc&per_page=20`)
  }

  /** A branch with its protection (wildcard rules included) and its head commit. */
  /** 1.110.0: a commit's parents, first parent first. */
  async commitParents(projectId: number, sha: string): Promise<string[]> {
    const c = await this.request<{ parent_ids?: string[] | null }>('GET', `/projects/${this.proj(projectId)}/repository/commits/${encodeURIComponent(sha)}`)
    return (c.parent_ids ?? []).map((p) => p.toLowerCase())
  }

  /** 1.110.0: the iids of the open merge requests from (`source`) or into (`target`) a branch, at most 100. */
  async openMergeRequestsOn(projectId: number, branch: string, side: 'source' | 'target'): Promise<number[]> {
    const rows = await this.request<{ iid: number }[]>('GET', `/projects/${this.proj(projectId)}/merge_requests?state=opened&${side}_branch=${encodeURIComponent(branch)}&per_page=100`)
    return rows.map((r) => r.iid)
  }

  branchDetail(projectId: number, branch: string): Promise<{ name: string; protected?: boolean; commit?: { id?: string; author_name?: string | null } | null }> {
    return this.request('GET', `/projects/${this.proj(projectId)}/repository/branches/${encodeURIComponent(branch)}`)
  }

  /** Branch names matching `search` (at most `max`, one page). */
  async searchBranches(projectId: number, search: string, max: number): Promise<string[]> {
    const rows = await this.request<{ name: string }[]>('GET', `/projects/${this.proj(projectId)}/repository/branches?per_page=${Math.min(100, max)}${search ? `&search=${encodeURIComponent(search)}` : ''}`)
    return rows.map((r) => r.name).slice(0, max)
  }

  /** A merge request's notes (system notes included; the caller drops them), oldest first, up to `max`. */
  async mergeRequestNotes(projectId: number, iid: number, max: number): Promise<GitLabNote[]> {
    const out: GitLabNote[] = []
    for (let page = 1; out.length < max && page <= 10; page++) {
      const rows = await this.request<GitLabNote[]>('GET', `/projects/${this.proj(projectId)}/merge_requests/${iid}/notes?sort=asc&order_by=created_at&per_page=100&page=${page}`)
      out.push(...rows)
      if (rows.length < 100) break
    }
    return out.slice(0, max)
  }

  async importIssue(projectId: number, iid: number): Promise<{ title: string; description: string; web_url: string; iid: number }> {
    const i = await this.request<{ title: string; description: string | null; web_url: string; iid: number }>(
      'GET',
      `/projects/${this.proj(projectId)}/issues/${iid}`,
    )
    return { title: i.title, description: i.description ?? '', web_url: i.web_url, iid: i.iid }
  }
}
