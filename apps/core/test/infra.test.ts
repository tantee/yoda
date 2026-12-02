import { findSecret, InfraAssetCreate, InfraImport, type Me, type SnapshotItem } from '@yoda/shared'
import { eq } from 'drizzle-orm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { AppDeps } from '../src/app.js'
import { claimAgentTask } from '../src/agent-tasks/runs.js'
import { createAgentTask } from '../src/agent-tasks/service.js'
import { projectContextBlock } from '../src/ai/project-context.js'
import { agentTasks, infraAssets, infraAudit, infraSources, notifications, people, projectMembers, projects, runners, workItems } from '../src/db/schema.js'
import { aiAsset, aiScope, renderOutline } from '../src/infra/ai.js'
import { infraReminders } from '../src/infra/alerts.js'
import { applySnapshot, collectorSources, composeToItems, createSource, environmentOf, reportSnapshot, requestCollect } from '../src/infra/collect.js'
import { addLink, confirmAsset, createAsset, getAsset, graphFor, importAssets, listAssets, retireAsset, updateAsset } from '../src/infra/service.js'
import { infraAssetForRun, infraContextForRun, infraGraphForRun } from '../src/infra/runs.js'
import { InlineJobQueue } from '../src/jobs/queue.js'
import type { RunnerCtx } from '../src/runners/claims.js'
import { meFromPerson } from '../src/runners/records.js'
import { newRunnerToken } from '../src/runners/tokens.js'
import { checkQuery, sensitiveTerms } from '../src/web/query-filter.js'
import { runWork } from '../src/work/context.js'
import { latestTemplate } from '../src/workflow/seed.js'
import { resetDb, testDb, testDeps } from './helpers.js'

let deps: AppDeps
let admin: Me
let pm: Me
let dev: Me
let qc: Me
let outsider: Me
let projectId: string
let otherProjectId: string

// Built at run time so the repository's secret scanner never sees a token-shaped literal.
const FAKE_GITLAB_TOKEN = ['gl', 'pat-', 'Zx9'.repeat(8)].join('')
const FAKE_KEY = ['-----BEGIN', ' OPENSSH PRIVATE', ' KEY-----'].join('')

async function person(username: string, opts: { admin?: boolean } = {}): Promise<Me> {
  const [p] = await (await testDb())
    .insert(people)
    .values({ keycloakSub: `sub-${username}`, username, displayName: username, lastSeenStaff: true, isAdmin: opts.admin ?? false })
    .returning()
  return meFromPerson(p!)
}

async function runnerFor(owner: Me, kind: 'infra' | 'dev-machine' = 'infra'): Promise<RunnerCtx> {
  const { hash, prefix } = newRunnerToken()
  const [r] = await deps.db
    .insert(runners)
    .values({ name: `${owner.username}-${kind}`, kind, ownerId: owner.id, accountType: 'api-key', capabilities: kind === 'infra' ? ['infra'] : ['agent'], mode: 'unattended', maxConcurrent: 1, tokenHash: hash, tokenPrefix: prefix, createdBy: owner.id })
    .returning()
  return { runner: r!, owner }
}

const as = <T>(me: Me, fn: Parameters<typeof runWork<T>>[2]) => runWork(deps, { id: me.id, kind: 'person' }, fn)
const system = <T>(fn: Parameters<typeof runWork<T>>[2]) => runWork(deps, { id: null, kind: 'system' }, fn)
// Inputs go through the API schema, as the route does (defaults for owners, attributes and the like).
const make = (ctx: Parameters<typeof createAsset>[0], me: Me, input: unknown) => createAsset(ctx, me, InfraAssetCreate.parse(input))
const assetRow = async (id: string) => (await deps.db.select().from(infraAssets).where(eq(infraAssets.id, id)))[0]!

const vm = (name: string, extra: Record<string, unknown> = {}) => ({
  kind: 'vm' as const,
  name,
  environment: 'test' as const,
  projects: [{ projectId, relation: 'owns' as const }],
  attributes: { ramGb: 4, ip: '10.20.0.5', os: 'ubuntu-24.04' },
  ...extra,
})

