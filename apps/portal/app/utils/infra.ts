import { AssetKind, CERT_WARN_DAYS, type AssetEnvironment, type InfraAsset, type InfraImport } from '@yoda/shared'

/** Environments in the order the Infrastructure tab shows them (production first). */
export const ENV_ORDER: readonly AssetEnvironment[] = ['prod', 'test', 'preview', 'dev', 'shared']

/** Kinds from the machine down to what runs on it (the tree's order). */
export const KIND_ORDER: readonly AssetKind[] = ['host', 'vm', 'stack', 'service', 'database', 'storage', 'endpoint', 'dns', 'certificate', 'environment', 'external']

export const KIND_ICONS: Record<AssetKind, string> = {
  host: 'mdi-server',
  vm: 'mdi-monitor-dashboard',
  stack: 'mdi-layers-outline',
  service: 'mdi-cube-outline',
  database: 'mdi-database-outline',
  storage: 'mdi-harddisk',
  dns: 'mdi-dns-outline',
  certificate: 'mdi-certificate-outline',
  endpoint: 'mdi-web',
  environment: 'mdi-earth',
  external: 'mdi-domain',
}

/** A status chip (`StatusChip kind="infra"`): its value, and the day count for a certificate about to expire. */
export type AssetChip = { value: 'retired' | 'drifted' | 'missing' | 'unmanaged' | 'due' | 'certExpired' | 'certUrgent' | 'certSoon' | 'patientData' | 'noAi'; days?: number }

const DAY = 86_400_000

/** Days until a certificate's `notAfter` (negative: expired), or null. */
export function certDays(a: Pick<InfraAsset, 'kind' | 'attributes'>, now = Date.now()): number | null {
  if (a.kind !== 'certificate') return null
  const v = a.attributes.notAfter
  if (typeof v !== 'string' || !v) return null
  const t = new Date(v).getTime()
  return Number.isNaN(t) ? null : Math.floor((t - now) / DAY)
}

/** The chips an asset shows (§10): drift, due, certificate expiry, patient data, no AI. */
export function assetChips(a: Pick<InfraAsset, 'kind' | 'attributes' | 'drift' | 'due' | 'holdsPatientData' | 'noAi' | 'state'>, now = Date.now()): AssetChip[] {
  const out: AssetChip[] = []
  if (a.state === 'retired') out.push({ value: 'retired' })
  if (a.drift !== 'none') out.push({ value: a.drift })
  if (a.due) out.push({ value: 'due' })
  const days = certDays(a, now)
  if (days !== null && days < 0) out.push({ value: 'certExpired' })
  else if (days !== null && days <= Math.max(...CERT_WARN_DAYS)) out.push({ value: days <= Math.min(...CERT_WARN_DAYS) ? 'certUrgent' : 'certSoon', days })
  if (a.holdsPatientData) out.push({ value: 'patientData' })
  if (a.noAi) out.push({ value: 'noAi' })
  return out
}

export type TreeNode = { asset: InfraAsset; depth: number }

/**
 * Assets of one environment as a tree (เครื่อง → ชุดบริการ → บริการ): each asset under the one it runs on or is part
 * of (`parentOf`), roots in kind order, children by name. An asset whose parent is elsewhere is a root here.
 */
export function assetTree(assets: InfraAsset[], parentOf: Map<string, string>): TreeNode[] {
  const ids = new Set(assets.map((a) => a.id))
  const children = new Map<string, InfraAsset[]>()
  const roots: InfraAsset[] = []
  for (const a of assets) {
    const p = parentOf.get(a.id)
    if (p && ids.has(p) && p !== a.id) children.set(p, [...(children.get(p) ?? []), a])
    else roots.push(a)
  }
  const order = (x: InfraAsset, y: InfraAsset) => KIND_ORDER.indexOf(x.kind) - KIND_ORDER.indexOf(y.kind) || x.name.localeCompare(y.name)
  const out: TreeNode[] = []
  const seen = new Set<string>()
  const walk = (a: InfraAsset, depth: number) => {
    if (seen.has(a.id)) return
    seen.add(a.id)
    out.push({ asset: a, depth })
    for (const c of (children.get(a.id) ?? []).sort(order)) walk(c, depth + 1)
  }
  for (const r of roots.sort(order)) walk(r, 0)
  // A cycle leaves nodes unvisited: show them flat rather than lose them.
  for (const a of assets) if (!seen.has(a.id)) walk(a, 0)
  return out
}

