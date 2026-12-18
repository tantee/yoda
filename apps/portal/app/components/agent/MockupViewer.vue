<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useDateFormat, useI18n, useId, watch } from '#imports'
import type { AgentArtifact, ArtifactComment } from '@yoda/shared'
import { useDisplay } from 'vuetify'
import type { MockupScreen } from '~/utils/mockups'
import {
  clampOffset,
  clampZoom,
  deviceOf,
  fitWidthZoom,
  imageFor,
  PHONE_SCALE,
  prototypeKeyOf,
  screenIndexOf,
  stepScreen,
  zoomAt,
  ZOOM_STEP,
  type Device,
  type Offset,
  type Size,
} from '~/utils/mockupViewer'

/**
 * The UI mockup viewer (1.100.1): a screenshot at full resolution in a stage that takes nearly the whole screen, with
 * zoom (buttons, + / − / 0 keys, Ctrl or ⌘ + wheel, pinch), fit to width and 100 %, and drag (or the wheel) to pan.
 * ← / → walk the screens on the same device, the toggle switches desktop / phone, Esc closes. The comments sit in a
 * side panel that folds away (below the picture on a narrow screen). The original opens in a new tab (a PNG only:
 * never an SVG at the portal's address), and the clickable prototype of the screen when the task has one.
 */
const props = defineProps<{
  /** The open picture (attachment id); null: closed. */
  modelValue: string | null
  screens: MockupScreen[]
  urls: Record<string, string>
  comments: ArtifactComment[]
  canComment: boolean
  busy: boolean
  meId: string | null
  /** The task's prototype page per screen (`/agent-tasks/:id/prototype?screen=`); null when it has no prototype. */
  prototypeBase: string | null
}>()
const emit = defineEmits<{ 'update:modelValue': [id: string | null]; send: []; remove: [c: ArtifactComment] }>()
const draft = defineModel<string>('draft', { default: '' })

const { t } = useI18n()
const { relative } = useDateFormat()
const { xs, width } = useDisplay()
/** Below 960 px the comments go under the picture. */
const narrow = computed(() => width.value < 960)
const titleId = `mockup-viewer-title-${useId()}`

const current = computed<AgentArtifact | null>(() => props.screens.flatMap((s) => s.images).find((a) => a.id === props.modelValue) ?? null)
const screenIndex = computed(() => screenIndexOf(props.screens, props.modelValue))
const screen = computed(() => props.screens[screenIndex.value] ?? null)
const device = computed<Device>(() => (current.value ? deviceOf(current.value) : 'desktop'))
const devices = computed(() => (screen.value ? [...new Set(screen.value.images.map(deviceOf))] : []))
const mine = computed(() => props.comments.filter((c) => c.attachmentId === props.modelValue))
const url = computed(() => (props.modelValue ? props.urls[props.modelValue] : undefined))
const originalUrl = computed(() => (current.value?.format === 'png' ? url.value : undefined))
const protoKey = computed(() => (current.value ? prototypeKeyOf(current.value) : null))
const prototypeUrl = computed(() => (props.prototypeBase && protoKey.value ? `${props.prototypeBase}?screen=${protoKey.value}&device=${device.value}` : null))

const open = computed({ get: () => !!props.modelValue, set: (v: boolean) => { if (!v) close() } })
function close() {
  emit('update:modelValue', null)
}
function go(step: 1 | -1) {
  if (!props.modelValue) return
  const next = stepScreen(props.screens, props.modelValue, step)
  if (next && next.id !== props.modelValue) emit('update:modelValue', next.id)
}
function pickDevice(d: Device | null) {
  const a = d && screen.value ? imageFor(screen.value, d) : undefined
  if (a && a.id !== props.modelValue) emit('update:modelValue', a.id)
}
function pickScreen(i: number) {
  const s = props.screens[i]
  const a = s ? imageFor(s, device.value) : undefined
  if (a) emit('update:modelValue', a.id)
}

