<script setup lang="ts">
import type { BoardColumn, ClosedBoardPage, ClosedState } from '@yoda/shared'
import { computed, reactive, useI18n, useMe } from '#imports'
import { BOARD_STATES, boardCount, closedStates, filterBoard, openOwners, ownerChoices, type BoardOwner, type BoardState } from '~/utils/statusBoard'

/**
 * The project's board with its status and owner filters: every open item at its step, and on request the done and
 * cancelled ones in columns of their own at the end. The page holds the filters (in the address, useBoardFilters).
 */
const props = defineProps<{ projectId: string; columns: BoardColumn[]; members: BoardOwner[] }>()
const state = defineModel<BoardState>('state', { default: 'open' })
const owner = defineModel<string | null>('owner', { default: null })
const { t, locale } = useI18n()
const { me } = useMe()

const closed = computed(() => closedStates(state.value))
const showsOpen = computed(() => state.value === 'open' || state.value === 'all')
/** What each closed column has loaded; none while it loads. */
const pages = reactive<Partial<Record<ClosedState, Pick<ClosedBoardPage, 'total' | 'owners'> | null>>>({})
/** The names stay known after a filter or a reload takes the person's items away. */
const closedOwners = reactive(new Map<string, BoardOwner>())
function onLoaded(s: ClosedState, page: Pick<ClosedBoardPage, 'total' | 'owners'> | null) {
  pages[s] = page
  for (const o of page?.owners ?? []) closedOwners.set(o.id, o)
}

const visible = computed(() => filterBoard(props.columns, owner.value))
const openShown = computed(() => boardCount(visible.value))
/** Every item the filters match, loaded or not; null until the closed columns have said how many they hold. */
const count = computed(() => {
  const totals = closed.value.map((s) => pages[s]?.total ?? null)
  return totals.includes(null) ? null : totals.reduce<number>((n, x) => n + x!, showsOpen.value ? openShown.value : 0)
})
const activeIds = computed(() => props.columns.flatMap((c) => c.items.map((i) => i.id)).sort().join())

const states = computed(() => BOARD_STATES.map((value) => ({ value, title: t(`status.boardFilter.${value}`) })))
const owners = computed(() => {
  const known = [...openOwners(props.columns), ...closedOwners.values()]
  const picked = owner.value
  // A link may name someone with nothing on the board: still that person's (empty) view, not everyone's.
  if (picked && !known.some((o) => o.id === picked)) known.push(props.members.find((m) => m.id === picked) ?? { id: picked, name: t('status.boardFilter.unknownOwner') })
  return [
    { value: 'all', title: t('status.boardFilter.everyone') },
    { value: 'mine', title: t('status.boardFilter.mine') },
    ...ownerChoices(known, me.value?.id, locale.value).map((o) => ({ value: o.id, title: o.name })),
  ]
})
const ownerChoice = computed({
  get: () => (owner.value === null ? 'all' : owner.value === me.value?.id ? 'mine' : owner.value),
  set: (v) => { owner.value = v === 'all' ? null : v === 'mine' ? (me.value?.id ?? null) : v },
})
</script>

<template>
  <section aria-labelledby="status-board-title" data-testid="board-section">
    <div class="board-section__title">
      <h2 id="status-board-title" class="text-subtitle-1">{{ t('status.board') }}</h2>
      <span class="count-pill" aria-hidden="true" data-testid="board-count">{{ count ?? '…' }}</span>
      <span class="d-sr-only" role="status">{{ count === null ? '' : t('status.boardFilter.count', { n: count }, count) }}</span>
      <v-spacer />
      <span class="text-caption text-medium-emphasis d-none d-sm-inline">{{ t(showsOpen ? 'status.boardHint' : 'status.closed.hint') }}</span>
    </div>
    <div class="board-section__filters">
      <v-select v-model="state" :items="states" :label="t('status.boardFilter.state')" hide-details class="board-section__filter" data-testid="board-filter-state" />
      <v-select v-model="ownerChoice" :items="owners" :label="t('status.boardFilter.owner')" hide-details class="board-section__filter" data-testid="board-filter-owner" />
    </div>
    <StatusClosedColumn v-if="!showsOpen" :key="state" wide :project-id="projectId" :state="closed[0]!" :owner="owner" :active-ids="activeIds" @loaded="onLoaded" />
    <StatusBoard v-else-if="openShown || state === 'all'" :columns="visible" :extra="closed.length">
      <StatusClosedColumn v-for="s in closed" :key="s" :project-id="projectId" :state="s" :owner="owner" :active-ids="activeIds" @loaded="onLoaded" />
    </StatusBoard>
    <p v-else-if="owner === null" class="text-medium-emphasis mb-2" data-testid="board-empty">{{ t('status.boardEmpty') }}</p>
    <div v-else class="d-flex flex-wrap align-center ga-2 text-medium-emphasis" data-testid="board-no-match">
      {{ t('status.boardFilter.none') }}
      <v-btn variant="text" color="primary" size="small" data-testid="board-filter-clear" @click="owner = null">{{ t('status.boardFilter.clear') }}</v-btn>
    </div>
  </section>
</template>

<style scoped>
.board-section__title { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
.board-section__title h2 { margin: 0; font-weight: 600; }
.board-section__filters { display: flex; gap: 12px; margin-bottom: 12px; }
.board-section__filter { flex: 1 1 0; min-width: 0; max-width: 260px; }
@media (max-width: 599px) { .board-section__filters { gap: 8px; } .board-section__filter { max-width: none; } }
</style>
