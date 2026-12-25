import { z } from 'zod'

/**
 * Infrastructure assets (docs/design/infra-assets-proposal.md, phases A and B): an inventory of what each project
 * runs on and depends on. Yoda is an index, never the source of truth, and holds secret *references* only.
 */

const uuid = z.string().uuid()

export const AssetKind = z.enum(['host', 'vm', 'stack', 'service', 'database', 'storage', 'dns', 'certificate', 'endpoint', 'environment', 'external'])
export type AssetKind = z.infer<typeof AssetKind>

export const AssetEnvironment = z.enum(['prod', 'test', 'preview', 'dev', 'shared'])
export type AssetEnvironment = z.infer<typeof AssetEnvironment>

export const AssetCriticality = z.enum(['normal', 'high'])
export type AssetCriticality = z.infer<typeof AssetCriticality>

export const AssetState = z.enum(['active', 'retired'])
export type AssetState = z.infer<typeof AssetState>

export const AssetLinkKind = z.enum(['runs_on', 'depends_on', 'exposed_by', 'resolves_to', 'secured_by', 'backs_up_to', 'part_of'])
export type AssetLinkKind = z.infer<typeof AssetLinkKind>

export const AssetProjectRelation = z.enum(['owns', 'uses'])
export type AssetProjectRelation = z.infer<typeof AssetProjectRelation>

/**
 * Where an asset's facts come from. `manual` is hand entry (and CSV/JSON import); `compose` and `code-host-env` are
 * imported by core from linked repositories; the rest are read by an infra runner's collectors.
 */
export const InfraSourceKind = z.enum(['manual', 'compose', 'code-host-env', 'proxmox', 'infra-panel', 'dns', 'tls'])
export type InfraSourceKind = z.infer<typeof InfraSourceKind>
/** Sources core reads itself (through the code-host connection; no infrastructure credential). */
export const CORE_SOURCE_KINDS = ['compose', 'code-host-env'] as const satisfies readonly InfraSourceKind[]
/** Sources an infra runner collects (credentials stay on that machine). */
export const RUNNER_SOURCE_KINDS = ['proxmox', 'infra-panel', 'dns', 'tls'] as const satisfies readonly InfraSourceKind[]
export const ConfiguredSourceKind = z.enum(['compose', 'code-host-env', 'proxmox', 'infra-panel', 'dns', 'tls'])
export type ConfiguredSourceKind = z.infer<typeof ConfiguredSourceKind>
export const isRunnerSource = (k: string): boolean => (RUNNER_SOURCE_KINDS as readonly string[]).includes(k)

export const DriftState = z.enum(['none', 'drifted', 'missing', 'unmanaged'])
export type DriftState = z.infer<typeof DriftState>

export const SecretWhere = z.enum(['vault', 'ci-variable', 'infra-panel', 'runner-local', 'other'])
export type SecretWhere = z.infer<typeof SecretWhere>

/** Facts about an asset: short plain values, never a secret. */
export const AttrKey = z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/, 'letters, digits, "_", "." or "-", starting with a letter')
export const AttrValue = z.union([z.string().max(500), z.number().finite(), z.boolean()])
export type AttrValue = z.infer<typeof AttrValue>
export const Attributes = z.record(AttrKey, AttrValue).refine((a) => Object.keys(a).length <= 50, 'at most 50 attributes')
export type Attributes = z.infer<typeof Attributes>

/** The facts each kind usually carries (the form offers them; other keys are allowed). */
export const KIND_ATTRIBUTES: Record<AssetKind, readonly string[]> = {
  host: ['node', 'cpu', 'ramGb', 'diskGb', 'os', 'ip', 'tags'],
  vm: ['vmid', 'node', 'type', 'cpu', 'ramGb', 'diskGb', 'os', 'ip', 'status', 'tags'],
  stack: ['panelInstance', 'template', 'domain', 'status'],
  service: ['image', 'ports', 'memoryLimit', 'cpuLimit', 'healthUrl', 'status'],
  database: ['engine', 'version', 'sizeGb', 'databaseName', 'host', 'port', 'backupSchedule', 'lastBackupAt', 'backupMaxAgeHours', 'replicaOf'],
  storage: ['type', 'bucket', 'path', 'sizeGb'],
  dns: ['type', 'value', 'ttl', 'zone'],
  certificate: ['names', 'issuer', 'notAfter', 'host'],
  endpoint: ['url', 'host', 'port', 'reach'],
  environment: ['tier', 'url', 'codeHostEnvironment'],
  external: ['vendor', 'contact', 'sandbox'],
}

