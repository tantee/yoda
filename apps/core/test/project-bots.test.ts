import { randomUUID } from 'node:crypto'
import type { Conversation, Message, MyProjectBot, ProjectBotView } from '@yoda/shared'
import { MockLanguageModelV4 } from 'ai/test'
import { and, eq, inArray } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })
import { AiGateway } from '../src/ai/gateway.js'
import { buildApp, type AppDeps } from '../src/app.js'
import { channelChatIdle } from '../src/channel-chat/service.js'
import { channelLinks, conversations, defectReports, events, notificationChannelSettings, projectBotBindCodes, projectBotGroups, projectBotLinks, projectBots, projects as projectsTable, settingsAudit, timeEntries } from '../src/db/schema.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import { LiveBus } from '../src/live/bus.js'
import { linkOaWithCode, linkWithCode, OA_ATTEMPTS } from '../src/notifications/linking.js'
import { addressedText, groupCommand } from '../src/project-bots/line-groups.js'
import { masterKey, type MasterKeyLoad } from '../src/settings/crypto.js'
import { SettingsStore } from '../src/settings/store.js'
import { turnStream } from './ai-mocks.js'
import { FakeLine, lineSignature, startFakeLine } from './fake-line.js'
import { mockModels, resetDb, testDb, testDeps } from './helpers.js'
import { signToken } from './jwt.js'
import { auth, login, type Who } from './support.js'

// Fakes: obviously not real credentials.
const CREDS = { lineChannelAccessToken: 'test-line-access-token', lineChannelSecret: 'test-line-channel-secret' }
const OA_SECRET = 'test-project-oa-channel-secret'
const OA_TOKEN = 'test-project-oa-access-token-xxxx'
const KEY: MasterKeyLoad = { status: 'ok', key: masterKey(Buffer.alloc(32, 0x5a)) }
const PM_LINE = 'U00000000000000000000000000000pm'
const DEV_LINE = 'U0000000000000000000000000000dev'
const OUT_LINE = 'U0000000000000000000000000000out'
const GROUP = 'C0000000000000000000000000000grp'
/** A second group: the bind-command limiter counts per group across tests. */
const GROUP2 = 'C000000000000000000000000000grp2'

let line: FakeLine
let deps: AppDeps
let app: FastifyInstance
let jobs: InlineJobQueue
let model: MockLanguageModelV4
type Turn = Parameters<typeof turnStream>[0]
let script: Turn[] = []
let step = 0
let admin: Who
let pm: Who
let dev: Who
let outsider: Who
let projectId: string
let otherProjectId: string

const play = (...turns: Turn[]) => {
  script = turns
  step = 0
}
const systemOf = (i: number) => JSON.stringify(model.doStreamCalls[i]!.prompt.find((m) => m.role === 'system'))
const toolsOf = (i: number) => JSON.stringify(model.doStreamCalls[i]!.tools ?? [])
const toolNames = (i: number) => model.doStreamCalls[i]!.tools?.map((t) => t.name) ?? []
const toolOutputs = () => JSON.stringify(model.doStreamCalls.flatMap((c) => c.prompt.filter((m) => m.role === 'tool')))
const bangkokDay = (offset = 0) => new Date(Date.now() + offset * 86_400_000).toLocaleDateString('en-CA', { timeZone: 'Asia/Bangkok' })

async function signIn(username: string, opts: { staff?: boolean; authAgoS?: number } = {}): Promise<Who> {
  const token = await signToken({
    sub: `sub-${username}`,
    preferred_username: username,
    name: username,
    groups: opts.staff ? ['/it-dev'] : [],
    auth_time: Math.floor(Date.now() / 1000) - (opts.authAgoS ?? 30),
  })
  const res = await app.inject({ url: '/me', headers: { authorization: `Bearer ${token}` } })
  return { token, id: res.json().id }
}

const call = (who: Who, method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), payload: payload as object | undefined })

async function start(chat: Partial<AppDeps['config']> = {}) {
  const db = await testDb()
  await resetDb(db)
  line = await startFakeLine()
  play({ text: 'ok' })
  model = new MockLanguageModelV4({
    modelId: 'claude-haiku-5-5',
    doStream: async () => ({ stream: turnStream(script[Math.min(step++, script.length - 1)]!) }),
  })
  jobs = new InlineJobQueue({ onError: (err, name, id) => console.error(`job ${name} ${id} failed`, err) })
  const base = await testDeps()
  const config = {
    ...base.config,
    ...CREDS,
    lineApiUrl: line.url,
    bootstrapAdmins: ['boss'],
    lineChatEnabled: true,
    lineChatDebounceSeconds: 0.2,
    lineChatMaxWaitSeconds: 3,
    ...chat,
  }
  const ai = new AiGateway({ db, bus: new LiveBus(), models: mockModels({ fast: model }), config })
  const settings = await SettingsStore.open({ db, env: {}, masterKey: KEY, log: { warn: vi.fn(), info: vi.fn() }, channel: `settings_test_${randomUUID().slice(0, 8)}` })
  deps = await testDeps({ config, jobs, ai, settings })
  app = await buildApp(deps)
  admin = await signIn('boss', { staff: true })
  pm = await signIn('pm', { staff: true })
  dev = await login(app, 'dev', { staff: true, name: 'คุณเดฟ' })
  outsider = await login(app, 'out', { staff: true, name: 'คนนอก' })
  projectId = (await call(admin, 'POST', '/projects', { name: 'ระบบแล็บ' })).json().id
  otherProjectId = (await call(admin, 'POST', '/projects', { name: 'ระบบยา' })).json().id
  expect((await call(admin, 'PUT', `/projects/${projectId}/members/${pm.id}`, { roles: ['PM'] })).statusCode).toBe(200)
  expect((await call(admin, 'PUT', `/projects/${projectId}/members/${dev.id}`, { roles: ['DEV'] })).statusCode).toBe(200)
  expect((await call(admin, 'PUT', `/projects/${otherProjectId}/members/${outsider.id}`, { roles: ['PM'] })).statusCode).toBe(200)
  await db.update(notificationChannelSettings).set({ lineEnabled: true }).where(eq(notificationChannelSettings.id, 1))
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
})
afterEach(async () => {
  if (app) {
    await settle()
    await app.close()
    await line.stop()
  }
  vi.restoreAllMocks()
})

