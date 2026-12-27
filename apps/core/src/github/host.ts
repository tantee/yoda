import type { PipelineStatus } from '@yoda/shared'
import { decodeFile, FAILED_LOG_CHARS, logTail, READ_FILE_MAX_BYTES, type HostFailedCheck, type CodeHost, type HostChangeRequest, type HostDeployment, type HostEnvironment, type HostIssue, type HostRepo, type HostRepoRef, type OpenChangeRequest, type HostTreeEntry, type HostCodeHit, type ProductionProtection, type HostChangeRequestHealth, type HostDiffFile, type HostCompare, type HostBranch, type HostReviewNote, type BranchUpdate, emailsOf } from '../code-hosts/host.js'
import { CORE_PERMISSIONS, GitHubError, type GitHubAs, type GitHubClient } from './client.js'

/**
 * The `CodeHost` adapter for GitHub (docs/design/code-hosts-proposal.md §4.2). Repos are addressed by `owner/repo`
 * and matched by repository id. A GitHub App reaches a repo through the installation stored with it (or found by
 * `GET /repos/{owner}/{repo}/installation` when the repo is linked); a token connection uses its token everywhere.
 */

type GhRepo = { id: number; full_name: string; html_url: string; default_branch?: string | null; pushed_at?: string | null; size?: number; private?: boolean; visibility?: string }
type GhIssue = { number: number; html_url: string; title: string; body?: string | null; pull_request?: unknown; user?: { login?: string } | null; repository_url?: string }
type GhPull = {
  number: number
  html_url: string
  title: string
  body?: string | null
  state: string
  merged_at?: string | null
  merged?: boolean
  merge_commit_sha?: string | null
  draft?: boolean
  head: { ref: string; sha: string; repo?: { id: number } | null }
  base: { ref: string; repo: { id: number } }
  user?: { login?: string | null; id?: number | null } | null
}
type GhCheckRun = { status: string; conclusion: string | null; name?: string; html_url?: string | null; output?: { title?: string | null; summary?: string | null; text?: string | null } | null }
type GhStatus = { state: string }

/** `owner/repo`, each segment GitHub's characters, never `.` or `..` (a URL parser would collapse those). */
export const GITHUB_REPO_PATH = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

/**
 * A person's words for GitHub's issue search, kept to plain words: every qualifier (`repo:`, `org:`, `user:`, `is:`, …,
 * negated or quoted), the boolean operators and brackets are dropped, so the search cannot reach past the linked
 * repository (the caller adds `repo:` itself).
 */
export function issueSearchWords(search: string): string {
  return search
    .replace(/[()]/g, ' ')
    .split(/\s+/)
    .filter((w) => w && !w.includes(':') && !/^(OR|AND|NOT)$/.test(w))
    .join(' ')
    .slice(0, 200)
    .trim()
}

/** A repo path for a URL; anything but `owner/repo` (a `..` that would climb out of `/repos/`) is refused. */
const enc = (path: string) => {
  if (!GITHUB_REPO_PATH.test(path) || path.split('/').some((seg) => seg === '.' || seg === '..')) throw new GitHubError('not a repository path', 404, 'not_found')
  return path.split('/').map(encodeURIComponent).join('/')
}

/** Only for reading repository metadata (finding a repo, listing an installation's repos). */
const METADATA_ONLY = { metadata: 'read' }

/** A pull request as Yoda reads it: merged is its own state; drafts count as opened (D6). */
export function changeRequestOf(p: GhPull): HostChangeRequest {
  return {
    repoExternalId: p.base.repo.id,
    number: p.number,
    title: p.title,
    url: p.html_url,
    state: p.merged_at || p.merged ? 'merged' : p.state === 'open' ? 'opened' : 'closed',
    sourceBranch: p.head.ref,
    body: p.body ?? '',
    sourceRepoExternalId: p.head.repo?.id ?? null,
    headSha: p.head.sha ?? null,
    // Before the merge GitHub's merge_commit_sha is a test merge that never lands: only a merged one counts.
    mergeCommitSha: p.merged_at || p.merged ? (p.merge_commit_sha ?? null) : null,
    mergedAt: p.merged_at ?? null,
    draft: !!p.draft,
    author: p.user?.login ?? null,
    authorId: p.user?.id ?? null,
    targetBranch: p.base.ref,
  }
}

/**
 * GitHub checks and commit statuses of one commit as one pipeline state (§4.4): nothing → `none`; anything still
 * running → `running` (`pending` when nothing has started); any failure → `failed`; a cancel without failures →
 * `canceled`; otherwise `success`. Every check counts, required or not (D8).
 */
export function aggregateChecks(runs: GhCheckRun[], statuses: GhStatus[]): PipelineStatus {
  if (!runs.length && !statuses.length) return 'none'
  const failedRun = runs.some((r) => r.status === 'completed' && ['failure', 'timed_out', 'action_required', 'startup_failure'].includes(r.conclusion ?? ''))
  const failedStatus = statuses.some((s) => s.state === 'failure' || s.state === 'error')
  if (failedRun || failedStatus) return 'failed'
  const started = runs.some((r) => r.status === 'in_progress')
  const waiting = runs.some((r) => r.status !== 'completed') || statuses.some((s) => s.state === 'pending')
  if (started) return 'running'
  if (waiting) return 'pending'
  if (runs.some((r) => r.conclusion === 'cancelled')) return 'canceled'
  return 'success'
}