beforeEach(async () => {
  await resetDb(await testDb())
  deps = await testDeps()
  admin = await person('admin', { admin: true })
  pm = await person('pm')
  dev = await person('dev')
  qc = await person('qc')
  outsider = await person('outsider')
  const [p] = await deps.db.insert(projects).values({ name: 'Lab report' }).returning()
  const [o] = await deps.db.insert(projects).values({ name: 'Pharmacy' }).returning()
  projectId = p!.id
  otherProjectId = o!.id
  await deps.db.insert(projectMembers).values([
    { projectId, personId: pm.id, roles: ['PM'] },
    { projectId, personId: dev.id, roles: ['DEV'] },
    { projectId, personId: qc.id, roles: ['QC'] },
    { projectId: otherProjectId, personId: outsider.id, roles: ['PM'] },
  ])
})

afterEach(async () => {
  await (deps.jobs as InlineJobQueue).drain()
})

describe('secret detection', () => {
  it('finds token, key and password shapes, and leaves ordinary facts alone', () => {
    expect(findSecret(FAKE_GITLAB_TOKEN)).toBe('a GitLab token')
    expect(findSecret(FAKE_KEY)).toMatch(/PEM/)
    expect(findSecret('postgres://app:' + 'hunter2' + '@db.example.org/app')).toMatch(/password inside an address/)
    expect(findSecret('password=' + 'abc123')).toMatch(/password or token setting/)
    expect(findSecret('x', 'dbPassword')).toMatch(/field named/)
    expect(findSecret(['aB3dE6', 'gH9jK2', 'mN5pQ8', 'rS1tU4', 'vW7xY0'].join(''))).toMatch(/random/)
    for (const fine of ['ubuntu-24.04', '10.20.0.5', 'registry.example.org/appt/backend:3f9c2e1', 'sha256:' + 'a1b2'.repeat(16), 'kv/appt/test/db', 'PostgreSQL 16.4', crypto.randomUUID()]) {
      expect(findSecret(fine), fine).toBeNull()
    }
  })
})

