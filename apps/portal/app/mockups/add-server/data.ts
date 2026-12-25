import { BOOTSTRAP_SCRIPT, opsCommands, opsScript, setupScriptUrl, runnerKeyFingerprint, type AddServerCheck, type AddServerKeyWaitStarted, type InfraAsset, type InfraAssetDetail, type AddServerState, type InfraSite, type Project, type SealKey } from '@yoda/shared'
import { me } from '../project-bots/data'

/** Sample data for /_mockups/add-server/<view>: the real Add server page at each of its stages (invented values). */
export { me }

const uuid = (n: number) => `7b2c3d4e-0000-4000-8000-${String(n).padStart(12, '0')}`
export const ASSET = uuid(1)
const SITE = uuid(2)
const SITE_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGo9b8Xn2xH1n5vR7wqk0yZbQ4tPj3mVd6cLsE1fA2uK yoda-ops@dc-rama'
const RUNNER_PUB = 'm3Zp0Qk7yT1bXq9W2eR5uI8oP4aS6dF3gH1jK0lZxCv'
const HOST_FP = 'SHA256:q8Vn0sL3kZ1mY7tW2bR5xC9dF4gH6jK0pA3eS8uI1oE'

export const VIEWS = ['form', 'progress', 'done', 'failed', 'locked', 'keyonly', 'keyfetched', 'keyended', 'keynohttps', 'patient', 'refused', 'presskeys', 'pressoffline', 'pressunread', 'presshttp'] as const
export type View = (typeof VIEWS)[number]
/** Views that open on the empty form: tick "keys only", press the button, and see what comes before the command. */
export const FORM_VIEWS: readonly View[] = ['form', 'presskeys', 'pressoffline', 'pressunread', 'presshttp']

const sites: InfraSite[] = [{ id: SITE, name: 'ศูนย์ข้อมูลรามา (DC-A)', note: '', fromAddresses: ['10.20.0.15'], runners: [{ runnerId: uuid(3), name: 'infra-dc-a', fingerprint: 'yr1:…', online: true }], hostCount: 12, createdAt: '2026-12-01T02:00:00.000Z' }]
const projects = [
  { id: uuid(10), name: 'ระบบรายงานผลแล็บ', status: 'active' },
  { id: uuid(11), name: 'PACS', status: 'active' },
] as unknown as Project[]

const checks = (s: Partial<Record<AddServerCheck['key'], AddServerCheck['state']>>): AddServerCheck[] =>
  (['hostKey', 'account', 'sudo', 'restricted', 'newLogin', 'facts', 'passwordDiscarded'] as const).map((key) => ({ key, state: s[key] ?? 'pending' }))

/** The key-only way: its short address shown, fetched, replaced by a newer one, or not offered (no https). */
const isKeyView = (v: View) => v.startsWith('key')
const LINK = uuid(31)