export class GitHubHost implements CodeHost {
  readonly type = 'github' as const
  private me: { id: number; login: string } | null
  private readonly envCache = new Map<string, HostDeployment | null>()

  constructor(
    readonly client: GitHubClient,
    private readonly opts: {
      /** App connections: the App's slug (its bot is `<slug>[bot]`) and its installations (the repository picker). */
      appSlug?: string | null
      installations?: number[]
      /** The bot user a test or status check saw (webhooks read it; nothing here fetches it for them). */
      bot?: { id: number; login: string } | null
    } = {},
  ) {
    this.me = opts.bot ?? null
  }

  /** App connections: the installations the repository picker scans (from `code_host_installations`). */
  setInstallations(ids: number[]): this {
    this.opts.installations = ids
    return this
  }

  /**
   * How a call for this repo authenticates (App connections): its installation's token, narrowed to this one
   * repository and core's permissions (§5.4); undefined for token connections.
   */
  private as(repo: HostRepoRef | null): GitHubAs | undefined {
    if (!this.client.isApp) return undefined
    if (!repo?.installationId) throw new GitHubError('GitHub App repo without an installation', null, 'forbidden')
    return { installation: repo.installationId, repositoryIds: [repo.externalId] }
  }

  /**
   * Phase C writes (update branch, merge, branch, tag, release) need `contents: write`, which core's narrowed token
   * never carries: these calls ask for it on top of `CORE_PERMISSIONS`, for that one repository only.
   */
  private asWrite(repo: HostRepoRef): GitHubAs | undefined {
    const a = this.as(repo)
    return a && typeof a === 'object' ? { ...a, permissions: { ...CORE_PERMISSIONS, contents: 'write' } } : a
  }

  /** The App's bot login, `<slug>[bot]` (from the connection, else `GET /app`, the one call the App JWT may make). */
  private async botLogin(): Promise<string> {
    if (this.me) return this.me.login
    const slug = this.opts.appSlug ?? (await this.client.request<{ slug: string }>('GET', '/app', undefined, { as: 'app' })).data.slug
    return `${slug}[bot]`
  }

  /**
   * Who the credential acts as. An App's bot user id is read with an installation token (GitHub accepts the App
   * JWT on `/app` endpoints only): the given repo's installation, else the first known one.
   */
  async whoami(repo?: HostRepoRef) {
    if (this.me) return this.me
    if (this.client.isApp) {
      const login = await this.botLogin()
      const installation = repo?.installationId ?? this.opts.installations?.[0]
      if (!installation) throw new GitHubError('GitHub App not installed anywhere yet', null, 'forbidden')
      const user = (await this.client.request<{ id: number }>('GET', `/users/${encodeURIComponent(login)}`, undefined, { as: { installation, permissions: METADATA_ONLY } })).data
      this.me = { id: user.id, login }
    } else {
      const u = (await this.client.request<{ id: number; login: string }>('GET', '/user')).data
      this.me = { id: u.id, login: u.login }
    }
    return this.me
  }

  private repoOf(r: GhRepo, installationId: number | null): HostRepo {
    return {
      externalId: r.id,
      path: r.full_name,
      webUrl: r.html_url,
      // An empty repo (size 0, never pushed) has no branch yet, whatever its default is set to.
      defaultBranch: r.size === 0 && !r.pushed_at ? null : (r.default_branch ?? null),
      lastActivityAt: r.pushed_at ?? null,
      installationId,
    }
  }

  async getRepo(pathOrId: string | number): Promise<HostRepo> {
    const path = typeof pathOrId === 'number' ? null : pathOrId.replace(/^\/+|\/+$/g, '')
    let installationId: number | null = null
    if (this.client.isApp) {
      const where = path ? `/repos/${enc(path)}/installation` : `/repositories/${Number(pathOrId)}/installation`
      // Not installed on that repo's account (or not given that repo): GitHub answers 404.
      installationId = (await this.client.request<{ id: number }>('GET', where, undefined, { as: 'app' })).data.id
    }
    const as = installationId ? { installation: installationId, permissions: METADATA_ONLY } : undefined
    const r = (await this.client.request<GhRepo>('GET', path ? `/repos/${enc(path)}` : `/repositories/${Number(pathOrId)}`, undefined, { as })).data
    return this.repoOf(r, installationId)
  }

