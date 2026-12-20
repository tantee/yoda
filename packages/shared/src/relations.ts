import { z } from 'zod'
import { UnitRef } from './owner-units.js'

const uuid = z.string().uuid()

/**
 * Work across projects, phase A (docs/design/2026-12-19-cross-project.md §4, §8; 1.104.0): relations between projects,
 * what a project publishes for others (its surface), relations Yoda suggests from the linked repositories, and the
 * project directory (ทำเนียบโครงการ). Requests to another project, waiting on it and cross talk come in phases B and C.
 */

/** D1: `uses_library` (A builds with B's package), `calls_api` (A calls B's API: a frontend–backend pair), `related`. */
export const RelationKind = z.enum(['uses_library', 'calls_api', 'related'])
export type RelationKind = z.infer<typeof RelationKind>

/**
 * `suggested`: Yoda found evidence, waiting for the consumer's PM; `dismissed`: that PM said no (it comes back only
 * when the evidence changes); `proposed`: declared, waiting for the provider's PM; `active`; `declined` by the
 * provider's PM; `ended` by either side.
 */
export const RelationState = z.enum(['suggested', 'dismissed', 'proposed', 'active', 'declined', 'ended'])
export type RelationState = z.infer<typeof RelationState>

/** Package ecosystems the detection reads (package.json; pom.xml and build.gradle). */
export const PackageEcosystem = z.enum(['npm', 'maven'])
export type PackageEcosystem = z.infer<typeof PackageEcosystem>

/** API kinds a project's contract files show (directory cards, search). */
export const ContractKind = z.enum(['graphql', 'openapi', 'grpc'])
export type ContractKind = z.infer<typeof ContractKind>

