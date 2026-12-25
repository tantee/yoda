import { z } from 'zod'
import { findSecret } from './infra.js'
import { DiskFacts } from './infra-disk.js'
import { OPS_MAX_HOSTS, OpsHostResult, OpsStepResult, ResolvedPlan } from './infra-ssh-ops.js'

/**
 * Server operations over SSH, phase 1 (docs/design/2026-12-19-infra-ssh-operations.md): sites, infra runner keys,
 * credentials sealed to those keys (core stores ciphertext it cannot open), host key pins, read-only fact runs and
 * the per-server profile. Nothing here ever carries a credential value in clear.
 */

const uuid = z.string().uuid()

// ---------------------------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------------------------

/** The runner version that runs SSH jobs (key generation, host key scans, fact runs, re-sealing). */
export const INFRA_SSH_RUNNER_VERSION = '1.101.0'
/** Days before a credential is due for rotation (O14), unless an admin sets another number. */
export const CREDENTIAL_ROTATE_DAYS = 180
/** Reminders start this many days before the due date. */
export const CREDENTIAL_REMIND_DAYS = 14
/** A claimed job that reports nothing in this time is failed (the runner went away). */
export const INFRA_SSH_JOB_TIMEOUT_MINUTES = 30
/** At most this many hosts in one fact run or one find. */
export const INFRA_SSH_MAX_HOSTS = 50
/** The seal format's version tag (first part of a sealed blob). */
export const SEAL_VERSION = 'ys1'
/** The largest sealed blob core accepts (an RSA 4096 key, or a password with its full host list, is well under this). */
export const SEAL_MAX_LENGTH = 80_000
/** At most this many hosts a password or sudo password may be sent to (they are sealed with the value). */
export const PASSWORD_TARGETS_MAX = 100

// ---------------------------------------------------------------------------------------------------------------
// Sites and runner keys
// ---------------------------------------------------------------------------------------------------------------

/** An address an infra runner connects from (the `from=` of a generated key): an IPv4/IPv6 address or CIDR. */
export const FromAddress = z
  .string()
  .trim()
  .regex(/^([0-9]{1,3}(\.[0-9]{1,3}){3}(\/[0-9]{1,2})?|[0-9a-fA-F:]{2,39}(\/[0-9]{1,3})?)$/, 'an IP address or CIDR (10.20.0.15, 10.20.0.0/24)')

export const InfraSite = z.object({
  id: uuid,
  name: z.string(),
  note: z.string(),
  fromAddresses: z.array(z.string()),
  /** Runners paired to this site (confirmed keys only). */
  runners: z.array(z.object({ runnerId: uuid, name: z.string(), fingerprint: z.string(), online: z.boolean() })),
  hostCount: z.number().int(),
  createdAt: z.string(),
})
export type InfraSite = z.infer<typeof InfraSite>

export const InfraSiteInput = z.object({
  name: z.string().trim().min(1).max(80),
  note: z.string().trim().max(500).default(''),
  fromAddresses: z.array(FromAddress).max(10).default([]),
})
export type InfraSiteInput = z.infer<typeof InfraSiteInput>

export const RunnerKeyStatus = z.enum(['pending', 'confirmed'])
export type RunnerKeyStatus = z.infer<typeof RunnerKeyStatus>

/** An infra runner's own key pair (§4.2): the public half and its fingerprint, which an admin confirms. */
export const InfraRunnerKey = z.object({
  runnerId: uuid,
  runnerName: z.string(),
  siteId: uuid.nullable(),
  siteName: z.string().nullable(),
  publicKey: z.string(),
  fingerprint: z.string(),
  status: RunnerKeyStatus,
  confirmedByName: z.string().nullable(),
  confirmedAt: z.string().nullable(),
  /** How it was confirmed (1.114.0): by the pairing code its runner was paired with, or by a typed fingerprint. */
  confirmedVia: z.enum(['pairing', 'fingerprint']).nullable(),
  registeredAt: z.string(),
  online: z.boolean(),
  /** Has the `infra-ssh` capability (runs SSH jobs). */
  sshCapable: z.boolean(),
  /**
   * 1.116.0 (peer invite): what the runner last said it seals to, for a confirmed key in a site. `missing`: the other
   * runners of its site it does not trust yet (make an invite on one of them). Null before the runner reported.
   */
  peers: z.object({ reportedAt: z.string(), count: z.number().int(), missing: z.array(z.string()) }).nullable(),
})
export type InfraRunnerKey = z.infer<typeof InfraRunnerKey>

export const ConfirmRunnerKeyInput = z.object({ siteId: uuid, fingerprint: z.string().trim().min(10).max(100) })
export type ConfirmRunnerKeyInput = z.infer<typeof ConfirmRunnerKeyInput>

/** A confirmed runner key of a site, as the browser seals to it. */
/**
 * `confirmedVia` (1.120.0): `pairing` when the key came with a pairing code an admin made (vouched for by that pairing),
 * `fingerprint` when an admin confirmed it by hand. Add server asks to compare only the second kind, and any key that
 * changed since this browser last sealed to its runner.
 */
export const SealKey = z.object({ runnerId: uuid, runnerName: z.string(), fingerprint: z.string(), publicKey: z.string(), confirmedVia: z.enum(['pairing', 'fingerprint']).nullable().optional() })
export type SealKey = z.infer<typeof SealKey>

// ---------------------------------------------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------------------------------------------

/**
 * Security re-review of #205 (N1): one host a password or sudo password may be sent to, sealed together with the value
 * by the vault manager's browser. Core cannot change the list (it is inside the authenticated ciphertext), so pointing
 * a host's address or pin somewhere else does not get the password sent there: the runner checks the target, the
 * login and the host key it pins against this list before it opens a connection with the password.
 */
export const SealTarget = z.object({
  address: z.string().min(1).max(253),
  port: z.number().int().min(1).max(65535),
  user: z.string().min(1).max(32),
  /** The SHA256 fingerprint of the pinned host key. */
  hostKey: z.string().min(10).max(100),
})
export type SealTarget = z.infer<typeof SealTarget>

const sameTarget = (a: SealTarget, b: SealTarget) =>
  a.address.toLowerCase() === b.address.toLowerCase() && a.port === b.port && a.user === b.user && a.hostKey === b.hostKey

/** Is `t` one of the hosts a password was sealed for? */
export const targetAllowed = (targets: readonly SealTarget[], t: SealTarget): boolean => targets.some((x) => sameTarget(x, t))

/** `ssh_key` (a private key), `password` (a password login), `sudo` (a sudo password bound to a login credential). */
export const CredentialKind = z.enum(['ssh_key', 'password', 'sudo'])
export type CredentialKind = z.infer<typeof CredentialKind>

export const CredentialOrigin = z.enum(['generated', 'imported'])
export type CredentialOrigin = z.infer<typeof CredentialOrigin>

/** `pending`: a generated key the runner has not made yet. */
export const CredentialStatus = z.enum(['pending', 'active', 'revoked'])
export type CredentialStatus = z.infer<typeof CredentialStatus>

/** How a login gets root for the readers that need it: none, it is root, sudo without a password, or a sealed sudo password. */
export const SudoMode = z.enum(['none', 'root', 'nopasswd', 'password'])
export type SudoMode = z.infer<typeof SudoMode>

