import { DISK_FOLDER_DEPTH, DISK_FOLDER_MIN_MB, DISK_MAX_FOLDERS, DISK_SYSTEM_FOLDERS, DISK_TIME_LIMIT_SECONDS, type DiskFacts, type DiskPartState } from '@yoda/shared'
import { sections } from './facts.js'

/**
 * The `disk` fact set (1.127.0): what fills a server's file systems. One fixed script, read only: it reads sizes and
 * names, never a file's contents. It lowers its own CPU and disk priority first, and every command in it has a time
 * limit within one budget for the whole reading, so a slow disk gives a partial answer instead of a long run.
 */

/** How long the runner waits for the script (its own limit plus the login and the last kill). */
export const DISK_EXEC_TIMEOUT_MS = (DISK_TIME_LIMIT_SECONDS + 40) * 1000

const LOCAL_FS = 'ext2|ext3|ext4|xfs|btrfs|zfs|f2fs|jfs|reiserfs'
const NETWORK_FS = 'nfs|nfs4|cifs|smb3|smbfs|ceph|glusterfs|fuse.sshfs|fuse.glusterfs|9p'

/** NUL-ended names to lines: a line break inside a name becomes `?`, so no name can forge a line or a section. */
const TO_LINES = `tr '\\n\\000' '?\\n'`
/** The exit code sorts first, so cutting the list never loses it. */
const KEEP = (filter: string, max: number) => `| ${TO_LINES} | awk -F'\\t' '/^@rc /{print "99999999999999\\t" $0; next} ${filter}' | sort -rn | head -n ${max + 1}`

