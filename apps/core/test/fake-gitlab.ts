import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

export type FakeRequest = { method: string; path: string; body: unknown }
type Project = { id: number; path_with_namespace: string; web_url: string; default_branch: string | null }
/** `byBot`: created through the API (i.e. by the token's user), as `scope=created_by_me` sees it. */
type Issue = { iid: number; title: string; description: string; web_url: string; state: string; byBot: boolean }
type Send = (status: number, data?: unknown) => void
export type FakeEnvironment = {
  id: number
  name: string
  external_url: string | null
  tier: string | null
  last_deployment: { ref: string; sha: string; status: string; created_at: string; updated_at: string; deployable: { finished_at: string | null } | null } | null
}
export type FakeMergeRequest = { project_id: number; iid: number; title: string; web_url: string; state: string; source_branch: string; description: string; source_project_id?: number | null }

/** GitLab's basic search splits on non-alphanumerics and needs every term (here: as a whole word). */
const words = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
const searchHit = (q: string, i: Issue) => {
  const terms = words(q)
  const have = new Set(words(`${i.title} ${i.description}`))
  return terms.length > 0 && terms.every((t) => have.has(t))
}

/** In-memory GitLab REST v4 stand-in for tests. The token is only checked, never stored. */
export class FakeGitLab {
  /** Canned answers: method, path (or a pattern), status and body (or a function of the request body). */
  stubs: { method: string; path: string | RegExp; status: number; body?: unknown }[] = []
  readonly requests: FakeRequest[] = []
  readonly projects: Project[] = []
  readonly issues = new Map<number, Issue[]>()
  readonly notes = new Map<string, string[]>()
  /** Related merge requests by `<projectId>/<issueIid>`. */
  readonly related = new Map<string, FakeMergeRequest[]>()
  /** MRs opened through the API, by project. */
  readonly mergeRequests = new Map<number, (FakeMergeRequest & { target_branch: string; remove_source_branch: boolean; sha?: string })[]>()
  /** Branches that exist (were pushed), by project; MRs can only be opened from these. */
  readonly branches = new Map<number, Set<string>>()
  /** Branches deleted through the API (`<projectId>/<branch>`), in order. */
  readonly deletedBranches: string[] = []
  /** Environments by project, each with its last deployment (`GET …/environments[/:id]`). */
  readonly environments = new Map<number, FakeEnvironment[]>()
  /** A commit graph for `repository/merge_base`: each commit → the commits it contains (itself implied). */
  readonly commits = new Map<string, Set<string>>()
  /** An MR's head and changed files (`GET …/merge_requests/:iid`, `…/diffs`), by `<projectId>/<iid>`. */
  readonly mrHeads = new Map<string, { sha: string; files: string[] }>()
  /**
   * 1.79.2: an MR's head pipeline (`head_pipeline` of `GET …/merge_requests/:iid`), by `<projectId>/<iid>`: null when it
   * has none. Unset: the answer leaves `head_pipeline` out (as before).
   */
  readonly mrPipelines = new Map<string, { status: string } | null>()
  /** The head a new merge request reports for its source branch (a hash of the branch when unset). */
  readonly branchShas = new Map<string, string>()
  /** `GET …/repository/compare` answers with these diffs when set (404 otherwise, as before). */
  compareDiffs: { old_path: string; new_path: string; new_file?: boolean; diff?: string }[] | null = null
  /** Approvals given (`POST …/merge_requests/:iid/approve`), by `<projectId>/<iid>`, with the sha sent. */
  readonly approvals = new Map<string, (string | null)[]>()
  /** Repository files by project id, path → text (`repository/files`, `repository/tree`, `search?scope=blobs`). */
  readonly files = new Map<number, Map<string, string>>()
  /** Protected branches and environments (`GET …/protected_branches/:name`, `…/protected_environments/:name`), by `<projectId>/<name>`. */
  readonly protectedBranches = new Map<string, { allow_force_push: boolean }>()
  readonly protectedEnvironments = new Map<string, { required_approval_count: number; approval_rules: { required_approvals: number }[] }>()
  /** DEV ONLY (fake-gitlab-dev): the fake hosts no git, so treat every source branch as pushed. */
  acceptAnyBranch = false
  private readonly nextIid = new Map<number, number>()
  private readonly nextMrIid = new Map<number, number>()
  private server: Server | null = null
  private fails: { status: number; count: number; retryAfter?: number } | null = null
  private delay: { ms: number; count: number } | null = null
  private token: string | null = null
  url = ''
  /** The scopes `personal_access_tokens/self` reports for the token. */
  tokenScopes = ['api']

