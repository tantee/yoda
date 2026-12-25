import {
  DEFAULT_INFRA_POLICY,
  type InfraAsset,
  type InfraAssetDetail,
  type InfraChangeView,
  type InfraCredential,
  type InfraRequestWays,
  type InfraRunnerKey,
  type InfraSite,
  type InfraSource,
  type Me,
  type OpsWindow,
  type Runner,
  type ServerPlanView,
  type ServerProfile,
  type SshHost,
  type SshJobView,
} from '@yoda/shared'

/**
 * Sample data for the infrastructure mockups (/_mockups/infra/...): sites, credentials, assets, changes, plans and the
 * Add server wizard. Made-up names and documentation addresses (192.0.2.0/24); nothing here reaches a server.
 * `?state=` changes the answers: `empty`, `loading`, `error`, `pinned`, `nosites`, `prod` (a change).
 */
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
export const IDS = { me: id(1), project: id(2), site: id(3), site2: id(4), asset: id(5), cred: id(6), runner: id(7), repo: id(8), plan: id(9), change: id(10), job: id(11), source: id(12) }
const AT = '2026-12-23T03:15:00.000Z'
const LONG = 'ระบบทะเบียนและนัดหมายผู้ป่วยนอกสำหรับหน่วยตรวจเคลื่อนที่และโรงพยาบาลเครือข่าย'
const FP = 'SHA256:sampleSAMPLEsampleSAMPLEsampleSAMPLEsample0'

export const me: Me = { id: IDS.me, username: 'wipa', displayName: 'วิภา ทองดี', email: null, isStaff: true, isAdmin: true }

const site: InfraSite = { id: IDS.site, name: '192.0.2.0/24', note: '', fromAddresses: ['192.0.2.10'], runners: [{ runnerId: IDS.runner, name: 'infra-runner-01', fingerprint: FP, online: true }], hostCount: 4, createdAt: AT }
const site2: InfraSite = { ...site, id: IDS.site2, name: 'ห้องเครื่องสำรอง อาคารเฉลิมพระเกียรติ ชั้น 7 ฝั่งตะวันออก', fromAddresses: [], runners: [], hostCount: 0 }

const credential = (n: number, c: Partial<InfraCredential>): InfraCredential => ({
  id: id(60 + n), siteId: IDS.site, siteName: site.name, name: 'yoda-ops', kind: 'ssh_key', origin: 'generated', status: 'active', loginUser: 'yoda-ops', sudoMode: 'nopasswd', boundTo: null,
  scope: { kind: 'site' }, publicKey: 'ssh-ed25519 AAAAsample', fingerprint: FP, generation: 1, targets: [], authorizedKeysLine: 'from="192.0.2.10",restrict ssh-ed25519 AAAAsample yoda-ops', sealedTo: [{ runnerId: IDS.runner, runnerName: 'infra-runner-01', fingerprint: FP }],
  missingSeals: [], rotateDays: 180, rotateDueAt: AT, rotateState: 'ok', lastUsedAt: AT, lastUsedHost: 'web-01', createdByName: me.displayName, createdAt: AT, revokedAt: null, hostCount: 4, canManage: true, ...c,
})
const credentials = [credential(1, {}), credential(2, { name: `บัญชีดูแล ${LONG}`, kind: 'password', origin: 'imported', rotateState: 'overdue', scope: { kind: 'tags', tags: ['group:pacs'] }, missingSeals: [{ runnerId: id(70), runnerName: 'infra-runner-02', fingerprint: FP }] })]

const runnerKey = (k: Partial<InfraRunnerKey>): InfraRunnerKey => ({ runnerId: IDS.runner, runnerName: 'infra-runner-01', siteId: IDS.site, siteName: site.name, publicKey: 'sample', fingerprint: FP, status: 'confirmed', confirmedByName: me.displayName, confirmedAt: AT, confirmedVia: 'pairing', registeredAt: AT, online: true, sshCapable: true, peers: { reportedAt: AT, count: 1, missing: [] }, ...k })
const runnerKeys = [runnerKey({ peers: { reportedAt: AT, count: 0, missing: ['infra-runner-02'] } }), runnerKey({ runnerId: id(70), runnerName: 'infra-runner-02' }), runnerKey({ runnerId: id(71), runnerName: 'infra-runner-03', status: 'pending', siteId: null, siteName: null, confirmedByName: null, confirmedVia: null, peers: null })]

