<script setup lang="ts">
import type { InboxRequest, RequestLabel } from '@yoda/shared'
import { errorParams } from '~/utils/errors'
import { requestLabel } from '~/utils/inbox'
import { labelsOf, matrixCells, placeAll, type Level } from '~/utils/triage'

/**
 * The impact × urgency matrix of the inbox (request triage phase B, §11): open requests in the 3 × 3 grid, each cell
 * with the priority it gives. Dragging a tile sets both levels (with the keyboard: open it, then the panel's buttons);
 * a dashed tile is the AI's suggestion nobody confirmed yet; a pin marks a priority the PM set by hand. Requests not
 * placed yet wait in the tray.
 */
const props = defineProps<{ requests: InboxRequest[]; labels: RequestLabel[]; canTriage: boolean }>()
const emit = defineEmits<{ changed: []; select: [id: string] }>()
const { t } = useI18n()
const api = useApi()

const open = computed(() => props.requests.filter(r => ['new', 'triaging', 'needs_info', 'ready'].includes(r.state)))
const placed = computed(() => placeAll(open.value))
const cells = matrixCells()
const busy = ref(false)
const error = ref('')
const over = ref<string | null>(null)

async function move(id: string, impact: Level, urgency: Level) {
  if (!props.canTriage) return
  busy.value = true
  error.value = ''
  try {
    await api(`/requests/${id}`, { method: 'PATCH', body: { impact, urgency } })
    emit('changed')
  } catch (e) {
    error.value = t(errorKey(e), errorParams(e, t))
  } finally {
    busy.value = false
  }
}
function onDragStart(e: DragEvent, id: string) {
  e.dataTransfer?.setData('text/plain', id)
  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move'
}
function onDrop(e: DragEvent, impact: Level, urgency: Level) {
  over.value = null
  const id = e.dataTransfer?.getData('text/plain')
  if (id) void move(id, impact, urgency)
}
</script>

<template>
  <div class="matrix" data-testid="triage-matrix">
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-2">{{ error }}</v-alert>
    <div class="matrix-grid" :aria-busy="busy">
      <div class="matrix-axis matrix-axis--corner text-caption">{{ t('triage.impact') }} ↓ · {{ t('triage.urgency') }} →</div>
      <div v-for="u in [1, 2, 3]" :key="`u${u}`" class="matrix-axis text-caption font-weight-medium">{{ t(`triage.level.${u}`) }}</div>
      <template v-for="(c, i) in cells" :key="`${c.impact}:${c.urgency}`">
        <div v-if="i % 3 === 0" class="matrix-axis matrix-axis--row text-caption font-weight-medium">{{ t(`triage.level.${c.impact}`) }}</div>
        <div
          class="matrix-cell"
          :class="[`matrix-cell--${c.priority}`, { 'matrix-cell--over': over === `${c.impact}:${c.urgency}` }]"
          :data-testid="`matrix-cell-${c.impact}-${c.urgency}`"
          @dragover.prevent="canTriage && (over = `${c.impact}:${c.urgency}`)"
          @dragleave="over = null"
          @drop.prevent="onDrop($event, c.impact, c.urgency)"
        >
          <div class="matrix-cell__head text-caption"><PriorityMark :priority="c.priority" /></div>
          <div
            v-for="x in placed.cells.get(`${c.impact}:${c.urgency}`) ?? []"
            :key="x.r.id"
            class="matrix-tile"
            :class="{ 'matrix-tile--suggested': x.suggested }"
            :draggable="canTriage"
            data-testid="matrix-tile"
            @dragstart="onDragStart($event, x.r.id)"
          >
            <button type="button" class="matrix-tile__open" @click="emit('select', x.r.id)">
              <span class="tabular-nums text-caption">{{ requestLabel(x.r.number) }}</span>
              <v-icon v-if="x.r.priorityOverride" icon="mdi-pin" size="12" :title="x.r.priorityOverride.note" data-testid="matrix-pin" />
              <v-icon v-if="x.r.links.some(l => l.kind === 'possible_duplicate')" icon="mdi-content-duplicate" size="12" :title="t('triage.similar.possible_duplicate')" />
              <span class="matrix-tile__title">{{ x.r.title }}</span>
            </button>
            <span class="matrix-tile__labels"><TriageLabelChip v-for="l in labelsOf(x.r.labelIds, labels).slice(0, 2)" :key="l.id" :label="l" /></span>
            <span v-if="x.suggested" class="text-caption text-medium-emphasis">{{ t('triage.matrix.suggested') }}</span>
          </div>
        </div>
      </template>
    </div>
    <div class="matrix-tray mt-3" data-testid="matrix-tray">
      <div class="text-body-2 font-weight-medium mb-1">{{ t('triage.matrix.tray') }} <span class="tabular-nums text-medium-emphasis">({{ placed.tray.length }})</span></div>
      <p v-if="canTriage" class="text-caption text-medium-emphasis mb-2">{{ t('triage.matrix.help') }}</p>
      <div class="matrix-tray__tiles">
        <div v-for="r in placed.tray" :key="r.id" class="matrix-tile" :draggable="canTriage" data-testid="matrix-tray-tile" @dragstart="onDragStart($event, r.id)">
          <button type="button" class="matrix-tile__open" @click="emit('select', r.id)">
            <span class="tabular-nums text-caption">{{ requestLabel(r.number) }}</span>
            <span class="matrix-tile__title">{{ r.title }}</span>
          </button>
        </div>
        <span v-if="!placed.tray.length" class="text-caption text-medium-emphasis">{{ t('triage.matrix.trayEmpty') }}</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.matrix-grid { display: grid; grid-template-columns: 72px repeat(3, minmax(0, 1fr)); gap: 6px; }
.matrix-axis { display: flex; align-items: center; justify-content: center; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.matrix-axis--corner { justify-content: flex-start; font-size: .6875rem; }
.matrix-axis--row { justify-content: flex-end; padding-right: 6px; }
.matrix-cell { min-height: 120px; border-radius: 8px; padding: 6px; display: flex; flex-direction: column; gap: 6px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); background: rgb(var(--v-theme-surface)); }
.matrix-cell--urgent { background: rgba(var(--v-theme-error), .06); }
.matrix-cell--high { background: rgba(var(--v-theme-warning), .07); }
.matrix-cell--low { background: rgba(var(--v-theme-on-surface), .02); }
.matrix-cell--over { outline: 2px dashed rgb(var(--v-theme-primary)); outline-offset: -2px; }
.matrix-cell__head { display: flex; justify-content: flex-end; }
.matrix-tile { border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 6px; padding: 4px 6px; background: rgb(var(--v-theme-surface)); display: flex; flex-direction: column; gap: 2px; cursor: grab; }
.matrix-tile--suggested { border-style: dashed; border-color: rgb(var(--v-theme-primary)); font-style: italic; }
.matrix-tile__open { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; background: none; border: 0; padding: 0; text-align: left; color: inherit; font: inherit; cursor: pointer; }
.matrix-tile__title { flex-basis: 100%; font-size: .8125rem; overflow-wrap: anywhere; }
.matrix-tile__labels { display: flex; flex-wrap: wrap; gap: 2px; }
.matrix-tray__tiles { display: flex; flex-wrap: wrap; gap: 6px; }
.matrix-tray__tiles .matrix-tile { max-width: 240px; }
@media (max-width: 599px) {
  .matrix-grid { grid-template-columns: 44px repeat(3, minmax(0, 1fr)); }
  .matrix-cell { min-height: 80px; }
}
</style>
