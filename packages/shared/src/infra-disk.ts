import { z } from 'zod'

/**
 * What fills a server's disk (1.127.0, docs/design/2026-12-25-ai-server-investigation.md §3): the `disk` fact set, read
 * only like the others, for servers a looking session may not open (patient data). Sizes are MiB. It names only the fixed
 * system folders below and gives totals instead of names: the runner leaves the names on the server, and core drops
 * them again when it stores and shows them.
 */

/** At most this many servers in one run with the `disk` set: each may take the whole time limit. */
export const DISK_MAX_HOSTS = 10
/** The seconds one server's reading may take; what was not reached by then is reported as not finished. */
export const DISK_TIME_LIMIT_SECONDS = 170
/** Folders are read this many levels deep, and listed from this size. */
export const DISK_FOLDER_DEPTH = 4
export const DISK_FOLDER_MIN_MB = 50
export const DISK_MAX_FOLDERS = 150

/** The only folders named: every Linux server has them. */
export const DISK_SYSTEM_FOLDERS: readonly string[] = [
  '/', '/boot', '/etc', '/home', '/opt', '/root', '/srv', '/tmp', '/usr', '/usr/lib', '/usr/local', '/usr/share', '/usr/src',
  '/var', '/var/backups', '/var/cache', '/var/cache/apt', '/var/crash', '/var/lib', '/var/lib/apt', '/var/lib/containerd',
  '/var/lib/docker', '/var/lib/docker/buildkit', '/var/lib/docker/containers', '/var/lib/docker/image', '/var/lib/docker/overlay2',
  '/var/lib/docker/volumes', '/var/lib/mysql', '/var/lib/postgresql', '/var/lib/snapd', '/var/log', '/var/log/journal', '/var/mail',
  '/var/spool', '/var/tmp', '/var/www',
]
const isSystemFolder = (p: string) => DISK_SYSTEM_FOLDERS.includes(p)

const s = (max: number) => z.string().max(max)
const n = z.number().finite().min(0)

/**
 * How far one part got. `partial`: some of it could not be read, or the list was cut; `timed_out`: the time limit came
 * first; `none`: the server has nothing of the kind; `not_supported`: not a Debian or Ubuntu server.
 */
export const DiskPartState = z.enum(['ok', 'partial', 'timed_out', 'none', 'not_supported', 'failed'])
export type DiskPartState = z.infer<typeof DiskPartState>

export const DiskFacts = z.object({
  /** Read as root; without it, folders the login may not open are missing. */
  asRoot: z.boolean(),
  seconds: n,
  /** `skipped`: a data disk, not looked into; `failed`: its folders could not be read. */
  filesystems: z.array(z.object({ target: s(300), fstype: s(40), sizeMb: n, usedMb: n, usePercent: n, state: z.enum(['ok', 'timed_out', 'skipped', 'small', 'failed']), measuredMb: n.nullable() })).max(60),
  networkMounts: n,
  folders: z.array(z.object({ path: s(400), mb: n })).max(DISK_MAX_FOLDERS * 2),
  docker: z.object({
    state: DiskPartState,
    root: s(300).nullable(),
    /** `reclaimableMb`: what Docker itself counts as not used by any container. */
    images: z.object({ count: n, mb: n, reclaimableMb: n }).nullable(),
    containers: z.object({ count: n, mb: n }).nullable(),
    volumes: z.object({ count: n, mb: n, unusedMb: n }).nullable(),
    buildCache: z.object({ count: n, mb: n }).nullable(),
    /** `mb`: what only this image takes (layers it shares are not counted); `containers`: how many use it, stopped ones too. */
    imageList: z.array(z.object({ id: s(80), name: s(300), mb: n, containers: n })).max(100),
  }),
  logs: z.object({
    state: DiskPartState,
    journalMb: n.nullable(),
    /** Files of 10 MB or more under /var/log (the journal is not in here). */
    files: z.object({ count: n, mb: n }),
    /** What containers wrote to their own logs (Docker keeps them until a limit is set). */
    containers: z.object({ count: n, mb: n }),
  }),
  apt: z.object({ state: DiskPartState, cacheMb: n.nullable() }),
  kernels: z.object({
    state: DiskPartState,
    running: s(120),
    list: z.array(z.object({ release: s(120), running: z.boolean(), newest: z.boolean(), mb: n, packages: z.array(s(120)).max(12) })).max(40),
  }),
})
export type DiskFacts = z.infer<typeof DiskFacts>

