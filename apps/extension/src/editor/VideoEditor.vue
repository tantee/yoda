<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import type { DraftCapture } from '../drafts/db'
import { CLIP_BITS_PER_SECOND, pickMimeType } from '../offscreen/recorder'
import { clampTrim, editRegions, estimateBytes, formatBytes, hasEdit, normalizeCrop, nudgeCrop, resultOf, trimOf, type VideoEdit } from '../video/edit'
import { activeRegions, applyVideoMosaic, regionsForStill, scaleRect, type VideoRegion } from '../video/regions'
import { stillFrame } from '../video/still-frame'
import { defaultBlock, type Op } from './doc'

/**
 * Mosaic on video (decision 1): drag on the frame to draw a region, set its time range with the handles, then
 * Apply burns the regions into the clip by re-encoding it here, with the preview visible. Trim (the part kept,
 * with two handles) and crop (drag a rectangle in the Crop tool; arrow keys move it, Shift + arrows resize it)
 * are burned in by the same Apply (video/edit.ts). Until then the video
 * cannot be sent. When neither path works, the only choices are "send without video" or "use a still frame".
 * It edits one capture (1.38): a clip (`capture.blob`), or, with `segment`, one part of a replay buffer
 * (`capture.segments[segment]`, its regions in `capture.segmentRegions[segment]`). `rekey` asks for a new
 * Idempotency-Key (a new video is a new report body); `drop` removes the capture (send without this video).
 */
const props = defineProps<{ capture: DraftCapture; segment?: number }>()
const emit = defineEmits<{ still: [{ bitmap: ImageBitmap; ops: Op[] }]; rekey: []; drop: [] }>()
const { t } = useI18n()

const player = ref<HTMLVideoElement | null>(null)
const preview = ref<HTMLCanvasElement | null>(null)
const overlay = ref<HTMLElement | null>(null)
const isBuffer = computed(() => props.segment !== undefined)
/** The video being edited: the clip, or one buffer segment. */
const source = computed(() => (isBuffer.value ? props.capture.segments?.[props.segment!] : props.capture.blob))
const url = computed(() => (source.value ? URL.createObjectURL(source.value) : null))
watch(url, (_n, old) => old && URL.revokeObjectURL(old))

const size = ref({ w: 0, h: 0 })
const durationMs = ref(0)
const nowMs = ref(0)
const playing = ref(false)
const regions = computed(() => (isBuffer.value ? (props.capture.segmentRegions?.[props.segment!] ?? []) : (props.capture.regions ?? [])))
const mosaicApplied = computed(() => (isBuffer.value ? !!props.capture.segmentMosaicApplied?.[props.segment!] : !!props.capture.mosaicApplied))

/** Sets one per-segment list, padding the lists before it. */
function atSegment<T>(list: T[] | undefined, value: T, empty: T): T[] {
  const out = [...(list ?? [])]
  while (out.length <= props.segment!) out.push(empty)
  out[props.segment!] = value
  return out
}

function setRegions(list: VideoRegion[]) {
  if (isBuffer.value) props.capture.segmentRegions = atSegment(props.capture.segmentRegions, list, [])
  else props.capture.regions = list
}

