import type { Proposal, Todo } from '@yoda/shared'

/**
 * What a chat proposal refresh keeps from its two requests, loaded apart: the proposals (the cards' content) and
 * /me/todo (which of them this person may decide). One failing never drops the other's result; `failure` is the
 * proposals' error, for the cards to show (null when they loaded). Undefined fields keep what was shown before.
 */
export function settleProposals(
  list: PromiseSettledResult<Proposal[]>,
  todo: PromiseSettledResult<Pick<Todo, 'proposals'>>,
): { byId?: Record<string, Proposal>; decidable?: string[]; failure: unknown; todoFailure: unknown } {
  return {
    byId: list.status === 'fulfilled' ? Object.fromEntries(list.value.map((p) => [p.id, p])) : undefined,
    decidable: todo.status === 'fulfilled' ? todo.value.proposals.map((p) => p.id) : undefined,
    failure: list.status === 'rejected' ? list.reason : null,
    todoFailure: todo.status === 'rejected' ? todo.reason : null,
  }
}