  async searchRepos(q: { search: string; page: number }): Promise<{ items: HostRepo[]; more: boolean }> {
    const term = q.search.trim().toLowerCase()
    const all: HostRepo[] = []
    // Up to 300 repos per source are scanned, filtered by name here (GitHub's search API is rate limited hard).
    const scan = async (fetchPage: (page: number) => Promise<{ repos: GhRepo[]; inst: number | null }>) => {
      for (let page = 1; page <= 3; page++) {
        const { repos, inst } = await fetchPage(page)
        for (const r of repos) if (!term || r.full_name.toLowerCase().includes(term)) all.push(this.repoOf(r, inst))
        if (repos.length < 100) break
      }
    }
    if (this.client.isApp) {
      for (const inst of this.opts.installations ?? []) {
        await scan(async (page) => ({
          repos: (await this.client.request<{ repositories: GhRepo[] }>('GET', `/installation/repositories?per_page=100&page=${page}`, undefined, { as: { installation: inst, permissions: METADATA_ONLY } })).data.repositories,
          inst,
        }))
      }
    } else {
      await scan(async (page) => ({
        repos: (await this.client.request<GhRepo[]>('GET', `/user/repos?per_page=100&page=${page}&sort=pushed&affiliation=owner,collaborator,organization_member`)).data,
        inst: null,
      }))
    }
    all.sort((a, b) => (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''))
    const per = 20
    return { items: all.slice((q.page - 1) * per, q.page * per), more: all.length > q.page * per }
  }

  private issueOf(i: GhIssue): HostIssue {
    return { number: i.number, url: i.html_url, title: i.title, body: i.body ?? '' }
  }

  async createIssue(repo: HostRepoRef, input: { title: string; body: string }) {
    return this.issueOf((await this.client.request<GhIssue>('POST', `/repos/${enc(repo.path)}/issues`, input, { as: this.as(repo) })).data)
  }

  async getIssue(repo: HostRepoRef, n: number) {
    const i = (await this.client.request<GhIssue>('GET', `/repos/${enc(repo.path)}/issues/${n}`, undefined, { as: this.as(repo) })).data
    // Issues and pull requests share numbers; a pull request is not an issue here.
    if (i.pull_request) throw new GitHubError('not an issue', 404, 'not_found')
    return this.issueOf(i)
  }

  /** Open issues (not pull requests), newest first; with `search`, GitHub's issue search in the repository. */
  async listOpenIssues(repo: HostRepoRef, q: { search: string; page: number }) {
    const per = 20
    const words = issueSearchWords(q.search)
    if (words) {
      enc(repo.path)
      const query = `repo:${repo.path} is:issue is:open ${words}`
      const found = (await this.client.request<{ items: GhIssue[]; total_count: number }>('GET', `/search/issues?q=${encodeURIComponent(query)}&sort=created&order=desc&per_page=${per}&page=${q.page}`, undefined, { as: this.as(repo) })).data
      // Only this repository's issues, whatever the search matched.
      const own = (i: GhIssue) => !!i.repository_url && i.repository_url.toLowerCase().endsWith(`/repos/${repo.path.toLowerCase()}`)
      return { items: found.items.filter((i) => !i.pull_request && own(i)).map((i) => this.issueOf(i)), more: found.total_count > q.page * per }
    }
    // The list counts pull requests too: one more than a page says whether another page follows.
    const list = (await this.client.request<GhIssue[]>('GET', `/repos/${enc(repo.path)}/issues?state=open&sort=created&direction=desc&per_page=${per}&page=${q.page}`, undefined, { as: this.as(repo) })).data
    return { items: list.filter((i) => !i.pull_request).map((i) => this.issueOf(i)), more: list.length === per }
  }

  async updateIssueBody(repo: HostRepoRef, n: number, body: string) {
    await this.client.request('PATCH', `/repos/${enc(repo.path)}/issues/${n}`, { body }, { as: this.as(repo) })
  }

  async addIssueComment(repo: HostRepoRef, n: number, body: string) {
    await this.client.request('POST', `/repos/${enc(repo.path)}/issues/${n}/comments`, { body }, { as: this.as(repo) })
  }

  /** A pull request's conversation is its issue's comments. */
  async commentOnChangeRequest(repo: HostRepoRef, n: number, body: string) {
    await this.client.request('POST', `/repos/${enc(repo.path)}/issues/${n}/comments`, { body }, { as: this.as(repo) })
  }

  /** Among the bot's 50 most recent issues in the repo (a lost create response); the marker is confirmed in the body. */
  async findIssueByMarker(repo: HostRepoRef, q: { search: string; contains: string }) {
    const login = this.client.isApp ? await this.botLogin() : (await this.whoami()).login
    const list = (
      await this.client.request<GhIssue[]>(
        'GET',
        `/repos/${enc(repo.path)}/issues?creator=${encodeURIComponent(login)}&state=all&sort=created&direction=desc&per_page=50`,
        undefined,
        { as: this.as(repo) },
      )
    ).data
    const hit = list.find((i) => !i.pull_request && (i.body ?? '').includes(q.contains))
    return hit ? this.issueOf(hit) : null
  }