/** Facts worth a glance in a list row, in the kind's usual order. */
export function headlineFacts(a: Pick<InfraAsset, 'kind' | 'attributes'>, max = 3): string {
  const pick: Record<string, string[]> = {
    host: ['cpu', 'ramGb', 'os'],
    vm: ['cpu', 'ramGb', 'ip', 'status'],
    stack: ['template', 'domain', 'status'],
    service: ['image', 'status'],
    database: ['engine', 'version', 'sizeGb'],
    storage: ['type', 'sizeGb'],
    dns: ['type', 'value'],
    certificate: ['issuer', 'notAfter'],
    endpoint: ['url'],
    environment: ['tier', 'url'],
    external: ['vendor'],
  }
  const unit: Record<string, string> = { ramGb: ' GB RAM', sizeGb: ' GB', diskGb: ' GB', cpu: ' CPU' }
  return (pick[a.kind] ?? [])
    .filter((k) => a.attributes[k] !== undefined && a.attributes[k] !== '')
    .slice(0, max)
    .map((k) => `${a.attributes[k]}${unit[k] ?? ''}`)
    .join(' · ')
}

// ---------------------------------------------------------------------------------------------------------------
// Import (CSV or JSON)
// ---------------------------------------------------------------------------------------------------------------

/** One CSV line split on commas, honouring double quotes ("a, b" and "" inside quotes). */
export function splitCsvLine(line: string): string[] {
  const out: string[] = []
  let cur = ''
  let quoted = false
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"'
        i++
      } else if (c === '"') quoted = false
      else cur += c
    } else if (c === '"') quoted = true
    else if (c === ',') {
      out.push(cur)
      cur = ''
    } else cur += c
  }
  out.push(cur)
  return out.map((x) => x.trim())
}

const FIXED = new Set(['kind', 'name', 'title', 'environment', 'criticality', 'holdsPatientData', 'noAi', 'notes', 'relation'])
const truthy = (v: string) => ['1', 'true', 'yes', 'y', 'ใช่'].includes(v.trim().toLowerCase())

/**
 * A CSV with a header row: `kind,name,environment` and any of `title,criticality,holdsPatientData,noAi,notes,relation`; every
 * other column is an attribute (numbers stay numbers). Returns the rows, or the line numbers that could not be read.
 */
export function parseInfraCsv(text: string): { assets: InfraImport['assets']; errors: number[] } {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim())
  if (!lines.length) return { assets: [], errors: [] }
  const head = splitCsvLine(lines[0]!).map((h) => h.trim())
  const assets: InfraImport['assets'] = []
  const errors: number[] = []
  lines.slice(1).forEach((line, i) => {
    const cells = splitCsvLine(line)
    const row: Record<string, string> = {}
    head.forEach((h, n) => (row[h] = cells[n] ?? ''))
    const kind = AssetKind.safeParse(row.kind?.trim().toLowerCase())
    if (!kind.success || !row.name?.trim()) {
      errors.push(i + 2)
      return
    }
    const attributes: Record<string, string | number> = {}
    for (const [k, v] of Object.entries(row)) {
      if (FIXED.has(k) || v === '') continue
      attributes[k] = /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v
    }
    assets.push({
      kind: kind.data,
      name: row.name.trim(),
      title: row.title?.trim() || null,
      environment: (ENV_ORDER as readonly string[]).includes(row.environment?.trim() ?? '') ? (row.environment!.trim() as AssetEnvironment) : 'shared',
      criticality: row.criticality?.trim() === 'high' ? 'high' : 'normal',
      holdsPatientData: truthy(row.holdsPatientData ?? ''),
      noAi: truthy(row.noAi ?? ''),
      notes: row.notes?.trim() ?? '',
      relation: row.relation?.trim() === 'uses' ? 'uses' : 'owns',
      attributes,
      owners: [],
      secretRefs: [],
      repos: [],
    } as InfraImport['assets'][number])
  })
  return { assets, errors }
}

/** The import body from pasted text: JSON (`{ assets, links }` or a bare list) or CSV. */
export function parseInfraImport(text: string, projectId: string): { body: InfraImport | null; errors: number[]; format: 'json' | 'csv' } {
  const trimmed = text.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const raw = JSON.parse(trimmed) as unknown
      const obj = Array.isArray(raw) ? { assets: raw } : (raw as Record<string, unknown>)
      return { body: { projectId, assets: (obj.assets as InfraImport['assets']) ?? [], links: (obj.links as InfraImport['links']) ?? [] }, errors: [], format: 'json' }
    } catch {
      return { body: null, errors: [1], format: 'json' }
    }
  }
  const { assets, errors } = parseInfraCsv(trimmed)
  return { body: assets.length ? { projectId, assets, links: [] } : null, errors, format: 'csv' }
}
