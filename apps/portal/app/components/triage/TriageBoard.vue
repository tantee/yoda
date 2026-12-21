<script setup lang="ts">
import type { InboxRequest, RequestLabel } from '@yoda/shared'
import { BOARD_COLUMNS, boardMove, inboxAge, requestLabel, type BoardColumn } from '~/utils/inbox'
import { labelsOf } from '~/utils/triage'

/**
 * The board of the inbox (request triage phase C, §11): one column per state (ใหม่, กำลังพิจารณา, รอข้อมูลผู้ขอ,
 * พร้อมสร้างงาน, เลื่อน/พักไว้). Dragging a tile asks the inbox to change its state (`boardMove` says which moves
 * make sense); every tile also has a "ย้ายไป" menu, so the keyboard can do the same.
 */
const props = defineProps<{ requests: InboxRequest[]; labels: RequestLabel[]; selectedId: string | null }>()
const emit = defineEmits<{ select: [id: string]; move: [id: string, action: NonNullable<ReturnType<typeof boardMove>>] }>()
const { t } = useI18n()
const { dateTime } = useDateFormat()

const columns = computed(() => BOARD_COLUMNS.map(c => ({ ...c, rows: props.requests.filter(r => (c.states as readonly string[]).includes(r.state)) })))
const over = ref<BoardColumn | null>(null)
const dragging = ref<InboxRequest | null>(null)

function onDragStart(e: DragEvent, r: InboxRequest) {
  dragging.value = r
  e.dataTransfer?.setData('text/plain', r.id)
  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
}
function onDragEnd() {
  dragging.value = null
  over.value = null
}
const accepts = (col: BoardColumn) => !!dragging.value && dragging.value.can.triage && !!boardMove(dragging.value.state, col)
function onDrop(col: BoardColumn) {
  const r = dragging.value
  onDragEnd()
  if (!r) return
  const action = boardMove(r.state, col)
  if (action) emit('move', r.id, action)
}
const movesOf = (r: InboxRequest) => r.can.triage ? BOARD_COLUMNS.flatMap(c => { const a = boardMove(r.state, c.key); return a ? [{ col: c.key, action: a }] : [] }) : []
</script>

<template>
  <div class="board" data-testid="triage-board">
    <section
      v-for="c in columns"
      :key="c.key"
      class="board-col"
      :class="{ 'board-col--over': over === c.key && accepts(c.key), 'board-col--off': dragging && !accepts(c.key) }"
      :aria-label="t(`triage.c.board.${c.key}`)"
      :data-testid="`board-col-${c.key}`"
      @dragover.prevent="over = c.key"
      @dragleave="over = over === c.key ? null : over"
      @drop.prevent="onDrop(c.key)"
    >
      <header class="board-col__head">
        <span class="font-weight-medium">{{ t(`triage.c.board.${c.key}`) }}</span>
        <span class="text-caption text-medium-emphasis tabular-nums">{{ c.rows.length }}</span>
      </header>
      <div class="board-col__body">
        <div
          v-for="r in c.rows"
          :key="r.id"
          class="board-tile"
          :class="{ 'board-tile--on': r.id === selectedId }"
          :draggable="r.can.triage"
          data-testid="board-tile"
          @dragstart="onDragStart($event, r)"
          @dragend="onDragEnd"
        >
          <button type="button" class="board-tile__open" @click="emit('select', r.id)">
            <span class="board-tile__title">{{ r.title }}</span>
            <span class="board-tile__meta text-caption">
              <span class="tabular-nums">{{ requestLabel(r.number) }}</span>
              <span v-if="r.projectName">· {{ r.projectName }}</span>
              <span v-if="r.requesters.length > 1">· <v-icon icon="mdi-account-multiple-outline" size="12" aria-hidden="true" /> {{ r.requesters.length }}</span>
              <span :title="dateTime(r.createdAt)">· {{ inboxAge(r.createdAt, t) }}</span>
            </span>
          </button>
          <div class="board-tile__foot">
            <PriorityMark :priority="r.priority" />
            <TriageLabelChip v-for="l in labelsOf(r.labelIds, labels).slice(0, 2)" :key="l.id" :label="l" />
            <span v-if="r.links.some(l => l.kind === 'possible_duplicate')" class="text-caption text-warning"><v-icon icon="mdi-content-duplicate" size="12" :aria-label="t('triage.similar.possible_duplicate')" /></span>
            <v-spacer />
            <v-menu v-if="movesOf(r).length">
              <template #activator="{ props: a }">
                <v-btn v-bind="a" icon="mdi-arrow-right-circle-outline" size="x-small" variant="text" :aria-label="t('triage.c.board.moveTo')" data-testid="board-tile-move" />
              </template>
              <v-list density="compact">
                <v-list-subheader>{{ t('triage.c.board.moveTo') }}</v-list-subheader>
                <v-list-item v-for="m in movesOf(r)" :key="m.col" :title="t(`triage.c.board.${m.col}`)" :data-testid="`board-move-${m.col}`" @click="emit('move', r.id, m.action)" />
              </v-list>
            </v-menu>
          </div>
        </div>
        <div v-if="!c.rows.length" class="board-col__empty text-caption text-medium-emphasis">{{ t('triage.c.board.empty') }}</div>
      </div>
    </section>
  </div>
</template>

<style scoped>
.board { display: grid; grid-template-columns: repeat(5, minmax(200px, 1fr)); gap: 10px; overflow-x: auto; padding-bottom: 4px; }
.board-col { background: rgb(var(--v-theme-background)); border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; display: flex; flex-direction: column; min-height: 240px; transition: border-color .12s, opacity .12s; }
.board-col--over { border-color: rgb(var(--v-theme-primary)); box-shadow: inset 0 0 0 1px rgb(var(--v-theme-primary)); }
.board-col--off { opacity: .55; }
.board-col__head { display: flex; align-items: center; justify-content: space-between; padding: 8px 10px; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.board-col__body { display: flex; flex-direction: column; gap: 8px; padding: 8px; }
.board-col__empty { text-align: center; padding: 12px 0; }
.board-tile { background: rgb(var(--v-theme-surface)); border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 6px; padding: 8px 8px 4px; cursor: grab; }
.board-tile--on { border-color: rgb(var(--v-theme-primary)); box-shadow: inset 3px 0 0 rgb(var(--v-theme-primary)); }
.board-tile__open { display: flex; flex-direction: column; gap: 2px; width: 100%; text-align: left; background: none; border: 0; padding: 0; color: inherit; font: inherit; cursor: pointer; }
.board-tile__title { font-weight: 500; font-size: .875rem; line-height: 1.35; overflow-wrap: anywhere; }
.board-tile__meta { display: flex; flex-wrap: wrap; gap: 0 4px; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.board-tile__foot { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin-top: 4px; min-height: 28px; }
</style>