/** The re-encoded video replaces the original (which is gone); `mosaic`: regions were burned into it. */
function setSource(blob: Blob, mosaic: boolean) {
  if (isBuffer.value) {
    props.capture.segments = props.capture.segments!.map((b, k) => (k === props.segment ? blob : b))
    if (mosaic) props.capture.segmentMosaicApplied = atSegment(props.capture.segmentMosaicApplied, true, false)
  } else {
    props.capture.blob = blob
    if (mosaic) props.capture.mosaicApplied = true
  }
}
/** Trim and crop chosen and not yet applied. */
const edit = computed<VideoEdit | null>(() => (isBuffer.value ? (props.capture.segmentEdits?.[props.segment!] ?? null) : (props.capture.edit ?? null)))
function setEdit(e: VideoEdit | null) {
  const v = e && hasEdit(e) ? { trim: e.trim ?? null, crop: e.crop ?? null } : null
  if (isBuffer.value) props.capture.segmentEdits = atSegment(props.capture.segmentEdits, v, null)
  else props.capture.edit = v
}
/** What the pointer draws on the frame: mosaic regions, or the crop. */
const tool = ref<'mosaic' | 'crop'>('mosaic')
const trim = computed(() => trimOf(edit.value, durationMs.value))
/** The trim slider's end, a whole step past the clip (the slider snaps to 100 ms; clampTrim keeps the clip's end). */
const trimMax = computed(() => Math.ceil(durationMs.value / 100) * 100)
const crop = computed(() => edit.value?.crop ?? null)
const result = computed(() => resultOf(size.value, durationMs.value, edit.value))
const estimate = computed(() => formatBytes(estimateBytes(source.value?.size ?? 0, size.value, durationMs.value, edit.value)))
/** After an apply that trimmed or cropped: the new video's length and size. */
const edited = ref<{ s: string; size: string } | null>(null)

function setTrim(range: number[]) {
  const [fromMs, toMs] = range as [number, number]
  const moved = fromMs !== trim.value.fromMs ? fromMs : toMs
  setEdit({ ...edit.value, trim: clampTrim({ fromMs, toMs }, durationMs.value) })
  // The preview follows the handle moved.
  player.value?.pause()
  seek(Math.min(moved, Math.max(0, durationMs.value - 1)))
}
function resetTrim() {
  setEdit({ ...edit.value, trim: null })
}
function resetCrop() {
  setEdit({ ...edit.value, crop: null })
}
/** Arrow keys on the crop: move by 2% of the frame (Shift: resize). */
function cropKey(ev: KeyboardEvent) {
  const c = crop.value
  const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[ev.key]
  if (!c || !d) return
  ev.preventDefault()
  const step = Math.max(2, Math.round(Math.max(size.value.w, size.value.h) * 0.02))
  setEdit({ ...edit.value, crop: nudgeCrop(c, size.value, d[0]! * step, d[1]! * step, ev.shiftKey) })
}
/** Playback stays inside the trim: it starts at the trim start and stops at its end. */
function onTime() {
  nowMs.value = (player.value?.currentTime ?? 0) * 1000
  const v = player.value
  if (v && !v.paused && edit.value?.trim && nowMs.value >= trim.value.toMs) {
    v.pause()
    seek(trim.value.fromMs)
  }
}
function onPlay() {
  playing.value = true
  if (edit.value?.trim && (nowMs.value < trim.value.fromMs || nowMs.value >= trim.value.toMs - 50)) seek(trim.value.fromMs)
}

const active = computed(() => new Set(activeRegions(regions.value, nowMs.value).map((r) => r.id)))
const drag = ref<{ x0: number; y0: number; x1: number; y1: number } | null>(null)

const applying = ref(false)
const progress = ref(0)
const hidden = ref(false)
const failed = ref(false)
let abort: AbortController | null = null

const seconds = (ms: number) => (ms / 1000).toFixed(1)

async function onMeta() {
  const v = player.value!
  size.value = { w: v.videoWidth, h: v.videoHeight }
  // A clip without a written duration: seek to the end once to learn it.
  if (!Number.isFinite(v.duration)) {
    v.currentTime = 1e9
    await new Promise((r) => v.addEventListener('durationchange', r, { once: true }))
    v.currentTime = 0
  }
  durationMs.value = Math.round(v.duration * 1000)
}

function seek(ms: number) {
  if (player.value) player.value.currentTime = ms / 1000
  nowMs.value = ms
}

function toggle() {
  const v = player.value
  if (!v) return
  if (v.paused) void v.play()
  else v.pause()
}

function at(ev: PointerEvent): { x: number; y: number } {
  const r = overlay.value!.getBoundingClientRect()
  const x = Math.min(Math.max(ev.clientX - r.left, 0), r.width)
  const y = Math.min(Math.max(ev.clientY - r.top, 0), r.height)
  return { x: Math.round((x / r.width) * size.value.w), y: Math.round((y / r.height) * size.value.h) }
}