  /** Pull requests of this repo that reference the issue (its timeline's cross-references). */
  async relatedChangeRequests(repo: HostRepoRef, issue: number): Promise<HostChangeRequest[]> {
    type Ev = { event?: string; source?: { issue?: { number: number; pull_request?: unknown; repository?: { id: number } } } }
    const timeline = (await this.client.request<Ev[]>('GET', `/repos/${enc(repo.path)}/issues/${issue}/timeline?per_page=100`, undefined, { as: this.as(repo) })).data
    const numbers = new Set<number>()
    for (const e of timeline) {
      const src = e.source?.issue
      if (e.event === 'cross-referenced' && src?.pull_request && (!src.repository || src.repository.id === repo.externalId)) numbers.add(src.number)
    }
    const out: HostChangeRequest[] = []
    for (const n of [...numbers].slice(0, 20)) out.push(await this.getChangeRequest(repo, n))
    return out
  }

  readChangeRequest(repo: HostRepoRef, n: number): Promise<HostChangeRequest> {
    return this.getChangeRequest(repo, n)
  }

  async getChangeRequest(repo: HostRepoRef, n: number): Promise<HostChangeRequest> {
    return changeRequestOf((await this.client.request<GhPull>('GET', `/repos/${enc(repo.path)}/pulls/${n}`, undefined, { as: this.as(repo) })).data)
  }

  /** An approving review (at `sha` when given). GitHub refuses one on the account's own pull request. */
  async approveChangeRequest(repo: HostRepoRef, n: number, sha: string | null): Promise<void> {
    await this.client.request('POST', `/repos/${enc(repo.path)}/pulls/${n}/reviews`, { event: 'APPROVE', ...(sha ? { commit_id: sha } : {}), body: 'Approved in Yoda (infra change plan).' }, { as: this.as(repo) })
  }

  /** Branch protection (no force push) and the environment's required reviewers (a reviewer rule counts as one approval). */
  async productionProtection(repo: HostRepoRef, input: { environment: string; branch: string }): Promise<ProductionProtection> {
    const get = async <T>(path: string): Promise<T | null> => {
      try {
        return (await this.client.request<T>('GET', `/repos/${enc(repo.path)}/${path}`, undefined, { as: this.as(repo) })).data
      } catch (err) {
        if (err instanceof GitHubError && err.status === 404) return null
        throw err
      }
    }
    const [branch, env] = await Promise.all([
      get<{ allow_force_pushes?: { enabled?: boolean } }>(`branches/${encodeURIComponent(input.branch)}/protection`),
      get<{ protection_rules?: { type: string; reviewers?: unknown[] }[] }>(`environments/${encodeURIComponent(input.environment)}`),
    ])
    const reviewers = (env?.protection_rules ?? []).some((r) => r.type === 'required_reviewers' && (r.reviewers?.length ?? 0) > 0)
    return { branchProtected: !!branch && !branch.allow_force_pushes?.enabled, environmentProtected: (env?.protection_rules?.length ?? 0) > 0, requiredApprovals: reviewers ? 1 : 0 }
  }

  /** Opens the pull request; GitHub's 422 "already exists" returns the open one for that branch (idempotent). */
  async openChangeRequest(repo: HostRepoRef, input: OpenChangeRequest) {
    const base = `/repos/${enc(repo.path)}/pulls`
    try {
      const p = (await this.client.request<GhPull>('POST', base, { title: input.title, body: input.body, head: input.sourceBranch, base: input.targetBranch, ...(input.draft ? { draft: true } : {}) }, { as: this.as(repo) })).data
      const cr = changeRequestOf(p)
      return { number: cr.number, url: cr.url, state: cr.state, headSha: cr.headSha }
    } catch (err) {
      if (!(err instanceof GitHubError) || err.status !== 422 || !/already exists/i.test((err as GitHubError & { reason?: string }).reason ?? '')) throw err
      const owner = repo.path.split('/')[0]!
      const open = (await this.client.request<GhPull[]>('GET', `${base}?head=${encodeURIComponent(`${owner}:${input.sourceBranch}`)}&state=open&per_page=1`, undefined, { as: this.as(repo) })).data
      const p = open[0]
      if (!p) throw err
      const cr = changeRequestOf(p)
      return { number: cr.number, url: cr.url, state: cr.state, headSha: cr.headSha }
    }
  }

  async checksStatus(repo: HostRepoRef, sha: string): Promise<PipelineStatus> {
    const as = this.as(repo)
    const runs = (await this.client.request<{ check_runs: GhCheckRun[] }>('GET', `/repos/${enc(repo.path)}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100`, undefined, { as })).data.check_runs
    const combined = (await this.client.request<{ statuses: GhStatus[] }>('GET', `/repos/${enc(repo.path)}/commits/${encodeURIComponent(sha)}/status?per_page=100`, undefined, { as })).data.statuses
    return aggregateChecks(runs ?? [], combined ?? [])
  }