describe('inventory (phase A)', () => {
  it('creates, lists and shows assets to members only, and records the history', async () => {
    const id = await as(dev, (ctx) => make(ctx, dev, { ...vm('appt-test-01'), owners: [{ personId: dev.id, team: null }] } as never))
    expect((await listAssets(deps.db, pm, { projectId })).map((a) => a.name)).toEqual(['appt-test-01'])
    expect(await listAssets(deps.db, outsider, {})).toEqual([])
    await expect(getAsset(deps.db, outsider, id)).rejects.toMatchObject({ statusCode: 404 })
    const detail = await getAsset(deps.db, pm, id)
    expect(detail).toMatchObject({ sourceKind: 'manual', drift: 'none', due: false, canEdit: true, owners: [{ displayName: 'dev' }], projects: [{ projectName: 'Lab report', relation: 'owns' }] })
    expect(detail.history.map((h) => h.action)).toEqual(['created'])
    expect((await getAsset(deps.db, qc, id)).canEdit).toBe(false)
  })

  it('refuses secret values, names in use, and changes by people who may not edit', async () => {
    await expect(as(dev, (ctx) => make(ctx, dev, vm('a', { attributes: { note: FAKE_GITLAB_TOKEN } }) as never))).rejects.toMatchObject({ statusCode: 422, body: { error: 'secret_value' } })
    await expect(as(dev, (ctx) => make(ctx, dev, vm('a', { notes: FAKE_KEY }) as never))).rejects.toMatchObject({ statusCode: 422, body: { error: 'secret_value' } })
    await expect(
      as(dev, (ctx) => make(ctx, dev, vm('a', { secretRefs: [{ name: 'db', where: 'vault', ref: FAKE_GITLAB_TOKEN, rotatedAt: null }] }) as never)),
    ).rejects.toMatchObject({ statusCode: 422, body: { error: 'secret_value' } })
    const id = await as(dev, (ctx) => make(ctx, dev, vm('appt-test-01', { secretRefs: [{ name: 'db password', where: 'vault', ref: 'kv/appt/test/db', rotatedAt: null }] }) as never))
    await expect(as(pm, (ctx) => make(ctx, pm, vm('APPT-TEST-01') as never))).rejects.toMatchObject({ statusCode: 409, body: { error: 'name_taken' } })
    await expect(as(qc, (ctx) => updateAsset(ctx, qc, id, { notes: 'x' }))).rejects.toMatchObject({ statusCode: 403 })
    await expect(as(qc, (ctx) => make(ctx, qc, vm('qc-vm') as never))).rejects.toMatchObject({ statusCode: 403 })
    await expect(as(outsider, (ctx) => make(ctx, outsider, vm('x') as never))).rejects.toMatchObject({ statusCode: 403 })
  })

  it('locks the facts of imported assets (D2) but lets people set the Yoda-only fields', async () => {
    const [src] = await deps.db.insert(infraSources).values({ kind: 'code-host-env', label: 'envs', projectId }).returning()
    await system((ctx) => applySnapshot(ctx, src!, { items: [{ key: 'r:test', kind: 'environment', name: 'lab/report:test', environment: 'test', attributes: { tier: 'testing' }, links: [] }], complete: true, error: null }, 'system'))
    const [env] = await listAssets(deps.db, dev, { kind: 'environment' })
    expect(env).toMatchObject({ sourceKind: 'code-host-env', drift: 'none', projects: [{ relation: 'owns' }] })
    await expect(as(dev, (ctx) => updateAsset(ctx, dev, env!.id, { attributes: { tier: 'production' } }))).rejects.toMatchObject({ statusCode: 422, body: { error: 'source_field', key: 'attributes' } })
    await as(dev, (ctx) => updateAsset(ctx, dev, env!.id, { criticality: 'high', notes: 'ward systems test here' }))
    expect(await assetRow(env!.id)).toMatchObject({ criticality: 'high', notes: 'ward systems test here' })
  })

  it('marks hand-entered assets due after the review period and clears it on confirm', async () => {
    const id = await as(dev, (ctx) => make(ctx, dev, vm('old-vm') as never))
    await deps.db.update(infraAssets).set({ checkedAt: new Date(Date.now() - 100 * 86_400_000) }).where(eq(infraAssets.id, id))
    expect((await listAssets(deps.db, dev, { due: true })).map((a) => a.id)).toEqual([id])
    await as(dev, (ctx) => confirmAsset(ctx, dev, id))
    expect(await listAssets(deps.db, dev, { due: true })).toEqual([])
    await as(dev, (ctx) => retireAsset(ctx, dev, id))
    expect(await listAssets(deps.db, dev, {})).toEqual([])
    expect((await listAssets(deps.db, dev, { includeRetired: true }))[0]).toMatchObject({ state: 'retired' })
  })

  it('links assets into a graph and finds the projects that depend on a host', async () => {
    const host = await as(admin, (ctx) => make(ctx, admin, { kind: 'host', name: 'pve-02', environment: 'shared', projects: [{ projectId, relation: 'uses' }, { projectId: otherProjectId, relation: 'uses' }] } as never))
    const vmId = await as(dev, (ctx) => make(ctx, dev, vm('appt-test-01') as never))
    const db = await as(dev, (ctx) => make(ctx, dev, { kind: 'database', name: 'appt-test-db', environment: 'test', projects: [{ projectId, relation: 'owns' }] } as never))
    await as(dev, (ctx) => addLink(ctx, dev, { fromId: vmId, toId: host, kind: 'runs_on' }))
    await as(dev, (ctx) => addLink(ctx, dev, { fromId: db, toId: vmId, kind: 'runs_on' }))
    const g = await graphFor(deps.db, admin, host, 3, 'dependents')
    expect(g.nodes.map((n) => [n.name, n.depth])).toEqual([
      ['pve-02', 0],
      ['appt-test-01', 1],
      ['appt-test-db', 2],
    ])
    expect(g.affectedProjects.map((p) => p.name).sort()).toEqual(['Lab report', 'Pharmacy'])
    // The other project's PM sees the shared host but not this project's VM.
    expect((await graphFor(deps.db, outsider, host, 3, 'dependents')).nodes.map((n) => n.name)).toEqual(['pve-02'])
  })

  it('imports a prepared list, updating hand-entered assets and linking by name', async () => {
    await as(dev, (ctx) => make(ctx, dev, vm('appt-test-01') as never))
    const r = await as(dev, (ctx) =>
      importAssets(ctx, dev, InfraImport.parse({
        projectId,
        assets: [
          { ...vm('appt-test-01'), attributes: { ramGb: 8 } },
          { kind: 'certificate', name: '*.test.example.org', environment: 'test', attributes: { notAfter: '2027-01-31', issuer: 'internal CA' } },
        ] as never,
        links: [{ from: { kind: 'vm', name: 'appt-test-01' }, to: { kind: 'certificate', name: '*.test.example.org' }, kind: 'secured_by' }],
      })),
    )
    expect(r).toEqual({ created: 1, updated: 1, links: 1, skipped: [] })
    expect((await listAssets(deps.db, dev, { kind: 'vm' }))[0]!.attributes).toEqual({ ramGb: 8 })
  })
})

