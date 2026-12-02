import { isLocating, type AttrValue, type InfraAiDetail } from '@yoda/shared'
import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm'
import { invalidState, notFound } from '../auth/plugin.js'
import type { Db, Tx } from '../db/client.js'
import { infraAssetProjects, infraAssets, people, projects } from '../db/schema.js'
import { dateAttr } from './alerts.js'
import { dueSql, walkGraph, type AssetRow, type GraphDirection } from './service.js'

/**
 * What the AI sees of a project's infrastructure (docs/design/infra-assets-proposal.md §5, D6). Never built for a
 * "do not send to AI" project. Assets marked "no AI" are left out (only counted). An asset is *masked* in a project in
 * `summary` mode and, in every mode, when it holds patient data: the AI gets an alias (`host-1`, `database-2`, or
 * `patient-data-database-1` in full mode) instead of its name, no title, notes or id, no locating fact (addresses, host
 * names, URLs, paths), and no secret reference name that looks like an address; it cannot be looked up by its real
 * name. Masked assets keep their kind, environment, owners, state and links. Secret references show their name and
 * the kind of place only.
 */

type Conn = Db | Tx

export type AiScope = {
  projectId: string
  projectName: string
  mode: InfraAiDetail
  assets: (AssetRow & { due: boolean })[]
  hidden: number
  /** Asset id → the name the AI uses (the real name, or an alias in summary mode). */
  label: Map<string, string>
}

/** Assets the AI may see for `projectId`: active, linked to it, not marked "no AI". */
export const aiAllowed = (projectId: string): SQL =>
  sql`(not ${infraAssets.noAi} and exists (select 1 from ${infraAssetProjects} ap where ap.asset_id = ${infraAssets.id} and ap.project_id = ${projectId}))`

/** Is the asset masked for the AI (summary mode, or patient data in any mode)? */
export const masked = (a: Pick<AssetRow, 'holdsPatientData'>, mode: InfraAiDetail): boolean => mode === 'summary' || a.holdsPatientData

export async function aiScope(db: Conn, projectId: string): Promise<AiScope> {
  const [p] = await db.select({ name: projects.name, noAi: projects.noAi, mode: projects.infraAiDetail }).from(projects).where(eq(projects.id, projectId))
  if (!p) throw notFound()
  if (p.noAi) throw invalidState('no_ai')
  const linked = sql`exists (select 1 from ${infraAssetProjects} ap where ap.asset_id = ${infraAssets.id} and ap.project_id = ${projectId})`
  const rows = await db
    .select({ row: infraAssets, due: dueSql() })
    .from(infraAssets)
    .where(and(eq(infraAssets.state, 'active'), linked))
    .orderBy(asc(infraAssets.createdAt), asc(infraAssets.id))
  const visible = rows.filter((r) => !r.row.noAi).map((r) => ({ ...r.row, due: r.due }))
  const mode = (p.mode as InfraAiDetail) ?? 'full'
  const label = new Map<string, string>()
  const perKind = new Map<string, number>()
  for (const a of visible) {
    const n = (perKind.get(a.kind) ?? 0) + 1
    perKind.set(a.kind, n)
    label.set(a.id, mode === 'summary' ? `${a.kind}-${n}` : a.holdsPatientData ? `patient-data-${a.kind}-${n}` : a.name)
  }
  return { projectId, projectName: p.name, mode, assets: visible, hidden: rows.length - visible.length, label }
}

/** The attributes the AI may see of one asset. */
export function aiAttributes(a: Pick<AssetRow, 'attributes' | 'holdsPatientData'>, mode: InfraAiDetail): Record<string, AttrValue> {
  const out: Record<string, AttrValue> = {}
  const hideLocating = masked(a, mode)
  for (const [k, v] of Object.entries(a.attributes)) if (!(hideLocating && isLocating(k, v))) out[k] = v
  return out
}

const ORDER = ['host', 'vm', 'stack', 'service', 'database', 'storage', 'endpoint', 'dns', 'certificate', 'environment', 'external']
const ENV_ORDER = ['prod', 'test', 'preview', 'dev', 'shared']
const ENV_NAME: Record<string, string> = { prod: 'production', test: 'test', preview: 'preview', dev: 'development', shared: 'shared (serves several environments)' }
const OUTLINE_MAX_CHARS = 16_000
const oneLine = (s: string) => s.replace(/\s*[\r\n]+\s*/g, ' ').trim()