// --- The comments panel: open by default, remembered on this browser ----------------------------------------------
const PANEL_KEY = 'yoda.mockupViewer.comments'
const panelOpen = ref(true)
onMounted(() => {
  try {
    panelOpen.value = window.localStorage.getItem(PANEL_KEY) !== 'closed'
  } catch {
    // No storage: open.
  }
})
function togglePanel() {
  panelOpen.value = !panelOpen.value
  try {
    window.localStorage.setItem(PANEL_KEY, panelOpen.value ? 'open' : 'closed')
  } catch {
    // Not remembered.
  }
}

// --- Zoom and pan -------------------------------------------------------------------------------------------------
const stage = ref<HTMLElement | null>(null)
const stageSize = ref<Size>({ w: 0, h: 0 })
const natural = ref<Size>({ w: 0, h: 0 })
const zoom = ref(1)
const offset = ref<Offset>({ x: 0, y: 0 })
/** 'fit' follows the stage's width; 'actual' stays 100 % from picture to picture; 'free' is what the person set. */
const mode = ref<'fit' | 'actual' | 'free'>('fit')
const percent = computed(() => Math.round(zoom.value * 100))
const imgStyle = computed(() => ({
  width: `${natural.value.w}px`,
  height: `${natural.value.h}px`,
  transform: `translate(${offset.value.x}px, ${offset.value.y}px) scale(${zoom.value})`,
}))

function place(z: number, o: Offset) {
  zoom.value = clampZoom(z)
  offset.value = clampOffset(o, natural.value, zoom.value, stageSize.value)
}
/** Zoom to `z` around a stage point (the centre by default). */
function zoomTo(z: number, at?: { x: number; y: number }, how: 'fit' | 'actual' | 'free' = 'free') {
  mode.value = how
  const p = at ?? { x: stageSize.value.w / 2, y: stageSize.value.h / 2 }
  place(z, zoomAt(offset.value, zoom.value, clampZoom(z), p))
}
const zoomIn = () => zoomTo(zoom.value * ZOOM_STEP)
const zoomOut = () => zoomTo(zoom.value / ZOOM_STEP)
/** Fit to width, from the top (a phone at most at its real size). */
function fit() {
  mode.value = 'fit'
  place(fitWidthZoom(natural.value, stageSize.value, device.value === 'phone' ? 1 / PHONE_SCALE : 1), { x: 0, y: 0 })
}
/** 100 %: the left of the picture and the top, or the point given. */
function actual(at?: { x: number; y: number }) {
  if (at) return zoomTo(1, at, 'actual')
  mode.value = 'actual'
  place(1, { x: 0, y: 0 })
}
function reset() {
  if (mode.value === 'actual') actual()
  else fit()
}

function onImageLoad(e: Event) {
  const img = e.target as HTMLImageElement
  natural.value = { w: img.naturalWidth, h: img.naturalHeight }
  if (mode.value === 'free') mode.value = 'fit'
  reset()
}
watch(() => props.modelValue, () => {
  // A new picture: hidden until it has loaded and has its size (no flash at the last picture's size).
  natural.value = { w: 0, h: 0 }
  if (mode.value === 'free') mode.value = 'fit'
})

let observer: ResizeObserver | null = null
function measure() {
  if (!stage.value) return
  const r = stage.value.getBoundingClientRect()
  stageSize.value = { w: r.width, h: r.height }
  if (mode.value === 'fit') fit()
  else offset.value = clampOffset(offset.value, natural.value, zoom.value, stageSize.value)
}
watch(stage, (el, _old, onCleanup) => {
  observer?.disconnect()
  if (!el) return
  observer = new ResizeObserver(() => measure())
  observer.observe(el)
  measure()
  onCleanup(() => observer?.disconnect())
})
onBeforeUnmount(() => observer?.disconnect())

