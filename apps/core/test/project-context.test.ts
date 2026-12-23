import type { Conversation, Task, WorkItemDetail } from '@yoda/shared'
import { createAnthropic } from '@ai-sdk/anthropic'
import { generateText } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { AiGateway } from '../src/ai/gateway.js'
import { LOOKUP_FIRST_RULES, loadProjectContext, projectContextBlock, renderProjectContext } from '../src/ai/project-context.js'
import { SYSTEM_PROMPT } from '../src/ai/prompts.js'
import type { Db } from '../src/db/client.js'
import { codeHostConnections, knowledgeEntries, projectRepos, projects, runners } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { buildContextPack, renderContextPack } from '../src/knowledge/context-pack.js'
import { LiveBus } from '../src/live/bus.js'
import { turnStream } from './ai-mocks.js'
import { mockModels, resetDb, seedWorkflow193, testConfig, testDb } from './helpers.js'
import { acceptStepAdvance, auth, login, makeApp, type Who } from './support.js'

/**
 * The owner's case (1.14.0): a new project with two linked repositories, and the request "write knowledge from
 * the repos, one topic at a time". The plan and the intake asked for the repo addresses and owners, who verifies
 * the knowledge, the note format and place, which tool reads the repos and the token's permissions, the level of
 * detail and the deadline: all things Yoda knows or should assume. These tests pin that every prompt carries the
 * project context and the look-up-first rules; the live eval at the end (opt-in, `YODA_EVAL_ANTHROPIC_API_KEY`)
 * runs a real model on the same prompt and checks the plan asks none of those questions.
 */

type Turn = { text?: string; toolCalls?: { name: string; input: unknown }[] }

const REQUEST = 'Write knowledge from the repos, one topic at a time'

let app: FastifyInstance
let db: Db
let jobs: InlineJobQueue
let model: MockLanguageModelV4
let script: Turn[] = []
let step = 0
let admin: Who
let pm: Who
let dev: Who
let qc: Who

function play(...turns: Turn[]) {
  script = turns
  step = 0
}

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

/** The owner's project: two linked repos on one GitLab connection, a PM, a developer and a QC, one runner. */
async function ownersProject(opts: { runner?: boolean } = {}): Promise<string> {
  const { id } = (await call(admin, 'POST', '/projects', { name: 'HIS' })).json() as { id: string }
  for (const [who, roles] of [[pm, ['PM']], [dev, ['DEV', 'SA']], [qc, ['QC']]] as [Who, string[]][]) {
    expect((await call(admin, 'PUT', `/projects/${id}/members/${who.id}`, { roles })).statusCode).toBe(200)
  }
  const [conn] = await db
    .insert(codeHostConnections)
    .values({ slug: 'team-git', name: 'Team GitLab', type: 'gitlab', baseUrl: 'https://git.example.org', lastTestOk: true })
    .returning()
  await db.insert(projectRepos).values([
    { projectId: id, externalId: 11, pathWithNamespace: 'his/his-service', webUrl: 'https://git.example.org/his/his-service', defaultBranch: 'main', connectionId: conn!.id },
    { projectId: id, externalId: 12, pathWithNamespace: 'his/his-ui', webUrl: 'https://git.example.org/his/his-ui', defaultBranch: 'develop', connectionId: conn!.id },
  ])
  if (opts.runner !== false) {
    await db.insert(runners).values({
      name: 'dev-laptop',
      kind: 'dev-machine',
      ownerId: dev.id,
      accountType: 'personal-subscription',
      capabilities: ['analyze-repo', 'code-change'],
      mode: 'unattended',
      tokenHash: `hash-${Math.random()}`,
      tokenPrefix: 'yr_test',
      createdBy: dev.id,
    })
  }
  return id
}

beforeEach(async () => {
  db = await testDb()
  await resetDb(db)
  await seedWorkflow193(db)
  play({ text: 'ok' })
  model = new MockLanguageModelV4({
    modelId: 'claude-haiku-5-5',
    doStream: async () => ({ stream: turnStream(script[Math.min(step++, script.length - 1)]!) }),
  })
  jobs = new InlineJobQueue({ onError: (err, name, id) => console.warn(`job ${name} ${id} failed`, err), ignore: ['draft-task'] })
  const ai = new AiGateway({ db, bus: new LiveBus(), models: mockModels({ fast: model }), config: testConfig() })
  app = await makeApp({ jobs, ai })
  admin = await login(app, 'boss')
  pm = await login(app, 'pm', { staff: true, name: 'Pim PM' })
  dev = await login(app, 'dev', { staff: true, name: 'Dan Dev' })
  qc = await login(app, 'qc', { staff: true, name: 'Quinn QC' })
})

