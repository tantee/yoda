import { z } from 'zod'
import { findSecret } from './infra.js'
import {
  AsideFinishParams,
  JournalTrimParams,
  LOOK_ONLY_KINDS,
  OPS_REMOVE_RUNNER_VERSION,
  ProductionWhy,
  ProgramParams,
  RemoveFilesParams,
  RemoveFolderParams,
  RemoveImagesParams,
  RemovePackagesParams,
  StepSpace,
  asideFits,
  commandTouchesSignInLogs,
  hasHidden,
  journalKeepsEnough,
  programCallProblem,
  programText,
  programTouchesSignInLogs,
  removeFileProblem,
  removeFolderProblem,
  removePackageProblem,
  signInLog,
  type ProgramCall,
} from './ops-remove.js'
import { blockEdit, configDirectiveProblem, configPathProblem, configStatements, newConfigDirectiveProblem, webFlavor, type WebFlavor } from './web-config.js'
import {
  ContainerPath,
  DicomAeTitle,
  DiskById,
  DiskSerial,
  Dcm4cheeDevice,
  ImageRef,
  MountFsType,
  NETWORK_FS,
  ServiceName,
  StorageId,
  UfwRule,
  composeFileProblem,
  credentialsFileProblem,
  mountOptionProblem,
  mountSourceProblem,
  mountTargetProblem,
  sshdConfigProblems,
  ufwRuleProblems,
} from './ops-catalogue.js'

/**
 * Server operations over SSH, phase 2 (docs/design/2026-12-19-infra-ssh-operations.md §7–§9): plans of typed steps
 * from a fixed catalogue, the risk of each step computed here (the AI may only raise it), the approvals a plan needs
 * (O4, O7), the batches it runs in (O8), and the results a runner reports per host and step. The runner renders every
 * step itself from this catalogue; nothing here is a script the AI wrote, except the `command` step, which is always
 * high risk and refused when it matches the lists below.
 */

const uuid = z.string().uuid()

// ---------------------------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------------------------

/** The runner version that runs plans (dry runs and batches). Older infra runners keep doing phase 1 jobs only. */
export const INFRA_SSH_OPS_RUNNER_VERSION = '1.103.1'
/** The runner version that runs plans with phase 3 steps, checks or settings (older runners leave those to it). */
export const INFRA_SSH_OPS3_RUNNER_VERSION = '1.107.0'
/** At most this many hosts in one plan. */
export const OPS_MAX_HOSTS = 50
/** At most this many steps in one plan. */
export const OPS_MAX_STEPS = 20
/** Batches after the canary: this share of the remaining hosts (O8)… */
export const OPS_BATCH_PERCENT = 25
/** …and at most this many hosts at a time. */
export const OPS_BATCH_MAX = 5
/** A dry run is good for this long; approvals and the start of a run must come before. */
export const OPS_PLAN_VALID_HOURS = 24
/** A plan needs facts of each host no older than this (§6: "a plan older than its facts by more than an hour"). */
export const OPS_FACTS_MAX_AGE_MINUTES = 60
/** The most masked output a runner sends for one host and step (the rest is cut, and says so). */
export const OPS_OUTPUT_MAX = 256 * 1024
/** What core keeps per host and step (§7.1: capped at 1 MB). */
export const OPS_OUTPUT_KEEP = 1024 * 1024
/** A host that does not come back from a reboot in this time stops the run (§8.4). */
export const OPS_REBOOT_WAIT_MINUTES = 10
/** An ops job that reports nothing for this long is failed (steps report as they finish, and before each step). */
export const OPS_JOB_STALE_MINUTES = 60
/** Where the runner keeps backups on the host (O10): never in core. */
export const OPS_BACKUP_DIR = '/var/backups/yoda'
/**
 * How long a run's folder there (file backups, dumps, the guard's script) is kept: removed by the next run on the host
 * after this many days (review of #214, L5). Dumps of a patient-data host's database hold patient data.
 */
export const OPS_BACKUP_KEEP_DAYS = 14
/** The largest file a `file.write` may carry, and the largest block a `file.edit` may insert. */
export const OPS_FILE_MAX = 64 * 1024
export const OPS_BLOCK_MAX = 16 * 1024
/** A plan may let up to this share of its hosts fail and go on (§8.2); high-risk plans never. */
export const OPS_MAX_FAIL_PERCENT = 10
/** How long the lock-out guard waits before the host puts an sshd or firewall change back on its own. */
export const OPS_GUARD_SECONDS = 120
/** The runner keeps each job's full masked log this long (§7.1 step 7). */
export const OPS_RUNNER_LOG_DAYS = 30

// ---------------------------------------------------------------------------------------------------------------
// Risk
// ---------------------------------------------------------------------------------------------------------------

export const OpsRisk = z.enum(['read', 'low', 'medium', 'high'])
export type OpsRisk = z.infer<typeof OpsRisk>
const RANK: Record<OpsRisk, number> = { read: 0, low: 1, medium: 2, high: 3 }
export const maxRisk = (...r: OpsRisk[]): OpsRisk => r.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'read' as OpsRisk)
export const riskAtLeast = (r: OpsRisk, floor: OpsRisk) => RANK[r] >= RANK[floor]

// ---------------------------------------------------------------------------------------------------------------
// Step catalogue (§7.3, phase 2 part)
// ---------------------------------------------------------------------------------------------------------------

export const OpsStepKind = z.enum([
  'apt.update',
  'apt.upgrade',
  'apt.full-upgrade',
  'apt.hold',
  'apt.unhold',
  'file.backup',
  'file.write',
  'file.edit',
  'config.test',
  'service.reload',
  'service.restart',
  'reboot',
  'command',
  // Phase 3 (§7.3, §11): compose, backups, storage, the lock-out guarded sshd and firewall changes, dcm4chee.
  'compose.pull',
  'compose.up',
  'compose.mount',
  'db.dump',
  'vm.snapshot',
  'storage.mount',
  'storage.format',
  'ssh.config',
  'firewall.ufw',
  'app.dcm4chee.storage',
  // 1.128.0, only in a plan made after a look (`aside.finish`: only by code, for a folder that was moved aside).
  'remove.files',
  'remove.folder',
  'remove.images',
  'remove.packages',
  'journal.trim',
  'program',
  'aside.finish',
])
export type OpsStepKind = z.infer<typeof OpsStepKind>

/** The catalogue's base risk (§7.3). The context and the AI can only raise it (§9). */
export const OPS_BASE_RISK: Record<OpsStepKind, OpsRisk> = {
  'apt.update': 'low',
  'apt.upgrade': 'medium',
  'apt.full-upgrade': 'high',
  'apt.hold': 'medium',
  'apt.unhold': 'medium',
  'file.backup': 'low',
  'file.write': 'medium',
  'file.edit': 'medium',
  'config.test': 'low',
  'service.reload': 'medium',
  'service.restart': 'high',
  reboot: 'high',
  command: 'high',
  'compose.pull': 'low',
  'compose.up': 'high',
  'compose.mount': 'high',
  'db.dump': 'low',
  'vm.snapshot': 'low',
  'storage.mount': 'high',
  'storage.format': 'high',
  'ssh.config': 'high',
  'firewall.ufw': 'high',
  'app.dcm4chee.storage': 'high',
  'remove.files': 'high',
  'remove.folder': 'high',
  'remove.images': 'high',
  'remove.packages': 'high',
  'journal.trim': 'high',
  program: 'high',
  'aside.finish': 'high',
}

/** Steps a dry run cannot check (§9: "anything a dry run could not check" always goes to a person). */
export const OPS_NOT_CHECKED: readonly OpsStepKind[] = ['command', 'program', 'reboot']

export const PackageName = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9+.-]{0,99}(:[a-z0-9-]{1,20})?$/, 'a Debian package name')

/**
 * An absolute path on the host: plain characters only, no `..`, no `//`, no trailing `/`. The runner quotes it, and
 * never passes it to a shell unquoted.
 */
export const HostPath = z
  .string()
  .trim()
  .max(400)
  .regex(/^\/[A-Za-z0-9._@+/-]*[A-Za-z0-9._@+-]$/, 'an absolute path (letters, digits, . _ @ + - and /)')
  .refine((p) => !p.split('/').some((s) => s === '..' || s === '.') && !p.includes('//'), 'no "..", "." or "//" in the path')

/** A systemd unit name. */
export const UnitName = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9@._:\\-]{1,120}$/, 'a systemd unit name')
  .refine((u) => !u.startsWith('-'), 'a systemd unit name')

/**
 * Config that root's web server loads stays root's (re-review of #210, N7): owned by root, group root or the web
 * server's own group, and writable by root only (no execute, setuid, group or other write bits).
 */
const FileOwner = z.literal('root')
const FileGroup = z.enum(['root', 'www-data', 'nginx', 'caddy', 'haproxy', 'apache'])
const FileMode = z.string().trim().regex(/^0?(600|640|644|400|440|444)$/, 'a mode writable by root only: 0644, 0640, 0600 or read only')

export const ConfigTestTool = z.enum(['nginx', 'caddy', 'haproxy', 'apache', 'sshd', 'compose'])
export type ConfigTestTool = z.infer<typeof ConfigTestTool>

const stepBase = {
  /** Short and unique within the plan (`upgrade`, `write-hardening`). */
  id: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'a short id: lowercase letters, digits and -'),
  /** Narrows the step to some of the plan's hosts (default: every target). */
  hosts: z.array(uuid).min(1).max(OPS_MAX_HOSTS).optional(),
  title: z.string().trim().min(1).max(200),
  titleTh: z.string().trim().min(1).max(200),
  why: z.string().trim().max(1000).default(''),
  /**
   * How this step is undone: nothing to undo, restore the files it changed (automatic for file steps), back to the
   * images the stack ran before (`compose.up`, automatic when its health check fails), or by hand (raises the risk to
   * high).
   */
  rollback: z.enum(['none-needed', 'restore-files', 'previous-images', 'manual']).default('none-needed'),
  /** The AI may make a step riskier, never safer (§9). */
  raiseRisk: z.enum(['medium', 'high']).optional(),
  raiseReason: z.string().trim().max(500).optional(),
  /** 1.128.0, plans from a look: what the AI says this step does, and the look's steps it rests on. */
  claim: z.object({ effect: z.string().trim().min(1).max(600), effectTh: z.string().trim().min(1).max(600), steps: z.array(z.number().int().min(1).max(100)).max(20) }).strict().optional(),
}

