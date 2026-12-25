import type { LookReader, LookScope } from '@yoda/shared'
import { shQuote } from './exec.js'
import { OWN_IN_USR } from './look-sandbox.js'

/**
 * The fixed readers of a looking session (design §2.2). The AI chooses one and its arguments, which are checked and quoted; the
 * script is Yoda's and runs in a unit that can only read (look-sandbox.ts). None of them reads a file's contents except the
 * journal and container logs, prints an environment, a label or a command line.
 */

const LINES = `tr '\\n\\000' '?\\n'`
const FOLDER_SECONDS = 60
/**
 * Whose names are shown without the person's tick: the first level (`/opt`, `/var/lib/mysql`), and below that only folders known
 * to be the system's. Everything else is counted, not named: app folders, homes, data disks, wherever they are mounted.
 */
const OPEN = [
  '^/[^/]*$', '^/var/[^/]+$', '^/var/lib/[^/]+$',
  '^/(usr|etc|boot|bin|sbin|lib|lib32|lib64)/.', '^/var/(log|cache)/.', '^/var/lib/(apt|dpkg|systemd|snapd/snaps|snapd/cache)(/|$)',
  // Docker's own folders by their ids, never what is inside an image or a container.
  '^/var/lib/docker/[^/]+$', '^/var/lib/docker/(overlay2|containers)/[^/]+$', '^/var/lib/docker/containers/[^/]+/[^/]+$', '^/var/lib/docker/overlay2/[^/]+/(diff|merged|work)$',
  '^/var/lib/containerd/[^/]+$', '^/var/lib/containerd/io[.]containerd[.][^/]+/[^/]+$', '^/var/lib/containerd/io[.]containerd[.][^/]+/snapshots/[0-9]+$',
].join('|')
const CLOSED = ['^/usr/local/.', `^(${OWN_IN_USR.join('|')})/.`, '^/var/log/(pods|containers)/.'].join('|')
const shown = (p: string) => `(${p} ~ "${OPEN}" && ${p} !~ "${CLOSED}")`

/**
 * The few units of the system itself whose log is shown without the tick, when their file is the distribution's. Never one
 * that carries other programs' lines (docker, containerd, user@, systemd-nspawn@) nor an app that was packaged, nor one that logs pieces of
 * command lines (dbus, polkit, qemu-guest-agent). What people run
 * through cron and ssh can land under those two: of them only their own lines are shown.
 */
const ONLY_OWN_LINES = {
  'cron.service|crond.service|anacron.service': ['cron', 'CRON', 'crond', 'CROND', 'anacron', 'systemd'],
  'ssh.service|sshd.service': ['sshd', 'sshd-session', 'systemd'],
}
export const SYSTEM_UNITS = [
  'systemd-journald', 'systemd-logind', 'systemd-networkd', 'systemd-networkd-wait-online', 'systemd-resolved', 'systemd-timesyncd', 'systemd-udevd', 'systemd-oomd', 'systemd-modules-load', 'systemd-sysctl', 'systemd-remount-fs', 'systemd-fsck-root',
  'apt-daily', 'apt-daily-upgrade', 'unattended-upgrades', 'dnf-makecache', 'networking', 'NetworkManager', 'dhcpcd', 'chrony', 'chronyd', 'ntp', 'ntpd', 'ntpsec', 'fstrim', 'e2scrub_all', 'irqbalance',
  'smartd', 'smartmontools', 'mdmonitor', 'lvm2-monitor', 'multipathd', 'ufw', 'firewalld', 'open-vm-tools', 'vmtoolsd',
].map((u) => `${u}.service`)

