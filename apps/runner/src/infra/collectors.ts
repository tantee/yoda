import { promises as dnsPromises } from 'node:dns'
import { connect as tlsConnect } from 'node:tls'
import type { CollectorSource, SnapshotItem } from '@yoda/shared'
import { CollectError, type GetJson } from './http.js'

/**
 * Collectors (infra assets §5.4): plain code, no AI model. Each reads one source and returns only the listed facts
 * (names, sizes, versions, states, addresses, expiry dates). Never environment variables, file contents, command
 * output or credentials; core drops anything that still looks like a secret.
 */

export type Snapshot = { items: SnapshotItem[]; complete: boolean }

/** A TLS check: what the address serves. */
export type TlsInfo = { names: string[]; issuer: string | null; notAfter: string | null; trusted: boolean }

export type CollectorDeps = {
  getJson: GetJson
  /**
   * The value of a named credential on this machine (`infra.credentials`) for sending to `url`; throws a
   * CollectError when it is not set, the address is not HTTPS or its host is not one the credential lists.
   */
  credential: (name: string, url: string) => string
  resolveDns?: (name: string) => Promise<{ type: string; values: string[] } | null>
  probeTls?: (host: string, port: number) => Promise<TlsInfo>
}

type Attrs = SnapshotItem['attributes']
const GB = 1024 ** 3
const gb = (bytes: unknown) => (typeof bytes === 'number' && bytes > 0 ? Math.round((bytes / GB) * 10) / 10 : undefined)
const str = (v: unknown, max = 200) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined)
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

/** Only the facts that have a value. */
function attrs(o: Record<string, string | number | boolean | undefined>): Attrs {
  const out: Attrs = {}
  for (const [k, v] of Object.entries(o)) if (v !== undefined && v !== '') out[k] = v
  return out
}

function needCredential(deps: CollectorDeps, name: unknown, url: string): string {
  if (typeof name !== 'string' || !name) throw new CollectError('no credential named in the source settings')
  return deps.credential(name, url)
}

const asList = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : [])

// ---------------------------------------------------------------------------------------------------------------
// Proxmox VE: GET /api2/json/cluster/resources with an API token holding PVEAuditor (read only)
// ---------------------------------------------------------------------------------------------------------------

export async function collectProxmox(source: CollectorSource, deps: CollectorDeps): Promise<Snapshot> {
  const { url, credential, verifyTls } = source.settings as { url: string; credential: string; verifyTls?: boolean }
  const address = `${url.replace(/\/+$/, '')}/api2/json/cluster/resources`
  const token = needCredential(deps, credential, address)
  const body = (await deps.getJson(address, {
    headers: { authorization: `PVEAPIToken=${token}` },
    verifyTls: verifyTls !== false,
  })) as { data?: unknown }
  const rows = asList(body?.data)
  const items: SnapshotItem[] = []
  for (const r of rows) {
    if (r.type === 'node' && str(r.node)) {
      items.push({
        key: `node/${r.node}`,
        kind: 'host',
        name: str(r.node)!,
        environment: 'shared',
        attributes: attrs({ node: str(r.node), cpu: num(r.maxcpu), ramGb: gb(r.maxmem), diskGb: gb(r.maxdisk), status: str(r.status) }),
        links: [],
      })
    }
  }
  const nodes = new Set(items.map((i) => i.key))
  for (const r of rows) {
    if ((r.type !== 'qemu' && r.type !== 'lxc') || r.template === 1 || num(r.vmid) === undefined) continue
    const node = str(r.node)
    items.push({
      key: `${r.type}/${r.vmid}`,
      kind: 'vm',
      name: str(r.name) ?? `vm-${r.vmid}`,
      attributes: attrs({
        vmid: num(r.vmid),
        node,
        type: r.type as string,
        cpu: num(r.maxcpu),
        ramGb: gb(r.maxmem),
        diskGb: gb(r.maxdisk),
        status: str(r.status),
        tags: str(r.tags)?.replace(/;/g, ', '),
      }),
      links: node && nodes.has(`node/${node}`) ? [{ kind: 'runs_on', to: `node/${node}` }] : [],
    })
  }
  if (!items.length && !Array.isArray(body?.data)) throw new CollectError('unexpected answer from Proxmox')
  return { items, complete: true }
}

// ---------------------------------------------------------------------------------------------------------------
// infra-control-panel: GET /api/inventory with the read-only inventory token (docs/design/infra-control-panel-inventory-api.md)
// ---------------------------------------------------------------------------------------------------------------

