import type { InfraAsset, InfraAssetDetail, InfraGraph, InfraSource } from '@yoda/shared'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { makeProject } from './defect-fixtures.js'
import { eq, sql } from 'drizzle-orm'
import { infraAssetProjects, infraAssets, infraAudit, infraCredentials, infraSites, infraSshHosts, infraSshJobs, people, projects } from '../src/db/schema.js'
import { resetDb, testDb } from './helpers.js'
import { auth, login, makeApp, type Who } from './support.js'

let app: FastifyInstance
let admin: Who
let pm: Who
let dev: Who
let qc: Who
let outsider: Who
let projectId: string

beforeEach(async () => {
  await resetDb(await testDb())
  app = await makeApp()
  admin = await login(app, 'boss')
  pm = await login(app, 'pm', { staff: true })
  dev = await login(app, 'dev', { staff: true })
  qc = await login(app, 'qc', { staff: true })
  outsider = await login(app, 'outsider', { staff: true })
  projectId = await makeProject(app, admin, 'Lab report', [
    [pm, ['PM']],
    [dev, ['DEV']],
    [qc, ['QC']],
  ])
})
afterEach(async () => {
  await app.close()
})

const req = (who: Who, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: auth(who), ...(payload === undefined ? {} : { payload: payload as object }) })