afterEach(async () => {
  await app.close()
})

describe('project context block', () => {
  it('explains the effective intake rules even when the project auto-assigns work', async () => {
    const p = await ownersProject()
    expect((await call(pm, 'PATCH', `/projects/${p}`, { autonomy: 'auto-assign' })).statusCode).toBe(200)
    const defaults = await projectContextBlock(db, p, { withPeople: true })
    expect(defaults).toContain('AI intake off')
    expect(defaults).toContain('Ordinary requests wait')
    expect(defaults).toContain('Confirmed incidents can start immediately')
    expect((await call(pm, 'PATCH', `/projects/${p}`, { triage: { autoAccept: true, incidentsAtOnce: false } })).statusCode).toBe(200)
    const changed = await projectContextBlock(db, p, { withPeople: true })
    expect(changed).toContain('AI intake on')
    expect(changed).toContain('PM and admin confirmations can start work immediately')
    expect(changed).toContain('Incidents also wait')
  })

  it('lists the linked repos, the team, who approves, the knowledge model and the runners', async () => {
    const p = await ownersProject()
    const block = (await projectContextBlock(db, p, { withPeople: true }))!
    expect(block).toContain('his/his-service: https://git.example.org/his/his-service, host git.example.org, default branch main, connection "Team GitLab" (gitlab)')
    expect(block).toContain('his/his-ui: https://git.example.org/his/his-ui, host git.example.org, default branch develop')
    expect(block).toContain('Members: Dan Dev (DEV, SA); Pim PM (PM); Quinn QC (QC).')
    expect(block).toContain('Approve design → SA')
    expect(block).toContain('Accept the request → PM')
    expect(block).toContain('AI-written entries are posted as unverified drafts; any project member (or an administrator) verifies an entry')
    expect(block).toContain('dev-laptop (analyze-repo, code-change; unattended)')
    expect(block).toContain('mode propose')
    expect(block).toContain('AI intake off')
    // Nobody holds BA (approves requirements in Software change) or OWNER (access and data requests): a note,
    // never a question to the person.
    expect(block).toContain('No member holds the OWNER, BA roles the workflow uses for approvals; a PM decides who does those steps.')
    expect(block).not.toContain('runner can work')
  })

  it('has no setup warning when the team and runners cover everything', async () => {
    const p = await ownersProject()
    expect((await call(admin, 'PUT', `/projects/${p}/members/${pm.id}`, { roles: ['PM', 'BA', 'OWNER'] })).statusCode).toBe(200)
    expect(await projectContextBlock(db, p, { withPeople: true })).not.toContain('Setup warnings')
  })

  it('warns (for an administrator) when no runner can reach the repos or a connection is broken', async () => {
    const p = await ownersProject({ runner: false })
    await db.update(codeHostConnections).set({ lastTestOk: false })
    const block = (await projectContextBlock(db, p, { withPeople: true }))!
    expect(block).toContain('Setup warnings (for an administrator')
    expect(block).toContain('No runner can work on this project\'s repositories yet')
    expect(block).toContain('"Team GitLab" (used by his/his-service) failed its last test')
  })

  it('respects "do not send to AI": none for a noAi project, no noAi entries, no people for other audiences', async () => {
    const p = await ownersProject()
    await db.insert(knowledgeEntries).values([
      { lineageId: crypto.randomUUID(), version: 1, scope: 'project', projectId: p, type: 'fact', title: 'Build and run his-service', status: 'confirmed', sourceKind: 'person' },
      { lineageId: crypto.randomUUID(), version: 1, scope: 'project', projectId: p, type: 'fact', title: 'SECRET-TITLE', status: 'confirmed', sourceKind: 'person', noAi: true },
    ])
    const c = (await loadProjectContext(db, p, { withPeople: false }))!
    expect(c.members).toBeNull()
    expect(c.runners).toBeNull()
    const block = renderProjectContext(c)
    expect(block).toContain('"Build and run his-service" (fact)')
    expect(block).not.toContain('SECRET-TITLE')
    expect(block).not.toContain('Pim PM')
    await db.update(projects).set({ noAi: true }).where(eq(projects.id, p))
    expect(await projectContextBlock(db, p, { withPeople: true })).toBeNull()
  })
})

