import { computed } from 'vue'
import type { LocationQuery, LocationQueryRaw } from 'vue-router'
import { BOARD_STATES, type BoardState } from '~/utils/statusBoard'

type QueryRouter = { replace: (to: { query: LocationQueryRaw }) => Promise<unknown> }
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

/**
 * The board's filters, held by the address (`?state=`, `?owner=<person id>`), so a link or a reload shows the same view.
 * The defaults (open items, everyone) are not written, and anything else unknown reads as them.
 */
export function useBoardFilters(route: { query: LocationQuery }, router: QueryRouter) {
  const set = (key: 'state' | 'owner', value: string | undefined) => router.replace({ query: { ...route.query, [key]: value } })
  const state = computed<BoardState>({
    get: () => BOARD_STATES.find((s) => s === route.query.state) ?? 'open',
    set: (v) => { void set('state', v === 'open' ? undefined : v) },
  })
  /** A person's id, never "mine": a link sent to a colleague must show them the sender's view. Null: everyone. */
  const owner = computed<string | null>({
    get: () => (typeof route.query.owner === 'string' && UUID.test(route.query.owner) ? route.query.owner : null),
    set: (v) => { void set('owner', v ?? undefined) },
  })
  return { state, owner }
}
