import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { agentRuns, defectReports, people, projectMembers, projects, runners, runSessionEvents, tasks, workItems } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { pruneSessions, SESSION_STEPS_MAX } from '../src/runners/session.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { mockModels, resetDb, testDb } from './helpers.js'
import { thaiTranslator } from './ai-mocks.js'
import { AiGateway } from '../src/ai/gateway.js'
import { toTeamLanguage } from '../src/ai/language.js'
import type { AppDeps } from '../src/app.js'
import { TRANSLATED_MARK } from '@yoda/shared'
import { auth, login, makeApp, type Who } from './support.js'

let app: FastifyInstance
let base: string
let ownerId: string
let taskId: string
let workItemId: string
let projectId: string
const clients: Client[] = []

async function addRunner(name: string): Promise<{ id: string; token: string }> {
  const db = await testDb()
  const { token, hash, prefix } = newRunnerToken()
  const [r] = await db
    .insert(runners)
    .values({ name, kind: 'server', ownerId, accountType: 'api-key', capabilities: ['code-change'], mode: 'unattended', maxConcurrent: 2, tokenHash: hash, tokenPrefix: prefix, createdBy: ownerId })
    .returning()
  return { id: r!.id, token }
}

async function claim(token: string): Promise<string> {
  const client = new Client({ name: 'session-test', version: '0.0.0' })
  clients.push(client)
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
  const res = (await client.callTool({ name: 'claim_task', arguments: { taskId } })) as { content: { text: string }[] }
  return JSON.parse(res.content[0]!.text).runId as string
}

async function progress(token: string, runId: string, note: string): Promise<void> {
  await clients.at(-1)!.callTool({ name: 'post_progress', arguments: { runId, note } })
  void token
}

const step = (over: Record<string, unknown> = {}) => ({ at: new Date().toISOString(), kind: 'text', text: 'Reading the code', ...over })

const post = (token: string, runId: string, events: unknown[]) =>
  app.inject({ method: 'POST', url: `/runner/runs/${runId}/session`, headers: { authorization: `Bearer ${token}` }, payload: { events } })

let dev: Who

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  app = await makeApp()
  const [owner] = await db.insert(people).values({ keycloakSub: 'sub-dev', username: 'dev', displayName: 'dev', lastSeenStaff: true }).returning()
  ownerId = owner!.id
  const [p] = await db.insert(projects).values({ name: 'Lab', autonomy: 'auto-assign' }).returning()
  projectId = p!.id
  await db.insert(projectMembers).values({ projectId, personId: ownerId, roles: ['DEV'] })
  const templateId = (await latestTemplate(db, 'bug-fix'))!.id
  const [w] = await db.insert(workItems).values({ projectId, templateId, title: 'Fix lab report', ownerId, currentStepKey: 'dev' }).returning()
  workItemId = w!.id
  const [t] = await db
    .insert(tasks)
    .values({ workItemId, projectId, stepKey: 'dev', attempt: 1, type: 'ai', role: 'DEV', executor: 'ai', state: 'open', templateTaskKey: 'implement' })
    .returning()
  taskId = t!.id
  await app.listen({ port: 0, host: '127.0.0.1' })
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
  dev = await login(app, 'dev', { staff: true })
})

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close().catch(() => {})))
  await (app.deps.jobs as InlineJobQueue).drain()
  await app.close()
})