const db = () => deps.db
async function settle() {
  for (let i = 0; i < 3; i++) {
    await channelChatIdle()
    await jobs.drain()
  }
}
/** Group command replies go out in the background (the webhook answers first): wait for the newest one. */
const lastReply = (contains: string) => vi.waitFor(() => {
  const t = line.replies.at(-1)?.text ?? ''
  if (!t.includes(contains)) throw new Error(`last reply: ${t.slice(0, 60)}`)
  return t
})
const link = (who: Who, externalId: string) => db().insert(channelLinks).values({ personId: who.id, channel: 'line', externalId, linkedAt: new Date(Date.now() - 1000) })
const enable = (body: Record<string, unknown> = {}) => call(pm, 'PUT', `/projects/${projectId}/bot`, { enabled: true, ...body })

let seq = 0
function webhook(events: unknown[], opts: { url?: string; secret?: string } = {}) {
  const body = JSON.stringify({ destination: 'Utest', events })
  return app.inject({
    method: 'POST',
    url: opts.url ?? '/webhooks/line',
    headers: { 'content-type': 'application/json; charset=utf-8', 'x-line-signature': lineSignature(opts.secret ?? CREDS.lineChannelSecret, body) },
    payload: body,
  })
}
const groupText = (text: string, userId: string, extra: Record<string, unknown> = {}, groupId = GROUP) => ({
  type: 'message',
  timestamp: Date.now(),
  replyToken: `reply-${++seq}`,
  source: { type: 'group', groupId, userId },
  message: { id: String(5000 + ++seq), type: 'text', text, ...extra },
})
const userText = (text: string, userId: string) => ({
  type: 'message',
  timestamp: Date.now(),
  replyToken: `reply-${++seq}`,
  source: { type: 'user', userId },
  message: { id: String(9000 + ++seq), type: 'text', text },
})
const timeline = async (type: string) => db().select().from(events).where(and(eq(events.projectId, projectId), eq(events.type, type)))

describe('project bots: helpers', () => {
  it('reads group commands and messages addressed to the bot', () => {
    expect(groupCommand('/bind ระบบแล็บ')).toEqual({ kind: 'bind', words: 'ระบบแล็บ' })
    expect(groupCommand('ผูกโครงการ lab')).toEqual({ kind: 'bind', words: 'lab' })
    expect(groupCommand('bind-abcdefgh')).toEqual({ kind: 'code', code: 'BIND-ABCDEFGH' })
    expect(groupCommand('/unbind')).toEqual({ kind: 'unbind' })
    expect(groupCommand('โครงการอะไร')).toEqual({ kind: 'where' })
    expect(groupCommand('เราจะ bind กันไหม')).toBeNull()
    // LINE's own mention of the bot (isSelf) is taken out; other mentions stay.
    expect(addressedText('@Yoda ช่วยสรุปงาน @Somchai', [{ index: 0, length: 5, isSelf: true }, { index: 18, length: 8 }])).toBe('ช่วยสรุปงาน @Somchai')
    expect(addressedText('yoda: งานค้างมีอะไรบ้าง', undefined)).toBe('งานค้างมีอะไรบ้าง')
    expect(addressedText('โยดา งานค้าง', undefined)).toBe('งานค้าง')
    expect(addressedText('กินข้าวกันไหม', [{ index: 0, length: 3 }])).toBeNull()
  })
})

