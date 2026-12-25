import type { ContainersFacts, FactSet, PackagesFacts, ServicesFacts, StorageFacts, SystemFacts, WebFacts } from '@yoda/shared'

/**
 * The fact catalogue (§6): one fixed, read-only shell script per set and its parser. Plain code, no model. The scripts
 * never read environment variables, `.env` or compose `env_file` contents, `docker inspect` output, private keys or
 * data; the parsers keep only the listed fields. The `disk` set has its own file (disk.ts). Sets in `FACT_SETS_BECOME` run under sudo (or as root).
 */

export const SCRIPTS: Record<Exclude<FactSet, 'disk'>, string> = {
  system: [
    'echo @@hostname@@; hostname 2>/dev/null',
    'echo @@os@@; cat /etc/os-release 2>/dev/null',
    'echo @@kernel@@; uname -r 2>/dev/null',
    'echo @@arch@@; uname -m 2>/dev/null',
    'echo @@uptime@@; cut -d" " -f1 /proc/uptime 2>/dev/null',
    'echo @@cpus@@; nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null',
    'echo @@mem@@; grep MemTotal /proc/meminfo 2>/dev/null',
    'echo @@timesync@@; timedatectl show -p NTPSynchronized --value 2>/dev/null',
    'echo @@virt@@; systemd-detect-virt 2>/dev/null',
    'echo @@end@@',
  ].join('\n'),
  packages: [
    'echo @@upgradable@@; apt list --upgradable 2>/dev/null',
    'echo @@held@@; apt-mark showhold 2>/dev/null',
    'echo @@reboot@@; [ -f /var/run/reboot-required ] && echo yes',
    'echo @@rebootpkgs@@; cat /var/run/reboot-required.pkgs 2>/dev/null',
    "echo @@lastapt@@; grep -h '^Start-Date' /var/log/apt/history.log 2>/dev/null | tail -n 1",
    'echo @@df@@; df -Pm /var /boot 2>/dev/null',
    'echo @@end@@',
  ].join('\n'),
  services: [
    'echo @@failed@@; systemctl list-units --state=failed --no-legend --plain 2>/dev/null',
    'echo @@running@@; systemctl list-units --type=service --state=running --no-legend --plain 2>/dev/null | wc -l',
    'echo @@enabled@@; systemctl list-unit-files --type=service --state=enabled --no-legend 2>/dev/null | wc -l',
    'echo @@listen@@; ss -H -lntup 2>/dev/null',
    'echo @@end@@',
  ].join('\n'),
  containers: [
    "echo @@docker@@; docker version --format '{{.Server.Version}}' 2>/dev/null",
    'echo @@composels@@; docker compose ls --all --format json 2>/dev/null',
    // Names, images, state and the compose labels only: never `docker inspect` (it holds the environment).
    "echo @@ps@@; docker ps --all --format '{{.Names}}\t{{.Image}}\t{{.State}}\t{{.Status}}\t{{.Label \"com.docker.compose.project\"}}\t{{.Label \"com.docker.compose.service\"}}' 2>/dev/null",
    'echo @@end@@',
  ].join('\n'),
  storage: [
    'echo @@df@@; df -PTm -x tmpfs -x devtmpfs -x overlay -x squashfs 2>/dev/null',
    'echo @@lsblk@@; lsblk -b -P -o NAME,SIZE,TYPE,FSTYPE,MOUNTPOINT 2>/dev/null',
    "echo @@fstab@@; grep -v '^[[:space:]]*#' /etc/fstab 2>/dev/null",
    'echo @@end@@',
  ].join('\n'),
  web: [
    'echo @@nginxv@@; nginx -v 2>&1 | head -n 1',
    'echo @@nginxt@@; if command -v nginx >/dev/null 2>&1; then nginx -t >/dev/null 2>&1 && echo ok || echo failed; fi',
    'echo @@nginxT@@; nginx -T 2>/dev/null | head -c 4000000',
    'echo @@caddy@@; caddy version 2>/dev/null | head -n 1',
    'echo @@haproxy@@; haproxy -v 2>/dev/null | head -n 1',
    'echo @@apache@@; (apache2 -v || httpd -v) 2>/dev/null | head -n 1',
    'echo @@end@@',
  ].join('\n'),
}