/** npm's package name grammar (lower case, optional scope) and a Maven `groupId:artifactId`; both at most 214 characters. */
export const NPM_PACKAGE_NAME = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/
export const MAVEN_COORDINATE = /^[A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+$/
export const PACKAGE_NAME_MAX = 214

/**
 * Whether a name is a package name of its ecosystem. Names found in a repository are checked with it before they are
 * kept (security review of PR #211, M2): anything else a manifest says is not a name and never reaches the directory.
 */
export function isPackageName(ecosystem: 'npm' | 'maven', name: string): boolean {
  if (!name || name.length > PACKAGE_NAME_MAX) return false
  return ecosystem === 'npm' ? NPM_PACKAGE_NAME.test(name) : MAVEN_COORDINATE.test(name)
}

/** An npm name (`@scope/name`) or a Maven coordinate (`groupId:artifactId`). */
export const ProjectPackageName = z
  .string()
  .trim()
  .min(1)
  .max(PACKAGE_NAME_MAX)
  .refine((n) => isPackageName('npm', n) || isPackageName('maven', n), 'an npm package name or groupId:artifactId')

/** A package the project publishes: found in its repositories (`detected`) or added by its PM (`manual`). */
export const PublishedPackage = z.object({
  ecosystem: PackageEcosystem,
  name: z.string(),
  /** The repository it was found in; null for one added by hand. */
  repoId: uuid.nullable(),
  repoPath: z.string().nullable(),
  version: z.string().nullable(),
  source: z.enum(['detected', 'manual']),
})
export type PublishedPackage = z.infer<typeof PublishedPackage>

/** Where a suggestion came from: a file and line in one of the consumer's repositories. */
export const RelationEvidence = z.object({
  repoId: uuid,
  repoPath: z.string(),
  path: z.string(),
  line: z.number().int().nullable(),
  text: z.string(),
})
export type RelationEvidence = z.infer<typeof RelationEvidence>

/** A package the consumer uses, per repository: the range its manifest asks for, the version its lock file resolves. */
export const RelationPackageUse = z.object({
  ecosystem: PackageEcosystem,
  name: z.string(),
  /** Null for a package a PM named when declaring, before the detection found it in a repository. */
  repoId: uuid.nullable(),
  repoPath: z.string().nullable(),
  range: z.string().nullable(),
  resolved: z.string().nullable(),
})
export type RelationPackageUse = z.infer<typeof RelationPackageUse>

/** What a relation records of its use (`project_relations.what`). */
export const RelationWhat = z.object({
  packages: z.array(RelationPackageUse).default([]),
  /** For `calls_api`: the schema or address the consumer points at (a codegen schema, an API base URL host). */
  endpoints: z.array(z.string()).default([]),
  /**
   * Why the provider is named (security review of PR #211, L1): a package found in its repository or added by its PM
   * by hand, its repository's address, or an address of its app URLs, test or deploy environments. A claim, not proof.
   */
  claims: z.array(z.enum(['package_detected', 'package_manual', 'repo_url', 'app_host'])).optional(),
  /** Other projects that claim the same package or address (ids); the suggestion shows them. */
  alsoClaimedBy: z.array(uuid).optional(),
})
export type RelationWhat = z.infer<typeof RelationWhat>

export const ProjectRef = z.object({ id: uuid, name: z.string() })
export type ProjectRef = z.infer<typeof ProjectRef>
export const PersonRef = z.object({ id: uuid, name: z.string() })
export type PersonRef = z.infer<typeof PersonRef>

/** One relation as either side reads it. */
export const RelationView = z.object({
  id: uuid,
  kind: RelationKind,
  state: RelationState,
  consumer: ProjectRef,
  provider: ProjectRef,
  /** The project that declared it (for `related`, the side that waits for the other to accept); null for a suggestion. */
  declaredBy: uuid.nullable(),
  what: RelationWhat,
  evidence: z.array(RelationEvidence),
  /** The provider's contacts for this relation; empty = the provider's default contacts. */
  contacts: z.array(PersonRef),
  /** The provider's latest released version (its Yoda releases), for "uses 2.1.0 · latest 2.4.0". */
  latestVersion: z.string().nullable(),
  /** Other projects claiming the same package or address (`what.alsoClaimedBy`), by name. */
  alsoClaimedBy: z.array(ProjectRef),
  reason: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
})
export type RelationView = z.infer<typeof RelationView>

/** Contract file globs of one repository (§4.5); empty = the defaults. */
export const ContractGlobs = z.object({
  repoId: uuid,
  globs: z.array(z.string().trim().min(1).max(200)).max(30),
})
export type ContractGlobs = z.infer<typeof ContractGlobs>

/** The contract patterns used when a repository has none of its own (the runner's, plus `*.d.ts` and README for a package). */
export const DEFAULT_CONTRACT_GLOBS = ['**/*.graphql', '**/*.graphqls', '**/*.gql', '**/schema.json', '**/openapi.{yaml,yml,json}', '**/swagger.{yaml,yml,json}', '**/*.proto', '**/*.d.ts', 'README.md'] as const

/** A dependency one manifest asks for, with the line it is on. */
export type DetectedDependency = { ecosystem: PackageEcosystem; name: string; range: string | null; resolved: string | null; path: string; line: number | null }
/** A package a manifest builds (its own `name`, or `groupId:artifactId`). */
export type DetectedPackage = { ecosystem: PackageEcosystem; name: string; version: string | null; path: string }
/** An API address or schema source a consumer points at (codegen schema, generator spec, base URL). */
export type DetectedApiRef = { kind: 'codegen' | 'generator' | 'base_url'; value: string; host: string | null; path: string; line: number | null }

/**
 * What the last look at one repository found (`project_surfaces.detected`): plain parsing of manifests, lock files,
 * codegen and generator configs, config files with API addresses, and contract files (GraphQL type names). Only names,
 * versions and addresses are kept, never other file content.
 */
export type DetectedRepo = {
  repoId: string
  repoPath: string
  /** The repository on its host (two projects linking one repository are `related`). */
  hostKey: string
  /** Host addresses the repository answers to (its web URL host and path), for codegen schemas that name it. */
  webUrl: string
  published: DetectedPackage[]
  uses: DetectedDependency[]
  apiRefs: DetectedApiRef[]
  apiKinds: ContractKind[]
  apiNames: string[]
  /** Files the look read (paths), for the evidence. */
  files: string[]
  problem: string | null
}

/** What a project publishes for other projects (§4.5) and its directory settings (§8.1). */
export const ProjectSurface = z.object({
  projectId: uuid,
  packages: z.array(PublishedPackage),
  contractGlobs: z.array(ContractGlobs),
  openToConsumers: z.boolean(),
  unlisted: z.boolean(),
  defaultContacts: z.array(PersonRef),
  apiKinds: z.array(ContractKind),
  /** GraphQL type names found in contract files (directory search), at most a few hundred. */
  apiNames: z.array(z.string()),
  /** The last look at the repositories; null before the first. */
  scannedAt: z.string().nullable(),
  /** Repositories the last look could not read (host down, no default branch). */
  scanProblems: z.array(z.object({ repoPath: z.string(), problem: z.string() })),
})
export type ProjectSurface = z.infer<typeof ProjectSurface>

/** PATCH /projects/:id/surface (the project's PM or an admin). */
export const ProjectSurfacePatch = z
  .object({
    /** Packages added by hand (the detected ones stay). */
    manualPackages: z.array(z.object({ ecosystem: PackageEcosystem, name: ProjectPackageName })).max(50),
    hiddenPackages: z.array(z.string().max(214)).max(100),
    contractGlobs: z.array(ContractGlobs).max(20),
    openToConsumers: z.boolean(),
    unlisted: z.boolean(),
    defaultContacts: z.array(uuid).max(10),
  })
  .partial()
export type ProjectSurfacePatch = z.infer<typeof ProjectSurfacePatch>

/** The relations tab of a project page (members and admins). */
export const ProjectRelations = z.object({
  projectId: uuid,
  /** Projects this one depends on (it is the consumer). */
  uses: z.array(RelationView),
  /** Projects that depend on this one (it is the provider), proposals waiting for its PM first. */
  usedBy: z.array(RelationView),
  /** `related` links, either side. */
  related: z.array(RelationView),
  /** Yoda's suggestions (the PM and admins only; empty for others). */
  suggestions: z.array(RelationView),
  surface: ProjectSurface,
  canManage: z.boolean(),
})
export type ProjectRelations = z.infer<typeof ProjectRelations>

/** POST /projects/:id/relations: this project's PM declares that it uses (or is related to) another project. */
export const RelationDeclare = z.object({
  providerProjectId: uuid,
  kind: RelationKind,
  /** For `uses_library`: which of the provider's packages (optional; the detection fills the versions). */
  packages: z.array(ProjectPackageName).max(20).optional(),
})
export type RelationDeclare = z.infer<typeof RelationDeclare>

/** POST /relations/:id/decide: the provider's PM accepts, or declines with a reason. */
export const RelationDecide = z.discriminatedUnion('accept', [
  z.object({ accept: z.literal(true) }),
  z.object({ accept: z.literal(false), reason: z.string().trim().min(1).max(500) }),
])
export type RelationDecide = z.infer<typeof RelationDecide>

export const RelationEnd = z.object({ reason: z.string().trim().min(1).max(500) })
export type RelationEnd = z.infer<typeof RelationEnd>

export const RelationContactsPut = z.object({ personIds: z.array(uuid).max(10) })
export type RelationContactsPut = z.infer<typeof RelationContactsPut>

/** A project's card in the directory: what every staff member may see of a project they are not in (§7.2, §8.1). */
export const DirectoryCard = z.object({
  id: uuid,
  name: z.string(),
  description: z.string(),
  aliases: z.array(z.string()),
  pms: z.array(PersonRef),
  contacts: z.array(PersonRef),
  /** `source`: found in a repository or added by hand; `alsoBy`: other listed projects that publish the same name (L1). */
  packages: z.array(z.object({ ecosystem: PackageEcosystem, name: z.string(), source: z.enum(['detected', 'manual']), alsoBy: z.array(ProjectRef) })),
  apiKinds: z.array(ContractKind),
  latestVersion: z.string().nullable(),
  /** Active relations, both directions. */
  relations: z.array(z.object({ project: ProjectRef, kind: RelationKind, direction: z.enum(['uses', 'usedBy', 'related']) })),
  openToConsumers: z.boolean(),
  /** Shown to members and admins only. */
  unlisted: z.boolean(),
  member: z.boolean(),
  /** 1.108.0: the unit that owns the project (null = not set). */
  ownerUnit: UnitRef.nullable().default(null),
  /** Why the search found it (`package @ramathibodi/nuxt-commons`, `GraphQL type PatientAllergy`); null without a query. */
  matched: z.string().nullable(),
})
export type DirectoryCard = z.infer<typeof DirectoryCard>

/** The relation states that open the provider's surface to the consumer's AI (phase C) and count on directory cards. */
export const LIVE_RELATION_STATES: readonly RelationState[] = ['active']
/** States a PM can still act on (declare again, accept, end). */
export const OPEN_RELATION_STATES: readonly RelationState[] = ['proposed', 'active']

/** The default delivery condition per kind (D6), shown on the relation and used by phase B. */
export const DEFAULT_CONDITION: Record<RelationKind, 'released' | 'merged' | 'done'> = { uses_library: 'released', calls_api: 'merged', related: 'done' }

/**
 * Compares two versions (`2.10.0` > `2.9.1`; a leading `v` and a pre-release tail are ignored in the numbers, a
 * pre-release sorts before its release). Not semver-complete: enough to say "uses 2.1.0 · latest 2.4.0".
 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const m = v.trim().replace(/^v/i, '').match(/^(\d+(?:\.\d+)*)(-[0-9A-Za-z.-]+)?/)
    return m ? { nums: m[1]!.split('.').map(Number), pre: m[2] ?? null } : null
  }
  const pa = parse(a)
  const pb = parse(b)
  if (!pa || !pb) return a.localeCompare(b)
  for (let i = 0; i < Math.max(pa.nums.length, pb.nums.length); i++) {
    const d = (pa.nums[i] ?? 0) - (pb.nums[i] ?? 0)
    if (d) return d < 0 ? -1 : 1
  }
  if (pa.pre && !pb.pre) return -1
  if (!pa.pre && pb.pre) return 1
  return (pa.pre ?? '').localeCompare(pb.pre ?? '')
}