export const OpsStep = z.discriminatedUnion('kind', [
  z.object({ ...stepBase, kind: z.literal('apt.update'), params: z.object({}).strict().default({}) }),
  /** `apt-get upgrade` (held packages stay held; existing config files kept), or only the listed packages. */
  z.object({ ...stepBase, kind: z.literal('apt.upgrade'), params: z.object({ packages: z.array(PackageName).max(100).optional() }).strict().default({}) }),
  z.object({ ...stepBase, kind: z.literal('apt.full-upgrade'), params: z.object({}).strict().default({}) }),
  z.object({ ...stepBase, kind: z.literal('apt.hold'), params: z.object({ packages: z.array(PackageName).min(1).max(100) }).strict() }),
  z.object({ ...stepBase, kind: z.literal('apt.unhold'), params: z.object({ packages: z.array(PackageName).min(1).max(100) }).strict() }),
  /** Copies the paths to `/var/backups/yoda/<run>/<step>/` on the host (0700, root). */
  z.object({ ...stepBase, kind: z.literal('file.backup'), params: z.object({ paths: z.array(HostPath).min(1).max(20) }).strict() }),
  /** Writes a whole file from the plan (backed up first). */
  z.object({
    ...stepBase,
    kind: z.literal('file.write'),
    params: z
      .object({ path: HostPath, content: z.string().max(OPS_FILE_MAX), owner: FileOwner.default('root'), group: FileGroup.default('root'), mode: FileMode.default('0644') })
      .strict(),
  }),
  /** Puts (or removes) a block between `# BEGIN YODA <marker>` and `# END YODA <marker>` lines (backed up first). */
  z.object({
    ...stepBase,
    kind: z.literal('file.edit'),
    params: z
      .object({
        path: HostPath,
        marker: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,39}$/, 'a short marker: lowercase letters, digits and -'),
        block: z.string().max(OPS_BLOCK_MAX).default(''),
        state: z.enum(['present', 'absent']).default('present'),
        comment: z.enum(['#', ';', '//']).default('#'),
      })
      .strict(),
  }),
  /** A known config test: `nginx -t`, `caddy validate`, `haproxy -c`, `apachectl configtest`, `sshd -t`, `docker compose config`. */
  z.object({ ...stepBase, kind: z.literal('config.test'), params: z.object({ tool: ConfigTestTool, file: HostPath.optional() }).strict() }),
  z.object({ ...stepBase, kind: z.literal('service.reload'), params: z.object({ unit: UnitName }).strict() }),
  z.object({ ...stepBase, kind: z.literal('service.restart'), params: z.object({ unit: UnitName }).strict() }),
  /** Reboots and waits for SSH (one host at a time, §8.4). */
  z.object({ ...stepBase, kind: z.literal('reboot'), params: z.object({}).strict().default({}) }),
  /** A free command, as written (always high risk; refused when it matches the lists in `commandProblem`). */
  z.object({ ...stepBase, kind: z.literal('command'), params: z.object({ command: z.string().trim().min(1).max(2000), asRoot: z.boolean().default(true) }).strict() }),
  // ----- Phase 3 -----
  /** Pulls images without restarting anything: the compose file's (`docker compose pull`), or the pinned ones named. */
  z.object({ ...stepBase, kind: z.literal('compose.pull'), params: z.object({ file: HostPath, services: z.array(ServiceName).max(30).optional(), images: z.record(ServiceName, ImageRef).optional() }).strict() }),
  /**
   * `docker compose up -d` for the services (all by default), after setting the pinned images named in the compose file
   * (backed up first), then waits until their containers are healthy (or running, without a health check). The images
   * the stack ran before are recorded; with `rollback: previous-images` a failed health wait puts the file and those
   * images back at once.
   */
  z.object({
    ...stepBase,
    kind: z.literal('compose.up'),
    params: z.object({ file: HostPath, services: z.array(ServiceName).max(30).optional(), images: z.record(ServiceName, ImageRef).optional(), waitSeconds: z.number().int().min(30).max(1800).default(300) }).strict(),
  }),
  /** Binds a mounted folder into a service (`volumes:` entry in the compose file, backed up first); a `compose.up` applies it. */
  z.object({
    ...stepBase,
    kind: z.literal('compose.mount'),
    params: z.object({ file: HostPath, service: ServiceName, source: HostPath, target: ContainerPath, readOnly: z.boolean().default(false) }).strict(),
  }),
  /** A database dump inside a service's container, to the backup folder on the host (never to core); free space checked first. */
  z.object({ ...stepBase, kind: z.literal('db.dump'), params: z.object({ file: HostPath, service: ServiceName, engine: z.enum(['postgres', 'mysql', 'mariadb', 'openldap']) }).strict() }),
  /** A Proxmox snapshot of the host's VM (the VM comes from the inventory; the runner's own Proxmox token). */
  z.object({ ...stepBase, kind: z.literal('vm.snapshot'), params: z.object({}).strict().default({}) }),
  /** Adds a mount: a folder, an fstab line (`nofail`, `_netdev` for network storage), the mount, and a write and read test. Never moves or deletes data. */
  z.object({
    ...stepBase,
    kind: z.literal('storage.mount'),
    params: z.object({ source: z.string().trim().max(500), target: HostPath, fstype: MountFsType, options: z.array(z.string().trim().max(60)).max(20).default([]), credentialsFile: HostPath.optional() }).strict(),
  }),
  /** `mkfs` on an empty disk only (no filesystem, no partition table, not mounted); each approver types its serial. */
  z.object({ ...stepBase, kind: z.literal('storage.format'), params: z.object({ device: DiskById, serial: DiskSerial, fstype: z.enum(['ext4', 'xfs']), label: z.string().trim().regex(/^[A-Za-z0-9_-]{1,12}$/).optional() }).strict() }),
  /** An sshd drop-in (`/etc/ssh/sshd_config.d/00-yoda-<marker>.conf`), `sshd -t`, reload, under the lock-out guard. */
  z.object({ ...stepBase, kind: z.literal('ssh.config'), params: z.object({ marker: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,39}$/), block: z.string().max(OPS_BLOCK_MAX) }).strict() }),
  /** ufw rules added or removed (and ufw enabled when asked), under the lock-out guard. */
  z.object({ ...stepBase, kind: z.literal('firewall.ufw'), params: z.object({ rules: z.array(UfwRule).min(1).max(30), enable: z.boolean().default(false) }).strict() }),
  /**
   * dcm4chee: adds a storage descriptor for a folder the archive container sees, through the archive's configuration
   * REST API on the host (unsecured, 127.0.0.1), and optionally makes it the AE's write storage. Existing storage is
   * never removed or changed (O15).
   */
  z.object({
    ...stepBase,
    kind: z.literal('app.dcm4chee.storage'),
    params: z
      .object({
        /** The archive's compose file and service: the folder is checked from inside its container before the archive is told to write there. */
        file: HostPath,
        service: ServiceName.default('arc'),
        storageId: StorageId,
        path: ContainerPath,
        aeTitle: DicomAeTitle.default('DCM4CHEE'),
        writeStorage: z.boolean().default(true),
        device: Dcm4cheeDevice,
        port: z.number().int().min(1).max(65535).default(8080),
      })
      .strict(),
  }),
  // ----- 1.128.0: items by name, and a program without a shell (ops-remove.ts) -----
  z.object({ ...stepBase, kind: z.literal('remove.files'), params: RemoveFilesParams }),
  z.object({ ...stepBase, kind: z.literal('remove.folder'), params: RemoveFolderParams }),
  z.object({ ...stepBase, kind: z.literal('remove.images'), params: RemoveImagesParams }),
  z.object({ ...stepBase, kind: z.literal('remove.packages'), params: RemovePackagesParams }),
  z.object({ ...stepBase, kind: z.literal('journal.trim'), params: JournalTrimParams }),
  z.object({ ...stepBase, kind: z.literal('program'), params: ProgramParams }),
  z.object({ ...stepBase, kind: z.literal('aside.finish'), params: AsideFinishParams }),
])
export type OpsStep = z.infer<typeof OpsStep>
export type OpsStepInput = z.input<typeof OpsStep>

/** Checks after all steps, per host (§7.2 `verify`, the phase 2 part). */
export const OpsCheck = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('service.active'), unit: UnitName }),
  /** No unit failed that had not failed before the run. */
  z.object({ kind: z.literal('no-new-failed-units') }),
  z.object({ kind: z.literal('port.listening'), port: z.number().int().min(1).max(65535) }),
  // ----- Phase 3 -----
  /** Every container of the compose file's services (all by default) running, and healthy where it has a health check. */
  z.object({ kind: z.literal('compose.healthy'), file: HostPath, services: z.array(ServiceName).max(30).optional() }),
  /** A DICOM C-ECHO from the runner to the host's AE title (O15: the only DICOM a check sends). */
  z.object({ kind: z.literal('dicom.echo'), port: z.number().int().min(1).max(65535).default(11112), calledAe: DicomAeTitle, callingAe: DicomAeTitle.default('YODA') }),
  /** The archive's version from its device configuration (`dicomSoftwareVersion`), optionally the one expected. */
  z.object({ kind: z.literal('dcm4chee.version'), port: z.number().int().min(1).max(65535).default(8080), device: Dcm4cheeDevice, expect: z.string().trim().regex(/^[A-Za-z0-9._-]{1,40}$/).optional() }),
  /** An HTTP(S) answer on the host (status, and headers present): the proxy use case. Never on a patient-data host. */
  z.object({
    kind: z.literal('http.check'),
    port: z.number().int().min(1).max(65535),
    tls: z.boolean().default(true),
    serverName: z.string().trim().regex(/^[A-Za-z0-9.-]{1,253}$/).optional(),
    path: z.string().trim().regex(/^\/[A-Za-z0-9._~\/-]{0,200}$/).default('/'),
    expectStatus: z.number().int().min(100).max(599),
    headers: z.array(z.string().trim().regex(/^[A-Za-z0-9-]{1,60}$/)).max(10).default([]),
  }),
  /** TLS below `minimum` refused and `minimum` accepted on the port (the proxy use case). */
  z.object({ kind: z.literal('tls.minimum'), port: z.number().int().min(1).max(65535).default(443), serverName: z.string().trim().regex(/^[A-Za-z0-9.-]{1,253}$/).optional(), minimum: z.enum(['1.2', '1.3']).default('1.2') }),
])
export type OpsCheck = z.infer<typeof OpsCheck>

