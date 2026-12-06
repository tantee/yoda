import type { Proposal, Todo } from '@yoda/shared'
import { settleProposals } from '~/utils/proposalsLoad'

/**
 * Proposals for chat action cards. Staff only: requesters cannot list proposals, so their cards show no
 * detail. `decidable` comes from /me/todo, which lists exactly the pending proposals this person may decide.
 * The two load apart: before 1.47.3 a failing /me/todo (a task with runner evidence) also dropped the proposals, and
 * every card showed only "ข้อเสนอ" with nothing to open. `failure` is the error of the list the cards need.
 */
export function useProposals() {
  const { me } = useMe()
  const api = useApi()
  const byId = useState<Record<string, Proposal>>('chatProposals', () => ({}))
  const decidable = useState<string[]>('chatDecidable', () => [])
  const failure = useState<unknown>('chatProposalsFailure', () => null)
  let seq = 0

  async function refresh() {
    if (!me.value?.isStaff) return
    const mine = ++seq
    const [list, todo] = await Promise.allSettled([api<Proposal[]>('/proposals'), api<Todo>('/me/todo')])
    if (mine !== seq) return
    const r = settleProposals(list, todo)
    if (r.byId) byId.value = r.byId
    failure.value = r.failure
    // Without /me/todo the cards still show; only the decide buttons wait for the next refresh.
    if (r.decidable) decidable.value = r.decidable
    if (r.todoFailure) console.error('[proposals] /me/todo failed', r.todoFailure)
  }

  return { byId, decidable, failure, refresh }
}
