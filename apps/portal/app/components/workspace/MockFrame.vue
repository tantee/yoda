<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useI18n, watch } from '#imports'
import { MockFrameMessage, type ScreenPin } from '@yoda/shared'
import type { LayoutEl, MockPage } from '~/utils/mockEditor'
import { frameLoadGuard, MOCK_FRAME_ALLOW, MOCK_FRAME_SANDBOX, pinPoint } from '~/utils/mockFrame'

/**
 * One screen of the mock UI (requirements workspace §8.2, D8): the page core wrapped (its CSP first, no network, only
 * Yoda's own script) in a sandboxed frame with an opaque origin (`sandbox="allow-scripts"`, never allow-same-origin,
 * forms, popups or top navigation): it cannot read the portal's session, storage or API. The frame tells its height
 * and click-throughs by message; a message is taken only from this frame's own window and in the expected shape.
 * Pins sit on a layer above the page; in pin mode a click on that layer places one.
 *
 * 1.96.0, the hand editor (`editing`): Yoda's script in the frame reports where each shown element is (`layout`) and
 * builds the edited page again in place when it is given one (`page`, as JSON data, through the same allow-lists); the
 * editor's own layer (the `overlay` slot, in page pixels) sits above the page instead of the pins.
 */
const props = defineProps<{
  doc: string | null
  device: 'desktop' | 'phone'
  state: string | null
  pins: ScreenPin[]
  pinMode: boolean
  title: string
  /** The pin to highlight (picked in the list). */
  active?: string | null
  /** The hand editor is on: the frame reports its layout, and shows `page` when it is given. */
  editing?: boolean
  page?: MockPage | null
}>()
const emit = defineEmits<{ goto: [key: string]; pin: [point: { x: number; y: number }]; open: [pinId: string]; layout: [els: LayoutEl[]] }>()
const { t } = useI18n()

const frame = ref<HTMLIFrameElement | null>(null)
const box = ref<HTMLElement | null>(null)
const height = ref(720)
const boxWidth = ref(800)
const width = computed(() => (props.device === 'phone' ? 390 : 1280))
/** The device's border (both sides) is outside the page's width: the page is scaled to what is left. */
const bezel = computed(() => (props.device === 'phone' ? 20 : 2))
const scale = computed(() => Math.max(0.1, Math.min(1, (boxWidth.value - bezel.value) / width.value)))
const shownPins = computed(() => props.pins.filter((p) => p.x !== null && p.y !== null && (!props.state || !p.state || p.state === props.state)))

function onMessage(e: MessageEvent) {
  // Only this frame's own window, and only the shapes Yoda's script sends (never trusted otherwise).
  if (!frame.value || e.source !== frame.value.contentWindow) return
  const m = MockFrameMessage.safeParse(e.data)
  if (!m.success) return
  if (m.data.yoda === 'height') height.value = Math.max(480, Math.min(6000, Math.ceil(m.data.h)))
  else if (m.data.yoda === 'layout') emit('layout', m.data.els)
  else emit('goto', m.data.key)
}
let observer: ResizeObserver | null = null
onMounted(() => {
  window.addEventListener('message', onMessage)
  if (box.value) {
    observer = new ResizeObserver(([e]) => {
      if (e) boxWidth.value = e.contentRect.width
    })
    observer.observe(box.value)
  }
})
onBeforeUnmount(() => {
  window.removeEventListener('message', onMessage)
  observer?.disconnect()
})
watch(
  () => props.state,
  (s) => {
    // The frame is opaque ('null' origin): '*' is the only target; the message carries no data, only a state id.
    if (s) frame.value?.contentWindow?.postMessage({ yoda: 'state', state: s }, '*')
  },
)
const guard = frameLoadGuard()
/** The frame went somewhere other than its page (it should never): it is dropped and a notice shown instead. */
const left = ref(false)
/** One frame element per document (re-review of PR #181, L10): a late load of the last one cannot count against this one. */
const docSeq = ref(0)
function onLoad() {
  if (guard.left()) left.value = true
  else if (props.editing) {
    tell({ yoda: 'edit', on: true })
    if (props.page) tell({ yoda: 'page', head: props.page.head, body: props.page.body })
  }
}
/** The frame is opaque ('null' origin): '*' is the only target; messages carry only Yoda's own data. */
const tell = (m: object) => frame.value?.contentWindow?.postMessage(m, '*')
watch(
  () => props.editing,
  (on) => tell({ yoda: 'edit', on: !!on }),
)
watch(
  () => props.page,
  (p) => {
    if (props.editing && p) tell({ yoda: 'page', head: p.head, body: p.body })
  },
)
watch(
  () => props.doc,
  () => {
    height.value = 720
    docSeq.value++
    guard.reset()
    left.value = false
  },
)