/** Which hosts a credential may be used for: every host of its site, hosts with a tag, or listed hosts. */
export const CredentialScope = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('site') }),
  z.object({ kind: z.literal('tags'), tags: z.array(z.string().trim().min(1).max(60)).min(1).max(20) }),
  z.object({ kind: z.literal('hosts'), assetIds: z.array(uuid).min(1).max(500) }),
])
export type CredentialScope = z.infer<typeof CredentialScope>

export const LoginUser = z
  .string()
  .trim()
  .regex(/^[a-z_][a-z0-9_.-]{0,31}$/i, 'a login name (letters, digits, ".", "_" or "-")')

export const CredentialName = z.string().trim().min(1).max(120)

export const InfraCredential = z.object({
  id: uuid,
  siteId: uuid,
  siteName: z.string(),
  name: z.string(),
  kind: CredentialKind,
  origin: CredentialOrigin,
  status: CredentialStatus,
  loginUser: z.string().nullable(),
  sudoMode: SudoMode,
  /** A sudo credential: the login credential it belongs to. */
  boundTo: uuid.nullable(),
  scope: CredentialScope,
  /** Keys only: the public key line (`ssh-ed25519 AAAA… comment`) and its SHA256 fingerprint. */
  publicKey: z.string().nullable(),
  fingerprint: z.string().nullable(),
  /** Bumped by each replace; the browser seals a replacement with generation + 1 (bound into the seal). */
  generation: z.number().int(),
  /** Passwords and sudo passwords: the hosts sealed with the value (a public copy; the runner enforces the sealed one). */
  targets: z.array(SealTarget),
  /** Generated keys: the `authorized_keys` line to install, with `from=` and the restrictions (§4.2). */
  authorizedKeysLine: z.string().nullable(),
  /** The runner keys it is sealed to, and the site's confirmed runner keys it is not sealed to yet. */
  sealedTo: z.array(z.object({ runnerId: uuid.nullable(), runnerName: z.string().nullable(), fingerprint: z.string() })),
  missingSeals: z.array(z.object({ runnerId: uuid, runnerName: z.string(), fingerprint: z.string() })),
  rotateDays: z.number().int(),
  rotateDueAt: z.string().nullable(),
  rotateState: z.enum(['ok', 'due', 'overdue']),
  /** Imported passwords: shown with a "move to a key" reminder. */
  lastUsedAt: z.string().nullable(),
  lastUsedHost: z.string().nullable(),
  createdByName: z.string().nullable(),
  createdAt: z.string(),
  revokedAt: z.string().nullable(),
  hostCount: z.number().int(),
  /** The person may add, replace, change scope, re-seal and revoke (admins and infra operators, O13). */
  canManage: z.boolean(),
})
export type InfraCredential = z.infer<typeof InfraCredential>

/** One sealed copy: for the runner key with this fingerprint. */
export const SealInput = z.object({
  fingerprint: z.string().trim().min(10).max(100),
  blob: z.string().max(SEAL_MAX_LENGTH),
})
export type SealInput = z.infer<typeof SealInput>

const credentialMeta = {
  siteId: uuid,
  name: CredentialName,
  scope: CredentialScope,
  rotateDays: z.number().int().min(7).max(3650).default(CREDENTIAL_ROTATE_DAYS),
}

/** "สร้างกุญแจใหม่" (generate): a runner of the site makes the key; nobody ever holds the private half. */
export const GenerateCredentialInput = z.object({
  ...credentialMeta,
  loginUser: LoginUser.default('yoda-ops'),
  /** Least privilege by default: a key for reading needs no root until someone chooses sudo for it. */
  sudoMode: SudoMode.default('none'),
  /**
   * The site lists no runner addresses, so the key's `authorized_keys` line cannot carry `from=`: generating it anyway
   * needs this acknowledgement (audited).
   */
  allowAnyAddress: z.boolean().default(false),
})
export type GenerateCredentialInput = z.infer<typeof GenerateCredentialInput>

/**
 * "นำเข้า" (import): the browser sealed the value to every confirmed runner key of the site; the id is the browser's
 * (it is part of what each seal is bound to). `publicKey` is the key's public line (keys only).
 */
export const ImportCredentialInput = z.discriminatedUnion('kind', [
  z.object({ ...credentialMeta, id: uuid, kind: z.literal('ssh_key'), loginUser: LoginUser, sudoMode: SudoMode, publicKey: z.string().trim().max(2000), seals: z.array(SealInput).min(1).max(10) }),
  z.object({ ...credentialMeta, id: uuid, kind: z.literal('password'), loginUser: LoginUser, sudoMode: SudoMode, seals: z.array(SealInput).min(1).max(10) }),
  z.object({ ...credentialMeta, id: uuid, kind: z.literal('sudo'), boundTo: uuid, seals: z.array(SealInput).min(1).max(10) }),
])
export type ImportCredentialInput = z.infer<typeof ImportCredentialInput>

/** Replace the value of an imported credential (rotation of a password or imported key): new seals, same id. */
export const ReplaceCredentialInput = z.object({
  publicKey: z.string().trim().max(2000).optional(),
  /**
   * Passwords and sudo passwords: a public copy of the hosts sealed with the value (for the page's blockers only; the
   * runner enforces the sealed list, never this one).
   */
  targets: z.array(SealTarget).max(PASSWORD_TARGETS_MAX).optional(),
  /** The generation the seals were made for: the credential's current one + 1. */
  generation: z.number().int().min(2),
  seals: z.array(SealInput).min(1).max(10),
})
export type ReplaceCredentialInput = z.infer<typeof ReplaceCredentialInput>

/** A host a password or sudo password could be sealed for, as the manager checks it before sealing. */
export const CredentialTarget = z.object({
  assetId: uuid,
  name: z.string(),
  address: z.string(),
  port: z.number().int(),
  user: z.string().nullable(),
  /** The pinned host key, when a vault manager pinned it (only then may a password be sealed for the host). */
  hostKey: z.string().nullable(),
  hostKeyAlgorithm: z.string().nullable(),
  pinnedByManager: z.boolean(),
  /** In the public copy of the current seal's list. */
  authorized: z.boolean(),
})
export type CredentialTarget = z.infer<typeof CredentialTarget>

export const CredentialPatch = z
  .object({ name: CredentialName, scope: CredentialScope, rotateDays: z.number().int().min(7).max(3650), sudoMode: SudoMode })
  .partial()
export type CredentialPatch = z.infer<typeof CredentialPatch>

// ---------------------------------------------------------------------------------------------------------------
// Hosts: how to reach one, and its pinned host key
// ---------------------------------------------------------------------------------------------------------------

export const HostAddress = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .regex(/^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$|^[0-9a-fA-F:]{2,39}$/, 'a host name or IP address')

export const SshHostInput = z.object({
  siteId: uuid,
  address: HostAddress,
  port: z.number().int().min(1).max(65535).default(22),
  /** Changing the login credential needs vault rights (admins and infra operators). */
  credentialId: uuid.nullable().default(null),
  /** Scope tags for `tags`-scoped credentials: vault managers only (asset tags anyone with asset rights can edit do not count). */
  tags: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
})
export type SshHostInput = z.infer<typeof SshHostInput>

export const HostKeyStatus = z.enum(['none', 'scanned', 'confirmed', 'changed'])
export type HostKeyStatus = z.infer<typeof HostKeyStatus>