/** The server's own folder, volume and log names never leave it: the script itself keeps the fixed system folders only. */
export function diskScript(): string {
  const begin = `BEGIN{split("${DISK_SYSTEM_FOLDERS.join(' ')}",a," ");for(i in a)ok[a[i]]=1} `
  const folderFilter = `$1>=${DISK_FOLDER_MIN_MB * 1024} && ($2 in ok)`
  return [
    'renice -n 19 -p $$ >/dev/null 2>&1; ionice -c 3 -p $$ >/dev/null 2>&1',
    'T0=$(date +%s)',
    `lim() { l=$((${DISK_TIME_LIMIT_SECONDS} - $(date +%s) + T0)); [ "$l" -gt "$1" ] && l=$1; [ "$l" -lt 1 ] && l=1; echo "$l"; }`,
    'echo @@os@@; grep -E "^(ID|ID_LIKE)=" /etc/os-release 2>/dev/null',
    'echo @@uid@@; id -u',
    `echo @@df@@; F=$(timeout -k 2 10 df -PTlk 2>/dev/null | awk 'NR>1 && ($2 ~ /^(${LOCAL_FS})$/ || $7=="/")' | head -n 60); printf '%s\\n' "$F"`,
    `echo @@net@@; awk '$3 ~ /^(${NETWORK_FS})$/' /proc/mounts 2>/dev/null | wc -l`,
    'echo @@running@@; uname -r',
    `echo @@kernels@@; command -v dpkg-query >/dev/null 2>&1 && dpkg-query -W -f '\${db:Status-Abbrev}\\t\${Package}\\t\${Installed-Size}\\n' 'linux-image-*' 'linux-modules-*' 'linux-headers-*' 2>/dev/null | grep '^ii' | head -n 300`,
    `echo @@boot@@; find /boot -maxdepth 1 -type f -name 'initrd.img-*' -printf '%k\\t%f\\n' 2>/dev/null | head -n 60`,
    'echo @@apt@@; [ -d /var/cache/apt ] && timeout -k 2 "$(lim 15)" du -sxk /var/cache/apt 2>/dev/null | cut -f1',
    'echo @@journal@@; [ -d /var/log/journal ] && timeout -k 2 "$(lim 15)" du -sxk /var/log/journal 2>/dev/null | cut -f1',
    `echo @@logs@@; { timeout -k 2 "$(lim 20)" find /var/log -xdev -path /var/log/journal -prune -o -type f -size +10M -printf '%k\\t%p\\0' 2>/dev/null; printf '@rc %s\\0' "$?"; } ${KEEP('{print $1 "\\t-"}', 200)}`,
    'echo @@docker@@; if command -v docker >/dev/null 2>&1; then R=$(timeout -k 2 "$(lim 10)" docker info --format "{{.DockerRootDir}}" 2>/dev/null) && echo "root $R" || { R=; echo down; }; else R=; echo none; fi',
    `echo @@dockersum@@; if [ -n "$R" ]; then timeout -k 2 "$(lim 45)" docker system df --format '{{.Type}}\\t{{.TotalCount}}\\t{{.Size}}\\t{{.Reclaimable}}' 2>/dev/null; D=$?; echo "@rc $D"; fi`,
    `echo @@dockerlist@@; if [ -n "$R" ] && [ "$D" = 0 ]; then timeout -k 2 "$(lim 30)" docker system df -v --format '{{range .Images}}{{println "I" .ID .UniqueSize .Containers .Repository .Tag}}{{end}}' 2>/dev/null | head -n 2000; fi`,
    `echo @@clogs@@; if [ -n "$R" ] && [ -d "$R/containers" ]; then { timeout -k 2 "$(lim 15)" find "$R/containers" -xdev -type f -name '*-json.log*' -printf '%k\\t%f\\0' 2>/dev/null; printf '@rc %s\\0' "$?"; } ${KEEP('1', 300)}; fi`,
    // The folders last: the longest part. The fullest file system first, so a time limit costs the least.
    'echo @@folders@@',
    `printf '%s\\n' "$F" | sort -k6 -rn | awk '${begin}$4>=204800{t=$0; for(i=1;i<=6;i++) sub(/^[^ ]+ +/,"",t); if (t in ok) print t}' | while IFS= read -r M; do printf '@m %s\\n' "$M"; { timeout -k 5 "$(lim 120)" stdbuf -o0 du -0 -x -k --max-depth=${DISK_FOLDER_DEPTH} -- "$M" 2>/dev/null; printf '@rc %s\\0' "$?"; } | ${TO_LINES} | awk -F'\\t' '${begin}/^@rc /{print "99999999999999\\t" $0; next} ${folderFilter}' | sort -rn | head -n ${DISK_MAX_FOLDERS + 1}; done`,
    'echo @@seconds@@; echo $(($(date +%s) - T0))',
    'echo @@end@@',
  ].join('\n')
}

const mb = (kb: number) => Math.round(kb / 1024)
const lines = (t: string | undefined) => (t ?? '').split('\n').filter((l) => l.trim())
const num = (t: string | undefined) => {
  const v = Number((t ?? '').trim())
  return (t ?? '').trim() !== '' && Number.isFinite(v) && v >= 0 ? v : null
}
/** A name as it may be shown: no control characters, at most `max` long. */
// eslint-disable-next-line no-control-regex
const name = (t: string, max: number) => t.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '?').slice(0, max)

/** Docker's own sizes (`1.24GB`, `61B`, decimal units) in MiB. */
export function dockerMb(t: string | undefined): number {
  const m = /^([\d.]+)\s*([kKMGTP]?)B/.exec((t ?? '').trim())
  if (!m) return 0
  const v = Number(m[1]) * 1000 ** ' KMGTP'.indexOf(m[2] ? m[2].toUpperCase() : ' ')
  return Number.isFinite(v) ? Math.round((v / 1048576) * 10) / 10 : 0
}

/** The size lines of a cut and sorted list, and the exit code of what made it. */
function sized(text: string[], max: number): { rc: number | null; rows: { kb: number; name: string }[]; cut: boolean } {
  let rc: number | null = null
  const rows: { kb: number; name: string }[] = []
  for (const l of text) {
    const i = l.indexOf('\t')
    if (i < 0) continue
    const rest = l.slice(i + 1)
    const m = /^@rc (\d+)$/.exec(rest)
    if (m && l.startsWith('99999999999999\t')) rc = Number(m[1])
    else if (num(l.slice(0, i)) !== null) rows.push({ kb: Number(l.slice(0, i)), name: rest })
  }
  return { rc, rows: rows.slice(0, max), cut: rows.length >= max }
}
/** `timeout` ends with 124, or 137 when it had to kill. */
const stopped = (rc: number | null) => rc === null || rc === 124 || rc === 137

