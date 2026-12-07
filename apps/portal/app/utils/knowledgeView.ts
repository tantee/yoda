import type { KnowledgeEntry, KnowledgeSource, KnowledgeStatus, KnowledgeType, Repo } from '@yoda/shared'

/**
 * Knowledge pages for people (the wiki-like list and the reader): plain-text excerpts, filters, facets, sorting,
 * source links and related entries. Pure functions over the entries the page loaded.
 */

export const KNOWLEDGE_TYPES: KnowledgeType[] = ['fact', 'decision', 'document', 'progress', 'memory']

/** Who wrote it: the AI (an AI draft or a workflow task) or a person (written, uploaded, a code host comment). */
export type KnowledgeAuthor = 'ai' | 'person'
export const authorOf = (e: Pick<KnowledgeEntry, 'sourceKind'>): KnowledgeAuthor => (e.sourceKind === 'ai' || e.sourceKind === 'task' ? 'ai' : 'person')

/** The status filter: draft, confirmed, or stale (confirmed but due for review). */
export type KnowledgeStatusFilter = KnowledgeStatus | 'stale'
export type KnowledgeSort = 'recent' | 'title' | 'review'

/** Needs a person: an AI draft or a proposed new version waiting, or a confirmed entry that may be out of date. */
export const needsReview = (e: Pick<KnowledgeEntry, 'status' | 'due'>): boolean => e.status === 'draft' || !!e.due

/**
 * Markdown to one line of plain text for a card: no `#`, `**`, list marks, table pipes or `| --- |` rows, code fences
 * or link targets. Cut at `max` characters on a word when it can be.
 */
