import { DesignSystem, joinDesignDoc, knowledgeProposalKind, splitDesignDoc, type KnowledgeDecide, type KnowledgeEntry, type KnowledgeRepoStatus, type Me, type Repo } from '@yoda/shared'

/** Invented sample data for the Knowledge tab mockup; no real people, repositories or systems. */
export const PROJECT = 'p-clinic'
export const me = { id: 'u1', username: 'wipa', displayName: 'วิภา ทองดี', isStaff: true, isAdmin: false } as unknown as Me
const now = Date.now()
const ago = (days: number) => new Date(now - days * 86_400_000).toISOString()
const WEB = 'demo/clinic-web'
const API = 'demo/clinic-api'
const repo = (id: string, path: string) => ({ id, projectId: PROJECT, pathWithNamespace: path, webUrl: `https://git.example/${path}`, defaultBranch: 'main', connection: { type: 'gitlab' } }) as unknown as Repo
export const REPOS = [repo('r1', WEB), repo('r2', API), repo('r3', 'demo/clinic-jobs')]
const status: KnowledgeRepoStatus[] = [
  { repoId: 'r1', path: WEB, webUrl: `https://git.example/${WEB}`, branch: 'main', state: 'moved', readAt: ago(41), readCommit: '4be1c09a77d2', headCommit: '9f03ab5512cd', topics: ['overview'], live: false },
  { repoId: 'r2', path: API, webUrl: `https://git.example/${API}`, branch: 'main', state: 'current', readAt: ago(2), readCommit: 'c1d2e3f4a5b6', headCommit: 'c1d2e3f4a5b6', topics: ['overview', 'api'], live: false },
  { repoId: 'r3', path: 'demo/clinic-jobs', webUrl: 'https://git.example/demo/clinic-jobs', branch: 'main', state: 'never', readAt: null, readCommit: null, headCommit: null, topics: [], live: false },
]

const entry = (id: string, title: string, body: string, over: Partial<KnowledgeEntry> = {}): KnowledgeEntry =>
  ({
    id, lineageId: id, version: 1, scope: 'project', projectId: PROJECT, type: 'fact', title, body, status: 'confirmed', noAi: false, sourceKind: 'ai', sourceRef: null,
    sources: [{ repo: WEB, path: 'src/booking/service.ts', commit: '9f03ab5512cd' }], supersedesId: null, supersededAt: null, checkedAt: null, due: null, share: 'none',
    createdAt: ago(1), createdBy: null, createdByName: null, proposes: null, proposalReason: null, topic: null, ...over,
  }) as unknown as KnowledgeEntry

const s = (path: string, line?: number) => ({ repo: WEB, path, ...(line ? { line } : {}) })
const design = DesignSystem.parse({
  apps: [
    {
      repo: WEB, name: 'Clinic web', primary: true, modes: ['light', 'dark'], library: { name: 'vuetify', version: '3.10.0', source: s('package.json') },
      colors: [
        { name: 'primary', value: '#0f766e', dark: '#5eead4', role: 'primary', source: s('src/theme.ts', 8) },
        { name: 'surface', value: '#ffffff', dark: '#111827', role: 'surface', source: s('src/theme.ts', 9) },
        { name: 'danger', value: '#b91c1c', role: 'error', source: s('src/styles/alerts.css', 3), guess: true },
      ],
      typography: [{ name: 'body', family: '"IBM Plex Sans Thai", sans-serif', size: '16px', weight: '400', lineHeight: '1.6', source: s('src/styles/base.css', 12) }],
      spacing: [{ name: 'md', value: '16px', source: s('src/styles/base.css', 20) }],
      radius: [{ name: 'card', value: '8px', source: s('src/theme.ts', 22) }],
      shadow: [{ name: 'card', value: '0 1px 2px rgba(0,0,0,.1)', source: s('src/theme.ts', 25) }],
      kit: {
        button: { height: '40px', radius: '6px', primary: 'solid', secondary: 'outline', uppercase: false, source: s('src/theme.ts', 31), except: { height: { guess: true } } },
        shell: { kind: 'sidebar', navWidth: '240px', navBg: '#0b2f2c', navText: '#ffffff', brand: 'คลินิกนัดหมาย', menu: [{ label: 'หน้าหลัก' }, { label: 'นัดหมาย' }, { label: 'รายงาน' }], source: s('src/layouts/default.vue') },
      },
    },
    { repo: API, name: 'Admin console', colors: [{ name: 'accent', value: 'var(--accent)', source: { repo: API, path: 'admin/app.css', line: 2 } }] },
  ],
})
const designBody = joinDesignDoc('# ระบบออกแบบ\n\n## สี\n\nสีหลักคือ `#0f766e` (`src/theme.ts`) ใช้กับปุ่มและลิงก์\n\n## ถ้อยคำ\n\nใช้ภาษาไทยเป็นหลัก สั้นและสุภาพ', design)