function down(ev: PointerEvent) {
  if (applying.value || !size.value.w) return
  player.value?.pause()
  overlay.value!.setPointerCapture(ev.pointerId)
  const p = at(ev)
  drag.value = { x0: p.x, y0: p.y, x1: p.x, y1: p.y }
}

function move(ev: PointerEvent) {
  if (!drag.value) return
  const p = at(ev)
  drag.value = { ...drag.value, x1: p.x, y1: p.y }
}

const dragRect = computed(() => {
  const d = drag.value
  return d && { x: Math.min(d.x0, d.x1), y: Math.min(d.y0, d.y1), w: Math.abs(d.x1 - d.x0), h: Math.abs(d.y1 - d.y0) }
})

function up() {
  const rect = dragRect.value
  drag.value = null
  // Ignore accidental clicks: a region needs some size.
  if (!rect || rect.w <= 3 || rect.h <= 3) return
  if (tool.value === 'crop') {
    setEdit({ ...edit.value, crop: normalizeCrop(rect, size.value) })
    return
  }
  const end = durationMs.value || nowMs.value + 2000
  let fromMs = Math.round(nowMs.value)
  const toMs = Math.min(end, fromMs + 2000)
  if (toMs - fromMs < 100) fromMs = Math.max(0, toMs - 2000)
  const r: VideoRegion = { id: crypto.randomUUID(), rect, fromMs, toMs, block: defaultBlock(size.value.w, size.value.h) }
  setRegions([...regions.value, r])
}

function setRange(i: number, range: number[]) {
  const [fromMs, toMs] = range as [number, number]
  setRegions(regions.value.map((r, k) => (k === i ? { ...r, fromMs, toMs: Math.max(toMs, fromMs + 100) } : r)))
}

function remove(i: number) {
  setRegions(regions.value.filter((_, k) => k !== i))
}

/** A rect in video pixels, as percentages of the frame, for the overlay. */
const box = (r: { x: number; y: number; w: number; h: number }) => ({
  left: `${(r.x / size.value.w) * 100}%`,
  top: `${(r.y / size.value.h) * 100}%`,
  width: `${(r.w / size.value.w) * 100}%`,
  height: `${(r.h / size.value.h) * 100}%`,
})

/** Something to burn in: regions, a trim or a crop. */
const pending = computed(() => regions.value.length > 0 || hasEdit(edit.value))

async function apply() {
  const src = source.value
  if (!src || !pending.value || !preview.value) return
  player.value?.pause()
  applying.value = true
  progress.value = 0
  failed.value = false
  abort = new AbortController()
  const applied = JSON.parse(JSON.stringify(regions.value)) as VideoRegion[]
  const appliedEdit = edit.value ? (JSON.parse(JSON.stringify(edit.value)) as VideoEdit) : null
  const fullMs = durationMs.value
  try {
    const r = await applyVideoMosaic(src, applied, {
      edit: appliedEdit,
      mimeType: pickMimeType((type) => MediaRecorder.isTypeSupported(type)),
      bitsPerSecond: CLIP_BITS_PER_SECOND,
      onProgress: (p) => (progress.value = p),
      signal: abort.signal,
      preview: preview.value,
    })
    if (r.ok) {
      setSource(r.blob, applied.length > 0)
      // Only the regions burned in now; any added meanwhile still need an apply, moved onto the trimmed and
      // cropped video.
      const done = new Set(applied.map((x) => x.id))
      setRegions(editRegions(regions.value.filter((x) => !done.has(x.id)), appliedEdit, fullMs))
      if (hasEdit(appliedEdit)) {
        edited.value = { s: seconds(resultOf(size.value, fullMs, appliedEdit).durationMs), size: formatBytes(r.blob.size) }
        setEdit(null)
        tool.value = 'mosaic'
        seek(0)
      }
      // A new video is a new report body: never let an earlier upload of the original answer for it.
      emit('rekey')
    } else if (!r.cancelled) failed.value = true
  } finally {
    applying.value = false
    abort = null
  }
}

function cancel() {
  abort?.abort()
}