export function plainExcerpt(md: string, max = 220): string {
  const lines: string[] = []
  let fenced = false
  for (const raw of (md ?? '').split(/\r?\n/)) {
    const line = raw.trim()
    if (/^(```|~~~)/.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced) {
      if (line) lines.push(line)
      continue
    }
    // Table separator rows and horizontal rules carry no text.
    if (/^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/.test(line) || /^([-*_]\s*){3,}$/.test(line)) continue
    let s = line
      .replace(/^#{1,6}\s+/, '')
      .replace(/^>\s?/, '')
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '')
      .replace(/^\[[ xX]\]\s+/, '')
    if (s.includes('|')) s = s.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim()).filter(Boolean).join(' · ')
    s = s
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/<((?:https?|mailto):[^>]+)>/g, '$1')
      .replace(/(\*\*|__)(.+?)\1/g, '$2')
      .replace(/(\*|_)(\S(?:.*?\S)?)\1/g, '$2')
      .replace(/~~(.+?)~~/g, '$1')
      .replace(/`+([^`]*)`+/g, '$1')
      .replace(/\\([\\`*_{}[\]()#+\-.!|])/g, '$1')
    if (s) lines.push(s)
  }
  const text = lines.join(' ').replace(/\s+/g, ' ').trim()
  if (text.length <= max) return text
  const cut = text.slice(0, max)
  const space = cut.lastIndexOf(' ')
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`
}

export interface KnowledgeHeading {
  level: number
  text: string
  id: string
}

/** A heading's anchor id: lower case, spaces to dashes, Thai kept; `kb-` keeps it apart from the app's own ids. */
export function headingSlug(text: string, taken: Set<string>): string {
  const base = `kb-${
    text
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}\s-]/gu, '')
      .trim()
      .replace(/\s+/g, '-')
      .slice(0, 60) || 'section'
  }`
  let id = base
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`
  taken.add(id)
  return id
}

export interface KnowledgeFilters {
  type?: KnowledgeType | null
  status?: KnowledgeStatusFilter | null
  repo?: string | null
  author?: KnowledgeAuthor | null
  /** Decision records by standing (1.58); `active` includes decisions recorded before (no standing). */
  decision?: 'active' | 'open' | 'superseded' | null
}

/** Repositories an entry cites (`group/app`, lower case). */
export const entryRepos = (e: Pick<KnowledgeEntry, 'sources'>): string[] => [
  ...new Set((e.sources ?? []).flatMap(s => ('repo' in s ? [s.repo.toLowerCase()] : []))),
]

export function matchesFilters(e: KnowledgeEntry, f: KnowledgeFilters): boolean {
  if (f.type && e.type !== f.type) return false
  if (f.status === 'stale' && !e.due) return false
  if (f.status === 'draft' && e.status !== 'draft') return false
  if (f.status === 'confirmed' && e.status !== 'confirmed') return false
  if (f.repo && !entryRepos(e).includes(f.repo.toLowerCase())) return false
  if (f.author && authorOf(e) !== f.author) return false
  if (f.decision && (e.type !== 'decision' || (e.decisionState ?? 'active') !== f.decision)) return false
  return true
}

export function sortEntries<T extends KnowledgeEntry>(list: T[], sort: KnowledgeSort, locale = 'th'): T[] {
  const recent = (a: T, b: T) => b.createdAt.localeCompare(a.createdAt)
  const out = [...list]
  if (sort === 'title') return out.sort((a, b) => a.title.localeCompare(b.title, locale) || recent(a, b))
  if (sort === 'review') return out.sort((a, b) => Number(needsReview(b)) - Number(needsReview(a)) || recent(a, b))
  return out.sort(recent)
}

export interface KnowledgeFacets {
  total: number
  types: Record<KnowledgeType, number>
  review: number
  drafts: number
  stale: number
  repos: { repo: string; count: number }[]
  authors: Record<KnowledgeAuthor, number>
}

/** Counts for the sidebar: per type, needing review, per cited repository (most cited first) and per author. */
export function facetsOf(list: KnowledgeEntry[]): KnowledgeFacets {
  const types = Object.fromEntries(KNOWLEDGE_TYPES.map(t => [t, 0])) as Record<KnowledgeType, number>
  const repos = new Map<string, number>()
  const authors: Record<KnowledgeAuthor, number> = { ai: 0, person: 0 }
  let review = 0
  let drafts = 0
  let stale = 0
  for (const e of list) {
    types[e.type] = (types[e.type] ?? 0) + 1
    if (needsReview(e)) review++
    if (e.status === 'draft') drafts++
    if (e.due) stale++
    authors[authorOf(e)]++
    for (const r of entryRepos(e)) repos.set(r, (repos.get(r) ?? 0) + 1)
  }
  return {
    total: list.length,
    types,
    review,
    drafts,
    stale,
    repos: [...repos].map(([repo, count]) => ({ repo, count })).sort((a, b) => b.count - a.count || a.repo.localeCompare(b.repo)),
    authors,
  }
}

/** The linked repository a source names (by `group/app`, case-insensitive). */
export const repoOf = (s: KnowledgeSource, repos: Repo[]): Repo | undefined =>
  'repo' in s ? repos.find(r => r.pathWithNamespace.toLowerCase() === s.repo.toLowerCase()) : undefined

/**
 * A link to what a source cites: the file at its commit (or the default branch) in GitLab or GitHub, the web page,
 * the other entry's reader page, or the work item / task it was captured from. Null when the repository is not linked to the project (no web address known).
 */
export function sourceHref(s: KnowledgeSource, repos: Repo[], projectId: string): string | null {
  if ('url' in s) return /^https?:\/\//i.test(s.url) ? s.url : null
  if ('knowledgeId' in s) return `/projects/${projectId}/knowledge/${s.knowledgeId}`
  // Knowledge capture (1.49): the work item (and task) the entry was captured from.
  if ('workItemId' in s) return s.taskId ? `/todo/${s.taskId}` : `/work-items/${s.workItemId}`
  // Decision records (1.58): the topic (and the meeting item) the record comes from.
  if ('discussionId' in s) return `/discussions/${s.discussionId}`
  const repo = repoOf(s, repos)
  if (!repo) return null
  const ref = s.commit || repo.defaultBranch
  if (!ref) return repo.webUrl
  const path = s.path.replace(/^\.?\//, '').split('/').map(encodeURIComponent).join('/')
  const base = repo.webUrl.replace(/\/+$/, '')
  return repo.connection?.type === 'github' ? `${base}/blob/${encodeURIComponent(ref)}/${path}` : `${base}/-/blob/${encodeURIComponent(ref)}/${path}`
}

/**
 * Entries on the same source or topic: cited files in common count most, then repositories in common, then words
 * of the title in common; the same type only breaks ties. Never the entry itself (nor another version of it).
 */
export function relatedEntries(entry: KnowledgeEntry, list: KnowledgeEntry[], max = 5): KnowledgeEntry[] {
  const files = (e: KnowledgeEntry) => new Set(e.sources.flatMap(s => ('repo' in s ? [`${s.repo.toLowerCase()}:${s.path.replace(/^\.?\//, '')}`] : [])))
  const words = (e: KnowledgeEntry) => new Set(e.title.toLowerCase().split(/[\s\p{P}]+/u).filter(w => [...w].length >= 3))
  const myFiles = files(entry)
  const myRepos = new Set(entryRepos(entry))
  const myWords = words(entry)
  const scored = list
    .filter(e => e.lineageId !== entry.lineageId && e.id !== entry.id)
    .map((e) => {
      let score = 0
      for (const f of files(e)) if (myFiles.has(f)) score += 4
      for (const r of entryRepos(e)) if (myRepos.has(r)) score += 2
      for (const w of words(e)) if (myWords.has(w)) score += 1
      return { e, score: score ? score + (e.type === entry.type ? 0.5 : 0) : 0 }
    })
    .filter(x => x.score > 0)
    .sort((a, b) => b.score - a.score || b.e.createdAt.localeCompare(a.e.createdAt))
  return scored.slice(0, max).map(x => x.e)
}

/** The entries before and after `id` in the list order (for ← / →), null at either end. */
export function neighbours<T extends { id: string }>(list: T[], id: string): { prev: T | null; next: T | null } {
  const i = list.findIndex(e => e.id === id)
  if (i < 0) return { prev: null, next: null }
  return { prev: list[i - 1] ?? null, next: list[i + 1] ?? null }
}

/** ← / → on the reader, unless the person is typing or a modifier is held. */
export function isNavKey(e: KeyboardEvent): 'prev' | 'next' | null {
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.defaultPrevented) return null
  const t = e.target as HTMLElement | null
  if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.closest?.('[role="listbox"],[role="menu"],[role="tablist"],[role="slider"]'))) return null
  if (e.key === 'ArrowLeft') return 'prev'
  if (e.key === 'ArrowRight') return 'next'
  return null
}

/** The reader page of an entry. */
export const knowledgeHref = (projectId: string, entryId: string): string => `/projects/${projectId}/knowledge/${entryId}`

/** Any entry's page: its project's knowledge, or the shared space for department entries (1.58 decision records). */
export const entryHref = (projectId: string | null, entryId: string): string =>
  projectId ? knowledgeHref(projectId, entryId) : `/shared?tab=knowledge&entry=${entryId}`