/** The facts with nothing below the fixed system folders, whatever a runner sent. */
export function diskSystemOnly(f: DiskFacts): DiskFacts {
  return {
    ...f,
    folders: f.folders.filter((x) => isSystemFolder(x.path)),
    docker: { ...f.docker, root: f.docker.root && isSystemFolder(f.docker.root) ? f.docker.root : null },
  }
}

/** For the AI on a masked server: no mount points or image names either (as its other facts are masked). */
export function diskForMaskedAi(f: DiskFacts): DiskFacts {
  const m = diskSystemOnly(f)
  return {
    ...m,
    filesystems: m.filesystems.map((x, i) => ({ ...x, target: isSystemFolder(x.target) ? x.target : `disk-${i + 1}` })),
    docker: { ...m.docker, imageList: m.docker.imageList.map((x, i) => ({ ...x, name: `image-${i + 1}` })) },
  }
}

export type DiskItemKind = 'docker' | 'system' | 'journal' | 'logs' | 'apt' | 'folder' | 'rest' | 'unread'
/** One line of "what takes the space": lines never overlap. `rest`: what is left in `path` beside the lines above it. */
export type DiskItem = { kind: DiskItemKind; path: string; mb: number; percent: number }

const within = (p: string, dir: string) => p !== dir && (dir === '/' ? p.startsWith('/') : p.startsWith(`${dir}/`))

/**
 * What takes one file system's space, largest first, without counting anything twice: a folder is opened as long as
 * something listed inside it is large, and what is left over stays as "the rest of" that folder. `unread` is what the
 * file system uses and no folder shows (deleted files a program still holds open, or folders not read in time).
 */
export function diskItems(f: DiskFacts, target: string): DiskItem[] {
  const fs = f.filesystems.find((x) => x.target === target)
  if (!fs || !fs.usedMb) return []
  const others = f.filesystems.map((x) => x.target).filter((t) => within(t, target))
  const mine = f.folders.filter((x) => (x.path === target || within(x.path, target)) && !others.some((o) => x.path === o || within(x.path, o)))
  const known = new Map<string, DiskItemKind>([['/usr', 'system'], ['/var/log/journal', 'journal'], ['/var/log', 'logs'], ['/var/cache/apt', 'apt'], ['/var/lib/docker', 'docker']])
  if (f.docker.root) known.set(f.docker.root, 'docker')
  const closed = (p: string) => ['docker', 'system', 'apt', 'journal'].includes(known.get(p) ?? '')
  const out: DiskItem[] = []
  const add = (kind: DiskItemKind, path: string, mb: number) => mb >= 1 && out.push({ kind, path, mb, percent: Math.round((mb / fs.usedMb) * 1000) / 10 })
  const open = (path: string, mb: number) => {
    const inside = closed(path) ? [] : mine.filter((x) => within(x.path, path))
    const children = inside.filter((x) => !inside.some((y) => within(x.path, y.path)))
    if (!children.length) return add(known.get(path) ?? 'folder', path, mb)
    for (const c of children) open(c.path, c.mb)
    add(known.get(path) ?? 'rest', path, mb - children.reduce((a, c) => a + c.mb, 0))
  }
  const top = mine.find((x) => x.path === target)
  if (top) open(target, top.mb)
  // The time limit came first: the folders that were finished, each on its own.
  else for (const c of mine.filter((x) => !mine.some((y) => within(x.path, y.path)))) open(c.path, c.mb)
  const unread = fs.usedMb - out.reduce((a, i) => a + i.mb, 0)
  if (unread >= Math.max(DISK_FOLDER_MIN_MB, fs.usedMb * 0.02)) add('unread', target, unread)
  return out.sort((a, b) => b.mb - a.mb)
}