/** A host key the runner saw (public, never sealed). */
export const ScannedHostKey = z.object({
  algorithm: z.string().regex(/^[a-z0-9@.-]{3,60}$/),
  key: z.string().regex(/^[A-Za-z0-9+/=]{20,2000}$/),
  fingerprint: z.string().max(100),
})
export type ScannedHostKey = z.infer<typeof ScannedHostKey>

export const SshHost = z.object({
  assetId: uuid,
  siteId: uuid,
  siteName: z.string(),
  address: z.string(),
  port: z.number().int(),
  credentialId: uuid.nullable(),
  credentialName: z.string().nullable(),
  credentialStatus: CredentialStatus.nullable(),
  /** The credential's scope covers this host. */
  inScope: z.boolean(),
  hostKey: z.object({
    status: HostKeyStatus,
    algorithm: z.string().nullable(),
    fingerprint: z.string().nullable(),
    confirmedByName: z.string().nullable(),
    confirmedAt: z.string().nullable(),
    /** The keys the last scan saw (confirm one of them). */
    scanned: z.array(ScannedHostKey),
    scannedAt: z.string().nullable(),
    /** What the host presented when it no longer matched the pin. */
    changedFingerprint: z.string().nullable(),
    changedAt: z.string().nullable(),
    /** Pinned by a vault manager: only then are password logins and sudo passwords sent to it. */
    confirmedByManager: z.boolean(),
  }),
  /** Ready for a fact run: a usable credential and a confirmed host key. */
  ready: z.boolean(),
  /** Why not, in short words for code (`no_login`, `host_key_unconfirmed`, `host_key_changed`, `out_of_scope`). */
  blockers: z.array(z.string()),
  /** Scope tags (set by vault managers). */
  tags: z.array(z.string()),
  canOperate: z.boolean(),
  canConfirmKey: z.boolean(),
  canEdit: z.boolean(),
  /** May change the credential and tags, and re-pin a changed host key (vault managers). */
  canManage: z.boolean(),
})
export type SshHost = z.infer<typeof SshHost>

/** Confirm a pin: one of the scanned fingerprints, or a `known_hosts` line the person pasted. */
export const ConfirmHostKeyInput = z.union([
  z.object({ fingerprint: z.string().trim().min(10).max(100) }),
  z.object({ knownHostsLine: z.string().trim().min(20).max(4000) }),
])
export type ConfirmHostKeyInput = z.infer<typeof ConfirmHostKeyInput>

/** Bulk: confirm from a `known_hosts` file (an admin); lines whose host matches no host's address are listed. */
/** Bulk: pin the scanned keys the person saw (each host only when its scan still shows that fingerprint). */
export const ConfirmScannedInput = z.object({
  hosts: z.array(z.object({ assetId: uuid, fingerprint: z.string().trim().min(10).max(100) })).min(1).max(INFRA_SSH_MAX_HOSTS),
})
export type ConfirmScannedInput = z.infer<typeof ConfirmScannedInput>

export const ImportKnownHostsInput = z.object({ text: z.string().max(200_000) })
export const ImportKnownHostsResult = z.object({ pinned: z.array(z.string()), unmatched: z.array(z.string()), skipped: z.array(z.string()) })
export type ImportKnownHostsResult = z.infer<typeof ImportKnownHostsResult>

// ---------------------------------------------------------------------------------------------------------------
// Facts (§6): a fixed catalogue, read only
// ---------------------------------------------------------------------------------------------------------------

/** The phase 1 fact sets, and `disk` (1.127.0: what fills the disks; asked for by name only, it takes minutes). */
export const FactSet = z.enum(['system', 'packages', 'services', 'containers', 'storage', 'web', 'disk'])
export type FactSet = z.infer<typeof FactSet>
/** The sets that read as root (become): only these, and only the listed readers inside them. */
export const FACT_SETS_BECOME: readonly FactSet[] = ['services', 'containers', 'storage', 'web', 'disk']

const s = (max = 200) => z.string().max(max)
const n = z.number().finite()

export const SystemFacts = z.object({
  hostname: s(),
  os: z.object({ id: s(40), versionId: s(40), prettyName: s(120) }),
  kernel: s(120),
  arch: s(40),
  uptimeSeconds: n.nullable(),
  cpus: n.nullable(),
  memoryMb: n.nullable(),
  timeSynced: z.boolean().nullable(),
  virtualization: s(40).nullable(),
})
export type SystemFacts = z.infer<typeof SystemFacts>

export const PackagesFacts = z.object({
  upgradable: n,
  security: n,
  list: z.array(z.object({ name: s(120), from: s(120), to: s(120), security: z.boolean() })).max(300),
  held: z.array(s(120)).max(200),
  rebootRequired: z.boolean(),
  rebootPackages: z.array(s(120)).max(100),
  lastAptAt: s(40).nullable(),
  freeMb: z.object({ var: n.nullable(), boot: n.nullable() }),
})
export type PackagesFacts = z.infer<typeof PackagesFacts>

export const ServicesFacts = z.object({
  failed: z.array(s(160)).max(200),
  running: n,
  enabled: n,
  listening: z.array(z.object({ proto: s(10), address: s(80), port: n, process: s(80).nullable() })).max(300),
})
export type ServicesFacts = z.infer<typeof ServicesFacts>

export const ContainersFacts = z.object({
  docker: s(80).nullable(),
  compose: z
    .array(
      z.object({
        project: s(120),
        configFiles: s(500),
        services: z.array(z.object({ service: s(120), image: s(300), state: s(40), health: s(40).nullable() })).max(100),
      }),
    )
    .max(100),
  other: z.array(z.object({ name: s(120), image: s(300), state: s(40) })).max(200),
})
export type ContainersFacts = z.infer<typeof ContainersFacts>

export const StorageFacts = z.object({
  filesystems: z.array(z.object({ source: s(300), target: s(300), fstype: s(40), sizeMb: n, usedMb: n, usePercent: n })).max(200),
  blockDevices: z.array(z.object({ name: s(80), sizeMb: n, type: s(20), fstype: s(40).nullable(), mountpoint: s(300).nullable() })).max(200),
  fstab: z.array(z.object({ spec: s(300), file: s(300), type: s(40), options: s(300) })).max(100),
  networkMounts: n,
})
export type StorageFacts = z.infer<typeof StorageFacts>

export const WebFacts = z.object({
  server: z.enum(['nginx', 'caddy', 'haproxy', 'apache']).nullable(),
  version: s(120).nullable(),
  configTest: z.enum(['ok', 'failed', 'not_run']),
  sites: z.array(z.object({ serverNames: z.array(s(200)).max(50), listen: z.array(s(80)).max(20), tls: z.boolean() })).max(200),
  /** Settings that matter for hardening (`ssl_protocols`, `server_tokens`, …): directive → values seen. */
  settings: z.record(s(60), z.array(s(200)).max(20)),
  /** How many lines were hidden because they named a password, a key or an auth header (§4.4). */
  hiddenLines: n,
})
export type WebFacts = z.infer<typeof WebFacts>

export const FACT_SCHEMAS = {
  system: SystemFacts,
  packages: PackagesFacts,
  services: ServicesFacts,
  containers: ContainersFacts,
  storage: StorageFacts,
  web: WebFacts,
  disk: DiskFacts,
} as const satisfies Record<FactSet, z.ZodTypeAny>

export type FactsBySet = { [K in FactSet]: z.infer<(typeof FACT_SCHEMAS)[K]> }