export function stateFor(view: View): AddServerState {
  const base: AddServerState = {
    assetId: ASSET,
    name: 'lab-report-db',
    siteId: SITE,
    siteName: sites[0]!.name,
    address: '10.20.1.9',
    port: isKeyView(view) ? 2233 : 22,
    environment: 'prod',
    holdsPatientData: view === 'patient',
    retired: false,
    stage: 'login',
    hostKey: { status: 'pinned', algorithm: 'ssh-ed25519', fingerprint: HOST_FP, firstContact: true, pinnedByName: me.displayName, pinnedAt: '2026-12-24T03:00:00.000Z', seen: null, scanned: [{ algorithm: 'ssh-ed25519', fingerprint: HOST_FP }] },
    scanError: null,
    authMethods: ['publickey', 'password'],
    probeUser: 'somchai',
    credential: null,
    bootstrap: null,
    sealedTo: [],
    keyWait: null,
    checks: checks({ hostKey: 'ok' }),
    failure: null,
    failedAttempts: 0,
    lockWarning: false,
    retryAt: null,
    runnerOld: false,
    factsJobId: null,
  }
  const boot = (status: 'running' | 'done' | 'failed') => ({ jobId: uuid(20), status, outcome: status === 'failed' ? 'wrong_password' : status === 'done' ? 'ok' : null, step: status === 'failed' ? 'login' : null, attached: status === 'done' ? true : null, reused: false, maker: null })
  const sealedTo = [{ runnerName: 'infra-dc-a', fingerprint: 'yr1:8f3a9c' }]
  switch (view) {
    case 'progress':
      return { ...base, stage: 'working', bootstrap: boot('running'), sealedTo, checks: checks({ hostKey: 'ok', passwordDiscarded: 'pending' }) }
    case 'done':
      return { ...base, stage: 'done', bootstrap: boot('done'), sealedTo, factsJobId: uuid(21), checks: checks({ hostKey: 'ok', account: 'ok', sudo: 'ok', restricted: 'ok', newLogin: 'ok', facts: 'ok', passwordDiscarded: 'ok' }) }
    case 'failed':
      return { ...base, stage: 'failed', bootstrap: boot('failed'), sealedTo, failure: { reason: 'wrong_password', step: 'login', prompt: null }, failedAttempts: 2, lockWarning: true, checks: checks({ hostKey: 'ok', passwordDiscarded: 'ok' }) }
    case 'presskeys':
    case 'pressoffline':
    case 'presshttp':
      return { ...base, stage: 'scanning', hostKey: { ...base.hostKey, status: 'none', algorithm: null, fingerprint: null, firstContact: false, pinnedByName: null, pinnedAt: null, scanned: [] }, authMethods: null, checks: checks({}) }
    case 'pressunread':
      return { ...base, stage: 'failed', hostKey: { ...base.hostKey, status: 'none', algorithm: null, fingerprint: null, firstContact: false, pinnedByName: null, pinnedAt: null, scanned: [] }, scanError: 'timeout', authMethods: null, failure: { reason: 'timeout', step: 'scan', prompt: null }, checks: checks({}) }
    case 'refused':
      return { ...base, stage: 'failed', failure: { reason: 'address_refused', step: 'scan', prompt: null }, checks: checks({}) }
    case 'locked':
      return { ...base, stage: 'failed', bootstrap: boot('failed'), sealedTo, failure: { reason: 'wrong_password', step: 'login', prompt: null }, failedAttempts: 5, lockWarning: true, retryAt: new Date(Date.now() + 41 * 60_000).toISOString(), checks: checks({ hostKey: 'ok', passwordDiscarded: 'ok' }) }
    case 'keyonly':
    case 'keyfetched':
    case 'keyended':
    case 'keynohttps':
      return { ...base, stage: 'key_wait', authMethods: ['publickey'], keyWait: { until: new Date(Date.now() + 12 * 60_000).toISOString(), tries: 2, last: 'auth_failed', sudoMode: 'full', nextAt: new Date(Date.now() + 2 * 60_000).toISOString(), link: view === 'keynohttps' ? null : { id: view === 'keyended' ? uuid(32) : LINK, fetches: view === 'keyfetched' ? 1 : 0, lastFetchedAt: view === 'keyfetched' ? new Date(Date.now() - 15_000).toISOString() : null, lastFetchedFrom: view === 'keyfetched' ? '10.20.1.9' : null } }, checks: checks({ hostKey: 'ok', passwordDiscarded: 'skipped' }) }
    case 'patient':
      return { ...base, stage: 'trust', holdsPatientData: true, hostKey: { ...base.hostKey, status: 'scanned', fingerprint: null, firstContact: false, pinnedByName: null, pinnedAt: null } }
    default:
      return base
  }
}

export function mockApiFor(view: View) {
  let reads = 0
  let waiting = false
  return async (url: string, opts: { method?: string } = {}) => {
    const path = url.split('?')[0]!
    if (path === '/infra/ssh/me') return { isAdmin: false, isInfraOperator: true, canManage: true, canSeeVault: true }
    if (path === '/infra/sites') return view === 'pressoffline' ? sites.map((s) => ({ ...s, runners: s.runners.map((r) => ({ ...r, online: false })) })) : sites
    if (path === '/projects') return projects
    if (path.endsWith('/seal-keys')) return [{ runnerId: uuid(3), runnerName: 'infra-dc-a', publicKey: RUNNER_PUB, fingerprint: await runnerKeyFingerprint(RUNNER_PUB), confirmedVia: 'pairing' }] satisfies SealKey[]
    if (path === '/infra/add-server/start') return { assetId: ASSET }
    // The host key is read a few polls after the press; then the command can come.
    if ((path.endsWith('/state') || path.endsWith('/key-wait/tick')) && (view === 'presskeys' || view === 'presshttp')) return waiting ? stateFor(view === 'presshttp' ? 'keynohttps' : 'keyonly') : reads++ < 2 ? stateFor(view) : stateFor('form')
    if (path.endsWith('/state') || path.endsWith('/key-wait/tick')) return stateFor(view)
    if (path.endsWith('/key-wait')) {
      waiting = true
      const values = { mode: 'full' as const, fromAddresses: ['10.20.0.15'], publicKey: SITE_KEY }
      return {
        status: 'active',
        until: new Date(Date.now() + 12 * 60_000).toISOString(),
        ...opsCommands({ ...values, address: '10.20.1.9', port: 2233, user: 'somchai' }),
        script: opsScript(values),
        link: view === 'keynohttps' || view === 'presshttp' ? null : { id: LINK, url: setupScriptUrl('https://yoda.example.org', 'sample-token-not-a-real-one-0000')! },
      } satisfies AddServerKeyWaitStarted
    }
    if (path.endsWith('/key')) return { credentialId: uuid(30), status: 'active', publicKey: SITE_KEY, fingerprint: 'SHA256:site', fromAddresses: ['10.20.0.15'], authorizedKeysLine: null, snippet: BOOTSTRAP_SCRIPT }
    if (opts.method === 'POST') return {}
    throw Object.assign(new Error('not in the mockup'), { statusCode: 404 })
  }
}