const job = (j: Partial<SshJobView>): SshJobView => ({ id: IDS.job, kind: 'facts', status: 'done', siteName: site.name, runnerName: 'infra-runner-01', requestedByName: me.displayName, sets: ['system'], hosts: [{ assetId: IDS.asset, name: 'web-01', outcome: 'ok', error: null }], findings: [], error: null, createdAt: AT, finishedAt: AT, ...j })

const asset = (a: Partial<InfraAsset>): InfraAsset => ({
  id: IDS.asset, kind: 'vm', name: 'web-01', title: 'เว็บนัดหมาย', environment: 'test', criticality: 'high', holdsPatientData: true, noAi: false, owners: [], projects: [{ projectId: IDS.project, projectName: LONG, relation: 'owns' }] as InfraAsset['projects'], repos: [],
  attributes: { ip: '192.0.2.21', os: 'Ubuntu 24.04' }, observed: null, secretRefs: [], notes: 'เครื่องตัวอย่าง', sourceKind: 'manual', sourceId: null, sourceRef: null, observedAt: null, checkedAt: AT, due: false, drift: 'none' as InfraAsset['drift'], driftSince: null, driftDiff: [], state: 'active', retiredAt: null, createdAt: AT, updatedAt: AT, canEdit: true, ...a,
})
const assets = [asset({}), asset({ id: id(51), name: 'db-01.internal.example.org', kind: 'host', title: LONG, environment: 'prod' })]
// The retired list (`?state=retired` in the address, or `&none=1` for an empty one).
const retiredAssets = [
  asset({ id: id(52), name: 'lab-report-old', title: 'เครื่องเดิมของระบบรายงานผลแล็บ', kind: 'host', environment: 'prod', state: 'retired', retiredAt: '2026-12-24T09:20:00.000Z', holdsPatientData: false }),
  asset({ id: id(53), name: 'queue-test-02', title: 'เครื่องทดสอบระบบคิว', state: 'retired', retiredAt: '2026-11-03T04:00:00.000Z', holdsPatientData: false }),
]
const none = () => new URLSearchParams(window.location.search).has('none')
const shown = (q: Record<string, string> = {}) => {
  const rows = q.state === 'retired' ? (none() ? [] : retiredAssets) : list(assets)
  return rows.filter((a) => (!q.kind || a.kind === q.kind) && (!q.environment || a.environment === q.environment) && (!q.q || `${a.name} ${a.title}`.toLowerCase().includes(q.q.toLowerCase())))
}
// `?state=due`: nobody confirmed it within the review period; `?state=unmanaged`: a collector found it.
const detail = (): InfraAssetDetail => ({ ...assets[0]!, checkedByName: me.displayName, checkDueAt: '2027-03-23T03:15:00.000Z', links: [], history: [], ...(confirmed ? { checkedAt: new Date().toISOString() } : state() === 'due' ? { due: true, checkedAt: '2026-08-01T03:15:00.000Z', checkDueAt: '2026-10-30T03:15:00.000Z' } : state() === 'unmanaged' ? { drift: 'unmanaged' as const, checkedAt: null, checkedByName: null } : {}) })
let confirmed = false