function place(e: MouseEvent) {
  if (!props.pinMode) return
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
  emit('pin', pinPoint(e.clientX - r.left, e.clientY - r.top, r.width, r.height))
}
</script>

<template>
  <div ref="box" class="ws-frame" :class="`ws-frame--${device}`" data-testid="ws-mock-frame">
    <div class="ws-frame__device" :style="{ width: `${width * scale}px`, height: `${height * scale}px` }">
      <div class="ws-frame__scaled" :style="{ width: `${width}px`, height: `${height}px`, transform: `scale(${scale})` }">
        <iframe
          v-if="doc && !left"
          :key="docSeq"
          ref="frame"
          :srcdoc="doc"
          :sandbox="MOCK_FRAME_SANDBOX"
          :allow="MOCK_FRAME_ALLOW"
          referrerpolicy="no-referrer"
          :title="title"
          :style="{ width: `${width}px`, height: `${height}px` }"
          class="ws-frame__iframe"
          data-testid="ws-mock-iframe"
          @load="onLoad"
        />
        <slot v-if="editing" name="overlay" :scale="scale" :width="width" :height="height" />
        <div v-else class="ws-frame__layer" :class="{ 'ws-frame__layer--pin': pinMode }" :aria-label="pinMode ? t('workspace.screens.pinHere') : undefined" @click="place">
          <button
            v-for="(p, i) in shownPins"
            :key="p.id"
            type="button"
            class="ws-pin"
            :class="{ 'ws-pin--active': active === p.id, 'ws-pin--requester': p.authorKind === 'requester' }"
            :style="{ left: `${(p.x ?? 0) * 100}%`, top: `${(p.y ?? 0) * 100}%`, transform: `translate(-50%, -50%) scale(${1 / scale})` }"
            :aria-label="t('workspace.screens.pinLabel', { n: i + 1, text: p.body })"
            :title="p.body"
            @click.stop="emit('open', p.id)"
          >
            {{ i + 1 }}
          </button>
        </div>
      </div>
    </div>
    <v-alert v-if="left" type="warning" variant="tonal" density="compact" class="mt-2" data-testid="ws-mock-left">{{ t('workspace.screens.frameLeft') }}</v-alert>
    <v-skeleton-loader v-if="!doc" type="image" height="320" />
  </div>
</template>

<style scoped>
.ws-frame { width: 100%; }
.ws-frame__device { box-sizing: content-box; margin: 0 auto; position: relative; overflow: hidden; border: 1px solid rgb(var(--v-theme-on-surface), 0.15); border-radius: 8px; background: #fff; }
.ws-frame--phone .ws-frame__device { border: 10px solid #1A2433; border-radius: 28px; }
.ws-frame__scaled { transform-origin: 0 0; position: absolute; top: 0; left: 0; }
.ws-frame__iframe { border: 0; display: block; background: #fff; }
.ws-frame__layer { position: absolute; inset: 0; pointer-events: none; }
.ws-frame__layer--pin { pointer-events: auto; cursor: crosshair; background: rgba(31, 95, 191, 0.04); }
.ws-pin { pointer-events: auto; position: absolute; width: 26px; height: 26px; border-radius: 50%; border: 2px solid #fff; background: rgb(var(--v-theme-warning)); color: #fff; font-size: 12px; font-weight: 600; box-shadow: 0 1px 4px rgba(0, 0, 0, 0.35); cursor: pointer; }
.ws-pin--requester { background: #6B4FA0; }
.ws-pin--active { outline: 3px solid #1F5FBF; }
</style>