/**
 * The server page of the same server, for retire, restore and delete for good (/_mockups/add-server-asset/<state>):
 * `active`, or `retired`. The removal of yoda-ops answers as `?removal=` says (removed when not given): `unreachable`,
 * `expired` (no runner took it within the hour), `kept` (a yoda-ops made by hand), `not_allowed` (no right to remove).
 */
export const REMOVALS = ['removed', 'unreachable', 'expired', 'kept', 'not_allowed'] as const
export function assetMockApi(state: 'active' | 'retired', removal: (typeof REMOVALS)[number]) {
  const at = '2026-12-24T03:00:00.000Z'
  let current: InfraAsset = {
    id: ASSET, kind: 'host', name: 'lab-report-db', title: 'ฐานข้อมูลรายงานผลแล็บ', environment: 'prod', criticality: 'high', holdsPatientData: false, noAi: false, owners: [],
    projects: [{ projectId: uuid(10), projectName: 'ระบบรายงานผลแล็บ', relation: 'owns' }] as InfraAsset['projects'], repos: [],
    attributes: { ip: '10.20.1.9', os: 'Debian 12' }, observed: null, secretRefs: [], notes: '', sourceKind: 'manual', sourceId: null, sourceRef: null, observedAt: null, checkedAt: at, due: false,
    drift: 'none' as InfraAsset['drift'], driftSince: null, driftDiff: [], state, retiredAt: state === 'retired' ? at : null, createdAt: at, updatedAt: at, canEdit: true,
  }
  let polls = 0
  return async (url: string, opts: { method?: string } = {}) => {
    const path = url.split('?')[0]!
    if (path === '/infra/ssh/me') return { isAdmin: false, isInfraOperator: true, canManage: true, canSeeVault: true }
    if (path === `/infra/assets/${ASSET}`) return { ...current, checkedByName: me.displayName, checkDueAt: null, links: [], history: [] } satisfies InfraAssetDetail
    if (path === `/infra/assets/${ASSET}/retire`) {
      current = { ...current, state: 'retired', retiredAt: new Date().toISOString() }
      return removal === 'not_allowed' ? { ...current, removeJobId: null, removeReason: 'not_allowed', removeBy: ['สมชาย ใจดี', 'วิไล ศรีสุข'] } : { ...current, removeJobId: uuid(40), removeReason: null, removeBy: [] }
    }
    if (path === `/infra/assets/${ASSET}/remove-ops`) {
      polls = 0
      removal = 'removed'
      return { removeJobId: uuid(41), removeReason: null, removeBy: [] }
    }
    if (path === `/infra/assets/${ASSET}/restore`) return (current = { ...current, state: 'active', retiredAt: null })
    if (path === `/infra/assets/${ASSET}/delete`) return { removeJobId: uuid(40), removeReason: null }
    if (path.startsWith('/infra/remove-ops/')) {
      const none = { keyRemoved: false, sudoRemoved: false, accountRemoved: false, accountRemoving: false }
      if (polls++ < 1) return { status: removal === 'expired' ? 'queued' : 'running', outcome: null, ...none }
      if (removal === 'removed') return { status: 'done', outcome: 'removed', keyRemoved: true, sudoRemoved: true, accountRemoved: false, accountRemoving: true }
      if (removal === 'kept') return { status: 'done', outcome: 'account_kept', keyRemoved: true, sudoRemoved: true, accountRemoved: false, accountRemoving: false }
      return { status: 'failed', outcome: removal === 'expired' ? 'expired' : 'unreachable', ...none }
    }
    if (path === '/infra/assets' || path === '/people') return []
    if (opts.method === 'POST') return {}
    throw Object.assign(new Error('not in the mockup'), { statusCode: 404 })
  }
}
