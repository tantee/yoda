import { z } from 'zod'

/**
 * What a plan written after a look may remove or run (1.128.0, docs/design/2026-12-25-ai-server-investigation.md §5): items
 * listed one by one, and a program with its arguments. No rule here says what is worth removing; they say what may never be
 * named, and how a thing is known to be the same thing at the run. Core and the runner both apply them.
 */

/** The runner version that runs plans from a look and finishes folders that were moved aside. */
export const OPS_REMOVE_RUNNER_VERSION = '1.128.0'
export const REMOVE_MAX_FILES = 50
export const REMOVE_MAX_IMAGES = 30
export const REMOVE_MAX_PACKAGES = 50
/** Archived journal files one step removes, the oldest first. */
export const REMOVE_MAX_JOURNAL = 200
export const REMOVE_MAX_ENTRIES = 50_000
/** A plan from a look is made at most this long after it, and one with a `program` step is good for this long. */
export const LOOK_PLAN_HOURS = 4
/** Logs younger than this are pointed out, everywhere. */
export const LOG_KEEP_DAYS = 90
/** A server that was production still counts for this long after its environment was changed. */
export const PRODUCTION_WAIT_DAYS = 7
/** After this long somebody is reminded of a folder that was only moved aside. */
export const ASIDE_REMIND_DAYS = 7

/** Characters that show nothing or turn the reading direction: a command could read differently from what it is. */
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0]|[\u{e0000}-\u{e0fff}]/gu
export const hasHidden = (text: string): boolean => text.search(HIDDEN) >= 0
export const withoutHidden = (text: string): string => text.replace(HIDDEN, '')

const FullPath = z
  .string()
  .max(400)
  .regex(/^\/[A-Za-z0-9._@+/-]*[A-Za-z0-9._@+-]$/, 'a full path (letters, digits, . _ @ + - and /)')
  .refine((p) => !p.split('/').some((s) => s === '..' || s === '.') && !p.includes('//'), 'no "..", "." or "//" in the path')
const PackageOnly = z.string().regex(/^[a-z0-9][a-z0-9+.-]{0,99}(:[a-z0-9-]{1,20})?$/, 'a package name')
export const ImageId = z.string().regex(/^sha256:[0-9a-f]{64}$/, 'a full image id (sha256:…)')
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/)

export const ProgramCall = z
  .object({
    program: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._+-]{0,60}$/, 'the name of a program, without its folder'),
    args: z.array(z.string().min(1).max(500)).max(40).default([]),
  })
  .strict()
export type ProgramCall = z.infer<typeof ProgramCall>

export const RemoveFilesParams = z.object({ paths: z.array(FullPath).min(1).max(REMOVE_MAX_FILES) }).strict()
/** `now: false`: only moved aside (frees nothing yet, and can be put back). */
export const RemoveFolderParams = z.object({ path: FullPath, now: z.boolean() }).strict()
export const RemoveImagesParams = z.object({ ids: z.array(ImageId).min(1).max(REMOVE_MAX_IMAGES) }).strict()
export const RemovePackagesParams = z.object({ packages: z.array(PackageOnly).min(1).max(REMOVE_MAX_PACKAGES) }).strict()
export const JournalTrimParams = z.object({ keepDays: z.number().int().min(1).max(3650) }).strict()
/** `back`: how to undo it, shown and hashed, never run by itself. */
export const ProgramParams = ProgramCall.extend({ asRoot: z.boolean().default(true), back: ProgramCall.nullable() }).strict()
/**
 * Written by code only, from the server page's list of folders that were moved aside. `hash: null`: a removal broke off, so
 * nobody knows what is left; the dry run lists that, and only deleting it is possible.
 */
export const AsideFinishParams = z.object({ from: FullPath, at: FullPath, hash: Sha256.nullable(), entries: z.number().int().min(0), action: z.enum(['delete', 'restore']) }).strict()

export const LOOK_ONLY_KINDS = ['remove.files', 'remove.folder', 'remove.images', 'remove.packages', 'journal.trim', 'program'] as const
export const REMOVE_KINDS: readonly string[] = ['remove.files', 'remove.folder', 'remove.images', 'remove.packages', 'journal.trim', 'aside.finish']

// --- logs ---------------------------------------------------------------------------------------------------------------