function markers(a: AssetRow & { due: boolean }, now: Date): string[] {
  const m: string[] = []
  if (a.drift === 'drifted') m.push('DRIFTED: running state differs from the record')
  if (a.drift === 'missing') m.push('MISSING: the last collection did not see it')
  if (a.drift === 'unmanaged') m.push('UNMANAGED: found by a collector, nobody adopted it yet')
  if (a.due) m.push('may be out of date (not confirmed within the review period)')
  if (a.holdsPatientData) m.push('holds patient data (location hidden)')
  if (a.criticality === 'high') m.push('high criticality')
  if (a.kind === 'certificate') {
    const d = dateAttr(a.attributes.notAfter)
    if (d) {
      const days = Math.floor((d.getTime() - now.getTime()) / 86_400_000)
      if (days < 0) m.push('certificate EXPIRED')
      else if (days <= 30) m.push(`certificate expires in ${days} days`)
    }
  }
  return m
}

function factLine(attrs: Record<string, AttrValue>): string {
  return Object.entries(attrs)
    .slice(0, 12)
    .map(([k, v]) => `${k}=${oneLine(String(v)).slice(0, 80)}`)
    .join(', ')
}

/**
 * `infra_context`: the project's assets by environment, a few facts each, drift and due markers. Large inventories
 * fall back to counts and the hint to call `get_infra_asset`.
 */
export function renderOutline(s: AiScope, opts: { environment?: string; now?: Date } = {}): string {
  const now = opts.now ?? new Date()
  const assets = opts.environment ? s.assets.filter((a) => a.environment === opts.environment) : s.assets
  const head = [
    `Infrastructure of project "${oneLine(s.projectName)}" (${assets.length} assets${s.hidden ? `; ${s.hidden} hidden from the AI` : ''}${s.mode === 'summary' ? '; summary mode: names are aliases and addresses are hidden' : ''}).`,
    'Yoda is an index: facts come from IaC, compose files, Proxmox, infra-control-panel, DNS/TLS checks or hand entry. Secret values are never stored; only where they live. Do not ask for credentials.',
  ]
  if (!assets.length) return [...head, 'No infrastructure is recorded for this project yet.'].join('\n')
  const lines: string[] = []
  for (const env of ENV_ORDER) {
    const inEnv = assets.filter((a) => a.environment === env).sort((x, y) => ORDER.indexOf(x.kind) - ORDER.indexOf(y.kind) || (s.label.get(x.id) ?? '').localeCompare(s.label.get(y.id) ?? ''))
    if (!inEnv.length) continue
    lines.push(`## ${ENV_NAME[env]}`)
    for (const a of inEnv) {
      const name = s.label.get(a.id)!
      const title = !masked(a, s.mode) && a.title ? ` "${oneLine(a.title)}"` : ''
      const facts = factLine(aiAttributes(a, s.mode))
      const m = markers(a, now)
      lines.push(`- [${a.kind}] ${name}${title}${facts ? `: ${facts}` : ''}${m.length ? ` (${m.join('; ')})` : ''}`)
    }
  }
  const full = [...head, ...lines, 'Use get_infra_asset for one asset (owners, links, secret reference names) and infra_graph for what depends on what.'].join('\n')
  if (full.length <= OUTLINE_MAX_CHARS) return full
  const counts = ENV_ORDER.map((env) => {
    const inEnv = assets.filter((a) => a.environment === env)
    if (!inEnv.length) return null
    const byKind = ORDER.map((k) => [k, inEnv.filter((a) => a.kind === k).length] as const).filter(([, n]) => n)
    return `- ${ENV_NAME[env]}: ${byKind.map(([k, n]) => `${n} ${k}`).join(', ')}`
  }).filter(Boolean)
  const top = assets.filter((a) => ['host', 'vm', 'stack', 'database'].includes(a.kind)).map((a) => `${s.label.get(a.id)} (${a.kind}, ${a.environment})`)
  return [...head, 'The inventory is large; counts by environment:', ...counts, `Hosts, VMs, stacks and databases: ${top.join('; ').slice(0, 6000)}`, 'Call get_infra_asset with a name for details.'].join('\n')
}

/** By id or AI name; by real name only when the asset is not masked (the AI must not confirm a guessed name). */
function lookupMatches(s: AiScope, x: AiScope['assets'][number], ref: string, r: string): boolean {
  if (s.label.get(x.id)!.toLowerCase() === r) return true
  if (masked(x, s.mode)) return false
  return x.id === ref || x.name.toLowerCase() === r
}

