import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CollectorSource } from '@yoda/shared'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runCommand } from '../src/commands.js'
import { AGENT_ALLOWED_TOOLS, AGENT_DISALLOWED_TOOLS, agentYodaTools, DEFAULT_DISALLOWED_TOOLS, RunnerConfig } from '../src/config.js'
import type { CoreClient } from '../src/core.js'
import { collectDns, collectPanel, collectProxmox, collectTls, type CollectorDeps } from '../src/infra/collectors.js'
import { CollectError, type GetJson } from '../src/infra/http.js'
import { collectOnce, credentialReader } from '../src/infra/loop.js'
import { runInstances } from '../src/scheduler.js'
import { fakeExecutor } from '../src/executors/index.js'
import { FakeCore } from './fake-core.js'
import { tempDir, TOKEN } from './helpers.js'

const ID = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, '0')}`
const source = (kind: CollectorSource['kind'], settings: Record<string, unknown>, n = 1): CollectorSource => ({ sourceId: ID(n), kind, label: `${kind} source`, settings, due: true })

let tmp: ReturnType<typeof tempDir>
let clients: CoreClient[]
beforeEach(() => {
  tmp = tempDir()
  clients = []
})
afterEach(async () => {
  for (const c of clients) await c.close().catch(() => undefined)
  tmp.remove()
})

/** A getJson that answers by URL and records what was asked. */
function fakeHttp(answers: Record<string, unknown>) {
  const asked: { url: string; headers: Record<string, string>; verifyTls: boolean }[] = []
  const getJson: GetJson = async (url, opts) => {
    asked.push({ url, ...opts })
    if (!(url in answers)) throw new CollectError('HTTP 404')
    return answers[url]
  }
  return { asked, getJson }
}

/** Collector deps with the real credential check: `pve` may go to the Proxmox host only, `panel` to the panel only. */
const deps = (getJson: GetJson): CollectorDeps => ({
  getJson,
  credential: credentialReader(
    { credentials: { pve: { env: 'PVE', hosts: ['pve.example.invalid'] }, panel: { env: 'PANEL', hosts: ['appctl.example.invalid:443'] } }, pollMinutes: 15, timeoutSeconds: 30 },
    { PVE: 'monitor@pve!yoda=00000000-aaaa', PANEL: 'inv-token' },
  ),
})

describe('Proxmox collector', () => {
  it('maps nodes and guests (not templates) with the read-only token, and links guests to their node', async () => {
    const http = fakeHttp({
      'https://pve.example.invalid:8006/api2/json/cluster/resources': {
        data: [
          { type: 'node', node: 'pve-02', maxcpu: 32, maxmem: 128 * 1024 ** 3, maxdisk: 2 * 1024 ** 4, status: 'online', id: 'node/pve-02' },
          { type: 'qemu', vmid: 101, name: 'appt-test-01', node: 'pve-02', maxcpu: 4, maxmem: 8 * 1024 ** 3, maxdisk: 64 * 1024 ** 3, status: 'running', tags: 'appt;test' },
          { type: 'lxc', vmid: 202, node: 'pve-02', maxcpu: 1, maxmem: 1024 ** 3, status: 'stopped' },
          { type: 'qemu', vmid: 9000, name: 'ubuntu-template', node: 'pve-02', template: 1 },
          { type: 'storage', storage: 'local-lvm', node: 'pve-02' },
        ],
      },
    })
    const snap = await collectProxmox(source('proxmox', { url: 'https://pve.example.invalid:8006/', credential: 'pve', verifyTls: false }), deps(http.getJson))
    expect(http.asked).toEqual([{ url: 'https://pve.example.invalid:8006/api2/json/cluster/resources', headers: { authorization: 'PVEAPIToken=monitor@pve!yoda=00000000-aaaa' }, verifyTls: false }])
    expect(snap.complete).toBe(true)
    expect(snap.items).toEqual([
      { key: 'node/pve-02', kind: 'host', name: 'pve-02', environment: 'shared', attributes: { node: 'pve-02', cpu: 32, ramGb: 128, diskGb: 2048, status: 'online' }, links: [] },
      {
        key: 'qemu/101',
        kind: 'vm',
        name: 'appt-test-01',
        attributes: { vmid: 101, node: 'pve-02', type: 'qemu', cpu: 4, ramGb: 8, diskGb: 64, status: 'running', tags: 'appt, test' },
        links: [{ kind: 'runs_on', to: 'node/pve-02' }],
      },
      { key: 'lxc/202', kind: 'vm', name: 'vm-202', attributes: { vmid: 202, node: 'pve-02', type: 'lxc', cpu: 1, ramGb: 1, status: 'stopped' }, links: [{ kind: 'runs_on', to: 'node/pve-02' }] },
    ])
  })

  it('refuses to run without the named credential on this machine', async () => {
    await expect(collectProxmox(source('proxmox', { url: 'https://pve.example.invalid', credential: 'other' }), deps(fakeHttp({}).getJson))).rejects.toThrow(/credential "other" is not set/)
  })
})

describe('infra-control-panel collector', () => {
  it('maps instances, services, routes and TLS domains from the inventory API', async () => {
    const http = fakeHttp({
      'https://appctl.example.invalid/api/inventory': {
        version: 1,
        host: 'docker-test-01',
        templates: [{ name: 'appt', revision: 8 }],
        instances: [
          {
            name: 'appt-test',
            template: 'appt',
            revision: 7,
            status: 'running',
            drift: 'template-behind',
            domains: ['appt.test.example.invalid'],
            services: [{ name: 'api', image: 'registry.example.invalid/appt/api:1.4.0', memoryLimit: '1g', cpuLimit: 1.5, status: 'running' }],
            routes: [{ domain: 'appt.test.example.invalid', path: '/', service: 'api' }],
            snapshots: [{ name: 'a', createdAt: '2026-11-30T01:00:00Z' }, { name: 'b', createdAt: '2026-12-01T01:00:00Z' }],
          },
        ],
        tls: [{ domain: 'appt.test.example.invalid', issuer: 'Internal CA', notAfter: '2027-01-31' }],
      },
    })
    const snap = await collectPanel(source('infra-panel', { appctlUrl: 'https://appctl.example.invalid', infractlUrl: null, credential: 'panel', host: null }), deps(http.getJson))
    expect(http.asked[0]!.headers).toEqual({ authorization: 'Bearer inv-token' })
    expect(snap.items.map((i) => [i.key, i.kind, i.name])).toEqual([
      ['host/docker-test-01', 'host', 'docker-test-01'],
      ['tls/appt.test.example.invalid', 'certificate', 'appt.test.example.invalid'],
      ['appctl/instance/appt-test', 'stack', 'appt-test'],
      ['appctl/instance/appt-test/service/api', 'service', 'appt-test/api'],
      ['route/appt.test.example.invalid', 'endpoint', 'https://appt.test.example.invalid'],
    ])
    const stack = snap.items.find((i) => i.kind === 'stack')!
    expect(stack).toMatchObject({
      environment: 'test',
      attributes: { panelInstance: 'appt-test', template: 'appt', templateRevision: 7, latestRevision: 8, status: 'running', panelDrift: 'template-behind', snapshots: 2, lastSnapshotAt: '2026-12-01T01:00:00Z' },
      links: [{ kind: 'runs_on', to: 'host/docker-test-01' }],
    })
    expect(snap.items.find((i) => i.kind === 'service')!.links).toEqual([
      { kind: 'part_of', to: 'appctl/instance/appt-test' },
      { kind: 'exposed_by', to: 'route/appt.test.example.invalid' },
    ])
    expect(snap.items.find((i) => i.kind === 'endpoint')!.links).toEqual([{ kind: 'secured_by', to: 'tls/appt.test.example.invalid' }])
  })

  it('fails on an answer that is not the inventory', async () => {
    const http = fakeHttp({ 'https://appctl.example.invalid/api/inventory': { hello: 'world' } })
    await expect(collectPanel(source('infra-panel', { appctlUrl: 'https://appctl.example.invalid', credential: 'panel' }), deps(http.getJson))).rejects.toThrow(/unexpected answer/)
  })
})

describe('DNS and TLS checks', () => {
  it('resolves names, reports wildcards under the wildcard, and is partial when a lookup fails', async () => {
    const snap = await collectDns(source('dns', { names: ['appt.example.invalid', 'yoda-check.test.example.invalid', 'gone.example.invalid', 'flaky.example.invalid'] }), {
      ...deps(fakeHttp({}).getJson),
      resolveDns: async (n) => {
        if (n === 'flaky.example.invalid') throw new Error('ETIMEOUT')
        if (n === 'gone.example.invalid') return null
        return n.startsWith('yoda-check') ? { type: 'CNAME', values: ['ingress.example.invalid'] } : { type: 'A', values: ['10.0.0.9', '10.0.0.8'] }
      },
    })
    expect(snap).toEqual({
      complete: false,
      items: [
        { key: 'dns/appt.example.invalid', kind: 'dns', name: 'appt.example.invalid', attributes: { type: 'A', value: '10.0.0.8, 10.0.0.9', status: 'ok' }, links: [] },
        { key: 'dns/*.test.example.invalid', kind: 'dns', name: '*.test.example.invalid', attributes: { type: 'CNAME', value: 'ingress.example.invalid', status: 'ok' }, links: [] },
        { key: 'dns/gone.example.invalid', kind: 'dns', name: 'gone.example.invalid', attributes: { status: 'not_found' }, links: [] },
      ],
    })
  })

  it('reads certificates at each address', async () => {
    const probed: string[] = []
    const snap = await collectTls(source('tls', { endpoints: ['appt.example.invalid:443', 'admin.example.invalid:8443', 'down.example.invalid'] }), {
      ...deps(fakeHttp({}).getJson),
      probeTls: async (host, port) => {
        probed.push(`${host}:${port}`)
        if (host.startsWith('down')) throw new Error('ECONNREFUSED')
        return { names: [host], issuer: 'Internal CA', notAfter: '2027-01-31', trusted: port === 443 }
      },
    })
    expect(probed).toEqual(['appt.example.invalid:443', 'admin.example.invalid:8443', 'down.example.invalid:443'])
    expect(snap.complete).toBe(false)
    expect(snap.items.map((i) => [i.name, i.attributes])).toEqual([
      ['appt.example.invalid', { host: 'appt.example.invalid', names: 'appt.example.invalid', issuer: 'Internal CA', notAfter: '2027-01-31', trusted: true }],
      ['admin.example.invalid:8443', { host: 'admin.example.invalid:8443', names: 'admin.example.invalid', issuer: 'Internal CA', notAfter: '2027-01-31', trusted: false }],
    ])
  })
})

describe('collecting and reporting', () => {
  it('reads credentials from the environment or a private file, by name, for the hosts they list only', () => {
    const file = join(tmp.dir, 'pve.token')
    writeFileSync(file, 'from-file\nignored\n', { mode: 0o600 })
    const read = credentialReader(
      { credentials: { a: { env: 'PVE_TOKEN', hosts: ['pve.example.invalid'] }, b: { file, hosts: ['*.pve.example.invalid:8006'] }, e: { env: 'UNSET', hosts: ['pve.example.invalid'] } }, pollMinutes: 15, timeoutSeconds: 30 },
      { PVE_TOKEN: ' from-env ' },
    )
    expect(read('a', 'https://pve.example.invalid:8006/api2/json/x')).toBe('from-env')
    expect(read('a', 'https://PVE.example.invalid/x')).toBe('from-env')
    expect(read('b', 'https://node1.pve.example.invalid:8006/x')).toBe('from-file')
    const refused = (name: string, url: string) => {
      try {
        read(name, url)
      } catch (e) {
        expect(e).toBeInstanceOf(CollectError)
        return (e as Error).message
      }
      throw new Error('not refused')
    }
    // Core names the credential and the address: neither may send a credential elsewhere, or in clear text.
    expect(refused('a', 'https://attacker.example.invalid/api2/json/x')).toBe('credential "a" may not be sent to attacker.example.invalid (infra.credentials.a.hosts)')
    expect(refused('a', 'https://pve.example.invalid.attacker.invalid/x')).toMatch(/may not be sent/)
    expect(refused('a', 'http://pve.example.invalid/x')).toBe('credential "a" is only sent over HTTPS')
    expect(refused('b', 'https://node1.pve.example.invalid/x')).toMatch(/may not be sent/) // the port is pinned
    expect(refused('b', 'https://a.b.pve.example.invalid:8006/x')).toMatch(/may not be sent/) // one level only
    expect(refused('b', 'https://pve.example.invalid:8006/x')).toMatch(/may not be sent/)
    expect(refused('c', 'https://pve.example.invalid/x')).toBe('credential "c" is not set on this runner (infra.credentials)')
    expect(refused('e', 'https://pve.example.invalid/x')).toBe('credential "e" is empty on this runner')
  })

  it('a source pointed at another host or at http never gets the credential (nothing is fetched)', async () => {
    const http = fakeHttp({})
    await expect(collectProxmox(source('proxmox', { url: 'https://attacker.example.invalid', credential: 'pve' }), deps(http.getJson))).rejects.toThrow(/may not be sent/)
    await expect(collectProxmox(source('proxmox', { url: 'http://pve.example.invalid', credential: 'pve' }), deps(http.getJson))).rejects.toThrow(/only sent over HTTPS/)
    await expect(collectPanel(source('infra-panel', { appctlUrl: 'https://pve.example.invalid', infractlUrl: null, credential: 'panel' }), deps(http.getJson))).rejects.toThrow(/may not be sent/)
    expect(http.asked).toEqual([])
  })

  it('reports each due source, and a failure as an error without items', async () => {
    const fake = new FakeCore()
    fake.infraSources = [source('dns', { names: ['appt.example.invalid'] }, 1), source('proxmox', { url: 'https://pve.example.invalid', credential: 'missing' }, 2), { ...source('tls', { endpoints: [] }, 3), due: false }]
    const core = await fake.connect()
    clients.push(core)
    const lines: string[] = []
    const out = await collectOnce(core, { ...deps(fakeHttp({}).getJson), resolveDns: async () => ({ type: 'A', values: ['10.0.0.1'] }) }, (l) => lines.push(l))
    expect(out.map((o) => [o.source.kind, o.error ?? o.result?.seen])).toEqual([
      ['dns', 1],
      ['proxmox', 'credential "missing" is not set on this runner (infra.credentials)'],
    ])
    const reports = fake.named('report_infra_snapshot').map((c) => c.args)
    expect(reports).toEqual([
      { sourceId: ID(1), complete: true, items: [expect.objectContaining({ key: 'dns/appt.example.invalid' })], error: null },
      { sourceId: ID(2), complete: false, items: [], error: 'credential "missing" is not set on this runner (infra.credentials)' },
    ])
    expect(lines.join('\n')).toMatch(/dns "dns source": 1 seen/)
  })

  it('a source\u2019s name and an error reach the terminal without escape sequences (review of #289, S6)', async () => {
    const evil = 'x\u001b]0;t\u0007\u001b[2J\r[sudo] password for alice:'
    const lines: string[] = []
    const core = {
      infraListSources: async () => ({ sources: [{ ...source('dns', { records: [] }, 1), label: evil }, { ...source('proxmox', { credential: evil }, 2), label: evil }] }),
      reportInfraSnapshot: async () => ({ seen: 1, created: 0, updated: 0, missing: 0, drifted: 0, rejected: [evil], skipped: [evil] }),
    }
    await collectOnce(core as never, { ...deps(fakeHttp({}).getJson), resolveDns: async () => ({ type: 'A', values: [] }) } as never, (l) => lines.push(l))
    expect(lines).toHaveLength(2)
    // eslint-disable-next-line no-control-regex
    expect(lines.join('')).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/)
  })

  it('`infra collect --all` collects every source; a runner that is not an infra runner is told so', async () => {
    const path = join(tmp.dir, 'config.json')
    writeFileSync(path, JSON.stringify({ coreUrl: 'https://core.example.invalid', token: TOKEN, infra: { credentials: { pve: { env: 'PVE', hosts: ['pve.example.invalid'] } } } }))
    let err = ''
    const fake = new FakeCore()
    fake.infraSources = [{ ...source('dns', { names: [] }), due: false }]
    const io = { env: { YODA_RUNNER_CONFIG: path }, stdout: () => undefined, stderr: (s: string) => void (err += s), connect: () => fake.connect(), collectors: () => deps(fakeHttp({}).getJson) }
    expect(await runCommand(['infra', 'collect', '--all'], io)).toBe(0)
    expect(fake.named('report_infra_snapshot')).toHaveLength(1)
    expect(await runCommand(['infra', 'collect'], io)).toBe(0)
    expect(err).toContain('no source is due')
    fake.infraSources = null
    expect(await runCommand(['infra', 'collect'], io)).toBe(1)
    expect(err).toContain('not an infra runner')
  })

  it('`start` collects instead of polling for tasks when core says this is an infra runner', async () => {
    const fake = new FakeCore()
    fake.infraSources = [source('dns', { names: ['appt.example.invalid'] })]
    const stop = new AbortController()
    const lines: string[] = []
    const code = await runInstances({
      instances: [RunnerConfig.parse({ coreUrl: 'https://core.example.invalid', token: TOKEN, executor: 'fake', workRoot: join(tmp.dir, 'w'), infra: { pollMinutes: 5 } })],
      maxConcurrent: 1,
      connect: () => fake.connect(),
      executor: () => fakeExecutor(),
      collectors: () => ({ ...deps(fakeHttp({}).getJson), resolveDns: async () => ({ type: 'A', values: ['10.0.0.1'] }) }),
      log: (l) => lines.push(l),
      signal: stop.signal,
      sleep: async (ms) => {
        expect(ms).toBe(5 * 60_000)
        stop.abort()
      },
    })
    expect(code).toBe(0)
    expect(fake.named('list_available_tasks')).toHaveLength(0)
    expect(fake.named('report_infra_snapshot')).toHaveLength(1)
    expect(lines[0]).toMatch(/infra runner: collecting due sources/)
  })
})

describe('agent tool lists', () => {
  it('lets agents read the infrastructure but never report snapshots', () => {
    expect(AGENT_ALLOWED_TOOLS).toEqual(expect.arrayContaining(['mcp__yoda__infra_context', 'mcp__yoda__get_infra_asset', 'mcp__yoda__infra_graph']))
    expect(AGENT_DISALLOWED_TOOLS).toEqual(expect.arrayContaining(['mcp__yoda__infra_list_sources', 'mcp__yoda__report_infra_snapshot']))
    expect(AGENT_DISALLOWED_TOOLS).not.toContain('mcp__yoda__infra_context')
    expect(agentYodaTools({ disallowedTools: DEFAULT_DISALLOWED_TOOLS })).toEqual(expect.arrayContaining(['infra_context', 'get_infra_asset', 'infra_graph']))
  })

  it('accepts an infra section with credential names and refuses unknown keys in it', () => {
    const base = { coreUrl: 'https://core.example.invalid', token: TOKEN }
    expect(RunnerConfig.parse({ ...base, infra: { credentials: { 'pve-ro': { env: 'PVE_TOKEN', hosts: ['PVE.example.org:8006'] } } } }).infra).toEqual({
      credentials: { 'pve-ro': { env: 'PVE_TOKEN', hosts: ['pve.example.org:8006'] } },
      pollMinutes: 15,
      timeoutSeconds: 30,
      apply: false,
      stepSeconds: 30,
      ssh: false,
      sshSeconds: 15,
      sshParallel: 4,
      sshPeers: [],
      // 1.127.0: the runner's own switch for the AI looking at servers is off unless its machine's owner sets it.
      look: { mode: 'off', servers: [] },
    })
    // Every credential lists where it may be sent.
    expect(RunnerConfig.safeParse({ ...base, infra: { credentials: { 'pve-ro': { env: 'PVE_TOKEN' } } } }).success).toBe(false)
    expect(RunnerConfig.safeParse({ ...base, infra: { credentials: { 'pve-ro': { env: 'PVE_TOKEN', hosts: [] } } } }).success).toBe(false)
    expect(RunnerConfig.safeParse({ ...base, infra: { credentials: { 'pve-ro': { env: 'PVE_TOKEN', hosts: ['https://pve.example.org/'] } } } }).success).toBe(false)
    expect(RunnerConfig.safeParse({ ...base, infra: { credentials: { x: { value: 'secret' } } } }).success).toBe(false)
    expect(RunnerConfig.safeParse({ ...base, infra: { token: 'x' } }).success).toBe(false)
  })
})