describe('sources and snapshots (phase B)', () => {
  it('lets an infra runner collect only its own sources, and creates, updates and marks missing', async () => {
    const rc = await runnerFor(admin)
    const other = await runnerFor(admin)
    const id = await as(admin, (ctx) => createSource(ctx, admin, { kind: 'proxmox', label: 'PVE cluster', projectId, runnerId: rc.runner.id, settings: { url: 'https://pve.example.org:8006', credential: 'proxmox-readonly' }, intervalHours: 24, enabled: true }))
    expect((await collectorSources(deps.db, rc, true)).map((s) => [s.sourceId, s.due])).toEqual([[id, true]])
    expect(await collectorSources(deps.db, other, true)).toEqual([])
    await expect(reportSnapshot(deps, other, { sourceId: id, complete: true, items: [], error: null })).rejects.toMatchObject({ statusCode: 404 })

    const items: SnapshotItem[] = [
      { key: 'node/pve-02', kind: 'host' as const, name: 'pve-02', attributes: { cpu: 32, password: 'x' }, links: [] },
      { key: 'qemu/101', kind: 'vm' as const, name: 'appt-test-01', attributes: { ramGb: 4, note: FAKE_GITLAB_TOKEN }, links: [{ kind: 'runs_on' as const, to: 'node/pve-02' }] },
    ]
    const first = await reportSnapshot(deps, rc, { sourceId: id, complete: true, items, error: null })
    expect(first).toMatchObject({ seen: 2, created: 2, updated: 0, missing: 0, rejected: ['node/pve-02.password', 'qemu/101.note'] })
    const found = await listAssets(deps.db, pm, { projectId })
    expect(found.map((a) => [a.name, a.drift, a.projects[0]?.relation])).toEqual([
      ['pve-02', 'unmanaged', 'uses'],
      ['appt-test-01', 'unmanaged', 'uses'],
    ])
    expect(JSON.stringify(found)).not.toContain(FAKE_GITLAB_TOKEN)
    expect(await collectorSources(deps.db, rc, true)).toEqual([])

    const second = await reportSnapshot(deps, rc, { sourceId: id, complete: true, items: [{ ...items[0]!, attributes: { cpu: 48 } }], error: null })
    expect(second).toMatchObject({ seen: 1, updated: 1, missing: 1 })
    const vmRow = found.find((a) => a.kind === 'vm')!
    expect(await assetRow(vmRow.id)).toMatchObject({ drift: 'missing' })
    // Seen again: no longer missing.
    await reportSnapshot(deps, rc, { sourceId: id, complete: true, items, error: null })
    expect((await assetRow(vmRow.id)).drift).toBe('unmanaged')
    // Adopted by its owner.
    await as(dev, (ctx) => confirmAsset(ctx, dev, vmRow.id))
    expect((await assetRow(vmRow.id)).drift).toBe('none')

    await as(pm, (ctx) => requestCollect(ctx, pm, id))
    expect((await collectorSources(deps.db, rc, true)).length).toBe(1)
    await expect(as(dev, (ctx) => requestCollect(ctx, dev, id))).rejects.toMatchObject({ statusCode: 403 })
    const failed = await reportSnapshot(deps, rc, { sourceId: id, complete: false, items: [], error: 'connection refused' })
    expect(failed.seen).toBe(0)
    expect((await deps.db.select().from(infraSources).where(eq(infraSources.id, id)))[0]).toMatchObject({ lastStatus: 'failed', lastError: 'connection refused' })
  })

  it('shows drift when a collector sees something else than was recorded, and tells the owners of production assets', async () => {
    const rc = await runnerFor(admin)
    const id = await as(dev, (ctx) =>
      make(ctx, dev, { ...vm('appt-prod-01'), environment: 'prod', owners: [{ personId: dev.id, team: null }], attributes: { ramGb: 8, os: 'ubuntu-24.04' } } as never),
    )
    const src = await as(admin, (ctx) => createSource(ctx, admin, { kind: 'proxmox', label: 'PVE', projectId: null, runnerId: rc.runner.id, settings: { url: 'https://pve.example.org:8006', credential: 'pve' }, intervalHours: 24, enabled: true }))
    const r = await reportSnapshot(deps, rc, { sourceId: src, complete: true, items: [{ key: 'qemu/7', kind: 'vm', name: 'APPT-PROD-01', attributes: { ramGb: 4, os: 'ubuntu-24.04' }, links: [] }], error: null })
    expect(r).toMatchObject({ created: 0, drifted: 1 })
    const a = await getAsset(deps.db, dev, id)
    expect(a).toMatchObject({ drift: 'drifted', attributes: { ramGb: 8 }, observed: { ramGb: 4 }, driftDiff: [{ key: 'ramGb', recorded: 8, observed: 4 }] })
    expect(a.history.map((h) => h.action)).toContain('drifted')
    const notes = await deps.db.select().from(notifications).where(eq(notifications.personId, dev.id))
    expect(notes.map((n) => n.kind)).toEqual(['infra_alert'])
    // Recording the real value clears the drift.
    await as(dev, (ctx) => updateAsset(ctx, dev, id, { attributes: { ramGb: 4, os: 'ubuntu-24.04' } }))
    expect((await assetRow(id)).drift).toBe('none')
  })

  it('refuses sources that point at a non-infra runner or carry a secret', async () => {
    const devRunner = await runnerFor(dev, 'dev-machine')
    await expect(as(admin, (ctx) => createSource(ctx, admin, { kind: 'dns', label: 'DNS', projectId: null, runnerId: devRunner.runner.id, settings: {}, intervalHours: 24, enabled: true }))).rejects.toMatchObject({
      statusCode: 409,
      body: { reason: 'not_infra_runner' },
    })
    const rc = await runnerFor(admin)
    await expect(
      as(admin, (ctx) => createSource(ctx, admin, { kind: 'proxmox', label: 'PVE', projectId: null, runnerId: rc.runner.id, settings: { url: 'https://pve.example.org', credential: FAKE_GITLAB_TOKEN }, intervalHours: 24, enabled: true })),
    ).rejects.toThrow(/secret/)
  })

  it('hands DNS and TLS collectors the names in the inventory', async () => {
    const rc = await runnerFor(admin)
    await as(dev, (ctx) => make(ctx, dev, { kind: 'dns', name: '*.test.example.org', environment: 'test', projects: [{ projectId, relation: 'owns' }] } as never))
    await as(dev, (ctx) => make(ctx, dev, { kind: 'certificate', name: 'test wildcard', environment: 'test', attributes: { host: 'appt.test.example.org' }, projects: [{ projectId, relation: 'owns' }] } as never))
    await as(admin, (ctx) => createSource(ctx, admin, { kind: 'dns', label: 'DNS', projectId: null, runnerId: rc.runner.id, settings: {}, intervalHours: 24, enabled: true }))
    await as(admin, (ctx) => createSource(ctx, admin, { kind: 'tls', label: 'TLS', projectId: null, runnerId: rc.runner.id, settings: {}, intervalHours: 24, enabled: true }))
    const s = await collectorSources(deps.db, rc, false)
    expect(s.find((x) => x.kind === 'dns')!.settings.names).toEqual(['yoda-check.test.example.org'])
    expect(s.find((x) => x.kind === 'tls')!.settings.endpoints).toEqual(['appt.test.example.org:443'])
  })
})