/** One asset as the AI sees it, by id, name or alias; null when it is not visible to this project's AI. */
export async function aiAsset(db: Conn, s: AiScope, ref: string): Promise<Record<string, unknown> | null> {
  const r = ref.trim().toLowerCase()
  const a = s.assets.find((x) => lookupMatches(s, x, ref, r))
  if (!a) return null
  const g = await walkGraph(db, a.id, { depth: 1, direction: 'both', allowed: aiAllowed(s.projectId) })
  const ownerIds = a.owners.map((o) => o.personId).filter((x): x is string => !!x)
  const names = ownerIds.length ? new Map((await db.select({ id: people.id, name: people.displayName }).from(people).where(inArray(people.id, ownerIds))).map((p) => [p.id, p.name])) : new Map<string, string>()
  const hide = masked(a, s.mode)
  return {
    name: s.label.get(a.id),
    ...(hide ? {} : { id: a.id, title: a.title }),
    kind: a.kind,
    environment: a.environment,
    criticality: a.criticality,
    holdsPatientData: a.holdsPatientData,
    attributes: aiAttributes(a, s.mode),
    ...(a.observed && a.drift === 'drifted' ? { driftedKeys: a.driftDiff.map((d) => d.key) } : {}),
    state: a.drift === 'none' ? 'current' : a.drift,
    mayBeOutOfDate: a.due,
    source: a.sourceKind,
    observedAt: a.observedAt?.toISOString() ?? null,
    checkedAt: a.checkedAt?.toISOString() ?? null,
    owners: a.owners.map((o) => (o.personId ? (names.get(o.personId) ?? 'a person') : (o.team ?? 'a team'))),
    secrets: a.secretRefs.map((x) => ({ name: hide && isLocating('name', x.name) ? 'a secret' : x.name, where: x.where })),
    notes: hide ? undefined : a.notes.slice(0, 2000),
    links: g.edges.map((e) => ({ from: s.label.get(e.fromId), kind: e.kind, to: s.label.get(e.toId) })),
  }
}

/** `infra_graph` for the AI: only assets of the run's project, by their AI names. */
export async function aiGraph(db: Conn, s: AiScope, ref: string, depth: number, direction: GraphDirection): Promise<Record<string, unknown> | null> {
  const r = ref.trim().toLowerCase()
  const a = s.assets.find((x) => lookupMatches(s, x, ref, r))
  if (!a) return null
  const g = await walkGraph(db, a.id, { depth, direction, allowed: aiAllowed(s.projectId) })
  return {
    root: s.label.get(a.id),
    reading: 'An edge "A runs_on/depends_on/exposed_by/... B" means A needs B: if B goes down, A is affected.',
    nodes: g.nodes.map((n) => ({ name: s.label.get(n.id), kind: n.kind, environment: n.environment, depth: n.depth, state: n.drift === 'none' ? 'current' : n.drift })),
    edges: g.edges.map((e) => ({ from: s.label.get(e.fromId), kind: e.kind, to: s.label.get(e.toId) })),
    truncated: g.truncated,
  }
}

/** The short infra block for `project_context` (§5.1), or null when nothing is recorded. */
export async function infraSummary(db: Conn, projectId: string, now = new Date()): Promise<string | null> {
  let s: AiScope
  try {
    s = await aiScope(db, projectId)
  } catch {
    return null
  }
  if (!s.assets.length) return null
  const parts = ENV_ORDER.map((env) => {
    const inEnv = s.assets.filter((a) => a.environment === env)
    if (!inEnv.length) return null
    const byKind = ORDER.map((k) => [k, inEnv.filter((a) => a.kind === k).length] as const).filter(([, n]) => n)
    return `${ENV_NAME[env]}: ${byKind.map(([k, n]) => `${n} ${k}`).join(', ')}`
  }).filter(Boolean)
  const expiring = s.assets.filter((a) => {
    const d = a.kind === 'certificate' ? dateAttr(a.attributes.notAfter) : null
    return d && d.getTime() - now.getTime() <= 30 * 86_400_000
  }).length
  const drifted = s.assets.filter((a) => a.drift === 'drifted' || a.drift === 'missing').length
  const due = s.assets.filter((a) => a.due).length
  const flags = [expiring ? `${expiring} certificate(s) expire within 30 days` : null, drifted ? `${drifted} asset(s) drifted or missing` : null, due ? `${due} may be out of date` : null].filter(Boolean)
  return `Infrastructure recorded in Yoda: ${parts.join('; ')}.${flags.length ? ` ${flags.join('; ')}.` : ''} Runners read it with infra_context, get_infra_asset and infra_graph.`
}
