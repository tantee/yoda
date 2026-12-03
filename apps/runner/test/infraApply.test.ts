import type { InfraStepClaim, ReportInfraStepInput } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { RunnerConfig } from '../src/config.js'
import type { CoreClient } from '../src/core.js'
import { agentTools } from '../src/executors/claude.js'
import { runStep, sameDryRun, stepOnce, type PanelHttp, type StepDeps } from '../src/infra/apply.js'
import { credentialReader } from '../src/infra/loop.js'
import { TOKEN } from './helpers.js'

const BASE = 'https://panel.example.invalid'
const INSTANCE_URL = `${BASE}/api/ci/instances/appt-test`
const DRY = { action: 'update' as const, changes: [{ field: 'image', service: 'api', from: 'api:1', to: 'api:2' }], warnings: [] }

const claim = (over: Partial<InfraStepClaim> = {}): InfraStepClaim => ({
  changeId: '00000000-0000-4000-8000-000000000001',
  step: 'apply',
  panel: { baseUrl: BASE, ciCredential: 'panel-ci', inventoryCredential: 'panel-ro' },
  action: { instance: 'appt-test', templateId: 'appt', infraInstanceId: null, images: { api: 'api:2' }, reseed: false, seed: null },
  approvedDryRun: DRY,
  before: null,
  appliedAt: null,
  ...over,
})

type Call = { method: string; url: string; token: string; body?: unknown }

/** A fake panel: answers by method (and dry run or not), records every call. */
function fakePanel(answers: { dry?: unknown; dryStatus?: number; get?: unknown[]; getStatus?: number; put?: unknown; putStatus?: number; del?: number; audit?: unknown; auditStatus?: number }) {
  const calls: Call[] = []
  const gets = [...(answers.get ?? [])]
  const http: PanelHttp = async (method, url, { token, body }) => {
    calls.push({ method, url, token, body })
    if (url.includes('/api/inventory/audit')) return { status: answers.auditStatus ?? 200, body: answers.audit ?? { entries: [] } }
    if (method === 'PUT' && (body as { dryRun?: boolean }).dryRun) return { status: answers.dryStatus ?? 200, body: answers.dry ?? { dryRun: true, ...DRY } }
    if (method === 'PUT') return { status: answers.putStatus ?? 200, body: answers.put ?? { id: 'appt-test', status: 'running', job: { status: 'succeeded' } } }
    if (method === 'DELETE') return { status: answers.del ?? 200, body: null }
    return { status: answers.getStatus ?? 200, body: gets.length > 1 ? gets.shift() : gets[0] ?? { id: 'appt-test', status: 'running', templateId: 'appt', images: { api: 'api:1' }, job: { status: 'succeeded' } } }
  }
  return { http, calls }
}

function fakeCore() {
  const reports: ReportInfraStepInput[] = []
  const verifications: unknown[] = []
  const queue: InfraStepClaim[] = []
  const core = {
    reportInfraStep: async (r: ReportInfraStepInput) => void reports.push(r),
    recordInfraVerification: async (v: unknown) => void verifications.push(v),
    infraClaimStep: async () => ({ step: queue.shift() ?? null }),
  } as unknown as CoreClient
  return { core, reports, verifications, queue }
}

const deps = (http: PanelHttp, over: Partial<StepDeps> = {}): StepDeps => ({
  http,
  credential: (name) => `tok-${name}`,
  sleep: async () => {},
  now: () => new Date('2026-12-03T00:00:00Z'),
  ...over,
})
const log = () => {}

