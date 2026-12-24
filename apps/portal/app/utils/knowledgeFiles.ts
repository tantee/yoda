import type { Attachment, AttachmentKnowledge, KnowledgeEntry } from '@yoda/shared'

/**
 * The project's files on the Knowledge tab (1.122.0): the ones that became knowledge, together per entry, and the
 * rest (waiting for the AI, screened out, never screened) folded away. Pure functions over the loaded files.
 */

export interface KnowledgeFileGroup {
  /** The live entry the files belong to; null for a kept file whose entry is gone. */
  entryId: string | null
  title: string
  /** An AI summary of the files; false for a file kept as it is. */
  summary: boolean
  files: Attachment[]
}

export const isKnowledgeFile = (a: Pick<Attachment, 'knowledge'>): boolean => a.knowledge?.state === 'summarized' || a.knowledge?.state === 'kept'

export function splitFiles(files: Attachment[], entries: Pick<KnowledgeEntry, 'id' | 'title'>[]): { groups: KnowledgeFileGroup[]; known: number; rest: Attachment[] } {
  const titles = new Map(entries.map(e => [e.id, e.title]))
  const groups = new Map<string, KnowledgeFileGroup>()
  const rest: Attachment[] = []
  let known = 0
  for (const a of files) {
    if (!isKnowledgeFile(a)) {
      rest.push(a)
      continue
    }
    known++
    const summary = a.knowledge!.state === 'summarized'
    const entryId = a.knowledge!.entryId
    const key = entryId ?? a.id
    const g = groups.get(key)
    if (g) {
      g.files.push(a)
      g.summary ||= summary
    } else groups.set(key, { entryId, title: (entryId && titles.get(entryId)) || a.fileName, summary, files: [a] })
  }
  return { groups: [...groups.values()], known, rest }
}

export const matchesFile = (a: Pick<Attachment, 'fileName'>, q: string): boolean => {
  return a.fileName.toLowerCase().includes(q.trim().toLowerCase())
}

/** The i18n key of why a file is where it is; the AI's own words (`note`) are shown instead when it gave some. */
export function fileReasonKey(k: AttachmentKnowledge): string | null {
  if (k.reason === 'person') return `knowledge.files.reason.person_${k.state === 'kept' ? 'kept' : 'skipped'}`
  if (k.reason === 'undecided') return k.state === 'waiting' ? null : `knowledge.files.reason.undecided_${k.state === 'kept' ? 'kept' : 'skipped'}`
  if (k.reason === 'sensitive') return `knowledge.files.reason.sensitive_${k.state === 'kept' ? 'kept' : 'skipped'}`
  return k.reason ? `knowledge.files.reason.${k.reason}` : null
}

/** A file may be kept as knowledge (its text becomes an entry): it has text and is not knowledge as it is already. */
export const canKeep = (a: Attachment): boolean => a.hasText && a.knowledge?.state !== 'kept'
/** Leaving a file out: anything not left out by a person's word already, and that could be knowledge at all. */
export const canSkip = (a: Attachment): boolean => isKnowledgeFile(a) || a.knowledge?.state === 'waiting'