describe('run sessions', () => {
  it('stores the runner\'s steps in order, redacted, and shows them with progress notes to staff who see the task', async () => {
    const r1 = await addRunner('r1')
    const runId = await claim(r1.token)
    const first = await post(r1.token, runId, [
      step(),
      step({ kind: 'tool_call', tool: 'Bash', text: `curl -H "${'Author'}ization: Bearer ${'abcdefgh'}ijklmnop" https://x` }),
      step({ kind: 'tool_result', tool: 'Bash', ok: true, text: `DB_PASSWORD=hunter22 and ${'glpat'}-ABCDEFGHIJKLMNOPQRST` }),
    ])
    expect(first.statusCode).toBe(200)
    expect(first.json()).toEqual({ stored: 3, full: false })
    expect((await post(r1.token, runId, [step({ kind: 'result', ok: true, text: 'Done' })])).json()).toEqual({ stored: 1, full: false })
    await progress(r1.token, runId, 'halfway')

    const runs = await app.inject({ url: `/tasks/${taskId}/runs`, headers: auth(dev) })
    expect(runs.statusCode).toBe(200)
    expect(runs.json()).toEqual([{ id: runId, state: 'running', runnerName: 'r1', startedAt: expect.any(String), endedAt: null, steps: 4 }])

    const res = await app.inject({ url: `/runs/${runId}/session`, headers: auth(dev) })
    expect(res.statusCode).toBe(200)
    const body = res.json()
    expect(body.events.map((e: { seq: number; kind: string }) => [e.seq, e.kind])).toEqual([
      [1, 'text'],
      [2, 'tool_call'],
      [3, 'tool_result'],
      [4, 'result'],
    ])
    const all = JSON.stringify(body.events)
    expect(all).not.toContain('abcdefghijklmnop')
    expect(all).not.toContain('hunter22')
    expect(all).not.toContain('glpat-ABCD')
    expect(body.events[2]).toMatchObject({ tool: 'Bash', ok: true })
    expect(body.progress).toEqual([{ at: expect.any(String), note: 'halfway' }])
    expect(body).toMatchObject({ more: false, full: false, run: { id: runId, steps: 4 } })
    // After a cursor: only newer steps.
    expect((await app.inject({ url: `/runs/${runId}/session?after=3`, headers: auth(dev) })).json().events.map((e: { seq: number }) => e.seq)).toEqual([4])
  })

  it('refuses other runners, unknown runs, people without the project and requesters', async () => {
    const r1 = await addRunner('r1')
    const r2 = await addRunner('r2')
    const runId = await claim(r1.token)
    expect((await post(r2.token, runId, [step()])).statusCode).toBe(404)
    expect((await post(r1.token, crypto.randomUUID(), [step()])).statusCode).toBe(404)
    expect((await post('yoda_rt_nope', runId, [step()])).statusCode).toBe(401)
    expect((await app.inject({ method: 'POST', url: `/runner/runs/${runId}/session`, headers: auth(dev), payload: { events: [step()] } })).statusCode).toBe(401)
    expect((await post(r1.token, runId, [])).statusCode).toBe(400)
    expect((await post(r1.token, runId, [step({ kind: 'shell' })])).statusCode).toBe(400)

    const outsider = await login(app, 'outsider', { staff: true })
    expect((await app.inject({ url: `/runs/${runId}/session`, headers: auth(outsider) })).statusCode).toBe(404)
    expect((await app.inject({ url: `/tasks/${taskId}/runs`, headers: auth(outsider) })).statusCode).toBe(404)
    expect((await app.inject({ url: `/runs/${runId}/session/stream`, headers: auth(outsider) })).statusCode).toBe(404)
    const requester = await login(app, 'req')
    expect((await app.inject({ url: `/runs/${runId}/session`, headers: auth(requester) })).statusCode).toBe(403)
    expect((await app.inject({ url: `/runs/${runId}/session` })).statusCode).toBe(401)
  })

  it('takes late steps for a short while after the run ended, then refuses them', async () => {
    const r1 = await addRunner('r1')
    const runId = await claim(r1.token)
    const db = await testDb()
    await db.update(agentRuns).set({ state: 'succeeded', endedAt: new Date(Date.now() - 60_000) }).where(eq(agentRuns.id, runId))
    expect((await post(r1.token, runId, [step()])).statusCode).toBe(200)
    await db.update(agentRuns).set({ endedAt: new Date(Date.now() - 3600_000) }).where(eq(agentRuns.id, runId))
    const late = await post(r1.token, runId, [step()])
    expect(late.statusCode).toBe(409)
    expect(late.json()).toMatchObject({ error: 'invalid_state', reason: 'run_not_active' })
  })

  it('caps a run at SESSION_STEPS_MAX steps and says so', async () => {
    const r1 = await addRunner('r1')
    const runId = await claim(r1.token)
    const db = await testDb()
    const at = new Date()
    await db.insert(runSessionEvents).values(Array.from({ length: SESSION_STEPS_MAX - 2 }, (_, i) => ({ runId, seq: i + 1, at, kind: 'text', text: 'x' })))
    expect((await post(r1.token, runId, [step(), step(), step()])).json()).toEqual({ stored: 2, full: true })
    expect((await post(r1.token, runId, [step()])).json()).toEqual({ stored: 0, full: true })
    const session = (await app.inject({ url: `/runs/${runId}/session?after=${SESSION_STEPS_MAX - 3}`, headers: auth(dev) })).json()
    expect(session.full).toBe(true)
    expect(session.events.at(-1)).toMatchObject({ seq: SESSION_STEPS_MAX, kind: 'note', text: `session_full:${SESSION_STEPS_MAX}` })
  })

  it('streams new steps live to a viewer of the run, and never on /stream', async () => {
    const r1 = await addRunner('r1')
    const runId = await claim(r1.token)
    const ctl = new AbortController()
    const res = await fetch(`${base}/runs/${runId}/session/stream`, { headers: auth(dev), signal: ctl.signal })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let text = decoder.decode((await reader.read()).value)
    expect(text).toContain(': connected')
    const seen: string[] = []
    const unsub = app.deps.bus.subscribe((e) => seen.push(e.type))
    await post(r1.token, runId, [step({ text: 'live one' })])
    while (!text.includes('event: session')) text += decoder.decode((await reader.read()).value)
    const data = JSON.parse(/data: (.*)\n/.exec(text.slice(text.indexOf('event: session')))![1]!)
    expect(data).toMatchObject({ runId, events: [{ seq: 1, kind: 'text', text: 'live one' }] })
    expect(seen).toContain('run.session')
    unsub()
    ctl.abort()
    const { deliverable } = await import('../src/routes/stream.js')
    const me = { id: dev.id, isStaff: true, isAdmin: true } as never
    expect(await deliverable(await testDb(), me, { type: 'run.session', projectId, workItemId, taskId, conversationId: null, personId: null })).toBe(false)
  })

  it('prunes sessions of runs that ended long ago', async () => {
    const r1 = await addRunner('r1')
    const runId = await claim(r1.token)
    await post(r1.token, runId, [step()])
    const db = await testDb()
    expect(await pruneSessions(db, new Date())).toBe(0)
    await db.update(agentRuns).set({ state: 'succeeded', endedAt: new Date(Date.now() - 100 * 86_400_000) }).where(eq(agentRuns.id, runId))
    expect(await pruneSessions(db, new Date())).toBe(1)
    expect(await db.select().from(runSessionEvents)).toEqual([])
  })

  describe('security review of PR #166', () => {
    const useThai = (calls: string[] = []) => {
      const deps = app.deps as AppDeps
      deps.ai = new AiGateway({ db: deps.db, bus: deps.bus, models: mockModels({ fast: thaiTranslator('กำลังอ่านโค้ด', calls) }), config: deps.config })
      return calls
    }
    const translate = (runId: string, seq: number, who: Who = dev) =>
      app.inject({ method: 'POST', url: `/runs/${runId}/session/translate`, headers: auth(who), payload: { seq } })

    it('finding 3: on-demand translation is rate limited per person, on top of the cache', async () => {
      const calls = useThai()
      const r1 = await addRunner('r1')
      const runId = await claim(r1.token)
      await post(r1.token, runId, [step({ text: 'Reading the transfer service before the change' })])
      const codes: number[] = []
      for (let n = 0; n < 21; n++) codes.push((await translate(runId, 1)).statusCode)
      expect(codes.slice(0, 20).every((c) => c === 200)).toBe(true)
      expect(codes[20]).toBe(429)
      expect(calls).toHaveLength(1)
    })

    it('finding 6: a sensitive defect\'s session is never sent to the translator', async () => {
      const calls = useThai()
      const db = await testDb()
      await db.insert(defectReports).values({ workItemId, kind: 'defect', severity: 'major', steps: [], pageUrl: 'https://app.example.org/', backendBuilds: [], client: {} as never, capturedAt: new Date(), reportedBy: ownerId, sensitive: true })
      const r1 = await addRunner('r1')
      const runId = await claim(r1.token)
      await post(r1.token, runId, [step({ text: 'Patient HN 1234567 was moved to ward 5 by mistake' })])
      expect((await translate(runId, 1)).json()).toMatchObject({ text: expect.stringContaining('was moved to ward 5 by mistake'), translated: false })
      expect(calls).toHaveLength(0)
    })

    it('finding 1: the portal gets an original only for the exact text, in a project the reader sees', async () => {
      useThai()
      const english = 'Refused the transfer of a bed that is still in use.'
      const out = await toTeamLanguage(app.deps as AppDeps, { projectId, text: english, feature: 'x' })
      expect(out).toContain(TRANSLATED_MARK)
      const ask = (text: string, who: Who = dev) => app.inject({ method: 'POST', url: '/translations/original', headers: auth(who), payload: { text } })
      expect((await ask(out)).json()).toEqual({ original: { lang: 'en', text: english } })
      expect((await ask(out.replace('กำลัง', 'ได้'))).json()).toEqual({ original: null })
      expect((await ask(`ข้อความ\n\n${TRANSLATED_MARK}`)).json()).toEqual({ original: null })
      const outsider = await login(app, 'outsider', { staff: true })
      expect((await ask(out, outsider)).json()).toEqual({ original: null })
      // Re-review D: staff only; a person who is not staff gets 403, even with a member row in the project.
      const requester = await login(app, 'req')
      const db = await testDb()
      const [req] = await db.select().from(people).where(eq(people.username, 'req'))
      await db.insert(projectMembers).values({ projectId, personId: req!.id, roles: ['DEV'] })
      expect((await ask(out, requester)).statusCode).toBe(403)
      expect((await app.inject({ method: 'POST', url: '/translations/original', payload: { text: out } })).statusCode).toBe(401)
    })
  })
})