/** The output of a script split into its sections. */
export function sections(out: string): Map<string, string> {
  const m = new Map<string, string>()
  let name: string | null = null
  let buf: string[] = []
  for (const line of out.split('\n')) {
    const mk = /^@@([a-zA-Z]+)@@$/.exec(line.trim())
    if (mk) {
      if (name) m.set(name, buf.join('\n').trim())
      name = mk[1]!
      buf = []
    } else if (name) buf.push(line)
  }
  if (name && name !== 'end') m.set(name, buf.join('\n').trim())
  return m
}

const lines = (t: string | undefined) => (t ?? '').split('\n').map((l) => l.trim()).filter(Boolean)
const num = (t: string | undefined) => {
  const n = Number((t ?? '').trim())
  return Number.isFinite(n) && (t ?? '').trim() !== '' ? n : null
}
const clip = (s: string, n = 200) => s.slice(0, n)

export function parseSystem(out: string): SystemFacts {
  const s = sections(out)
  const os: Record<string, string> = {}
  for (const l of lines(s.get('os'))) {
    const m = /^([A-Z_]+)=("?)(.*)\2$/.exec(l)
    if (m) os[m[1]!] = m[3]!
  }
  const mem = /MemTotal:\s+(\d+)\s*kB/.exec(s.get('mem') ?? '')
  const sync = (s.get('timesync') ?? '').trim()
  const virt = (s.get('virt') ?? '').trim()
  const up = num((s.get('uptime') ?? '').split(/\s+/)[0])
  return {
    hostname: clip(lines(s.get('hostname'))[0] ?? ''),
    os: { id: clip(os.ID ?? '', 40), versionId: clip(os.VERSION_ID ?? '', 40), prettyName: clip(os.PRETTY_NAME ?? '', 120) },
    kernel: clip(lines(s.get('kernel'))[0] ?? '', 120),
    arch: clip(lines(s.get('arch'))[0] ?? '', 40),
    uptimeSeconds: up === null ? null : Math.round(up),
    cpus: num(lines(s.get('cpus'))[0]),
    memoryMb: mem ? Math.round(Number(mem[1]) / 1024) : null,
    timeSynced: sync === 'yes' ? true : sync === 'no' ? false : null,
    virtualization: virt ? clip(virt, 40) : null,
  }
}

export function parsePackages(out: string): PackagesFacts {
  const s = sections(out)
  const list: PackagesFacts['list'] = []
  let upgradable = 0
  let security = 0
  for (const l of lines(s.get('upgradable'))) {
    // openssl/jammy-updates,jammy-security 3.0.2-0ubuntu1.15 amd64 [upgradable from: 3.0.2-0ubuntu1.14]
    const m = /^([^/\s]+)\/(\S+)\s+(\S+)\s+\S+\s+\[upgradable from:\s*([^\]]+)\]/.exec(l)
    if (!m) continue
    upgradable++
    const sec = /-security\b/.test(m[2]!)
    if (sec) security++
    if (list.length < 300) list.push({ name: clip(m[1]!, 120), from: clip(m[4]!.trim(), 120), to: clip(m[3]!, 120), security: sec })
  }
  const free = { var: null as number | null, boot: null as number | null }
  for (const l of lines(s.get('df')).slice(1)) {
    const p = l.split(/\s+/)
    const avail = Number(p[3])
    if (p[5] === '/var' || (p[5] === '/' && free.var === null)) free.var = Number.isFinite(avail) ? avail : null
    if (p[5] === '/boot') free.boot = Number.isFinite(avail) ? avail : null
  }
  const last = /Start-Date:\s*(.+)$/.exec(s.get('lastapt') ?? '')
  return {
    upgradable,
    security,
    list,
    held: lines(s.get('held')).slice(0, 200).map((x) => clip(x, 120)),
    rebootRequired: (s.get('reboot') ?? '').includes('yes'),
    rebootPackages: [...new Set(lines(s.get('rebootpkgs')))].slice(0, 100).map((x) => clip(x, 120)),
    lastAptAt: last ? clip(last[1]!.trim(), 40) : null,
    freeMb: free,
  }
}

