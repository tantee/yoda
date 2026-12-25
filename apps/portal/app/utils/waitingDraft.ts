import type { WaitingDraft } from '@yoda/shared'

/** What a refused hand-off says still waits in the person's task draft; null for any other error. */
export function waitingDraftOf(e: unknown): WaitingDraft | null {
  const d = (e as { data?: { reason?: string; waiting?: WaitingDraft } } | null)?.data
  return d?.reason === 'draft_changed' && d.waiting ? d.waiting : null
}

/** The ids to send back as `dropDraft`: exactly what the person was shown, so anything newer is refused again. */
export const waitingIds = (w: WaitingDraft): string[] => [...w.files.map((f) => f.id), ...(w.proposalId ? [w.proposalId] : []), ...(w.typedId ? [w.typedId] : [])]
