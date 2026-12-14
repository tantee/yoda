import { createHash } from 'node:crypto'
import { approvalBindingText, type ToolApprovalState } from '@yoda/shared'

/** 1.80.0: the binding of an approval (sha256 of the run, the tool, where it runs and the exact call), as core computes it. */
export const approvalBinding = (i: { runId: string; tool: string; command: string; cwd: string }) => createHash('sha256').update(approvalBindingText(i)).digest('hex')

const DECIDER: Record<string, string> = {
  rule: "the project's standing approval",
  ai: "Yoda's AI supervisor",
  person: 'a person',
  policy: "Yoda's policy",
  timeout: 'nobody in time',
}

/** One line for the runner's log: what was decided and by whom. */
export function describeDecision(st: Pick<ToolApprovalState, 'status' | 'decidedBy'>): string {
  const by = st.decidedBy ? DECIDER[st.decidedBy] ?? st.decidedBy : 'nobody'
  return st.status === 'approved' ? `approved by ${by}` : st.status === 'denied' ? `refused by ${by}` : st.status === 'expired' ? 'not answered in time' : 'still pending'
}

/** The message the agent reads when its call is not allowed: who refused it, their words, and what to do. */
export function denialMessage(st: Pick<ToolApprovalState, 'status' | 'decidedBy' | 'note'>): string {
  const note = st.note?.trim() ? ` Their note: ${st.note.trim().slice(0, 500)}` : ''
  if (st.status === 'expired' || st.status === 'pending') {
    // 1.82.0: a clear way on, never a dead end: carry on, or (only if nothing else works) stop for the answer.
    return `Not approved in time: nobody answered, so it was not run.${note} Continue without it or choose another way (builds and tests: yoda-check). Do not ask about it with ask_human: the request stays on the task page, where a person can still approve it. Only if you truly cannot finish without it, call await_approval with your runId and stop; your final message then starts with ASKED_HUMAN, and the round resumes in this session once a person answers.`
  }
  const by = st.decidedBy ? DECIDER[st.decidedBy] ?? st.decidedBy : 'the supervisor'
  return `Refused by ${by}.${note} Do not try the same thing another way; carry on without it, and say in your summary what you could not run.`
}

/** How often the runner asks core for the answer while the agent waits. */
export const APPROVAL_POLL_MS = 5_000