/** Pointers down on the stage: one drags, two pinch. */
const pointers = new Map<number, { x: number; y: number }>()
let pinch: { dist: number; zoom: number } | null = null
const dragging = ref(false)
/** The how-to line on the stage, for a few seconds or until the person first zooms, drags or uses a key. */
const hint = ref(true)
const local = (e: { clientX: number; clientY: number }) => {
  const r = stage.value!.getBoundingClientRect()
  return { x: e.clientX - r.left, y: e.clientY - r.top }
}
function onPointerDown(e: PointerEvent) {
  hint.value = false
  if (e.button !== 0 || (e.target as HTMLElement).closest('button, a')) return
  stage.value?.setPointerCapture?.(e.pointerId)
  pointers.set(e.pointerId, local(e))
  dragging.value = true
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()] as [{ x: number; y: number }, { x: number; y: number }]
    pinch = { dist: Math.hypot(a.x - b.x, a.y - b.y) || 1, zoom: zoom.value }
  }
}
function onPointerMove(e: PointerEvent) {
  const last = pointers.get(e.pointerId)
  if (!last) return
  const p = local(e)
  pointers.set(e.pointerId, p)
  if (pointers.size === 2 && pinch) {
    const [a, b] = [...pointers.values()] as [{ x: number; y: number }, { x: number; y: number }]
    zoomTo((pinch.zoom * Math.hypot(a.x - b.x, a.y - b.y)) / pinch.dist, { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
  } else if (pointers.size === 1) {
    place(zoom.value, { x: offset.value.x + p.x - last.x, y: offset.value.y + p.y - last.y })
  }
}
function onPointerUp(e: PointerEvent) {
  pointers.delete(e.pointerId)
  if (pointers.size < 2) pinch = null
  if (!pointers.size) dragging.value = false
}
/** Ctrl / ⌘ + wheel (and a trackpad pinch, which browsers send as one) zooms at the pointer; the wheel alone scrolls. */
function onWheel(e: WheelEvent) {
  e.preventDefault()
  hint.value = false
  if (e.ctrlKey || e.metaKey) {
    zoomTo(zoom.value * Math.exp(-e.deltaY * 0.0025), local(e))
    return
  }
  const dx = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX
  const dy = e.shiftKey && !e.deltaX ? 0 : e.deltaY
  place(zoom.value, { x: offset.value.x - dx, y: offset.value.y - dy })
}
/** A double click toggles between fit to width and 100 % at that point. */
function onDoubleClick(e: MouseEvent) {
  if (mode.value === 'actual' || zoom.value >= 1) fit()
  else actual(local(e))
}

function onKey(e: KeyboardEvent) {
  if (!open.value || e.altKey || e.ctrlKey || e.metaKey) return
  const el = e.target as HTMLElement | null
  if (el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName))) return
  const pan = (dx: number, dy: number) => place(zoom.value, { x: offset.value.x + dx, y: offset.value.y + dy })
  const keys: Record<string, () => void> = {
    ArrowLeft: () => go(-1),
    ArrowRight: () => go(1),
    ArrowUp: () => pan(0, 120),
    ArrowDown: () => pan(0, -120),
    PageUp: () => pan(0, stageSize.value.h * 0.8),
    PageDown: () => pan(0, -stageSize.value.h * 0.8),
    '+': zoomIn,
    '=': zoomIn,
    '-': zoomOut,
    '0': () => actual(),
    f: fit,
    F: fit,
  }
  const run = keys[e.key]
  if (!run) return
  e.preventDefault()
  hint.value = false
  run()
}
onMounted(() => window.addEventListener('keydown', onKey))
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))

/** Keyboard users land back on the tile that opened the viewer. */
let opener: HTMLElement | null = null
watch(open, (o) => {
  if (o && typeof document !== 'undefined') opener = document.activeElement as HTMLElement | null
}, { immediate: true })
let hintTimer: ReturnType<typeof setTimeout> | undefined
function afterEnter() {
  stage.value?.focus({ preventScroll: true })
  measure()
  hint.value = true
  clearTimeout(hintTimer)
  hintTimer = setTimeout(() => { hint.value = false }, 8000)
}
onBeforeUnmount(() => clearTimeout(hintTimer))
function afterLeave() {
  if (opener?.isConnected) opener.focus()
  opener = null
}
</script>