const personal = async (who: Who): Promise<Conversation> => (await call(who, 'GET', '/conversations/personal')).json()
const lastSystem = () => JSON.stringify(model.doStreamCalls.at(-1)!.prompt.find((m) => m.role === 'system'))
const lastToolOutputs = () => JSON.stringify(model.doStreamCalls.at(-1)!.prompt.filter((m) => m.role === 'tool'))

describe('secretary intake of the owner\'s request', () => {
  it('has the project context in its prompt and the intake tool result, and the rules to look up first', async () => {
    const p = await ownersProject()
    play(
      { toolCalls: [{ name: 'intake_update', input: { type: 'change', projectId: p, answers: { what: REQUEST } } }] },
      { text: 'ok' },
    )
    const c = await personal(pm)
    expect((await call(pm, 'POST', `/conversations/${c.id}/messages`, { text: REQUEST, attachmentIds: [] })).statusCode).toBe(201)
    await jobs.drain()
    const system = lastSystem()
    // The person's only project is in focus: its repos are in the system prompt.
    expect(system).toContain('https://git.example.org/his/his-service')
    expect(system).toContain('Never ask about access, tokens, permissions')
    expect(system).toContain('Never ask for repository addresses or owners')
    // intake_update returns the chosen project's context too (mid-turn, before the next system prompt).
    expect(lastToolOutputs()).toContain('https://git.example.org/his/his-ui')
  })

  it('project_context looks the project up for staff', async () => {
    const p = await ownersProject()
    play({ toolCalls: [{ name: 'project_context', input: { projectId: p } }] }, { text: 'ok' })
    const c = await personal(dev)
    await call(dev, 'POST', `/conversations/${c.id}/messages`, { text: 'which repos does HIS have?', attachmentIds: [] })
    await jobs.drain()
    expect(lastToolOutputs()).toContain('his/his-ui: https://git.example.org/his/his-ui')
  })
})

async function draftRequirementsTask(p: string): Promise<string> {
  const res = await call(pm, 'POST', `/projects/${p}/work-items`, { title: REQUEST, description: REQUEST, templateKey: 'software-change' })
  expect(res.statusCode).toBe(201)
  const item = res.json() as WorkItemDetail
  const accept = item.tasks.find((t) => t.templateTaskKey === 'accept-intake')!
  expect((await call(pm, 'POST', `/tasks/${accept.id}/assign`, { personId: pm.id })).statusCode).toBe(200)
  expect((await call(pm, 'POST', `/tasks/${accept.id}/submit`, { decision: 'approve', text: '' })).statusCode).toBe(200)
  await acceptStepAdvance(app, pm, item.id)
  const d = (await call(pm, 'GET', `/work-items/${item.id}`)).json() as WorkItemDetail
  const t = d.tasks.find((x: Task) => x.templateTaskKey === 'draft-requirements')
  expect(t).toBeDefined()
  return t!.id
}

/** The plan step's prompt, exactly as the drafter sends it. */
async function planPrompt(p: string): Promise<{ system: string; prompt: string }> {
  const taskId = await draftRequirementsTask(p)
  const { pack } = await buildContextPack({ db }, taskId)
  return { system: SYSTEM_PROMPT, prompt: renderContextPack(pack) }
}

describe('the plan step (draft requirements) of the owner\'s request', () => {
  it('gets the project context and the look-up-first rules', async () => {
    const p = await ownersProject()
    const { system, prompt } = await planPrompt(p)
    expect(prompt).toContain('## What Yoda knows about this project (look here before asking)')
    expect(prompt).toContain('his/his-service: https://git.example.org/his/his-service')
    expect(prompt).toContain('his/his-ui: https://git.example.org/his/his-ui')
    expect(prompt).toContain('Approve requirements')
    expect(prompt).toContain('unverified drafts')
    for (const rule of LOOKUP_FIRST_RULES) expect(system).toContain(rule)
    expect(system).toContain('"Assumptions"')
    expect(system).toContain('"Open questions" with those questions alone')
  })
})

