<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { capturePending, type DraftCapture } from '../drafts/db'

/**
 * The report's screenshots and videos (1.38), in order: click one to edit it, drag it (or Alt + Left/Right) to move
 * it, its menu to move or remove it, and "Add screenshot/video" at the end. Thumbnails are object URLs of the
 * captures as they are now; a clip shows its first frame.
 */
const props = defineProps<{ captures: DraftCapture[]; selected: string | null; production: boolean; full: boolean }>()
const emit = defineEmits<{ select: [string]; move: [from: number, to: number]; remove: [string]; add: [] }>()
const { t } = useI18n()

const urls = new Map<Blob, string>()
function thumb(c: DraftCapture): string | null {
  const blob = c.kind === 'buffer' ? c.segments?.[0] : c.blob
  if (!blob) return null
  let u = urls.get(blob)
  if (!u) {
    u = URL.createObjectURL(blob)
    urls.set(blob, u)
  }
  return u
}
// Blobs no longer in the draft (removed, or replaced by an applied edit): their URLs go.
watch(
  () => props.captures.flatMap((c) => (c.kind === 'buffer' ? (c.segments ?? []).slice(0, 1) : c.blob ? [c.blob] : [])),
  (live) => {
    const keep = new Set(live)
    for (const [b, u] of urls) if (!keep.has(b)) (URL.revokeObjectURL(u), urls.delete(b))
  },
)
onBeforeUnmount(() => urls.forEach((u) => URL.revokeObjectURL(u)))

const ICON: Record<DraftCapture['kind'], string> = { screenshot: 'mdi-image-outline', screenshot_full: 'mdi-arrow-expand-vertical', video: 'mdi-video-outline', buffer: 'mdi-history' }
const isVideo = (c: DraftCapture) => c.kind === 'video' || c.kind === 'buffer'
const held = (c: DraftCapture) => props.production && isVideo(c)