describe('project bots: settings', () => {
  beforeEach(() => start())

  it('its PM or an admin changes the bot; members read it; others get 404; every change is on the timeline and audited', async () => {
    const off = (await call(dev, 'GET', `/projects/${projectId}/bot`)).json() as ProjectBotView
    expect(off).toMatchObject({ enabled: false, name: 'ระบบแล็บ', canChat: false, canManage: false, oa: null, channels: { web: true, lineGroups: true, lineOa: false } })
    expect((await call(dev, 'PUT', `/projects/${projectId}/bot`, { enabled: true })).statusCode).toBe(403)
    expect((await call(outsider, 'GET', `/projects/${projectId}/bot`)).statusCode).toBe(404)
    expect((await call(outsider, 'PUT', `/projects/${projectId}/bot`, { enabled: true })).statusCode).toBe(404)

    const res = await enable({ displayName: 'น้องแล็บ', greeting: 'ถามเรื่องระบบแล็บได้เลยครับ' })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ enabled: true, name: 'น้องแล็บ', greeting: 'ถามเรื่องระบบแล็บได้เลยครับ', canManage: true, canChat: true })
    expect((await call(dev, 'GET', `/projects/${projectId}/bot`)).json()).toMatchObject({ enabled: true, name: 'น้องแล็บ', canChat: true, oa: null })
    const changed = await timeline('project.bot_changed')
    expect(changed).toHaveLength(1)
    expect(changed[0]!.payload).toMatchObject({ before: { enabled: false }, after: { enabled: true, displayName: 'น้องแล็บ' } })
    expect(changed[0]!.actorId).toBe(pm.id)
    const audits = await db().select().from(settingsAudit).where(eq(settingsAudit.action, 'project_bot.changed'))
    expect(audits).toHaveLength(1)
    expect(audits[0]!.key).toBe(`project:${projectId}`)
    // The same values again: nothing recorded.
    await enable({ displayName: 'น้องแล็บ', greeting: 'ถามเรื่องระบบแล็บได้เลยครับ' })
    expect(await timeline('project.bot_changed')).toHaveLength(1)
    // An admin may change it too.
    expect((await call(admin, 'PUT', `/projects/${projectId}/bot`, { web: false })).json()).toMatchObject({ channels: { web: false }, canChat: false })
  })

  it('takes a small PNG, JPEG or WebP avatar that is what it says; members fetch it', async () => {
    await enable()
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 1)])
    const bad = await call(pm, 'PUT', `/projects/${projectId}/bot/avatar`, { contentType: 'image/png', dataBase64: Buffer.from('<svg onload=alert(1)>').toString('base64') })
    expect(bad.statusCode).toBe(422)
    const ok = await call(pm, 'PUT', `/projects/${projectId}/bot/avatar`, { contentType: 'image/png', dataBase64: png.toString('base64') })
    expect(ok.statusCode).toBe(200)
    const url = (ok.json() as ProjectBotView).avatarUrl!
    expect(url).toMatch(new RegExp(`^/projects/${projectId}/bot/avatar\\?v=1$`))
    const img = await call(dev, 'GET', url)
    expect(img.statusCode).toBe(200)
    expect(img.headers['content-type']).toBe('image/png')
    expect(img.rawPayload.equals(png)).toBe(true)
    expect((await call(outsider, 'GET', url)).statusCode).toBe(404)
    expect((await call(pm, 'DELETE', `/projects/${projectId}/bot/avatar`)).json()).toMatchObject({ avatarUrl: null })
  })

  it('the LINE OA credentials are an admin\'s, need a recent sign-in, are sealed, never returned, and checked with LINE', async () => {
    await enable({ lineOa: true })
    const stale = await signIn('boss', { staff: true, authAgoS: 3600 })
    expect((await call(stale, 'PUT', `/projects/${projectId}/bot/line-oa`, { channelSecret: OA_SECRET, channelAccessToken: OA_TOKEN })).json()).toEqual({ error: 'reauth_required' })
    expect((await call(dev, 'PUT', `/projects/${projectId}/bot/line-oa`, { channelSecret: OA_SECRET })).statusCode).toBe(403)
    // Its PM manages the bot but never its OA's credentials: whoever holds the channel secret can sign its events.
    expect((await call(pm, 'PUT', `/projects/${projectId}/bot/line-oa`, { channelSecret: OA_SECRET, channelAccessToken: OA_TOKEN })).json()).toEqual({ error: 'forbidden', reason: 'admin_only' })
    expect((await call(pm, 'GET', `/projects/${projectId}/bot`)).json()).toMatchObject({ canManage: true, canSetCredentials: false })
    const res = await call(admin, 'PUT', `/projects/${projectId}/bot/line-oa`, { channelSecret: OA_SECRET, channelAccessToken: OA_TOKEN })
    expect(res.statusCode).toBe(200)
    const v = res.json() as ProjectBotView
    expect(v.oa).toMatchObject({ enabled: true, secretSet: true, tokenSet: true, checkResult: 'ok', basicId: '@yoda-test', unreadable: false })
    expect(v.canSetCredentials).toBe(true)
    expect(v.oa!.webhookUrl).toMatch(/^http:\/\/localhost:3000\/api\/webhooks\/line\/projects\/[A-Za-z0-9_-]{24}$/)
    expect(JSON.stringify(v)).not.toContain(OA_SECRET)
    expect(JSON.stringify(v)).not.toContain(OA_TOKEN)
    const [row] = await db().select().from(projectBots).where(eq(projectBots.projectId, projectId))
    expect(row!.oaTokenBlob!.toString('latin1')).not.toContain(OA_TOKEN)
    // The token was checked with LINE, with the OA's own token.
    expect(line.requests.find((r) => r.path === '/v2/bot/info')!.authorization).toBe(`Bearer ${OA_TOKEN}`)
    const oa = await timeline('project.bot_oa_changed')
    expect(oa.map((e) => e.payload)).toEqual([{ secret: 'set', token: 'set' }])
    expect(JSON.stringify(await db().select().from(settingsAudit))).not.toContain(OA_TOKEN)
    // Members never see the OA part.
    expect((await call(dev, 'GET', `/projects/${projectId}/bot`)).json().oa).toBeNull()
  })
})

