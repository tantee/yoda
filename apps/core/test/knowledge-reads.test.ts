import { randomUUID } from 'node:crypto'
import { KNOWLEDGE_REVIEW_MAX, splitDesignDoc, type KnowledgeDecide, type KnowledgeReadRequest, type Me } from '@yoda/shared'
import { and, eq, isNull } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { agentListStale, agentMarkChecked, agentWriteKnowledge } from '../src/agent-tasks/knowledge.js'
import { queueCodebaseOnboarding } from '../src/agent-tasks/onboarding.js'
import { agentSubmit, claimAgentTask, getAgentContextPack } from '../src/agent-tasks/runs.js'
import { agentTasks, events, knowledgeEntries, knowledgeOnboardings, people, projectMembers, projectRepos, projects, runners } from '../src/db/schema.js'
import { GitLabClient } from '../src/gitlab/client.js'
import type { InlineJobQueue } from '../src/jobs/queue.js'
import { decideProposals } from '../src/knowledge/decide.js'
import { projectDesignSystem } from '../src/knowledge/reads.js'
import { acceptVersion, confirmEntry, createEntry, discardDraft, getEntry, restoreEntry, updateEntry } from '../src/knowledge/service.js'
import { meFromPerson } from '../src/runners/records.js'
import { getAgentTask } from '../src/agent-tasks/service.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { runWork } from '../src/work/context.js'
import { startFakeGitLab, type FakeGitLab } from './fake-gitlab.js'
import { resetDb, testDb, testDeps } from './helpers.js'
import { auth, login, makeApp } from './support.js'

let deps: AppDeps & { now: () => Date }
let db: Awaited<ReturnType<typeof testDb>>
let pm: Me
let outsider: Me
let projectId: string
let repoA: string
let repoB: string
let rc: { runner: typeof runners.$inferSelect; owner: Me }

async function person(username: string): Promise<Me> {
  const [p] = await db.insert(people).values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true }).returning()
  return meFromPerson(p!)
}
async function addRepo(path: string): Promise<string> {
  const [r] = await db.insert(projectRepos).values({ projectId, externalId: Math.floor(Math.random() * 1_000_000), pathWithNamespace: path, webUrl: `https://gitlab.example/${path}`, defaultBranch: 'main' }).returning()
  return r!.id
}
const as = <T>(me: Me, fn: Parameters<typeof runWork<T>>[2]) => runWork(deps, { id: me.id, kind: 'person' }, fn)
const read = (request: Partial<KnowledgeReadRequest> = {}) => queueCodebaseOnboarding(deps, projectId, { me: pm, request: { topics: ['overview'], review: true, ...request } })
const taskRow = async (id: string) => (await db.select().from(agentTasks).where(eq(agentTasks.id, id)))[0]!
const fact = (title: string, body: string, repo: string | null = 'lab/app', over: Record<string, unknown> = {}) =>
  as(pm, (ctx) => createEntry(ctx, pm, { scope: 'project', projectId, type: 'fact', title, body, noAi: false, status: 'confirmed', sources: repo ? [{ repo, path: 'src/a.ts' }] : [], ...over } as never))
const start = async (request: Partial<KnowledgeReadRequest> = {}) => {
  const taskId = (await read(request))!
  const { runId } = await claimAgentTask(deps, rc, taskId)
  return { taskId, runId }
}
const finish = (runId: string) => agentSubmit(deps, rc, { runId, text: 'Read the code.' })
const live = () => db.select().from(knowledgeEntries).where(and(eq(knowledgeEntries.projectId, projectId), isNull(knowledgeEntries.supersededAt)))
const reason = (re: RegExp) => ({ body: { reason: expect.stringMatching(re) } })
const decide = (input: Partial<KnowledgeDecide> & { ids: string[] }, me = pm) => decideProposals(deps, me, projectId, { action: 'confirm', kinds: ['new'], ...input })

