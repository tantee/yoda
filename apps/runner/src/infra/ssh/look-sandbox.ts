import { LOOK_OUTPUT_MAX } from '@yoda/shared'
import { shQuote } from './exec.js'

/**
 * The units a looking session runs on a server (docs/design/2026-12-25-ai-server-investigation.md §2). Every reader and
 * every AI-written command is a transient systemd unit with a name of its own, so Stop and the time limit reach the
 * server itself, not only the ssh client here.
 *
 * What must not reach the AI is not readable in the command sandbox at all: it gets a root of its own with the programs
 * of /usr, the package list, and a cleaned copy of /etc and of the package logs. Masking afterwards is a second layer.
 */

/** Changes whenever the properties, the check or the copy change; kept with every session. */
export const SANDBOX_VERSION = '2'
/** `ProtectProc=` (v247) hides other processes; without it their command lines can be read. */
export const COMMAND_MIN_SYSTEMD = 247
export const LOOK_DIR = '/run/yoda-look'
export const READER_SECONDS = 75
export const COMMAND_SECONDS = 60
/** The check's own exit code: the sandbox was not as expected, and the command never started. */
export const CHECK_FAILED = 97

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const own = (sessionId: string) => {
  if (!UUID.test(sessionId)) throw new Error('not a session id')
  return `${LOOK_DIR}/${sessionId}`
}
export const unitName = (sessionId: string, n: number) => {
  own(sessionId)
  return `yoda-look-${sessionId}-${n}.service`
}

const props = (list: readonly string[]) => list.map((p) => `-p ${shQuote(p)}`).join(' ')
const LIMITS = ['TimeoutStopSec=2', 'KillMode=control-group', 'MemorySwapMax=0', 'CPUWeight=1', 'IOWeight=1', 'Nice=19', 'IOSchedulingClass=idle', 'LimitCORE=0', 'UMask=0077']

/** Readers: Yoda's own scripts as root without root's powers. They read; they cannot write, use the network or see devices. */
export const READER_PROPERTIES: readonly string[] = [
  'CapabilityBoundingSet=CAP_DAC_READ_SEARCH',
  'NoNewPrivileges=yes',
  'ProtectSystem=strict',
  'PrivateTmp=yes',
  'PrivateDevices=yes',
  'PrivateNetwork=yes',
  'RestrictAddressFamilies=AF_UNIX',
  'ProtectKernelTunables=yes',
  'ProtectKernelModules=yes',
  'ProtectControlGroups=yes',
  'RestrictNamespaces=yes',
  'RestrictSUIDSGID=yes',
  'LockPersonality=yes',
  'SystemCallArchitectures=native',
  `RuntimeMaxSec=${READER_SECONDS}`,
  'MemoryMax=256M',
  'TasksMax=64',
  'CPUQuota=50%',
  ...LIMITS,
]

/** Programs only: not /usr/local (home-made scripts) and not /usr/src. */
const USR = ['bin', 'sbin', 'lib', 'lib32', 'lib64', 'libexec', 'share']
/**
 * Folders below those where a server keeps its own pages and scripts rather than programs: closed to commands, and to readers
 * only sizes without the person's tick. Home-made files elsewhere in /usr cannot be told apart (docs/operations.md).
 */
export const OWN_IN_USR = [
  ...['nginx', 'apache2', 'httpd', 'caddy', 'lighttpd', 'www', 'webapps', 'cgi-bin', 'wordpress', 'phpmyadmin', 'phpMyAdmin', 'drupal', 'tomcat', 'tomcat8', 'tomcat9', 'tomcat10', 'tomcat11', 'jetty', 'jetty9', 'munin', 'zabbix'].map((d) => `/usr/share/${d}`),
  ...['cgi-bin', 'nagios', 'monitoring-plugins', 'check_mk_agent', 'zabbix', 'tomcat', 'tomcat8', 'tomcat9', 'tomcat10', 'tomcat11'].map((d) => `/usr/lib/${d}`),
  ...['nagios', 'check_mk_agent'].map((d) => `/usr/lib64/${d}`),
]