/** A folder for logs: `log`, `logs`, `web-logs`, and what central log servers use (`syslog`, `rsyslog`, `syslog-ng`). */
const LOG_FOLDER = '(([^/]*[._-])?logs?|r?syslog(-ng)?)'
/**
 * A sign-in or audit log by its name and place, its rotated copies too; the journal holds the same records. Written so that
 * `grep -iE` reads it like JavaScript does: the runner finds them in a folder with the same words (security review of #296, M1).
 */
export const SIGN_IN_LOG = [
  '/(var|run)/log/(audit|journal|sudo-io)(/|$)',
  '/(([^/]*[._-])?(auth|audit|sshd)\\.log|wtmp|btmp|utmp|lastlog2?|faillog|tallylog|wtmpdb)([._-][^/]*)?$',
  `/(var/backups|${LOG_FOLDER})/(.*/)?(secure|sudo(-io)?|auditd?)([._-][^/]*)?$`,
  `/${LOG_FOLDER}/(.*/)?(auditd?|sudo-io)/`,
].join('|')
/** A log: by its name, or because it lies in a folder for logs. */
export const ANY_LOG = `\\.log([._-][^/]*)?$|/${LOG_FOLDER}/`
const SIGN_IN = new RegExp(SIGN_IN_LOG, 'i')
const LOG = new RegExp(ANY_LOG, 'i')
export const signInLog = (path: string): boolean => SIGN_IN.test(path)
export const isLog = (path: string): boolean => LOG.test(path)
/** On production only entries older than `LOG_KEEP_DAYS` go (owner, 2026-12-26), and never without two approvers (`twoPeopleAlways`). */
export const journalKeepsEnough = (production: boolean, keepDays: number): boolean => !production || keepDays >= LOG_KEEP_DAYS
/** A free command on production that names a sign-in log beside something that writes or removes (a second layer; two people read it). */
export function commandTouchesSignInLogs(command: string): boolean {
  if (/--va\w*|--ro\w*|\blogrotate\b|\bsystemd-tmpfiles\b|journald/.test(command)) return true
  if (!/\b(rm|unlink|mv|cp|tee|truncate|shred|gzip|xz|bzip2|zstd|ln|sed|install|rsync|dd|find|xargs)\b|>/.test(command)) return false
  return (command.match(/\/[^\s'"`;|&<>()]*/g) ?? []).some((p) => signInLog(p) || /^\/var\/log\/?([^/]*[*?[{].*)?$/.test(p))
}

// --- files and folders ---------------------------------------------------------------------------------------------------

const SYSTEM = /^\/(etc|usr|bin|sbin|lib|lib32|lib64|libx32|boot|proc|sys|dev|run|var\/run|var\/lock|var\/lib|var\/spool|var\/backups\/yoda|lost\+found)(\/|$)/
/** Live data and disk images: never by this way. */
const DATA_NAME = /(^|\/)(PG_VERSION|ibdata\d*|ib_logfile\d*|ibtmp\d*|WiredTiger[^/]*|DICOMDIR|swapfile|swap\.img|[^/]*\.(ibd|frm|myd|myi|mdf|ldf|ndf|sqlite3?|db|wt|mdb|dcm|qcow2|vmdk|vdi|vhdx?|img|raw|rdb|aof))$/i
const BACKUP_NAME = /(^|\/)([^/]*\.(sql|dump|bak|backup|bkp)([._-][^/]*)?|[^/]*(backup|dump)[^/]*)$/i

export function removeFileProblem(path: string): string | null {
  if (/^\/var\/lib\/systemd\/coredump\/[^/]+$/.test(path)) return null
  if (SYSTEM.test(path)) return 'a system folder, or a folder where programs keep their data'
  if (/^\/(var|run)\/log\/journal(\/|$)/.test(path)) return 'the journal: use journal.trim'
  if (/(^|\/)\.ssh(\/|$)|\/\.yoda-aside-/.test(path)) return 'not a file a plan removes'
  if (path.split('/').length < 3) return 'a file at the top of the disk'
  if (DATA_NAME.test(path)) return 'looks like live data or a disk image'
  return null
}
export const FOLDER_ROOTS = ['/opt', '/srv', '/var/cache'] as const
export function removeFolderProblem(path: string): string | null {
  const root = FOLDER_ROOTS.find((r) => path.startsWith(`${r}/`))
  if (!root) return `only below ${FOLDER_ROOTS.join(', ')}`
  if (path.slice(root.length + 1).split('/').length < 2) return `at least two levels below ${root}`
  if (path.includes('/.yoda-aside-')) return 'already moved aside: use the list on the server page'
  if (/(^|\/)\.(ssh|git)(\/|$)/.test(path)) return 'not a folder a plan removes'
  return null
}
/** Where a folder waits: beside where it was, in a folder only root enters. The run and step make the name. */
export const asideFolder = (path: string, runId: string, stepId: string): string => `${path.slice(0, path.lastIndexOf('/'))}/.yoda-aside-${runId.slice(0, 8)}-${stepId}`
export const asidePath = (path: string, runId: string, stepId: string): string => `${asideFolder(path, runId, stepId)}/${path.slice(path.lastIndexOf('/') + 1)}`
/** Is `at` a place this file names for `from`? */
export const asideFits = (from: string, at: string): boolean => {
  const parent = from.slice(0, from.lastIndexOf('/'))
  const rest = at.startsWith(`${parent}/`) ? at.slice(parent.length + 1).split('/') : []
  return rest.length === 2 && /^\.yoda-aside-[0-9a-f]{8}-[a-z0-9][a-z0-9-]{0,39}$/.test(rest[0]!) && rest[1] === from.slice(from.lastIndexOf('/') + 1)
}

/** Packages that keep the server reachable, running or accountable. */
const KEEP_PACKAGE =
  /^(openssh-.*|ssh|sudo|systemd.*|libsystemd.*|udev|init|dbus.*|libc6|libc-bin|bash|dash|coreutils|util-linux|passwd|login|libpam.*|apt|dpkg|perl-base|python3-minimal|ifupdown.*|netplan.*|network-manager|isc-dhcp-client|dhcpcd.*|cloud-init|grub.*|shim.*|initramfs-tools.*|ufw|nftables|iptables.*|firewalld|fail2ban|auditd|rsyslog|sssd.*|libnss.*|open-iscsi|multipath-tools|lvm2|mdadm|cryptsetup.*|wireguard.*|openvpn|tailscale|qemu-guest-agent|open-vm-tools|yoda.*|linux-(image|generic|virtual|server|headers-generic|image-generic|image-amd64|image-arm64|image-virtual))$/
export const removePackageProblem = (name: string): string | null => (KEEP_PACKAGE.test(name.replace(/:.*$/, '')) ? 'it keeps the server reachable, running or accountable' : null)

// --- a program and its arguments ------------------------------------------------------------------------------------------

const set = (s: string) => new Set(s.split(/\s+/).filter(Boolean))
const REMOVES: Record<string, string> = {
  ...Object.fromEntries([...set('rm unlink rmdir shred wipe srm trash tmpreaper tmpwatch')].map((p) => [p, 'removes things: list them in remove.files or remove.folder'])),
  ...Object.fromEntries([...set('truncate dd fallocate tee install rsync cpio patch')].map((p) => [p, 'can overwrite files without saying which'])),
  logrotate: 'decides at run time which logs go: list them in remove.files',
  'systemd-tmpfiles': 'decides at run time what goes: list it in remove.files or remove.folder',
  ...Object.fromEntries([...set('dropdb dropuser mysqladmin sqlite3 redis-cli mongo mongosh postsuper lvremove vgremove pvremove lvreduce blkdiscard')].map((p) => [p, 'can delete data for good: a person does this by hand'])),
  ...Object.fromEntries([...set('ip ifconfig ifup ifdown route nmcli networkctl')].map((p) => [p, 'can cut the server off the network'])),
  gpasswd: 'changes who may do what: a person does this by hand',
}
/** Of `zfs` and `zpool`: what takes data away. */
const ZFS_LOSES = set('destroy rollback labelclear remove detach offline export split receive recv')
const STARTS = set(
  'sh bash dash zsh ksh mksh ash csh tcsh fish busybox toybox env xargs find fd awk gawk mawk nawk sed ed ex vi vim nvim emacs nano less more man tar zip unzip 7z git make cmake ssh scp sftp telnet ftp curl wget nc ncat socat openssl sudo su doas runuser setpriv capsh chroot unshare nsenter systemd-run systemd-nspawn machinectl setsid nohup timeout time nice ionice chrt taskset stdbuf flock watch parallel at batch crontab cron start-stop-daemon run-parts strace ltrace gdb script screen tmux expect perl ruby node nodejs php lua tclsh java go cargo npm npx yarn pip pip3 gem composer podman nerdctl ctr crictl kubectl helm docker-compose ansible puppet chef-client salt-call ld.so ldconfig nginx apache2 apache2ctl apachectl httpd caddy haproxy php-fpm service init telinit initctl mount umount modprobe insmod rmmod kexec debugfs dpkg-reconfigure update-alternatives update-rc.d update-initramfs update-grub sort split psql mysql mariadb certbot acme.sh rundeck mail sendmail',
)
const PACKAGES = set('apt apt-get aptitude dpkg dnf yum rpm zypper apk snap flatpak pacman')
const KILLS = set('kill pkill killall killall5 skill fuser')
/** Programs that change files: only outside the system's folders, by full path, never over an existing file. */
const FILES = set('cp mv ln mkdir touch chmod chown chgrp gzip gunzip bzip2 bunzip2 xz unxz zstd unzstd setfacl chattr')
const DOCKER = set('start stop restart pause unpause tag pull')
const SYSTEMCTL = set('start restart reload try-restart reset-failed daemon-reload')
/**
 * Their options, whole: anything else is refused, so that no path hides behind a letter (`-t/etc/cron.d`) and nothing goes
 * recursive or forced (security review of #296, S1). The letters may stand together (`-pv`).
 */
const FILE_LETTERS: Record<string, string> = {
  cp: 'nvpdPLTsl', mv: 'nvT', ln: 'snvPLT', mkdir: 'pv', touch: 'acmh', chmod: 'cv', chown: 'cvh', chgrp: 'cvh', chattr: 'iav',
  gzip: 'kvdqn1-9', gunzip: 'kvqn', bzip2: 'kvdq1-9', bunzip2: 'kvq', xz: 'kvdq0-9', unxz: 'kvq', zstd: 'kvdq0-9', unzstd: 'kvq',
}
const FILE_WORDS = /^--(no-clobber|verbose|parents|symbolic|keep|decompress|quiet|no-dereference|no-target-directory|mode=0?[0-7]{3})$/
const fileOption = (name: string, o: string) => (FILE_WORDS.test(o) && !(name === 'cp' && o === '--parents')) || new RegExp(`^-[${FILE_LETTERS[name] ?? 'v'}]+$`).test(o)
/** Plain printable characters without the ones a shell or a program's own pattern would read. */
const PLAIN = /^[A-Za-z0-9 ._@%+=:,/-]+$/

/** Why this call is refused, or null. A help for the AI; what protects is that no shell runs it and that people read it. */
export function programCallProblem(c: ProgramCall): string | null {
  const name = c.program.toLowerCase()
  const bad = c.args.find((a) => !PLAIN.test(a))
  if (bad !== undefined) return 'an argument holds a character that is not allowed: no wildcards, quotes, $, pipes, redirects or hidden characters'
  if (REMOVES[name]) return REMOVES[name]!
  if (STARTS.has(name) || /^(python|pypy|ld-)[\w.-]*$|^mkfs|^docker-/.test(name)) return 'runs other programs or scripts, so what runs could not be read here'
  if (PACKAGES.has(name)) return 'package changes have their own steps: remove.packages, apt.upgrade, apt.hold'
  if (KILLS.has(name)) return 'a process number may belong to something else by then: use service.restart'
  if (c.args.some((a) => a.split(/[/=]/).includes('..'))) return 'no ".." in a path'
  if (name === 'docker') return DOCKER.has(c.args[0] ?? '') ? null : 'of docker only start, stop, restart, pause, unpause, tag and pull: images go with remove.images'
  if (name === 'journalctl' && c.args.some((a) => /^--(va|ro|se|re|sm|fl|sy)/.test(a))) return 'changes the journal: use journal.trim to trim it'
  if (/^(zfs|zpool)$/.test(name) && c.args.some((a) => ZFS_LOSES.has(a))) return 'can delete data for good: a person does this by hand'
  if (name === 'systemctl') {
    if (!SYSTEMCTL.has(c.args[0] ?? '')) return 'of systemctl only start, restart, reload, try-restart, reset-failed and daemon-reload'
    if (c.args.slice(1).some((a) => a.startsWith('-'))) return 'systemctl without options'
    if (c.args.some((a) => /^(logrotate|systemd-tmpfiles)/.test(a))) return 'decides at run time what goes: list it in remove.files or remove.folder'
  }
  if (name === 'sysctl' && c.args.some((a) => /kernel[./](modprobe|core_pattern|hotplug|poweroff_cmd)|^-[a-zA-Z]*[pf]|^--(load|system)/.test(a))) return 'a kernel setting that starts a program'
  if (FILES.has(name)) {
    const options = c.args.filter((a) => a.startsWith('-'))
    const odd = options.find((o) => !fileOption(name, o))
    if (odd) return `not with ${odd.slice(0, 60)}: nothing recursive or forced, and no path in an option`
    if ((name === 'cp' || name === 'mv') && !options.some((o) => o === '--no-clobber' || /^-[a-zA-Z]*n/.test(o))) return `${name} needs -n, so it overwrites nothing`
    const plain = c.args.filter((a) => !a.startsWith('-')).slice(/^ch(mod|own|grp)$/.test(name) ? 1 : 0)
    for (const p of plain) {
      if (!FullPath.safeParse(p).success) return 'files by their full path'
      if (SYSTEM.test(p) || /(^|\/)\.ssh(\/|$)|^\/root(\/|$)/.test(p)) return 'changes a system folder'
    }
  }
  return null
}
/**
 * Does a program name a sign-in log, or a folder that holds them all? Gzip of one replaces it, for instance. A path may stand
 * behind an option (`-f/var/log/…`), after `=`, `,` or `:`, or without its first `/`: a program starts in `/`.
 */
export const programTouchesSignInLogs = (c: ProgramCall): boolean =>
  c.args
    .flatMap((a) => a.split(/[=,: ]/))
    .flatMap((a) => [...(a.includes('/') ? [a.slice(a.indexOf('/'))] : []), `/${a}`])
    .map((p) => `/${p.split('/').filter((x) => x && x !== '.').join('/')}`)
    .some((p) => signInLog(p) || /^\/(var(\/log)?|run\/log)$/.test(p))
export const programText = (c: ProgramCall): string => [c.program, ...c.args.map((a) => (/ /.test(a) ? `"${a}"` : a))].join(' ')

/** Of the logs in a folder this many are named; all are counted. */
export const SEEN_LOG_NAMES = 8

// --- what the dry run found (the step's `expect`) ----------------------------------------------------------------------------

const Bytes = z.number().int().min(0)
export const SeenFile = z.object({ path: z.string().max(400), identity: z.string().max(200), bytes: Bytes, mtime: z.number().int() }).strict()
export type SeenFile = z.infer<typeof SeenFile>
/** Logs in a folder: how many, and some of their full names (security review of #296, M1). */
const SeenLogs = z.object({ count: z.number().int().min(0), names: z.array(z.string().max(300)).max(SEEN_LOG_NAMES) }).strict()
const SeenFolder = z.object({ path: z.string().max(400), hash: Sha256, entries: z.number().int().min(0), bytes: Bytes, mtime: z.number().int(), signIn: SeenLogs, young: SeenLogs }).strict()
export const RemoveSeen = z.discriminatedUnion('what', [
  z.object({ what: z.literal('files'), items: z.array(SeenFile).min(1).max(REMOVE_MAX_FILES) }).strict(),
  /** `mtime`: the last entry in the file. `keptFrom`: the first entry that remains after it (unix seconds). */
  z.object({ what: z.literal('journal'), items: z.array(SeenFile).min(1).max(REMOVE_MAX_JOURNAL), keptFrom: z.number().int().nullable() }).strict(),
  z.object({ what: z.literal('folder'), items: z.array(SeenFolder).length(1) }).strict(),
  /** `shared`: Docker could not say how much only this image takes, so `bytes` is the most it can give back. */
  z.object({ what: z.literal('images'), items: z.array(z.object({ id: ImageId, tags: z.array(z.string().max(300)).max(50), bytes: Bytes, shared: z.boolean(), created: z.string().max(40) }).strict()).min(1).max(REMOVE_MAX_IMAGES) }).strict(),
  z.object({ what: z.literal('packages'), items: z.array(z.object({ name: z.string().max(130), version: z.string().max(150), bytes: Bytes }).strict()).min(1).max(REMOVE_MAX_PACKAGES) }).strict(),
])
export type RemoveSeen = z.infer<typeof RemoveSeen>
export function parseSeen(expect: string | null | undefined): RemoveSeen | null {
  if (!expect?.startsWith('{')) return null
  try {
    return RemoveSeen.safeParse(JSON.parse(expect)).data ?? null
  } catch {
    return null
  }
}
export const seenBytes = (s: RemoveSeen): number => (s.items as { bytes: number }[]).reduce((n, i) => n + i.bytes, 0)

/** Why an item stayed (fixed words for the page). `unknown`: the removal broke off, so it may be gone. */
export const SkipReason = z.enum(['gone', 'changed', 'link', 'in_use', 'referenced', 'not_allowed', 'sign_in_log', 'failed', 'unknown'])
export type SkipReason = z.infer<typeof SkipReason>
/** After a step removed things: what it really gave back. `before` and `after`: the free space of that disk. */
export const StepSpace = z
  .object({
    removed: z.number().int().min(0),
    freed: Bytes,
    atMost: z.boolean(),
    /** Only moved: nothing is free yet. */
    aside: z.boolean(),
    /** It broke off part way: `removed` counts what was heard of, and more may be gone (security review of #296, S6). */
    unsure: z.boolean(),
    before: Bytes.nullable(),
    after: Bytes.nullable(),
    skipped: z.array(z.object({ item: z.string().max(400), why: SkipReason }).strict()).max(REMOVE_MAX_JOURNAL),
  })
  .strict()
export type StepSpace = z.infer<typeof StepSpace>

export const SeenWarning = z.enum(['sign_in_logs', 'journal_sign_in', 'young_logs', 'backup_like'])
export type SeenWarning = z.infer<typeof SeenWarning>
/** What people must know of the listed items before they approve; `at`: when they were read. */
export function seenWarnings(kind: string, keepDays: number | null, seen: RemoveSeen | null, at: Date): { warning: SeenWarning; items: string[]; more: number }[] {
  const out: { warning: SeenWarning; items: string[]; more: number }[] = []
  if (kind === 'journal.trim') {
    out.push({ warning: 'journal_sign_in', items: [], more: 0 })
    if ((keepDays ?? 0) < LOG_KEEP_DAYS) out.push({ warning: 'young_logs', items: [], more: 0 })
    return out
  }
  const add = (warning: SeenWarning, items: string[], count = items.length) => count && out.push({ warning, items, more: count - items.length })
  if (seen?.what === 'folder') {
    add('sign_in_logs', seen.items[0]!.signIn.names, seen.items[0]!.signIn.count)
    add('young_logs', seen.items[0]!.young.names, seen.items[0]!.young.count)
  }
  if (seen?.what !== 'files') return out
  add('sign_in_logs', seen.items.filter((i) => signInLog(i.path)).map((i) => i.path))
  add('young_logs', seen.items.filter((i) => isLog(i.path) && at.getTime() / 1000 - i.mtime < LOG_KEEP_DAYS * 86_400).map((i) => i.path))
  add('backup_like', seen.items.filter((i) => BACKUP_NAME.test(i.path)).map((i) => i.path))
  return out
}

/** What Yoda says about going back, by kind (the page's words). */
export type WayBack = 'none' | 'put_back' | 'pull_again' | 'install_again' | 'command' | 'unknown'
export function wayBack(s: { kind: string; params: object }): WayBack | null {
  const p = s.params as { now?: boolean; back?: unknown; action?: string }
  switch (s.kind) {
    case 'remove.files':
    case 'journal.trim':
      return 'none'
    case 'remove.folder':
      return p.now ? 'none' : 'put_back'
    case 'aside.finish':
      return p.action === 'delete' ? 'none' : null
    case 'remove.images':
      return 'pull_again'
    case 'remove.packages':
      return 'install_again'
    case 'program':
      return p.back ? 'command' : 'unknown'
    default:
      return null
  }
}

// --- production --------------------------------------------------------------------------------------------------------------

/** Why a server counts as production: its environment, nobody said (`shared`), something on it or its address, or until lately. */
export const ProductionWhy = z.object({
  assetId: z.string().uuid(),
  why: z.enum(['environment', 'shared', 'carries', 'address', 'was_production']),
  name: z.string().nullable(),
  until: z.string().nullable(),
})
export type ProductionWhy = z.infer<typeof ProductionWhy>