/**
 * Attributes that say *where* something is (addresses, host and database names, URLs, paths). The AI never sees them
 * for assets holding patient data, and in a project's "summary" mode it sees none of them (D6).
 */
export const LOCATING_ATTRIBUTES: ReadonlySet<string> = new Set([
  'ip',
  'host',
  'node',
  'domain',
  'url',
  'healthUrl',
  'databaseName',
  'bucket',
  'path',
  'value',
  'names',
  'panelInstance',
  'port',
  'ports',
  'replicaOf',
])

const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/
const IPV6 = /\b[0-9a-f]{1,4}(?::[0-9a-f]{0,4}){2,7}\b/i
const URLISH = /\b[a-z][a-z0-9+.-]*:\/\//i
const HOSTNAME = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b/i

/** True for an attribute that locates the asset: a known key, or a value that holds an address, a URL or a host name. */
export function isLocating(key: string, value: AttrValue): boolean {
  if (LOCATING_ATTRIBUTES.has(key)) return true
  if (typeof value !== 'string') return false
  return IPV4.test(value) || IPV6.test(value) || URLISH.test(value) || HOSTNAME.test(value)
}

// ---------------------------------------------------------------------------------------------------------------
// Secrets: Yoda stores references only (§4). The same check runs in the portal (as a hint) and in core (enforced).
// ---------------------------------------------------------------------------------------------------------------

/** Attribute names that would hold a secret value: use a secret reference instead. */
const SECRET_KEY = /(pass(word|wd)?|pwd|secret|token|api[_-]?key|private[_-]?key|credential|auth)/i

const SECRET_PATTERNS: { re: RegExp; why: string }[] = [
  { re: /-----BEGIN [A-Z0-9 ]*-----/, why: 'a PEM block (key or certificate)' },
  { re: /\b(glpat|gldt|glrt|glptt)-[A-Za-z0-9_-]{16,}/, why: 'a GitLab token' },
  { re: /\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/, why: 'a GitHub token' },
  { re: /\bsk-(ant-)?[A-Za-z0-9_-]{20,}/, why: 'an API key' },
  { re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/, why: 'a Slack token' },
  { re: /\bAKIA[0-9A-Z]{16}\b/, why: 'an AWS access key' },
  { re: /\b(rcp_ci|rcp_inv|yoda_rt)_[A-Za-z0-9_-]{8,}/, why: 'a Yoda or infra-control-panel token' },
  { re: /PVEAPIToken=\S+/i, why: 'a Proxmox API token' },
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/, why: 'a signed token (JWT)' },
  { re: /[a-z][a-z0-9+.-]{0,30}:\/\/[^/\s:@]+:[^/\s@]+@/i, why: 'a password inside an address' },
  { re: /\b(pass(word|wd)?|pwd|secret|token|api[_-]?key)\s*[:=]\s*\S{3,}/i, why: 'a password or token setting' },
]

/** Shannon entropy per character. */
function entropy(s: string): number {
  const counts = new Map<string, number>()
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1)
  let h = 0
  for (const n of counts.values()) {
    const p = n / s.length
    h -= p * Math.log2(p)
  }
  return h
}

/** A long random-looking string (letters and digits mixed, high entropy); hex hashes and UUIDs are not counted. */
function looksRandom(word: string): boolean {
  if (word.length < 24) return false
  if (/^[0-9a-f-]+$/i.test(word)) return false
  if (!/[0-9]/.test(word) || !/[a-z]/.test(word) || !/[A-Z]/.test(word)) return false
  return entropy(word) >= 4
}

/**
 * Why `value` looks like a secret (to refuse it), or null. `key` is the field's name, when it has one. Never returns
 * the matched text: callers log the reason and the field name only.
 */