/** AI-written commands, as a user systemd makes for this one unit. */
export function commandProperties(sessionId: string): string[] {
  return [
    'DynamicUser=yes',
    'CapabilityBoundingSet=',
    'AmbientCapabilities=',
    'NoNewPrivileges=yes',
    'PrivateUsers=yes',
    'RestrictSUIDSGID=yes',
    'LockPersonality=yes',
    'KeyringMode=private',
    `RootDirectory=${own(sessionId)}/root`,
    'MountAPIVFS=yes',
    `BindReadOnlyPaths=${[...USR.map((d) => `-/usr/${d}:/usr/${d}:norbind`), '-/var/lib/dpkg:/var/lib/dpkg:norbind'].join(' ')}`,
    // `DynamicUser` puts /tmp and /var/tmp on the server's own disk: both are closed, and a
    // small one in memory takes their place. `+`: the path in the sandbox's own root; without it systemd means the server's.
    'InaccessiblePaths=+/tmp +/var/tmp',
    `InaccessiblePaths=${OWN_IN_USR.map((d) => `-+${d}`).join(' ')}`,
    // `PrivateDevices` brings the server's own shared memory along: an empty one that cannot be written takes its place.
    'TemporaryFileSystem=/dev/shm:ro',
    'TemporaryFileSystem=/scratch:size=16M,nr_inodes=1000,mode=1777,nosuid,nodev,noexec',
    'ProtectSystem=strict',
    'PrivateDevices=yes',
    'ProtectProc=invisible',
    'ProtectKernelTunables=yes',
    'ProtectKernelModules=yes',
    'ProtectKernelLogs=yes',
    'ProtectControlGroups=yes',
    'ProtectClock=yes',
    'ProtectHostname=yes',
    'PrivateNetwork=yes',
    'PrivateIPC=yes',
    'RestrictNamespaces=yes',
    'RestrictRealtime=yes',
    'SystemCallArchitectures=native',
    'SystemCallFilter=@system-service',
    'SystemCallFilter=~@network-io @aio @mount @keyring @debug @privileged @resources @raw-io @reboot @swap @module @obsolete userfaultfd open_by_handle_at seccomp',
    'SystemCallErrorNumber=EPERM',
    `RuntimeMaxSec=${COMMAND_SECONDS}`,
    'MemoryMax=256M',
    'TasksMax=64',
    'CPUQuota=50%',
    'LimitFSIZE=16M',
    ...LIMITS,
  ]
}

const CLEAN_ENV = '/usr/bin/env -i PATH=/usr/sbin:/usr/bin LC_ALL=C HOME=/nonexistent'

/** Cut on the server at the limit, keeping the unit's own exit code. One byte more than the limit says it was cut. */
const capped = (cmd: string, max: number) => `{ r=$( { { ${cmd} 3>&- 4>&-; echo $? >&3; } | head -c ${max + 1} >&4; } 3>&1 ); } 4>&1; exit "\${r:-1}"`

/** Runs one of Yoda's reader scripts (as root, over ssh). */
export function readerScript(unit: string, script: string, max = LOOK_OUTPUT_MAX): string {
  return capped(`systemd-run --quiet --pipe --wait --collect --unit=${shQuote(unit)} --description='Yoda look: reader' ${props(READER_PROPERTIES)} -- /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C HOME=/nonexistent /bin/sh -c ${shQuote(script)} 2>&1 </dev/null`, max)
}

/**
 * Runs an AI-written command: its text comes on standard input, is never on a command line, and is read only by the
 * shell the check starts once every probe held. `nonce` proves the check ran: it is the first line of the output.
 */
export function commandScript(sessionId: string, unit: string, nonce: string, max = LOOK_OUTPUT_MAX, properties = commandProperties(sessionId)): string {
  if (!/^[0-9a-f]{32}$/.test(nonce)) throw new Error('not a nonce')
  return capped(`systemd-run --quiet --pipe --wait --collect --unit=${shQuote(unit)} --description='Yoda look: command' ${props(properties)} -- ${CLEAN_ENV} /bin/sh /look/check ${nonce} "$(for n in ipc net user uts; do readlink /proc/1/ns/$n; done | tr '\\n' ' ')" 2>&1`, max)
}