const access: SshHost = {
  assetId: IDS.asset, siteId: IDS.site, siteName: site.name, address: '192.0.2.21', port: 22, credentialId: null, credentialName: null, credentialStatus: null, inScope: true,
  hostKey: { status: 'scanned', algorithm: null, fingerprint: null, confirmedByName: null, confirmedAt: null, scanned: [{ algorithm: 'ssh-ed25519', key: 'AAAAsampleAAAAsampleAAAA', fingerprint: FP }, { algorithm: 'ecdsa-sha2-nistp256', key: 'AAAAsampleAAAAsampleAAAB', fingerprint: FP.replace('sample', 'second') }], scannedAt: AT, changedFingerprint: null, changedAt: null, confirmedByManager: false },
  ready: false, blockers: ['no_login'], tags: ['group:web'], canOperate: true, canConfirmKey: true, canEdit: true, canManage: true,
}
const pinnedKey = { ...access.hostKey, status: 'confirmed' as const, algorithm: 'ssh-ed25519', fingerprint: FP, confirmedByName: me.displayName, confirmedAt: AT, confirmedByManager: true }
const profile: ServerProfile = {
  assetId: IDS.asset, name: 'web-01', environment: 'test', holdsPatientData: true, access: { ...access, hostKey: pinnedKey }, facts: [],
  summary: { os: 'Ubuntu 24.04', kernel: '6.8.0', updates: 12, securityUpdates: 3, rebootRequired: true, failedServices: 0, composeProjects: 2, fullestMount: { target: '/', usePercent: 71 }, observedAt: AT }, notes: [], runs: [job({})],
}

export const plan: ServerPlanView = {
  production: [], secondCheck: null, proposingOff: false,
  id: IDS.plan, status: 'awaiting_approval', requestedByName: 'ประยุทธ์ ศรีสุข', requestedById: id(20), siteName: site.name, planHash: 'a'.repeat(64), dryRunHash: 'b'.repeat(64),
  plan: {
    planId: IDS.plan, goal: 'Format the new data disk', goalTh: `จัดรูปแบบดิสก์ข้อมูลใหม่ของ ${LONG}`, siteId: IDS.site, targets: [IDS.asset], batches: [[IDS.asset]], pauseBetween: 'none',
    steps: [{ id: 's1', kind: 'service.restart', title: 'Restart nginx', titleTh: 'เริ่ม nginx ใหม่', why: 'ให้ใช้ค่าใหม่', rollback: 'none-needed', params: { unit: 'nginx.service' } }] as unknown as ServerPlanView['plan']['steps'],
    verify: [], expectedDowntime: { perHost: '1 นาที', total: '1 นาที' }, notes: '', unsure: false, risk: 'high', stepRisks: [{ stepId: 's1', risk: 'high', reasons: [] }], rule: 'one' as ServerPlanView['plan']['rule'], requesterMayApprove: false, ownerNeededFor: [], ownerOrAdminNeededFor: [], blastRadiusAck: true, stopOn: 'any' as ServerPlanView['plan']['stopOn'],
  },
  hosts: [{ assetId: IDS.asset, name: 'web-01', environment: 'test', batch: 0, canary: true }], dryRun: [{ assetId: IDS.asset, outcome: 'ok', error: null, steps: [] }], approvals: [], waitingFor: ['approvers:1'],
  can: { confirm: false, approve: true, reject: true, start: true, recheck: true, startUrgent: true, approveAlone: false }, tooFew: null, oneAdmin: null, aloneVoid: false, earlierRejections: [], window: { needed: true, open: false, nextOpen: AT, closes: null, missing: [] }, serialsNeeded: 1, approveBlocked: null, runId: null, expiresAt: AT, createdAt: AT, error: null,
}

const change: InfraChangeView = {
  id: IDS.change, projectId: IDS.project, projectName: LONG, environment: 'test', level: 'panel', state: 'awaiting_approval' as InfraChangeView['state'], reason: null, goal: 'เพิ่มหน่วยความจำของ web-01 เป็น 8 GB', origin: 'person', requestedBy: { id: id(20), name: 'ประยุทธ์ ศรีสุข' }, agentTaskId: null,
  assets: [{ id: IDS.asset, kind: 'vm', name: 'web-01', holdsPatientData: true }], plan: null, planHash: 'a'.repeat(64), plannedAt: AT, planExpiresAt: AT, mergeRequest: null, approvals: [], requestReason: null, urgent: false, urgentReason: null, urgentBy: null, revisedBy: null, windowOpen: true, review: null,
  apply: null, verify: null, rollback: null, rollbackOf: null, rolledBackBy: null, step: null, createdAt: AT, updatedAt: AT, can: { approve: true, reject: true, cancel: true, review: true, urgent: true }, approveBlocked: null, needs: [],
}