  /** The commit's failed check runs with their output (GitHub keeps Actions logs in zip archives; the output is what it says). */
  async failedChecks(repo: HostRepoRef, at: { pipelineId: number | null; sha: string | null }, maxJobs = 3): Promise<HostFailedCheck[]> {
    if (!at.sha) return []
    const as = this.as(repo)
    const runs = (await this.client.request<{ check_runs: GhCheckRun[] }>('GET', `/repos/${enc(repo.path)}/commits/${encodeURIComponent(at.sha)}/check-runs?per_page=100`, undefined, { as })).data.check_runs ?? []
    return runs
      .filter((r) => r.conclusion === 'failure' || r.conclusion === 'timed_out')
      .slice(0, maxJobs)
      .map((r) => ({
        name: r.name ?? 'check',
        url: r.html_url ?? null,
        log: logTail([r.output?.title, r.output?.summary, r.output?.text].filter(Boolean).join('\n'), FAILED_LOG_CHARS),
      }))
  }

  /**
   * Environments, each with its latest successful deployment: GitHub keeps the URL on the deployment status
   * (`environment_url`), and `production_environment` marks a production one.
   */
  async listEnvironments(repo: HostRepoRef): Promise<HostEnvironment[] | null> {
    const as = this.as(repo)
    type Env = { name: string }
    type Dep = { id: number; ref: string; sha: string; production_environment?: boolean; created_at: string }
    type St = { state: string; environment_url?: string | null; created_at: string }
    const envs = (await this.client.request<{ total_count: number; environments: Env[] }>('GET', `/repos/${enc(repo.path)}/environments?per_page=100`, undefined, { as })).data
    const out: HostEnvironment[] = []
    for (const e of envs.environments ?? []) {
      const deps = (await this.client.request<Dep[]>('GET', `/repos/${enc(repo.path)}/deployments?environment=${encodeURIComponent(e.name)}&per_page=10`, undefined, { as })).data
      let found: { dep: Dep; st: St } | null = null
      for (const d of deps) {
        const st = (await this.client.request<St[]>('GET', `/repos/${enc(repo.path)}/deployments/${d.id}/statuses?per_page=1`, undefined, { as })).data[0]
        if (st?.state === 'success') {
          found = { dep: d, st }
          break
        }
      }
      const at = found ? new Date(found.st.created_at) : null
      this.envCache.set(e.name, found ? { ref: found.dep.ref, sha: found.dep.sha, status: 'success', deployedAt: at && !Number.isNaN(at.getTime()) ? at : new Date(found.dep.created_at) } : null)
      out.push({ key: e.name, name: e.name, externalUrl: found?.st.environment_url || null, tier: found?.dep.production_environment ? 'production' : null })
    }
    return envs.total_count > (envs.environments?.length ?? 0) ? null : out
  }

  async lastDeployment(_repo: HostRepoRef, env: HostEnvironment): Promise<HostDeployment | null> {
    return this.envCache.get(env.key) ?? null
  }

  /** `compare/{ancestor}...{head}`: `ahead` or `identical` means head contains ancestor. */
  async changeRequestFiles(repo: HostRepoRef, n: number, max = 300): Promise<{ headSha: string; files: string[] }> {
    const pr = (await this.client.request<GhPull>('GET', `/repos/${enc(repo.path)}/pulls/${n}`, undefined, { as: this.as(repo) })).data
    const files = new Set<string>()
    for (let page = 1; page <= 4; page++) {
      const list = (await this.client.request<{ filename: string; previous_filename?: string }[]>('GET', `/repos/${enc(repo.path)}/pulls/${n}/files?per_page=100&page=${page}`, undefined, { as: this.as(repo) })).data
      for (const f of list) {
        files.add(f.filename)
        if (f.previous_filename) files.add(f.previous_filename)
      }
      if (files.size > max) throw new GitHubError('too many files', 400, 'bad_request')
      if (list.length < 100) return { headSha: pr.head.sha, files: [...files] }
    }
    throw new GitHubError('too many files', 400, 'bad_request')
  }

  async changeRequestHealth(repo: HostRepoRef, n: number): Promise<HostChangeRequestHealth> {
    const as = this.as(repo)
    const pr = (await this.client.request<GhPull & { mergeable?: boolean | null; mergeable_state?: string }>('GET', `/repos/${enc(repo.path)}/pulls/${n}`, undefined, { as })).data
    let behindBy: number | null = null
    try {
      const cmp = (await this.client.request<{ behind_by?: number }>('GET', `/repos/${enc(repo.path)}/compare/${encodeURIComponent(pr.base.ref)}...${encodeURIComponent(pr.head.sha)}?per_page=1`, undefined, { as })).data
      behindBy = typeof cmp.behind_by === 'number' ? cmp.behind_by : null
    } catch {
      behindBy = null
    }
    // `mergeable` is null while GitHub computes it: "not known yet".
    const conflicts = pr.mergeable === null || pr.mergeable === undefined ? (pr.mergeable_state === 'dirty' ? true : null) : !pr.mergeable || pr.mergeable_state === 'dirty'
    return { targetBranch: pr.base.ref, behindBy, conflicts, headSha: pr.head.sha, state: pr.merged_at ? 'merged' : pr.state }
  }