/** Without this video: the clip, or the whole buffer (no part of it goes with regions unapplied), leaves the report. */
function sendWithout() {
  failed.value = false
  emit('drop')
}

const stilling = ref(false)

async function useStill() {
  const src = source.value
  if (!src || stilling.value) return
  stilling.value = true
  try {
    const t = nowMs.value
    const { bitmap, seekMs } = await stillFrame(src, t)
    // The frame may differ in size from the video the regions were drawn on (a tab resized mid-clip).
    const frame = { w: bitmap.width, h: bitmap.height }
    const ops: Op[] = regionsForStill(regions.value, seekMs, t).map((r) => ({ kind: 'mosaic', mode: 'rect', rect: scaleRect(r.rect, size.value, frame), block: r.block }))
    failed.value = false
    emit('still', { bitmap, ops })
  } finally {
    stilling.value = false
  }
}

const onVisibility = () => (hidden.value = document.visibilityState === 'hidden')
onMounted(() => document.addEventListener('visibilitychange', onVisibility))
onBeforeUnmount(() => {
  abort?.abort()
  document.removeEventListener('visibilitychange', onVisibility)
  if (url.value) URL.revokeObjectURL(url.value)
})
</script>

<template>
  <div class="vid" data-testid="video-editor">
    <div class="vid__frame">
      <video
        v-show="!applying"
        ref="player"
        :src="url ?? undefined"
        class="vid__player"
        muted
        playsinline
        data-testid="editor-video"
        @loadedmetadata="onMeta"
        @timeupdate="onTime"
        @seeked="nowMs = (player?.currentTime ?? 0) * 1000"
        @play="onPlay"
        @pause="playing = false"
      />
      <canvas v-show="applying" ref="preview" class="vid__player" data-testid="video-preview" />
      <div
        v-if="!applying && size.w"
        ref="overlay"
        class="vid__overlay"
        :class="{ 'vid__overlay--crop': tool === 'crop' }"
        data-testid="video-overlay"
        @pointerdown="down"
        @pointermove="move"
        @pointerup="up"
        @pointercancel="up"
      >
        <div
          v-for="(r, i) in regions"
          :key="r.id"
          class="vid__region"
          :class="{ 'vid__region--on': active.has(r.id) }"
          :style="box(r.rect)"
          :data-rect="`${r.rect.x},${r.rect.y},${r.rect.w},${r.rect.h},${r.block}`"
          :data-testid="`video-region-box-${i}`"
        >
          <span class="vid__label">{{ i + 1 }}</span>
        </div>
        <div
          v-if="crop && !(drag && tool === 'crop')"
          class="vid__crop"
          :style="box(crop)"
          tabindex="0"
          role="group"
          :aria-label="t('video.cropBox', { w: crop.w, h: crop.h })"
          :data-rect="`${crop.x},${crop.y},${crop.w},${crop.h}`"
          data-testid="video-crop-box"
          @keydown="cropKey"
          @pointerdown.stop
        />
        <div v-if="dragRect" :class="tool === 'crop' ? 'vid__crop' : 'vid__region vid__region--drag'" :style="box(dragRect)" />
      </div>
    </div>

    <div v-if="!applying" class="vid__controls">
      <v-btn :icon="playing ? 'mdi-pause' : 'mdi-play'" size="small" variant="text" :title="playing ? t('video.pause') : t('video.play')" data-testid="video-play" @click="toggle" />
      <v-slider
        :model-value="nowMs"
        :max="durationMs || 1"
        :step="100"
        hide-details
        density="compact"
        color="primary"
        class="vid__scrubber"
        data-testid="video-scrubber"
        @update:model-value="seek"
      />
      <span class="text-caption text-medium-emphasis vid__time" data-testid="video-time">{{ seconds(nowMs) }} / {{ seconds(durationMs) }} s</span>
    </div>

    <div v-if="!applying && durationMs" class="vid__panel" data-testid="video-edit">
      <div class="vid__head">
        <h3 class="text-subtitle-2">{{ t('video.editTitle') }}</h3>
        <v-btn-toggle v-model="tool" mandatory density="compact" variant="outlined" color="primary" divided :aria-label="t('video.tool')" data-testid="video-tool">
          <v-btn value="mosaic" size="small" prepend-icon="mdi-checkerboard" data-testid="video-tool-mosaic">{{ t('video.toolMosaic') }}</v-btn>
          <v-btn value="crop" size="small" prepend-icon="mdi-crop" data-testid="video-tool-crop">{{ t('video.toolCrop') }}</v-btn>
        </v-btn-toggle>
      </div>
      <p class="text-caption text-medium-emphasis mb-2">{{ tool === 'crop' ? t('video.cropHint') : t('video.hint') }}</p>
      <div class="vid__row vid__row--trim" data-testid="video-trim">
        <span class="text-body-2 vid__name">{{ t('video.trim') }}</span>
        <v-range-slider
          :model-value="[trim.fromMs, trim.toMs]"
          :max="trimMax"
          :step="100"
          hide-details
          density="compact"
          color="primary"
          strict
          :aria-label="t('video.trim')"
          data-testid="video-trim-range"
          @update:model-value="setTrim"
        />
        <span class="text-caption text-medium-emphasis vid__range" data-testid="video-trim-label">{{ t('video.regionRange', { from: seconds(trim.fromMs), to: seconds(trim.toMs) }) }}</span>
        <v-btn icon="mdi-restore" size="small" variant="text" :disabled="!edit?.trim" :title="t('video.trimReset')" data-testid="video-trim-reset" @click="resetTrim" />
      </div>
      <div class="vid__row vid__row--crop">
        <span class="text-body-2 vid__name">{{ t('video.toolCrop') }}</span>
        <span class="text-body-2" data-testid="video-crop-label">{{ crop ? t('video.cropSize', { w: crop.w, h: crop.h }) : t('video.cropNone') }}</span>
        <span />
        <v-btn icon="mdi-restore" size="small" variant="text" :disabled="!crop" :title="t('video.cropReset')" data-testid="video-crop-reset" @click="resetCrop" />
      </div>
      <p class="text-body-2 mt-1 mb-0" data-testid="video-result">
        {{ t('video.result', { s: seconds(result.durationMs), w: result.w, h: result.h, size: estimate }) }}
      </p>
      <v-alert v-if="edited && !hasEdit(edit)" type="success" variant="tonal" density="compact" class="mt-2" data-testid="video-edited">{{ t('video.edited', edited) }}</v-alert>
    </div>

    <div class="vid__panel">
      <h3 class="text-subtitle-2">{{ t('video.title') }}</h3>
      <v-alert v-if="mosaicApplied && !regions.length" type="success" variant="tonal" density="compact" class="mb-2" data-testid="video-applied">{{ t('video.applied') }}</v-alert>
      <p v-if="!regions.length" class="text-caption text-medium-emphasis" data-testid="video-no-regions">{{ t('video.noRegions') }}</p>
      <div v-for="(r, i) in regions" :key="r.id" class="vid__row" :data-testid="`video-region-${i}`">
        <span class="text-body-2 vid__name">{{ t('video.region', { n: i + 1 }) }}</span>
        <v-range-slider
          :model-value="[r.fromMs, r.toMs]"
          :max="durationMs || r.toMs"
          :step="100"
          :disabled="applying"
          hide-details
          density="compact"
          color="primary"
          strict
          :data-testid="`video-region-range-${i}`"
          @update:model-value="(v: number[]) => setRange(i, v)"
        />
        <span class="text-caption text-medium-emphasis vid__range">{{ t('video.regionRange', { from: seconds(r.fromMs), to: seconds(r.toMs) }) }}</span>
        <v-btn icon="mdi-delete-outline" size="small" variant="text" :disabled="applying" :title="t('common.remove')" :data-testid="`video-region-delete-${i}`" @click="remove(i)" />
      </div>
      <template v-if="applying">
        <v-alert :type="hidden ? 'warning' : 'info'" variant="tonal" density="compact" class="mt-2" data-testid="video-keep-visible">
          {{ hidden ? t('video.paused') : t('video.keepVisible') }}
        </v-alert>
        <v-progress-linear :model-value="progress * 100" color="primary" height="6" rounded class="mt-2" data-testid="video-progress" />
        <div class="d-flex align-center mt-1">
          <span class="text-caption">{{ t('video.applying', { p: Math.round(progress * 100) }) }}</span>
          <v-spacer />
          <v-btn size="small" variant="text" data-testid="video-cancel" @click="cancel">{{ t('common.cancel') }}</v-btn>
        </div>
      </template>
      <template v-else-if="pending">
        <v-alert type="warning" variant="tonal" density="compact" class="mt-2" data-testid="video-pending">{{ regions.length ? t('video.pending') : t('video.editPending') }}</v-alert>
        <v-btn color="primary" class="mt-2" :prepend-icon="regions.length ? 'mdi-checkerboard' : 'mdi-content-cut'" data-testid="video-apply" @click="apply">{{ hasEdit(edit) ? t('video.applyEdit') : t('video.apply') }}</v-btn>
      </template>
    </div>

    <v-dialog :model-value="failed" max-width="480" persistent>
      <v-card data-testid="video-failed">
        <v-card-title class="text-subtitle-1">{{ t('video.failedTitle') }}</v-card-title>
        <v-card-text>
          <p class="mb-3">{{ t('video.failedText') }}</p>
          <v-slider :model-value="nowMs" :max="durationMs || 1" :step="100" hide-details density="compact" color="primary" data-testid="video-still-time" @update:model-value="seek" />
          <span class="text-caption text-medium-emphasis">{{ t('video.stillAt', { s: seconds(nowMs) }) }}</span>
        </v-card-text>
        <v-card-actions class="justify-end">
          <v-btn variant="text" data-testid="video-send-without" @click="sendWithout">{{ t('video.sendWithout') }}</v-btn>
          <v-btn color="primary" variant="flat" :loading="stilling" data-testid="video-use-still" @click="useStill">{{ t('video.useStill') }}</v-btn>
        </v-card-actions>
      </v-card>
    </v-dialog>
  </div>