describe('compose and environment import', () => {
  it('reads services, databases, limits and depends_on, never environment variables', () => {
    const items = composeToItems(
      `name: appt
services:
  api:
    image: registry.example.org/appt/api:1.4.0
    ports: ["8080:8080"]
    environment:
      DB_PASSWORD: should-never-be-read
    deploy: { resources: { limits: { memory: 1g, cpus: "1.5" } } }
    depends_on: [db]
  db:
    image: postgres:16.4
`,
      { stackName: 'report-test', environment: 'test' },
    )
    expect(items.map((i) => [i.key, i.kind, i.name])).toEqual([
      ['stack', 'stack', 'appt'],
      ['service:api', 'service', 'appt/api'],
      ['service:db', 'database', 'appt/db'],
    ])
    expect(items[1]!.attributes).toEqual({ image: 'registry.example.org/appt/api:1.4.0', ports: '8080:8080', memoryLimit: '1g', cpuLimit: '1.5' })
    expect(items[2]!.attributes).toMatchObject({ engine: 'postgres', version: '16.4' })
    expect(items[1]!.links).toEqual([
      { kind: 'part_of', to: 'stack' },
      { kind: 'depends_on', to: 'service:db' },
    ])
    expect(JSON.stringify(items)).not.toContain('should-never-be-read')
    expect(() => composeToItems('not: [valid', { stackName: 'x', environment: 'test' })).toThrow(/YAML/)
  })

  it('maps code-host tiers to environments', () => {
    expect(environmentOf('production', 'production')).toBe('prod')
    expect(environmentOf('review/12', 'development')).toBe('preview')
    expect(environmentOf('test', 'testing')).toBe('test')
    expect(environmentOf('uat', null)).toBe('test')
  })
})

