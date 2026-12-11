import type { Conversation, Me, Message, MyProjectBot, ProjectBotView } from '@yoda/shared'

/**
 * Sample data for the 1.72 screenshots (/_mockups/project-bots/...): the T-HIS Mobile Clinic project bot, its LINE
 * groups and OA, and a member's chat with it. The mockup answers the portal's API calls from here (utils/devMockApi).
 */

export const IDS = {
  project: '7c1e5a90-3b2d-4f6e-9a8b-1c2d3e4f5a60',
  other: '8d2f6b01-4c3e-4a7f-8b9c-2d3e4f5a6b71',
  me: '8a9b0c1d-2e3f-4a5b-8c7d-9e0f1a2b3c4d',
  personal: '1f2e3d4c-5b6a-4978-8a6b-5c4d3e2f1a00',
  own: '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d',
  bot: '3b4c5d6e-7f8a-4b9c-8d0e-2f3a4b5c6d7e',
} as const

const PROJECT = 'T-HIS Mobile Clinic'
const BOT = 'ผู้ช่วย T-HIS'
const GREETING = 'สวัสดีครับ ผมเป็นผู้ช่วยของโครงการ T-HIS Mobile Clinic ถามเรื่องงาน การประชุม หรือแจ้งงานใหม่ของโครงการนี้ได้เลยครับ'

export const me: Me = { id: IDS.me, username: 'wipa', displayName: 'วิภา ทองดี', email: null, isStaff: true, isAdmin: false }

export const botView: ProjectBotView = {
  projectId: IDS.project,
  projectName: PROJECT,
  enabled: true,
  name: BOT,
  displayName: BOT,
  greeting: GREETING,
  avatarUrl: null,
  channels: { web: true, lineGroups: true, lineOa: true, telegramGroups: true, telegramBot: true },
  noAi: false,
  archived: false,
  canChat: true,
  canManage: true,
  canSetCredentials: true,
  lineAvailable: true,
  telegramAvailable: true,
  telegramUsername: 'yoda_it_bot',
  groups: [
    { groupId: 'C4af4980629f1c2e8d3b7a5c6e9f0a1b2', channel: 'line', kind: 'group', name: 'ทีม T-HIS หน่วยเคลื่อนที่', boundBy: 'วิภา ทองดี', boundAt: '2026-12-09T03:15:00.000Z' },
    { groupId: 'C9be0d17a2c34f5e6d7a8b9c0d1e2f3a4', channel: 'line', kind: 'group', name: 'พยาบาลหน่วยตรวจ อ.บางใหญ่', boundBy: 'ประยุทธ์ ศรีสุข', boundAt: '2026-12-10T08:40:00.000Z' },
    { groupId: '-1002233445566', channel: 'telegram', kind: 'group', name: 'T-HIS Dev Team', boundBy: 'วิภา ทองดี', boundAt: '2026-12-11T01:20:00.000Z' },
  ],
  oa: {
    enabled: true,
    secretSet: true,
    tokenSet: true,
    webhookUrl: 'https://yoda.example.org/api/webhooks/line/projects/pb_7Hq2xK9mVt4LwR8s',
    basicId: '@thismobile',
    displayName: 'T-HIS Mobile Clinic',
    checkedAt: '2026-12-10T09:02:00.000Z',
    checkResult: 'ok',
    unreadable: false,
  },
  telegram: {
    enabled: true,
    tokenSet: true,
    username: 'this_mobile_clinic_bot',
    name: 'ผู้ช่วย T-HIS',
    checkedAt: '2026-12-11T01:05:00.000Z',
    checkResult: 'ok',
    unreadable: false,
  },
}

const conv = (c: Partial<Conversation> & Pick<Conversation, 'id' | 'title'>): Conversation => ({
  kind: 'personal', ownerId: IDS.me, ownerName: 'วิภา ทองดี', projectId: null, workItemId: null, lastMessageAt: '2026-12-11T02:10:00.000Z',
  unread: 0, pinned: false, archived: false, focusProject: null, hasSummary: false, bot: null, ...c,
})

const conversations: Conversation[] = [
  conv({ id: IDS.personal, title: 'ผู้ช่วยส่วนตัว', pinned: true, lastMessageAt: '2026-12-11T01:00:00.000Z' }),
  conv({ id: IDS.own, title: 'สรุปงบประมาณไตรมาส 1', lastMessageAt: '2026-12-10T07:30:00.000Z' }),
  conv({ id: IDS.bot, title: BOT, focusProject: { id: IDS.project, name: PROJECT }, bot: { projectId: IDS.project, name: BOT, avatarUrl: null } }),
]

