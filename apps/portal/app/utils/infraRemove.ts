import { REMOVE_KINDS, parseSeen, seenBytes, seenWarnings, wayBack, type OpsStep, type RemoveSeen, type RunLogEntry } from '@yoda/shared'

/**
 * What a plan takes away, read from the rows of its dry run (1.128.0). The digest of those same rows goes with an
 * approval, so the list on the page is the list that was approved.
 */
export const checkRow = (log: readonly RunLogEntry[] | null | undefined, stepId: string): RunLogEntry | null => log?.find((e) => e.stepId === stepId && e.phase === 'check') ?? null
export const seenOf = (log: readonly RunLogEntry[] | null | undefined, stepId: string): RemoveSeen | null => parseSeen(checkRow(log, stepId)?.expect)

export type Removal = {
  /** Things that go for good. */
  items: number
  bytes: number
  /** Docker could not say what only these images take. */
  atMost: boolean
  /** Bytes of folders that are only moved aside: nothing is free yet. */
  asideBytes: number
  aside: number
  /** The numbers of the steps that cannot be undone, and of those that run a program. */
  forGood: number[]
  programs: number[]
  /** The numbers of the steps that take sign-in or audit records with them. */
  signIn: number[]
}
export function removal(steps: readonly OpsStep[], log: readonly RunLogEntry[] | null | undefined): Removal | null {
  if (!steps.some((s) => REMOVE_KINDS.includes(s.kind) || s.kind === 'program')) return null
  const r: Removal = { items: 0, bytes: 0, atMost: false, asideBytes: 0, aside: 0, forGood: [], programs: [], signIn: [] }
  steps.forEach((s, i) => {
    if (s.kind === 'program') r.programs.push(i + 1)
    if (wayBack(s) === 'none') r.forGood.push(i + 1)
    const seen = REMOVE_KINDS.includes(s.kind) ? seenOf(log, s.id) : null
    if (!seen || (s.kind === 'aside.finish' && s.params.action === 'restore')) return
    if (seenWarnings(s.kind, null, seen, new Date()).some((w) => w.warning === 'sign_in_logs' || w.warning === 'journal_sign_in')) r.signIn.push(i + 1)
    if (s.kind === 'remove.folder' && !s.params.now) {
      r.aside++
      r.asideBytes += seenBytes(seen)
      return
    }
    r.items += seen.items.length
    r.bytes += seenBytes(seen)
    if (seen.what === 'images' && seen.items.some((x) => x.shared)) r.atMost = true
  })
  return r
}