const sum = (a: { mb: number }[]) => Math.round(a.reduce((t, x) => t + x.mb, 0))

/** Release names by their numbers (6.8.0-100 after 6.8.0-45). */
export function byRelease(a: string, b: string): number {
  const x = a.match(/\d+/g) ?? []
  const y = b.match(/\d+/g) ?? []
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = Number(x[i] ?? -1) - Number(y[i] ?? -1)
    if (d) return d
  }
  return a < b ? -1 : a > b ? 1 : 0
}

export function parseDisk(out: string): DiskFacts {
  const s = sections(out)
  const os = s.get('os') ?? ''
  const debian = /^(ID|ID_LIKE)=.*\b(debian|ubuntu)\b/m.test(os)

  // Folders, one block per file system.
  const blocks = new Map<string, string[]>()
  let at: string[] | null = null
  for (const l of lines(s.get('folders'))) {
    if (l.startsWith('@m ')) blocks.set(l.slice(3), (at = []))
    else at?.push(l)
  }
  const dockerLine = lines(s.get('docker'))[0] ?? 'none'
  const root = dockerLine.startsWith('root /') ? dockerLine.slice(5).trim() : null
  const folders: DiskFacts['folders'] = []
  const filesystems: DiskFacts['filesystems'] = []
  for (const l of lines(s.get('df'))) {
    const p = l.trim().split(/\s+/)
    if (p.length < 7) continue
    const target = l.trim().replace(/^(\S+\s+){6}/, '')
    const block = blocks.get(target)
    const usedKb = num(p[3]) ?? 0
    const got = block ? sized(block, DISK_MAX_FOLDERS) : null
    if (got) {
      for (const r of got.rows) {
        // Inside Docker's folder only its own parts are named: below them are layer ids.
        if (root && r.name.startsWith(`${root}/`) && r.name.slice(root.length + 1).includes('/')) continue
        if (folders.length < DISK_MAX_FOLDERS * 2) folders.push({ path: name(r.name, 400), mb: mb(r.kb) })
      }
    }
    const whole = got?.rows.find((r) => r.name === target)
    filesystems.push({
      target: name(target, 300),
      fstype: name(p[1]!, 40),
      sizeMb: mb(num(p[2]) ?? 0),
      usedMb: mb(usedKb),
      usePercent: num(p[5]!.replace('%', '')) ?? 0,
      // BusyBox's `du` knows none of these options and lists nothing; GNU `du` ends with 1 when a file went away meanwhile.
      state: got ? (stopped(got.rc) ? 'timed_out' : got.rc !== 0 && !got.rows.length ? 'failed' : 'ok') : usedKb < 204800 ? 'small' : 'skipped',
      measuredMb: whole ? mb(whole.kb) : null,
    })
  }

  // Docker: its own summary, then its images and volumes.
  const docker: DiskFacts['docker'] = { state: dockerLine === 'none' ? 'none' : root ? 'ok' : 'failed', root: root ? name(root, 300) : null, images: null, containers: null, volumes: null, buildCache: null, imageList: [] }
  if (root) {
    const rows = lines(s.get('dockersum'))
    const rc = num(/^@rc (\d+)$/m.exec(rows.join('\n'))?.[1])
    for (const l of rows) {
      const [type, count, size, reclaimable] = l.split('\t')
      const c = num(count) ?? 0
      if (type === 'Images') docker.images = { count: c, mb: dockerMb(size), reclaimableMb: dockerMb(reclaimable) }
      if (type === 'Containers') docker.containers = { count: c, mb: dockerMb(size) }
      if (type === 'Local Volumes') docker.volumes = { count: c, mb: dockerMb(size), unusedMb: dockerMb(reclaimable) }
      if (type === 'Build Cache') docker.buildCache = { count: c, mb: dockerMb(size) }
    }
    if (rc !== 0) docker.state = stopped(rc) ? 'timed_out' : 'failed'
    for (const l of lines(s.get('dockerlist'))) {
      const p = l.split(' ')
      if (p[0] === 'I' && p.length >= 6) docker.imageList.push({ id: name(p[1]!, 80), name: name(p[5] === '<none>' ? p[4]! : `${p[4]}:${p[5]}`, 300), mb: dockerMb(p[2]), containers: num(p[3]) ?? 0 })
    }
    docker.imageList = docker.imageList.sort((a, b) => b.mb - a.mb).slice(0, 100)
  }

  // Logs: the journal, large files, and what containers wrote.
  const files = sized(lines(s.get('logs')), 200)
  const fileList = files.rows.map((r) => ({ mb: mb(r.kb) }))
  const clogs = sized(lines(s.get('clogs')), 300)
  const perContainer = new Map<string, number>()
  for (const r of clogs.rows) {
    const id = r.name.split('-json.log')[0]!
    perContainer.set(id, (perContainer.get(id) ?? 0) + r.kb)
  }
  const cList = [...perContainer.values()].map((kb) => ({ mb: mb(kb) }))
  const journal = num(lines(s.get('journal'))[0])

  // Kernels: the packages that carry a release (`linux-image-6.8.0-45-generic`), and the start-up image of each.
  const running = name(lines(s.get('running'))[0] ?? '', 120)
  const byRel = new Map<string, { kb: number; packages: string[]; image: boolean }>()
  for (const l of lines(s.get('kernels'))) {
    const [, pkg, size] = l.split('\t')
    const m = /^linux-(image|modules|headers)-(?:unsigned-|extra-)?(\d[\w.+~-]*)$/.exec(pkg ?? '')
    if (!m) continue
    const k = byRel.get(m[2]!) ?? { kb: 0, packages: [], image: false }
    k.kb += num(size) ?? 0
    if (k.packages.length < 12) k.packages.push(name(pkg!, 120))
    if (m[1] === 'image') k.image = true
    byRel.set(m[2]!, k)
  }
  for (const l of lines(s.get('boot'))) {
    const [kb, f] = l.split('\t')
    const k = byRel.get((f ?? '').replace('initrd.img-', ''))
    if (k) k.kb += num(kb) ?? 0
  }
  const releases = [...byRel].filter(([, k]) => k.image).sort(([a], [b]) => byRelease(b, a))
  const kernelList = releases.slice(0, 40).map(([release, k], i) => ({ release: name(release, 120), running: release === running, newest: i === 0, mb: mb(k.kb), packages: k.packages }))

  const apt = num(lines(s.get('apt'))[0])
  const partOf = (value: number | null): DiskPartState => (value === null ? 'none' : 'ok')
  return {
    asRoot: (s.get('uid') ?? '').trim() === '0',
    seconds: num(s.get('seconds')) ?? 0,
    filesystems: filesystems.slice(0, 60),
    networkMounts: num(s.get('net')) ?? 0,
    folders,
    docker,
    logs: {
      state: stopped(files.rc) || (root !== null && stopped(clogs.rc) && clogs.rc !== null) ? 'timed_out' : files.rc !== 0 && !files.rows.length ? 'failed' : files.cut || clogs.cut ? 'partial' : 'ok',
      journalMb: journal === null ? null : mb(journal),
      files: { count: fileList.length, mb: sum(fileList) },
      containers: { count: cList.length, mb: sum(cList) },
    },
    apt: { state: debian ? partOf(apt) : 'not_supported', cacheMb: debian && apt !== null ? mb(apt) : null },
    kernels: { state: !debian ? 'not_supported' : kernelList.length ? 'ok' : 'none', running, list: debian ? kernelList : [] },
  }
}
