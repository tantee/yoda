<script setup lang="ts">
import type { BoardColumn } from '@yoda/shared'
import { computed, ref, useI18n, useMe } from '#imports'
import { boardCount, boardOwners, filterBoard } from '~/utils/statusBoard'

/** The board of every active work item of the project, everyone's until the reader picks an owner. */
const props = defineProps<{ columns: BoardColumn[] }>()
const { t, locale } = useI18n()
const { me } = useMe()

const pickedOwner = ref('all')
const owners = computed(() => [
  { value: 'all', title: t('status.boardFilter.everyone') },
  { value: 'mine', title: t('status.boardFilter.mine') },
  ...boardOwners(props.columns, me.value?.id, locale.value).map((o) => ({ value: o.id, title: o.name })),
])
/** A live reload may take away the picked person's last item: then everyone shows again. */
const owner = computed({
  get: () => (owners.value.some((o) => o.value === pickedOwner.value) ? pickedOwner.value : 'all'),
  set: (v) => { pickedOwner.value = v },
})
const total = computed(() => boardCount(props.columns))
const visible = computed(() => filterBoard(props.columns, owner.value, me.value?.id))
const shown = computed(() => boardCount(visible.value))
</script>

<template>
  <section aria-labelledby="status-board-title" data-testid="board-section">
    <div class="board-section__title">
      <h2 id="status-board-title" class="text-subtitle-1">{{ t('status.board') }}</h2>
      <span class="count-pill" aria-hidden="true" data-testid="board-count">{{ shown }}</span>
      <span class="d-sr-only" role="status">{{ t('status.boardFilter.count', { n: shown }, shown) }}</span>
      <v-spacer />
      <span class="text-caption text-medium-emphasis d-none d-sm-inline">{{ t('status.boardHint') }}</span>
    </div>
    <p v-if="!total" class="text-medium-emphasis mb-2" data-testid="board-empty">{{ t('status.boardEmpty') }}</p>
    <template v-else>
      <v-select v-model="owner" :items="owners" :label="t('status.boardFilter.owner')" hide-details class="board-section__filter" data-testid="board-filter-owner" />
      <StatusBoard v-if="shown" :columns="visible" />
      <div v-else class="d-flex flex-wrap align-center ga-2 text-medium-emphasis" data-testid="board-no-match">
        {{ t('status.boardFilter.none') }}
        <v-btn variant="text" color="primary" size="small" data-testid="board-filter-clear" @click="owner = 'all'">{{ t('status.boardFilter.clear') }}</v-btn>
      </div>
    </template>
  </section>
</template>

<style scoped>
.board-section__title { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
.board-section__title h2 { margin: 0; font-weight: 600; }
.board-section__filter { max-width: 260px; margin-bottom: 12px; }
@media (max-width: 599px) { .board-section__filter { max-width: none; } }
</style>