/** One host's answer for one set: the facts, or why not. */
export const FactSetResult = z.object({
  set: FactSet,
  ok: z.boolean(),
  facts: z.unknown().optional(),
  error: s(300).optional(),
})
export type FactSetResult = z.infer<typeof FactSetResult>

/** Host-level outcomes a run reports instead of facts. */
export const HostOutcome = z.enum(['ok', 'partial', 'failed', 'unreachable', 'auth_failed', 'host_key_changed', 'host_key_unconfirmed', 'no_login', 'out_of_scope', 'host_not_authorized', 'sudo_not_authorized', 'skipped'])
export type HostOutcome = z.infer<typeof HostOutcome>

export const HostFactResult = z.object({
  assetId: uuid,
  outcome: HostOutcome,
  sets: z.array(FactSetResult).max(10),
  /** host_key_changed: the fingerprint the host presented. */
  seenFingerprint: z.string().max(100).optional(),
  error: s(300).optional(),
  durationMs: n.optional(),
  /**
   * 1.120.0, Add server's own check (a facts job with `selfCheck`): the login is `yoda-ops`, sudo works as set (null:
   * no sudo was set), and `authorized_keys` holds only the site key, with `restrict` and `from=`.
   */
  selfCheck: z.object({ account: z.boolean(), sudo: z.boolean().nullable(), restricted: z.boolean() }).optional(),
})
export type HostFactResult = z.infer<typeof HostFactResult>

// ---------------------------------------------------------------------------------------------------------------
// Jobs the infra runner runs (no model on that machine)
// ---------------------------------------------------------------------------------------------------------------

/** Phase 2 adds `ops_check` (a plan's dry run) and `ops_run` (one batch of an approved plan). */
/** 1.115.0 adds `bootstrap` (Servers → Add server: an existing account's one-time password makes `yoda-ops`). */
/** 1.120.0 adds `remove_ops` (a retired or deleted server: take `yoda-ops` and its key off it). */
export const SshJobKind = z.enum(['generate_key', 'scan_host_key', 'facts', 'reseal', 'test_login', 'ops_check', 'ops_run', 'bootstrap', 'remove_ops'])
export type SshJobKind = z.infer<typeof SshJobKind>
export const SshJobStatus = z.enum(['queued', 'running', 'done', 'failed', 'cancelled'])
export type SshJobStatus = z.infer<typeof SshJobStatus>

/** The job's servers that count as production now, for the runner's own look at their logs. An older runner leaves the field out. */
const jobProduction = z.array(uuid).default([])

/** A sealed credential as a runner receives it: only the blob sealed to its own key. */
export const BundleCredential = z.object({
  id: uuid,
  kind: CredentialKind,
  loginUser: z.string().nullable(),
  /** Keys: the public line (the runner hands ssh the public half so it picks the agent's key). */
  publicKey: z.string().nullable(),
  /** Bumped when the value is replaced; bound into the seal so an older seal cannot be put back. */
  generation: z.number().int().min(1),
  blob: z.string(),
})
export type BundleCredential = z.infer<typeof BundleCredential>

export const BundleHost = z.object({
  assetId: uuid,
  name: z.string(),
  address: z.string(),
  port: z.number().int(),
  /** The pinned key (`algorithm base64`); the runner builds a per-run known_hosts from it. */
  hostKey: z.object({ algorithm: z.string(), key: z.string(), fingerprint: z.string() }),
  login: BundleCredential,
  sudoMode: SudoMode,
  sudo: BundleCredential.nullable(),
})
export type BundleHost = z.infer<typeof BundleHost>

/** 1.120.0: how a password is given to the server. */
export const AuthMethod = z.enum(['password', 'keyboard-interactive'])
export type AuthMethod = z.infer<typeof AuthMethod>

/** What taking `yoda-ops` off a server did (1.120.0). */
/**
 * What taking `yoda-ops` off a server came to. `removed`: the account Yoda made is being removed (its sudo, password
 * and keys are gone; the account and home go seconds later). `account_kept`: a `yoda-ops` Yoda did not make keeps its
 * account and home; its sudoers file and the site key's line are gone (security review of #280, S5). `key_removed`:
 * no sudo, so only the key's line went. `expired`: no runner took it in time (core).
 */
export const RemoveOpsOutcome = z.enum(['removed', 'account_kept', 'key_removed', 'unreachable', 'auth_failed', 'host_key_changed', 'no_login', 'failed', 'expired'])
export type RemoveOpsOutcome = z.infer<typeof RemoveOpsOutcome>

/** Add server (1.115.0, E7): none (facts as a plain user) or full (`NOPASSWD: ALL`). */
export const WizardSudoMode = z.enum(['none', 'full'])
export type WizardSudoMode = z.infer<typeof WizardSudoMode>

/** Short codes of a bootstrap, as the runner reports them (never the server's output). */
export const BootstrapOutcome = z.enum([
  'ok',
  'host_key_unconfirmed',
  'host_key_changed',
  'host_not_authorized',
  'expired',
  'already_used',
  'no_login',
  'unreachable',
  'auth_failed',
  'sudo_refused',
  'script_failed',
  'new_login_failed',
  'new_sudo_failed',
  /** The job's sudo mode, site key or `from=` list is not what was sealed with the password (review of #233, M2). */
  'sealed_mismatch',
  /** The site key was not made by this runner (re-review of #233, R2): core cannot hand in a key of its own. */
  'site_key_unverified',
  /** The login is `yoda-ops` itself (re-check of #233, N-B). */
  'login_is_ops',
  /** 1.120.0: the server said no to this password (it offers passwords). */
  'wrong_password',
  /** 1.120.0: the server does not take passwords for this account (keys only). */
  'passwords_off',
  /** 1.120.0: keyboard-interactive asked something other than one plain password (a code, a new password): not answered. */
  'prompt_refused',
  /** 1.120.0: nothing listens on the address and port (connection refused). */
  'refused',
  /** 1.120.0: no answer in time. */
  'timeout',
  /** Re-check of #280, A9: the address resolves (on the runner) to loopback, link-local or unspecified. */
  'address_refused',
  'failed',
])
export type BootstrapOutcome = z.infer<typeof BootstrapOutcome>

export const SealRecipient = z.object({ fingerprint: z.string(), publicKey: z.string() })
export type SealRecipient = z.infer<typeof SealRecipient>

