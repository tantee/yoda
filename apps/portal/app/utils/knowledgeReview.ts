import { KNOWLEDGE_DECIDE_MAX, knowledgeProposalKind, type KnowledgeDecideResult, type KnowledgeEntry, type KnowledgeProposalKind } from '@yoda/shared'

/** Drafts waiting for a person (1.118.0): what they propose, and deciding many of them together. */
export const PROPOSAL_KINDS: KnowledgeProposalKind[] = ['new', 'changed', 'retired']
export const PROPOSAL_ICONS = { new: 'mdi-plus-circle-outline', changed: 'mdi-file-compare', retired: 'mdi-archive-outline' } as const

export function countKinds(entries: KnowledgeEntry[]): Record<KnowledgeProposalKind, number> {
  const out = { new: 0, changed: 0, retired: 0 }
  for (const e of entries) {
    const k = knowledgeProposalKind(e)
    if (k) out[k]++
  }
  return out
}

/**
 * Sends a selection in the sizes the server takes, one after another, and adds the answers up. A call that fails ends
 * it: what was decided before stays decided, and `failed` carries the error.
 */
export async function decideAll(
  send: (body: { action: 'confirm' | 'discard'; ids: string[]; kinds: KnowledgeProposalKind[] }) => Promise<KnowledgeDecideResult>,
  action: 'confirm' | 'discard',
  ids: string[],
  kinds: KnowledgeProposalKind[],
): Promise<KnowledgeDecideResult & { failed?: unknown }> {
  const out: KnowledgeDecideResult & { failed?: unknown } = { done: [], skipped: [] }
  for (let i = 0; i < ids.length; i += KNOWLEDGE_DECIDE_MAX) {
    try {
      const r = await send({ action, ids: ids.slice(i, i + KNOWLEDGE_DECIDE_MAX), kinds })
      out.done.push(...r.done)
      out.skipped.push(...r.skipped)
    } catch (e) {
      out.failed = e
      break
    }
  }
  return out
}

/** Saves text as a file on the person's device. */
export function saveText(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
