import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { projectMembers, projectRepos, projects, tasks, workItemRepos, workItems } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

const HANDOFF_TOOLS = ['get_handoff', 'project_context', 'search_knowledge', 'post_progress', 'ask_human', 'write_knowledge', 'draft_hand_back']

let app: FastifyInstance
let base: string
let pm: Who
let dev: Who
let taskId: string
const clients: Client[] = []

beforeEach(async () => {
  const db = await testDb()
  await resetDb(db)
  app = await makeApp()
  pm = await login(app, 'pm', { staff: true })
  dev = await login(app, 'dev', { staff: true })
  const [p] = await db.insert(projects).values({ name: 'Lab', autonomy: 'auto-assign' }).returning()
  await db.insert(projectMembers).values([
    { projectId: p!.id, personId: pm.id, roles: ['PM'] },
    { projectId: p!.id, personId: dev.id, roles: ['DEV'] },
  ])
  const templateId = (await latestTemplate(db, 'bug-fix'))!.id
  const [w] = await db.insert(workItems).values({ projectId: p!.id, templateId, title: 'Fix lab report', ownerId: pm.id, currentStepKey: 'dev' }).returning()
  const [t] = await db
    .insert(tasks)
    .values({ workItemId: w!.id, projectId: p!.id, stepKey: 'dev', attempt: 1, type: 'ai', role: 'DEV', executor: 'ai', state: 'open', templateTaskKey: 'implement' })
    .returning()
  taskId = t!.id
  const [repo] = await db.insert(projectRepos).values({ projectId: p!.id, externalId: 42, pathWithNamespace: 'lab/report', webUrl: 'https://gitlab.example.org/lab/report', defaultBranch: 'main' }).returning()
  await db.insert(workItemRepos).values({ workItemId: w!.id, repoId: repo!.id })
  await app.listen({ port: 0, host: '127.0.0.1' })
  base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`
})

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close().catch(() => {})))
  await (app.deps.jobs as InlineJobQueue).drain()
  await app.close()
})

async function startHandoff(): Promise<string> {
  const mark = await app.inject({ method: 'PUT', url: `/tasks/${taskId}/outside`, headers: auth(pm), payload: { mode: 'code_agent', assigneeId: dev.id, reason: 'complex' } })
  expect(mark.statusCode, mark.body).toBe(200)
  const issued = await app.inject({ method: 'POST', url: `/tasks/${taskId}/handoffs`, headers: auth(dev), payload: { agentKind: 'claude-code' } })
  expect(issued.statusCode, issued.body).toBe(201)
  expect(issued.headers['cache-control']).toBe('no-store')
  const { code } = issued.json() as { code: string }
  const redeemed = await app.inject({ method: 'POST', url: '/handoff/redeem', payload: { code } })
  expect(redeemed.statusCode, redeemed.body).toBe(200)
  return (redeemed.json() as { token: string }).token
}

describe('handoff routes', () => {
  it('N2: bogus codes from many addresses never lock a real code out (the global count only warns)', async () => {
    for (let i = 0; i < 205; i++) {
      const r = await app.inject({ method: 'POST', url: '/handoff/redeem', payload: { code: 'ABCD-EFGH' }, remoteAddress: `10.0.${i >> 8}.${i & 255}` })
      expect(r.statusCode).toBe(401)
    }
    await startHandoff()
  })

  it('the task page panel: mark, issue, and what the developer may do', async () => {
    const before = await app.inject({ url: `/tasks/${taskId}/outside`, headers: auth(dev) })
    expect(before.json()).toMatchObject({ mark: null, canMark: true, canIssue: false, expected: { kind: 'code' } })
    await startHandoff()
    const after = await app.inject({ url: `/tasks/${taskId}/outside`, headers: auth(dev) })
    expect(after.json()).toMatchObject({ mark: { mode: 'code_agent', assigneeName: 'dev', byName: 'pm' }, canIssue: true, handoff: { state: 'open', agentKind: 'claude-code', personName: 'dev' } })
  })

  it('the CLI calls take a handoff token, never a Keycloak token; a wrong code is 401', async () => {
    expect((await app.inject({ method: 'POST', url: '/handoff/redeem', payload: { code: 'ABCD-EFGH' } })).statusCode).toBe(401)
    const token = await startHandoff()
    const bundle = await app.inject({ url: '/handoff/bundle', headers: { authorization: `Bearer ${token}` } })
    expect(bundle.statusCode).toBe(200)
    expect(bundle.json()).toMatchObject({ taskId, kind: 'code' })
    expect((await app.inject({ url: '/handoff/bundle', headers: auth(dev) })).statusCode).toBe(401)
    const release = await app.inject({ method: 'POST', url: '/handoff/release', headers: { authorization: `Bearer ${token}` } })
    expect(release.statusCode).toBe(204)
    expect((await app.inject({ url: '/handoff/bundle', headers: { authorization: `Bearer ${token}` } })).statusCode).toBe(401)
  })

  it('/mcp with a handoff token lists only the handoff tools and posts progress', async () => {
    const token = await startHandoff()
    const client = new Client({ name: 'handoff-test', version: '0.0.0' })
    clients.push(client)
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }))
    const { tools } = await client.listTools()
    expect(tools.map((t) => t.name).sort()).toEqual([...HANDOFF_TOOLS].sort())
    const res = (await client.callTool({ name: 'post_progress', arguments: { note: 'Halfway.' } })) as { isError?: boolean; content: { text: string }[] }
    expect(res.isError).toBeFalsy()
    const denied = (await client.callTool({ name: 'claim_task', arguments: { taskId } })) as { isError?: boolean; content: { text: string }[] }
    expect(denied.isError).toBe(true)
    expect(JSON.parse(denied.content[0]!.text)).toEqual({ code: 'unknown_tool' })
  })
})