export const SshJob = z.discriminatedUnion('kind', [
  z.object({ id: uuid, kind: z.literal('generate_key'), credentialId: uuid, generation: z.number().int().min(1), comment: z.string(), recipients: z.array(SealRecipient).min(1) }),
  /**
   * `probeUser` (1.120.0): also ask the server which login methods it offers that account (no credential is sent).
   * `checkAddress` (1.121.1): the runner resolves the address and refuses loopback and link-local answers before it
   * connects, whether or not an account is named.
   */
  z.object({ id: uuid, kind: z.literal('scan_host_key'), hosts: z.array(z.object({ assetId: uuid, address: z.string(), port: z.number().int(), probeUser: z.string().optional(), checkAddress: z.boolean().optional() })).min(1) }),
  /**
   * `selfCheck` (1.120.0, Add server): also check the `yoda-ops` account, its sudo and its `authorized_keys`.
   */
  z.object({ id: uuid, kind: z.literal('facts'), sets: z.array(FactSet).min(1), hosts: z.array(BundleHost), skipped: z.array(z.object({ assetId: uuid, outcome: HostOutcome })), selfCheck: z.boolean().optional() }),
  z.object({ id: uuid, kind: z.literal('test_login'), hosts: z.array(BundleHost), skipped: z.array(z.object({ assetId: uuid, outcome: HostOutcome })) }),
  z.object({ id: uuid, kind: z.literal('reseal'), credentials: z.array(BundleCredential).min(1), recipients: z.array(SealRecipient).min(1) }),
  /**
   * Phase 2: a plan's dry run (`ops_check`, every step in check mode) or one batch of an approved plan (`ops_run`).
   * The runner recomputes `planHash` from `plan` and refuses a mismatch; it renders every step itself.
   */
  z.object({ id: uuid, kind: z.literal('ops_check'), plan: ResolvedPlan, planHash: z.string(), hosts: z.array(BundleHost), skipped: z.array(z.object({ assetId: uuid, outcome: OpsHostResult.shape.outcome })), production: jobProduction }),
  z.object({
    id: uuid,
    kind: z.literal('ops_run'),
    runId: uuid,
    batch: z.number().int().min(0),
    plan: ResolvedPlan,
    planHash: z.string(),
    hosts: z.array(BundleHost),
    skipped: z.array(z.object({ assetId: uuid, outcome: OpsHostResult.shape.outcome })),
    /**
     * What the dry run saw, per host and step (`OpsStepResult.expect`): a file's pre-image, the packages apt would
     * change. The runner stops a host whose state moved (`base_changed`, security review of #210, M1).
     */
    expect: z.record(uuid, z.record(z.string(), z.string())).default({}),
    /** Phase 3 (`maxFailPercent`): how many hosts may still fail before the others stop (0: stop on the first failure). */
    failBudget: z.number().int().min(0).max(50).default(0),
    production: jobProduction,
  }),
  /**
   * 1.115.0, Add server: log in once with an existing account's password (sealed in the browser to this runner, bound
   * to this host and its trusted key, with an expiry), create `yoda-ops` with the site key (`key`, sealed to this
   * runner) restricted by `from=`, set sudo, then check the new login. The password is never stored.
   */
  z.object({
    id: uuid,
    kind: z.literal('bootstrap'),
    bootstrapId: uuid,
    host: z.object({ assetId: uuid, name: z.string(), address: z.string(), port: z.number().int(), hostKey: z.object({ algorithm: z.string(), key: z.string(), fingerprint: z.string() }) }),
    loginUser: z.string(),
    password: z.string(),
    sudoPassword: z.string().nullable(),
    sudoMode: WizardSudoMode,
    key: BundleCredential,
    fromAddresses: z.array(z.string()).min(1).max(20),
    /** 1.120.0: how the password is given (keyboard-interactive: only to one plain password question). Default password. */
    authMethod: AuthMethod.optional(),
  }),
  /**
   * 1.120.0: a retired or deleted server. The runner logs in as `yoda-ops` with the site key and takes the key, the
   * sudoers file and (with sudo) the account off the server.
   */
  z.object({ id: uuid, kind: z.literal('remove_ops'), host: BundleHost }),
])
export type SshJob = z.infer<typeof SshJob>
export type OpsJob = Extract<SshJob, { kind: 'ops_check' | 'ops_run' }>

export const RegisterRunnerKeyInput = z.object({ publicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'a raw X25519 public key, base64url') })
export type RegisterRunnerKeyInput = z.infer<typeof RegisterRunnerKeyInput>
/** Taking a runner key out of its site: the credentials it could open, to rotate. */
export const RemoveRunnerKeyResult = z.object({ rotate: z.array(z.object({ id: uuid, name: z.string() })) })
export type RemoveRunnerKeyResult = z.infer<typeof RemoveRunnerKeyResult>

export const RegisterRunnerKeyResult = z.object({ fingerprint: z.string(), status: RunnerKeyStatus, siteId: uuid.nullable() })
export type RegisterRunnerKeyResult = z.infer<typeof RegisterRunnerKeyResult>

const sealsOut = z.array(z.object({ fingerprint: z.string().max(100), blob: z.string().max(SEAL_MAX_LENGTH) })).max(10)

export const ReportSshJobInput = z.discriminatedUnion('kind', [
  z.object({ jobId: uuid, kind: z.literal('generate_key'), ok: z.boolean(), error: s(300).optional(), publicKey: z.string().max(2000).optional(), seals: sealsOut.optional() }),
  z.object({
    jobId: uuid,
    kind: z.literal('scan_host_key'),
    ok: z.boolean(),
    error: s(300).optional(),
    hosts: z
      .array(
        z.object({
          assetId: uuid,
          keys: z.array(ScannedHostKey).max(10),
          error: s(300).optional(),
          /** 1.120.0: the login methods the server offers `probeUser` (from its answer to no credential at all). */
          authMethods: z.array(s(40)).max(10).optional(),
        }),
      )
      .max(INFRA_SSH_MAX_HOSTS)
      .default([]),
  }),
  z.object({ jobId: uuid, kind: z.literal('facts'), ok: z.boolean(), error: s(300).optional(), hosts: z.array(HostFactResult).max(INFRA_SSH_MAX_HOSTS).default([]) }),
  z.object({ jobId: uuid, kind: z.literal('test_login'), ok: z.boolean(), error: s(300).optional(), hosts: z.array(HostFactResult).max(INFRA_SSH_MAX_HOSTS).default([]) }),
  z.object({
    jobId: uuid,
    kind: z.literal('reseal'),
    ok: z.boolean(),
    error: s(300).optional(),
    credentials: z.array(z.object({ id: uuid, seals: sealsOut })).max(200).default([]),
  }),
  /** Phase 2: each host's outcome; the step results went with `infra_ssh_ops_progress` (any not sent yet come here). */
  z.object({ jobId: uuid, kind: z.literal('ops_check'), ok: z.boolean(), error: s(300).optional(), hosts: z.array(OpsHostResult).max(OPS_MAX_HOSTS).default([]), steps: z.array(OpsStepResult).max(200).default([]) }),
  z.object({ jobId: uuid, kind: z.literal('ops_run'), ok: z.boolean(), error: s(300).optional(), hosts: z.array(OpsHostResult).max(OPS_MAX_HOSTS).default([]), steps: z.array(OpsStepResult).max(200).default([]) }),
  /** 1.115.0: codes only (`step`: the last step reached; `created`: whether the account is new). */
  z.object({
    jobId: uuid,
    kind: z.literal('bootstrap'),
    ok: z.boolean(),
    error: s(300).optional(),
    outcome: BootstrapOutcome,
    step: s(40).optional(),
    created: z.boolean().optional(),
    /** 1.120.0: the question keyboard-interactive asked and the runner did not answer (letters, digits and spaces only). */
    prompt: s(80).optional(),
    /** 1.120.0: the login methods the server offered when the password was refused. */
    authMethods: z.array(s(40)).max(10).optional(),
    /** 1.120.0: what the runner checked after making `yoda-ops`. */
    checks: z.object({ newLogin: z.boolean(), sudo: z.boolean().nullable(), restricted: z.boolean() }).optional(),
  }),
  z.object({ jobId: uuid, kind: z.literal('remove_ops'), ok: z.boolean(), error: s(300).optional(), outcome: RemoveOpsOutcome, keyRemoved: z.boolean().default(false), sudoRemoved: z.boolean().default(false), accountRemoved: z.boolean().default(false), accountRemoving: z.boolean().default(false) }),
])
export type ReportSshJobInput = z.infer<typeof ReportSshJobInput>