const say = (text: string) => `printf '%s\\n' ${shQuote(text)}`
/** The folder must be real (no link on the way), on a disk of this server, and one whose names may be shown. */
function folder(path: string, scope: LookScope): string {
  const steps = [
    `P=${shQuote(path)}; [ -d "$P" ] || { ${say('There is no such folder.')}; exit 3; }`,
    `[ "$(realpath -e -- "$P" 2>/dev/null)" = "$P" ] || { ${say('The path goes through a link. Ask for the folder it points to.')}; exit 3; }`,
    `case $(stat -f -c %T -- "$P") in nfs*|cifs|smb*|fuse*|ceph|afs|proc|sysfs|cgroup*) ${say('Network storage and system interfaces are not read.')}; exit 3 ;; esac`,
  ]
  if (!scope.names) steps.push(`printf '%s\\n' "$P" | awk '{ exit !${shown('$0')} }' || { ${say('The person did not allow names outside the folders of the system itself. Ask for a folder above it.')}; exit 3; }`)
  return steps.join('\n')
}
const visible = (scope: LookScope) => (scope.names ? '1' : shown('p'))

const DOCKER = `command -v docker >/dev/null 2>&1 || { ${say('Docker is not installed on this server.')}; exit 3; }`
const container = (id: string) => `${DOCKER}\nC=$(timeout 15 docker ps --all --quiet --no-trunc | grep -E '^${id}'); [ "$(printf '%s\\n' "$C" | grep -c .)" = 1 ] || { ${say('No container has this id. List the containers first.')}; exit 3; }`
const SAFE_STATE = [
  'name={{.Name}}', 'image={{.Config.Image}}', 'status={{.State.Status}}', 'exitCode={{.State.ExitCode}}', 'outOfMemory={{.State.OOMKilled}}', 'started={{.State.StartedAt}}', 'finished={{.State.FinishedAt}}',
  'restarts={{.RestartCount}}', 'restartPolicy={{.HostConfig.RestartPolicy.Name}}', 'health={{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}', 'memoryLimit={{.HostConfig.Memory}}',
  'logDriver={{.HostConfig.LogConfig.Type}}', 'logMaxSize={{index .HostConfig.LogConfig.Config "max-size"}}', 'logMaxFiles={{index .HostConfig.LogConfig.Config "max-file"}}',
].join('\n')
const SAFE_UNIT = 'Id,Description,LoadState,ActiveState,SubState,Result,ExecMainStatus,NRestarts,MemoryCurrent,TasksCurrent,ActiveEnterTimestamp,InactiveEnterTimestamp,UnitFileState'

/** A server that is already struggling is left alone: before every reader, and before every command the AI wrote. */
export const NOT_BUSY = `awk -v n="$(nproc 2>/dev/null || echo 1)" '{ exit !($1 > n * 4) }' /proc/loadavg && { ${say('The server is too busy now.')}; exit 75; }
awk '/^MemAvailable:/{ exit !($2 < 102400) }' /proc/meminfo && { ${say('The server has too little free memory now.')}; exit 75; }`
export const BUSY = 75