describe('infra change steps on the panel', () => {
  it('dry run: PUT with dryRun, the CI token, and the panel answer reported', async () => {
    const p = fakePanel({})
    const c = fakeCore()
    await runStep(c.core, claim({ step: 'dry_run', approvedDryRun: null }), deps(p.http), log)
    expect(p.calls).toHaveLength(2)
    // First the capability probe (the audit API, with the inventory token), then the dry run.
    expect(p.calls[0]).toMatchObject({ method: 'GET', token: 'tok-panel-ro' })
    expect(p.calls[0]!.url).toContain('/api/inventory/audit?')
    expect(p.calls[1]).toMatchObject({ method: 'PUT', url: INSTANCE_URL, token: 'tok-panel-ci', body: { templateId: 'appt', images: { api: 'api:2' }, reseed: false, dryRun: true, wait: false } })
    expect(c.reports[0]).toMatchObject({ step: 'dry_run', ok: true, dryRun: DRY, called: false })
  })

  it('dry run refused by the panel: reported with the status, no address', async () => {
    const p = fakePanel({ dryStatus: 403, dry: { error: 'synthetic data only' } })
    const c = fakeCore()
    await runStep(c.core, claim({ step: 'dry_run' }), deps(p.http), log)
    expect(c.reports[0]).toMatchObject({ ok: false, error: 'dry run refused (HTTP 403: synthetic data only)' })
    expect(c.reports[0]!.error).not.toContain('example.invalid')
  })

  it('apply: dry run again, reads the instance, applies with wait, and keeps what was there for rollback', async () => {
    const p = fakePanel({})
    const c = fakeCore()
    await runStep(c.core, claim(), deps(p.http), log)
    expect(p.calls.map((x) => x.method)).toEqual(['GET', 'PUT', 'GET', 'PUT'])
    expect(p.calls[3]!.body).toMatchObject({ wait: true })
    expect(p.calls[3]!.body).not.toHaveProperty('dryRun')
    expect(c.reports[0]).toMatchObject({ step: 'apply', ok: true, called: true, status: 'running', jobStatus: 'succeeded', before: { templateId: 'appt', infraInstanceId: null, images: { api: 'api:1' } } })
  })

  it('apply: a different dry run than the approved one is base_changed and nothing is applied', async () => {
    const p = fakePanel({ dry: { dryRun: true, action: 'update', changes: [{ field: 'image', service: 'api', from: 'api:9', to: 'api:2' }] } })
    const c = fakeCore()
    await runStep(c.core, claim(), deps(p.http), log)
    expect(p.calls.map((x) => x.method)).toEqual(['GET', 'PUT'])
    expect(c.reports[0]).toMatchObject({ ok: false, error: 'base_changed', called: false })
  })

  it('apply: a new instance has no before (rollback deletes it); a deployment still running is waited for', async () => {
    const p = fakePanel({ getStatus: 404, put: { status: 'deploying', job: { status: 'running' } }, putStatus: 202 })
    // GET after the 202 answers with the finished job.
    let gets = 0
    const http: PanelHttp = async (m, u, o) => {
      if (m === 'GET' && !u.includes('/api/inventory/audit')) {
        gets++
        return gets === 1 ? { status: 404, body: null } : { status: 200, body: { status: 'running', job: { status: 'succeeded' } } }
      }
      return p.http(m, u, o)
    }
    const c = fakeCore()
    let slept = 0
    await runStep(c.core, claim(), deps(http, { sleep: async () => void slept++ }), log)
    expect(slept).toBe(1)
    expect(c.reports[0]).toMatchObject({ ok: true, before: null, called: true })
  })

  it('apply: a failed deployment is reported as called, so core rolls it back', async () => {
    const p = fakePanel({ put: { status: 'failed', job: { status: 'failed' } } })
    const c = fakeCore()
    await runStep(c.core, claim(), deps(p.http), log)
    expect(c.reports[0]).toMatchObject({ ok: false, called: true, jobStatus: 'failed' })
  })

  it('verify: running, job succeeded and a real call in the audit (read with the inventory token)', async () => {
    const p = fakePanel({ audit: { entries: [{ action: 'update', dryRun: true, outcome: 'ok' }, { action: 'update', dryRun: false, outcome: 'ok' }] } })
    const c = fakeCore()
    await runStep(c.core, claim({ step: 'verify', appliedAt: '2026-12-03T00:00:00Z' }), deps(p.http), log)
    const audit = p.calls.find((x) => x.url.includes('/api/inventory/audit'))!
    expect(audit.token).toBe('tok-panel-ro')
    expect(audit.url).toContain('instance=appt-test')
    expect(c.verifications[0]).toMatchObject({ ok: true })
  })

  it('verify: no real call in the audit fails, and so does a panel without the audit API', async () => {
    const c = fakeCore()
    await runStep(c.core, claim({ step: 'verify' }), deps(fakePanel({ audit: { entries: [{ action: 'update', dryRun: true, outcome: 'ok' }] } }).http), log)
    await runStep(c.core, claim({ step: 'verify' }), deps(fakePanel({ auditStatus: 404 }).http), log)
    await runStep(c.core, claim({ step: 'verify' }), deps(fakePanel({ get: [{ status: 'stopped', job: { status: 'failed' } }] }).http), log)
    expect(c.verifications.map((v) => (v as { ok: boolean }).ok)).toEqual([false, false, false])
  })

  it('rollback: restores what was there, or deletes what apply created', async () => {
    const before = { templateId: 'appt', infraInstanceId: null, images: { api: 'api:1' } }
    const p1 = fakePanel({})
    const c = fakeCore()
    await runStep(c.core, claim({ step: 'rollback', before }), deps(p1.http), log)
    expect(p1.calls).toHaveLength(1)
    expect(p1.calls[0]).toMatchObject({ method: 'PUT', body: { templateId: 'appt', images: { api: 'api:1' }, wait: true } })
    const p2 = fakePanel({ del: 404 })
    await runStep(c.core, claim({ step: 'rollback', before: null }), deps(p2.http), log)
    expect(p2.calls.map((x) => x.method)).toEqual(['DELETE'])
    expect(c.reports.map((r) => [r.step, r.ok])).toEqual([['rollback', true], ['rollback', true]])
  })

  it('a credential the runner may not send there is reported, and the panel is never called', async () => {
    const reader = credentialReader({ credentials: { 'panel-ci': { env: 'PANEL_CI', hosts: ['other.example.invalid'] } } }, { PANEL_CI: 'x' })
    const p = fakePanel({})
    const c = fakeCore()
    await runStep(c.core, claim(), deps(p.http, { credential: reader }), log)
    expect(p.calls).toHaveLength(0)
    expect(c.reports[0]).toMatchObject({ ok: false, called: false })
    expect(c.reports[0]!.error).toContain('may not be sent')
  })

  it('stepOnce runs claimed steps until core has none', async () => {
    const c = fakeCore()
    c.queue.push(claim({ step: 'dry_run' }), claim({ step: 'dry_run' }))
    expect(await stepOnce(c.core, deps(fakePanel({}).http), log)).toBe(2)
    expect(c.reports).toHaveLength(2)
  })

  it('a panel without the dry run and audit API is never sent a PUT (it would apply it)', async () => {
    for (const step of ['dry_run', 'apply'] as const) {
      const p = fakePanel({ auditStatus: 404 })
      const c = fakeCore()
      await runStep(c.core, claim({ step }), deps(p.http), log)
      expect(p.calls.map((x) => x.method)).toEqual(['GET'])
      expect(c.reports[0]).toMatchObject({ ok: false, called: false })
      expect(c.reports[0]!.error).toContain('panel_unsupported')
    }
    // A panel that answers a "dry run" without saying so is refused too.
    const p = fakePanel({ dry: { action: 'update', changes: [], warnings: [] } })
    const c = fakeCore()
    await runStep(c.core, claim({ step: 'dry_run' }), deps(p.http), log)
    expect(c.reports[0]).toMatchObject({ ok: false, error: 'panel_unsupported: the panel did not answer a dry run' })
  })

  it('compares dry runs by what they change, not by order', () => {
    const a = { action: 'update' as const, changes: [{ field: 'a', from: 1, to: 2 }, { field: 'b', service: 's', from: 'x', to: 'y' }], warnings: [] }
    expect(sameDryRun(a, { ...a, changes: [...a.changes].reverse(), warnings: ['w'] })).toBe(true)
    expect(sameDryRun(a, { ...a, action: 'create' })).toBe(false)
    expect(sameDryRun(null, a)).toBe(false)
  })
})

describe('infra change config and tools', () => {
  it('apply is off unless the runner opts in', () => {
    const base = { coreUrl: 'https://core.example.invalid', token: TOKEN }
    expect(RunnerConfig.parse({ ...base, infra: { credentials: {} } }).infra).toMatchObject({ apply: false, stepSeconds: 30 })
    expect(RunnerConfig.parse({ ...base, infra: { credentials: {}, apply: true } }).infra?.apply).toBe(true)
  })
  it('an infra change task, and only it, may call propose_infra_change', () => {
    const cfg = { disallowedTools: [] as string[] }
    const plain = agentTools(cfg, true)
    expect(plain.allowed).not.toContain('mcp__yoda__propose_infra_change')
    expect(plain.disallowed).toContain('mcp__yoda__propose_infra_change')
    const infra = agentTools(cfg, true, false, false, false, [], null, true)
    expect(infra.allowed).toContain('mcp__yoda__propose_infra_change')
    expect(infra.disallowed).not.toContain('mcp__yoda__propose_infra_change')
    expect(agentTools({ disallowedTools: ['mcp__yoda__propose_infra_change'] }, true, false, false, false, [], null, true).allowed).not.toContain('mcp__yoda__propose_infra_change')
  })
})