</template>

<style scoped>
.vid { display: flex; flex-direction: column; gap: 8px; }
.vid__frame { position: relative; align-self: flex-start; max-width: 100%; line-height: 0; background: #000; }
.vid__player { display: block; max-width: 100%; max-height: calc(100vh - 260px); }
.vid__overlay { position: absolute; inset: 0; cursor: crosshair; touch-action: none; }
.vid__region { position: absolute; border: 2px dashed rgba(255, 255, 255, 0.7); box-shadow: 0 0 0 1px rgba(11, 37, 69, 0.6); }
.vid__region--on {
  border-style: solid;
  border-color: #1f5fbf;
  background: repeating-conic-gradient(rgba(31, 95, 191, 0.45) 0 25%, rgba(255, 255, 255, 0.35) 0 50%) 0 0 / 16px 16px;
}
.vid__region--drag { border-color: #1f5fbf; }
.vid__overlay--crop { cursor: cell; }
/* The kept area: everything outside it is dimmed, live. */
.vid__crop { position: absolute; border: 2px solid #f5b400; box-shadow: 0 0 0 9999px rgba(0, 0, 0, 0.55); pointer-events: auto; }
.vid__crop:focus-visible { outline: 3px solid #fff; outline-offset: 2px; }
.vid__frame { overflow: hidden; }
.vid__head { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; justify-content: space-between; }
.vid__label { position: absolute; top: 2px; left: 4px; font: 600 12px/1 system-ui, sans-serif; color: #fff; text-shadow: 0 0 2px #000; }
.vid__controls { display: flex; align-items: center; gap: 8px; }
.vid__scrubber { flex: 1; }
.vid__time { white-space: nowrap; }
.vid__panel { background: rgb(var(--v-theme-surface)); border-radius: 8px; padding: 12px; }
.vid__row { display: grid; grid-template-columns: auto minmax(120px, 1fr) auto auto; align-items: center; gap: 8px; }
.vid__name, .vid__range { white-space: nowrap; }
</style>