  addProject(path: string, id = this.projects.length + 1, defaultBranch: string | null = 'main'): Project {
    const p = { id, path_with_namespace: path, web_url: `${this.url}/${path}`, default_branch: defaultBranch }
    this.projects.push(p)
    this.issues.set(id, [])
    return p
  }
  seedIssue(projectId: number, input: { title: string; description: string; byBot?: boolean }): Issue {
    const project = this.projects.find((p) => p.id === projectId)!
    const iid = (this.nextIid.get(projectId) ?? 0) + 1
    this.nextIid.set(projectId, iid)
    const issue = { iid, title: input.title, description: input.description, web_url: `${project.web_url}/-/issues/${iid}`, state: 'opened', byBot: input.byBot ?? false }
    this.issues.get(projectId)!.push(issue)
    return issue
  }
  /** An MR GitLab lists under the issue's related merge requests (as closing or mentioning it). */
  relateMergeRequest(projectId: number, issueIid: number, mr: Omit<FakeMergeRequest, 'project_id' | 'web_url'> & { project_id?: number }): FakeMergeRequest {
    const pid = mr.project_id ?? projectId
    const project = this.projects.find((p) => p.id === pid)!
    const k = `${projectId}/${issueIid}`
    const list = (this.related.get(k) ?? []).filter((m) => !(m.project_id === pid && m.iid === mr.iid))
    const full = { source_project_id: pid, ...mr, project_id: pid, web_url: `${project.web_url}/-/merge_requests/${mr.iid}` }
    this.related.set(k, [...list, full])
    return full
  }
  /** Makes a branch exist in the project, as a runner's push would. */
  /** A branch's head: set by a test (`branchShas`), else a stable stand-in per project and branch. */
  branchSha(projectId: number, branch: string): string {
    return this.branchShas.get(branch) ?? createHash('sha1').update(`${projectId}:${branch}`).digest('hex')
  }
  pushBranch(projectId: number, branch: string) {
    this.branches.set(projectId, (this.branches.get(projectId) ?? new Set()).add(branch))
  }
  failNext(status: number, count = 1, retryAfterSecs?: number) { this.fails = { status, count, retryAfter: retryAfterSecs } }
  delayNext(ms: number, count = 1) { this.delay = { ms, count } }
  requireToken(token: string | null) { this.token = token }