/** A job as the portal shows it (a fact run's card, the scan button's progress). */
export const SshJobView = z.object({
  id: uuid,
  kind: SshJobKind,
  status: SshJobStatus,
  siteName: z.string().nullable(),
  runnerName: z.string().nullable(),
  requestedByName: z.string().nullable(),
  sets: z.array(FactSet),
  hosts: z.array(z.object({ assetId: uuid, name: z.string(), outcome: HostOutcome.nullable(), error: z.string().nullable(), failedSets: z.array(z.object({ set: z.string(), error: z.string().nullable() })).optional() })),
  /** The findings that matter (fact runs): short Thai and English lines. */
  findings: z.array(z.object({ th: z.string(), en: z.string(), level: z.enum(['info', 'warn', 'alert']) })),
  error: z.string().nullable(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
})
export type SshJobView = z.infer<typeof SshJobView>

export const FactRunInput = z.object({
  assetIds: z.array(uuid).min(1).max(INFRA_SSH_MAX_HOSTS),
  sets: z.array(FactSet).min(1).default(['system', 'packages', 'services', 'containers', 'storage']),
})
export type FactRunInput = z.infer<typeof FactRunInput>

// ---------------------------------------------------------------------------------------------------------------
// Profile (§10)
// ---------------------------------------------------------------------------------------------------------------

export const HostNoteStatus = z.enum(['draft', 'kept'])
export type HostNoteStatus = z.infer<typeof HostNoteStatus>

export const HostNote = z.object({
  id: uuid,
  text: z.string(),
  source: z.string(),
  status: HostNoteStatus,
  byAi: z.boolean(),
  createdByName: z.string().nullable(),
  createdAt: z.string(),
})
export type HostNote = z.infer<typeof HostNote>

export const HostNoteInput = z.object({ text: z.string().trim().min(1).max(1000), source: z.string().trim().max(300).default('') })
export type HostNoteInput = z.infer<typeof HostNoteInput>

export const ServerProfile = z.object({
  assetId: uuid,
  name: z.string(),
  environment: z.string(),
  holdsPatientData: z.boolean(),
  access: SshHost.nullable(),
  facts: z.array(z.object({ set: FactSet, observedAt: z.string(), facts: z.unknown(), previousAt: z.string().nullable() })),
  summary: z.object({
    os: z.string().nullable(),
    kernel: z.string().nullable(),
    updates: z.number().nullable(),
    securityUpdates: z.number().nullable(),
    rebootRequired: z.boolean().nullable(),
    failedServices: z.number().nullable(),
    composeProjects: z.number().nullable(),
    fullestMount: z.object({ target: z.string(), usePercent: z.number() }).nullable(),
    observedAt: z.string().nullable(),
  }),
  notes: z.array(HostNote),
  runs: z.array(SshJobView),
})
export type ServerProfile = z.infer<typeof ServerProfile>

/** A host as the vault, the chat's target card and `find_servers` list it. */
export const ServerTarget = z.object({
  assetId: uuid,
  name: z.string(),
  kind: z.string(),
  environment: z.string(),
  siteName: z.string().nullable(),
  ready: z.boolean(),
  blockers: z.array(z.string()),
  holdsPatientData: z.boolean(),
})
export type ServerTarget = z.infer<typeof ServerTarget>

/** One row of the server operations audit (§12): never a value. */
export const InfraOpsAuditEntry = z.object({
  id: z.number().int(),
  at: z.string(),
  action: z.string(),
  actorName: z.string().nullable(),
  actorKind: z.enum(['person', 'system', 'runner']),
  summary: z.string(),
  credentialName: z.string().nullable(),
  assetName: z.string().nullable(),
  jobId: uuid.nullable(),
})
export type InfraOpsAuditEntry = z.infer<typeof InfraOpsAuditEntry>

export const InfraSshMe = z.object({ isAdmin: z.boolean(), isInfraOperator: z.boolean(), canManage: z.boolean(), canSeeVault: z.boolean() })
export type InfraSshMe = z.infer<typeof InfraSshMe>

// ---------------------------------------------------------------------------------------------------------------
// Encoding helpers (browser, core and runner)
// ---------------------------------------------------------------------------------------------------------------

export function b64uEncode(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function b64uDecode(text: string): Uint8Array {
  const std = text.replace(/-/g, '+').replace(/_/g, '/')
  return b64Decode(std + '='.repeat((4 - (std.length % 4)) % 4))
}

export function b64Encode(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

export function b64Decode(text: string): Uint8Array {
  const bin = atob(text)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

const utf8 = (text: string) => new TextEncoder().encode(text)

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

/** `SHA256:<base64 without padding>`, as OpenSSH prints fingerprints. */
export async function sha256Fingerprint(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>))
  return `SHA256:${b64Encode(digest).replace(/=+$/, '')}`
}

// ---------------------------------------------------------------------------------------------------------------
// Sealing (§4.2): X25519 + HKDF-SHA256 + AES-256-GCM, with the credential id, kind and runner key bound in the AAD
// ---------------------------------------------------------------------------------------------------------------

const SEAL_INFO = 'yoda-infra-seal-v1'

/** A WebCrypto key (typed from the API itself, so the browser's DOM types and Node's both fit). */
export type WebKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>

/** What a seal is bound to: a blob sealed for another credential, kind or runner key does not open. */
export const sealAad = (credentialId: string, kind: CredentialKind, recipientFingerprint: string, generation = 1) =>
  `${SEAL_VERSION}|${credentialId}|${kind}|${recipientFingerprint}|g${generation}`

/**
 * Add server's one-time password (1.115.0, security review of #233, M1): its own AAD domain, so a bootstrap seal can
 * never open as a vault credential (whose AAD starts with the credential id), and a credential seal never as this.
 */
export const bootstrapAad = (bootstrapId: string, kind: 'password' | 'sudo', recipientFingerprint: string) =>
  `${SEAL_VERSION}|bootstrap|${bootstrapId}|${kind}|${recipientFingerprint}`

/**
 * What the person decided in the browser, sealed with the one-time password (review of #233, M2): the runner refuses a
 * job whose sudo mode, site key or `from=` list differ, so a core taken over cannot turn "no sudo" into root, install a
 * key of its own or widen `from=`.
 */
export const BootstrapDecision = z.object({
  sudoMode: z.enum(['none', 'full']),
  /** SHA256 fingerprint of the site key's public half that `yoda-ops` gets. */
  siteKey: z.string().min(10).max(100),
  from: z.array(z.string().max(60)).min(1).max(20),
})
export type BootstrapDecision = z.infer<typeof BootstrapDecision>

/** The fingerprint of a runner's X25519 public key (raw, base64url). */
export const runnerKeyFingerprint = (publicKey: string) => sha256Fingerprint(b64uDecode(publicKey))

/** The plain value inside a seal: never stored, logged or sent anywhere in clear. */
export const SealedValue = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('ssh_key'), privateKey: z.string().min(1).max(12_000) }),
  /**
   * `expiresAt` and `bootstrap` (1.115.0, Add server): only in a one-time password, sealed under `bootstrapAad`; a vault
   * credential carrying either is refused by the runner (review of #233, M1).
   */
  z.object({ kind: z.literal('password'), password: z.string().min(1).max(1000), targets: z.array(SealTarget).max(PASSWORD_TARGETS_MAX), expiresAt: z.string().max(40).optional(), bootstrap: BootstrapDecision.optional() }),
  z.object({ kind: z.literal('sudo'), password: z.string().min(1).max(1000), targets: z.array(SealTarget).max(PASSWORD_TARGETS_MAX), expiresAt: z.string().max(40).optional(), bootstrap: BootstrapDecision.optional() }),
])
export type SealedValue = z.infer<typeof SealedValue>