const bots: MyProjectBot[] = [
  { projectId: IDS.project, projectName: PROJECT, name: BOT, avatarUrl: null, greeting: GREETING, conversationId: IDS.bot, lastMessageAt: '2026-12-11T02:10:00.000Z', unread: 0 },
  { projectId: IDS.other, projectName: 'ระบบนัดหมายออนไลน์', name: 'ระบบนัดหมายออนไลน์', avatarUrl: null, greeting: null, conversationId: null, lastMessageAt: null, unread: 1 },
]

let seq = 0
const msg = (authorKind: 'person' | 'ai', text: string, at: string, actions: Message['actions'] = []): Message => ({
  id: `5c6d7e8f-0000-4000-8000-00000000000${++seq}`,
  conversationId: IDS.bot, seq, authorKind, authorId: authorKind === 'person' ? IDS.me : null, authorName: authorKind === 'person' ? 'วิภา ทองดี' : BOT,
  text, attachments: [], actions, source: 'web', trace: null, createdAt: at,
})

const messages: Message[] = [
  msg('person', 'สัปดาห์นี้มีงานอะไรค้างบ้าง', '2026-12-11T02:00:00.000Z'),
  msg('ai', 'งานที่ยังเปิดอยู่ในโครงการ T-HIS Mobile Clinic สัปดาห์นี้มี 3 งานครับ\n\n1. **ขอใบเสนอราคาแท็บเล็ต 20 เครื่อง** — วิภา ทองดี, ครบกำหนด 10 ธ.ค. (เกินกำหนด 1 วัน)\n2. **ทดสอบบันทึกข้อมูลออฟไลน์ที่ อ.บางใหญ่** — ประยุทธ์ ศรีสุข, ครบกำหนด 13 ธ.ค.\n3. **ร่างคู่มือพยาบาลหน่วยตรวจ** — สมหญิง ใจดี, ครบกำหนด 18 ธ.ค.\n\nต้องการให้ผมเตือนผู้รับผิดชอบงานที่เกินกำหนดไหมครับ', '2026-12-11T02:00:20.000Z'),
  msg('person', 'แล้วระบบนัดหมายออนไลน์ประชุมครั้งหน้าเมื่อไร', '2026-12-11T02:09:00.000Z'),
  msg('ai', 'เรื่องนี้อยู่ในโครงการ "ระบบนัดหมายออนไลน์" ครับ ผมตอบได้เฉพาะโครงการ T-HIS Mobile Clinic ลองถามบอท "ระบบนัดหมายออนไลน์" หรือผู้ช่วยหลักของ Yoda ได้เลยครับ', '2026-12-11T02:09:15.000Z'),
]

type Handler = (m: RegExpMatchArray, method: string) => unknown
const ROUTES: [RegExp, Handler][] = [
  [/^\/me$/, () => me],
  [/^\/me\/project-bots$/, () => bots],
  [/^\/projects\/[^/]+\/bot$/, () => botView],
  [/^\/projects\/[^/]+\/bot\/conversation(\/restart)?$/, () => ({ conversationId: IDS.bot })],
  [/^\/conversations$/, () => conversations],
  [/^\/conversations\/personal$/, () => conversations[0]],
  [/^\/conversations\/([^/]+)$/, m => conversations.find(c => c.id === m[1])],
  [/^\/conversations\/([^/]+)\/messages$/, (m, method) => (method === 'GET' ? (m[1] === IDS.bot ? messages : []) : {})],
  [/^\/conversations\/([^/]+)\/composer$/, m => ({ images: true, project: m[1] === IDS.bot ? { id: IDS.project, name: PROJECT } : null, noAi: false })],
  [/^\/conversations\/[^/]+\/summary$/, () => ({ summary: null, uptoSeq: 0, at: null })],
  [/^\/conversations\/[^/]+\/intake$/, () => ({ intake: null })],
  [/^\/proposals/, () => []],
]

/** The mock API: answers from the sample data; anything else succeeds with nothing. */
export async function mockApi(path: string, opts: { method?: string } = {}): Promise<unknown> {
  const clean = path.split('?')[0]!
  const method = (opts.method ?? 'GET').toUpperCase()
  for (const [re, fn] of ROUTES) {
    const m = clean.match(re)
    if (m) {
      const out = fn(m, method)
      if (out !== undefined) return structuredClone(out)
    }
  }
  if (method !== 'GET') return {}
  console.warn('[mockup] no sample data for', path)
  throw Object.assign(new Error('not found'), { statusCode: 404, data: { error: 'not_found' } })
}