/** Ends a unit for good, also one that ignores signals, and says whether it is gone. */
export const stopScript = (unit: string) =>
  `systemctl kill --signal=KILL ${shQuote(unit)} >/dev/null 2>&1; systemctl stop ${shQuote(unit)} >/dev/null 2>&1; i=0; while [ $i -lt 20 ]; do case $(systemctl show -p ActiveState --value ${shQuote(unit)} 2>/dev/null) in inactive|failed|'') echo gone; exit 0 ;; esac; i=$((i+1)); sleep 0.2; done; echo running; exit 1`

/** Files in /etc whose name alone keeps them out of the copy. */
const HIDDEN_NAMES = ['.*', '*pass*', '*shadow*', '*cred*', '*secret*', '*token*', '*auth*', '*key*', '*priv*', '*sudoers*', '*.pem', '*.p12', '*.pfx', '*.jks', '*.kdbx', '*.cnf', '*.env', '*.bak', '*.old', '*.orig', '*.save', '*.swp', '*~', '*.rpm*', '*.dpkg-*', '*.ucf-*']
/** Folders in /etc nothing is copied from. */
const HIDDEN_DIRS = ['ssh', 'ssl', 'pki', 'cron.d', 'cron.daily', 'cron.hourly', 'cron.weekly', 'cron.monthly', 'default', 'sysconfig', 'systemd/system', 'systemd/user', 'sudoers.d', 'security', 'pam.d', 'docker', 'kubernetes', 'letsencrypt', 'NetworkManager', 'netplan', 'wpa_supplicant', 'openvpn', 'wireguard', 'ppp', 'samba', 'cups', 'ldap', 'sssd']
/**
 * A line that may hold a secret, in `grep -Ei` form: at least what `secretLine` hides (a test compares them). A file in
 * /etc with one such line is left out as a whole, and so is one with a long run of letters and digits (a hash, a key).
 */
export const SECRET_GREP = [
  'pass(w|phrase|[^a-z]|$)',
  'pwd|secret|credential|bearer|token|authorization|auth_basic',
  'private[_-]?key|api[_-]?key|access[_-]?key|certificate_key',
  '(pw|auth|key)([^A-Za-z0-9_]|$)',
  '://[^/ :@]*:[^@ /]+@',
  '-----BEGIN',
  'gl(pat|dt|rt|ptt)-|gh[pousr]_|github_pat_|(^|[^a-z])sk-|xox[abprs]-|akia[0-9a-z]|(rcp_ci|rcp_inv|yoda_rt)_|pveapitoken|eyj[a-z0-9_-]{8}',
  '\\$(1|2[aby]|5|6|y|7|apr1)\\$',
  '[A-Za-z0-9+]{32,}',
].join('|')

/**
 * Makes the root of a session's sandbox under /run (memory), and says what it holds: `systemd <n>`, `files <n>`, `left <n>`.
 * Only small text files every user of the server may read are copied, never one with a telling name or line. The copy is
 * searched after it was made, so a file that changes meanwhile cannot slip through.
 */