export async function collectPanel(source: CollectorSource, deps: CollectorDeps): Promise<Snapshot> {
  const s = source.settings as { appctlUrl?: string | null; infractlUrl?: string | null; credential: string; host?: string | null }
  const bases = [
    ['appctl', s.appctlUrl],
    ['infractl', s.infractlUrl],
  ].filter((b): b is [string, string] => typeof b[1] === 'string' && !!b[1])
  if (!bases.length) throw new CollectError('no panel address in the source settings')
  const items: SnapshotItem[] = []
  const keys = new Set<string>()
  const add = (i: SnapshotItem) => {
    if (keys.has(i.key)) return
    keys.add(i.key)
    items.push(i)
  }
  for (const [label, base] of bases) {
    const address = `${base.replace(/\/+$/, '')}/api/inventory`
    const token = needCredential(deps, s.credential, address)
    const inv = (await deps.getJson(address, { headers: { authorization: `Bearer ${token}` }, verifyTls: true })) as Record<string, unknown>
    if (!inv || typeof inv !== 'object' || !Array.isArray(inv.instances)) throw new CollectError(`unexpected answer from the panel (${label})`)
    const hostName = str(s.host) ?? str(inv.host)
    const hostKey = hostName ? `host/${hostName.toLowerCase()}` : null
    if (hostName && hostKey) add({ key: hostKey, kind: 'host', name: hostName, environment: 'shared', attributes: {}, links: [] })
    const latest = new Map(asList(inv.templates).map((t) => [str(t.name), num(t.revision)]))
    for (const t of asList(inv.tls)) {
      const domain = str(t.domain, 253)
      if (!domain) continue
      add({
        key: `tls/${domain.toLowerCase()}`,
        kind: 'certificate',
        name: domain,
        attributes: attrs({ names: domain, host: domain, issuer: str(t.issuer), notAfter: str(t.notAfter, 40) }),
        links: [],
      })
    }
    for (const inst of asList(inv.instances)) {
      const name = str(inst.name)
      if (!name) continue
      const key = `${label}/instance/${name}`
      const env = inst.environment === 'preview' || inst.environment === 'dev' || inst.environment === 'prod' ? inst.environment : 'test'
      const domains = (Array.isArray(inst.domains) ? inst.domains : []).map((d) => str(d, 253)).filter((d): d is string => !!d)
      const snapshots = asList(inst.snapshots)
      const lastSnapshot = snapshots.map((x) => str(x.createdAt, 40)).filter((x): x is string => !!x).sort().at(-1)
      const template = str(inst.template)
      add({
        key,
        kind: 'stack',
        name,
        environment: env,
        attributes: attrs({
          panelInstance: name,
          template,
          templateRevision: num(inst.revision),
          latestRevision: template ? latest.get(template) : undefined,
          status: str(inst.status),
          panelDrift: str(inst.drift),
          domain: domains.join(', ').slice(0, 500) || undefined,
          snapshots: snapshots.length || undefined,
          lastSnapshotAt: lastSnapshot,
        }),
        links: hostKey ? [{ kind: 'runs_on', to: hostKey }] : [],
      })
      for (const svc of asList(inst.services)) {
        const svcName = str(svc.name)
        if (!svcName) continue
        add({
          key: `${key}/service/${svcName}`,
          kind: 'service',
          name: `${name}/${svcName}`,
          environment: env,
          attributes: attrs({ image: str(svc.image, 300), memoryLimit: str(svc.memoryLimit, 40), cpuLimit: str(String(svc.cpuLimit ?? ''), 40), status: str(svc.status) }),
          links: [{ kind: 'part_of', to: key }],
        })
      }
      for (const r of asList(inst.routes)) {
        const domain = str(r.domain, 253)
        if (!domain) continue
        const path = str(r.path) ?? '/'
        const routeKey = `route/${domain.toLowerCase()}${path === '/' ? '' : path}`
        const tlsKey = `tls/${domain.toLowerCase()}`
        add({
          key: routeKey,
          kind: 'endpoint',
          name: `https://${domain}${path === '/' ? '' : path}`,
          environment: env,
          attributes: attrs({ url: `https://${domain}${path === '/' ? '' : path}`, host: domain }),
          links: keys.has(tlsKey) ? [{ kind: 'secured_by', to: tlsKey }] : [],
        })
        const svcKey = str(r.service) ? `${key}/service/${r.service}` : key
        const owner = items.find((i) => i.key === svcKey)
        if (owner && owner.links.length < 50) owner.links.push({ kind: 'exposed_by', to: routeKey })
      }
    }
  }
  return { items, complete: true }
}

// ---------------------------------------------------------------------------------------------------------------
// DNS and TLS checks
// ---------------------------------------------------------------------------------------------------------------

