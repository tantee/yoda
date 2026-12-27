import { createVerify, generateKeyPairSync, randomBytes } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * A small GitHub REST API for tests (code hosts phase 2): personal access tokens, a GitHub App (RS256 JWTs checked
 * against its public key, installation tokens), repos, issues, pull requests, timeline cross-references, check runs,
 * commit statuses, environments and deployments. Placeholder data only.
 */

export type FakeRepo = { id: number; full_name: string; default_branch: string; size: number; pushed_at: string; installation?: number }
export type FakeIssue = { number: number; title: string; body: string; login: string; pull?: boolean }
export type FakePull = { number: number; title: string; body: string; state: 'open' | 'closed'; merged: boolean; draft: boolean; head: string; sha: string; headRepo: number | null; files?: string[]; base?: string; mergeSha?: string; mergedAt?: string }

export class FakeGitHub {
  url = ''
  private server!: Server
  /** Canned answers: method, path (or a pattern), status and body (or a function of the request body). */
  stubs: { method: string; path: string | RegExp; status: number; body?: unknown }[] = []
  readonly requests: { method: string; path: string; auth: string; body: unknown }[] = []
  readonly repos: FakeRepo[] = []
  readonly issues = new Map<number, FakeIssue[]>()
  readonly comments = new Map<string, string[]>()
  readonly pulls = new Map<number, FakePull[]>()
  readonly timeline = new Map<string, unknown[]>()
  readonly checkRuns = new Map<string, { status: string; conclusion: string | null; name?: string; html_url?: string; output?: { title?: string; summary?: string; text?: string } }[]>()
  readonly statuses = new Map<string, { state: string }[]>()
  /** 1.110.0: pushed branches and their heads, by `<repoId>/<branch>`; and the ones deleted through the API, in order. */
  readonly branchHeads = new Map<string, string>()
  readonly deletedBranches: string[] = []
  /** Branch protection (`GET …/branches/:b/protection`) and environment protection rules (`GET …/environments/:name`), by `<repoId>/<name>`. */
  readonly branchProtection = new Map<string, { allow_force_pushes: { enabled: boolean } }>()
  readonly environmentRules = new Map<string, { type: string; reviewers?: unknown[] }[]>()
  readonly environments = new Map<number, { name: string; deployments: { id: number; ref: string; sha: string; production: boolean; created_at: string; status: string; url: string | null }[] }[]>()
  /** A commit graph for `compare`: each commit → the commits it contains (itself implied). */
  readonly commits = new Map<string, Set<string>>()
  /** PAT → the user it acts as. */
  readonly tokens = new Map<string, { id: number; login: string }>()
  readonly app = { id: '123456', slug: 'yoda-acme', botId: 900001 }
  readonly keys = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } })
  readonly installations = new Map<number, { account: string; type: string }>()
  /** Issued installation tokens → installation, repository ids and permissions asked for. */
  readonly issued = new Map<string, { installation: number; repositoryIds: number[] | null; permissions: Record<string, string> | null }>()
  /** Permissions an installation token may not have (a 422 when asked for, as for an App created without them). */
  refusePermission: string | null = null
  /** What `POST /app-manifests/{code}/conversions` answers (the manifest flow); null → 404. */
  conversion: Record<string, unknown> | null = null
  failNext: { status: number; count: number } | null = null
  /** Code search: the items returned as they are (any repository), and the queries received. */
  searchItems: { path: string; repository: { full_name: string }; text_matches?: { fragment: string }[] }[] = []
  searches: string[] = []
  private nextNumber = new Map<number, number>()

  async start(): Promise<this> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => this.handle(req.method ?? 'GET', req.url ?? '/', String(req.headers.authorization ?? ''), Buffer.concat(chunks).toString(), res))
    })
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r))
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
    return this
  }

  stop(): Promise<void> {
    return new Promise((r) => this.server.close(() => r()))
  }

  addRepo(full_name: string, id: number, over: Partial<FakeRepo> = {}): FakeRepo {
    const r = { id, full_name, default_branch: 'main', size: 10, pushed_at: '2026-11-30T10:00:00Z', ...over }
    this.repos.push(r)
    this.issues.set(id, [])
    this.pulls.set(id, [])
    return r
  }

  addIssue(repoId: number, i: Omit<FakeIssue, 'number'> & { number?: number }): FakeIssue {
    const n = i.number ?? this.bump(repoId)
    const issue = { ...i, number: n }
    this.issues.get(repoId)!.push(issue)
    return issue
  }

  addPull(repoId: number, p: Omit<FakePull, 'number'> & { number?: number }): FakePull {
    const pull = { ...p, number: p.number ?? this.bump(repoId) }
    this.pulls.get(repoId)!.push(pull)
    return pull
  }

  private bump(repoId: number): number {
    const n = (this.nextNumber.get(repoId) ?? 0) + 1
    this.nextNumber.set(repoId, n)
    return n
  }

  private who(auth: string): { kind: 'pat'; user: { id: number; login: string } } | { kind: 'app' } | { kind: 'inst'; id: number; repos: number[] | null } | null {
    const token = auth.replace(/^Bearer /, '')
    const user = this.tokens.get(token)
    if (user) return { kind: 'pat', user }
    const inst = this.issued.get(token)
    if (inst) return { kind: 'inst', id: inst.installation, repos: inst.repositoryIds }
    const parts = token.split('.')
    if (parts.length === 3) {
      const ok = createVerify('RSA-SHA256').update(`${parts[0]}.${parts[1]}`).verify(this.keys.publicKey, Buffer.from(parts[2]!, 'base64url'))
      const claims = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString()) as { iss: string; exp: number }
      if (ok && claims.iss === this.app.id && claims.exp > Date.now() / 1000) return { kind: 'app' }
    }
    return null
  }

  private pullJson(repo: FakeRepo, p: FakePull) {
    return {
      number: p.number,
      html_url: `https://github.example.com/${repo.full_name}/pull/${p.number}`,
      title: p.title,
      body: p.body,
      state: p.state,
      merged: p.merged,
      merged_at: p.merged ? (p.mergedAt ?? '2026-12-01T00:00:00Z') : null,
      ...(p.mergeSha ? { merge_commit_sha: p.mergeSha } : {}),
      draft: p.draft,
      head: { ref: p.head, sha: p.sha, repo: p.headRepo === null ? null : { id: p.headRepo } },
      base: { ref: p.base ?? repo.default_branch, repo: { id: repo.id } },
    }
  }

  private handle(method: string, rawUrl: string, auth: string, raw: string, res: import('node:http').ServerResponse) {
    let body: unknown
    try {
      body = raw ? JSON.parse(raw) : undefined
    } catch {
      body = raw
    }
    const [path, query = ''] = rawUrl.split('?')
    const q = new URLSearchParams(query)
    this.requests.push({ method, path: path!, auth: auth.startsWith('Bearer ey') ? 'app' : auth.replace(/^Bearer /, '').slice(0, 12), body })
    const send = (status: number, data?: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(data === undefined ? '' : JSON.stringify(data))
    }
    // Canned answers a test sets for endpoints the fake does not model (phase C: health, merge, branches, tags).
    const stub = this.stubs.find((x) => x.method === method && (typeof x.path === 'string' ? x.path === path : x.path.test(path!)))
    if (stub) return send(stub.status, typeof stub.body === 'function' ? (stub.body as (b: unknown) => unknown)(body) : stub.body)
    if (this.failNext && this.failNext.count > 0) {
      this.failNext.count--
      return send(this.failNext.status, { message: 'injected failure' })
    }
    // The manifest flow's exchange needs no credentials (the code is the proof), and works once.
    if (method === 'POST' && /^\/app-manifests\/[^/]+\/conversions$/.test(path!)) {
      const c = this.conversion
      this.conversion = null
      return c ? send(201, c) : send(404, { message: 'Not Found' })
    }
    const who = this.who(auth)
    if (!who) return send(401, { message: 'Bad credentials' })
    const p = path!.split('/').slice(1).map(decodeURIComponent)

    // The App itself.
    if (who.kind === 'app') {
      if (method === 'GET' && path === '/app') return send(200, { id: Number(this.app.id), slug: this.app.slug })
      if (method === 'GET' && path === '/app/installations') return send(200, [...this.installations].map(([id, a]) => ({ id, account: { login: a.account, type: a.type }, repository_selection: 'selected', suspended_at: null })))
      if (method === 'POST' && p[0] === 'app' && p[1] === 'installations' && p[3] === 'access_tokens') {
        const id = Number(p[2])
        if (!this.installations.has(id)) return send(404, { message: 'Not Found' })
        const b = (body ?? {}) as { repository_ids?: number[]; permissions?: Record<string, string> }
        if (this.refusePermission && b.permissions?.[this.refusePermission]) return send(422, { message: 'The permissions requested are not granted to this installation.' })
        const token = `ghs_${randomBytes(12).toString('hex')}`
        this.issued.set(token, { installation: id, repositoryIds: b.repository_ids ?? null, permissions: b.permissions ?? null })
        return send(201, { token, expires_at: new Date(Date.now() + 3_600_000).toISOString() })
      }
      if (method === 'GET' && p[0] === 'repos' && p[3] === 'installation') {
        const r = this.repos.find((x) => x.full_name === `${p[1]}/${p[2]}`)
        return r?.installation ? send(200, { id: r.installation }) : send(404, { message: 'Not Found' })
      }
      if (method === 'GET' && p[0] === 'repositories' && p[2] === 'installation') {
        const r = this.repos.find((x) => x.id === Number(p[1]))
        return r?.installation ? send(200, { id: r.installation }) : send(404, { message: 'Not Found' })
      }
      // As GitHub: the App's JWT is accepted on the App's own endpoints only.
      return send(401, { message: 'A JSON web token could not be decoded' })
    }
    if (method === 'GET' && p[0] === 'users' && p[1]) {
      const login = p[1]
      if (login === `${this.app.slug}[bot]`) return send(200, { id: this.app.botId, login })
      const user = [...this.tokens.values()].find((u) => u.login === login)
      return user ? send(200, user) : send(404, { message: 'Not Found' })
    }

    if (method === 'GET' && path === '/user') return who.kind === 'pat' ? send(200, who.user) : send(403, { message: 'Resource not accessible by integration' })
    if (method === 'GET' && path === '/user/repos' && who.kind === 'pat') return send(200, this.repos.map((r) => this.repoJson(r)))
    if (method === 'GET' && path === '/installation/repositories' && who.kind === 'inst') {
      return send(200, { total_count: 0, repositories: this.repos.filter((r) => r.installation === who.id).map((r) => this.repoJson(r)) })
    }

    if (method === 'GET' && path === '/search/code') {
      this.searches.push(q.get('q') ?? '')
      return send(200, { total_count: this.searchItems.length, items: this.searchItems })
    }

    let repo: FakeRepo | undefined
    let rest: string[]
    if (p[0] === 'repos') {
      repo = this.repos.find((x) => x.full_name === `${p[1]}/${p[2]}`)
      rest = p.slice(3)
    } else if (p[0] === 'repositories') {
      repo = this.repos.find((x) => x.id === Number(p[1]))
      rest = p.slice(2)
    } else return send(404, { message: 'Not Found' })
    if (!repo) return send(404, { message: 'Not Found' })
    if (who.kind === 'inst' && (repo.installation !== who.id || (who.repos && !who.repos.includes(repo.id)))) return send(404, { message: 'Not Found' })

    if (!rest.length && method === 'GET') return send(200, this.repoJson(repo))
    const issues = this.issues.get(repo.id)!
    const pulls = this.pulls.get(repo.id)!
    const issueJson = (i: FakeIssue) => ({
      number: i.number,
      html_url: `https://github.example.com/${repo!.full_name}/issues/${i.number}`,
      title: i.title,
      body: i.body,
      user: { login: i.login },
      ...(i.pull ? { pull_request: { url: 'x' } } : {}),
    })
    const login = who.kind === 'pat' ? who.user.login : `${this.app.slug}[bot]`
    if (rest[0] === 'issues') {
      if (rest.length === 1 && method === 'POST') {
        const b = body as { title?: string; body?: string }
        if (!b?.title) return send(422, { message: 'Validation Failed' })
        return send(201, issueJson(this.addIssue(repo.id, { title: b.title, body: b.body ?? '', login })))
      }
      if (rest.length === 1 && method === 'GET') {
        const creator = q.get('creator')
        return send(200, issues.filter((i) => !creator || i.login === creator).slice().reverse().map(issueJson))
      }
      const i = issues.find((x) => x.number === Number(rest[1]))
      if (!i) return send(404, { message: 'Not Found' })
      if (rest.length === 2 && method === 'GET') return send(200, issueJson(i))
      if (rest.length === 2 && method === 'PATCH') {
        i.body = (body as { body: string }).body
        return send(200, issueJson(i))
      }
      if (rest[2] === 'comments' && method === 'POST') {
        const k = `${repo.id}/${i.number}`
        this.comments.set(k, [...(this.comments.get(k) ?? []), (body as { body: string }).body])
        return send(201, { id: 1 })
      }
      if (rest[2] === 'timeline' && method === 'GET') return send(200, this.timeline.get(`${repo.id}/${i.number}`) ?? [])
    }
    if (rest[0] === 'pulls') {
      if (rest.length === 1 && method === 'POST') {
        const b = body as { title: string; body: string; head: string; base: string }
        if (pulls.some((x) => x.head === b.head && x.state === 'open')) return send(422, { message: 'Validation Failed', errors: [{ message: `A pull request already exists for ${repo.full_name.split('/')[0]}:${b.head}.` }] })
        const pull = this.addPull(repo.id, { title: b.title, body: b.body, state: 'open', merged: false, draft: false, head: b.head, sha: 'a'.repeat(40), headRepo: repo.id, base: b.base })
        return send(201, this.pullJson(repo, pull))
      }
      if (rest.length === 1 && method === 'GET') {
        const head = q.get('head')?.split(':')[1]
        const base = q.get('base')
        return send(200, pulls.filter((x) => (!head || x.head === head) && (!base || (x.base ?? repo!.default_branch) === base) && (q.get('state') !== 'open' || x.state === 'open')).map((x) => this.pullJson(repo!, x)))
      }
      const pull = pulls.find((x) => x.number === Number(rest[1]))
      // 1.110.0: closing a pull request (`PATCH …/pulls/:n` with `state: closed`).
      if (pull && rest.length === 2 && method === 'PATCH' && (body as { state?: string } | undefined)?.state === 'closed') {
        if (!pull.merged) pull.state = 'closed'
        return send(200, this.pullJson(repo, pull))
      }
      if (pull && rest[2] === 'files' && method === 'GET') {
        const page = Number(q.get('page') ?? 1)
        return send(200, (pull.files ?? []).slice((page - 1) * 100, page * 100).map((filename) => ({ filename })))
      }
      return pull ? send(200, this.pullJson(repo, pull)) : send(404, { message: 'Not Found' })
    }
    if (rest[0] === 'commits' && rest[2] === 'check-runs') return send(200, { total_count: 0, check_runs: this.checkRuns.get(rest[1]!) ?? [] })
    if (rest[0] === 'commits' && rest[2] === 'status') return send(200, { state: 'pending', statuses: this.statuses.get(rest[1]!) ?? [] })
    if (rest[0] === 'environments' && rest[1]) {
      const rules = this.environmentRules.get(`${repo.id}/${decodeURIComponent(rest[1])}`)
      return rules ? send(200, { name: decodeURIComponent(rest[1]), protection_rules: rules }) : send(404, { message: 'Not Found' })
    }
    if (rest[0] === 'branches' && rest[2] === 'protection') {
      const p = this.branchProtection.get(`${repo.id}/${decodeURIComponent(rest[1]!)}`)
      return p ? send(200, p) : send(404, { message: 'Branch not protected' })
    }
    if (rest[0] === 'environments') {
      const envs = this.environments.get(repo.id) ?? []
      return send(200, { total_count: envs.length, environments: envs.map((e) => ({ name: e.name })) })
    }
    if (rest[0] === 'deployments' && rest.length === 1) {
      const env = (this.environments.get(repo.id) ?? []).find((e) => e.name === q.get('environment'))
      return send(200, (env?.deployments ?? []).map((d) => ({ id: d.id, ref: d.ref, sha: d.sha, production_environment: d.production, created_at: d.created_at })))
    }
    if (rest[0] === 'deployments' && rest[2] === 'statuses') {
      const d = [...this.environments.values()].flat().flatMap((e) => e.deployments).find((x) => x.id === Number(rest[1]))
      return send(200, d ? [{ state: d.status, environment_url: d.url, created_at: d.created_at }] : [])
    }
    if (rest[0] === 'compare' && rest[1]) {
      const [base, head] = decodeURIComponent(rest[1]).split('...')
      if (!base || !head || !this.commits.has(base) || !this.commits.has(head)) return send(404, { message: 'Not Found' })
      const has = (h: string, c: string) => h === c || this.commits.get(h)!.has(c)
      return send(200, { status: base === head ? 'identical' : has(head, base) ? 'ahead' : has(base, head) ? 'behind' : 'diverged' })
    }
    // 1.110.0: pushed branches (`branchHeads`): read one (a name with slashes too) and delete its ref.
    if (rest[0] === 'branches' && method === 'GET' && this.branchHeads.has(`${repo.id}/${rest.slice(1).join('/')}`)) {
      const name = rest.slice(1).join('/')
      return send(200, { name, protected: name === repo.default_branch || this.branchProtection.has(`${repo.id}/${name}`), commit: { sha: this.branchHeads.get(`${repo.id}/${name}`), author: { login: 'yoda-bot-gh' } } })
    }
    if (rest[0] === 'git' && rest[1] === 'refs' && rest[2] === 'heads' && method === 'DELETE') {
      const name = rest.slice(3).join('/')
      if (name === repo.default_branch) return send(422, { message: 'Reference cannot be deleted' })
      if (!this.branchHeads.delete(`${repo.id}/${name}`)) return send(422, { message: 'Reference does not exist' })
      this.deletedBranches.push(`${repo.id}/${name}`)
      return send(204)
    }
    if (rest[0] === 'branches') return send(200, { name: rest[1], protected: rest[1] === repo.default_branch })
    return send(404, { message: 'Not Found' })
  }

  private repoJson(r: FakeRepo) {
    return { id: r.id, full_name: r.full_name, html_url: `https://github.example.com/${r.full_name}`, default_branch: r.default_branch, pushed_at: r.pushed_at, size: r.size }
  }
}

export async function startFakeGitHub(): Promise<FakeGitHub> {
  return new FakeGitHub().start()
}