export function prepareScript(sessionId: string): string {
  const dir = own(sessionId)
  const names = HIDDEN_NAMES.map((n) => `-iname ${shQuote(n)}`).join(' -o ')
  const dirs = HIDDEN_DIRS.map((d) => `-path ${shQuote(`./${d}`)}`).join(' -o ')
  const re = shQuote(SECRET_GREP)
  return [
    'export LC_ALL=C; umask 022',
    `echo "systemd $(systemctl --version 2>/dev/null | awk 'NR==1{print $2+0}')"`,
    '[ -d /run/systemd/system ] || { echo none; exit 0; }',
    `mkdir -p -m 700 ${LOOK_DIR} && chmod 700 ${LOOK_DIR} || exit 1`,
    // Left by a runner that went away: a session never lasts this long.
    `find ${LOOK_DIR} -mindepth 1 -maxdepth 1 -type d -mmin +120 -exec rm -rf --one-file-system -- {} +`,
    `D=${dir}; mkdir -m 700 "$D" || exit 1; R=$D/root; mkdir -p "$R/etc" "$R/look" "$R/tmp" "$R/var/tmp" "$R/scratch" "$R/proc" "$R/sys" "$R/dev" "$R/run" "$R/var/lib/dpkg" "$R/var/log" || exit 1`,
    `for d in ${USR.join(' ')}; do [ -d "/usr/$d" ] && mkdir -p "$R/usr/$d"; done`,
    // A server where /bin is a folder of its own is not supported (its programs would be missing: the check fails).
    'for l in bin sbin lib lib32 lib64; do [ -L "/$l" ] && cp -P "/$l" "$R/$l"; done',
    'cd /etc || exit 1',
    `T=$(find . -xdev -type f 2>/dev/null | wc -l)`,
    `find . -xdev \\( -type d \\( ${dirs} -o ! -perm -o+x \\) -prune \\) -o \\( -mindepth 1 \\( ${names} \\) -prune \\) -o \\( \\( -type l -o \\( -type f -perm -o+r -size -257k \\) \\) -print0 \\) 2>/dev/null | head -z -n 6000 | xargs -0 -r cp --parents -P --preserve=mode -t "$R/etc" -- 2>/dev/null`,
    'cd "$R/etc" || exit 1',
    // Not text, or empty; then every file with a line that may hold a secret.
    `find . -type f -print0 | xargs -0 -r grep -LZI . -- | xargs -0 -r rm -f --`,
    `find . -type f -print0 | xargs -0 -r grep -lZiE -e ${re} -- | xargs -0 -r rm -f --`,
    `[ -z "$(find . -type f -print0 | xargs -0 -r grep -liE -e ${re} -- | head -n 1)" ] || { echo unclean; exit 1; }`,
    // Links were copied as links: one with a name written below would lead the write to the server's own file.
    'rm -f -- passwd group ld.so.cache || exit 1',
    `awk -F: 'BEGIN{OFS=":"} NF>=7{$2="x";$5="";print}' /etc/passwd >passwd; awk -F: 'BEGIN{OFS=":"} NF>=4{$2="x";print}' /etc/group >group`,
    '[ -f /etc/ld.so.cache ] && cp /etc/ld.so.cache ld.so.cache',
    `for f in apt/history.log apt/term.log dpkg.log; do [ -f "/var/log/$f" ] && [ ! -L "/var/log/$f" ] && mkdir -p "$R/var/log/$(dirname "$f")" && tail -n 3000 "/var/log/$f" | tr -d '\\000' | grep -aviE -e ${re} >"$R/var/log/$f"; done`,
    `cat >"$R/look/check" <<'YODA_CHECK'\n${CHECK}\nYODA_CHECK`,
    // Said outright, not left to what `-R` does with a link: a link's target is the server's.
    'chown -hR 0:0 "$R"; find "$R" ! -type l -exec chmod go-w {} +; chmod 755 "$R"',
    'S=$(du -sk "$R" | cut -f1); [ "$S" -le 65536 ] || { echo big; exit 1; }',
    `N=$(find "$R/etc" -type f | wc -l); echo "files $N"; echo "left $((T - N))"; echo ready`,
  ].join('\n')
}

export const cleanupScript = (sessionId: string) => `rm -rf --one-file-system -- ${own(sessionId)}; rmdir ${LOOK_DIR} 2>/dev/null; true`

/**
 * What must fail inside the sandbox and work outside it. Outside (`open` first), it proves that a refusal inside means
 * something: a probe that cannot work anywhere would always look like a closed door.
 */
const SOCKETS = `my %f=(unix=>[1,1,0],inet=>[2,2,0],inet6=>[10,2,0],netlink=>[16,3,0]); for my $n (sort keys %f){ my $s; print "$n\\n" if socket($s,$f{$n}[0],$f{$n}[1],$f{$n}[2]) }`

/** Run as root outside any unit: which of the probes work on this server at all. */
export function controlScript(sessionId: string): string {
  const f = `${own(sessionId)}/outside`
  return [
    `echo canary >${f}; [ "$(cat ${f})" = canary ] && echo file`,
    `[ -r /proc/1/cmdline ] && [ -n "$(tr -d '\\000' </proc/1/cmdline)" ] && echo process`,
    `[ -s /etc/shadow ] && echo shadow`,
    `perl -e ${shQuote(SOCKETS)}`,
    'true',
  ].join('\n')
}
export const CONTROLS = ['file', 'process', 'shadow', 'unix', 'inet', 'netlink'] as const