export function findSecret(value: string, key?: string): string | null {
  if (key && SECRET_KEY.test(key)) return 'a field named like a password or token'
  for (const p of SECRET_PATTERNS) if (p.re.test(value)) return p.why
  for (const word of value.split(/[\s"'`,;()[\]{}<>]+/)) {
    // A word that is itself a key=value pair: test its value part as well.
    const part = word.includes('=') ? word.slice(word.indexOf('=') + 1) : word
    if (looksRandom(word) || looksRandom(part)) return 'a long random string (a key or token)'
  }
  return null
}

/** The first secret-looking attribute (its key and why), or null. */
export function findSecretInAttributes(attrs: Record<string, AttrValue>): { key: string; why: string } | null {
  for (const [k, v] of Object.entries(attrs)) {
    const why = findSecret(typeof v === 'string' ? v : String(v), k)
    if (why) return { key: k, why }
  }
  return null
}

/** Where a secret lives: never its value (§4). The AI sees the name and kind of place only. */
export const SecretRef = z.object({
  name: z.string().trim().min(1).max(80),
  where: SecretWhere,
  ref: z.string().trim().min(1).max(300),
  rotatedAt: z.string().date().nullable().default(null),
})
export type SecretRef = z.infer<typeof SecretRef>

export const AssetOwner = z.object({ personId: uuid.nullable().default(null), team: z.string().trim().max(80).nullable().default(null) })
export type AssetOwner = z.infer<typeof AssetOwner>

export const AssetProjectLink = z.object({ projectId: uuid, relation: AssetProjectRelation.default('uses') })
export type AssetProjectLink = z.infer<typeof AssetProjectLink>

export const AssetRepoLink = z.object({ repo: z.string().trim().min(1).max(300), path: z.string().trim().max(300).nullable().default(null) })
export type AssetRepoLink = z.infer<typeof AssetRepoLink>

export const DriftDiff = z.object({ key: z.string(), recorded: AttrValue.nullable(), observed: AttrValue.nullable() })
export type DriftDiff = z.infer<typeof DriftDiff>

export const AssetName = z.string().trim().min(1).max(200)

/** An asset as the portal shows it (staff). */
export const InfraAsset = z.object({
  id: uuid,
  kind: AssetKind,
  name: z.string(),
  title: z.string().nullable(),
  environment: AssetEnvironment,
  criticality: AssetCriticality,
  holdsPatientData: z.boolean(),
  noAi: z.boolean(),
  owners: z.array(AssetOwner.extend({ displayName: z.string().nullable() })),
  projects: z.array(AssetProjectLink.extend({ projectName: z.string() })),
  repos: z.array(AssetRepoLink),
  attributes: z.record(z.string(), AttrValue),
  /** What the last collector run saw, for assets another source describes (drift is the difference). */
  observed: z.record(z.string(), AttrValue).nullable(),
  secretRefs: z.array(SecretRef),
  notes: z.string(),
  sourceKind: InfraSourceKind,
  sourceId: uuid.nullable(),
  sourceRef: z.string().nullable(),
  observedAt: z.string().nullable(),
  checkedAt: z.string().nullable(),
  /** Hand-entered assets nobody confirmed within the review period. */
  due: z.boolean(),
  drift: DriftState,
  driftSince: z.string().nullable(),
  driftDiff: z.array(DriftDiff),
  state: AssetState,
  /** 1.122.1: when it was last retired (from the history); null while in use, or when the history does not say. */
  retiredAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** May the viewer change it (an admin, or a PM or DEV of an owning project, or an owner). */
  canEdit: z.boolean(),
})
export type InfraAsset = z.infer<typeof InfraAsset>

export const InfraAssetCreate = z.object({
  kind: AssetKind,
  name: AssetName,
  title: z.string().trim().max(200).nullable().default(null),
  environment: AssetEnvironment,
  criticality: AssetCriticality.default('normal'),
  holdsPatientData: z.boolean().default(false),
  noAi: z.boolean().default(false),
  owners: z.array(AssetOwner).max(10).default([]),
  projects: z.array(AssetProjectLink).min(1).max(20),
  repos: z.array(AssetRepoLink).max(10).default([]),
  attributes: Attributes.default({}),
  secretRefs: z.array(SecretRef).max(20).default([]),
  notes: z.string().max(4000).default(''),
})
export type InfraAssetCreate = z.infer<typeof InfraAssetCreate>

/** After the patient-data mark comes off, nobody approves a plan on that server alone for this long (security review of #294, M1). */
export const PATIENT_MARK_WAIT_DAYS = 7
/** The least the reason for taking it off must say. */
export const PATIENT_MARK_REASON_MIN = 10

/**
 * A change by a person. Imported assets (any source but `manual`) take only the Yoda-only fields (D2): owners,
 * projects, criticality, patient data, no-AI, title, notes and secret references; their facts change at the source.
 */
export const InfraAssetPatch = z
  .object({
    name: AssetName,
    title: z.string().trim().max(200).nullable(),
    environment: AssetEnvironment,
    criticality: AssetCriticality,
    holdsPatientData: z.boolean(),
    /** Why the patient-data mark is taken off (needed then, with a recent sign-in). */
    patientDataReason: z.string().trim().min(PATIENT_MARK_REASON_MIN).max(1000),
    noAi: z.boolean(),
    owners: z.array(AssetOwner).max(10),
    projects: z.array(AssetProjectLink).min(1).max(20),
    repos: z.array(AssetRepoLink).max(10),
    attributes: Attributes,
    secretRefs: z.array(SecretRef).max(20),
    notes: z.string().max(4000),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'at least one field is required' })
export type InfraAssetPatch = z.infer<typeof InfraAssetPatch>
export const SOURCE_EDITABLE_FIELDS = ['title', 'criticality', 'holdsPatientData', 'noAi', 'owners', 'projects', 'secretRefs', 'notes'] as const

export const InfraLink = z.object({
  id: uuid,
  fromId: uuid,
  toId: uuid,
  kind: AssetLinkKind,
  /** The other end, as the viewer may see it (null: not visible to them). */
  from: z.object({ id: uuid, kind: AssetKind, name: z.string() }).nullable(),
  to: z.object({ id: uuid, kind: AssetKind, name: z.string() }).nullable(),
  sourceKind: InfraSourceKind,
})
export type InfraLink = z.infer<typeof InfraLink>

export const InfraLinkCreate = z.object({ fromId: uuid, toId: uuid, kind: AssetLinkKind }).refine((l) => l.fromId !== l.toId, 'an asset cannot link to itself')
export type InfraLinkCreate = z.infer<typeof InfraLinkCreate>

/** One row of the change history of an asset. */
export const InfraAuditEntry = z.object({
  id: z.number().int(),
  at: z.string(),
  action: z.string(),
  actorName: z.string().nullable(),
  actorKind: z.enum(['person', 'system', 'runner']),
  summary: z.string(),
})
export type InfraAuditEntry = z.infer<typeof InfraAuditEntry>

/** `GET /infra/assets/:id`: the asset, its links both ways and its history. */
export const InfraAssetDetail = InfraAsset.extend({
  /** 1.122.1: who last said the recorded details are right (confirmed, adopted, or entered or changed them by hand). */
  checkedByName: z.string().nullable(),
  /** 1.122.1: when a hand-entered asset in use should be checked again; null when a source or collector keeps it current. */
  checkDueAt: z.string().nullable(),
  links: z.array(InfraLink),
  history: z.array(InfraAuditEntry),
})
export type InfraAssetDetail = z.infer<typeof InfraAssetDetail>

/** `GET /infra/assets/:id/graph`: neighbours to a depth, both ways (what it runs on, what depends on it). */
export const InfraGraph = z.object({
  rootId: uuid,
  nodes: z.array(z.object({ id: uuid, kind: AssetKind, name: z.string(), environment: AssetEnvironment, drift: DriftState, depth: z.number().int() })),
  edges: z.array(z.object({ fromId: uuid, toId: uuid, kind: AssetLinkKind })),
  /** Projects the assets that depend on the root belong to (the blast radius). */
  affectedProjects: z.array(z.object({ id: uuid, name: z.string() })),
  truncated: z.boolean(),
})
export type InfraGraph = z.infer<typeof InfraGraph>

// ---------------------------------------------------------------------------------------------------------------
// Import (hand-prepared lists) and sources
// ---------------------------------------------------------------------------------------------------------------

/** `POST /infra/import`: assets and links by name, for one project. Existing manual assets with the same kind and name are updated. */
export const InfraImport = z.object({
  projectId: uuid,
  assets: z
    .array(
      InfraAssetCreate.omit({ projects: true }).extend({
        relation: AssetProjectRelation.default('owns'),
      }),
    )
    .min(1)
    .max(500),
  links: z
    .array(z.object({ from: z.object({ kind: AssetKind, name: AssetName }), to: z.object({ kind: AssetKind, name: AssetName }), kind: AssetLinkKind }))
    .max(2000)
    .default([]),
})
export type InfraImport = z.infer<typeof InfraImport>

export const InfraImportResult = z.object({ created: z.number().int(), updated: z.number().int(), links: z.number().int(), skipped: z.array(z.string()) })
export type InfraImportResult = z.infer<typeof InfraImportResult>

/** Settings of a source: plain, non-secret values only (addresses, names, the credential's *name* on the runner). */
const SourceSettings = {
  compose: z.object({ repo: z.string().trim().min(1).max(300), path: z.string().trim().min(1).max(300).default('docker-compose.yml'), environment: AssetEnvironment.default('test') }),
  'code-host-env': z.object({}),
  proxmox: z.object({ url: z.string().trim().url().max(300), credential: z.string().trim().min(1).max(80), verifyTls: z.boolean().default(true) }),
  'infra-panel': z.object({
    appctlUrl: z.string().trim().url().max(300).nullable().default(null),
    infractlUrl: z.string().trim().url().max(300).nullable().default(null),
    credential: z.string().trim().min(1).max(80),
    host: z.string().trim().max(200).nullable().default(null),
    /**
     * Infra changes (phase C, level T): the runner credential holding the panel's CI-scoped token, by name; none: no
     * direct changes through this panel. Only on a panel the admin marks `syntheticDataOnly` (its host runs with
     * `SYNTHETIC_DATA_ONLY=true`, so no real data can be imported).
     */
    ciCredential: z.string().trim().min(1).max(80).nullable().default(null),
    syntheticDataOnly: z.boolean().default(false),
  }),
  /**
   * DNS and TLS sources check the listed names / `host:port` addresses. With none listed and `fromInventory` on
   * (off by default), the source's project's DNS records, certificates and HTTPS endpoints; never other projects'.
   */
  dns: z.object({ names: z.array(z.string().trim().min(1).max(253)).max(200).default([]), fromInventory: z.boolean().default(false) }),
  tls: z.object({ endpoints: z.array(z.string().trim().min(1).max(260)).max(200).default([]), fromInventory: z.boolean().default(false) }),
} satisfies Record<ConfiguredSourceKind, z.AnyZodObject>
export const InfraSourceSettings = SourceSettings
export type InfraSourceSettings = { [K in ConfiguredSourceKind]: z.infer<(typeof SourceSettings)[K]> }

/** Parses a source's settings for its kind; also refuses a secret value in them. */
export function parseSourceSettings(kind: ConfiguredSourceKind, raw: unknown): Record<string, unknown> {
  const parsed = SourceSettings[kind].parse(raw ?? {}) as Record<string, unknown>
  const found = findSecret(JSON.stringify(parsed))
  if (found) throw new z.ZodError([{ code: 'custom', path: ['settings'], message: `looks like a secret (${found}): give the credential's name on the runner instead` }])
  return parsed
}

export const InfraSource = z.object({
  id: uuid,
  kind: ConfiguredSourceKind,
  label: z.string(),
  /** Projects the assets it finds are linked to (`uses`); none: only admins see new ones until someone adopts them. */
  projectId: uuid.nullable(),
  projectName: z.string().nullable(),
  /** The infra runner that collects it (runner sources only). */
  runnerId: uuid.nullable(),
  runnerName: z.string().nullable(),
  settings: z.record(z.string(), z.unknown()),
  intervalHours: z.number().int(),
  enabled: z.boolean(),
  requestedAt: z.string().nullable(),
  lastRunAt: z.string().nullable(),
  lastStatus: z.enum(['ok', 'failed', 'never']),
  lastError: z.string().nullable(),
  lastCounts: z.object({ seen: z.number().int(), created: z.number().int(), updated: z.number().int(), missing: z.number().int(), drifted: z.number().int() }).nullable(),
})
export type InfraSource = z.infer<typeof InfraSource>

export const InfraSourceCreate = z.object({
  kind: ConfiguredSourceKind,
  label: z.string().trim().min(1).max(120),
  projectId: uuid.nullable().default(null),
  runnerId: uuid.nullable().default(null),
  settings: z.record(z.string(), z.unknown()).default({}),
  intervalHours: z.number().int().min(1).max(24 * 7).default(24),
  enabled: z.boolean().default(true),
})
export type InfraSourceCreate = z.infer<typeof InfraSourceCreate>

export const InfraSourcePatch = InfraSourceCreate.omit({ kind: true })
  .partial()
  .refine((v) => Object.keys(v).length > 0, { message: 'at least one field is required' })
export type InfraSourcePatch = z.infer<typeof InfraSourcePatch>

// ---------------------------------------------------------------------------------------------------------------
// Collectors (infra runner ⇄ core, MCP `infra_list_sources` / `report_infra_snapshot`)
// ---------------------------------------------------------------------------------------------------------------

/** A source as its infra runner receives it: what to read, and the *name* of the local credential to use. */
export const CollectorSource = z.object({
  sourceId: uuid,
  kind: z.enum(RUNNER_SOURCE_KINDS),
  label: z.string(),
  settings: z.record(z.string(), z.unknown()),
  /** Due now: never run, older than its interval, or asked for ("collect again"). */
  due: z.boolean(),
})
export type CollectorSource = z.infer<typeof CollectorSource>

export const ListSourcesInput = z.object({ dueOnly: z.boolean().default(true) })
export type ListSourcesInput = z.infer<typeof ListSourcesInput>

/** One thing a collector saw. `key` is the source's own stable id for it (VM id, instance id, record name). */
export const SnapshotItem = z.object({
  key: z.string().min(1).max(300),
  kind: AssetKind,
  name: AssetName,
  environment: AssetEnvironment.optional(),
  attributes: Attributes.default({}),
  /** Links to other items of the same snapshot, by their `key`. */
  links: z.array(z.object({ kind: AssetLinkKind, to: z.string().min(1).max(300) })).max(50).default([]),
})
export type SnapshotItem = z.infer<typeof SnapshotItem>

export const ReportSnapshotInput = z.object({
  sourceId: uuid,
  /** True when the source could be read completely: only then are unseen assets marked missing. */
  complete: z.boolean().default(true),
  items: z.array(SnapshotItem).max(5000),
  /** Set when the run failed: a short reason without addresses or credentials. */
  error: z.string().max(300).nullable().default(null),
})
export type ReportSnapshotInput = z.infer<typeof ReportSnapshotInput>

export const SnapshotResult = z.object({
  seen: z.number().int(),
  created: z.number().int(),
  updated: z.number().int(),
  missing: z.number().int(),
  drifted: z.number().int(),
  /** Attributes (or whole items, by position) dropped because they looked like secrets (field names only). */
  rejected: z.array(z.string()),
  /** Items not recorded, by key, with why (a name another project's asset already uses). */
  skipped: z.array(z.string()).default([]),
})
export type SnapshotResult = z.infer<typeof SnapshotResult>

// ---------------------------------------------------------------------------------------------------------------
// AI read tools (runners' MCP and the secretary)
// ---------------------------------------------------------------------------------------------------------------

export const InfraContextInput = z.object({
  runId: uuid,
  environment: AssetEnvironment.optional(),
})
export type InfraContextInput = z.infer<typeof InfraContextInput>

export const GetInfraAssetInput = z.object({ runId: uuid, assetId: z.string().min(1).max(80) })
export type GetInfraAssetInput = z.infer<typeof GetInfraAssetInput>

export const InfraGraphInput = z.object({
  runId: uuid,
  assetId: z.string().min(1).max(80),
  depth: z.number().int().min(1).max(4).default(2),
  direction: z.enum(['both', 'dependents', 'dependencies']).default('both'),
})
export type InfraGraphInput = z.infer<typeof InfraGraphInput>

/** How much the project's AI may see of its infrastructure (D6): `summary` replaces names with aliases and hides locating facts. */
export const InfraAiDetail = z.enum(['full', 'summary'])
export type InfraAiDetail = z.infer<typeof InfraAiDetail>

/** Certificates warn this many days before they expire (§3.6). */
export const CERT_WARN_DAYS = [30, 7] as const