/** What the AI proposes (`propose_server_plan`) or a person sends: code adds the batches, the risks and the approvals. */
export const ServerPlanInput = z.object({
  /** English, the AI's own words. */
  goal: z.string().trim().min(1).max(1000),
  /** What people read. */
  goalTh: z.string().trim().min(1).max(1000),
  targets: z.array(uuid).min(1).max(OPS_MAX_HOSTS),
  /** The canary (O8): by default the plan's first target. */
  canary: uuid.optional(),
  /** Between batches: go on at once, or wait for a person's "ไปต่อ". After the canary a person always continues unless the plan is all low risk. */
  pauseBetween: z.enum(['none', 'ask']).default('none'),
  steps: z.array(OpsStep).min(1).max(OPS_MAX_STEPS),
  verify: z.array(OpsCheck).max(10).default([]),
  expectedDowntime: z.object({ perHost: z.string().trim().max(100).default(''), total: z.string().trim().max(100).default('') }).default({ perHost: '', total: '' }),
  /** English; risks the AI sees, what it is unsure about. */
  notes: z.string().trim().max(3000).default(''),
  /** The AI is unsure: never less than one approver (§9). */
  unsure: z.boolean().default(false),
  /** Stop on the first failure (default), or let up to `maxFailPercent` of the hosts fail (at most 10%, never on high-risk plans, §8.2). */
  stopOn: z.union([z.literal('first-failure'), z.object({ maxFailPercent: z.number().int().min(1).max(OPS_MAX_FAIL_PERCENT) }).strict()]).optional(),
  /** How long one batch takes (minutes): a batch that would end past the window's end does not start (§8.3). */
  batchMinutes: z.number().int().min(5).max(240).optional(),
})
export type ServerPlanInput = z.infer<typeof ServerPlanInput>

// ---------------------------------------------------------------------------------------------------------------
// What a plan may not contain (§4.4, §9 "never allowed at all", and phase 2 limits)
// ---------------------------------------------------------------------------------------------------------------

/**
 * Paths no file step may write in phase 2: credentials and account files, and the files that can lock Yoda (or
 * everyone) out of a host. The lock-out guard (a second session, revert on failure) comes with phase 3.
 */
const PROTECTED_WRITE = [
  /^\/etc\/(shadow|gshadow|passwd|group)(-|$)/,
  /^\/etc\/sudoers(\.d(\/|$)|$)/,
  /^\/etc\/ssh(\/|$)/,
  /(^|\/)\.ssh(\/|$)/,
  /^\/etc\/(ufw|nftables\.conf|nftables\.d|iptables|firewalld)(\/|$)/,
  /^\/etc\/pam\.d(\/|$)/,
  /^\/etc\/security(\/|$)/,
  /^\/(proc|sys|dev|boot|run)(\/|$)/,
  /^\/(bin|sbin|lib|lib64|usr\/bin|usr\/sbin|usr\/lib)(\/|$)/,
  /^\/var\/backups\/yoda(\/|$)/,
  /^\/etc\/fstab$/,
  /^\/etc\/crypttab$/,
  /^\/$/,
]
export const protectedWritePath = (p: string): boolean => PROTECTED_WRITE.some((re) => re.test(p))

/**
 * The only folders file steps may write in phase 2 (security review of #210, B2): web server and proxy configuration.
 * Everything else is refused, because a file root runs later (cron, systemd units, apt hooks, ld.so.preload, profile
 * scripts, /usr/local/bin) is a free command without the free command's rules. Apache and HAProxy configuration can
 * run programs (piped logs, external checks), so a write there is high. The runner checks the path again, resolved on
 * the host, and refuses symlinks on the way.
 */
export const OPS_WRITE_ROOTS: readonly { root: string; risk: OpsRisk; why: string }[] = [
  // Every web server config is high (re-review of #210, N1): the server's root process opens the log, pid and
  // temp paths a config names, and can serve any file, so one config line can make root write or read anything.
  { root: '/etc/nginx', risk: 'high', why: 'config_runs_as_root' },
  { root: '/etc/caddy', risk: 'high', why: 'config_runs_as_root' },
  { root: '/etc/haproxy', risk: 'high', why: 'config_runs_programs' },
  { root: '/etc/apache2', risk: 'high', why: 'config_runs_programs' },
  { root: '/etc/httpd', risk: 'high', why: 'config_runs_programs' },
]
export const writeRoot = (p: string): (typeof OPS_WRITE_ROOTS)[number] | null => OPS_WRITE_ROOTS.find((r) => p.startsWith(`${r.root}/`)) ?? null

/**
 * Config lines that load or run code (modules, Perl, Lua including OpenResty's `*_by_lua*` directives, njs, crypto
 * engines and providers, passphrase programs, HAProxy external checks): such a write is high with its own reason, so
 * approvers see it (security review of #214, M1). The dry run never runs a server test on new files at all.
 */
const CONFIG_RUNS_CODE = /^\s*(load_module|perl\w*|\w*by_lua\w*|lua\w*|js_\w+|exec|ssl_engine|ssl[-_]provider|LoadModule|LoadFile|<?Perl\w*|<?Lua\w*|SSLCryptoDevice|SSLPassPhraseDialog|external-check)\b/im
const CODE_DIRECTIVE = /^(load_module|perl\w*|\w*by_lua\w*|lua\w*|js_\w+|exec|ssl_engine|ssl[-_]provider\w*|LoadModule|LoadFile|<?Perl\w*|<?Lua\w*|SSLCryptoDevice|SSLPassPhraseDialog|external-check)$/i
/**
 * Whether config loads or runs code: line by line, and statement by statement as the server reads it (a directive after
 * another on the same line, a quoted directive name: re-review of #214, N1), for the path's server or every server.
 */
export function configLoadsCode(text: string, path = ''): boolean {
  if (CONFIG_RUNS_CODE.test(text)) return true
  const one = webFlavor(path)
  const flavors: WebFlavor[] = one ? [one] : ['nginx', 'caddy', 'apache', 'haproxy']
  return flavors.some((f) => configStatements(text, f).some((words) => CODE_DIRECTIVE.test(words[0] ?? '')))
}

// The config line filter (re-review of #210, N1; tokenizer and the file as it ends up: re-review 2, R1 and R2) lives in
// web-config.ts.

/** File content must be text: no NUL or other control characters (so no binary such as a shared library). */
const BINARY_CONTENT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

/** Places a backup never reads (pseudo filesystems, the backups themselves). */
const NO_BACKUP = /^\/(proc|sys|dev|run)(\/|$)|^\/var\/backups\/yoda(\/|$)|^\/$/

/**
 * Units the service steps may not touch in phase 2 (security review of #210, M5): systemd targets and other non-service
 * units (`poweroff.target` powers the host off, `rescue.target` cuts SSH), and SSH, network and firewall services (the
 * lock-out guard is phase 3).
 */
const LOCKOUT_UNITS = new Set([
  'ssh', 'sshd', 'openssh-server', 'networking', 'network', 'systemd-networkd', 'networkmanager', 'systemd-resolved',
  'wpa_supplicant', 'ufw', 'nftables', 'iptables', 'ip6tables', 'netfilter-persistent', 'firewalld', 'dbus',
  'systemd-logind', 'getty', 'serial-getty', 'systemd-journald', 'systemd-udevd', 'cloud-init', 'systemd-timesyncd',
  // Power and sleep services start a shutdown, reboot or suspend; rescue cuts SSH (re-review of #210, N2).
  'systemd-poweroff', 'systemd-reboot', 'systemd-halt', 'systemd-kexec', 'systemd-soft-reboot', 'systemd-suspend',
  'systemd-hibernate', 'systemd-hybrid-sleep', 'systemd-suspend-then-hibernate', 'emergency', 'rescue',
  'systemd-user-sessions', 'sssd', 'nslcd', 'polkit', 'systemd-machined',
  // Network templates, VPNs that carry SSH, and the storage root may sit on (re-review 2 of #210, R3).
  'ifup', 'ifupdown-pre', 'networkd-dispatcher', 'wg-quick', 'openvpn', 'openvpn-client', 'openvpn-server', 'tailscaled',
  'zerotier-one', 'strongswan', 'strongswan-starter', 'strongswan-swanctl', 'ipsec', 'netbird', 'nebula', 'iscsid',
  'iscsi', 'open-iscsi', 'multipathd',
])
export function unitProblem(unit: string): string | null {
  const m = /^(.+?)(\.[a-z]+)?$/.exec(unit)!
  if (m[2] && m[2] !== '.service') return 'only services (not targets, sockets, mounts or other units)'
  const base = m[1]!.replace(/@.*$/, '').toLowerCase()
  if (LOCKOUT_UNITS.has(base)) return 'SSH, network, firewall and core system services: only through ssh.config and firewall.ufw (lock-out guard)'
  return null
}

/**
 * Where each config test may read a file (security review of #210, M4): its own folder, or a compose file under /srv
 * or /opt. The tools without a file read their own configuration.
 */
export function configTestFileProblem(tool: ConfigTestTool, file: string | undefined): string | null {
  if (tool === 'nginx' || tool === 'apache' || tool === 'sshd') return file ? 'this tool tests its own configuration: no file' : null
  if (!file) return 'needs a file'
  if (tool === 'caddy') return file.startsWith('/etc/caddy/') ? null : 'a file under /etc/caddy'
  if (tool === 'haproxy') return file.startsWith('/etc/haproxy/') ? null : 'a file under /etc/haproxy'
  return /^\/(srv|opt)\/.+\/(docker-)?compose(\.[a-z0-9-]+)?\.ya?ml$/.test(file) ? null : 'a compose file under /srv or /opt'
}

/**
 * A line of output or of a file that names a secret, in the common forms (`DB_PASS=`, `MYSQL_PWD=`, `"dbpass": `,
 * `rootpw {SSHA}…`, `LDAP_BIND_PW=`, `REDIS_AUTH=`, a URL with a password), or that looks like one: hidden from logs,
 * diffs and the AI (security review of #210, B3). Nginx's `proxy_pass` and the like are not secrets.
 */