const SEAL_RE = new RegExp(`^${SEAL_VERSION}\\.[A-Za-z0-9_-]{43}\\.[A-Za-z0-9_-]{16}\\.[A-Za-z0-9_-]{22,}$`)
/** The shape core checks (it cannot open a seal). */
export const isSealBlob = (blob: string): boolean => blob.length <= SEAL_MAX_LENGTH && SEAL_RE.test(blob)

async function sealKey(shared: ArrayBuffer, ephemeral: Uint8Array, recipient: Uint8Array, usage: 'encrypt' | 'decrypt'): Promise<WebKey> {
  const hk = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: concat(ephemeral, recipient) as Uint8Array<ArrayBuffer>, info: utf8(SEAL_INFO) as Uint8Array<ArrayBuffer> },
    hk,
    { name: 'AES-GCM', length: 256 },
    false,
    [usage],
  )
}

/** Seals `value` to one runner's X25519 public key (base64url, raw 32 bytes). Runs in the browser and on runners. */
export async function sealTo(recipientPublicKey: string, value: SealedValue, aad: string): Promise<string> {
  const recipient = b64uDecode(recipientPublicKey)
  if (recipient.length !== 32) throw new Error('not an X25519 public key')
  const eph = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as unknown as { publicKey: WebKey; privateKey: WebKey }
  const ephRaw = new Uint8Array(await crypto.subtle.exportKey('raw', eph.publicKey))
  const pub = await crypto.subtle.importKey('raw', recipient as Uint8Array<ArrayBuffer>, { name: 'X25519' }, false, [])
  const shared = await crypto.subtle.deriveBits({ name: 'X25519', public: pub } as never, eph.privateKey, 256)
  const key = await sealKey(shared, ephRaw, recipient, 'encrypt')
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const plain = utf8(JSON.stringify(value))
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv as Uint8Array<ArrayBuffer>, additionalData: utf8(aad) as Uint8Array<ArrayBuffer> }, key, plain as Uint8Array<ArrayBuffer>))
  plain.fill(0)
  return [SEAL_VERSION, b64uEncode(ephRaw), b64uEncode(iv), b64uEncode(ct)].join('.')
}

/** Opens a seal with the runner's private key. Throws on any mismatch (another key, another credential, tampering). */
export async function openSeal(blob: string, privateKey: WebKey, ownPublicKey: string, aad: string): Promise<SealedValue> {
  if (!isSealBlob(blob)) throw new Error('not a sealed value')
  const [, ephB, ivB, ctB] = blob.split('.') as [string, string, string, string]
  const ephRaw = b64uDecode(ephB)
  const eph = await crypto.subtle.importKey('raw', ephRaw as Uint8Array<ArrayBuffer>, { name: 'X25519' }, false, [])
  const shared = await crypto.subtle.deriveBits({ name: 'X25519', public: eph } as never, privateKey, 256)
  const key = await sealKey(shared, ephRaw, b64uDecode(ownPublicKey), 'decrypt')
  const plain = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64uDecode(ivB) as Uint8Array<ArrayBuffer>, additionalData: utf8(aad) as Uint8Array<ArrayBuffer> }, key, b64uDecode(ctB) as Uint8Array<ArrayBuffer>),
  )
  try {
    return SealedValue.parse(JSON.parse(new TextDecoder().decode(plain)))
  } finally {
    plain.fill(0)
  }
}

// ---------------------------------------------------------------------------------------------------------------
// OpenSSH public keys, private key headers and known_hosts lines (no secret ever leaves these)
// ---------------------------------------------------------------------------------------------------------------

/** Key types Yoda accepts for logins (O3: ed25519 recommended; RSA of 3072 bits or more; ECDSA). */
export const LOGIN_KEY_TYPES = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'ssh-rsa'] as const
/** Host key algorithms, preferred first: the pin is the best one a host offers. */
export const HOST_KEY_PREFERENCE = ['ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa'] as const

function readString(buf: Uint8Array, at: number): { value: Uint8Array; next: number } | null {
  if (at + 4 > buf.length) return null
  const len = ((buf[at]! << 24) | (buf[at + 1]! << 16) | (buf[at + 2]! << 8) | buf[at + 3]!) >>> 0
  if (at + 4 + len > buf.length) return null
  return { value: buf.subarray(at + 4, at + 4 + len), next: at + 4 + len }
}

/** The bit length of an RSA public key blob's modulus. */
function rsaBits(blob: Uint8Array): number {
  const type = readString(blob, 0)
  const e = type && readString(blob, type.next)
  const nn = e && readString(blob, e.next)
  if (!nn) return 0
  let mod = nn.value
  while (mod.length && mod[0] === 0) mod = mod.subarray(1)
  if (!mod.length) return 0
  return (mod.length - 1) * 8 + (32 - Math.clz32(mod[0]!))
}

export type ParsedPublicKey = { type: string; blob: Uint8Array; base64: string; comment: string; bits: number | null }

/** A public key line (`ssh-ed25519 AAAA… comment`, options before it allowed), or null when it is not one. */
export function parsePublicKeyLine(line: string): ParsedPublicKey | null {
  const words = line.trim().split(/\s+/)
  const i = words.findIndex((w) => (LOGIN_KEY_TYPES as readonly string[]).includes(w) || w.startsWith('ecdsa-sha2-') || w === 'ssh-ed25519' || w === 'ssh-rsa')
  if (i < 0 || !words[i + 1]) return null
  const type = words[i]!
  const base64 = words[i + 1]!
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null
  let blob: Uint8Array
  try {
    blob = b64Decode(base64)
  } catch {
    return null
  }
  const inner = readString(blob, 0)
  if (!inner || new TextDecoder().decode(inner.value) !== type) return null
  return { type, blob, base64, comment: words.slice(i + 2).join(' '), bits: type === 'ssh-rsa' ? rsaBits(blob) : null }
}

/** Why a login key is not accepted (O3), or null. */
export function loginKeyProblem(k: ParsedPublicKey): string | null {
  if (!(LOGIN_KEY_TYPES as readonly string[]).includes(k.type)) return 'key_type'
  if (k.type === 'ssh-rsa' && (k.bits ?? 0) < 3072) return 'rsa_too_short'
  return null
}

export const publicKeyFingerprint = (k: Pick<ParsedPublicKey, 'blob'>) => sha256Fingerprint(k.blob)