beforeEach(async () => {
  db = await testDb()
  await resetDb(db)
  deps = { ...(await testDeps()), now: () => new Date() }
  pm = await person('pm')
  outsider = await person('outsider')
  const [p] = await db.insert(projects).values({ name: 'Lab' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values({ projectId, personId: pm.id, roles: ['PM'] })
  repoA = await addRepo('lab/app')
  repoB = await addRepo('lab/api')
  const { hash, prefix } = newRunnerToken()
  const [r] = await db
    .insert(runners)
    .values({ name: 'dev-runner', kind: 'dev-machine', ownerId: pm.id, accountType: 'api-key', capabilities: ['agent'], mode: 'unattended', maxConcurrent: 2, tokenHash: hash, tokenPrefix: prefix, createdBy: pm.id })
    .returning()
  rc = { runner: r!, owner: pm }
})
afterEach(async () => {
  await (deps?.jobs as InlineJobQueue | undefined)?.drain()
})

describe('starting a read', () => {
  it('takes the chosen repositories, topics and note, and the cost guide follows the topics', async () => {
    const id = (await read({ repoIds: [repoA], topics: ['design', 'overview'], note: 'Look at\nthe forms' }))!
    const t = await taskRow(id)
    expect(t).toMatchObject({ repoIds: [repoA], maxCostUsd: '3.00', knowledgeLeft: 0, createdBy: pm.id, exec: false, web: false })
    expect(t.goal).toContain('Note from the person who asked: Look at the forms')
    const [row] = await db.select().from(knowledgeOnboardings)
    expect(row).toMatchObject({ repoId: repoA, topics: ['overview', 'design'], review: true, readAt: null })
  })

  it('a queued read takes a second request in; a running one refuses what it does not cover', async () => {
    const id = (await read({ repoIds: [repoA] }))!
    expect(await read({ repoIds: [repoB], topics: ['api'], review: false, note: 'and the API' })).toBe(id)
    expect(await taskRow(id)).toMatchObject({ maxCostUsd: '3.00', goal: expect.stringContaining('and the API') })
    const rows = await db.select().from(knowledgeOnboardings)
    expect(rows.find((r) => r.repoId === repoA)).toMatchObject({ topics: ['overview'], review: true })
    expect(rows.find((r) => r.repoId === repoB)).toMatchObject({ topics: ['api'], review: false })
    expect(await db.select().from(agentTasks)).toHaveLength(1)

    await claimAgentTask(deps, rc, id)
    expect(await read({ repoIds: [repoA] })).toBe(id)
    await expect(read({ repoIds: [repoB] })).rejects.toMatchObject({ statusCode: 409, ...reason(/^knowledge_read_running$/) })
    await expect(read({ repoIds: [repoA], note: 'more' })).rejects.toMatchObject(reason(/^knowledge_read_running$/))
  })

  it('refuses a repository of another project', async () => {
    await expect(read({ repoIds: ['7b0c8f4e-5d0a-4a57-9f0b-0f3a3c1b2d10'] })).rejects.toMatchObject({ statusCode: 422, ...reason(/^unknown_repo$/) })
  })

  it('gives the agent the entries that cite the repositories, never decisions, no-AI ones or other repositories', async () => {
    const mine = await fact('Login', 'Uses OIDC.')
    const other = await fact('Orders', 'REST.', 'lab/api')
    const bare = await fact('Team', 'Three people.', null)
    await fact('Secret deal', 'x', 'lab/app', { noAi: true })
    await fact('Use Postgres', 'Agreed.', 'lab/app', { type: 'decision' })
    expect((await taskRow((await read({ repoIds: [repoA] }))!)).knowledgeIds).toEqual([mine])
    // Every repository: the ones without a source too.
    expect(new Set((await taskRow((await read())!)).knowledgeIds)).toEqual(new Set([mine, other, bare]))
  })
})

describe('more entries than one read checks', () => {
  it('counts what is left, tells the agent, and the next read takes those first', async () => {
    const total = KNOWLEDGE_REVIEW_MAX + 3
    await db.insert(knowledgeEntries).values(
      Array.from({ length: total }, (_, i) => ({
        lineageId: randomUUID(), version: 1, scope: 'project', projectId, type: 'fact', title: `Entry ${i}`, body: 'x', status: 'confirmed', sourceKind: 'person', createdBy: pm.id,
        sources: [{ repo: 'lab/app', path: `src/${i}.ts` }], createdAt: new Date(Date.UTC(2026, 11, 1, 0, i)),
      })) as never,
    )
    const { taskId, runId } = await start({ repoIds: [repoA] })
    const first = await taskRow(taskId)
    expect(first.knowledgeIds).toHaveLength(KNOWLEDGE_REVIEW_MAX)
    expect(await getAgentTask(db, pm, taskId)).toMatchObject({ knowledgeLeft: 3 })
    const { text } = await getAgentContextPack(deps, rc, runId)
    expect(text).toContain('3 more entries wait for the next read')
    expect(text).toMatch(/no output and no tool call, or after 8 hours/)
    expect(text).toContain('Cost: aim to stay within about $2.00')
    // The agent left every entry open; the ones without room still go first, and one that came due since goes before all.
    await finish(runId)
    const again = first.knowledgeIds.at(-1)!
    await db.update(knowledgeEntries).set({ dueAt: new Date(Date.now() + 60_000), dueReason: 'source_changed' }).where(eq(knowledgeEntries.id, again))
    const second = await taskRow((await read({ repoIds: [repoA] }))!)
    expect(second.knowledgeLeft).toBe(3)
    expect(second.knowledgeIds[0]).toBe(again)
    expect(second.knowledgeIds.slice(1, 4).some((id) => first.knowledgeIds.includes(id))).toBe(false)
  })
})

describe('what a read proposes', () => {
  it('briefs the agent, pages the entries, and leaves unchanged knowledge silent', async () => {
    const a = await fact('Login', 'Uses OIDC.')
    const b = await fact('Export', 'CSV only.')
    const { runId } = await start({ topics: ['overview', 'api'] })
    const { text } = await getAgentContextPack(deps, rc, runId)
    expect(text).toContain('- lab/app: overview, api, check existing knowledge')
    expect(text).toContain('## Topic: api')
    expect(text).not.toContain('## Topic: design')
    expect(text).toContain('# Existing knowledge to check (2)')
    const page = await agentListStale(deps, rc, { runId, limit: 1, offset: 1 })
    expect(page).toMatchObject({ total: 2, entries: [{ id: b, status: 'confirmed' }] })

    await agentMarkChecked(deps, rc, { runId, knowledgeId: a, commit: 'abc1234' })
    // The same text again is a check too, not a proposal.
    expect(await agentWriteKnowledge(deps, rc, { runId, type: 'fact', title: 'Export', body: 'CSV only.', supersedes: b })).toBe(b)
    expect(await live()).toHaveLength(2)
    expect((await getEntry(db, pm, b))!.checkedAt).toBeTruthy()
  })

  it('proposes a change beside the confirmed text, also when the agent forgets to say which entry it is', async () => {
    const a = await fact('Export', 'CSV only.')
    const { runId } = await start()
    const p1 = await agentWriteKnowledge(deps, rc, { runId, type: 'fact', title: 'Export', body: 'CSV and XLSX.', supersedes: a, reason: 'XLSX was added.', sources: [{ repo: 'lab/app', path: 'src/x.ts' }] })
    expect(await getEntry(db, pm, p1)).toMatchObject({ status: 'draft', supersedesId: a, proposalReason: 'XLSX was added.' })
    expect(await getEntry(db, pm, a)).toMatchObject({ status: 'confirmed', body: 'CSV only.', supersededAt: null })
    // A retried run replaces its own proposal.
    const p2 = await agentWriteKnowledge(deps, rc, { runId, type: 'fact', title: ' export ', body: 'CSV, XLSX, PDF.' })
    expect((await live()).map((e) => e.id).sort()).toEqual([a, p2].sort())
    const newId = await as(pm, (ctx) => acceptVersion(ctx, pm, p2, {}))
    expect(await getEntry(db, pm, newId)).toMatchObject({ status: 'confirmed', version: 2, body: 'CSV, XLSX, PDF.', proposalReason: null })
  })

  it('proposes that an entry is no longer true; only a person takes it out of use, and can bring it back', async () => {
    const a = await fact('Fax gateway', 'Sends faxes.')
    const { runId } = await start()
    await expect(agentWriteKnowledge(deps, rc, { runId, type: 'fact', title: 'x', body: 'x', supersedes: a, noLongerTrue: true })).rejects.toMatchObject(reason(/^reason_required/))
    const p = await agentWriteKnowledge(deps, rc, { runId, type: 'fact', title: 'x', body: 'x', supersedes: a, noLongerTrue: true, reason: 'src/fax was removed.' })
    expect(await getEntry(db, pm, p)).toMatchObject({ title: 'Fax gateway', body: 'Sends faxes.', proposes: 'retire', supersedesId: a })
    expect((await getEntry(db, pm, a))!.supersededAt).toBeNull()

    expect(await decide({ ids: [p], kinds: ['new', 'changed'] })).toMatchObject({ done: [], skipped: [{ id: p, reason: 'not_chosen', title: 'Fax gateway' }] })
    expect(await decide({ ids: [p], kinds: ['retired'] })).toEqual({ done: [p], skipped: [] })
    expect(await live()).toHaveLength(0)
    expect((await db.select().from(events).where(eq(events.type, 'knowledge.retired')))).toHaveLength(1)

    const back = await as(pm, (ctx) => restoreEntry(ctx, pm, a))
    expect(await getEntry(db, pm, back)).toMatchObject({ status: 'confirmed', body: 'Sends faxes.', supersededAt: null })
    await expect(as(pm, (ctx) => restoreEntry(ctx, pm, a))).rejects.toMatchObject({ statusCode: 409 })
  })

  it('rewrites an earlier read’s unconfirmed draft in place, never what a person wrote or edited', async () => {
    const first = await start({ review: false })
    const d1 = await agentWriteKnowledge(deps, rc, { runId: first.runId, type: 'fact', title: 'Build', body: 'npm.', sources: [{ repo: 'lab/app', path: 'package.json' }] })
    const d2 = await agentWriteKnowledge(deps, rc, { runId: first.runId, type: 'fact', title: 'Deploy', body: 'By hand.', sources: [{ repo: 'lab/app', path: 'x' }] })
    await finish(first.runId)
    const edited = await as(pm, (ctx) => updateEntry(ctx, pm, d2, { body: 'By hand, on Fridays.' }))

    const second = await start()
    expect(new Set((await agentListStale(deps, rc, { runId: second.runId })).entries.map((e) => `${e.title}:${e.status}`))).toEqual(new Set(['Build:draft', 'Deploy:confirmed']))
    const n1 = await agentWriteKnowledge(deps, rc, { runId: second.runId, type: 'fact', title: 'Build', body: 'pnpm.' })
    const n2 = await agentWriteKnowledge(deps, rc, { runId: second.runId, type: 'fact', title: 'Deploy', body: 'By CI.' })
    expect((await getEntry(db, pm, d1))!.supersededAt).toBeTruthy()
    expect(await getEntry(db, pm, n1)).toMatchObject({ status: 'draft', supersedesId: null, version: 2 })
    expect(await getEntry(db, pm, n2)).toMatchObject({ status: 'draft', supersedesId: edited })
    expect(await getEntry(db, pm, edited)).toMatchObject({ status: 'confirmed', body: 'By hand, on Fridays.', supersededAt: null })
  })

  it('tells the agent what people dropped, and screens the reason', async () => {
    const first = await start({ review: false })
    const d = await agentWriteKnowledge(deps, rc, { runId: first.runId, type: 'fact', title: 'Trivia', body: 'x' })
    await expect(agentWriteKnowledge(deps, rc, { runId: first.runId, type: 'fact', title: 'Y', body: 'y', reason: 'key AKIAIOSFODNN7EXAMPLE' })).rejects.toMatchObject(reason(/^knowledge_refused/))
    await finish(first.runId)
    await as(pm, (ctx) => discardDraft(ctx, pm, d))
    const { runId } = await start()
    expect((await getAgentContextPack(deps, rc, runId)).text).toMatch(/# Dropped by people[^\n]*\n\n- Trivia/)
  })
})

describe('deciding many at once', () => {
  it('confirms new drafts, skips the rest with a reason, and is safe to repeat', async () => {
    const a = await fact('Export', 'CSV only.')
    const c = await fact('Login', 'LDAP.')
    const { runId } = await start()
    const write = (title: string, body: string, supersedes?: string) => agentWriteKnowledge(deps, rc, { runId, type: 'fact', title, body, supersedes, reason: 'r' })
    const n = await write('Search', 'Postgres.')
    const ch = await write('Export', 'CSV and XLSX.', a)
    const conflicting = await write('Login', 'OIDC.', c)
    const stale = await write('Queue', 'v1')
    const rewritten = await write('Queue', 'v2')
    await as(pm, (ctx) => updateEntry(ctx, pm, c, { body: 'LDAP and OIDC.' }))
    const ids = [n, ch, conflicting, stale, projectId]

    const first = await decide({ ids })
    expect(first.done).toEqual([n])
    expect(first.skipped.map((s) => [s.id, s.reason])).toEqual([[ch, 'not_chosen'], [conflicting, 'not_chosen'], [stale, 'changed'], [projectId, 'not_found']])
    const second = await decide({ ids, kinds: ['new', 'changed'] })
    expect(second.done).toEqual([ch])
    expect(second.skipped.map((s) => s.reason)).toEqual(['already', 'conflict', 'changed', 'not_found'])
    // Someone else's edit stands, and the proposal still waits.
    expect((await live()).filter((e) => e.title === 'Login' && e.status === 'confirmed')).toMatchObject([{ body: 'LDAP and OIDC.' }])
    expect(await getEntry(db, pm, conflicting)).toMatchObject({ status: 'draft', supersededAt: null })
    expect((await decide({ ids: [rewritten], action: 'discard' })).done).toEqual([rewritten])
    // The same event as confirming one by one, by the person.
    const evs = await db.select().from(events).where(eq(events.type, 'knowledge.confirmed'))
    expect(evs).toHaveLength(2)
    expect(evs.every((e) => e.actorId === pm.id)).toBe(true)
  })

  it('reports a person who may not write as not allowed, and changes nothing', async () => {
    const { runId } = await start()
    const n = await agentWriteKnowledge(deps, rc, { runId, type: 'fact', title: 'Search', body: 'Postgres.' })
    expect(await decide({ ids: [n] }, outsider)).toMatchObject({ done: [], skipped: [{ reason: 'not_allowed' }] })
    expect(await getEntry(db, pm, n)).toMatchObject({ status: 'draft' })
  })
})

const src = (repo: string, path: string) => ({ repo, path })
const design = (repo = 'lab/app', over: Record<string, unknown> = {}) => ({
  apps: [{ repo, name: repo, primary: true, colors: [{ name: 'primary', value: '#0b2545', role: 'primary', source: src(repo, 'src/theme.ts') }], kit: { shell: { brand: 'Lab', source: src(repo, 'layout.vue') } }, ...over }],
})

describe('the design document', () => {
  const write = (runId: string, d: unknown, body = '# Design', over: Record<string, unknown> = {}) =>
    agentWriteKnowledge(deps, rc, { runId, type: 'document', title: 'Design system', body, design: d as never, ...over })

  it('is written only when asked for, with checked tokens and sources, and screened', async () => {
    const plain = await start({ repoIds: [repoA] })
    await expect(write(plain.runId, design())).rejects.toMatchObject(reason(/^design_refused: this task/))
    await finish(plain.runId)

    const { runId } = await start({ repoIds: [repoA], topics: ['design'] })
    await expect(write(runId, { apps: [{ repo: 'lab/app', name: 'x', colors: [{ name: 'p', value: 'red;}', source: src('lab/app', 'a') }] }] })).rejects.toMatchObject(reason(/^design_refused: apps\.0\.colors\.0\.value/))
    await expect(write(runId, design('else/where'))).rejects.toMatchObject(reason(/^design_refused: else\/where/))
    await expect(write(runId, design('lab/app', { kit: { shell: { brand: 'Call 081-234-5678', source: src('lab/app', 'l') } } }))).rejects.toMatchObject(reason(/^knowledge_refused/))
    const id = await write(runId, design())
    const e = (await getEntry(db, pm, id))!
    expect(e).toMatchObject({ topic: 'design', status: 'draft', type: 'document' })
    expect(e.sources).toEqual(expect.arrayContaining([src('lab/app', 'src/theme.ts'), src('lab/app', 'layout.vue')]))
    expect(await projectDesignSystem(db, projectId)).toMatchObject({ entryId: id, status: 'draft', proposalId: null, design: { apps: [{ kit: { shell: { brand: 'Lab' } } }] } })
  })

  it('keeps the apps of repositories a later read did not cover, as a proposal beside the confirmed document', async () => {
    const first = await start({ repoIds: [repoA], topics: ['design'] })
    const d = await write(first.runId, design())
    await finish(first.runId)
    const doc = await as(pm, (ctx) => confirmEntry(ctx, pm, d))
    const { runId } = await start({ repoIds: [repoB], topics: ['design'] })
    await expect(agentWriteKnowledge(deps, rc, { runId, type: 'document', title: 'Design system', body: 'x', supersedes: doc })).rejects.toMatchObject(reason(/^design_required/))
    const p = await write(runId, design('lab/api'), '# Design 2', { reason: 'A second app.' })
    expect(await projectDesignSystem(db, projectId)).toMatchObject({ entryId: doc, status: 'confirmed', proposalId: p })
    const apps = splitDesignDoc((await getEntry(db, pm, p))!.body).design!.apps
    expect(apps.map((a) => [a.repo, a.primary])).toEqual([['lab/api', true], ['lab/app', false]])
  })

  it('refuses an edit that breaks the tokens and takes one that corrects them', async () => {
    const { runId } = await start({ topics: ['design'] })
    const id = await write(runId, design())
    const body = (await getEntry(db, pm, id))!.body
    await expect(as(pm, (ctx) => updateEntry(ctx, pm, id, { body: body.replace('#0b2545', 'red;') }))).rejects.toMatchObject({ statusCode: 422, ...reason(/^design_tokens_invalid/) })
    await expect(as(pm, (ctx) => updateEntry(ctx, pm, id, { body: 'no tokens' }))).rejects.toMatchObject(reason(/missing/))
    await as(pm, (ctx) => updateEntry(ctx, pm, id, { body: body.replace('"brand": "Lab"', '"brand": "Laboratory"') }))
    expect((await projectDesignSystem(db, projectId))!.design!.apps[0]!.kit!.shell!.brand).toBe('Laboratory')
  })
})

describe('routes', () => {
  let app: FastifyInstance & { deps: AppDeps }
  let fake: FakeGitLab
  afterEach(async () => {
    await (app.deps.jobs as InlineJobQueue).drain()
    await app.close()
    await fake.stop()
  })

  it('shows when each repository was read and whether it moved, starts a read, and decides, for the people of the project', async () => {
    fake = await startFakeGitLab()
    fake.addProject('dept/web', 77)
    fake.pushBranch(77, 'main')
    app = (await makeApp({ gitlab: new GitLabClient({ baseUrl: fake.url, policy: { allowLoopback: true }, token: 'secret-token', retryBaseMs: 1 }) })) as typeof app
    const boss = await login(app, 'boss', { staff: true })
    const nurse = await login(app, 'nurse2')
    const other = await login(app, 'other2', { staff: true })
    const pid = ((await app.inject({ method: 'POST', url: '/projects', headers: auth(boss), payload: { name: 'ward' } })).json() as { id: string }).id
    expect((await app.inject({ method: 'POST', url: `/projects/${pid}/repos`, headers: auth(boss), payload: { path: 'dept/web' } })).statusCode).toBe(201)
    await (app.deps.jobs as InlineJobQueue).drain()
    const get = (path: string, who = boss) => app.inject({ method: 'GET', url: `/projects/${pid}${path}`, headers: auth(who) })
    const post = (path: string, payload: object, who = boss) => app.inject({ method: 'POST', url: `/projects/${pid}${path}`, headers: auth(who), payload })

    expect((await get('/knowledge/repos')).json()).toMatchObject([{ path: 'dept/web', state: 'never', readAt: null, live: true }])
    for (const p of ['/knowledge/repos', '/design-system']) {
      expect((await get(p, nurse)).statusCode).toBe(403)
      expect((await get(p, other)).statusCode).toBe(404)
    }
    expect((await get('/design-system')).statusCode).toBe(404)
    expect((await post('/knowledge/onboarding', { topics: ['nope'] })).statusCode).toBe(400)
    expect((await post('/knowledge/onboarding', { topics: ['design'] })).statusCode).toBe(201)

    // A finished read at a known commit; the branch is where the fake host says.
    const [t] = await app.deps.db.select().from(agentTasks).where(eq(agentTasks.projectId, pid))
    await app.deps.db.update(agentTasks).set({ state: 'submitted' }).where(eq(agentTasks.id, t!.id))
    const set = (commitSha: string | null) => app.deps.db.update(knowledgeOnboardings).set({ readAt: new Date(), commitSha }).where(eq(knowledgeOnboardings.agentTaskId, t!.id))
    await set('0'.repeat(40))
    const [moved] = (await get('/knowledge/repos')).json() as { state: string; headCommit: string | null }[]
    expect(moved!.state).toBe(moved!.headCommit ? 'moved' : 'unknown')
    expect(moved!.headCommit).toBeTruthy()
    await set(moved!.headCommit)
    expect((await get('/knowledge/repos')).json()).toMatchObject([{ state: 'current', live: false, topics: ['overview', 'design'] }])
    await set(null)
    expect((await get('/knowledge/repos')).json()).toMatchObject([{ state: 'unknown' }])

    const [draft] = await app.deps.db
      .insert(knowledgeEntries)
      .values({ lineageId: '7b0c8f4e-5d0a-4a57-9f0b-0f3a3c1b2d10', version: 1, scope: 'project', projectId: pid, type: 'fact', title: 'A', body: 'b', status: 'draft', sourceKind: 'ai' })
      .returning()
    const body = { action: 'confirm', ids: [draft!.id] }
    expect((await post('/knowledge/decide', body, nurse)).statusCode).toBe(403)
    expect((await post('/knowledge/decide', body, other)).statusCode).toBe(404)
    expect((await post('/knowledge/decide', { ...body, ids: [] })).statusCode).toBe(400)
    expect((await post('/knowledge/decide', body)).json()).toEqual({ done: [draft!.id], skipped: [] })
    await app.deps.db.update(projects).set({ status: 'archived' }).where(eq(projects.id, pid))
    expect((await post('/knowledge/decide', body)).statusCode).toBe(409)
  })
})