  /** D4 on GitHub: "Update branch" merges the base into the head (a merge commit); a conflict is a 422. */
  async updateChangeRequestBranch(repo: HostRepoRef, n: number, input: { headSha: string | null }): Promise<BranchUpdate> {
    try {
      await this.client.request('PUT', `/repos/${enc(repo.path)}/pulls/${n}/update-branch`, input.headSha ? { expected_head_sha: input.headSha } : {}, { as: this.asWrite(repo) })
      return { updated: true, conflicts: false }
    } catch (err) {
      const why = err instanceof GitHubError ? ((err as GitHubError & { reason?: string }).reason ?? err.message) : ''
      if (err instanceof GitHubError && err.status === 422 && /conflict/i.test(why)) return { updated: false, conflicts: true }
      // The head is no longer the one given (someone pushed): nothing changed.
      if (err instanceof GitHubError && err.status === 422 && /expected head sha|head sha/i.test(why)) return { updated: false, conflicts: false, moved: true }
      throw err
    }
  }

  async mergeChangeRequest(repo: HostRepoRef, n: number, sha: string | null): Promise<{ sha: string | null }> {
    const r = (await this.client.request<{ merged?: boolean; sha?: string | null }>('PUT', `/repos/${enc(repo.path)}/pulls/${n}/merge`, { merge_method: 'merge', ...(sha ? { sha } : {}) }, { as: this.asWrite(repo) })).data
    if (r.merged === false) throw new GitHubError('pull request not merged', 405, 'bad_request')
    return { sha: r.sha ?? null }
  }

  private async refSha(repo: HostRepoRef, ref: string): Promise<string> {
    if (/^[0-9a-f]{40}$/i.test(ref)) return ref
    const c = (await this.client.request<{ sha: string }>('GET', `/repos/${enc(repo.path)}/commits/${encodeURIComponent(ref)}`, undefined, { as: this.as(repo) })).data
    return c.sha
  }

  async createBranch(repo: HostRepoRef, name: string, ref: string): Promise<{ created: boolean }> {
    const sha = await this.refSha(repo, ref)
    try {
      await this.client.request('POST', `/repos/${enc(repo.path)}/git/refs`, { ref: `refs/heads/${name}`, sha }, { as: this.asWrite(repo) })
      return { created: true }
    } catch (err) {
      if (err instanceof GitHubError && err.status === 422) {
        await this.client.request('GET', `/repos/${enc(repo.path)}/git/ref/heads/${name.split('/').map(encodeURIComponent).join('/')}`, undefined, { as: this.as(repo) })
        return { created: false }
      }
      throw err
    }
  }

  /** 1.110.0: deletes `refs/heads/<branch>` (GitHub refuses the default branch and, with rules, a protected one). */
  async deleteBranch(repo: HostRepoRef, branch: string): Promise<void> {
    await this.client.request('DELETE', `/repos/${enc(repo.path)}/git/refs/heads/${branch.split('/').map(encodeURIComponent).join('/')}`, undefined, { as: this.asWrite(repo) })
  }

  async createTag(repo: HostRepoRef, tag: string, ref: string): Promise<{ sha: string | null }> {
    const sha = await this.refSha(repo, ref)
    await this.client.request('POST', `/repos/${enc(repo.path)}/git/refs`, { ref: `refs/tags/${tag}`, sha }, { as: this.asWrite(repo) })
    return { sha }
  }

  async createRelease(repo: HostRepoRef, tag: string, name: string, notes: string): Promise<{ url: string | null }> {
    const r = (await this.client.request<{ html_url?: string }>('POST', `/repos/${enc(repo.path)}/releases`, { tag_name: tag, name, body: notes }, { as: this.asWrite(repo) })).data
    return { url: r.html_url ?? null }
  }

  async tagCommit(repo: HostRepoRef, tag: string): Promise<string> {
    const ref = (await this.client.request<{ object: { sha: string; type: string } }>('GET', `/repos/${enc(repo.path)}/git/ref/tags/${tag.split('/').map(encodeURIComponent).join('/')}`, undefined, { as: this.as(repo) })).data
    if (ref.object.type !== 'tag') return ref.object.sha
    const annotated = (await this.client.request<{ object: { sha: string } }>('GET', `/repos/${enc(repo.path)}/git/tags/${ref.object.sha}`, undefined, { as: this.as(repo) })).data
    return annotated.object.sha
  }

  async branchHead(repo: HostRepoRef, branch: string): Promise<string> {
    const ref = (await this.client.request<{ object: { sha: string } }>('GET', `/repos/${enc(repo.path)}/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`, undefined, { as: this.as(repo) })).data
    return ref.object.sha
  }

