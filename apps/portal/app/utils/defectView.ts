import { CAPTURE_CAPS, ConsoleEntry, NetworkEntry, type Attachment, type DefectBuild } from '@yoda/shared'

/**
 * A captured log file (untrusted page data): each entry is validated with the shared schema, invalid ones are
 * dropped and counted, and at most CAPTURE_CAPS.entries are kept. Messages stay plain strings: the card renders
 * them as text only.
 */
export function parseLog(text: string, kind: 'console'): { entries: ConsoleEntry[]; dropped: number }
export function parseLog(text: string, kind: 'network'): { entries: NetworkEntry[]; dropped: number }
export function parseLog(text: string, kind: 'console' | 'network'): { entries: (ConsoleEntry | NetworkEntry)[]; dropped: number } {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return { entries: [], dropped: 0 }
  }
  const list = Array.isArray(raw) ? raw : []
  const schema = kind === 'console' ? ConsoleEntry : NetworkEntry
  const entries: (ConsoleEntry | NetworkEntry)[] = []
  let dropped = 0
  for (const e of list) {
    const r = schema.safeParse(e)
    if (!r.success) dropped++
    else if (entries.length < CAPTURE_CAPS.entries) entries.push(r.data)
    else dropped++
  }
  return { entries, dropped }
}

/** One line for a build: `repo · branch · commit · env`, the commit shortened; empty parts left out. */
export function buildLine(build: DefectBuild | null | undefined): string {
  if (!build) return ''
  const commit = build.commit ? build.commit.slice(0, 12) : ''
  return [build.repo, build.branch, commit, build.env].filter((x) => !!x && String(x).trim()).join(' · ')
}

const ORDER: Record<string, number> = { screenshot: 0, screenshot_full: 1, video: 2, buffer: 3, console: 4, network: 5 }

type Ordered = Pick<Attachment, 'role' | 'fileName'> & { capture?: Attachment['capture'] }
const partNo = (fileName: string) => Number(/(\d+)(?!.*\d)/.exec(fileName)?.[1] ?? Number.MAX_SAFE_INTEGER)

/**
 * The report's order: captures as the tester put them (1.38: by their place, a buffer's parts in turn), then files
 * from an older extension (screenshots, video, buffer), then logs, then files without a role; by name within a role
 * (buffer-2 before buffer-10).
 */
export function orderAttachments<T extends Ordered>(list: T[]): T[] {
  const rank = (a: T) => (a.capture ? -1 : (ORDER[a.role ?? ''] ?? 9))
  return [...list].sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (a.capture?.index ?? 0) - (b.capture?.index ?? 0) ||
      (a.capture?.segment ?? 0) - (b.capture?.segment ?? 0) ||
      a.fileName.localeCompare(b.fileName, undefined, { numeric: true }),
  )
}

/** The gallery (screenshots and videos in the report's order) and the logs below it. */
export function galleryOf<T extends Ordered>(list: T[]): { media: T[]; logs: T[]; other: T[] } {
  const ordered = orderAttachments(list)
  const isLog = (a: T) => a.role === 'console' || a.role === 'network'
  return { media: ordered.filter((a) => a.role && !isLog(a)), logs: ordered.filter(isLog), other: ordered.filter((a) => !a.role) }
}

/**
 * The replay buffer's parts, in playing order (buffer-1.webm, buffer-2.webm, …, by number, not by text), without
 * the ones retention removed. With several buffers in one report (1.38), each capture's parts stay together.
 * The card plays them back to back.
 */
export function bufferPlaylist<T extends Ordered & { purgedAt?: string | null }>(list: T[]): T[] {
  return list
    .filter((a) => a.role === 'buffer' && !a.purgedAt)
    .sort(
      (a, b) =>
        (a.capture?.index ?? -1) - (b.capture?.index ?? -1) ||
        (a.capture?.segment ?? partNo(a.fileName)) - (b.capture?.segment ?? partNo(b.fileName)) ||
        a.fileName.localeCompare(b.fileName),
    )
}

/** The part that plays after `a`: the next part of the same buffer, never another capture's. */
export function nextBufferPart<T extends Ordered & { id: string; purgedAt?: string | null }>(list: T[], a: T): T | undefined {
  const playlist = bufferPlaylist(list)
  const i = playlist.findIndex((x) => x.id === a.id)
  const next = i >= 0 ? playlist[i + 1] : undefined
  return next && (next.capture?.index ?? null) === (a.capture?.index ?? null) ? next : undefined
}

/** The GitLab commit link for a build, when its repo is one of the project's linked repos. */
export function commitUrl(build: DefectBuild | null | undefined, repos: { pathWithNamespace: string; webUrl: string }[]): string | null {
  if (!build?.repo || !build.commit || !/^[0-9a-f]{7,40}$/i.test(build.commit)) return null
  const repo = repos.find((r) => r.pathWithNamespace === build.repo)
  return repo ? `${repo.webUrl.replace(/\/+$/, '')}/-/commit/${build.commit}` : null
}

/** A page URL is opened only when it is http(s); anything else stays text. */
export function safeHttpUrl(url: string): string | null {
  try {
    const u = new URL(url)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : null
  } catch {
    return null
  }
}