describe('AI read access', () => {
  async function seedForAi() {
    const host = await as(admin, (ctx) => make(ctx, admin, { kind: 'host', name: 'pve-02', environment: 'shared', attributes: { ip: '10.0.0.2', cpu: 32 }, projects: [{ projectId, relation: 'uses' }] } as never))
    const db = await as(dev, (ctx) =>
      make(ctx, dev, {
        kind: 'database',
        name: 'appt-prod-db',
        environment: 'prod',
        holdsPatientData: true,
        attributes: { engine: 'postgres', version: '16', host: 'db1.example.org', databaseName: 'appt' },
        secretRefs: [{ name: 'app user', where: 'vault', ref: 'kv/appt/prod/db', rotatedAt: null }],
        projects: [{ projectId, relation: 'owns' }],
      } as never),
    )
    await as(dev, (ctx) => make(ctx, dev, { kind: 'external', name: 'his-gateway', environment: 'prod', noAi: true, projects: [{ projectId, relation: 'uses' }] } as never))
    await as(dev, (ctx) => make(ctx, dev, { kind: 'certificate', name: 'appt-cert', environment: 'prod', attributes: { notAfter: new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10) }, projects: [{ projectId, relation: 'owns' }] } as never))
    await as(dev, (ctx) => addLink(ctx, dev, { fromId: db, toId: host, kind: 'runs_on' }))
    return { host, db }
  }

  it('hides no-AI assets and the location of patient-data assets, and never shows secret references', async () => {
    const { db } = await seedForAi()
    const s = await aiScope(deps.db, projectId)
    expect(s.hidden).toBe(1)
    const outline = renderOutline(s)
    expect(outline).toContain('[database] appt-prod-db: engine=postgres, version=16 (holds patient data (location hidden))')
    expect(outline).toContain('[host] pve-02: ip=10.0.0.2, cpu=32')
    expect(outline).toMatch(/appt-cert.*certificate expires in (9|10) days/)
    expect(outline).not.toContain('his-gateway')
    expect(outline).not.toContain('db1.example.org')
    const a = await aiAsset(deps.db, s, 'appt-prod-db')
    expect(a).toMatchObject({ id: db, secrets: [{ name: 'app user', where: 'vault' }], links: [{ from: 'appt-prod-db', kind: 'runs_on', to: 'pve-02' }] })
    expect(JSON.stringify(a)).not.toContain('kv/appt')
    expect(await aiAsset(deps.db, s, 'his-gateway')).toBeNull()
  })

  it('uses aliases and no addresses in summary mode, and refuses no-AI projects', async () => {
    await seedForAi()
    await deps.db.update(projects).set({ infraAiDetail: 'summary' }).where(eq(projects.id, projectId))
    const s = await aiScope(deps.db, projectId)
    const outline = renderOutline(s)
    expect(outline).toContain('[host] host-1: cpu=32')
    expect(outline).not.toContain('pve-02')
    expect(outline).not.toContain('10.0.0.2')
    expect(await aiAsset(deps.db, s, 'host-1')).toMatchObject({ name: 'host-1', links: [{ from: 'database-1', kind: 'runs_on', to: 'host-1' }] })
    expect(await aiAsset(deps.db, s, 'pve-02')).toBeNull()
    await deps.db.update(projects).set({ noAi: true }).where(eq(projects.id, projectId))
    await expect(aiScope(deps.db, projectId)).rejects.toMatchObject({ statusCode: 409, body: { reason: 'no_ai' } })
  })

  it('serves the run tools for an agent run of the project, and adds the summary to the project context', async () => {
    await seedForAi()
    const templateId = (await latestTemplate(deps.db, 'bug-fix'))!.id
    const [w] = await deps.db.insert(workItems).values({ projectId, templateId, title: 'Slow report', description: 'x', ownerId: dev.id, currentStepKey: 'dev' }).returning()
    const taskId = await createAgentTask(deps, dev, w!.id, { presetKey: 'explore', goal: 'Where does the report run?' })
    // A read-only task with no repository is a light run (core's own); these tools serve a runner's run.
    await deps.db.update(agentTasks).set({ route: 'runner' }).where(eq(agentTasks.id, taskId))
    const rc = await runnerFor(dev, 'dev-machine')
    const { runId } = await claimAgentTask(deps, rc, taskId)
    expect(await infraContextForRun(deps, rc, { runId, environment: 'prod' })).toContain('appt-prod-db')
    expect(await infraAssetForRun(deps, rc, { runId, assetId: 'pve-02' })).toMatchObject({ kind: 'host' })
    expect(await infraGraphForRun(deps, rc, { runId, assetId: 'pve-02', depth: 2, direction: 'dependents' })).toMatchObject({ nodes: [{ name: 'pve-02' }, { name: 'appt-prod-db' }] })
    await expect(infraAssetForRun(deps, rc, { runId, assetId: 'his-gateway' })).rejects.toMatchObject({ body: { reason: 'unknown_asset' } })
    const block = await projectContextBlock(deps.db, projectId, { withPeople: false })
    expect(block).toMatch(/Infrastructure recorded in Yoda: production: 1 database, 1 certificate; shared/)
    expect(block).toContain('1 certificate(s) expire within 30 days')
  })

  it('keeps asset names and addresses out of web searches', async () => {
    await seedForAi()
    const terms = await sensitiveTerms(deps.db)
    expect(checkQuery('appt-prod-db slow queries', terms)).toBe('internal_name')
    expect(checkQuery('db1.example.org timeout', terms)).toBe('internal_host')
    expect(checkQuery('postgres 16 vacuum settings', terms)).toBeNull()
  })
})