const source: InfraSource = { id: IDS.source, kind: 'proxmox', label: 'Proxmox ห้องเครื่องหลัก', projectId: IDS.project, projectName: LONG, runnerId: IDS.runner, runnerName: 'infra-runner-01', settings: { url: 'https://pve.example.org:8006', credential: 'pve-read' }, intervalHours: 24, enabled: true, requestedAt: null, lastRunAt: AT, lastStatus: 'ok', lastError: null, lastCounts: { seen: 12, created: 0, updated: 2, missing: 0, drifted: 1 } }
const windows: OpsWindow[] = [{ id: id(30), environment: 'prod', tag: null, days: [1, 2, 3, 4, 5], start: '18:00', end: '22:00', note: 'หลังเวลาราชการ' }, { id: id(31), environment: null, tag: 'group:pacs', days: [6, 7], start: '01:00', end: '05:00', note: '' }]
export const runner: Runner = { id: IDS.runner, name: 'infra-runner-01', kind: 'infra', ownerId: IDS.me, ownerName: me.displayName, accountType: null, capabilities: ['infra-ssh'], mode: 'unattended', maxConcurrent: 1, workingHours: null, paused: false, revokedAt: null, lastSeenAt: AT, version: '1.117.39', activeRuns: 0, createdAt: AT }
const project = { id: IDS.project, name: LONG, status: 'active', repos: [] }
const people = [{ id: IDS.me, displayName: me.displayName, username: 'wipa', isStaff: true, active: true }, { id: id(20), displayName: 'ประยุทธ์ ศรีสุข', username: 'prayut', isStaff: true, active: true }]
const key = { credentialId: IDS.cred, status: 'active', publicKey: 'ssh-ed25519 AAAAsample', fingerprint: FP, fromAddresses: ['192.0.2.10'], authorizedKeysLine: 'from="192.0.2.10",restrict ssh-ed25519 AAAAsample yoda-ops', snippet: '# sample only\nuseradd --create-home yoda-ops\n' }