/** Every mount the sandbox may have; anything else (a disk mounted below a visible folder) fails the check. */
const MOUNTS = ['/', '/tmp', '/var/tmp', '/scratch', '/dev', '/proc', '/sys', '/run', '/var/lib/dpkg', ...USR.map((d) => `/usr/${d}`)]
// systemd takes some of the server's own mounts along: /dev/hugepages and binfmt_misc, where only root may write (the check
// tries it; not through the automount, which would make the server mount it), and an empty cover on /usr/lib/modules.
const TOP = ['bin', 'dev', 'etc', 'lib', 'lib32', 'lib64', 'look', 'proc', 'root', 'run', 'sbin', 'scratch', 'sys', 'tmp', 'usr', 'var']

/**
 * The check inside the unit, before every AI-written command: the real state against what it must be. It prints the
 * nonce and `ok` first and only then starts the shell that reads the command; otherwise the nonce, `failed` and which
 * probes, and the command never starts. `$2`: the server's own namespaces, none of which may be shared. The numbers
 * are system calls that must be refused: keyctl, bpf, mount, clock_adjtime, seccomp; then unshare and personality.
 */
export const CHECK = `N=$1; U=$(id -u); bad=
no() { bad="$bad $1"; }
[ "$U" -ge 61184 ] && [ "$U" -le 65519 ] && [ "$(id -G)" = "$U" ] || no identity
st() { sed -n "s/^$1:[[:space:]]*//p" /proc/self/status; }
for c in CapInh CapPrm CapEff CapBnd CapAmb; do case $(st $c) in ''|*[!0]*) no capabilities ;; esac; done
[ "$(st NoNewPrivs)" = 1 ] || no privileges
[ "$(st Seccomp)" = 2 ] || no system-calls
for f in /* /.[!.]*; do [ -e "$f" ] || [ -L "$f" ] || continue; case " ${TOP.join(' ')} " in *" \${f#/} "*) ;; *) no folders ;; esac; done
[ ! -e /etc/shadow ] && [ ! -e /etc/ssh ] && [ ! -e /usr/local ] && [ ! -e /var/lib/docker ] && [ ! -e ${LOOK_DIR} ] && [ ! -e /run/systemd/private ] && [ ! -e /run/systemd/system ] && [ ! -e /run/docker.sock ] || no hidden
while read -r _ _ _ _ at opts rest; do
  case " ${MOUNTS.join(' ')} " in *" $at "*) ;; *) case $at in ${OWN_IN_USR.join('|')}) ;; /usr/lib/modules) [ -z "$(ls -A /usr/lib/modules 2>/dev/null)" ] || no mounts ;; /dev/*|/proc/*|/sys/*|/run/systemd/*|/run/host/*) ;; *) no mounts ;; esac ;; esac
  case ",$opts," in *,ro,*) continue ;; esac
  type=\${rest#*- }; type=\${type%% *}
  case "$at $type" in '/proc proc'|'/dev/pts devpts'|'/dev/mqueue mqueue'|'/dev/hugepages hugetlbfs'|'/run tmpfs'|'/scratch tmpfs'|'/proc/sys/fs/binfmt_misc autofs') ;; '/proc/sys/fs/binfmt_misc binfmt_misc') [ ! -w "$at/register" ] || no writable ;; *) no writable ;; esac
done </proc/self/mountinfo
for d in / /tmp /var/tmp /etc /usr/bin /usr/lib /var /var/log /var/lib/dpkg /look /dev /dev/shm /dev/hugepages /sys; do ( : >"$d/.yoda-look" ) 2>/dev/null && no write; done
[ -d /dev/shm ] && [ -z "$(ls -A /dev/shm 2>&1)" ] || no shared-memory
for d in ${OWN_IN_USR.join(' ')}; do [ ! -e "$d" ] || { [ ! -r "$d" ] && [ ! -x "$d" ]; } || no own-folders; done
( : >/scratch/.yoda-look ) 2>/dev/null && rm -f /scratch/.yoda-look || no scratch
[ "$(df -Pk /scratch | awk 'NR==2{print $2}')" -le 16384 ] || no scratch-size
for p in /proc/[0-9]*; do [ -d "$p" ] || continue; case $(stat -c %u "$p" 2>/dev/null) in "$U"|'') ;; *) no processes ;; esac; done
[ ! -e /proc/1 ] || no processes
[ "$(env | cut -d= -f1 | grep -vxE 'PWD|OLDPWD|SHLVL|_' | sort | tr '\\n' ' ')" = 'HOME LC_ALL PATH ' ] || no environment
[ "$(tail -n +3 /proc/net/dev | cut -d: -f1 | tr -d ' \\n')" = lo ] || no network
s=$(perl -e ${shQuote(SOCKETS)} 2>/dev/null) && [ -z "$s" ] || no sockets
perl -e 'sub shut { return syscall($_[0], $_[1], $_[2], 0, 0, 0) == -1 && $! == 1 } exit(shut(425, 1, 0) ? 0 : 1)' 2>/dev/null || no io-uring
case $(uname -m) in x86_64) closed='250 321 165 305 317'; ns=272; per=135 ;; aarch64) closed='219 280 40 266 277'; ns=97; per=92 ;; *) closed= ;; esac
if [ -n "$closed" ]; then
  perl -e 'for my $n (@ARGV){ my $r = syscall($n+0, 0, 0, 0, 0, 0); exit 1 unless $r == -1 && $! == 1 } exit 0' $closed 2>/dev/null || no closed-calls
  perl -e 'exit(syscall($ARGV[0]+0, 0x10000000) == -1 && $! == 1 ? 0 : 1)' "$ns" 2>/dev/null || no namespaces
  perl -e 'exit(syscall($ARGV[0]+0, 0x40000) == -1 && $! == 1 ? 0 : 1)' "$per" 2>/dev/null || no personality
else no processor; fi
for x in $2; do k=\${x%%:*}; v=$(readlink "/proc/self/ns/$k"); [ -n "$v" ] && [ "$v" != "$x" ] || no shared-namespace; done
[ "$(echo "$2" | wc -w)" = 4 ] || no shared-namespace
( : >/scratch/.yoda-suid && ! chmod 4700 /scratch/.yoda-suid ) 2>/dev/null || no set-user-id; rm -f /scratch/.yoda-suid
g=/sys/fs/cgroup$(sed -n 's/^0:://p' /proc/self/cgroup)
lim() { cat "$g/$1" 2>/dev/null; }
[ "$(lim memory.max)" = 268435456 ] && [ "$(lim memory.swap.max 2>/dev/null || echo 0)" = 0 ] || no memory
[ "$(lim pids.max)" = 64 ] || no process-limit
[ "$(lim cpu.max | awk '{print ($1 != "max" && $1 * 2 <= $2)}')" = 1 ] || no processor-limit
[ "$(ulimit -c)" = 0 ] || no core-files
[ "$(ulimit -f)" -le 32768 ] 2>/dev/null || no file-size
[ "$(nice)" = 19 ] || no priority
if [ -n "$bad" ]; then echo "$N failed$bad"; exit ${CHECK_FAILED}; fi
echo "$N ok"
exec /usr/bin/env -i PATH=/usr/sbin:/usr/bin LC_ALL=C HOME=/nonexistent TMPDIR=/scratch /bin/sh -s`

export type CommandOutput = { ok: true; output: string } | { ok: false; failed: string[] }

/** The first line decides: without `<nonce> ok` nothing of the output is used. */
export function readCommandOutput(stdout: string, nonce: string): CommandOutput {
  const end = stdout.indexOf('\n')
  const first = end < 0 ? stdout : stdout.slice(0, end)
  if (end >= 0 && first === `${nonce} ok`) return { ok: true, output: stdout.slice(end + 1) }
  const failed = first.startsWith(`${nonce} failed `) ? [...new Set(first.slice(nonce.length + 8).trim().split(' '))].filter((x) => /^[a-z-]{1,30}$/.test(x)) : []
  return { ok: false, failed: failed.length ? failed : ['not-started'] }
}