export function parseServices(out: string): ServicesFacts {
  const s = sections(out)
  const listening: ServicesFacts['listening'] = []
  for (const l of lines(s.get('listen'))) {
    const p = l.split(/\s+/)
    if (p.length < 5) continue
    const local = p[4]!
    const i = local.lastIndexOf(':')
    const port = Number(local.slice(i + 1))
    if (!Number.isFinite(port)) continue
    const proc = /users:\(\("([^"]+)"/.exec(l)
    if (listening.length < 300) listening.push({ proto: clip(p[0]!, 10), address: clip(local.slice(0, i), 80), port, process: proc ? clip(proc[1]!, 80) : null })
  }
  return {
    failed: lines(s.get('failed')).map((l) => clip(l.split(/\s+/)[0]!, 160)).slice(0, 200),
    running: num(lines(s.get('running'))[0]) ?? 0,
    enabled: num(lines(s.get('enabled'))[0]) ?? 0,
    listening,
  }
}

export function parseContainers(out: string): ContainersFacts {
  const s = sections(out)
  const docker = lines(s.get('docker'))[0] ?? null
  const compose: ContainersFacts['compose'] = []
  let ls: { Name?: string; ConfigFiles?: string }[] = []
  try {
    const raw = JSON.parse(s.get('composels') || '[]') as unknown
    ls = Array.isArray(raw) ? (raw as typeof ls) : []
  } catch {
    ls = []
  }
  for (const p of ls.slice(0, 100)) if (p.Name) compose.push({ project: clip(p.Name, 120), configFiles: clip(p.ConfigFiles ?? '', 500), services: [] })
  const other: ContainersFacts['other'] = []
  for (const l of lines(s.get('ps'))) {
    const [name, image, state, status, project, service] = l.split('\t')
    if (!name || !image) continue
    const health = /\((healthy|unhealthy|health: starting)\)/.exec(status ?? '')?.[1] ?? null
    let c = project ? compose.find((x) => x.project === project) : undefined
    if (project && !c && compose.length < 100) {
      c = { project: clip(project, 120), configFiles: '', services: [] }
      compose.push(c)
    }
    if (c && c.services.length < 100) c.services.push({ service: clip(service || name, 120), image: clip(image, 300), state: clip(state ?? '', 40), health })
    else if (!c && other.length < 200) other.push({ name: clip(name, 120), image: clip(image, 300), state: clip(state ?? '', 40) })
  }
  return { docker: docker ? clip(docker, 80) : null, compose, other }
}

export function parseStorage(out: string): StorageFacts {
  const s = sections(out)
  const filesystems: StorageFacts['filesystems'] = []
  for (const l of lines(s.get('df')).slice(1)) {
    const p = l.split(/\s+/)
    if (p.length < 7) continue
    const [source, fstype, size, used, , pct] = p
    filesystems.push({ source: clip(source!, 300), target: clip(p.slice(6).join(' '), 300), fstype: clip(fstype!, 40), sizeMb: Number(size) || 0, usedMb: Number(used) || 0, usePercent: Number(pct!.replace('%', '')) || 0 })
  }
  const blockDevices: StorageFacts['blockDevices'] = []
  for (const l of lines(s.get('lsblk'))) {
    const f: Record<string, string> = {}
    for (const m of l.matchAll(/([A-Z]+)="([^"]*)"/g)) f[m[1]!] = m[2]!
    if (!f.NAME) continue
    blockDevices.push({ name: clip(f.NAME, 80), sizeMb: Math.round((Number(f.SIZE) || 0) / 1048576), type: clip(f.TYPE ?? '', 20), fstype: f.FSTYPE ? clip(f.FSTYPE, 40) : null, mountpoint: f.MOUNTPOINT ? clip(f.MOUNTPOINT, 300) : null })
  }
  const fstab: StorageFacts['fstab'] = []
  for (const l of lines(s.get('fstab'))) {
    const p = l.split(/\s+/)
    if (p.length < 3) continue
    // Mount options can name a password (cifs `password=`), an account (`user=`, `username=`) or a credentials file
    // (`credentials=`): those values are dropped here (not all secrets, but they help an attacker), and core re-checks.
    const options = (p[3] ?? '')
      .split(',')
      .map((o) => (/^(pass(word)?|pw|secret|token|user(name)?|credentials|cred)=/i.test(o) ? `${o.split('=')[0]}=[hidden]` : o))
      .join(',')
    fstab.push({ spec: clip(p[0]!, 300), file: clip(p[1]!, 300), type: clip(p[2]!, 40), options: clip(options, 300) })
  }
  return {
    filesystems: filesystems.slice(0, 200),
    blockDevices: blockDevices.slice(0, 200),
    fstab: fstab.slice(0, 100),
    networkMounts: filesystems.filter((f) => /^(nfs|nfs4|cifs|smb3|fuse\.sshfs|glusterfs|ceph)$/.test(f.fstype)).length,
  }
}

