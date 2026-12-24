<script setup lang="ts">
import type { ClosedBoardItem, ClosedBoardPage, ClosedState } from '@yoda/shared'
import { computed, ref, useApi, useDateFormat, useI18n, watch } from '#imports'

/**
 * The project's done or cancelled items, newest closed first, a page at a time: loaded when the status filter shows this
 * column, never before. Quiet cards with the day they closed and no due, idle or waiting marks: nothing here waits.
 * `wide`: the only column shown, so its cards sit side by side. `activeIds` changes when an item closes or reopens.
 */
const props = defineProps<{ projectId: string; state: ClosedState; owner: string | null; activeIds: string; wide?: boolean }>()
const emit = defineEmits<{ loaded: [state: ClosedState, page: Pick<ClosedBoardPage, 'total' | 'owners'> | null] }>()
const PAGE = 20
const { t } = useI18n()
const { date } = useDateFormat()
const api = useApi()

const items = ref<ClosedBoardItem[]>([])
const total = ref<number | null>(null)
const next = ref<string | null>(null)
const busy = ref(false)
const error = ref<unknown>(null)
const more = computed(() => Math.min(PAGE, (total.value ?? 0) - items.value.length))

let seq = 0
async function load(after: string | null, limit = PAGE) {
  const mine = ++seq
  busy.value = true
  error.value = null
  try {
    const page = await api<ClosedBoardPage>(`/projects/${props.projectId}/board/closed`, {
      query: { state: props.state, limit, ...(props.owner ? { owner: props.owner } : {}), ...(after ? { after } : {}) },
    })
    if (mine !== seq) return
    items.value = after ? [...items.value, ...page.items] : page.items
    total.value = page.total
    next.value = page.next
    emit('loaded', props.state, page)
  } catch (e) {
    if (mine === seq) error.value = e
  } finally {
    if (mine === seq) busy.value = false
  }
}
function restart() {
  items.value = []
  total.value = null
  next.value = null
  emit('loaded', props.state, null)
  void load(null)
}
watch(() => [props.projectId, props.state, props.owner], restart, { immediate: true })
// As many as are on screen, so the reader keeps their place.
watch(() => props.activeIds, () => { void load(null, Math.min(100, Math.max(PAGE, items.value.length))) })
</script>

<template>
  <section class="closed-col" :class="{ 'closed-col--wide': wide }" :data-state="state" :aria-busy="busy" data-testid="board-closed">
    <header class="closed-col__head">
      <v-icon :icon="state === 'done' ? 'mdi-check-circle-outline' : 'mdi-close-circle-outline'" :color="state === 'done' ? 'success' : undefined" size="18" aria-hidden="true" />
      <h3 class="text-body-2 font-weight-medium text-truncate">{{ t(`status.boardFilter.${state}`) }}</h3>
      <span v-if="total !== null" class="count-pill" data-testid="board-closed-total">{{ total }}</span>
    </header>
    <ErrorState v-if="error && !items.length" compact :error="error" data-testid="board-closed-error" @retry="load(null)" />
    <v-skeleton-loader v-else-if="total === null" type="list-item-two-line@3" color="transparent" data-testid="board-closed-loading" />
    <p v-else-if="!items.length" class="closed-col__empty text-caption" data-testid="board-closed-empty">{{ t(`status.closed.empty.${state}`) }}</p>
    <div v-if="items.length" class="closed-col__cards">
      <NuxtLink v-for="item in items" :key="item.id" :to="`/work-items/${item.id}`" class="closed-card" :data-item="item.id" data-testid="board-closed-card">
        <div class="closed-card__title text-body-2">{{ item.title }}</div>
        <div class="closed-card__meta text-caption">
          <time :datetime="item.closedAt" data-testid="board-closed-at">{{ t(`status.closed.on.${item.state}`, { date: date(item.closedAt) }) }}</time>
        </div>
        <div class="closed-card__meta text-caption"><v-icon icon="mdi-account-outline" size="14" aria-hidden="true" /> {{ item.ownerName }}</div>
      </NuxtLink>
    </div>
    <footer v-if="next && total !== null" class="closed-col__foot">
      <span class="text-caption" data-testid="board-closed-shown">{{ t('status.closed.shown', { n: items.length, total }) }}</span>
      <v-btn variant="text" color="primary" size="small" :loading="busy" data-testid="board-closed-more" @click="load(next)">{{ t('status.closed.more', { n: more }) }}</v-btn>
    </footer>
    <p v-if="error && items.length" class="text-caption text-error mb-0" role="alert" data-testid="board-closed-more-error">{{ t('status.closed.moreFailed') }}</p>
  </section>
</template>

<style scoped>
.closed-col { border: 1px dashed rgba(var(--v-theme-on-surface), .28); border-radius: 8px; padding: 8px; min-width: 0; min-height: 120px; display: flex; flex-direction: column; gap: 8px; }
.closed-col__head { display: flex; align-items: center; gap: 6px; padding: 4px 4px 0; }
.closed-col__head h3 { margin: 0; min-width: 0; }
.closed-col__head .count-pill { margin-left: auto; }
.closed-col__empty { color: #556275; text-align: center; margin: 12px 0; }
.closed-col__cards { display: grid; gap: 8px; grid-template-columns: minmax(0, 1fr); }
.closed-col--wide .closed-col__cards { grid-template-columns: repeat(auto-fill, minmax(min(100%, 240px), 1fr)); }
.closed-col--wide .closed-col__head .count-pill { margin-left: 0; }
.closed-col__foot { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 0 8px; color: #556275; }
.closed-card { display: block; border-radius: 8px; padding: 8px 12px; background: rgb(var(--v-theme-surface-light)); color: inherit; text-decoration: none; min-width: 0; }
.closed-card:hover .closed-card__title { text-decoration: underline; }
.closed-card__title { overflow-wrap: anywhere; }
.closed-card__meta { color: #556275; margin-top: 4px; overflow-wrap: anywhere; }
</style>