const long = 'เก็บนัดหมายไว้ 90 วันหลังวันนัด\nแล้วย้ายไปตารางเก็บถาวร\n\nงานกลางคืนเป็นตัวย้าย'
export let entries: KnowledgeEntry[] = [
  entry('keep', 'ระยะเวลาเก็บนัดหมาย', long, { createdByName: 'เดฟ', version: 2, createdAt: ago(60) }),
  entry('fax', 'ส่งใบนัดทางแฟกซ์', 'ระบบส่งใบนัดทางแฟกซ์ผ่าน `src/fax`', { createdAt: ago(90) }),
  entry('sms', 'การแจ้งเตือนทาง SMS', 'ส่ง SMS ก่อนวันนัด 1 วัน', { createdAt: ago(200), due: 'source_changed' }),
  entry('keep-p', 'ระยะเวลาเก็บนัดหมาย', long.replace('90 วัน', '180 วัน'), { status: 'draft', supersedesId: 'keep', proposalReason: 'ค่า RETENTION_DAYS เปลี่ยนจาก 90 เป็น 180 ใน src/booking/service.ts' }),
  entry('fax-p', 'ส่งใบนัดทางแฟกซ์', 'ระบบส่งใบนัดทางแฟกซ์ผ่าน `src/fax`', { status: 'draft', supersedesId: 'fax', proposes: 'retire', proposalReason: 'โฟลเดอร์ src/fax ถูกลบแล้ว และไม่มีโค้ดส่วนอื่นส่งแฟกซ์' }),
  entry('design', 'ระบบออกแบบ (DESIGN.md)', designBody, { type: 'document', status: 'draft', topic: 'design', sources: [{ repo: WEB, path: 'src/theme.ts' }] }),
  ...Array.from({ length: 22 }, (_, i) => entry(`n${i}`, ['การเข้าสู่ระบบ', 'การจองคิว', 'บทบาทผู้ใช้', 'คำสั่ง build และ test'][i % 4]! + ` ${i + 1}`, 'ผู้ใช้เข้าสู่ระบบผ่าน OIDC\n\n- เซสชันมีอายุ 8 ชั่วโมง\n- ดู `src/auth`', { status: 'draft', sources: [{ repo: i % 2 ? API : WEB, path: `src/auth/part-${i}.ts` }] })),
]
let queued = false

const current = (id: string) => entries.find(e => e.id === id)
function decide(b: KnowledgeDecide) {
  const done: string[] = []
  const skipped: { id: string; title: string; reason: string }[] = []
  for (const id of b.ids) {
    const e = current(id)
    // One sample row was rewritten meanwhile, to show a skipped entry.
    if (!e || id === 'n3') {
      skipped.push({ id, title: e?.title ?? '', reason: e ? 'changed' : 'not_found' })
      continue
    }
    const kind = knowledgeProposalKind(e)
    entries = entries.filter(x => x.id !== id && !(b.action === 'confirm' && x.id === e.supersedesId))
    if (b.action === 'confirm' && kind !== 'retired') entries = [...entries, { ...e, status: 'confirmed', supersedesId: null, proposalReason: null }]
    done.push(id)
  }
  return { done, skipped }
}

function answer(url: string, opts: { method?: string; body?: unknown; query?: { preset?: string } } = {}): unknown {
  const method = opts.method ?? 'GET'
  if (url === '/knowledge') return entries
  if (url === '/knowledge/search') return []
  if (url.endsWith('/knowledge/repos')) return status.map(r => ({ ...r, live: queued && r.state !== 'current' }))
  if (url.endsWith('/knowledge/decide')) return decide(opts.body as KnowledgeDecide)
  if (url.endsWith('/knowledge/onboarding')) return void (queued = true)
  if (url.endsWith('/design-system')) {
    const d = current('design')
    if (!d) throw Object.assign(new Error('not found'), { statusCode: 404 })
    return { entryId: d.id, version: d.version, status: d.status, title: d.title, markdown: d.body, design: splitDesignDoc(d.body).design, updatedAt: d.createdAt, noAi: false, proposalId: null }
  }
  if (url.endsWith('/agent-tasks')) return { tasks: queued && opts.query?.preset === 'codebase-onboarding' ? [{ id: 't1', projectId: PROJECT, presetKey: 'codebase-onboarding', state: 'queued', origin: 'person', route: 'runner', createdAt: ago(0), createdById: me.id, createdByName: me.displayName, goal: 'Read demo/clinic-web (read-only).', repos: [{ id: 'r1', path: WEB }], outputs: ['report', 'knowledge'], knowledgeIds: Array.from({ length: 60 }, (_, i) => `k${i}`), knowledgeLeft: 24, maxCostUsd: 2, artifacts: [], shares: [] }] : [], monthMinutes: 42, monthBudget: 600 }
  if (url.endsWith('/repos')) return REPOS
  if (url.endsWith('/attachments')) return []
  const one = /^\/knowledge\/([^/]+)(\/[a-z-]+)?$/.exec(url)
  const e = one && current(one[1]!)
  if (e) {
    if (one[2] === '/versions') return [e]
    if (method === 'PATCH') Object.assign(e, opts.body, { version: e.version + 1 })
    return { ...e }
  }
  return []
}
export const mockApi = Object.assign(async (url: string, opts?: never) => structuredClone(answer(url, opts)), {
  raw: async (url: string) => {
    const data = structuredClone(answer(url)) as unknown[]
    return { _data: data, headers: new Headers({ 'x-total-count': String(data.length) }) }
  },
})