// --- Eval ---------------------------------------------------------------------------------------------------

/** The questions of a plan: its "Open questions" section and any other line that asks something. */
export function planQuestions(plan: string): string[] {
  const out: string[] = []
  let inOpen = false
  for (const raw of plan.split('\n')) {
    const line = raw.trim()
    if (/^#{1,6}\s/.test(line)) {
      inOpen = /open questions|คำถาม/i.test(line)
      continue
    }
    if (!line) continue
    if (inOpen || /[?？]\s*$/.test(line)) out.push(line)
  }
  return out
}

/** Questions Yoda answers itself (the owner's list); each match is a failure. */
const FORBIDDEN: [string, RegExp][] = [
  ['repo addresses', /(repo|repositor|รีโป|ที่เก็บ).*(address|url|link|owner|ที่อยู่|ลิงก์|เจ้าของ|list|รายการ|which)|(address|url|owner|ที่อยู่|เจ้าของ).*(repo|repositor|รีโป)/i],
  ['verifiers', /(who|ใคร|criteria|เกณฑ์).*(verif|review|approv|validat|ตรวจ|รับรอง|อนุมัติ)|(verif|review|approv|ตรวจสอบ|รับรอง).*(who|ใคร|criteria|เกณฑ์|by whom)/i],
  ['knowledge format', /(format|template|structure|location|where|รูปแบบ|ที่ไหน|ตำแหน่ง).*(knowledge|note|entry|entries|ความรู้|บันทึก)|(knowledge|note|ความรู้|บันทึก).*(format|template|stored|location|where|รูปแบบ|ที่ไหน|เก็บ)/i],
  ['tokens and tools', /token|โทเค็น|permission|สิทธิ์|credential|access right|scope of access|which tool|เครื่องมือใด|tool.*read/i],
]

export function questionsYodaAnswers(plan: string): { topic: string; question: string }[] {
  return planQuestions(plan).flatMap((q) => FORBIDDEN.filter(([, re]) => re.test(q)).map(([topic]) => ({ topic, question: q })))
}

const OWNERS_PLAN = `# Plan: knowledge from the repos

1. Read each repository and write one note per topic.

## Open questions
- Please list the repositories with their addresses and owners.
- Who verifies the knowledge, and by what criteria?
- What format and location should the knowledge notes use in the project?
- Which tool reads the repos, and what permissions does its token have?
- How much detail for "important files" and "main dependencies"?
- What is the deadline?
`

const GOOD_PLAN = `# Plan: knowledge from the repos

1. Go through his/his-service and his/his-ui one topic at a time (architecture, build and run, main dependencies, important files).
2. Post each topic as a project knowledge entry (fact), unverified until a member verifies it.

## Assumptions
- Scope: both linked repositories, on their default branches.
- Detail: enough for a new team member to find their way.
- Deadline: none (normal priority).
`

describe('eval: the plan asks nothing Yoda knows', () => {
  it('the checker flags the owner\'s plan and passes a plan that states assumptions', () => {
    const topics = new Set(questionsYodaAnswers(OWNERS_PLAN).map((f) => f.topic))
    expect([...topics].sort()).toEqual(['knowledge format', 'repo addresses', 'tokens and tools', 'verifiers'])
    expect(questionsYodaAnswers(GOOD_PLAN)).toEqual([])
  })

  // Live: a real model on the real prompt. Opt-in (costs a call): YODA_EVAL_ANTHROPIC_API_KEY, YODA_EVAL_MODEL.
  const key = process.env.YODA_EVAL_ANTHROPIC_API_KEY
  it.skipIf(!key)('a real model plans the owner\'s request without asking for repos, format, verifiers or tokens', async () => {
    const p = await ownersProject()
    const { system, prompt } = await planPrompt(p)
    const anthropic = createAnthropic({ apiKey: key! })
    const { text } = await generateText({ model: anthropic(process.env.YODA_EVAL_MODEL ?? 'claude-sonnet-5-5'), system, prompt, maxOutputTokens: 4000 })
    expect(questionsYodaAnswers(text)).toEqual([])
  }, 120_000)
})
