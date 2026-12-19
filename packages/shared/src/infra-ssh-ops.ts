import { z } from 'zod'
import { findSecret } from './infra.js'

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
export const INFRA_SSH_OPS_RUNNER_VERSION = '1.103.0'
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
/** The largest file a `file.write` may carry, and the largest block a `file.edit` may insert. */
export const OPS_FILE_MAX = 64 * 1024
export const OPS_BLOCK_MAX = 16 * 1024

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
}

/** Steps a dry run cannot check (§9: "anything a dry run could not check" always goes to a person). */
export const OPS_NOT_CHECKED: readonly OpsStepKind[] = ['command', 'reboot']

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
  /** How this step is undone: nothing to undo, restore the files it changed (automatic for file steps), or by hand (raises the risk to high). */
  rollback: z.enum(['none-needed', 'restore-files', 'manual']).default('none-needed'),
  /** The AI may make a step riskier, never safer (§9). */
  raiseRisk: z.enum(['medium', 'high']).optional(),
  raiseReason: z.string().trim().max(500).optional(),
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
])
export type OpsStep = z.infer<typeof OpsStep>
export type OpsStepInput = z.input<typeof OpsStep>

/** Checks after all steps, per host (§7.2 `verify`, the phase 2 part). */
export const OpsCheck = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('service.active'), unit: UnitName }),
  /** No unit failed that had not failed before the run. */
  z.object({ kind: z.literal('no-new-failed-units') }),
  z.object({ kind: z.literal('port.listening'), port: z.number().int().min(1).max(65535) }),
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

/** Config lines that make nginx or Caddy run code they load: such a write is high. */
const CONFIG_RUNS_CODE = /^\s*(load_module|perl_modules|perl_require|perl_set|perl|lua_[a-z_]*by_lua[a-z_]*|js_import|exec)\b/m

/**
 * Config lines a plan may not write at all (re-review of #210, N1), whatever its approvals: the server's root process
 * opens these paths, so they must stay in the server's own folders; `user` would run the workers as root; `root` and
 * `alias` must not serve system folders; `include` stays in the web server folders. Arguments with variables or
 * anything but a plain path are refused too. Defence in depth: every web server config write is already high.
 */