/** What a pasted private key is, without reading its secret part: its format, whether it is encrypted, its public half. */
export function inspectPrivateKey(text: string): { format: 'openssh' | 'pem' | 'unknown'; encrypted: boolean; publicKey: string | null } {
  const t = text.trim()
  const m = /^-----BEGIN OPENSSH PRIVATE KEY-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END OPENSSH PRIVATE KEY-----$/.exec(t)
  if (m) {
    let buf: Uint8Array
    try {
      buf = b64Decode(m[1]!.replace(/\s+/g, ''))
    } catch {
      return { format: 'unknown', encrypted: false, publicKey: null }
    }
    const magic = utf8('openssh-key-v1\0')
    if (buf.length < magic.length || magic.some((b, i) => buf[i] !== b)) return { format: 'unknown', encrypted: false, publicKey: null }
    const cipher = readString(buf, magic.length)
    const kdf = cipher && readString(buf, cipher.next)
    const kdfOpts = kdf && readString(buf, kdf.next)
    if (!kdfOpts) return { format: 'unknown', encrypted: false, publicKey: null }
    const encrypted = new TextDecoder().decode(cipher.value) !== 'none'
    const count = kdfOpts.next + 4
    const pub = readString(buf, count)
    const type = pub && readString(pub.value, 0)
    const publicKey = pub && type ? `${new TextDecoder().decode(type.value)} ${b64Encode(pub.value)}` : null
    return { format: 'openssh', encrypted, publicKey }
  }
  if (/^-----BEGIN (RSA |EC |DSA )?PRIVATE KEY-----/.test(t) || /^-----BEGIN ENCRYPTED PRIVATE KEY-----/.test(t)) {
    return { format: 'pem', encrypted: /ENCRYPTED/.test(t.split('\n').slice(0, 3).join('\n')), publicKey: null }
  }
  return { format: 'unknown', encrypted: false, publicKey: null }
}

/** One `known_hosts` line: its host patterns (plain only; hashed `|1|` lines cannot be matched) and its key. */
export function parseKnownHostsLine(line: string): { hosts: string[]; hashed: boolean; algorithm: string; key: string } | null {
  const t = line.trim()
  if (!t || t.startsWith('#')) return null
  const words = t.split(/\s+/)
  const marker = words[0]!.startsWith('@')
  const [hostsField, algorithm, key] = marker ? words.slice(1) : words
  if (!hostsField || !algorithm || !key || !/^[A-Za-z0-9+/]+={0,2}$/.test(key)) return null
  const hashed = hostsField.startsWith('|1|')
  if (marker) return null
  const hosts = hashed ? [] : hostsField.split(',').map((h) => h.toLowerCase())
  return { hosts, hashed, algorithm, key }
}

/** The `known_hosts` host field for an address and port (`addr` on 22, `[addr]:port` otherwise). */
export const knownHostsName = (address: string, port: number) => (port === 22 ? address.toLowerCase() : `[${address.toLowerCase()}]:${port}`)

/**
 * The `authorized_keys` line for a generated key (§4.2): `restrict` (no agent, port or X11 forwarding, no pty, no
 * `~/.ssh/rc`) and only from the site's runner addresses. Without addresses the line has no `from=`: generating such a
 * key needs an explicit, audited acknowledgement, and the page warns.
 */
export function authorizedKeysLine(publicKey: string, fromAddresses: readonly string[]): string {
  const opts = ['restrict', ...(fromAddresses.length ? [`from="${fromAddresses.join(',')}"`] : [])]
  return `${opts.join(',')} ${publicKey.trim()}`
}

// ---------------------------------------------------------------------------------------------------------------
// Masking (§4.4): exact values the runner opened, then the secret patterns
// ---------------------------------------------------------------------------------------------------------------

export const MASK = '••••'

/** Every form of `secret` that may show up in output: as is, base64 and URL-encoded. */
export function secretForms(secret: string): string[] {
  const forms = new Set<string>([secret])
  try {
    forms.add(b64Encode(utf8(secret)))
    forms.add(b64Encode(utf8(secret)).replace(/=+$/, ''))
  } catch {
    // not encodable: the plain form is enough
  }
  forms.add(encodeURIComponent(secret))
  return [...forms].filter((f) => f.length >= 4)
}

/** `text` with every form of every secret replaced by the mask. */
export function maskValues(text: string, secrets: readonly string[]): string {
  let out = text
  for (const sec of secrets) for (const f of secretForms(sec)) out = out.split(f).join(MASK)
  return out
}

/**
 * Walks plain JSON and replaces each string that holds a secret value (masked) or still looks like a secret (the
 * patterns) with a marker. Returns the clean copy and the paths replaced (field names only, never the value).
 */
export function scrubFacts(value: unknown, secrets: readonly string[] = [], path = ''): { clean: unknown; hidden: string[] } {
  const hidden: string[] = []
  const walk = (v: unknown, p: string): unknown => {
    if (typeof v === 'string') {
      const masked = secrets.length ? maskValues(v, secrets) : v
      if (masked !== v || findSecret(masked)) {
        hidden.push(p || '.')
        return '[hidden]'
      }
      return v
    }
    if (Array.isArray(v)) return v.map((x, i) => walk(x, `${p}[${i}]`))
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, x] of Object.entries(v)) out[k] = walk(x, p ? `${p}.${k}` : k)
      return out
    }
    return v
  }
  return { clean: walk(value, path), hidden }
}

// ---------------------------------------------------------------------------------------------------------------
// ed25519 keys in OpenSSH's own formats (a runner makes the key; the private half is sealed at once, §4.2)
// ---------------------------------------------------------------------------------------------------------------

function sshString(bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + bytes.length)
  new DataView(out.buffer).setUint32(0, bytes.length)
  out.set(bytes, 4)
  return out
}

function uint32(v: number): Uint8Array {
  const out = new Uint8Array(4)
  new DataView(out.buffer).setUint32(0, v >>> 0)
  return out
}

/** The public key blob of an ed25519 key (`string "ssh-ed25519", string pub`). */
export const ed25519PublicBlob = (pub: Uint8Array) => concat(sshString(utf8('ssh-ed25519')), sshString(pub))

/** `ssh-ed25519 AAAA… comment`. */
export const ed25519PublicLine = (pub: Uint8Array, comment: string) => `ssh-ed25519 ${b64Encode(ed25519PublicBlob(pub))}${comment ? ` ${comment}` : ''}`

/** An unencrypted `openssh-key-v1` private key for an ed25519 seed and public key (what `ssh-keygen -N ''` writes). */
export function ed25519OpenSshPrivateKey(seed: Uint8Array, pub: Uint8Array, comment: string): string {
  if (seed.length !== 32 || pub.length !== 32) throw new Error('ed25519 keys are 32 bytes')
  const check = crypto.getRandomValues(new Uint32Array(1))[0]!
  const secret = concat(seed, pub)
  let priv = concat(uint32(check), uint32(check), sshString(utf8('ssh-ed25519')), sshString(pub), sshString(secret), sshString(utf8(comment)))
  const pad: number[] = []
  for (let i = 1; (priv.length + pad.length) % 8 !== 0; i++) pad.push(i)
  priv = concat(priv, new Uint8Array(pad))
  const body = concat(utf8('openssh-key-v1\0'), sshString(utf8('none')), sshString(utf8('none')), sshString(new Uint8Array()), uint32(1), sshString(ed25519PublicBlob(pub)), sshString(priv))
  secret.fill(0)
  priv.fill(0)
  const b64 = b64Encode(body)
  body.fill(0)
  const lines = b64.match(/.{1,70}/g) ?? []
  return `-----BEGIN OPENSSH PRIVATE KEY-----\n${lines.join('\n')}\n-----END OPENSSH PRIVATE KEY-----\n`
}