describe('project bots: the web chat', () => {
  beforeEach(() => start())

  it('a member gets a project chat bound to the project: no project detection, the project in every call, billed to it', async () => {
    await enable({ displayName: 'น้องแล็บ' })
    expect((await call(dev, 'POST', `/projects/${projectId}/bot/conversation`)).statusCode).toBe(200)
    const { conversationId } = (await call(dev, 'POST', `/projects/${projectId}/bot/conversation`)).json()
    // Created once: the same conversation again.
    expect((await call(dev, 'POST', `/projects/${projectId}/bot/conversation`)).json().conversationId).toBe(conversationId)
    play({ text: 'งานค้างของระบบแล็บมี 2 งานครับ' })
    expect((await call(dev, 'POST', `/conversations/${conversationId}/messages`, { text: 'มีงานค้างอะไรบ้าง', attachmentIds: [] })).statusCode).toBe(201)
    await settle()
    const msgs = (await call(dev, 'GET', `/conversations/${conversationId}/messages`)).json() as Message[]
    expect(msgs.map((m) => [m.authorKind, m.text])).toEqual([
      ['person', 'มีงานค้างอะไรบ้าง'],
      ['ai', 'งานค้างของระบบแล็บมี 2 งานครับ'],
    ])
    const system = systemOf(0)
    expect(system).toContain('project bot of the project \\"ระบบแล็บ\\"')
    expect(system).toContain('never ask which project')
    // Project resolution is the main assistant's: no find_project here.
    expect(toolsOf(0)).not.toContain('find_project')
    expect(toolsOf(0)).not.toContain('propose_project')

    // In the conversation list, marked as the bot's; the focus cannot be moved.
    const list = (await call(dev, 'GET', '/conversations')).json() as Conversation[]
    expect(list.find((c) => c.id === conversationId)!.bot).toEqual({ projectId, name: 'น้องแล็บ', avatarUrl: null })
    expect((await call(dev, 'PATCH', `/conversations/${conversationId}`, { focusProjectId: otherProjectId })).statusCode).toBe(409)
    const mine = (await call(dev, 'GET', '/me/project-bots')).json() as MyProjectBot[]
    expect(mine).toEqual([expect.objectContaining({ projectId, name: 'น้องแล็บ', conversationId })])
    // The main assistant's own conversation is never the bot's.
    const personal = (await call(dev, 'GET', '/conversations/personal')).json() as Conversation
    expect(personal.id).not.toBe(conversationId)
    expect(personal.bot).toBeNull()
  })

  it('non-members cannot open it; a member removed loses it; a bot turned off takes no messages', async () => {
    await enable()
    expect((await call(outsider, 'POST', `/projects/${projectId}/bot/conversation`)).statusCode).toBe(404)
    expect((await call(outsider, 'GET', '/me/project-bots')).json()).toEqual([])
    const { conversationId } = (await call(dev, 'POST', `/projects/${projectId}/bot/conversation`)).json()
    await call(pm, 'PUT', `/projects/${projectId}/bot`, { enabled: false })
    expect((await call(dev, 'POST', `/conversations/${conversationId}/messages`, { text: 'ยังอยู่ไหม', attachmentIds: [] })).json()).toMatchObject({ reason: 'bot_off' })
    expect((await call(dev, 'POST', `/projects/${projectId}/bot/conversation`)).statusCode).toBe(409)
    await call(pm, 'PUT', `/projects/${projectId}/bot`, { enabled: true })
    expect((await call(admin, 'DELETE', `/projects/${projectId}/members/${dev.id}`)).statusCode).toBeLessThan(300)
    expect((await call(dev, 'GET', `/conversations/${conversationId}/messages`)).statusCode).toBe(404)
    expect(((await call(dev, 'GET', '/conversations')).json() as Conversation[]).some((c) => c.id === conversationId)).toBe(false)
  })

  it('timesheet and meeting tools are held to the bot project in code: other projects are refused and never read', async () => {
    await enable()
    // The dev works in both projects; the bot sees only its own.
    expect((await call(admin, 'PUT', `/projects/${otherProjectId}/members/${dev.id}`, { roles: ['DEV'] })).statusCode).toBe(200)
    const today = bangkokDay()
    await db().insert(timeEntries).values([
      { personId: dev.id, date: today, minutes: 60, projectId, category: 'dev', description: 'LAB-ROW', source: 'manual' },
      { personId: dev.id, date: today, minutes: 30, projectId: otherProjectId, category: 'dev', description: 'DRUG-ROW', source: 'manual' },
    ])
    const [drugRow] = await db().select().from(timeEntries).where(eq(timeEntries.description, 'DRUG-ROW'))
    const { conversationId } = (await call(dev, 'POST', `/projects/${projectId}/bot/conversation`)).json()
    play(
      {
        toolCalls: [
          { name: 'my_timesheet', input: { from: today, to: today } },
          { name: 'timesheet_context', input: { date: today } },
          { name: 'log_time', input: { entries: [{ date: today, minutes: 30, projectId: otherProjectId, category: 'dev', description: 'ELSEWHERE' }] } },
          { name: 'edit_time', input: { entryId: drugRow!.id, minutes: 5 } },
          { name: 'find_people', input: { projectId: otherProjectId } },
          { name: 'find_free_time', input: { personIds: [outsider.id] } },
          { name: 'propose_meeting', input: { title: 'ประชุมระบบยา', date: bangkokDay(2), start: '10:00', attendeeIds: [], projectId: otherProjectId } },
        ],
      },
      { toolCalls: [{ name: 'log_time', input: { entries: [{ date: today, minutes: 15, category: 'dev', description: 'IN-PROJECT' }] } }] },
      { text: 'เรียบร้อยครับ' },
    )
    await call(dev, 'POST', `/conversations/${conversationId}/messages`, { text: 'บันทึกงานให้หน่อย', attachmentIds: [] })
    await settle()
    // Personal, not the project's: no set_away, no to-do across projects.
    expect(toolNames(0)).toEqual(expect.arrayContaining(['my_timesheet', 'log_time', 'find_people', 'propose_meeting']))
    expect(toolNames(0)).not.toContain('set_away')
    expect(toolNames(0)).not.toContain('my_todo')
    // Nor the person's private appointments (1.71.0): those belong to their own chat, not a project's.
    for (const name of ['propose_personal_entry', 'propose_personal_change', 'propose_personal_cancel']) expect(toolNames(0)).not.toContain(name)
    expect(JSON.stringify(model.doStreamCalls[0]!.prompt)).not.toContain('propose_personal_entry')
    const out = toolOutputs()
    expect(out).toContain('LAB-ROW')
    expect(out).not.toContain('DRUG-ROW')
    expect(out).not.toContain('ระบบยา')
    // log_time, edit_time, find_people, find_free_time and propose_meeting refused.
    expect(JSON.stringify(model.doStreamCalls[1]!.prompt.filter((m) => m.role === 'tool')).match(/one project only/g)?.length).toBe(5)
    const rows = await db().select().from(timeEntries).where(eq(timeEntries.personId, dev.id))
    expect(rows.map((r) => [r.description, r.minutes, r.projectId]).sort()).toEqual(
      [
        ['DRUG-ROW', 30, otherProjectId],
        ['IN-PROJECT', 15, projectId],
        ['LAB-ROW', 60, projectId],
      ].sort(),
    )
  })

  it('the intake in a bot chat files into the bot project only, and reads only its defect reports', async () => {
    await enable()
    expect((await call(admin, 'PUT', `/projects/${otherProjectId}/members/${dev.id}`, { roles: ['DEV'] })).statusCode).toBe(200)
    // Request triage (1.90) off: the developer creates the items directly.
    await db().update(projectsTable).set({ triage: { enabled: false } }).where(inArray(projectsTable.id, [projectId, otherProjectId]))
    const item = async (p: string, title: string) => { const r = await call(dev, 'POST', `/projects/${p}/work-items`, { title, templateKey: 'bug-fix' }); expect(r.json()).toMatchObject({ id: expect.any(String) }); return r.json().id as string }
    const report = (workItemId: string, actual: string) => ({
      workItemId, kind: 'defect', severity: 'major', steps: [], actual, pageUrl: 'https://app.example.org/', backendBuilds: [], client: {} as never, capturedAt: new Date(), reportedBy: dev.id, sensitive: false,
    })
    await db().insert(defectReports).values([report(await item(projectId, 'แล็บค้าง'), 'LAB-DEFECT'), report(await item(otherProjectId, 'ยาค้าง'), 'DRUG-DEFECT')])
    const { conversationId } = (await call(dev, 'POST', `/projects/${projectId}/bot/conversation`)).json()
    play(
      { toolCalls: [{ name: 'intake_update', input: { type: 'bug', projectId: otherProjectId } }, { name: 'my_defect_reports', input: {} }] },
      { text: 'ok' },
    )
    await call(dev, 'POST', `/conversations/${conversationId}/messages`, { text: 'แจ้งปัญหาหน่อย', attachmentIds: [] })
    await settle()
    const out = JSON.stringify(model.doStreamCalls[1]!.prompt.filter((m) => m.role === 'tool'))
    expect(out).toContain('one project only')
    expect(out).toContain('LAB-DEFECT')
    expect(out).not.toContain('DRUG-DEFECT')
  })

  it('an older bot conversation is not unarchived while another one is open (409, not an error)', async () => {
    await enable()
    const first = (await call(dev, 'POST', `/projects/${projectId}/bot/conversation`)).json().conversationId as string
    expect((await call(dev, 'PATCH', `/conversations/${first}`, { archived: true })).statusCode).toBeLessThan(300)
    const second = (await call(dev, 'POST', `/projects/${projectId}/bot/conversation`)).json().conversationId as string
    expect(second).not.toBe(first)
    const res = await call(dev, 'PATCH', `/conversations/${first}`, { archived: false })
    expect(res.statusCode).toBe(409)
    expect(res.json()).toEqual({ error: 'invalid_state', reason: 'bot_conversation_open' })
  })

  it('a "do not send to AI" project: the bot never calls the AI', async () => {
    await enable()
    await db().update(projectsTable).set({ noAi: true }).where(eq(projectsTable.id, projectId))
    const { conversationId } = (await call(dev, 'POST', `/projects/${projectId}/bot/conversation`)).json()
    await call(dev, 'POST', `/conversations/${conversationId}/messages`, { text: 'สรุปงานให้หน่อย', attachmentIds: [] })
    await settle()
    expect(model.doStreamCalls).toHaveLength(0)
    const msgs = (await call(dev, 'GET', `/conversations/${conversationId}/messages`)).json() as Message[]
    expect(msgs.at(-1)!.text).toMatch(/^\[\[secretary\.failed:no_ai/)
  })
})

describe('project bots: LINE groups on the main account', () => {
  beforeEach(() => start())

  it('a PM binds a group with /bind; mentions go to the bot as the person who wrote; other talk is ignored', async () => {
    await enable({ displayName: 'น้องแล็บ', greeting: 'สวัสดีทีมแล็บ' })
    await link(pm, PM_LINE)
    await link(dev, DEV_LINE)
    await webhook([{ type: 'join', replyToken: 'reply-join', source: { type: 'group', groupId: GROUP } }])
    await webhook([groupText('/bind ระบบแล็บ', PM_LINE)])
    await settle()
    expect(await lastReply('ผูกกลุ่มนี้กับโครงการ "ระบบแล็บ" แล้ว')).toContain('สวัสดีทีมแล็บ')
    const [g] = await db().select().from(projectBotGroups)
    expect(g).toMatchObject({ groupId: GROUP, projectId, kind: 'group', boundBy: pm.id })
    expect((await timeline('project.bot_group_bound')).map((e) => e.payload)).toEqual([{ groupId: GROUP, via: 'command' }])
    expect((await call(dev, 'GET', `/projects/${projectId}/bot`)).json().groups).toHaveLength(1)

    play({ text: 'งานค้าง 2 งานครับ' })
    await webhook([groupText('กินข้าวกันไหม', DEV_LINE)])
    await webhook([groupText('@น้องแล็บ งานค้างมีอะไรบ้าง', DEV_LINE, { mention: { mentionees: [{ index: 0, length: 9, isSelf: true }] } })])
    await settle()
    expect(model.doStreamCalls).toHaveLength(1)
    expect(JSON.stringify(model.doStreamCalls[0]!.prompt)).toContain('งานค้างมีอะไรบ้าง')
    expect(JSON.stringify(model.doStreamCalls[0]!.prompt)).not.toContain('กินข้าว')
    expect(systemOf(0)).toContain('project bot of the project')
    // The answer goes to the group; no loading animation in a group.
    expect(line.sent.at(-1)!.text).toBe('งานค้าง 2 งานครับ')
    expect(line.loadings).toHaveLength(0)
    // It is the dev's conversation with the bot (on the web too).
    const [c] = await db().select().from(conversations).where(and(eq(conversations.ownerId, dev.id), eq(conversations.botProjectId, projectId)))
    expect(c).toBeDefined()
    const msgs = (await call(dev, 'GET', `/conversations/${c!.id}/messages`)).json() as Message[]
    expect(msgs.map((m) => [m.authorKind, m.source, m.text])).toEqual([
      ['person', 'line', 'งานค้างมีอะไรบ้าง'],
      ['ai', 'line', 'งานค้าง 2 งานครับ'],
    ])

    // /unbind by the PM.
    await webhook([groupText('/unbind', PM_LINE)])
    await settle()
    expect(await db().select().from(projectBotGroups)).toHaveLength(0)
    expect((await timeline('project.bot_group_unbound')).map((e) => e.payload)).toEqual([{ groupId: GROUP, via: 'command' }])
  })

  it('a group is a shared audience: no tools, no personal view, none of the asker\'s private messages', async () => {
    await enable({ displayName: 'น้องแล็บ' })
    await link(pm, PM_LINE)
    await link(dev, DEV_LINE)
    // The dev asked the bot something privately on the web first (the same conversation the group's turns go to).
    const { conversationId } = (await call(dev, 'POST', `/projects/${projectId}/bot/conversation`)).json()
    play({ text: 'คำตอบส่วนตัว PRIVATE-ANSWER' })
    await call(dev, 'POST', `/conversations/${conversationId}/messages`, { text: 'PRIVATE-QUESTION ชั่วโมงทำงานของผม', attachmentIds: [] })
    await settle()
    expect(model.doStreamCalls).toHaveLength(1)
    expect(toolNames(0)).toContain('my_timesheet')
    await webhook([groupText('/bind ระบบแล็บ', PM_LINE)])
    await settle()
    await lastReply('แล้ว')
    play({ text: 'ถามบอทแบบส่วนตัวได้เลยครับ' })
    await webhook([groupText('yoda ชั่วโมงทำงานของผมเท่าไร', DEV_LINE)])
    await settle()
    expect(model.doStreamCalls).toHaveLength(2)
    // No tools at all: nothing personal (timesheet, calendar, to-do), nothing proposed in the asker's name.
    expect(toolNames(1).filter((n) => n !== 'update_plan')).toEqual([])
    const prompt = JSON.stringify(model.doStreamCalls[1]!.prompt)
    expect(prompt).toContain('ชั่วโมงทำงานของผมเท่าไร')
    expect(prompt).not.toContain('PRIVATE-QUESTION')
    expect(prompt).not.toContain('PRIVATE-ANSWER')
    expect(systemOf(1)).toContain('answering in a group chat')
    expect(systemOf(1)).not.toContain('Timesheet (บันทึกงาน)')
    expect(line.sent.at(-1)!.text).toBe('ถามบอทแบบส่วนตัวได้เลยครับ')
    // Other projects' bots are never named in a group (they may not be the group's business).
    expect(systemOf(1)).not.toContain('ระบบยา')
  })

  it('a private question asked while a group batch waits stays private: own conversations, own answers, nothing crosses', async () => {
    await enable({ displayName: 'น้องแล็บ' })
    // The dev can also use another project's bot: its name must not reach the group's prompt.
    expect((await call(admin, 'PUT', `/projects/${otherProjectId}/members/${dev.id}`, { roles: ['DEV'] })).statusCode).toBe(200)
    expect((await call(outsider, 'PUT', `/projects/${otherProjectId}/bot`, { enabled: true })).statusCode).toBe(200)
    await link(pm, PM_LINE)
    await link(dev, DEV_LINE)
    await webhook([groupText('/bind ระบบแล็บ', PM_LINE, {}, GROUP2)])
    await settle()
    await lastReply('แล้ว')
    const { conversationId: privateId } = (await call(dev, 'POST', `/projects/${projectId}/bot/conversation`)).json()
    const pushesBefore = line.sent.length
    play({ text: 'ANSWER' })
    // The group question waits out the debounce; the private one is asked meanwhile, on the web.
    await webhook([groupText('yoda GROUP-QUESTION', DEV_LINE, {}, GROUP2)])
    await call(dev, 'POST', `/conversations/${privateId}/messages`, { text: 'PRIVATE-QUESTION', attachmentIds: [] })
    await settle()
    await vi.waitFor(() => expect(model.doStreamCalls).toHaveLength(2))
    await settle()
    const prompts = model.doStreamCalls.map((c) => JSON.stringify(c.prompt))
    const groupTurn = prompts.find((p) => p.includes('GROUP-QUESTION'))!
    const privateTurn = prompts.find((p) => p.includes('PRIVATE-QUESTION'))!
    expect(groupTurn).not.toContain('PRIVATE-QUESTION')
    expect(groupTurn).toContain('answering in a group chat')
    expect(groupTurn).not.toContain('ระบบยา')
    expect(privateTurn).not.toContain('GROUP-QUESTION')
    expect(privateTurn).not.toContain('answering in a group chat')
    // Two conversations: the private one (listed on the web) and the group's own (not listed, not writable there).
    const convs = await db().select().from(conversations).where(and(eq(conversations.ownerId, dev.id), eq(conversations.botProjectId, projectId)))
    expect(convs.map((c) => c.botGroup).sort()).toEqual([`g:${GROUP2}`, null].sort())
    const groupConv = convs.find((c) => c.botGroup)!
    const privateMsgs = (await call(dev, 'GET', `/conversations/${privateId}/messages`)).json() as Message[]
    expect(privateMsgs.map((m) => [m.authorKind, m.text])).toEqual([['person', 'PRIVATE-QUESTION'], ['ai', 'ANSWER']])
    const groupMsgs = (await call(dev, 'GET', `/conversations/${groupConv.id}/messages`)).json() as Message[]
    expect(groupMsgs.map((m) => [m.authorKind, m.text])).toEqual([['person', 'GROUP-QUESTION'], ['ai', 'ANSWER']])
    // The group got exactly its own answer, once.
    expect(line.sent.slice(pushesBefore).map((x) => x.text)).toEqual(['ANSWER'])
    expect(((await call(dev, 'GET', '/conversations')).json() as Conversation[]).some((c) => c.id === groupConv.id)).toBe(false)
    expect((await call(dev, 'POST', `/conversations/${groupConv.id}/messages`, { text: 'x', attachmentIds: [] })).json()).toMatchObject({ reason: 'group_conversation' })
  })

  it('only a linked PM binds; unlinked and non-member senders get a short prompt and no AI turn', async () => {
    await enable()
    await link(dev, DEV_LINE)
    await link(outsider, OUT_LINE)
    await webhook([groupText('/bind ระบบแล็บ', DEV_LINE)])
    await settle()
    await lastReply('ไม่พบโครงการ "ระบบแล็บ" ที่คุณเป็น PM')
    expect(await db().select().from(projectBotGroups)).toHaveLength(0)
    // A PM's one-time code from the project page binds it.
    const code = (await call(pm, 'POST', `/projects/${projectId}/bot/bind-code`)).json().code as string
    expect(code).toMatch(/^BIND-[A-Z2-9]{8}$/)
    await webhook([groupText(code, PM_LINE)])
    await settle()
    // The PM has not linked LINE: refused, the code is left.
    await lastReply('ยังไม่ได้เชื่อมกับ Yoda')
    expect(await db().select().from(projectBotGroups)).toHaveLength(0)
    await link(pm, PM_LINE)
    await webhook([groupText(code, PM_LINE)])
    await settle()
    expect(await db().select().from(projectBotGroups)).toHaveLength(1)
    expect((await timeline('project.bot_group_bound')).map((e) => e.payload)).toEqual([{ groupId: GROUP, via: 'code' }])
    // Used up.
    await webhook([groupText(code, PM_LINE)])
    await settle()
    await lastReply('รหัสไม่ถูกต้อง')

    await webhook([groupText('yoda ช่วยหน่อย', 'U000000000000000000000000000anon')])
    await webhook([groupText('yoda ขอดูงาน', OUT_LINE)])
    await settle()
    expect(model.doStreamCalls).toHaveLength(0)
    const texts = line.replies.map((r) => r.text).join('\n')
    expect(texts).toContain('ยังไม่ได้เชื่อมกับ Yoda')
    expect(texts).toContain('ตอบเฉพาะสมาชิกของโครงการ')
  })

  it('a group bound to another project is not taken by a PM who does not manage that one; used and expired codes go', async () => {
    await enable()
    expect((await call(outsider, 'PUT', `/projects/${otherProjectId}/bot`, { enabled: true })).statusCode).toBe(200)
    await link(pm, PM_LINE)
    await link(outsider, OUT_LINE)
    await webhook([groupText('/bind ระบบแล็บ', PM_LINE, {}, GROUP2)])
    await settle()
    await lastReply('แล้ว')
    // The other project's PM: by name, then by code; the group stays, the code is not used up.
    await webhook([groupText('/bind ระบบยา', OUT_LINE, {}, GROUP2)])
    await settle()
    await lastReply('ผูกกับโครงการอื่นอยู่')
    // An expired code of anyone's is pruned when a code is made.
    await db().insert(projectBotBindCodes).values({ code: 'BIND-EXPIRED2', projectId, createdBy: pm.id, expiresAt: new Date(Date.now() - 1000) })
    const code = (await call(outsider, 'POST', `/projects/${otherProjectId}/bot/bind-code`)).json().code as string
    expect((await db().select().from(projectBotBindCodes)).map((c) => c.code)).toEqual([code])
    await webhook([groupText(code, OUT_LINE, {}, GROUP2)])
    await settle()
    await lastReply('ผูกกับโครงการอื่นอยู่')
    expect((await db().select().from(projectBotGroups)).map((g) => g.projectId)).toEqual([projectId])
    // Its own PM unbinds; then the code binds it to the other project, and is gone once used.
    await webhook([groupText('/unbind', PM_LINE, {}, GROUP2)])
    await settle()
    await lastReply('ยกเลิก')
    await webhook([groupText(code, OUT_LINE, {}, GROUP2)])
    await settle()
    await lastReply('ระบบยา')
    expect((await db().select().from(projectBotGroups)).map((g) => g.projectId)).toEqual([otherProjectId])
    expect(await db().select().from(projectBotBindCodes)).toHaveLength(0)
    // An admin manages both: moving it is allowed.
    await link(admin, 'U000000000000000000000000000boss')
    await webhook([groupText('/bind ระบบแล็บ', 'U000000000000000000000000000boss', {}, GROUP2)])
    await settle()
    await lastReply('ผูกกลุ่มนี้กับโครงการ "ระบบแล็บ" แล้ว')
    expect((await db().select().from(projectBotGroups)).map((g) => g.projectId)).toEqual([projectId])
  })

  it('leaving the group unbinds it; the portal unbinds too', async () => {
    await enable()
    await link(pm, PM_LINE)
    await webhook([groupText('/bind ระบบแล็บ', PM_LINE)])
    await settle()
    await lastReply('แล้ว')
    expect((await call(pm, 'DELETE', `/projects/${projectId}/bot/groups/${GROUP}`)).json().groups).toEqual([])
    await webhook([groupText('/bind ระบบแล็บ', PM_LINE)])
    await webhook([{ type: 'leave', timestamp: Date.now(), source: { type: 'group', groupId: GROUP } }])
    await settle()
    expect(await db().select().from(projectBotGroups)).toHaveLength(0)
    expect((await timeline('project.bot_group_unbound')).map((e) => (e.payload as { via: string }).via)).toEqual(['portal', 'left'])
  })
})

describe('project bots: a project LINE OA', () => {
  beforeEach(() => start())

  async function setUpOa(): Promise<string> {
    await enable({ lineOa: true, greeting: 'สวัสดีครับ บอทระบบแล็บ' })
    const v = (await call(admin, 'PUT', `/projects/${projectId}/bot/line-oa`, { channelSecret: OA_SECRET, channelAccessToken: OA_TOKEN })).json() as ProjectBotView
    return new URL(v.oa!.webhookUrl!).pathname.replace(/^\/api/, '')
  }

  it('verifies with the OA secret, answers 1:1 chats with the OA token, scoped to the project', async () => {
    const url = await setUpOa()
    expect((await webhook([], { url, secret: CREDS.lineChannelSecret })).statusCode).toBe(401)
    expect((await webhook([], { url: '/webhooks/line/projects/nope-not-a-key-000000', secret: OA_SECRET })).statusCode).toBe(404)
    expect((await webhook([], { url, secret: OA_SECRET })).statusCode).toBe(200)

    // A main-account link never counts on the OA (PR #152 review): whoever holds the OA's secret can sign any user
    // id, so only a link made through this OA does.
    await link(dev, DEV_LINE)
    await webhook([userText('ระบบเป็นไงบ้าง', DEV_LINE)], { url, secret: OA_SECRET })
    await settle()
    expect(model.doStreamCalls).toHaveLength(0)
    expect(line.replies.at(-1)!.text).toContain('LINK-')
    const code = (await call(dev, 'POST', '/me/channel-links/line/code')).json().code as string
    await webhook([userText(code, DEV_LINE)], { url, secret: OA_SECRET })
    await settle()
    expect(await db().select().from(projectBotLinks)).toEqual([expect.objectContaining({ projectId, channel: 'line', externalId: DEV_LINE, personId: dev.id })])
    play({ text: 'ระบบแล็บปกติครับ' })
    await webhook([userText('ระบบเป็นไงบ้าง', DEV_LINE)], { url, secret: OA_SECRET })
    await settle()
    expect(model.doStreamCalls).toHaveLength(1)
    expect(systemOf(0)).toContain('project bot of the project')
    const sent = line.requests.filter((r) => r.path.startsWith('/v2/bot/message/') && r.status === 200)
    expect(sent.length).toBeGreaterThan(0)
    expect(sent.every((r) => r.authorization === `Bearer ${OA_TOKEN}`)).toBe(true)
    expect(line.sent.at(-1)!.text).toBe('ระบบแล็บปกติครับ')
  })

  it('an OA under another provider links its own user id with the usual LINK code; unlinked people get the prompt', async () => {
    const url = await setUpOa()
    const OA_USER = 'U00000000000000000000000000oauser'
    await webhook([{ type: 'follow', replyToken: 'reply-follow', timestamp: Date.now(), source: { type: 'user', userId: OA_USER } }], { url, secret: OA_SECRET })
    await webhook([userText('สวัสดี', OA_USER)], { url, secret: OA_SECRET })
    await settle()
    const greet = line.replies.find((r) => r.replyToken === 'reply-follow')!.text
    expect(greet).toContain('สวัสดีครับ บอทระบบแล็บ')
    expect(greet).toContain('LINK-')
    expect(model.doStreamCalls).toHaveLength(0)
    const code = (await call(dev, 'POST', '/me/channel-links/line/code')).json().code as string
    await webhook([userText(code, OA_USER)], { url, secret: OA_SECRET })
    await settle()
    expect(await db().select().from(projectBotLinks)).toEqual([expect.objectContaining({ projectId, channel: 'line', externalId: OA_USER, personId: dev.id })])
    // The person's main LINE link is not touched.
    expect(await db().select().from(channelLinks).where(eq(channelLinks.personId, dev.id))).toHaveLength(0)
    play({ text: 'ได้ครับ' })
    await webhook([userText('ขอสรุปงาน', OA_USER)], { url, secret: OA_SECRET })
    await settle()
    expect(model.doStreamCalls).toHaveLength(1)
    // Unfollow drops the OA link.
    await webhook([{ type: 'unfollow', timestamp: Date.now(), source: { type: 'user', userId: OA_USER } }], { url, secret: OA_SECRET })
    expect(await db().select().from(projectBotLinks)).toHaveLength(0)
  })

  it('invalid link codes are capped per OA over all its user ids, and do not lock the main account', async () => {
    const at = new Date()
    for (let i = 0; i < OA_ATTEMPTS.max; i++) expect(await linkOaWithCode(deps, projectId, 'LINK-WRONG000', `U${String(i).padStart(32, '0')}`, at)).toBe('invalid')
    // A new (forged) user id does not help: the OA as a whole is throttled.
    expect(await linkOaWithCode(deps, projectId, 'LINK-WRONG000', 'U00000000000000000000000000fresh', at)).toBe('throttled')
    // Another project's OA and the main account are not.
    expect(await linkOaWithCode(deps, otherProjectId, 'LINK-WRONG000', 'U00000000000000000000000000fresh', at)).toBe('invalid')
    expect(await linkWithCode(deps, 'line', 'LINK-WRONG000', DEV_LINE, at)).toBe('invalid')
  })

  it('an OA turned off answers 200 and does nothing', async () => {
    const url = await setUpOa()
    await call(pm, 'PUT', `/projects/${projectId}/bot`, { lineOa: false })
    await link(dev, DEV_LINE)
    expect((await webhook([userText('ฮัลโหล', DEV_LINE)], { url, secret: OA_SECRET })).statusCode).toBe(200)
    await settle()
    expect(model.doStreamCalls).toHaveLength(0)
    expect(line.requests.filter((r) => r.path.startsWith('/v2/bot/message/'))).toHaveLength(0)
  })
})