const state = () => new URLSearchParams(window.location.search).get('state')
let trusted = false
// The request dialog of an asset: `?ways=` server (default), dev, unready, none, code, both; `&noproject=1`.
const approvers = { names: ['ประยุทธ์ ศรีสุข', 'กนกวรรณ แสงอรุณรุ่งเรือง'], cooling: [], missing: [] }
const nextWindow = { needed: true, set: true, open: false, nextOpen: '2026-12-28T11:00:00.000Z', late: true }
const ways = (): InfraRequestWays => {
  const v = new URLSearchParams(window.location.search).get('ways') ?? 'server'
  const server: NonNullable<InfraRequestWays['server']> = { ok: true, problems: [], rule: 'two', why: ['production', 'first_run'], approvers, window: nextWindow, canSetWindow: true, alone: false, aloneOff: false, notes: [] }
  const off = { ok: false, repoIds: [], approvers: null, window: null }
  const code = { ok: true, reason: null, repoIds: [IDS.repo], approvers, window: nextWindow }
  if (v === 'dev') return { server: { ...server, why: ['first_run'], approvers: { names: [], cooling: ['ประยุทธ์ ศรีสุข'], missing: ['approvers:2', 'ops_or_pm'] }, window: { ...nextWindow, needed: false } }, panel: null, code: { ...off, reason: 'repo_write_not_allowed' } }
  if (v === 'unready') return { server: { ...server, ok: false, problems: [{ assetId: IDS.asset, name: 'web-01', reason: 'host_key_unconfirmed' }, { assetId: IDS.asset, name: 'web-01', reason: 'no_login' }] }, panel: null, code: { ...off, reason: 'no_change_window' } }
  if (v === 'code') return { server: null, panel: { ok: false, reason: 'patient_data' }, code }
  if (v === 'both') return { server: { ...server, window: { ...nextWindow, set: false, nextOpen: null, late: false }, notes: ['host_busy', 'no_root'] }, panel: { ok: true, reason: null }, code }
  return { server, panel: null, code: { ...off, reason: new URLSearchParams(window.location.search).has('noproject') ? 'no_project' : 'no_repo' } }
}
const list = <T>(rows: T[]): T[] => (state() === 'empty' ? [] : rows)
type Handler = (method: string, query?: Record<string, string>) => unknown
const ROUTES: [RegExp, Handler][] = [
  [/^\/me$/, () => me],
  [/^\/infra\/ssh\/me$/, () => ({ isAdmin: true, isInfraOperator: true, canManage: true, canSeeVault: true })],
  [/^\/infra\/sites$/, m => (m === 'GET' ? (state() === 'nosites' ? [] : list([site, site2])) : site)],
  [/^\/infra\/sites\/[^/]+\/seal-keys$/, () => [{ runnerId: IDS.runner, runnerName: 'infra-runner-01', fingerprint: FP, publicKey: 'sample' }]],
  [/^\/projects$/, () => [project]],
  [/^\/projects\/[^/]+$/, () => ({ ...project, infraPolicy: DEFAULT_INFRA_POLICY, agentWriteRepoIds: [IDS.repo], members: [{ personId: IDS.me, roles: ['PM'] }] })],
  [/^\/projects\/[^/]+\/repos$/, () => [{ id: IDS.repo, path: 'platform/ops', pathWithNamespace: 'platform/ops' }]],
  [/^\/projects\/[^/]+\/infra-policy$/, () => ({ ...DEFAULT_INFRA_POLICY, changeWindows: [{ environment: 'prod', days: [1, 2, 3, 4, 5], start: '18:00', end: '22:00' }] })],
  [/^\/projects\/[^/]+\/infra-prod-readiness$/, () => []],
  [/^\/projects\/[^/]+\/infra-changes$/, m => (m === 'GET' ? list([change]) : change)],
  [/^\/infra-changes\/[^/]+$/, () => (state() === 'prod' ? { ...change, environment: 'prod' } : change)],
  [/^\/people$/, () => people],
  [/^\/runners$/, m => (m === 'GET' ? [runner] : { runner, token: null, pairing: { code: 'SMPL-2345', expiresAt: new Date(Date.now() + 900_000).toISOString(), infra: true } })],
  [/^\/runners\/[^/]+\/changes$/, () => []],
  [/^\/infra\/credentials$/, () => list(credentials)],
  [/^\/infra\/credentials\/[^/]+\/targets$/, () => [{ assetId: IDS.asset, name: 'web-01', address: '192.0.2.21', port: 22, user: 'admin', hostKey: FP, hostKeyAlgorithm: 'ssh-ed25519', pinnedByManager: true, authorized: false }]],
  [/^\/infra\/credentials\/generate$/, () => credentials[0]],
  [/^\/infra\/runner-keys$/, () => list(runnerKeys)],
  [/^\/infra\/ssh-jobs$/, () => list([job({})])],
  [/^\/infra\/ssh-jobs\/[^/]+$/, () => job({})],
  [/^\/infra\/ops-audit$/, () => list([{ id: 1, at: AT, action: 'credential.generate', actorName: me.displayName, actorKind: 'person', summary: '', credentialName: 'yoda-ops', assetName: null, jobId: null }])],
  [/^\/infra\/sources$/, () => list([source])],
  [/^\/infra\/map$/, (_m, q) => ({ assets: shown(q), links: [] })],
  [/^\/infra\/servers$/, () => []],
  [/^\/infra\/changes\/summary$/, () => list([{ projectId: IDS.project, projectName: LONG, prodChanges: 3, urgent: 1, mergedUnapproved: 0, reviewsDue: 1 }])],
  [/^\/infra\/assets$/, (_m, q) => shown(q)],
  [/^\/infra\/request-ways$/, () => ways()],
  [/^\/infra\/server-requests$/, () => ({ conversationId: id(90) })],
  [/^\/infra\/assets\/[^/]+$/, () => ({ ...detail(), ...(new URLSearchParams(window.location.search).has('noproject') ? { projects: [] } : {}) })],
  [/^\/infra\/assets\/[^/]+\/confirm$/, () => ((confirmed = true), detail())],
  [/^\/infra\/assets\/[^/]+\/graph$/, () => ({ rootId: IDS.asset, nodes: [], edges: [], affectedProjects: [], truncated: false })],
  [/^\/infra\/assets\/[^/]+\/profile$/, () => (state() === 'empty' ? { ...profile, access: null } : profile)],
  [/^\/infra\/assets\/[^/]+\/changes$/, () => list([change])],
  [/^\/infra\/assets\/[^/]+\/plans$/, () => list([{ id: IDS.plan, goalTh: plan.plan.goalTh, status: 'awaiting_approval', risk: 'high', runId: null, runStatus: null, createdAt: '2026-12-24T02:00:00.000Z' }])],
  [/^\/infra\/assets\/[^/]+\/ssh$/, () => ({ access: { ...access, hostKey: trusted || state() === 'pinned' ? pinnedKey : state() === 'scanning' ? { ...access.hostKey, scanned: [] } : access.hostKey } })],
  [/^\/infra\/add-server\/start$/, () => ((trusted = false), { assetId: IDS.asset, created: state() !== 'pinned', scanJobId: null, compareRequired: true, stored: { name: 'web-01', environment: 'prod', holdsPatientData: true }, credential: state() === 'pinned' ? { id: id(62), name: 'admin' } : null })],
  [/^\/infra\/add-server\/[^/]+\/trust$/, () => ((trusted = true), {})],
  [/^\/infra\/add-server\/[^/]+\/key$/, () => key],
  [/^\/infra\/add-server\/[^/]+\/progress$/, () => ({ assetId: IDS.asset, bootstrap: { jobId: IDS.job, status: state() === 'pinned' ? 'failed' : 'queued', outcome: state() === 'pinned' ? 'auth_failed' : null, step: null, attached: null, reused: true, maker: { name: 'infra-runner-01', online: false, removed: false } }, factsJobId: IDS.job })],
  [/^\/infra\/ops\/windows$/, m => (m === 'GET' ? { windows: list(windows), canManage: true } : {})],
  [/^\/infra\/ops\/plans$/, () => list([{ id: IDS.plan, goalTh: plan.plan.goalTh, goal: plan.plan.goal, hosts: 1, requestedByName: plan.requestedByName, createdAt: AT, risk: 'high', status: 'awaiting_approval', runStatus: null }])],
  [/^\/infra\/ops\/plans\/[^/]+$/, () => plan],
  [/^\/infra\/ops\/plans\/[^/]+\/log$/, () => []],
]

/** The mock API: answers from the sample data; other writes succeed with nothing. */
export async function mockApi(path: string, opts: { method?: string; query?: Record<string, string> } = {}): Promise<unknown> {
  const clean = path.split('?')[0]!
  const method = (opts.method ?? 'GET').toUpperCase()
  const signedIn = /^\/(me|infra\/ssh\/me)$/.test(clean)
  if (!signedIn && state() === 'loading' && method === 'GET') return new Promise(() => {})
  if (!signedIn && (state() === 'error' && method !== 'GET')) throw Object.assign(new Error('sample'), { statusCode: 400, data: { error: 'invalid' } })
  const hit = ROUTES.find(([re]) => re.test(clean))
  if (hit) return structuredClone(hit[1](method, opts.query))
  if (method !== 'GET') return {}
  console.warn('[mockup] no sample data for', path)
  throw Object.assign(new Error('not found'), { statusCode: 404, data: { error: 'not_found' } })
}