/** A CNAME, else the A and AAAA records; null when the name does not exist. */
export async function resolveName(name: string): Promise<{ type: string; values: string[] } | null> {
  const r = new dnsPromises.Resolver({ timeout: 5000, tries: 2 })
  const missing = (e: unknown) => ['ENOTFOUND', 'ENODATA', 'NXDOMAIN'].includes((e as { code?: string }).code ?? '')
  try {
    const cname = await r.resolveCname(name)
    if (cname.length) return { type: 'CNAME', values: cname }
  } catch (e) {
    if (!missing(e)) throw e
  }
  const [v4, v6] = await Promise.all([r.resolve4(name).catch((e) => (missing(e) ? [] : Promise.reject(e))), r.resolve6(name).catch((e) => (missing(e) ? [] : Promise.reject(e)))])
  if (v4.length) return { type: 'A', values: v4 }
  if (v6.length) return { type: 'AAAA', values: v6 }
  return null
}

export async function collectDns(source: CollectorSource, deps: CollectorDeps): Promise<Snapshot> {
  const names = (source.settings.names as string[] | undefined) ?? []
  const resolve = deps.resolveDns ?? resolveName
  const items: SnapshotItem[] = []
  let complete = true
  for (const raw of names) {
    const lookup = raw.toLowerCase()
    // Core turns a wildcard into a sample name; the record is reported under the wildcard it stands for.
    const name = lookup.startsWith('yoda-check.') ? `*.${lookup.slice('yoda-check.'.length)}` : lookup
    try {
      const r = await resolve(lookup)
      items.push({
        key: `dns/${name}`,
        kind: 'dns',
        name,
        attributes: r ? { type: r.type, value: [...r.values].sort().join(', ').slice(0, 500), status: 'ok' } : { status: 'not_found' },
        links: [],
      })
    } catch {
      complete = false
    }
  }
  return { items, complete }
}

/** Opens a TLS connection and reads the certificate (not trusting it: an expired or self-signed one is still read). */
export function probeTls(host: string, port: number, timeoutMs = 10_000): Promise<TlsInfo> {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect({ host, port, servername: /^[\d.]+$|:/.test(host) ? undefined : host, rejectUnauthorized: false, timeout: timeoutMs }, () => {
      const cert = socket.getPeerCertificate()
      const trusted = socket.authorized
      socket.end()
      if (!cert || !Object.keys(cert).length) return reject(new CollectError('no certificate'))
      const names = (cert.subjectaltname ?? '')
        .split(',')
        .map((x) => x.trim())
        .filter((x) => x.startsWith('DNS:'))
        .map((x) => x.slice(4))
      const issuer = cert.issuer ? (cert.issuer.O ?? cert.issuer.CN ?? null) : null
      const notAfter = cert.valid_to ? new Date(cert.valid_to) : null
      resolve({
        names: names.length ? names : cert.subject?.CN ? [String(cert.subject.CN)] : [],
        issuer: Array.isArray(issuer) ? issuer.join(' ') : issuer,
        notAfter: notAfter && !Number.isNaN(notAfter.getTime()) ? notAfter.toISOString().slice(0, 10) : null,
        trusted,
      })
    })
    socket.on('timeout', () => socket.destroy(new CollectError('timed out')))
    socket.on('error', reject)
  })
}

export async function collectTls(source: CollectorSource, deps: CollectorDeps): Promise<Snapshot> {
  const endpoints = (source.settings.endpoints as string[] | undefined) ?? []
  const probe = deps.probeTls ?? probeTls
  const items: SnapshotItem[] = []
  let complete = true
  for (const ep of endpoints) {
    const m = /^(.+?)(?::(\d{1,5}))?$/.exec(ep.trim().toLowerCase())
    if (!m) continue
    const host = m[1]!
    const port = Number(m[2] ?? 443)
    const label = port === 443 ? host : `${host}:${port}`
    try {
      const info = await probe(host, port)
      items.push({
        key: `tls/${label}`,
        kind: 'certificate',
        name: label,
        attributes: attrs({ host: label, names: info.names.join(', ').slice(0, 500), issuer: info.issuer?.slice(0, 200) ?? undefined, notAfter: info.notAfter ?? undefined, trusted: info.trusted }),
        links: [],
      })
    } catch {
      complete = false
    }
  }
  return { items, complete }
}

export const COLLECTORS: Record<CollectorSource['kind'], (s: CollectorSource, d: CollectorDeps) => Promise<Snapshot>> = {
  proxmox: collectProxmox,
  'infra-panel': collectPanel,
  dns: collectDns,
  tls: collectTls,
}