describe('infra routes', () => {
  it('retire and delete wait for a password job, and someone without the right is told who removes yoda-ops (security review of #280)', async () => {
    const db = await testDb()
    await db.update(people).set({ isInfraOperator: true }).where(eq(people.id, pm.id))
    const vm = (await req(dev, 'POST', '/infra/assets', { kind: 'vm', name: 'pacs-01', environment: 'prod', projects: [{ projectId, relation: 'owns' }] })).json() as InfraAsset
    const [site] = await db.insert(infraSites).values({ name: 'DC-A', fromAddresses: ['10.20.0.15'] }).returning()
    // A yoda-ops login Yoda made (re-check A4: without one there is nothing to remove, and nobody is named).
    const [cred] = await db.insert(infraCredentials).values({ siteId: site!.id, name: 'yoda-ops', kind: 'ssh_key', origin: 'generated', loginUser: 'yoda-ops', sudoMode: 'nopasswd', scope: { kind: 'site' } }).returning()
    await db.insert(infraSshHosts).values({ assetId: vm.id, siteId: site!.id, address: '10.20.1.9', port: 22, credentialId: cred!.id })
    const [boot] = await db.insert(infraSshJobs).values({ kind: 'bootstrap', siteId: site!.id, assetIds: [vm.id], payload: {} }).returning()
    const busy = await req(dev, 'POST', `/infra/assets/${vm.id}/retire`, { removeOps: true })
    expect(busy.statusCode).toBe(409)
    expect(busy.json()).toMatchObject({ error: 'bootstrap_running' })
    await db.update(infraSshJobs).set({ status: 'failed' }).where(eq(infraSshJobs.id, boot!.id))
    const retired = await req(dev, 'POST', `/infra/assets/${vm.id}/retire`, { removeOps: true })
    expect(retired.statusCode, retired.body).toBe(200)
    expect(retired.json()).toMatchObject({ state: 'retired', removeJobId: null, removeReason: 'not_allowed', removeBy: ['pm'] })
    const again = await req(dev, 'POST', `/infra/assets/${vm.id}/remove-ops`)
    expect(again.json()).toMatchObject({ removeJobId: null, removeReason: 'not_allowed', removeBy: ['pm'] })
  })

  it('re-check of #280: rights come first (A4), access waits for a password job (A5), restore waits for a removal (A3)', async () => {
    const db = await testDb()
    const vm = (await req(dev, 'POST', '/infra/assets', { kind: 'vm', name: 'pacs-02', environment: 'prod', projects: [{ projectId, relation: 'owns' }] })).json() as InfraAsset
    const [site] = await db.insert(infraSites).values({ name: 'DC-A', fromAddresses: ['10.20.0.15'] }).returning()
    await db.insert(infraSshHosts).values({ assetId: vm.id, siteId: site!.id, address: '10.20.1.9', port: 22 })
    const [boot] = await db.insert(infraSshJobs).values({ kind: 'bootstrap', siteId: site!.id, assetIds: [vm.id], payload: {} }).returning()
    // A4: an outsider and a made-up id learn nothing (not even that a password job runs); an active server is not retried.
    for (const url of [`/infra/assets/${vm.id}/remove-ops`, `/infra/assets/${vm.id}/retire`, `/infra/assets/${vm.id}/delete`]) {
      const r = await req(outsider, 'POST', url)
      expect(r.statusCode, url).toBe(404)
    }
    expect((await req(dev, 'POST', `/infra/assets/00000000-0000-4000-8000-00000000abcd/remove-ops`)).statusCode).toBe(404)
    expect((await req(qc, 'POST', `/infra/assets/${vm.id}/remove-ops`)).statusCode).toBe(403)
    const active = await req(dev, 'POST', `/infra/assets/${vm.id}/remove-ops`)
    expect(active.statusCode).toBe(409)
    expect(active.json()).toMatchObject({ reason: 'not_retired' })
    // A5: changing or removing the access waits for the password job.
    const put = await req(admin, 'PUT', `/infra/assets/${vm.id}/ssh`, { siteId: site!.id, address: '10.20.1.10', port: 22 })
    expect(put.statusCode, put.body).toBe(409)
    expect(put.json()).toMatchObject({ error: 'bootstrap_running' })
    const del = await req(admin, 'DELETE', `/infra/assets/${vm.id}/ssh`)
    expect(del.statusCode).toBe(409)
    expect((await req(outsider, 'DELETE', `/infra/assets/${vm.id}/ssh`)).statusCode).toBe(404)
    // A3: a removal a runner is doing now: restore waits for it.
    await db.update(infraSshJobs).set({ status: 'failed' }).where(eq(infraSshJobs.id, boot!.id))
    expect((await req(dev, 'POST', `/infra/assets/${vm.id}/retire`)).statusCode).toBe(200)
    await db.insert(infraSshJobs).values({ kind: 'remove_ops', siteId: site!.id, status: 'running', assetIds: [vm.id], payload: {} })
    const restore = await req(dev, 'POST', `/infra/assets/${vm.id}/restore`)
    expect(restore.statusCode).toBe(409)
    expect(restore.json()).toMatchObject({ error: 'remove_ops_running' })
  })

  it('1.121.1: restore checks again for a running removal after it cancels the queued one', async () => {
    const db = await testDb()
    const vm = (await req(dev, 'POST', '/infra/assets', { kind: 'vm', name: 'pacs-03', environment: 'prod', projects: [{ projectId, relation: 'owns' }] })).json() as InfraAsset
    const [site] = await db.insert(infraSites).values({ name: 'DC-A', fromAddresses: ['10.20.0.15'] }).returning()
    await db.insert(infraSshHosts).values({ assetId: vm.id, siteId: site!.id, address: '10.20.1.9', port: 22 })
    expect((await req(dev, 'POST', `/infra/assets/${vm.id}/retire`)).statusCode).toBe(200)
    const [removal] = await db.insert(infraSshJobs).values({ kind: 'remove_ops', siteId: site!.id, status: 'queued', assetIds: [vm.id], payload: {} }).returning()
    // A runner takes the removal while the restore runs (after its first check, before the cancel).
    await db.execute(sql`create or replace function yoda_test_claim() returns trigger language plpgsql as $$ begin update infra_ssh_jobs set status = 'running' where kind = 'remove_ops' and status = 'queued' and new.id = any(asset_ids); return new; end $$`)
    await db.execute(sql`create trigger yoda_test_claim after update of state on infra_assets for each row when (new.state = 'active') execute function yoda_test_claim()`)
    try {
      const restore = await req(dev, 'POST', `/infra/assets/${vm.id}/restore`)
      expect(restore.statusCode, restore.body).toBe(409)
      expect(restore.json()).toMatchObject({ error: 'remove_ops_running' })
    } finally {
      await db.execute(sql`drop trigger if exists yoda_test_claim on infra_assets`)
      await db.execute(sql`drop function if exists yoda_test_claim()`)
    }
    expect((await db.select().from(infraSshJobs).where(eq(infraSshJobs.id, removal!.id)))[0]!.status).toBe('queued')
    expect((await req(dev, 'GET', `/infra/assets/${vm.id}`)).json()).toMatchObject({ state: 'retired' })
  })

  it('lists the retired assets a person could already open, and only those; every other list leaves them out (1.122.1)', async () => {
    const add = async (who: Who, body: object) => (await req(who, 'POST', '/infra/assets', { environment: 'prod', projects: [{ projectId, relation: 'owns' }], ...body })).json() as InfraAsset
    const old = await add(dev, { kind: 'vm', name: 'lab-old' })
    const host = await add(dev, { kind: 'host', name: 'lab-host', environment: 'test' })
    const loose = await add(dev, { kind: 'vm', name: 'lab-loose' })
    const live = await add(dev, { kind: 'vm', name: 'lab-live' })
    for (const a of [old, host, loose]) expect((await req(dev, 'POST', `/infra/assets/${a.id}/retire`)).statusCode).toBe(200)
    await (await testDb()).delete(infraAssetProjects).where(eq(infraAssetProjects.assetId, loose.id))

    const names = async (who: Who, url: string) => {
      const r = await req(who, 'GET', url)
      expect(r.statusCode, r.body).toBe(200)
      const b = r.json() as InfraAsset[] | { assets: InfraAsset[] }
      return (Array.isArray(b) ? b : b.assets).map((a) => a.name).sort()
    }
    // A member (also one who may not change it) sees their projects' retired assets; an outsider none; an unassigned one only an admin.
    for (const who of [pm, dev, qc]) expect(await names(who, '/infra/assets?state=retired')).toEqual(['lab-host', 'lab-old'])
    expect(await names(outsider, '/infra/assets?state=retired')).toEqual([])
    expect(await names(admin, '/infra/assets?state=retired')).toEqual(['lab-host', 'lab-loose', 'lab-old'])
    expect(await names(admin, '/infra/assets?state=retired&unassigned=1')).toEqual(['lab-loose'])
    // The list shows what the asset's page opens, for each person.
    for (const who of [admin, pm, dev, qc, outsider]) {
      const listed = await names(who, '/infra/assets?state=retired')
      for (const a of [old, host, loose]) expect((await req(who, 'GET', `/infra/assets/${a.id}`)).statusCode).toBe(listed.includes(a.name) ? 200 : 404)
    }
    // Search, environment and kind narrow it; a project's tab reads the same through the map.
    expect(await names(dev, '/infra/assets?state=retired&q=OLD')).toEqual(['lab-old'])
    expect(await names(dev, '/infra/assets?state=retired&environment=test')).toEqual(['lab-host'])
    expect(await names(dev, '/infra/assets?state=retired&kind=vm')).toEqual(['lab-old'])
    expect(await names(dev, '/infra/assets?state=retired&kind=vm&environment=test')).toEqual([])
    expect(await names(qc, `/infra/map?projectId=${projectId}&state=retired`)).toEqual(['lab-host', 'lab-old'])
    expect((await req(outsider, 'GET', `/infra/map?projectId=${projectId}&state=retired`)).statusCode).toBe(404)
    expect((await req(dev, 'GET', '/infra/assets?state=gone')).statusCode).toBe(400)
    // Everything else keeps leaving them out.
    for (const who of [dev, admin]) expect(await names(who, '/infra/assets')).toEqual(['lab-live'])
    expect(await names(dev, `/infra/map?projectId=${projectId}`)).toEqual(['lab-live'])
    expect((await req(dev, 'GET', `/infra/assets?state=active`)).json()).toMatchObject([{ id: live.id, retiredAt: null }])
  })

  it('says when an asset was retired: the last time, and nothing once it is restored (1.122.1)', async () => {
    const vm = (await req(dev, 'POST', '/infra/assets', { kind: 'vm', name: 'twice', environment: 'prod', projects: [{ projectId, relation: 'owns' }] })).json() as InfraAsset
    const get = async () => (await req(dev, 'GET', `/infra/assets/${vm.id}`)).json() as InfraAsset
    await req(dev, 'POST', `/infra/assets/${vm.id}/retire`)
    await req(dev, 'POST', `/infra/assets/${vm.id}/restore`)
    expect((await get()).retiredAt).toBeNull()
    await req(dev, 'POST', `/infra/assets/${vm.id}/retire`)
    const lines = await (await testDb()).select().from(infraAudit).where(eq(infraAudit.assetId, vm.id))
    const last = lines.filter((l) => l.action === 'retired').map((l) => l.at.toISOString()).sort()
    expect(last).toHaveLength(2)
    expect((await get()).retiredAt).toBe(last[1])
    expect(((await req(dev, 'GET', '/infra/assets?state=retired')).json() as InfraAsset[])[0]!.retiredAt).toBe(last[1])
  })

  it('says who last confirmed the details and when the next check is due (1.122.1)', async () => {
    const vm = (await req(pm, 'POST', '/infra/assets', { kind: 'vm', name: 'checked', environment: 'prod', projects: [{ projectId, relation: 'owns' }] })).json() as InfraAssetDetail
    expect(vm.checkedByName).toBe((await req(pm, 'GET', '/me')).json().displayName)
    const db = await testDb()
    await db.update(infraAssets).set({ checkedAt: new Date(Date.now() - 40 * 86_400_000) }).where(eq(infraAssets.id, vm.id))
    expect((await req(dev, 'GET', `/infra/assets/${vm.id}`)).json()).toMatchObject({ due: false })
    // The project's own review period counts, on the page and in the list.
    await db.update(projects).set({ knowledgeReviewDays: 30 }).where(eq(projects.id, projectId))
    expect((await req(dev, 'GET', `/infra/assets/${vm.id}`)).json()).toMatchObject({ due: true })
    expect((await req(dev, 'GET', '/infra/assets')).json()).toMatchObject([{ due: true }])
    const r = await req(dev, 'POST', `/infra/assets/${vm.id}/confirm`)
    const after = r.json() as InfraAssetDetail
    expect(after).toMatchObject({ due: false, checkedByName: (await req(dev, 'GET', '/me')).json().displayName })
    expect(Date.parse(after.checkDueAt!) - Date.parse(after.checkedAt!)).toBe(30 * 86_400_000)
    // Someone who may not change it is refused, and nothing is recorded.
    expect((await req(qc, 'POST', `/infra/assets/${vm.id}/confirm`)).statusCode).toBe(403)
    // A collector keeps it current: never due. Retired: neither.
    await req(dev, 'POST', `/infra/assets/${vm.id}/retire`)
    expect((await req(dev, 'GET', `/infra/assets/${vm.id}`)).json()).toMatchObject({ due: false, checkDueAt: null })
    // Adopting a found asset is recorded the same way.
    const [found] = await db.insert(infraAssets).values({ kind: 'vm', name: 'found', environment: 'prod', sourceKind: 'proxmox', drift: 'unmanaged' }).returning()
    await db.insert(infraAssetProjects).values({ assetId: found!.id, projectId, relation: 'owns' })
    expect((await req(dev, 'GET', `/infra/assets/${found!.id}`)).json()).toMatchObject({ checkedAt: null, checkedByName: null, checkDueAt: null })
    expect((await req(dev, 'POST', `/infra/assets/${found!.id}/confirm`)).json()).toMatchObject({ drift: 'none', checkDueAt: null, checkedByName: after.checkedByName })
  })

  it('creates, maps, changes, links, graphs, confirms and retires assets with the right people', async () => {
    const host = await req(dev, 'POST', '/infra/assets', { kind: 'host', name: 'pve-02', environment: 'shared', projects: [{ projectId, relation: 'uses' }] })
    expect(host.statusCode, host.body).toBe(201)
    const vm = await req(dev, 'POST', '/infra/assets', { kind: 'vm', name: 'appt-test-01', environment: 'test', attributes: { ramGb: 8 }, projects: [{ projectId, relation: 'owns' }] })
    const hostId = (host.json() as InfraAsset).id
    const vmId = (vm.json() as InfraAsset).id
    expect((await req(qc, 'POST', '/infra/assets', { kind: 'vm', name: 'x', environment: 'test', projects: [{ projectId }] })).statusCode).toBe(403)
    const secret = await req(dev, 'POST', '/infra/assets', { kind: 'vm', name: 'y', environment: 'test', notes: 'password=hunter22', projects: [{ projectId }] })
    expect(secret.statusCode).toBe(422)
    expect(secret.json()).toMatchObject({ error: 'secret_value' })

    const link = await req(dev, 'POST', '/infra/links', { fromId: vmId, toId: hostId, kind: 'runs_on' })
    expect(link.statusCode, link.body).toBe(201)

    const map = (await req(qc, 'GET', `/infra/map?projectId=${projectId}`)).json() as { assets: InfraAsset[]; links: { fromId: string; toId: string; kind: string }[] }
    expect(map.assets.map((a) => a.name).sort()).toEqual(['appt-test-01', 'pve-02'])
    expect(map.links).toEqual([{ fromId: vmId, toId: hostId, kind: 'runs_on' }])
    expect((await req(outsider, 'GET', `/infra/map?projectId=${projectId}`)).statusCode).toBe(404)
    expect((await req(outsider, 'GET', `/infra/assets/${vmId}`)).statusCode).toBe(404)

    const patched = await req(pm, 'PATCH', `/infra/assets/${vmId}`, { attributes: { ramGb: 16 } })
    expect((patched.json() as InfraAsset).attributes).toEqual({ ramGb: 16 })
    expect((await req(qc, 'PATCH', `/infra/assets/${vmId}`, { notes: 'x' })).statusCode).toBe(403)

    const graph = (await req(qc, 'GET', `/infra/assets/${hostId}/graph?direction=dependents`)).json() as InfraGraph
    expect(graph.nodes.map((n) => n.name)).toEqual(['pve-02', 'appt-test-01'])
    expect(graph.affectedProjects.map((p) => p.name)).toEqual(['Lab report'])

    expect((await req(dev, 'POST', `/infra/assets/${vmId}/confirm`)).statusCode).toBe(200)
    const retired = (await req(dev, 'POST', `/infra/assets/${vmId}/retire`)).json() as InfraAssetDetail
    expect(retired.state).toBe('retired')
    expect(retired.history.map((h) => h.action)).toEqual(expect.arrayContaining(['created', 'retired']))
    expect(((await req(dev, 'GET', `/infra/assets?projectId=${projectId}`)).json() as InfraAsset[]).map((a) => a.name)).toEqual(['pve-02'])

    const summary = await req(qc, 'GET', `/projects/${projectId}/infra/summary`)
    expect(summary.json()).toMatchObject({ total: 1 })
  })

  it('imports a list and keeps sources to admins (a PM may ask for a collection)', async () => {
    const imp = await req(pm, 'POST', '/infra/import', { projectId, assets: [{ kind: 'database', name: 'appt-db', environment: 'test', attributes: { engine: 'postgres' } }] })
    expect(imp.json()).toEqual({ created: 1, updated: 0, links: 0, skipped: [] })

    expect((await req(pm, 'POST', '/infra/sources', { kind: 'code-host-env', label: 'envs' })).statusCode).toBe(403)
    expect((await req(pm, 'GET', '/infra/sources')).statusCode).toBe(403)
    const created = await req(admin, 'POST', '/infra/sources', { kind: 'code-host-env', label: 'envs', projectId })
    expect(created.statusCode, created.body).toBe(201)
    const src = created.json() as InfraSource
    expect(((await req(qc, 'GET', `/infra/sources?projectId=${projectId}`)).json() as InfraSource[]).map((s) => s.label)).toEqual(['envs'])
    expect((await req(outsider, 'GET', `/infra/sources?projectId=${projectId}`)).statusCode).toBe(404)
    expect((await req(pm, 'POST', `/infra/sources/${src.id}/collect`)).statusCode).toBe(200)
    expect((await req(outsider, 'POST', `/infra/sources/${src.id}/collect`)).statusCode).toBe(404)
    expect((await req(admin, 'DELETE', `/infra/sources/${src.id}`)).statusCode).toBe(204)
  })

  it('lets a PM switch the project to summary detail for the AI', async () => {
    const res = await req(pm, 'PATCH', `/projects/${projectId}`, { infraAiDetail: 'summary' })
    expect(res.statusCode, res.body).toBe(200)
    expect(((await req(qc, 'GET', `/projects/${projectId}`)).json() as { infraAiDetail: string }).infraAiDetail).toBe('summary')
  })
})