  async compareDiff(repo: HostRepoRef, from: string, to: string, maxFiles: number): Promise<HostCompare> {
    // GitHub's compare is always against the merge base (`from...to`); for `from` an ancestor of `to` that is `from..to`.
    type GhFile = { filename: string; previous_filename?: string; status: string; patch?: string }
    type GhCommit = { sha: string; author?: { login?: string | null; id?: number | null } | null; commit?: { message?: string | null; author?: { email?: string | null; name?: string | null } | null; committer?: { email?: string | null } | null } | null }
    const cmp = (await this.client.request<{ files?: GhFile[]; commits?: GhCommit[]; total_commits?: number }>('GET', `/repos/${enc(repo.path)}/compare/${encodeURIComponent(from)}...${encodeURIComponent(to)}`, undefined, { as: this.as(repo) })).data
    const list = cmp.files ?? []
    const files = list.slice(0, maxFiles).map(
      (f): HostDiffFile => ({
        path: f.filename,
        oldPath: f.previous_filename ?? null,
        status: f.status === 'added' ? 'added' : f.status === 'removed' ? 'deleted' : f.status === 'renamed' ? 'renamed' : 'modified',
        diff: f.patch ?? '',
      }),
    )
    const commits = (cmp.commits ?? []).map((c) => ({
      sha: c.sha.toLowerCase(),
      emails: emailsOf(c.commit?.author?.email, c.commit?.committer?.email),
      title: (c.commit?.message ?? '').split('\n')[0]!,
      author: c.author?.login ?? c.commit?.author?.name ?? null,
      authorLogin: c.author?.login ?? null,
      authorId: c.author?.id ?? null,
    }))
    // GitHub lists at most 300 files and 250 commits in a compare.
    return { files, truncated: list.length > maxFiles || list.length >= 300, commits, commitsTruncated: (cmp.total_commits ?? commits.length) > commits.length }
  }

  /* 1.47.0: imports. */

  async changeRequestForBranch(repo: HostRepoRef, branch: string): Promise<HostChangeRequest | null> {
    const owner = repo.path.split('/')[0]!
    const list = (await this.client.request<GhPull[]>('GET', `/repos/${enc(repo.path)}/pulls?head=${encodeURIComponent(`${owner}:${branch}`)}&state=all&sort=updated&direction=desc&per_page=20`, undefined, { as: this.as(repo) })).data
    const own = list.filter((p) => p.head.ref === branch && (p.head.repo?.id ?? null) === repo.externalId)
    const pick = own.find((p) => p.state === 'open') ?? own[0]
    return pick ? changeRequestOf(pick) : null
  }

  /** Open pull requests from the branch (this repo's, `head=owner:branch`) or into it (`base`); a fork's into it too. */
  async openChangeRequestsOn(repo: HostRepoRef, branch: string): Promise<number[]> {
    const owner = repo.path.split('/')[0]!
    const list = async (q: string) => (await this.client.request<{ number: number }[]>('GET', `/repos/${enc(repo.path)}/pulls?state=open&${q}&per_page=100`, undefined, { as: this.as(repo) })).data
    const [from, into] = await Promise.all([list(`head=${encodeURIComponent(`${owner}:${branch}`)}`), list(`base=${encodeURIComponent(branch)}`)])
    return [...new Set([...from, ...into].map((p) => p.number))]
  }

  async branchInfo(repo: HostRepoRef, branch: string): Promise<HostBranch> {
    type GhBranch = { name: string; protected?: boolean; commit: { sha: string; author?: { login?: string | null } | null; commit?: { author?: { name?: string | null } | null } | null } }
    const b = (await this.client.request<GhBranch>('GET', `/repos/${enc(repo.path)}/branches/${branch.split('/').map(encodeURIComponent).join('/')}`, undefined, { as: this.as(repo) })).data
    return { name: b.name, sha: b.commit.sha, protected: !!b.protected, author: b.commit.author?.login ?? b.commit.commit?.author?.name ?? null }
  }

  /** GitHub has no branch search: up to three pages of 100, filtered here (case-insensitive). */
  async listBranches(repo: HostRepoRef, search: string, max: number): Promise<string[]> {
    const q = search.trim().toLowerCase()
    const out: string[] = []
    for (let page = 1; page <= 3 && out.length < max; page++) {
      const rows = (await this.client.request<{ name: string }[]>('GET', `/repos/${enc(repo.path)}/branches?per_page=100&page=${page}`, undefined, { as: this.as(repo) })).data
      out.push(...rows.map((r) => r.name).filter((n) => !q || n.toLowerCase().includes(q)))
      if (rows.length < 100) break
    }
    return out.slice(0, max)
  }

  /** Conversation comments, reviews with a body and review comments, ids as the webhooks record them (`comment:`, `review:`, bare). */
  async changeRequestComments(repo: HostRepoRef, n: number, max: number): Promise<HostReviewNote[]> {
    type GhUser = { id: number; login: string }
    const as = this.as(repo)
    const base = `/repos/${enc(repo.path)}`
    const [issueComments, reviews, reviewComments] = await Promise.all([
      this.client.request<{ id: number; body?: string | null; user: GhUser; created_at?: string; html_url?: string | null }[]>('GET', `${base}/issues/${n}/comments?per_page=100`, undefined, { as }),
      this.client.request<{ id: number; body?: string | null; user: GhUser; submitted_at?: string; html_url?: string | null }[]>('GET', `${base}/pulls/${n}/reviews?per_page=100`, undefined, { as }),
      this.client.request<{ id: number; body?: string | null; user: GhUser; created_at?: string; path?: string | null; line?: number | null; original_line?: number | null; html_url?: string | null }[]>('GET', `${base}/pulls/${n}/comments?per_page=100`, undefined, { as }),
    ])
    const all: (HostReviewNote & { at: string })[] = [
      ...issueComments.data.map((c) => ({ id: `comment:${c.id}`, body: c.body ?? '', author: { id: c.user.id, login: c.user.login }, path: null, line: null, url: null, at: c.created_at ?? '' })),
      ...reviews.data.filter((r) => r.body?.trim()).map((r) => ({ id: `review:${r.id}`, body: r.body ?? '', author: { id: r.user.id, login: r.user.login }, path: null, line: null, url: r.html_url ?? null, at: r.submitted_at ?? '' })),
      ...reviewComments.data.map((c) => ({ id: String(c.id), body: c.body ?? '', author: { id: c.user.id, login: c.user.login }, path: c.path ?? null, line: c.line ?? c.original_line ?? null, url: c.html_url ?? null, at: c.created_at ?? '' })),
    ]
    return all
      .sort((a, b) => a.at.localeCompare(b.at))
      .slice(0, max)
      .map(({ at: _at, ...n }) => n)
  }