<template>
  <v-dialog
    v-model="open"
    :fullscreen="xs"
    width="calc(100vw - 32px)"
    max-width="1920"
    :persistent="!!draft.trim() || busy"
    :aria-labelledby="titleId"
    content-class="mockup-viewer-dialog"
    @after-enter="afterEnter"
    @after-leave="afterLeave"
  >
    <v-card v-if="current && screen" class="mv" @pointerdown.capture="hint = false" :class="{ 'mv--xs': xs }" data-testid="mockup-viewer">
      <header class="mv__bar">
        <div class="mv__heading">
          <v-menu location="bottom start">
            <template #activator="{ props: menu }">
              <v-btn v-bind="menu" variant="text" size="small" class="mv__count" append-icon="mdi-menu-down" :aria-label="t('agentTasks.mockup.viewer.pickScreen')" data-testid="mockup-viewer-count">
                {{ t('agentTasks.mockup.viewer.count', { n: screenIndex + 1, of: screens.length }) }}
              </v-btn>
            </template>
            <v-list density="compact" max-height="60vh">
              <v-list-item v-for="(s, i) in screens" :key="s.key" :active="i === screenIndex" :title="`${i + 1}. ${s.title}`" @click="pickScreen(i)" />
            </v-list>
          </v-menu>
          <h2 :id="titleId" class="mv__title" :title="screen.title">{{ screen.title }}</h2>
        </div>

        <v-btn-toggle
          v-if="devices.length > 1"
          :model-value="device"
          mandatory
          density="compact"
          variant="outlined"
          divided
          color="primary"
          class="mv__devices"
          :aria-label="t('agentTasks.mockup.viewer.device')"
          @update:model-value="pickDevice"
        >
          <v-btn value="desktop" prepend-icon="mdi-monitor" size="small" data-testid="mockup-viewer-desktop">{{ t('agentTasks.mockup.viewer.desktop') }}</v-btn>
          <v-btn value="phone" prepend-icon="mdi-cellphone" size="small" data-testid="mockup-viewer-phone">{{ t('agentTasks.mockup.viewer.phone') }}</v-btn>
        </v-btn-toggle>

        <div class="mv__zoom" role="group" :aria-label="t('agentTasks.mockup.viewer.zoom')">
          <v-btn icon="mdi-magnify-minus-outline" variant="text" size="small" :aria-label="t('agentTasks.mockup.viewer.zoomOut')" data-testid="mockup-viewer-zoom-out" @click="zoomOut" />
          <span class="mv__percent" aria-live="polite" data-testid="mockup-viewer-zoom">{{ percent }}%</span>
          <v-btn icon="mdi-magnify-plus-outline" variant="text" size="small" :aria-label="t('agentTasks.mockup.viewer.zoomIn')" data-testid="mockup-viewer-zoom-in" @click="zoomIn" />
          <v-btn
            variant="text"
            size="small"
            prepend-icon="mdi-arrow-expand-horizontal"
            :color="mode === 'fit' ? 'primary' : undefined"
            :aria-pressed="mode === 'fit'"
            data-testid="mockup-viewer-fit"
            @click="fit"
          :aria-label="t('agentTasks.mockup.viewer.fit')"
          ><span class="mv__label">{{ t('agentTasks.mockup.viewer.fit') }}</span></v-btn>
          <v-btn
            variant="text"
            size="small"
            :color="mode === 'actual' ? 'primary' : undefined"
            :aria-pressed="mode === 'actual'"
            data-testid="mockup-viewer-actual"
            @click="actual()"
          >100%</v-btn>
        </div>

        <div class="mv__actions">
          <v-btn
            v-if="originalUrl"
            :href="originalUrl"
            target="_blank"
            rel="noopener"
            variant="text"
            size="small"
            prepend-icon="mdi-open-in-new"
            data-testid="mockup-viewer-original"
          :aria-label="t('agentTasks.mockup.viewer.original')"
          ><span class="mv__label">{{ t('agentTasks.mockup.viewer.original') }}</span></v-btn>
          <v-btn
            v-if="prototypeUrl"
            :href="prototypeUrl"
            target="_blank"
            rel="noopener"
            variant="text"
            size="small"
            color="primary"
            prepend-icon="mdi-gesture-tap"
            data-testid="mockup-viewer-prototype"
          :aria-label="t('agentTasks.mockup.viewer.prototype')"
          ><span class="mv__label">{{ t('agentTasks.mockup.viewer.prototype') }}</span></v-btn>
          <v-btn
            variant="text"
            size="small"
            :prepend-icon="panelOpen ? 'mdi-comment-text-outline' : 'mdi-comment-outline'"
            :color="panelOpen ? 'primary' : undefined"
            :aria-pressed="panelOpen"
            :aria-label="t(panelOpen ? 'agentTasks.mockup.viewer.hideComments' : 'agentTasks.mockup.viewer.showComments')"
            data-testid="mockup-viewer-comments-toggle"
            @click="togglePanel"
          >
            <span class="mv__label">{{ t('agentTasks.mockup.comments') }}</span>
            <span v-if="mine.length" class="mv__count-badge">{{ mine.length }}</span>
          </v-btn>
          <v-btn icon="mdi-close" variant="text" size="small" :aria-label="t('common.close')" data-testid="mockup-viewer-close" @click="close" />
        </div>
      </header>

      <div class="mv__body" :class="{ 'mv__body--panel': panelOpen, 'mv__body--stack': narrow }">
        <div
          ref="stage"
          class="mv__stage"
          :class="{ 'mv__stage--drag': dragging }"
          tabindex="0"
          role="region"
          :aria-label="t('agentTasks.mockup.viewer.stage', { title: current.title })"
          data-testid="mockup-viewer-stage"
          @wheel="onWheel"
          @pointerdown="onPointerDown"
          @pointermove="onPointerMove"
          @pointerup="onPointerUp"
          @pointercancel="onPointerUp"
          @dblclick="onDoubleClick"
        >
          <img
            v-if="url"
            :key="url"
            :src="url"
            :alt="current.title"
            :style="imgStyle"
            class="mv__img"
            :class="{ 'mv__img--ready': natural.w > 0 }"
            draggable="false"
            data-testid="mockup-viewer-image"
            @load="onImageLoad"
          >
          <div v-else class="mv__loading"><v-progress-circular indeterminate color="primary" :aria-label="t('agentTasks.mockup.viewer.loading')" /></div>

          <template v-if="screens.length > 1">
            <v-btn class="mv__nav mv__nav--prev" icon="mdi-chevron-left" size="small" variant="elevated" :aria-label="t('agentTasks.mockup.viewer.previous')" data-testid="mockup-viewer-prev" @click="go(-1)" />
            <v-btn class="mv__nav mv__nav--next" icon="mdi-chevron-right" size="small" variant="elevated" :aria-label="t('agentTasks.mockup.viewer.next')" data-testid="mockup-viewer-next" @click="go(1)" />
          </template>
          <p v-if="hint" class="mv__hint">{{ t('agentTasks.mockup.viewer.hint') }}</p>
        </div>

        <aside v-if="panelOpen" class="mv__panel" :aria-label="t('agentTasks.mockup.comments')" data-testid="mockup-viewer-panel">
          <h3 class="text-subtitle-2 mb-1">{{ t('agentTasks.mockup.comments') }}</h3>
          <p class="text-caption text-medium-emphasis mb-2">{{ current.title }}</p>
          <p v-if="!mine.length" class="text-caption text-medium-emphasis">{{ t('agentTasks.mockup.noComments') }}</p>
          <ul class="mv__list">
            <li v-for="c in mine" :key="c.id" data-testid="mockup-comment" :class="{ 'mv__done': c.addressedBy }">
              <p class="text-body-2 mb-0">{{ c.body }}</p>
              <span class="text-caption text-medium-emphasis">
                {{ c.authorName }} · {{ relative(c.createdAt) }}<template v-if="c.addressedBy"> · {{ t('agentTasks.mockup.addressed') }}</template>
              </span>
              <v-btn v-if="!c.addressedBy && c.authorId === meId" variant="text" size="x-small" color="error" @click="emit('remove', c)">{{ t('common.delete') }}</v-btn>
            </li>
          </ul>
          <template v-if="canComment">
            <v-textarea v-model="draft" :label="t('agentTasks.mockup.addComment')" rows="3" auto-grow max-rows="8" maxlength="2000" hide-details class="mb-2" data-testid="mockup-comment-input" />
            <v-btn color="primary" size="small" variant="flat" :loading="busy" :disabled="!draft.trim()" data-testid="mockup-comment-send" @click="emit('send')">{{ t('agentTasks.mockup.send') }}</v-btn>
          </template>
        </aside>
      </div>
    </v-card>
  </v-dialog>