export function readerBody(r: LookReader, scope: LookScope): string {
  const body = (): string => {
    switch (r.reader) {
      case 'disks':
        return `echo 'Local file systems (size, used and free in MB):'; timeout 10 df -PTlm -x tmpfs -x devtmpfs -x overlay -x squashfs -x efivarfs 2>/dev/null; echo; echo 'Files they can still hold:'; timeout 10 df -Pil -x tmpfs -x devtmpfs -x overlay -x squashfs -x efivarfs 2>/dev/null; true`
      case 'folders':
        return `${folder(r.path, scope)}
echo 'Folder sizes in MB, on this file system only. A folder includes the ones below it.'
{ timeout -k 2 ${FOLDER_SECONDS} du -0 -x -k --max-depth=${r.depth} -- "$P" 2>/dev/null; [ $? -lt 124 ] || printf '999999999999\\ttime\\000'; } | ${LINES} | sort -rn | awk -F'\\t' '
$2=="time"{print "(the time limit came first: large folders may be missing)"; next}
{p=$2; if (${visible(scope)}) { if (n++ < 200) printf "%d\\t%s\\n", $1/1024, p } else h++}
END{if (n>200) print "(" n-200 " smaller ones not listed)"; if (h) print "(" h " folders of apps, homes and data disks counted in their parents, names not shown)"}'`
      case 'files':
        return `${folder(r.path, scope)}
echo 'The largest files (over 1 MB) on this file system: MB, last changed, owner, path.'
{ timeout -k 2 ${FOLDER_SECONDS} find "$P" -xdev -type f -size +1024k -printf '%k\\t%TY-%Tm-%Td\\t%u\\t%p\\0' 2>/dev/null; [ $? -lt 124 ] || printf '999999999999\\t-\\t-\\ttime\\000'; } | ${LINES} | sort -rn | awk -F'\\t' '
$4=="time"{print "(the time limit came first: large files may be missing)"; next}
{p=$4; if (${visible(scope)}) { if (n++ < 60) printf "%d\\t%s\\t%s\\t%s\\n", $1/1024, $2, $3, p } else {h++; s+=$1}}
END{if (n>60) print "(" n-60 " more not listed)"; if (h) printf "(%d files, %d MB of apps, homes and data disks, names not shown)\\n", h, s/1024}'`
      case 'docker': {
        const cmd = {
          containers: `docker ps --all --format 'table {{.ID}}\\t{{.Names}}\\t{{.Image}}\\t{{.Status}}'`,
          images: `docker images --no-trunc --format 'table {{.ID}}\\t{{.Repository}}:{{.Tag}}\\t{{.Size}}\\t{{.CreatedSince}}'`,
          sizes: 'docker system df',
        }[r.what]
        return `${DOCKER}\ntimeout -k 2 60 ${cmd}`
      }
      case 'container':
        return `${container(r.id)}\ntimeout 15 docker inspect --type container --format ${shQuote(SAFE_STATE)} "$C"`
      case 'container_log':
        return scope.appLogs ? `${container(r.id)}\ntimeout -k 2 30 docker logs --timestamps --tail ${r.lines} "$C" 2>&1` : `${say('The person did not allow container and application logs.')}; exit 3`
      case 'services':
        return `echo 'Failed:'; systemctl list-units --type=service --state=failed --no-legend --plain --no-pager; echo; echo 'Running:'; systemctl list-units --type=service --state=running --no-legend --plain --no-pager | head -n 150`
      case 'service': {
        const u = shQuote(r.unit)
        // By the unit's own name (an alias leads to it; the journal knows only that), and only where its file is the distribution's.
        const own = scope.appLogs
          ? ''
          : `F=$(systemctl show -p FragmentPath --value -- ${u}); case "$F" in /usr/lib/systemd/system/*|/lib/systemd/system/*) ;; *) F= ;; esac
case "\${F:+$I}" in
${Object.entries(ONLY_OWN_LINES).map(([units, ids]) => `${units}) set -- ${ids.map((i) => `-t ${i}`).join(' ')} ;;`).join('\n')}
${SYSTEM_UNITS.join('|')}) ;;
*) ${say('Its log is not shown: the person did not allow logs of containers and applications, and this is not one of the few services of the system itself.')}; exit 0 ;;
esac\n`
        return `set --; I=$(systemctl show -p Id --value -- ${u}); [ -n "$I" ] || I=${u}\nsystemctl show --no-pager -p ${SAFE_UNIT} -- ${u}\necho; ${own}echo 'Last log lines:'; timeout -k 2 30 journalctl --no-pager --quiet -o short-iso -n ${r.lines} --unit="$I" "$@"`
      }
      case 'processes':
        return `ps -eo pid,user:24,%cpu,%mem,rss,etime,comm --sort=-${r.sort === 'cpu' ? '%cpu' : 'rss'} | head -n 41`
    }
  }
  return `${NOT_BUSY}\n${body()}`
}

/** `sudo` and cron write whole command lines into the journal; readers leave command lines out. */
export const hideCommandLines = (text: string) => text.replace(/^(.*?\b(?:sudo|CRON|crond|cron|su)\b.*?(?:COMMAND=|CMD ?\()).*$/gm, '$1 [command line hidden]')
/** Sizes stay when only the name looks like a secret. */
export const hideNames = (text: string, secret: (line: string) => boolean) =>
  text
    .split('\n')
    .map((l) => {
      const i = l.lastIndexOf('\t/')
      return i > 0 && secret(l.slice(i + 1)) ? `${l.slice(0, i)}\t[name hidden]` : l
    })
    .join('\n')