/** Read out after a move or removal (aria-live). */
const announce = ref('')
const items = ref<HTMLElement[]>([])
function focusAt(i: number) {
  requestAnimationFrame(() => items.value[i]?.focus())
}
function move(from: number, to: number) {
  if (to < 0 || to >= props.captures.length || from === to) return
  emit('move', from, to)
  announce.value = t('editor.moved', { n: to + 1 })
  focusAt(to)
}
function onKey(ev: KeyboardEvent, i: number) {
  if (ev.altKey && (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight')) {
    ev.preventDefault()
    move(i, ev.key === 'ArrowLeft' ? i - 1 : i + 1)
  } else if (!ev.altKey && (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight')) {
    ev.preventDefault()
    focusAt(Math.max(0, Math.min(props.captures.length - 1, i + (ev.key === 'ArrowLeft' ? -1 : 1))))
  } else if (ev.key === 'Delete') {
    ev.preventDefault()
    emit('remove', props.captures[i]!.id)
  }
}

// Drag and drop: the dragged item's index travels in the drag data (this strip only).
const dragging = ref<number | null>(null)
const over = ref<number | null>(null)
function onDragStart(ev: DragEvent, i: number) {
  dragging.value = i
  ev.dataTransfer?.setData('text/x-yoda-capture', String(i))
  if (ev.dataTransfer) ev.dataTransfer.effectAllowed = 'move'
}
function onDrop(ev: DragEvent, i: number) {
  ev.preventDefault()
  const from = Number(ev.dataTransfer?.getData('text/x-yoda-capture') ?? dragging.value)
  dragging.value = null
  over.value = null
  if (Number.isInteger(from)) move(from, i)
}
</script>

<template>
  <div class="strip" data-testid="capture-strip">
    <div class="strip__head">
      <h2 class="text-subtitle-2">{{ t('editor.captures') }} <span class="text-medium-emphasis">({{ captures.length }})</span></h2>
      <span class="text-caption text-medium-emphasis strip__hint">{{ t('editor.reorderHint') }}</span>
    </div>
    <ol class="strip__list" role="list">
      <li
        v-for="(c, i) in captures"
        :key="c.id"
        class="strip__item"
        :class="{ 'strip__item--on': c.id === selected, 'strip__item--off': !c.include || held(c), 'strip__item--over': over === i && dragging !== i }"
        draggable="true"
        :data-testid="`capture-${i}`"
        :data-kind="c.kind"
        @dragstart="onDragStart($event, i)"
        @dragover.prevent="over = i"
        @dragleave="over === i && (over = null)"
        @drop="onDrop($event, i)"
        @dragend="(dragging = null), (over = null)"
      >
        <button
          :ref="(el) => { if (el) items[i] = el as HTMLElement }"
          type="button"
          class="strip__thumb"
          :aria-pressed="c.id === selected"
          :aria-label="t('editor.item', { n: i + 1, total: captures.length, kind: t(`editor.kind.${c.kind}`) }) + (c.caption ? ` · ${c.caption}` : '')"
          :data-testid="`capture-select-${i}`"
          @click="emit('select', c.id)"
          @keydown="onKey($event, i)"
        >
          <img v-if="!isVideo(c) && thumb(c)" :src="thumb(c)!" alt="" />
          <video v-else-if="thumb(c)" :src="`${thumb(c)}#t=0.1`" muted preload="metadata" tabindex="-1" />
          <span class="strip__no">{{ i + 1 }}</span>
          <v-icon :icon="ICON[c.kind]" size="16" class="strip__kind" />
          <v-icon v-if="capturePending(c)" icon="mdi-alert-circle" color="warning" size="16" class="strip__warn" :title="t('editor.pending')" />
          <span v-if="!c.include || held(c)" class="strip__off text-caption">{{ held(c) ? t('review.productionVideo') : t('editor.excluded') }}</span>
        </button>
        <div class="strip__foot">
          <span class="text-caption strip__caption" :title="c.caption">{{ c.caption || t(`editor.kind.${c.kind}`) }}</span>
          <v-menu location="bottom end">
            <template #activator="{ props: menu }">
              <v-btn v-bind="menu" icon="mdi-dots-vertical" size="x-small" variant="text" :aria-label="t('editor.itemMenu', { n: i + 1 })" :data-testid="`capture-menu-${i}`" />
            </template>
            <v-list density="compact">
              <v-list-item :disabled="i === 0" prepend-icon="mdi-arrow-left" :title="t('editor.moveLeft')" :data-testid="`capture-left-${i}`" @click="move(i, i - 1)" />
              <v-list-item :disabled="i === captures.length - 1" prepend-icon="mdi-arrow-right" :title="t('editor.moveRight')" :data-testid="`capture-right-${i}`" @click="move(i, i + 1)" />
              <v-list-item prepend-icon="mdi-delete-outline" base-color="error" :title="t('editor.remove')" :data-testid="`capture-remove-${i}`" @click="emit('remove', c.id)" />
            </v-list>
          </v-menu>
        </div>
      </li>
      <li class="strip__item strip__item--add">
        <button type="button" class="strip__thumb strip__add" :disabled="full" :title="full ? t('editor.full', { n: captures.length }) : undefined" data-testid="capture-add" @click="emit('add')">
          <v-icon icon="mdi-plus-circle-outline" size="28" />
          <span class="text-caption">{{ t('editor.add') }}</span>
        </button>
      </li>
    </ol>
    <div class="sr-only" aria-live="polite" data-testid="capture-announce">{{ announce }}</div>
  </div>
</template>

<style scoped>
.strip { padding: 8px 12px 4px; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.strip__head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 12px; margin-bottom: 6px; }
.strip__head h2 { margin: 0; }
.strip__hint { min-width: 0; }
.strip__list { display: flex; gap: 8px; list-style: none; margin: 0; padding: 0 0 6px; overflow-x: auto; scroll-snap-type: x proximity; }
.strip__item { flex: 0 0 132px; display: flex; flex-direction: column; border: 2px solid transparent; border-radius: 8px; scroll-snap-align: start; }
.strip__item--on { border-color: rgb(var(--v-theme-primary)); }
.strip__item--over { border-color: rgba(var(--v-theme-primary), 0.5); border-style: dashed; }
.strip__item--off .strip__thumb img, .strip__item--off .strip__thumb video { opacity: 0.4; }
.strip__thumb { position: relative; display: flex; align-items: center; justify-content: center; width: 100%; height: 80px; padding: 0; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 6px; background: rgb(var(--v-theme-surface-light)); overflow: hidden; cursor: pointer; font: inherit; color: inherit; }
.strip__thumb:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 1px; }
.strip__thumb img, .strip__thumb video { width: 100%; height: 100%; object-fit: cover; pointer-events: none; }
.strip__no { position: absolute; top: 4px; left: 4px; min-width: 20px; height: 20px; padding: 0 5px; border-radius: 10px; background: rgb(var(--v-theme-primary)); color: rgb(var(--v-theme-on-primary)); font-size: 0.75rem; font-weight: 600; line-height: 20px; }
.strip__kind { position: absolute; bottom: 4px; left: 4px; padding: 2px; border-radius: 4px; background: rgba(var(--v-theme-surface), 0.85); }
.strip__warn { position: absolute; top: 4px; right: 4px; border-radius: 50%; background: rgb(var(--v-theme-surface)); }
.strip__off { position: absolute; right: 4px; bottom: 4px; padding: 0 4px; border-radius: 4px; background: rgba(var(--v-theme-surface), 0.9); }
.strip__foot { display: flex; align-items: center; gap: 2px; min-width: 0; padding-left: 4px; }
.strip__caption { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.strip__add { flex-direction: column; gap: 4px; border-style: dashed; color: rgb(var(--v-theme-primary)); text-align: center; line-height: 1.2; padding: 4px; }
.strip__add:disabled { opacity: 0.5; cursor: not-allowed; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