const LOG_DIRS = /^\/(var\/log\/(nginx|caddy|apache2|httpd|haproxy)|run|var\/run|var\/cache\/nginx|var\/lib\/nginx)\//
/** Folders a site may be served from: the packaged web roots, or a site's own folder under /var/www, /srv or /opt. */
const SERVE_DIRS = /^\/(var\/www|usr\/share\/nginx|usr\/share\/caddy|srv\/[A-Za-z0-9._-]+|opt\/[A-Za-z0-9._-]+)(\/|$)/
const KEY_DIRS = /^\/etc\/(nginx|caddy|apache2|httpd|haproxy|ssl|letsencrypt)\//
const INCLUDE_DIRS = /^\/etc\/(nginx|caddy|apache2|httpd|haproxy)\//
export function configDirectiveProblem(text: string): string | null {
  // Comments off; a directive may span lines, so the text is read as one stream of words.
  const body = text.replace(/#[^\n]*/g, ' ')
  const arg = (name: string) => [...body.matchAll(new RegExp(`(?:^|[;{}\\s])${name}\\s+("[^"]*"|'[^']*'|[^\\s;{}]+)`, 'g'))].map((m) => m[1]!.replace(/^["']|["']$/g, ''))
  const plainPath = (v: string) => /^\/[A-Za-z0-9._@+/-]*$/.test(v) && !v.split('/').includes('..')
  for (const name of ['user', 'User', 'uid', 'group', 'Group', 'gid']) if (arg(name).some((v) => v === 'root' || v === '0')) return `${name} root: the workers keep the packaged user`
  for (const name of ['access_log', 'error_log', 'pid', 'lock_file', '[a-z_]*_temp_path', 'output\\s+file', 'ErrorLog', 'CustomLog', 'PidFile', 'TransferLog']) {
    for (const v of arg(name)) {
      if (v === 'off' || v === 'stderr' || v === 'stdout' || v === 'discard' || v.startsWith('syslog:') || v === '/dev/stderr' || v === '/dev/stdout') continue
      if (!plainPath(v) || !LOG_DIRS.test(v)) return `${name.replace(/\\s\+/g, ' ')} ${v}: log, pid and temp paths stay under /var/log/<server>/ or /run/`
    }
  }
  for (const name of ['root', 'alias', 'DocumentRoot']) {
    for (const v of arg(name)) {
      if (!plainPath(v) || !SERVE_DIRS.test(v)) return `${name} ${v}: serve a site's own folder (/var/www, /usr/share/nginx, /srv/<site>, /opt/<site>)`
    }
  }
  for (const v of arg('include').concat(arg('Include'), arg('IncludeOptional'), arg('import'))) {
    if (v.startsWith('/') && !INCLUDE_DIRS.test(v)) return `include ${v}: only files in the web server folders`
  }
  for (const v of arg('ssl_certificate_key').concat(arg('ssl_password_file'), arg('ssl_certificate'), arg('ssl_trusted_certificate'), arg('auth_basic_user_file'))) {
    if (!plainPath(v) || !KEY_DIRS.test(v)) return `${v}: keys and password files stay under /etc/<server>, /etc/ssl or /etc/letsencrypt`
  }
  return null
}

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
])
export function unitProblem(unit: string): string | null {
  const m = /^(.+?)(\.[a-z]+)?$/.exec(unit)!
  if (m[2] && m[2] !== '.service') return 'only services (not targets, sockets, mounts or other units)'
  const base = m[1]!.replace(/@.*$/, '').toLowerCase()
  if (LOCKOUT_UNITS.has(base)) return 'SSH, network, firewall and core system services are phase 3 (lock-out guard)'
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
const SECRET_IDENT = /(^|[^A-Za-z0-9])[A-Za-z0-9_.-]*(pass|pw|auth|key)([^A-Za-z0-9_]|$)/i
const NOT_SECRET = /\b(proxy|fastcgi|uwsgi|scgi|grpc|memcached)_pass(_[a-z_]+)?\b|\bkey_zone\b|\bkeepalive\w*/gi
const URL_PASSWORD = /[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^@\s/]+@/i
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
 * requester read it verbatim on the plan page before approving (runbook §8l).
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
  return out
}

/** A plan problem in short words for code, with the step it is about (no value ever). */
export type PlanProblem = { reason: string; stepId?: string; detail?: string }

/**
 * Checks a plan against the catalogue's own rules (no database): secrets, refused commands, protected paths, a reload
 * only after a config test, unique step ids, hosts a step names are targets. Core adds the host rules.
 */
export function planProblems(plan: ServerPlanInput): PlanProblem[] {
  const out: PlanProblem[] = []
  const ids = new Set<string>()
  const targets = new Set(plan.targets)
  if (targets.size !== plan.targets.length) out.push({ reason: 'duplicate_target' })
  if (plan.canary && !targets.has(plan.canary)) out.push({ reason: 'canary_not_a_target' })
  for (const t of [plan.goal, plan.goalTh, plan.notes, plan.expectedDowntime.perHost, plan.expectedDowntime.total]) {
    if (findSecret(t)) out.push({ reason: 'secret_in_plan' })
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
      const bad = configDirectiveProblem(text)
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
      const why = commandProblem(s.params.command)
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
    if (s.kind === 'reboot' && s.hosts && s.hosts.length !== new Set(s.hosts).size) out.push({ reason: 'duplicate_target', stepId: s.id })
  }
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
  if (s.rollback === 'manual') raise('high', 'manual_rollback')
  if (s.kind === 'file.write' || s.kind === 'file.edit') {
    const root = writeRoot(s.params.path)
    if (root && root.risk === 'high') raise('high', root.why)
    if (CONFIG_RUNS_CODE.test(s.kind === 'file.write' ? s.params.content : s.params.block)) raise('high', 'config_loads_code')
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
    windowNeeded: hosts.some((h) => h.environment === 'prod'),
    blastRadiusAck: risk === 'high',
  }
}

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
  startedAt: z.string(),
  endedAt: z.string(),
})
export type OpsStepResult = z.infer<typeof OpsStepResult>

/** A host's outcome for a dry run or a batch: the phase 1 outcomes, plus `stopped` (stop on failure, or a person). */
export const OpsHostOutcome = z.enum(['ok', 'failed', 'unreachable', 'auth_failed', 'host_key_changed', 'host_key_unconfirmed', 'no_login', 'out_of_scope', 'host_not_authorized', 'sudo_not_authorized', 'no_root', 'stopped', 'skipped', 'base_changed', 'not_back'])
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
  /** What the person looking may do now. */
  can: z.object({ confirm: z.boolean(), approve: z.boolean(), reject: z.boolean(), start: z.boolean(), recheck: z.boolean() }),
  /**
   * Why this person may not approve though they otherwise could (1.104.0 security re-review R4): `credential_cooling`,
   * their sign-in was set by an administrator from Admin → People within `ACCOUNT_SET_COOLING_DAYS`. Null otherwise.
   */
  approveBlocked: z.enum(['credential_cooling']).nullable().default(null),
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
})
export type ApprovePlanInput = z.infer<typeof ApprovePlanInput>

/** The digest of a dry run's log rows, as the plan page shows them and as core stores them (same rows, any order). */
export async function dryRunLogDigest(rows: readonly { seq: number; assetId: string; stepId: string; phase: string }[]): Promise<string> {
  const text = [...rows]
    .sort((a, b) => a.seq - b.seq)
    .map((r) => `${r.seq} ${r.assetId} ${r.stepId} ${r.phase}`)
    .join('\n')
  const d = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)))
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('')
}
export const RejectPlanInput = z.object({ reason: z.string().trim().min(1).max(1000) })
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
  'verify (after all steps, per host): service.active {unit}, no-new-failed-units {}, port.listening {port}.',
].join(' ')