describe('reminders', () => {
  it('warns owners about certificates and old backups once per threshold', async () => {
    const now = new Date('2026-12-02T03:00:00Z')
    await as(dev, (ctx) => make(ctx, dev, { kind: 'certificate', name: 'wild', environment: 'test', owners: [{ personId: dev.id, team: null }], attributes: { notAfter: '2026-12-08' }, projects: [{ projectId, relation: 'owns' }] } as never))
    await as(dev, (ctx) => make(ctx, dev, { kind: 'certificate', name: 'fine', environment: 'test', attributes: { notAfter: '2027-06-01' }, projects: [{ projectId, relation: 'owns' }] } as never))
    await as(dev, (ctx) => make(ctx, dev, { kind: 'database', name: 'db', environment: 'prod', attributes: { lastBackupAt: '2026-11-30T01:00:00Z' }, projects: [{ projectId, relation: 'owns' }] } as never))
    expect(await infraReminders(deps, now)).toBe(2)
    expect(await infraReminders(deps, now)).toBe(2)
    const dn = await deps.db.select().from(notifications).where(eq(notifications.personId, dev.id))
    expect(dn.map((n) => n.title)).toEqual(['ใบรับรองจะหมดอายุใน 5 วัน'])
    // No owner on the database: its project's PM hears about the backup.
    const pn = await deps.db.select().from(notifications).where(eq(notifications.personId, pm.id))
    expect(pn.map((n) => n.title)).toEqual(['สำรองข้อมูลเก่าเกินกำหนด'])
    expect((await deps.db.select().from(infraAudit)).length).toBeGreaterThan(0)
  })
})