</template>

<style>
/* The viewer takes nearly the whole window (the dialog's content box is outside this component's scope). */
.v-dialog > .v-overlay__content.mockup-viewer-dialog { height: calc(100vh - 32px); max-height: calc(100vh - 32px); }
.v-dialog--fullscreen > .v-overlay__content.mockup-viewer-dialog { height: 100%; max-height: 100%; }
</style>

<style scoped>
.mv { display: flex; flex-direction: column; height: 100%; overflow: hidden; }
.mv__bar {
  display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px;
  padding: 6px 8px 6px 12px; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
  background: rgb(var(--v-theme-surface));
}
.mv__heading { display: flex; align-items: center; gap: 4px; min-width: 0; flex: 1 1 280px; }
.mv__count { flex: none; color: rgb(var(--v-theme-on-surface)); opacity: .75; font-variant-numeric: tabular-nums; }
.mv__title { font-size: 1rem; font-weight: 600; margin: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #0B2545; }
.mv__zoom { display: flex; align-items: center; gap: 0; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 6px; padding: 0 2px; }
.mv__percent { min-width: 48px; text-align: center; font-size: .8125rem; font-variant-numeric: tabular-nums; }
.mv__actions { display: flex; align-items: center; gap: 2px; margin-left: auto; }
.mv__count-badge { margin-left: 6px; padding: 0 6px; border-radius: 10px; font-size: .75rem; background: rgb(var(--v-theme-primary)); color: rgb(var(--v-theme-on-primary)); }
.mv__body { flex: 1 1 auto; min-height: 0; display: grid; grid-template-columns: minmax(0, 1fr); }
.mv__body--panel { grid-template-columns: minmax(0, 1fr) 340px; }
.mv__body--stack.mv__body--panel { grid-template-columns: minmax(0, 1fr); grid-template-rows: minmax(0, 1fr) minmax(0, 40%); }
.mv__stage {
  position: relative; overflow: hidden; min-height: 0; touch-action: none; cursor: grab; user-select: none;
  background: #E8ECF1;
  outline: none;
}
.mv__stage:focus-visible { box-shadow: inset 0 0 0 2px rgba(31, 95, 191, .35); }
.mv__stage--drag { cursor: grabbing; }
.mv__img { position: absolute; left: 0; top: 0; transform-origin: 0 0; max-width: none; background: #fff; box-shadow: 0 1px 3px rgba(11, 37, 69, .18), 0 4px 16px rgba(11, 37, 69, .08); visibility: hidden; }
.mv__img--ready { visibility: visible; }
.mv__loading { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; }
.mv__nav { position: absolute; top: 50%; transform: translateY(-50%); opacity: .85; }
.mv__nav:hover, .mv__nav:focus-visible { opacity: 1; }
.mv__nav--prev { left: 12px; }
.mv__nav--next { right: 12px; }
.mv__hint { position: absolute; left: 50%; bottom: 8px; transform: translateX(-50%); margin: 0; padding: 2px 10px; border-radius: 12px; font-size: .75rem; color: #fff; background: rgba(11, 37, 69, .72); pointer-events: none; white-space: nowrap; }
.mv__panel { overflow: auto; padding: 12px 16px; border-left: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); background: rgb(var(--v-theme-surface)); }
.mv__body--stack .mv__panel { border-left: 0; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.mv__list { list-style: none; padding: 0; margin: 0 0 8px; }
.mv__list li { padding: 6px 0; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.mv__done { opacity: .65; }
.mv--xs .mv__hint, .mv--xs .mv__label { display: none; }
.mv--xs .mv__actions { margin-left: 0; }
</style>