const SECRET_WORD = /(passw(or)?d|passphrase|pwd|secret|credential|private[_-]?key|api[_-]?key|access[_-]?key|ssl_certificate_key|auth_basic_user_file|authorization|bearer|(?<!server_)token)/i
// An identifier ending in pass/pw/auth/key. (Was `(^|[^A-Za-z0-9])[A-Za-z0-9_.-]*(pass|…)…`: that prefix always
// matches, and its backtracking made a long line take minutes; the masking also bounds URL schemes for the same reason.)
const SECRET_IDENT = /(pass|pw|auth|key)([^A-Za-z0-9_]|$)/i
const NOT_SECRET = /\b(proxy|fastcgi|uwsgi|scgi|grpc|memcached)_pass(_[a-z_]+)?\b|\bkey_zone\b|\bkeepalive\w*/gi
const URL_PASSWORD = /[a-z][a-z0-9+.-]{0,30}:\/\/[^/\s:@]*:[^@\s/]+@/i
export function secretLine(line: string): boolean {
  if (line.length <= 2) return false
  const plain = line.replace(NOT_SECRET, '')
  return SECRET_WORD.test(plain) || SECRET_IDENT.test(plain) || URL_PASSWORD.test(line) || !!findSecret(line)
}

/** Free commands that read secrets (§4.4) — refused at plan time, and again on the runner. */
const SECRET_READING: { re: RegExp; why: string }[] = [
  { re: /\/etc\/(g?shadow|sudoers)/, why: 'reads account or sudo files' },
  { re: /(^|[\s/'"=])\.ssh\//, why: 'reads ~/.ssh' },
  { re: /\bid_(rsa|ecdsa|ed25519|dsa)\b/, why: 'reads a private key' },
  { re: /\.(key|pem|p12|pfx|jks|keystore)\b/, why: 'reads a key file' },
  { re: /(^|[\s/'"])\.env(\.[A-Za-z0-9_-]+)?\b/, why: 'reads an .env file' },
  { re: /\b(printenv|history)\b/, why: 'prints the environment or shell history' },
  { re: /(^|[;&|(]\s*|\s)env\s*($|[;&|)])/, why: 'prints the environment' },
  { re: /\/proc\/[^\s]*\/environ/, why: 'reads a process environment' },
  { re: /\bdocker\s+(container\s+)?inspect\b(?![^|;&]*--format|[^|;&]*-f\s)/, why: '`docker inspect` without --format prints the environment' },
  { re: /\b(compose\s+config)\b(?![^|;&]*(-q|--quiet|--services|--images|--volumes))/, why: '`docker compose config` prints environment values' },
  { re: /\b(psql|mysql|mariadb|mongo|mongosh|redis-cli|sqlite3|sqlcmd|cqlsh)\b/, why: 'queries a database (never for data, §9)' },
]

/** Free commands that destroy data, or lock people out, or need the phase 3 guards (§9 "never allowed at all"). */
const DESTRUCTIVE: { re: RegExp; why: string }[] = [
  { re: /\brm\s+(-[A-Za-z]*[rR][A-Za-z]*|--recursive)\b/, why: 'deletes recursively' },
  { re: /\bdown\b[^|;&]*\s(-v|--volumes)\b/, why: '`docker compose down -v` deletes volumes' },
  { re: /\b(volume|system)\s+(rm|prune)\b/, why: 'deletes container volumes or data' },
  { re: /\b(mkfs(\.[a-z0-9]+)?|wipefs|fdisk|sfdisk|gdisk|sgdisk|parted|pvcreate|vgremove|lvremove|cryptsetup|blkdiscard)\b/, why: 'formats or partitions a disk' },
  { re: /\bdd\b[^|;&]*\bof=\/dev\//, why: 'writes to a device' },
  { re: />\s*\/dev\/(sd|nvme|vd|xvd|hd|mmcblk)/, why: 'writes to a device' },
  { re: /\b(shutdown|poweroff|halt|reboot|init\s+[06])\b|systemctl\s+(reboot|poweroff|halt|kexec)/, why: 'reboots or stops the host (use the reboot step)' },
  { re: /\b(ufw|iptables|ip6tables|nft|firewall-cmd)\b/, why: 'changes the firewall (phase 3, with the lock-out guard)' },
  { re: /\b(visudo|passwd|chpasswd|usermod|userdel|useradd|groupmod|deluser|adduser)\b/, why: 'changes accounts or sudo' },
  { re: /\/etc\/ssh\/|\bsshd_config\b|authorized_keys/, why: 'changes SSH access (phase 3, with the lock-out guard)' },
  { re: /\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/, why: 'runs a script from the network' },
  { re: /:\(\)\s*\{/, why: 'a fork bomb' },
  { re: /\bchmod\s+(-R\s+)?[0-7]*777\s+\/(\s|$)|\bchown\s+-R\b[^|;&]*\s\/(\s|$)/, why: 'changes the whole filesystem' },
  { re: /\b(bash|sh|zsh)\s+-i\b|\b(nc|ncat|socat)\b/, why: 'opens an interactive or network shell' },
]

/** More that the review of #210 found getting past the lists (L1): encodings, inline code, quiet deletes. */
const EVASIVE: { re: RegExp; why: string }[] = [
  { re: /\/etc\/ssl\/private|\.my\.cnf\b|\.pgpass\b|\.netrc\b|\.git-credentials\b|\.docker\/config\.json/, why: 'reads a credential file' },
  { re: /\b(base64|base32|xxd|od|hexdump|strings|uuencode)\b/, why: 'encodes or dumps file contents' },
  { re: /\beval\b|\bsource\s|(^|[;&|]\s*)\.\s+\//, why: 'runs code built at run time' },
  { re: /\b(python[0-9.]*|perl|ruby|node|php|lua|awk|gawk)\s+(-[A-Za-z]*[ceEr]\b|<<)/, why: 'runs inline code' },
  { re: /\b(shred|wipe|truncate)\b|\bfind\b[^|;&]*\s-(delete|exec)\b/, why: 'deletes or overwrites data' },
  { re: /\bsystemctl\s+(stop|disable|mask|kill|isolate|set-default|emergency|rescue)\b/, why: 'stops or isolates units (use the service steps)' },
  { re: /\b(crontab|at|batch)\s/, why: 'schedules commands' },
  { re: />\s*\/etc\/|\btee\s+(-a\s+)?\/etc\//, why: 'writes under /etc (use the file steps)' },
]

/** Quotes, backslashes and `${IFS}` removed, so `cat /etc/sha""dow` reads as what it runs. */
const normalizeCommand = (c: string) => c.replace(/\$\{?IFS\}?/g, ' ').replace(/['"\\]/g, '')

/**
 * Why a free command is refused, or null (plan time and on the runner). Defence in depth only: a shell can always be
 * talked around a list. What makes a free command safe is that it is always high risk and two people other than the
 * requester read it verbatim on the plan page before approving (runbook §8l). With the "one admin" setting on (1.126.0)
 * that can be the admin who asked, alone.
 */
export function commandProblem(command: string): string | null {
  const forms = [command, normalizeCommand(command)]
  for (const p of [...SECRET_READING, ...DESTRUCTIVE, ...EVASIVE]) if (forms.some((f) => p.re.test(f))) return p.why
  return null
}

/** Every text field of a step that could carry a secret (the plan is refused with `secret_in_plan`, §4.4). */
function stepTexts(s: OpsStep): string[] {
  const out = [s.title, s.titleTh, s.why, s.raiseReason ?? '']
  if (s.kind === 'file.write') out.push(s.params.content)
  if (s.kind === 'file.edit') out.push(s.params.block)
  if (s.kind === 'command') out.push(s.params.command)
  if (s.kind === 'program') out.push(programText(s.params), s.params.back ? programText(s.params.back) : '')
  if (s.claim) out.push(s.claim.effect, s.claim.effectTh)
  if (s.kind === 'ssh.config') out.push(s.params.block)
  return out
}

/** A plan problem in short words for code, with the step it is about (no value ever). */
export type PlanProblem = { reason: string; stepId?: string; detail?: string }

/**
 * Checks a plan against the catalogue's own rules (no database): secrets, refused commands, protected paths, a reload
 * only after a config test, unique step ids, hosts a step names are targets. Core adds the host rules.
 */
export function planProblems(plan: ServerPlanInput & Pick<Partial<ResolvedPlan>, 'origin' | 'production'>): PlanProblem[] {
  const out: PlanProblem[] = []
  if (plan.origin && plan.targets.length !== 1) out.push({ reason: 'one_server_only' })
  const production = !!plan.production?.length
  const ids = new Set<string>()
  const targets = new Set(plan.targets)
  if (targets.size !== plan.targets.length) out.push({ reason: 'duplicate_target' })
  if (plan.canary && !targets.has(plan.canary)) out.push({ reason: 'canary_not_a_target' })
  for (const t of [plan.goal, plan.goalTh, plan.notes, plan.expectedDowntime.perHost, plan.expectedDowntime.total]) {
    if (findSecret(t)) out.push({ reason: 'secret_in_plan' })
  }
  // A compose health check reads only a compose file under /srv or /opt (security review of #214, N3).
  for (const c of plan.verify) if (c.kind === 'compose.healthy' && composeFileProblem(c.file)) out.push({ reason: 'compose_file_not_allowed', detail: c.file.slice(0, 120) })
  // Each file as the plan's steps leave it, as far as the plan knows it (a write sets it; an edit applies its block):
  // a line split across steps is checked whole (re-review 2 of #210, R1). The runner checks every real file again.
  const known = new Map<string, string>()
  const composed = (s: (typeof plan.steps)[number]): string | null => {
    if (s.kind === 'file.write') {
      known.set(s.params.path, s.params.content)
      return null
    }
    if (s.kind !== 'file.edit') return null
    const before = known.get(s.params.path)
    if (before === undefined) return null
    const after = blockEdit(before, s.params.marker, s.params.block, s.params.state ?? 'present', s.params.comment ?? '#')
    known.set(s.params.path, after)
    return newConfigDirectiveProblem(before, after, s.params.path)
  }
  let tested = false
  for (const s of plan.steps) {
    if (ids.has(s.id)) out.push({ reason: 'duplicate_step_id', stepId: s.id })
    ids.add(s.id)
    if (s.hosts?.some((h) => !targets.has(h))) out.push({ reason: 'step_host_not_a_target', stepId: s.id })
    for (const t of stepTexts(s)) {
      // A file's content may name a password field (an nginx `auth_basic` line) without holding one; what counts is
      // a value that looks like a secret.
      const why = findSecret(t)
      if (why) {
        out.push({ reason: 'secret_in_plan', stepId: s.id, detail: why })
        break
      }
    }
    if (s.kind === 'file.write' || s.kind === 'file.edit') {
      if (protectedWritePath(s.params.path)) out.push({ reason: 'protected_path', stepId: s.id })
      else if (!writeRoot(s.params.path)) out.push({ reason: 'path_not_allowed', stepId: s.id, detail: `file steps write only under ${OPS_WRITE_ROOTS.map((r) => r.root).join(', ')}` })
      const text = s.kind === 'file.write' ? s.params.content : s.params.block
      if (BINARY_CONTENT.test(text)) out.push({ reason: 'binary_content', stepId: s.id })
      const whole = composed(s)
      const bad = configPathProblem(s.params.path) ?? configDirectiveProblem(text, s.params.path) ?? whole
      if (bad) out.push({ reason: 'config_directive_not_allowed', stepId: s.id, detail: bad })
    }
    if (s.kind === 'file.backup') for (const p of s.params.paths) if (NO_BACKUP.test(p)) out.push({ reason: 'backup_path_not_allowed', stepId: s.id, detail: p })
    if (s.kind === 'service.reload' || s.kind === 'service.restart') {
      const why = unitProblem(s.params.unit)
      if (why) out.push({ reason: 'unit_not_allowed', stepId: s.id, detail: why })
    }
    if (s.kind === 'file.edit' && s.params.state === 'present' && !s.params.block.trim()) out.push({ reason: 'empty_block', stepId: s.id })
    if (s.kind === 'file.edit' && /(^|\n)\s*(#|;|\/\/)\s*(BEGIN|END) YODA /.test(s.params.block)) out.push({ reason: 'marker_in_block', stepId: s.id })
    if (s.kind === 'command') {
      const why = commandProblem(s.params.command) ?? (hasHidden(s.params.command) ? 'hidden or right-to-left characters' : null)
      if (why) out.push({ reason: 'command_refused', stepId: s.id, detail: why })
    }
    if (s.kind === 'config.test') {
      if (s.params.tool === 'sshd') {
        // Reading sshd's config is fine; changing it is phase 3 (lock-out guard).
      }
      const why = configTestFileProblem(s.params.tool, s.params.file)
      if (why) out.push({ reason: why === 'needs a file' ? 'config_test_needs_file' : 'config_test_file_not_allowed', stepId: s.id, detail: why })
      tested = true
    }
    if (s.kind === 'service.reload' && !tested) out.push({ reason: 'reload_without_config_test', stepId: s.id })
    out.push(...removeStepProblems(s, plan.steps, plan.origin?.kind ?? null, production))
    out.push(...phase3StepProblems(s, plan.steps))
    if (s.kind === 'reboot' && s.hosts && s.hosts.length !== new Set(s.hosts).size) out.push({ reason: 'duplicate_target', stepId: s.id })
  }
  return out
}

/** A program call from the AI: its own rules, then every refusal a free command has, and the unit rules for systemctl. */
export function programProblem(c: ProgramCall): string | null {
  const own = programCallProblem(c)
  if (own) return own
  if (c.program === 'systemctl') for (const u of c.args.slice(1)) {
    const why = UnitName.safeParse(u).success ? unitProblem(u) : 'a systemd unit name'
    if (why) return why
  }
  return commandProblem([c.program, ...c.args].join(' '))
}

/**
 * Items and programs (1.128.0): only in a plan from a look, which takes no shell line; a folder that was moved aside is
 * finished by code only. `production`: sign-in and audit logs stay, and of the journal the last 90 days.
 */
export function removeStepProblems(s: OpsStep, steps: readonly OpsStep[], origin: 'look' | 'aside' | null, production: boolean): PlanProblem[] {
  const out: PlanProblem[] = []
  const bad = (reason: string, detail?: string) => out.push({ reason, stepId: s.id, ...(detail ? { detail: detail.slice(0, 300) } : {}) })
  if ((LOOK_ONLY_KINDS as readonly string[]).includes(s.kind) && origin !== 'look') bad('only_after_a_look')
  if (origin === 'look' && s.kind === 'command') bad('no_shell_after_a_look')
  if (origin === 'aside' ? s.kind !== 'aside.finish' || steps.length !== 1 : s.kind === 'aside.finish') bad('only_by_yoda')
  switch (s.kind) {
    case 'remove.files':
      if (new Set(s.params.paths).size !== s.params.paths.length) bad('item_twice')
      for (const p of s.params.paths) {
        const why = removeFileProblem(p)
        if (why) bad('item_not_allowed', `${p}: ${why}`)
        else if (production && signInLog(p)) bad('sign_in_log_on_production', p)
      }
      break
    case 'remove.folder': {
      const why = removeFolderProblem(s.params.path)
      if (why) bad('item_not_allowed', `${s.params.path}: ${why}`)
      // What is in it only the runner sees: it refuses there (security review of #296, M1).
      else if (production && signInLog(s.params.path)) bad('sign_in_log_on_production', s.params.path)
      break
    }
    case 'remove.images':
      if (new Set(s.params.ids).size !== s.params.ids.length) bad('item_twice')
      break
    case 'remove.packages':
      if (new Set(s.params.packages).size !== s.params.packages.length) bad('item_twice')
      for (const p of s.params.packages) {
        const why = removePackageProblem(p)
        if (why) bad('item_not_allowed', `${p}: ${why}`)
      }
      break
    case 'journal.trim':
      if (!journalKeepsEnough(production, s.params.keepDays)) bad('journal_too_young_on_production')
      if (steps.some((o) => o !== s && o.kind === 'journal.trim')) bad('item_twice')
      break
    case 'program':
      for (const [c, which] of [[s.params, ''], [s.params.back, 'the way back: ']] as const) {
        const why = c && programProblem(c)
        if (why) bad('program_refused', `${which}${c.program}: ${why}`)
        else if (c && production && programTouchesSignInLogs(c)) bad('sign_in_log_on_production', `${which}${c.program}`)
      }
      break
    case 'aside.finish':
      if (!asideFits(s.params.from, s.params.at) || removeFolderProblem(s.params.from) || (s.params.hash === null && s.params.action !== 'delete')) bad('item_not_allowed')
      else if (production && s.params.action === 'delete' && signInLog(s.params.from)) bad('sign_in_log_on_production', s.params.from)
      break
    case 'command':
      if (production && commandTouchesSignInLogs(s.params.command)) bad('sign_in_log_on_production')
      break
    default:
      break
  }
  // Two steps must not name the same thing, or one inside the other: the dry run of the second would not hold.
  const mine = s.kind === 'remove.files' ? s.params.paths : s.kind === 'remove.folder' ? [s.params.path] : []
  for (const o of steps) {
    if (o === s) break
    const theirs = o.kind === 'remove.files' ? o.params.paths : o.kind === 'remove.folder' ? [o.params.path] : []
    if (mine.some((a) => theirs.some((b) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)))) bad('item_twice')
  }
  return out
}

/** The phase 3 step rules (shapes beyond the schema; core adds the host rules, the runner checks again). */
export function phase3StepProblems(s: OpsStep, steps: readonly OpsStep[]): PlanProblem[] {
  const out: PlanProblem[] = []
  const bad = (reason: string, detail?: string) => out.push({ reason, stepId: s.id, ...(detail ? { detail } : {}) })
  switch (s.kind) {
    case 'compose.pull':
    case 'compose.up': {
      const f = composeFileProblem(s.params.file)
      if (f) bad('compose_file_not_allowed', f)
      const named = s.params.services
      for (const svc of Object.keys(s.params.images ?? {})) if (named && !named.includes(svc)) bad('image_for_other_service', svc)
      break
    }
    case 'compose.mount': {
      const f = composeFileProblem(s.params.file)
      if (f) bad('compose_file_not_allowed', f)
      const m = mountTargetProblem(s.params.source)
      if (m) bad('mount_source_not_allowed', m)
      break
    }
    case 'db.dump': {
      const f = composeFileProblem(s.params.file)
      if (f) bad('compose_file_not_allowed', f)
      break
    }
    case 'storage.mount': {
      const t = mountTargetProblem(s.params.target)
      if (t) bad('mount_target_not_allowed', t)
      const src = mountSourceProblem(s.params.source, s.params.fstype)
      if (src) bad('mount_source_not_allowed', src)
      for (const o of s.params.options) {
        const why = mountOptionProblem(o)
        if (why) bad('mount_option_not_allowed', why)
      }
      if (s.params.fstype === 'cifs' && !s.params.credentialsFile && !s.params.options.includes('guest')) bad('cifs_needs_credentials_file')
      if (s.params.credentialsFile) {
        const why = s.params.fstype === 'cifs' ? credentialsFileProblem(s.params.credentialsFile) : 'only SMB mounts take a credentials file'
        if (why) bad('credentials_file_not_allowed', why)
      }
      if (!NETWORK_FS.includes(s.params.fstype) && s.params.source.startsWith('//')) bad('mount_source_not_allowed')
      if (steps.some((o) => o !== s && o.kind === 'storage.mount' && o.params.target === s.params.target)) bad('duplicate_mount_target')
      break
    }
    case 'storage.format':
      if (steps.some((o) => o !== s && o.kind === 'storage.format' && o.params.device === s.params.device)) bad('duplicate_device')
      break
    case 'ssh.config': {
      if (!s.params.block.trim()) bad('empty_block')
      for (const why of sshdConfigProblems(s.params.block).slice(0, 5)) bad('sshd_setting_not_allowed', why)
      if (steps.some((o) => o !== s && o.kind === 'ssh.config' && o.params.marker === s.params.marker)) bad('duplicate_marker')
      break
    }
    case 'firewall.ufw':
      for (const why of ufwRuleProblems(s.params.rules).slice(0, 5)) bad('firewall_rule_not_allowed', why)
      break
    case 'app.dcm4chee.storage': {
      const f = composeFileProblem(s.params.file)
      if (f) bad('compose_file_not_allowed', f)
      break
    }
    default:
      break
  }
  // The data rule (O10: a dump before a compose upgrade of a stack with data) needs the host's facts: core checks it,
  // and the runner again from the containers it finds.
  return out
}

// ---------------------------------------------------------------------------------------------------------------
// Risk per step and plan (§9), approvals (O4, O7) and batches (O8)
// ---------------------------------------------------------------------------------------------------------------

/** What the risk rules need to know about a target host. */
export type OpsHostContext = {
  assetId: string
  environment: string
  /** Shared (several projects, or no project: the department's). */
  shared: boolean
  holdsPatientData: boolean
  /** 1.128.0: counts as production for AI-written commands and logs (its environment, what runs on it, or until lately). */
  production?: boolean
  /** Yoda never ran a plan on it (a first run is always looked at, §9). */
  firstRun: boolean
  /** Criticality high: a high plan needs one of its owners, or an admin (§9; security review of #210, M6). */
  highCriticality?: boolean
}

export type StepRisk = { stepId: string; risk: OpsRisk; reasons: string[] }

/** A step's hosts: the ones it names, or every target. */
export const stepHosts = (s: Pick<OpsStep, 'hosts'>, targets: readonly string[]): string[] => (s.hosts?.length ? targets.filter((t) => s.hosts!.includes(t)) : [...targets])

/**
 * A step's risk: its base risk, raised to high on production or shared hosts, hosts with patient data, hosts Yoda
 * never ran a plan on, and a manual rollback; raised by the AI when it says so. Never lowered.
 */
export function stepRisk(s: OpsStep, hosts: readonly OpsHostContext[], targets: readonly string[]): StepRisk {
  const reasons: string[] = [`base:${OPS_BASE_RISK[s.kind]}`]
  let risk = OPS_BASE_RISK[s.kind]
  const mine = hosts.filter((h) => stepHosts(s, targets).includes(h.assetId))
  const raise = (r: OpsRisk, why: string) => {
    if (RANK[r] > RANK[risk]) risk = r
    reasons.push(why)
  }
  if (mine.some((h) => h.environment === 'prod')) raise('high', 'production')
  if (mine.some((h) => h.shared || h.environment === 'shared')) raise('high', 'shared_host')
  if (mine.some((h) => h.holdsPatientData)) raise('high', 'patient_data')
  if (mine.some((h) => h.firstRun)) raise('high', 'first_run')
  // Says who must approve a command the AI wrote; the risk itself stays as it was released.
  if (mine.some((h) => h.production)) reasons.push('counts_production')
  if (s.rollback === 'manual') raise('high', 'manual_rollback')
  if (s.kind === 'file.write' || s.kind === 'file.edit') {
    const root = writeRoot(s.params.path)
    if (root && root.risk === 'high') raise('high', root.why)
    if (configLoadsCode(s.kind === 'file.write' ? s.params.content : s.params.block, s.params.path)) raise('high', 'config_loads_code')
  }
  if (s.raiseRisk) raise(s.raiseRisk, 'raised_by_ai')
  return { stepId: s.id, risk, reasons }
}

/** How a plan is approved (O7): the requester confirms (low), one approver (medium), two (high). */
export const ApprovalRule = z.enum(['confirm', 'one', 'two'])
export type ApprovalRule = z.infer<typeof ApprovalRule>

export type PlanRisk = {
  risk: OpsRisk
  steps: StepRisk[]
  rule: ApprovalRule
  /** Medium on development hosts only: the requester may approve their own plan (O7). */
  requesterMayApprove: boolean
  /** Patient-data hosts: one approver must hold OWNER on a project that owns each of them (§9, O15). */
  ownerNeededFor: string[]
  /** High plans on high-criticality hosts: an OWNER of each, or an admin (§9; review of #210, M6). */
  ownerOrAdminNeededFor: string[]
  /** Production (phase 3): inside a change window, unless urgent. */
  windowNeeded: boolean
  /** Every high plan, and every step that is not checked by a dry run, goes to a person who ticks the blast radius. */
  blastRadiusAck: boolean
}

/** The plan's risk (the highest of its steps) and the approvals it needs. */
export function planRisk(plan: Pick<ServerPlanInput, 'steps' | 'targets' | 'unsure'>, hosts: readonly OpsHostContext[]): PlanRisk {
  const steps = plan.steps.map((s) => stepRisk(s, hosts, plan.targets))
  let risk = maxRisk(...steps.map((s) => s.risk))
  // The AI said it is unsure, or a step cannot be dry-run: a person decides, never the requester's one click.
  if (plan.unsure || plan.steps.some((s) => OPS_NOT_CHECKED.includes(s.kind))) risk = maxRisk(risk, 'medium')
  const rule: ApprovalRule = risk === 'high' ? 'two' : risk === 'medium' ? 'one' : 'confirm'
  const dev = hosts.length > 0 && hosts.every((h) => h.environment === 'dev')
  return {
    risk,
    steps,
    rule,
    requesterMayApprove: rule === 'one' && dev,
    ownerNeededFor: hosts.filter((h) => h.holdsPatientData).map((h) => h.assetId),
    ownerOrAdminNeededFor: risk === 'high' ? hosts.filter((h) => h.highCriticality && !h.holdsPatientData).map((h) => h.assetId) : [],
    windowNeeded: hosts.some((h) => h.environment === 'prod' || h.environment === 'shared' || h.shared),
    blastRadiusAck: risk === 'high',
  }
}

/**
 * What needs two people even when the "one admin" setting is on (1.126.0, owner's decisions of 2026-12-25): servers that
 * hold patient data, formatting a disk, and adding archive storage on production and shared servers (an archive holds
 * patient images). Null: an admin may approve their own plan alone while the setting is on. Core adds what only the
 * inventory knows (`NeverAlone`: marked assets on the server, a mark taken off lately).
 * 1.128.0 (owner, 2026-12-26), on production: a command the AI wrote (every free command, and settings that load code) and
 * trimming the journal.
 */
export const TwoPeopleAlways = z.enum(['patient_data', 'patient_data_linked', 'patient_data_address', 'patient_data_lifted', 'patient_data_unlinked', 'storage_format', 'archive_storage', 'ai_command', 'journal'])
export type TwoPeopleAlways = z.infer<typeof TwoPeopleAlways>
export function twoPeopleAlways(plan: { steps: readonly { id: string; kind: string; params?: unknown }[]; ownerNeededFor: readonly string[]; stepRisks: readonly { stepId: string; reasons: readonly string[] }[] }): TwoPeopleAlways | null {
  if (plan.ownerNeededFor.length) return 'patient_data'
  if (plan.steps.some((s) => s.kind === 'storage.format')) return 'storage_format'
  const onShared = (id: string) => plan.stepRisks.some((r) => r.stepId === id && r.reasons.some((x) => x === 'production' || x === 'shared_host'))
  if (plan.steps.some((s) => s.kind === 'app.dcm4chee.storage' && onShared(s.id))) return 'archive_storage'
  const onProduction = (id: string) => plan.stepRisks.some((r) => r.stepId === id && r.reasons.some((x) => x === 'production' || x === 'counts_production'))
  const code = new Set(aloneChecks(plan.steps.filter((s) => s.params) as OpsStep[]).filter((c) => c.kind === 'code').map((c) => c.stepId))
  if (plan.steps.some((s) => (s.kind === 'command' || s.kind === 'program' || code.has(s.id)) && onProduction(s.id))) return 'ai_command'
  return plan.steps.some((s) => s.kind === 'journal.trim' && onProduction(s.id)) ? 'journal' : null
}
/** The same with what it is about: the asset, the links from it to the server (names), and until when. */
export const NeverAlone = z.object({
  reason: TwoPeopleAlways,
  asset: z.object({ id: uuid.nullable(), name: z.string() }).nullable(),
  path: z.array(z.string()),
  until: z.string().nullable(),
})
export type NeverAlone = z.infer<typeof NeverAlone>

/**
 * Steps an admin who approves alone reads and ticks one by one (security review of #294, S3): what a dry run or a list
 * cannot vouch for, word for word. Core refuses the approval when one is not ticked; the plan hash binds the words.
 */
export type AloneCheck = { stepId: string; kind: 'command' | 'ssh' | 'firewall' | 'archive' | 'code' | 'remove'; /** The lines that load code (kind `code`). */ code: string | null }
const ALONE_CHECKS: Partial<Record<OpsStep['kind'], AloneCheck['kind']>> = { command: 'command', 'ssh.config': 'ssh', 'firewall.ufw': 'firewall', 'app.dcm4chee.storage': 'archive', program: 'command', 'remove.files': 'remove', 'remove.folder': 'remove', 'remove.images': 'remove', 'remove.packages': 'remove', 'journal.trim': 'remove', 'aside.finish': 'remove' }
export function aloneChecks(steps: readonly OpsStep[]): AloneCheck[] {
  return steps.flatMap((s): AloneCheck[] => {
    const kind = ALONE_CHECKS[s.kind]
    if (kind) return [{ stepId: s.id, kind, code: null }]
    const text = s.kind === 'file.write' ? s.params.content : s.kind === 'file.edit' && s.params.state === 'present' ? s.params.block : null
    if (text === null || (s.kind !== 'file.write' && s.kind !== 'file.edit') || !configLoadsCode(text, s.params.path)) return []
    return [{ stepId: s.id, kind: 'code', code: codeLines(text, s.params.path) }]
  })
}
/** The lines that load code; the whole text when one goes on over the next lines, so none of the code is left out. */
function codeLines(text: string, path: string): string {
  const lines = text.split('\n')
  const hit = lines.filter((l) => configLoadsCode(l, path))
  const goesOn = (l: string) => /[{<]|\\\s*$/.test(l) || [/'/g, /"/g].some((q) => (l.match(q)?.length ?? 0) % 2) || (webFlavor(path) === 'nginx' && !/;\s*(#.*)?$/.test(l))
  return hit.length && !hit.some(goesOn) && !configLoadsCode(lines.filter((l) => !hit.includes(l)).join('\n'), path) ? hit.join('\n') : text
}

/** The least a reason must say (an urgent start, an approval alone). */
export const OPS_REASON_MIN = 10
/** How long a plan shows that another person turned down an earlier one on its servers. */
export const OPS_REJECTION_SHOWN_DAYS = 7

/** `GET` and `PUT /infra/ops/one-admin` (admins): may an admin approve a server plan they asked for, alone? */
export const OneAdminApproval = z.object({ on: z.boolean() })
export type OneAdminApproval = z.infer<typeof OneAdminApproval>

/**
 * The batches (O8): the canary alone, then 25% of the remaining hosts at most 5 at a time; hosts that share a
 * `cluster:` tag never in the same batch. Deterministic for the same input (the plan hash covers it).
 */
export function planBatches(targets: readonly string[], canary: string | undefined, clusterOf: (assetId: string) => string | null = () => null): string[][] {
  if (!targets.length) return []
  const first = canary && targets.includes(canary) ? canary : targets[0]!
  const rest = targets.filter((t) => t !== first)
  const size = Math.max(1, Math.min(OPS_BATCH_MAX, Math.ceil((rest.length * OPS_BATCH_PERCENT) / 100)))
  const batches: string[][] = [[first]]
  const queue = [...rest]
  while (queue.length) {
    const batch: string[] = []
    const clusters = new Set<string>()
    for (let i = 0; i < queue.length && batch.length < size; ) {
      const c = clusterOf(queue[i]!)
      if (c && clusters.has(c)) {
        i++
        continue
      }
      if (c) clusters.add(c)
      batch.push(queue.splice(i, 1)[0]!)
    }
    batches.push(batch)
  }
  return batches
}

// ---------------------------------------------------------------------------------------------------------------
// The resolved plan (what is hashed, approved, and sent to the runner)
// ---------------------------------------------------------------------------------------------------------------

export const ResolvedPlan = z.object({
  /** The plan row's id: bound into the hash, so an approval for one plan never fits another. */
  planId: uuid,
  goal: z.string(),
  goalTh: z.string(),
  siteId: uuid,
  targets: z.array(uuid),
  batches: z.array(z.array(uuid)),
  pauseBetween: z.enum(['none', 'ask']),
  steps: z.array(OpsStep),
  verify: z.array(OpsCheck),
  expectedDowntime: z.object({ perHost: z.string(), total: z.string() }),
  notes: z.string(),
  unsure: z.boolean(),
  risk: OpsRisk,
  stepRisks: z.array(z.object({ stepId: z.string(), risk: OpsRisk, reasons: z.array(z.string()) })),
  rule: ApprovalRule,
  requesterMayApprove: z.boolean(),
  ownerNeededFor: z.array(uuid),
  ownerOrAdminNeededFor: z.array(uuid).default([]),
  blastRadiusAck: z.boolean(),
  // Phase 3 (optional, so a phase 2 plan's hash stays the same when read again):
  stopOn: ServerPlanInput.shape.stopOn,
  batchMinutes: z.number().int().optional(),
  /** `vm.snapshot`: the Proxmox VM of each host, from the inventory when the plan was proposed. */
  vms: z.record(uuid, z.object({ node: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/), vmid: z.number().int().min(100).max(999_999_999), type: z.enum(['qemu', 'lxc']) })).optional(),
  /** 1.128.0: made after a look (the server that was looked at), or by code for a folder that was moved aside. */
  origin: z.discriminatedUnion('kind', [z.object({ kind: z.literal('look'), sessionId: uuid }), z.object({ kind: z.literal('aside'), asideId: uuid })]).optional(),
  /** 1.128.0: the targets that count as production, so the runner refuses their sign-in logs too. */
  production: z.array(uuid).optional(),
})
export type ResolvedPlan = z.infer<typeof ResolvedPlan>

// ---------------------------------------------------------------------------------------------------------------
// Results the runner reports (per host and step)
// ---------------------------------------------------------------------------------------------------------------

/** `check` (dry run), `run`, `verify` (the plan's checks after the steps), `rollback` (files restored automatically). */
export const OpsPhase = z.enum(['check', 'run', 'verify', 'rollback'])
export type OpsPhase = z.infer<typeof OpsPhase>
export const OpsStepStatus = z.enum(['ok', 'changed', 'failed', 'skipped', 'not_checked'])
export type OpsStepStatus = z.infer<typeof OpsStepStatus>

export const OpsStepResult = z.object({
  assetId: uuid,
  /** The plan's step id; `verify` results use `verify-<n>`, rollbacks `rollback`. */
  stepId: z.string().max(60),
  kind: z.string().max(40),
  phase: OpsPhase,
  status: OpsStepStatus,
  exitCode: z.number().int().nullable(),
  changed: z.boolean().nullable(),
  /** The command as the runner rendered it (file contents replaced by their size), masked. */
  command: z.string().max(8000),
  /** Masked stdout and stderr, cut at `OPS_OUTPUT_MAX`. */
  output: z.string().max(OPS_OUTPUT_MAX + 200),
  /** A unified diff (file steps), masked; lines that look like a secret hidden. */
  diff: z.string().max(OPS_OUTPUT_MAX + 200).nullable(),
  /** Short facts for the card (`14 packages`, `backup /var/backups/yoda/…`). */
  note: z.string().max(500).nullable(),
  /**
   * Check mode: what this step's run must find to go ahead (a file's `sha256:<hex>` or `missing` before it; apt's
   * `install:pkg=ver …; remove:pkg …`). Covered by the dry-run hash and sent back with every batch (review of #210, M1).
   */
  expect: z.string().max(64 * 1024).nullable().default(null),
  /** Run mode, steps that remove something (1.128.0): what it gave back, and what stayed and why. */
  space: StepSpace.nullable().default(null),
  startedAt: z.string(),
  endedAt: z.string(),
})
export type OpsStepResult = z.infer<typeof OpsStepResult>

/** A host's outcome for a dry run or a batch: the phase 1 outcomes, plus `stopped` (stop on failure, or a person). */
export const OpsHostOutcome = z.enum(['ok', 'failed', 'unreachable', 'auth_failed', 'host_key_changed', 'host_key_unconfirmed', 'no_login', 'out_of_scope', 'host_not_authorized', 'sudo_not_authorized', 'no_root', 'stopped', 'skipped', 'base_changed', 'not_back', 'locked_out'])
export type OpsHostOutcome = z.infer<typeof OpsHostOutcome>

export const OpsHostResult = z.object({
  assetId: uuid,
  outcome: OpsHostOutcome,
  error: z.string().max(300).optional(),
  seenFingerprint: z.string().max(100).optional(),
})
export type OpsHostResult = z.infer<typeof OpsHostResult>

// ---------------------------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------------------------

export const ServerPlanStatus = z.enum(['checking', 'check_failed', 'awaiting_approval', 'approved', 'rejected', 'expired', 'running', 'finished', 'cancelled'])
export type ServerPlanStatus = z.infer<typeof ServerPlanStatus>

export const ServerRunStatus = z.enum(['queued', 'running', 'pausing', 'paused', 'stopping', 'stopped', 'done', 'failed'])
export type ServerRunStatus = z.infer<typeof ServerRunStatus>

export const RunHostStatus = z.enum(['waiting', 'running', 'ok', 'failed', 'stopped', 'skipped'])
export type RunHostStatus = z.infer<typeof RunHostStatus>

export const ServerPlanApprovalView = z.object({
  personName: z.string().nullable(),
  decision: z.enum(['confirm', 'approve', 'reject']),
  reason: z.string().nullable(),
  at: z.string(),
  /** 1.126.0: the admin who asked for the plan approved it alone; nobody else checked. */
  alone: z.boolean().default(false),
})

export const OpsHostView = z.object({
  assetId: uuid,
  name: z.string(),
  environment: z.string(),
  batch: z.number().int(),
  canary: z.boolean(),
})

export const DryRunHostView = z.object({
  assetId: uuid,
  outcome: OpsHostOutcome.nullable(),
  error: z.string().nullable(),
  steps: z.array(z.object({ stepId: z.string(), status: OpsStepStatus, note: z.string().nullable(), changed: z.boolean().nullable() })),
})

/** 1.128.0: a second AI's look at a plan from a look: does each step do what it claims? A help only, never an approval. */
export const SecondCheck = z.object({
  state: z.enum(['running', 'done', 'not_run']),
  steps: z.array(z.object({ stepId: z.string().max(60), says: z.enum(['matches', 'does_not_match', 'cannot_tell']) })).max(OPS_MAX_STEPS),
})
export type SecondCheck = z.infer<typeof SecondCheck>

export const ServerPlanView = z.object({
  id: uuid,
  status: ServerPlanStatus,
  requestedByName: z.string().nullable(),
  requestedById: uuid.nullable(),
  siteName: z.string().nullable(),
  plan: ResolvedPlan,
  planHash: z.string(),
  dryRunHash: z.string().nullable(),
  hosts: z.array(OpsHostView),
  dryRun: z.array(DryRunHostView),
  approvals: z.array(ServerPlanApprovalView),
  /** Who still needs to act, in short words for code (`requester_confirm`, `approvers:1`, `owner:<host name>`). */
  waitingFor: z.array(z.string()),
  /** What the person looking may do now (`startUrgent`: start outside the window, a PM of the hosts' projects or an admin). */
  can: z.object({ confirm: z.boolean(), approve: z.boolean(), reject: z.boolean(), start: z.boolean(), recheck: z.boolean(), startUrgent: z.boolean().default(false), approveAlone: z.boolean().default(false) }),
  /** 1.126.0: waiting for approvers, and all who could approve are not enough. Null: enough people, or nothing to approve. */
  tooFew: z.object({ names: z.array(z.string()), cooling: z.array(z.string()) }).nullable().default(null),
  /** 1.126.0, for admins only (null otherwise): the "one admin" setting, and what needs two people whatever it says. */
  oneAdmin: z.object({ on: z.boolean(), never: NeverAlone.nullable() }).nullable().default(null),
  /** 1.128.0: servers of the plan that count as production, and why. */
  production: z.array(ProductionWhy).default([]),
  secondCheck: SecondCheck.nullable().default(null),
  /** 1.128.0: a plan from a look can no longer start, because proposing was turned off. */
  proposingOff: z.boolean().default(false),
  /** 1.126.0: approved alone, and that no longer counts (the setting was turned off since, the person is no longer an admin, or the plan now needs two people). */
  aloneVoid: z.boolean().default(false),
  /** 1.126.0: plans on the same servers another person turned down in the last `OPS_REJECTION_SHOWN_DAYS` days. */
  earlierRejections: z.array(z.object({ planId: uuid, goal: z.string(), goalTh: z.string(), byName: z.string().nullable(), reason: z.string(), at: z.string() })).default([]),
  /** Phase 3: the plan runs only inside its hosts' maintenance windows (§8.3). */
  window: z.object({ needed: z.boolean(), open: z.boolean(), nextOpen: z.string().nullable(), closes: z.string().nullable(), missing: z.array(z.string()) }).optional(),
  /** `storage.format` steps: each approver types the disks' serials (§7.3). */
  serialsNeeded: z.number().int().default(0),
  /**
   * Why this person may not approve though they otherwise could (1.105.0 security re-review R4): `credential_cooling`,
   * their sign-in was set by an administrator from Admin → People within `ACCOUNT_SET_COOLING_DAYS`;
   * `credential_set_by_you` (a one-approver plan, re-review 2 N2), this person set the requester's sign-in in that time.
   * Null otherwise.
   */
  approveBlocked: z.enum(['credential_cooling', 'credential_set_by_you']).nullable().default(null),
  runId: uuid.nullable(),
  expiresAt: z.string().nullable(),
  createdAt: z.string(),
  error: z.string().nullable(),
})
export type ServerPlanView = z.infer<typeof ServerPlanView>

export const RunHostView = z.object({
  assetId: uuid,
  name: z.string(),
  batch: z.number().int(),
  canary: z.boolean(),
  status: RunHostStatus,
  outcome: OpsHostOutcome.nullable(),
  error: z.string().nullable(),
  currentStep: z.string().nullable(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
})
export type RunHostView = z.infer<typeof RunHostView>

export const ServerRunView = z.object({
  id: uuid,
  planId: uuid,
  status: ServerRunStatus,
  goalTh: z.string(),
  goal: z.string(),
  risk: OpsRisk,
  batchIndex: z.number().int(),
  batchCount: z.number().int(),
  hosts: z.array(RunHostView),
  counts: z.object({ ok: z.number().int(), running: z.number().int(), waiting: z.number().int(), failed: z.number().int(), stopped: z.number().int() }),
  startedByName: z.string().nullable(),
  summary: z.string().nullable(),
  summaryAt: z.string().nullable(),
  error: z.string().nullable(),
  createdAt: z.string(),
  finishedAt: z.string().nullable(),
  can: z.object({ pause: z.boolean(), stop: z.boolean(), resume: z.boolean(), summarise: z.boolean() }),
  /** A run waiting for its window: when it (or its next batch) starts. */
  notBefore: z.string().nullable().default(null),
  /**
   * 1.128.0: what the dry run promised, what the removed things took, and by how much the free space of their disks really
   * grew (null: not measured); null: the plan removes nothing.
   */
  space: z.object({ promised: z.number().int(), promisedAtMost: z.boolean(), freed: z.number().int(), measured: z.number().int().nullable(), aside: z.number().int(), skipped: z.number().int(), /** Steps that broke off: more may be gone. */ unsure: z.number().int() }).nullable().default(null),
  /** Started outside the window (§8.3): by whom and why. */
  urgent: z.object({ byName: z.string().nullable(), reason: z.string() }).nullable().default(null),
  /** 1.126.0: the plan was approved by the admin who asked for it, alone. */
  approvedAlone: z.object({ byName: z.string().nullable(), reason: z.string() }).nullable().default(null),
})
export type ServerRunView = z.infer<typeof ServerRunView>

/** `redacted`: a vault manager or admin hid its output and diff after the fact (security review of #210, B3). */
export const RunLogEntry = OpsStepResult.omit({ assetId: true }).extend({ assetId: uuid, hostName: z.string(), seq: z.number().int(), redacted: z.boolean().default(false) })
export type RunLogEntry = z.infer<typeof RunLogEntry>

/** Inputs of the plan routes. */
export const ApprovePlanInput = z.object({
  planHash: z.string().regex(/^[0-9a-f]{64}$/),
  dryRunHash: z.string().regex(/^[0-9a-f]{64}$/),
  /** High-risk plans: "I checked which hosts and services this touches" (§9). */
  blastRadiusAck: z.boolean().default(false),
  /**
   * The digest of the dry-run log rows the approver's page showed (`dryRunLogDigest`): core compares it with the rows
   * it holds, so an approval comes from a page that loaded the whole log (re-review of #210, N6).
   */
  logDigest: z.string().regex(/^[0-9a-f]{64}$/),
  /** `storage.format`: the serials of the disks to format, typed by the approver (not copied from the page). */
  serials: z.array(z.string().trim().max(80)).max(10).default([]),
  /** 1.126.0: "I approve my own plan alone", with the reason and the ids of the steps ticked as read (`aloneChecks`; the "one admin" setting; core checks every condition). */
  alone: z.object({ reason: z.string().trim().min(OPS_REASON_MIN).max(1000), read: z.array(z.string().max(40)).max(OPS_MAX_STEPS).default([]) }).optional(),
})
export type ApprovePlanInput = z.infer<typeof ApprovePlanInput>

/**
 * The digest of a dry run's log rows, as the plan page shows them and as core stores them (same rows, any order). Since
 * 1.128.0 it covers what each row says, not only that it was there: what was approved is what the page showed.
 */
export type DigestRow = Pick<RunLogEntry, 'seq' | 'assetId' | 'stepId' | 'phase' | 'status' | 'command' | 'output' | 'diff' | 'note' | 'expect'>
export async function dryRunLogDigest(rows: readonly DigestRow[]): Promise<string> {
  const text = JSON.stringify([...rows].sort((a, b) => a.seq - b.seq).map((r) => [r.seq, r.assetId, r.stepId, r.phase, r.status, r.command, r.output, r.diff, r.note, r.expect]))
  const d = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('')
}
export const RejectPlanInput = z.object({ reason: z.string().trim().min(1).max(1000) })
/** Starting a plan: inside its window, or now with `urgent` (a PM of the hosts' projects or an admin, with a reason). */
export const StartPlanInput = z.object({ urgent: z.object({ reason: z.string().trim().min(10).max(1000) }).optional() }).default({})
export type StartPlanInput = z.infer<typeof StartPlanInput>
export type RejectPlanInput = z.infer<typeof RejectPlanInput>

/** `infra_ssh_ops_progress`: step results as they finish (the live log), and the runner's sign of life. */
export const OpsProgressInput = z.object({ jobId: uuid, steps: z.array(OpsStepResult).max(20).default([]), current: z.array(z.object({ assetId: uuid, stepId: z.string().max(60) })).max(OPS_MAX_HOSTS).default([]) })
export type OpsProgressInput = z.infer<typeof OpsProgressInput>

/** The catalogue in one paragraph, for the chat's `propose_server_plan` tool. */
export const OPS_STEP_HELP = [
  'apt.update {} (low);',
  'apt.upgrade {packages?: [names]} (medium; held packages stay held, existing config files kept);',
  'apt.full-upgrade {} (high; may remove packages);',
  'apt.hold / apt.unhold {packages} (medium);',
  'file.backup {paths} (low; to /var/backups/yoda/<run>/ on the host);',
  'file.write {path, content, owner?, group?, mode?} (medium; backed up first);',
  'file.edit {path, marker, block, state: present|absent, comment?} (medium; a block between "# BEGIN YODA <marker>" and "# END YODA <marker>");',
  'config.test {tool: nginx|caddy|haproxy|apache|sshd|compose, file?} (low);',
  'service.reload {unit} (medium; needs a config.test before it);',
  'service.restart {unit} (high);',
  'reboot {} (high; one host at a time, waits up to 10 minutes for SSH);',
  'command {command, asRoot?} (always high; refused when it reads secrets, deletes recursively, formats disks, touches SSH, the firewall or accounts).',
  'Each step: id, kind, params, title, titleTh, why, rollback (none-needed | restore-files | manual), hosts? (a subset of targets), raiseRisk?, raiseReason?.',
  'compose.pull {file, services?, images?: {service: "name:tag"}} (low; no restart);',
  'compose.up {file, services?, images?: {service: "name:tag"}, waitSeconds?} (high; sets the pinned images in the compose file, backed up, then up -d and waits for health; rollback: previous-images puts the old file and images back when health fails; a stack with a database needs db.dump of each data service first, and vm.snapshot when the host is a Proxmox VM);',
  'compose.mount {file, service, source (a mounted folder under /mnt, /srv or /data), target (folder in the container), readOnly?} (high; adds a volumes entry, a later compose.up applies it);',
  'db.dump {file, service, engine: postgres|mysql|mariadb|openldap} (low; dump to the backup folder on the host, never to Yoda);',
  'vm.snapshot {} (low; a Proxmox snapshot of the host\'s VM);',
  'storage.mount {source: UUID=…|/dev/disk/by-id/…|host:/export|//host/share, target (new folder under /mnt, /srv or /data), fstype: ext4|xfs|nfs|nfs4|cifs, options?, credentialsFile? (cifs)} (high; fstab with nofail, mount, write test; never moves or deletes data);',
  'storage.format {device: /dev/disk/by-id/…, serial, fstype: ext4|xfs, label?} (high; an empty disk only; approvers type the serial);',
  'ssh.config {marker, block} (high; an sshd drop-in, sshd -t, reload, lock-out guard; hardening settings only);',
  'firewall.ufw {rules: [{action: allow|deny|reject|limit, port, proto?, from?, delete?}], enable?} (high; lock-out guard; never closes the SSH port);',
  'app.dcm4chee.storage {file (the archive compose file), service? (default arc), storageId, path (in the archive container), aeTitle?, writeStorage?, device?, port?} (high; adds a storage descriptor through the archive\'s config API; never removes or moves studies).',
  'Plan: stopOn? ("first-failure" or {maxFailPercent ≤ 10}, never on high-risk plans), batchMinutes? (a batch that would end past the window does not start).',
  'Production and shared hosts: two approvers and a maintenance window. Patient-data hosts: every change high, the host\'s owner approves, no free command at all, verify only with service and compose health, dicom.echo and dcm4chee.version.',
  'verify (after all steps, per host): service.active {unit}, no-new-failed-units {}, port.listening {port}, compose.healthy {file, services?}, dicom.echo {port?, calledAe, callingAe?}, dcm4chee.version {port?, device?, expect?}, http.check {port, tls?, serverName?, path?, expectStatus, headers?}, tls.minimum {port?, serverName?, minimum?}.',
].join(' ')

const PHASE3_STEPS: readonly string[] = ['compose.pull', 'compose.up', 'compose.mount', 'db.dump', 'vm.snapshot', 'storage.mount', 'storage.format', 'ssh.config', 'firewall.ufw', 'app.dcm4chee.storage']
const PHASE3_CHECKS: readonly string[] = ['compose.healthy', 'dicom.echo', 'dcm4chee.version', 'http.check', 'tls.minimum']

/**
 * The oldest runner that may run this plan: phase 3 steps, checks and settings (`stopOn`, `batchMinutes`, `vms`) need a
 * phase 3 runner; an older one would not know them (and its hash of the plan would not match: it refuses the job).
 */
export function opsRunnerVersionFor(plan: Pick<ResolvedPlan, 'steps' | 'verify' | 'stopOn' | 'batchMinutes' | 'vms' | 'origin' | 'production'>): string {
  if (plan.origin || plan.production) return OPS_REMOVE_RUNNER_VERSION
  const phase3 = plan.steps.some((s) => PHASE3_STEPS.includes(s.kind)) || plan.verify.some((c) => PHASE3_CHECKS.includes(c.kind)) || plan.stopOn !== undefined || plan.batchMinutes !== undefined || plan.vms !== undefined
  return phase3 ? INFRA_SSH_OPS3_RUNNER_VERSION : INFRA_SSH_OPS_RUNNER_VERSION
}