/** Directives that matter for hardening (§11.4); their values are short settings, never secrets. */
const NGINX_SETTINGS = ['ssl_protocols', 'ssl_ciphers', 'ssl_prefer_server_ciphers', 'server_tokens', 'client_max_body_size', 'limit_req_zone', 'limit_req', 'ssl_session_tickets', 'ssl_stapling']
/** Lines never read for anything but a count (§4.4). */
const HIDDEN_LINE = /(pass(word)?|auth_basic_user_file|authorization|ssl_certificate_key|secret|token|api[_-]?key)/i

export function parseWeb(out: string): WebFacts {
  const s = sections(out)
  const nginxV = /nginx\/(\S+)/.exec(s.get('nginxv') ?? '')
  const caddy = lines(s.get('caddy'))[0]
  const haproxy = /version\s+(\S+)/i.exec(s.get('haproxy') ?? '')
  const apache = /Apache\/(\S+)/.exec(s.get('apache') ?? '')
  const server = nginxV ? 'nginx' : caddy ? 'caddy' : haproxy ? 'haproxy' : apache ? 'apache' : null
  const version = nginxV?.[1] ?? caddy ?? haproxy?.[1] ?? apache?.[1] ?? null
  const t = (s.get('nginxt') ?? '').trim()
  const sites: WebFacts['sites'] = []
  const settings: Record<string, string[]> = {}
  let hiddenLines = 0
  let depth = 0
  let serverDepth = -1
  let cur: WebFacts['sites'][number] | null = null
  const headers = new Set<string>()
  for (const raw of (s.get('nginxT') ?? '').split('\n')) {
    const line = raw.replace(/#.*$/, '').trim()
    if (!line) continue
    // The hardening directives are read even when their name looks like a secret's (`server_tokens`).
    if (HIDDEN_LINE.test(line) && !NGINX_SETTINGS.includes(line.split(/\s+/)[0]!)) {
      hiddenLines++
      depth += (line.match(/{/g) ?? []).length - (line.match(/}/g) ?? []).length
      continue
    }
    if (/^server\s*{/.test(line) && serverDepth < 0) {
      cur = { serverNames: [], listen: [], tls: false }
      serverDepth = depth
    }
    const d = /^([a-z_]+)\s+([^;{]*);/.exec(line)
    if (d) {
      const [, name, value] = d as unknown as [string, string, string]
      if (cur && name === 'server_name') cur.serverNames.push(...value.split(/\s+/).filter(Boolean).map((x) => clip(x, 200)))
      if (cur && name === 'listen') {
        cur.listen.push(clip(value.trim(), 80))
        if (/\bssl\b|\b443\b/.test(value)) cur.tls = true
      }
      if (name === 'add_header') headers.add(clip(value.trim().split(/\s+/)[0]!, 200))
      if (NGINX_SETTINGS.includes(name)) {
        const v = (settings[name] ??= [])
        if (v.length < 20 && !v.includes(value.trim())) v.push(clip(value.trim(), 200))
      }
    }
    depth += (line.match(/{/g) ?? []).length - (line.match(/}/g) ?? []).length
    if (cur && depth <= serverDepth) {
      cur.serverNames = cur.serverNames.slice(0, 50)
      cur.listen = cur.listen.slice(0, 20)
      if (sites.length < 200) sites.push(cur)
      cur = null
      serverDepth = -1
    }
  }
  if (headers.size) settings.add_header = [...headers].slice(0, 20)
  return { server, version: version ? clip(version, 120) : null, configTest: t === 'ok' ? 'ok' : t === 'failed' ? 'failed' : 'not_run', sites, settings, hiddenLines }
}

export const PARSERS: Record<Exclude<FactSet, 'disk'>, (out: string) => unknown> = {
  system: parseSystem,
  packages: parsePackages,
  services: parseServices,
  containers: parseContainers,
  storage: parseStorage,
  web: parseWeb,
}