  async start(port = 0): Promise<void> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => void this.handle(req.method ?? 'GET', req.url ?? '/', req.headers['private-token'], Buffer.concat(chunks).toString(), res))
    })
    await new Promise<void>((r) => this.server!.listen(port, '127.0.0.1', r))
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  async stop(): Promise<void> {
    this.server?.closeAllConnections()
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()))
  }

  /** `GET` (by `source_branch` / `state`) and `POST /projects/:id/merge_requests`, with GitLab's 409 for a duplicate. */
  private handleMergeRequests(project: Project, method: string, rawUrl: string, body: unknown, send: Send) {
    const list = this.mergeRequests.get(project.id) ?? []
    if (method === 'GET') {
      const params = new URL(rawUrl, 'http://x').searchParams
      const branch = params.get('source_branch')
      const target = params.get('target_branch')
      const state = params.get('state')
      return send(200, list.filter((m) => (branch === null || m.source_branch === branch) && (target === null || m.target_branch === target) && (state === null || state === 'all' || m.state === state)))
    }
    if (method !== 'POST') return send(404, { message: '404 Not Found' })
    const b = (body ?? {}) as { source_branch?: string; target_branch?: string; title?: string; description?: string; remove_source_branch?: boolean }
    if (!b.title || !b.source_branch || !b.target_branch) return send(400, { message: 'source_branch, target_branch and title are required' })
    if (!this.acceptAnyBranch && !this.branches.get(project.id)?.has(b.source_branch)) return send(400, { message: 'Source branch does not exist' })
    const dup = list.find((m) => m.source_branch === b.source_branch && m.state === 'opened')
    if (dup) return send(409, { message: [`Another open merge request already exists for this source branch: !${dup.iid}`] })
    const iid = (this.nextMrIid.get(project.id) ?? 0) + 1
    this.nextMrIid.set(project.id, iid)
    const mr = {
      project_id: project.id,
      iid,
      title: b.title,
      web_url: `${project.web_url}/-/merge_requests/${iid}`,
      state: 'opened',
      source_branch: b.source_branch,
      target_branch: b.target_branch,
      description: b.description ?? '',
      remove_source_branch: b.remove_source_branch ?? false,
      // Opened from a branch of the same project (the fake models no forks).
      source_project_id: project.id,
      // GitLab answers with the source branch's head; the fake has no git, so a stable stand-in per branch.
      sha: this.branchSha(project.id, b.source_branch),
    }
    this.mergeRequests.set(project.id, [...list, mr])
    return send(201, mr)
  }

  private async handle(method: string, rawUrl: string, tokenHeader: string | string[] | undefined, raw: string, res: import('node:http').ServerResponse) {
    let body: unknown
    try { body = raw ? JSON.parse(raw) : undefined } catch { body = raw }
    const path = rawUrl.split('?')[0]!
    this.requests.push({ method, path, body })
    const send = (status: number, data?: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers })
      res.end(data === undefined ? '' : JSON.stringify(data))
    }
    if (this.delay && this.delay.count > 0) {
      this.delay.count--
      await new Promise((r) => setTimeout(r, this.delay!.ms))
    }
    if (this.token !== null && tokenHeader !== this.token) return send(401, { message: '401 Unauthorized' })
    // Canned answers a test sets for endpoints the fake does not model (phase C: health, merge, branches, tags).
    const stub = this.stubs.find((x) => x.method === method && (typeof x.path === 'string' ? x.path === path : x.path.test(path!)))
    if (stub) return send(stub.status, typeof stub.body === 'function' ? (stub.body as (b: unknown) => unknown)(body) : stub.body)
    if (this.fails && this.fails.count > 0) {
      this.fails.count--
      return send(this.fails.status, { message: 'injected failure' }, this.fails.retryAfter === undefined ? {} : { 'retry-after': String(this.fails.retryAfter) })
    }
    const m = path.match(/^\/api\/v4\/(.*)$/)
    if (!m) return send(404, { message: '404 Not Found' })
    const parts = m[1]!.split('/')
    if (method === 'GET' && parts[0] === 'user') return send(200, { id: 1, username: 'yoda-bot' })
    if (method === 'GET' && parts[0] === 'personal_access_tokens' && parts[1] === 'self') return send(200, { id: 7, scopes: this.tokenScopes, expires_at: '2027-06-30' })
    if (method === 'GET' && parts[0] === 'projects' && !parts[1]) {
      // The member projects list (repository picker): `search` matches the path, `per_page` / `page` page it.
      const q = new URLSearchParams(rawUrl.split('?')[1] ?? '')
      const search = (q.get('search') ?? '').toLowerCase()
      const per = Number(q.get('per_page') ?? 20)
      const page = Number(q.get('page') ?? 1)
      const hits = this.projects.filter((p) => p.path_with_namespace.toLowerCase().includes(search))
      return send(200, hits.slice((page - 1) * per, page * per).map((p) => ({ ...p, last_activity_at: '2026-11-30T10:00:00Z' })))
    }
    if (parts[0] !== 'projects' || !parts[1]) return send(404, { message: '404 Not Found' })
    const key = decodeURIComponent(parts[1])
    const project = this.projects.find((p) => String(p.id) === key || p.path_with_namespace === key)
    if (!project) return send(404, { message: '404 Project Not Found' })
    if (parts.length === 2 && method === 'GET') return send(200, project)
    if (parts[2] === 'merge_requests' && parts.length === 3) return this.handleMergeRequests(project, method, rawUrl, body, send)
    // 1.110.0: closing an MR opened through the fake (`state_event: close`).
    if (parts[2] === 'merge_requests' && parts.length === 4 && method === 'PUT' && (body as { state_event?: string } | undefined)?.state_event === 'close') {
      const mr = this.mergeRequests.get(project.id)?.find((m) => String(m.iid) === parts[3])
      if (!mr) return send(404, { message: '404 Not found' })
      if (mr.state === 'merged') return send(405, { message: '405 Method Not Allowed' })
      mr.state = 'closed'
      return send(200, mr)
    }
    // 1.110.0: a pushed branch (`repository/branches/:name`): read (head, protected, default) and delete.
    if (parts[2] === 'repository' && parts[3] === 'branches' && parts.length === 5 && (method === 'GET' || method === 'DELETE')) {
      const name = decodeURIComponent(parts[4]!)
      if (!this.branches.get(project.id)?.has(name)) return send(404, { message: '404 Branch Not Found' })
      const isProtected = this.protectedBranches.has(`${project.id}/${name}`) || name === project.default_branch
      if (method === 'DELETE') {
        if (isProtected) return send(403, { message: '403 Forbidden' })
        this.branches.get(project.id)!.delete(name)
        this.deletedBranches.push(`${project.id}/${name}`)
        return send(204)
      }
      return send(200, { name, protected: isProtected, default: name === project.default_branch, commit: { id: this.branchSha(project.id, name), author_name: 'Yoda Runner' } })
    }
    if (parts[2] === 'merge_requests' && parts.length >= 4) {
      const k = `${project.id}/${parts[3]}`
      const head = this.mrHeads.get(k)
      if (parts.length === 5 && parts[4] === 'notes' && method === 'POST') {
        const nk = `mr:${k}`
        this.notes.set(nk, [...(this.notes.get(nk) ?? []), (body as { body?: string } | undefined)?.body ?? ''])
        return send(201, { id: 1 })
      }
      if (parts.length === 5 && parts[4] === 'approve' && method === 'POST') {
        const sha = (body as { sha?: string } | undefined)?.sha ?? null
        if (head && sha && sha !== head.sha) return send(409, { message: 'SHA does not match HEAD of source branch' })
        this.approvals.set(k, [...(this.approvals.get(k) ?? []), sha])
        return send(201, { approved: true })
      }
      if (!head) {
        // A merge request opened through the fake (no head set by a test): read back as GitLab answers it.
        const mr = this.mergeRequests.get(project.id)?.find((m) => String(m.iid) === parts[3])
        if (mr && parts.length === 4 && method === 'GET') return send(200, { ...mr, diff_refs: { head_sha: mr.sha }, ...(this.mrPipelines.has(k) ? { head_pipeline: this.mrPipelines.get(k) } : {}) })
        if (mr && parts.length === 5 && parts[4] === 'diffs' && method === 'GET') return send(200, [])
        return send(404, { message: '404 Not found' })
      }
      if (parts.length === 4 && method === 'GET') return send(200, { iid: Number(parts[3]), sha: head.sha, diff_refs: { head_sha: head.sha }, ...(this.mrPipelines.has(k) ? { head_pipeline: this.mrPipelines.get(k) } : {}) })
      if (parts.length === 5 && parts[4] === 'diffs' && method === 'GET') {
        const page = Number(new URL(rawUrl, 'http://x').searchParams.get('page') ?? 1)
        const all = head.files.map((f) => ({ old_path: f, new_path: f }))
        return send(200, all.slice((page - 1) * 100, page * 100))
      }
    }
    if (parts[2] === 'repository' && parts[3] === 'compare' && method === 'GET' && this.compareDiffs) return send(200, { diffs: this.compareDiffs, commits: [], compare_timeout: false })
    if (parts[2] === 'repository' && parts[3] === 'files' && parts[4] && method === 'GET') {
      const text = this.files.get(project.id)?.get(decodeURIComponent(parts[4].split('?')[0]!))
      if (text === undefined) return send(404, { message: '404 File Not Found' })
      const buf = Buffer.from(text, 'utf8')
      return send(200, { content: buf.toString('base64'), size: buf.length, encoding: 'base64' })
    }
    if (parts[2] === 'repository' && parts[3]?.startsWith('tree') && method === 'GET') {
      const dir = (new URL(rawUrl, 'http://x').searchParams.get('path') ?? '').replace(/\/+$/, '')
      const all = [...(this.files.get(project.id)?.keys() ?? [])]
      const out = new Map<string, string>()
      for (const f of all) {
        if (dir && !f.startsWith(`${dir}/`)) continue
        const rest = dir ? f.slice(dir.length + 1) : f
        const [first, ...more] = rest.split('/')
        out.set(dir ? `${dir}/${first}` : first!, more.length ? 'tree' : 'blob')
      }
      if (dir && !out.size) return send(404, { message: '404 Tree Not Found' })
      return send(200, [...out].map(([path, type]) => ({ path, type, name: path.split('/').pop() })))
    }
    if (parts[2]?.startsWith('search') && method === 'GET') {
      const q = (new URL(rawUrl, 'http://x').searchParams.get('search') ?? '').toLowerCase()
      const hits: { path: string; startline: number; data: string }[] = []
      for (const [path, text] of this.files.get(project.id) ?? []) {
        const lines = text.split('\n')
        const i = lines.findIndex((l) => l.toLowerCase().includes(q))
        if (q && i >= 0) hits.push({ path, startline: i + 1, data: lines[i]! })
      }
      return send(200, hits)
    }
    if ((parts[2] === 'protected_branches' || parts[2] === 'protected_environments') && parts.length === 4 && method === 'GET') {
      const store = parts[2] === 'protected_branches' ? this.protectedBranches : this.protectedEnvironments
      const found = store.get(`${project.id}/${decodeURIComponent(parts[3]!)}`)
      return found ? send(200, { name: decodeURIComponent(parts[3]!), ...found }) : send(404, { message: '404 Not found' })
    }
    if (parts[2] === 'repository' && parts[3] === 'merge_base' && method === 'GET') {
      const [a, b] = new URL(rawUrl, 'http://x').searchParams.getAll('refs[]')
      if (!a || !b || !this.commits.has(a) || !this.commits.has(b)) return send(404, { message: '404 Commit Not Found' })
      const has = (head: string, c: string) => head === c || this.commits.get(head)!.has(c)
      return send(200, { id: has(b, a) ? a : has(a, b) ? b : '0000000000000000000000000000000000000000' })
    }
    if (parts[2] === 'environments' && method === 'GET') {
      const envs = this.environments.get(project.id) ?? []
      if (parts.length === 3) {
        const params = new URL(rawUrl, 'http://x').searchParams
        const per = Number(params.get('per_page') ?? 20)
        const page = Number(params.get('page') ?? 1)
        return send(200, envs.slice((page - 1) * per, page * per).map(({ last_deployment: _, ...e }) => e))
      }
      const env = envs.find((e) => String(e.id) === parts[3])
      return env ? send(200, env) : send(404, { message: '404 Environment Not Found' })
    }
    if (parts[2] !== 'issues') return send(404, { message: '404 Not Found' })
    const list = this.issues.get(project.id)!
    const b = (body ?? {}) as { title?: string; description?: string; body?: string }
    const pub = ({ byBot: _, ...i }: Issue) => i
    if (parts.length === 3 && method === 'GET') {
      const params = new URL(rawUrl, 'http://x').searchParams
      const q = params.get('search')
      let hits = list.filter((i) => (q === null || searchHit(q, i)) && (params.get('scope') !== 'created_by_me' || i.byBot))
      if (params.get('sort') !== 'asc') hits = [...hits].reverse()
      if (params.get('state')) hits = hits.filter((i) => i.state === params.get('state'))
      const per = Number(params.get('per_page') ?? 20)
      const page = Number(params.get('page') ?? 1)
      return send(200, hits.slice((page - 1) * per, page * per).map(pub))
    }
    if (parts.length === 3 && method === 'POST') {
      if (!b.title) return send(400, { message: 'title is missing' })
      return send(201, pub(this.seedIssue(project.id, { title: b.title, description: b.description ?? '', byBot: true })))
    }
    const issue = list.find((i) => String(i.iid) === parts[3])
    if (!issue) return send(404, { message: '404 Not Found' })
    if (parts.length === 4 && method === 'GET') return send(200, pub(issue))
    if (parts.length === 4 && method === 'PUT') {
      if (b.description !== undefined) issue.description = b.description
      return send(200, pub(issue))
    }
    if (parts.length === 5 && parts[4] === 'related_merge_requests' && method === 'GET') {
      return send(200, this.related.get(`${project.id}/${issue.iid}`) ?? [])
    }
    if (parts.length === 5 && parts[4] === 'notes' && method === 'POST') {
      const k = `${project.id}/${issue.iid}`
      this.notes.set(k, [...(this.notes.get(k) ?? []), b.body ?? ''])
      return send(201, { id: 1, body: b.body })
    }
    return send(404, { message: '404 Not Found' })
  }
}

export async function startFakeGitLab(): Promise<FakeGitLab> {
  const f = new FakeGitLab()
  await f.start()
  return f
}