  async closeChangeRequest(repo: HostRepoRef, n: number): Promise<void> {
    await this.client.request('PATCH', `/repos/${enc(repo.path)}/pulls/${n}`, { state: 'closed' }, { as: this.asWrite(repo) })
  }

  async repoIsPublic(repo: HostRepoRef): Promise<boolean> {
    const r = (await this.client.request<GhRepo>('GET', `/repos/${enc(repo.path)}`, undefined, { as: this.as(repo) })).data
    return r.private === false || r.visibility === 'public'
  }

  async commitContains(repo: HostRepoRef, ancestor: string, head: string): Promise<boolean> {
    const path = `/repos/${enc(repo.path)}/compare/${encodeURIComponent(ancestor)}...${encodeURIComponent(head)}?per_page=1`
    const r = (await this.client.request<{ status: string }>('GET', path, undefined, { as: this.as(repo) })).data
    return r.status === 'ahead' || r.status === 'identical'
  }

  async readFile(repo: HostRepoRef, path: string, ref: string, maxBytes = READ_FILE_MAX_BYTES): Promise<string> {
    const clean = path.replace(/^\/+/, '')
    if (!clean || clean.split('/').some((seg) => seg === '.' || seg === '..')) throw new GitHubError('not a file path', 404, 'not_found')
    const url = `/repos/${enc(repo.path)}/contents/${clean.split('/').map(encodeURIComponent).join('/')}?ref=${encodeURIComponent(ref)}`
    const f = (await this.client.request<{ type?: string; content?: string; size?: number }>('GET', url, undefined, { as: this.as(repo) })).data
    if (f.type !== 'file' || typeof f.content !== 'string') throw new GitHubError('not a file', 404, 'not_found')
    return decodeFile(f.content, f.size, maxBytes)
  }

  async listDir(repo: HostRepoRef, path: string, ref: string, max: number): Promise<{ entries: HostTreeEntry[]; truncated: boolean }> {
    const clean = path.replace(/^\/+|\/+$/g, '')
    if (clean.split('/').some((seg) => seg === '.' || seg === '..')) throw new GitHubError('not a directory path', 404, 'not_found')
    const dir = clean ? `/${clean.split('/').map(encodeURIComponent).join('/')}` : ''
    const url = `/repos/${enc(repo.path)}/contents${dir}?ref=${encodeURIComponent(ref)}`
    const data = (await this.client.request<unknown>('GET', url, undefined, { as: this.as(repo) })).data
    if (!Array.isArray(data)) throw new GitHubError('not a directory', 404, 'not_found')
    const entries = (data as { path?: string; type?: string }[])
      .filter((e) => typeof e.path === 'string')
      .map((e) => ({ path: e.path!, type: e.type === 'dir' ? ('dir' as const) : ('file' as const) }))
    return { entries: entries.slice(0, max), truncated: entries.length > max }
  }

  async searchCode(repo: HostRepoRef, query: string, max: number): Promise<HostCodeHit[]> {
    // The person's words are one quoted phrase (no qualifiers, operators or a second repo:), and only hits of
    // this repository are kept, whatever the search returned.
    const words = query.replace(/["\\]/g, ' ').replace(/\s+/g, ' ').trim()
    if (!words) return []
    const q = encodeURIComponent(`"${words}" repo:${repo.path}`)
    type Hit = { path?: string; repository?: { full_name?: string }; text_matches?: { fragment?: string }[] }
    const data = (await this.client.request<{ items?: Hit[] }>('GET', `/search/code?q=${q}&per_page=${Math.min(100, max)}`, undefined, {
      as: this.as(repo),
      accept: 'application/vnd.github.text-match+json',
    })).data
    const own = repo.path.toLowerCase()
    return (data.items ?? [])
      .filter((i) => typeof i.path === 'string' && i.repository?.full_name?.toLowerCase() === own)
      .slice(0, max)
      .map((i) => ({ path: i.path!, line: null, fragment: i.text_matches?.map((m) => m.fragment ?? '').filter(Boolean).join('\n…\n') ?? '' }))
  }
}
