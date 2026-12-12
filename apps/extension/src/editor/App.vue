<script setup lang="ts">
import { DEFECT_LIMITS } from '@yoda/shared'
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, toRaw, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { captureFiles, capturePending, getDraft, isImageKind, mergeEditorDraft, moveCapture, newCapture, updateDraft, type Draft, type DraftCapture } from '../drafts/db'
import Canvas from './Canvas.vue'
import CaptureStrip from './CaptureStrip.vue'
import { apply, defaultBlock, initState, redo, undo, type EditorDoc, type Op, type State } from './doc'
import Toolbar, { type Tool } from './Toolbar.vue'
import ReportForm from './ReportForm.vue'
import VideoEditor from './VideoEditor.vue'
import { drawVector } from './draw'
import { flatten } from './flatten'
import { prepareImages, type Limits } from './prepare'
import type { PreparedImage } from '../report/outgoing'
import { holdingForReload, onBeforeReload, reloadHold } from '../update/check'

/**
 * The editor tab (editor.html?draft=<id>): the report's screenshots and videos (1.38: several, in a strip the tester
 * orders), each annotated on its own (blur, mosaic and redact are burned into the exported image; the original is
 * never uploaded) or, for a clip, trimmed, cropped and mosaicked; a caption each; then the report. More captures
 * come from the popup ("Add to the open report"): the worker adds them to the stored draft and tells this page.
 * Everything is saved to the draft, debounced, on every change.
 */
const { t } = useI18n()
const draft = ref<Draft | null>(null)
const missing = ref(false)
/** Every capture id this page has seen (removed ones too): a save keeps only the worker's new ones besides its own. */
const known = new Set<string>()
const selectedId = ref<string | null>(null)
const selected = computed(() => draft.value?.captures.find((c) => c.id === selectedId.value) ?? null)
const selectedIndex = computed(() => draft.value?.captures.findIndex((c) => c.id === selectedId.value) ?? -1)
/** Each image's annotation state (undo history included), by capture id; created when the image is first opened. */
const states = ref<Record<string, State>>({})
const base = shallowRef<ImageBitmap | null>(null)
const tool = ref<Tool>('arrow')
const colour = ref('#B3261E')
const block = ref(16)
const textAt = ref<{ x: number; y: number } | null>(null)
const textValue = ref('')
const toast = ref('')
const lastRemoved = ref<{ capture: DraftCapture; index: number } | null>(null)
let saveTimer: ReturnType<typeof setTimeout> | null = null
const plain = <T,>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)))

const state = computed<State | null>({
  get: () => (selectedId.value ? (states.value[selectedId.value] ?? null) : null),
  set: (s) => {
    if (selectedId.value && s) states.value = { ...states.value, [selectedId.value]: s }
  },
})
const doc = computed(() => state.value?.doc ?? null)

async function load() {
  const id = new URLSearchParams(location.search).get('draft')
  const d = id ? await getDraft(id) : null
  if (!d) {
    missing.value = true
    return
  }
  for (const c of d.captures) known.add(c.id)
  draft.value = d
  await select(d.captures[0]?.id ?? null)
}

/** Opens a capture: an image gets its bitmap and annotation state (from its saved document the first time). */
async function select(id: string | null) {
  selectedId.value = id
  textAt.value = null
  const c = draft.value?.captures.find((x) => x.id === id)
  const old = base.value
  base.value = null
  old?.close()
  if (!c || !isImageKind(c.kind) || !c.blob) return
  const bitmap = await createImageBitmap(c.blob)
  // Another capture was chosen meanwhile.
  if (selectedId.value !== id) return bitmap.close()
  base.value = bitmap
  if (!states.value[c.id]) {
    const saved = c.doc as EditorDoc | undefined
    const d = saved && saved.width === bitmap.width ? saved : { width: bitmap.width, height: bitmap.height, ops: [] }
    states.value = { ...states.value, [c.id]: initState(d) }
  }
  block.value = defaultBlock(bitmap.width, bitmap.height)
  // A region capture opens on the crop tool, once.
  if (c.crop) {
    tool.value = 'crop'
    c.crop = false
  } else if (tool.value === 'crop') tool.value = 'arrow'
}

function add(op: Op) {
  if (state.value) state.value = apply(state.value, { add: op })
}

function addText() {
  const text = textValue.value.trim().slice(0, 500)
  if (text && textAt.value) add({ kind: 'text', at: textAt.value, text, colour: colour.value, size: 20 })
  textAt.value = null
  textValue.value = ''
}

const SHORTCUTS: Record<string, Tool> = { v: 'select', a: 'arrow', b: 'box', h: 'highlight', t: 'text', n: 'step', u: 'blur', m: 'mosaic', r: 'redact', c: 'crop' }
function onKey(ev: KeyboardEvent) {
  if (sent.value || !base.value) return
  const target = ev.target as HTMLElement | null
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return
  // The strip's own keys (Alt + arrows, Delete) stay there.
  if (target?.closest('[data-testid="capture-strip"]')) return
  const k = ev.key.toLowerCase()
  if ((ev.ctrlKey || ev.metaKey) && k === 'z') {
    ev.preventDefault()
    if (state.value) state.value = ev.shiftKey ? redo(state.value) : undo(state.value)
    return
  }
  if ((ev.ctrlKey || ev.metaKey) && k === 'y') {
    ev.preventDefault()
    if (state.value) state.value = redo(state.value)
    return
  }
  if (ev.ctrlKey || ev.metaKey || ev.altKey) return
  if (k === 'm' && ev.shiftKey) tool.value = tool.value === 'mosaic' ? 'mosaic-brush' : 'mosaic'
  else if (SHORTCUTS[k]) tool.value = SHORTCUTS[k]!
}

/** Set once the report is sent: the draft is deleted then, and nothing may write it back. */
const sent = ref(false)

/** The draft as stored: raw blobs, plain copies of the rest, each image's current document. */
function snapshot(d: Draft): Draft {
  const raw = toRaw(d)
  return {
    ...raw,
    form: plain(d.form),
    testing: plain(raw.testing),
    metadata: plain(raw.metadata),
    build: plain(raw.build),
    console: plain(raw.console),
    network: plain(raw.network),
    captures: toRaw(d.captures).map((c0) => {
      const c = toRaw(c0)
      const s = states.value[c.id]
      return {
        ...c,
        page: plain(c.page),
        doc: s ? plain(toRaw(s.doc)) : plain(c.doc),
        regions: plain(c.regions),
        edit: plain(c.edit),
        segments: c.segments ? toRaw(c.segments).map((b) => toRaw(b)) : undefined,
        segmentRegions: plain(c.segmentRegions),
        segmentMosaicApplied: plain(c.segmentMosaicApplied),
        segmentEdits: plain(c.segmentEdits),
        blob: c.blob ? toRaw(c.blob) : undefined,
      }
    }),
  }
}

async function save(): Promise<void> {
  saveTimer = null
  const d = draft.value
  if (!d || sent.value) return
  // One transaction: a capture the worker added meanwhile is kept (and shown here).
  const stored = await updateDraft(d.id, (cur) => mergeEditorDraft(cur, snapshot(d), known))
  if (stored) adopt(stored)
}

/** Shows what the worker added to the stored draft (new captures, logs, the production mark). */
function adopt(stored: Draft): DraftCapture[] {
  const d = draft.value
  if (!d) return []
  const fresh = stored.captures.filter((c) => !known.has(c.id))
  for (const c of fresh) {
    known.add(c.id)
    d.captures.push(c)
  }
  d.console = stored.console
  d.network = stored.network
  if (stored.production && !d.production) {
    d.production = true
    toast.value = t('editor.productionNow')
  }
  return fresh
}

/** Before sending: the stored draft must be this tab's (the send checks the video against it). */
function saveNow(): Promise<void> {
  if (saveTimer) clearTimeout(saveTimer)
  return save()
}

function scheduleSave() {
  if (sent.value) return
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(save, 400)
}

/** Closing the tab inside the debounce would lose the last edits: write them now. */
function flushSave() {
  if (!saveTimer) return
  clearTimeout(saveTimer)
  void save()
}

/** The report form: asked at once whether a send or a save to this browser is running (no watcher, no tick late). */
const reportForm = ref<InstanceType<typeof ReportForm> | null>(null)
/** Send and save wait from the popup's question until the reload (or ten seconds without one). */
const reloadHolder = reloadHold()
const reloading = reloadHolder.reloading
// The popup reloads the extension for an update: what is typed is written to the draft first, and the worker
// opens this report again after the reload.
const offBeforeReload = onBeforeReload(
  holdingForReload(async () => {
    if (reportForm.value?.isBusy()) return { draftId: null, sending: true }
    if (sent.value || !draft.value) return { draftId: null, sending: false }
    await saveNow()
    return { draftId: draft.value.id, sending: false }
  }, reloadHolder),
)

function onSent() {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = null
  sent.value = true
}

watch(states, scheduleSave, { deep: true })
watch(() => draft.value?.form, scheduleSave, { deep: true })
watch(() => draft.value?.captures, scheduleSave, { deep: true })

// --- The strip ---------------------------------------------------------------------------------------------------

const mediaFiles = computed(() => draft.value?.captures.reduce((n, c) => n + captureFiles(c).length, 0) ?? 0)
const full = computed(() => mediaFiles.value >= DEFECT_LIMITS.maxMediaFiles)

function moveTo(from: number, to: number) {
  const d = draft.value
  if (d) d.captures = moveCapture(d.captures, from, to)
}

function remove(id: string) {
  const d = draft.value
  if (!d) return
  const index = d.captures.findIndex((c) => c.id === id)
  if (index < 0) return
  const [c] = d.captures.splice(index, 1)
  lastRemoved.value = { capture: c!, index }
  toast.value = t('editor.removed', { kind: t(`editor.kind.${c!.kind}`) })
  if (selectedId.value === id) void select(d.captures[Math.min(index, d.captures.length - 1)]?.id ?? null)
}

function undoRemove() {
  const d = draft.value
  const r = lastRemoved.value
  if (!d || !r) return
  d.captures.splice(Math.min(r.index, d.captures.length), 0, r.capture)
  lastRemoved.value = null
  toast.value = ''
  void select(r.capture.id)
}

/** The buffer part shown (the parts are edited one at a time). */
const segment = ref(0)
watch(selectedId, () => (segment.value = 0))

/**
 * The fallback when the mosaic cannot be applied to a video: one frame becomes a screenshot in its place (same
 * position, caption and page), the regions active on it become mosaic rectangles, and the video is dropped. A still
 * from one buffer part replaces the whole buffer.
 */
async function onStill({ bitmap, ops }: { bitmap: ImageBitmap; ops: Op[] }) {
  const d = draft.value
  const c = selected.value
  if (!d || !c) return bitmap.close()
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height)
  canvas.getContext('2d')!.drawImage(bitmap, 0, 0)
  const still = newCapture('screenshot', { page: c.page, at: c.at, blob: await canvas.convertToBlob({ type: 'image/png' }) })
  still.caption = c.caption
  still.include = c.include
  bitmap.close()
  known.add(still.id)
  d.captures.splice(selectedIndex.value, 1, still)
  states.value = { ...states.value, [still.id]: initState({ width: canvas.width, height: canvas.height, ops }) }
  await select(still.id)
}

function rekey() {
  // A new video is a new report body: never let an earlier upload of the original answer for it.
  if (draft.value) draft.value.idempotencyKey = crypto.randomUUID()
}

// --- Adding captures (the popup takes them; this page shows how and waits) ------------------------------------------

type AddKind = 'screenshot' | 'region' | 'fullPage' | 'video' | 'buffer'
const ADD_KINDS: { kind: AddKind; icon: string }[] = [
  { kind: 'screenshot', icon: 'mdi-camera-outline' },
  { kind: 'region', icon: 'mdi-selection-drag' },
  { kind: 'fullPage', icon: 'mdi-arrow-expand-vertical' },
  { kind: 'video', icon: 'mdi-video-outline' },
  { kind: 'buffer', icon: 'mdi-history' },
]
const adding = ref(false)
const waiting = ref<AddKind | null>(null)
const ADD_KEY = 'editor.addTo'

/** Remembers the choice for the popup (it preselects this report and that button), then goes to the tested tab. */
async function chooseAdd(kind: AddKind) {
  const d = draft.value
  if (!d) return
  adding.value = false
  waiting.value = kind
  await chrome.storage.session.set({ [ADD_KEY]: { draftId: d.id, kind, at: Date.now() } }).catch(() => undefined)
  await goToTab()
}

async function goToTab() {
  const d = draft.value
  if (!d || d.tabId < 0) return
  const tab = await chrome.tabs.update(d.tabId, { active: true }).catch(() => null)
  if (tab?.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined)
}

function cancelAdd() {
  waiting.value = null
  void chrome.storage.session.remove(ADD_KEY).catch(() => undefined)
}

/** The worker added a capture to this draft (`draft.changed`): show it and open it. */
async function onRuntimeMessage(m: unknown) {
  const msg = m as { type?: string; id?: string; captureId?: string | null; notice?: Draft['notice'] | null }
  const d = draft.value
  if (msg?.type !== 'draft.changed' || !d || msg.id !== d.id || sent.value) return
  const stored = await getDraft(d.id)
  if (!stored) return
  const fresh = adopt(stored)
  if (msg.notice) d.notice = msg.notice
  if (fresh.length) {
    waiting.value = null
    void chrome.storage.session.remove(ADD_KEY).catch(() => undefined)
    const last = fresh[fresh.length - 1]!
    toast.value = t('editor.added', { kind: t(`editor.kind.${last.kind}`) })
    await select(last.id)
  }
}

onMounted(() => {
  void load()
  window.addEventListener('keydown', onKey)
  window.addEventListener('pagehide', flushSave)
  chrome.runtime.onMessage.addListener(onRuntimeMessage)
})
onBeforeUnmount(() => {
  flushSave()
  offBeforeReload()
  reloadHolder.stop()
  window.removeEventListener('keydown', onKey)
  window.removeEventListener('pagehide', flushSave)
  chrome.runtime.onMessage.removeListener(onRuntimeMessage)
  base.value?.close()
})

/** Every image that goes, flattened (blur, mosaic and redact burned in, annotations drawn, crop applied) and fitted. */
async function prepare(o: { attach: { console: boolean; network: boolean }; limits: Pick<Limits, 'maxReportBytes' | 'compressImageAbove' | 'perRole'> }): Promise<Record<string, PreparedImage>> {
  const d = draft.value
  if (!d) return {}
  return prepareImages(
    d,
    (c) => states.value[c.id]?.doc ?? (c.doc as EditorDoc | undefined) ?? null,
    (bitmap, doc) => flatten(bitmap, doc, (ctx, ops) => drawVector(ctx, ops)),
    o,
  )
}

const pageLine = computed(() => {
  const c = selected.value
  if (!c) return ''
  const time = new Intl.DateTimeFormat(undefined, { timeStyle: 'short', dateStyle: 'short' }).format(new Date(c.at))
  return t('editor.pageAt', { page: c.page.title || c.page.url, time })
})

defineExpose({ doc, base, draft })
</script>

<template>
  <v-app>
    <v-main>
      <div class="editor" data-testid="editor">
        <v-alert v-if="missing" type="warning" class="ma-4" data-testid="draft-missing">{{ t('editor.draftMissing') }}</v-alert>
        <template v-else-if="draft">
          <section class="editor__stage" :class="{ 'editor__stage--sent': sent }" :inert="sent || undefined">
            <v-alert v-if="draft.notice === 'video_dropped'" type="warning" variant="tonal" density="compact" class="ma-2" closable data-testid="editor-video-dropped">{{ t('editor.videoDropped') }}</v-alert>
            <v-alert v-if="draft.notice === 'video_dropped_site'" type="warning" variant="tonal" density="compact" class="ma-2" closable data-testid="editor-video-dropped-site">{{ t('editor.videoDroppedSite') }}</v-alert>
            <CaptureStrip
              :captures="draft.captures"
              :selected="selectedId"
              :production="!!draft.production"
              :full="full"
              @select="select"
              @move="moveTo"
              @remove="remove"
              @add="adding = true"
            />
            <v-alert v-if="waiting" type="info" variant="tonal" density="compact" class="ma-2" icon="mdi-cursor-default-click-outline" data-testid="editor-add-waiting">
              {{ t('editor.addWaiting', { kind: t(`editor.addKind.${waiting}`) }) }}
              <template #append>
                <div class="editor__actions">
                  <v-btn v-if="draft.tabId >= 0" size="small" variant="text" data-testid="editor-add-go" @click="goToTab">{{ t('editor.addGo') }}</v-btn>
                  <v-btn size="small" variant="text" data-testid="editor-add-cancel" @click="cancelAdd">{{ t('common.cancel') }}</v-btn>
                </div>
              </template>
            </v-alert>
            <div v-if="selected" class="editor__meta" data-testid="capture-meta">
              <v-text-field
                v-model="selected.caption"
                :label="t('editor.caption')"
                :hint="t('editor.captionHint')"
                :maxlength="DEFECT_LIMITS.maxCaptionChars"
                density="compact"
                persistent-hint
                class="editor__caption"
                data-testid="capture-caption"
              />
              <div class="editor__meta-side">
                <v-checkbox v-model="selected.include" :label="t('editor.include')" density="compact" hide-details data-testid="capture-include" />
                <span class="text-caption text-medium-emphasis editor__page" data-testid="capture-page">{{ pageLine }}</span>
              </div>
            </div>
            <Toolbar
              v-if="base && doc"
              v-model:tool="tool"
              v-model:colour="colour"
              v-model:block="block"
              :can-undo="!!state?.past.length"
              :can-redo="!!state?.future.length"
              @undo="state && (state = undo(state))"
              @redo="state && (state = redo(state))"
            />
            <div v-if="base && doc" class="editor__hint text-caption text-medium-emphasis" data-testid="editor-hint">{{ t('editor.burnedIn') }}</div>
            <div class="editor__canvas">
              <Canvas v-if="base && doc" :key="selectedId!" :base="base" :doc="doc" :tool="tool" :colour="colour" :block="block" @add="add" @text="(p) => (textAt = p)" />
              <VideoEditor v-else-if="selected?.kind === 'video' && selected.blob" :key="selected.id" :capture="selected" @still="onStill" @rekey="rekey" @drop="remove(selected.id)" />
              <div v-else-if="selected?.kind === 'buffer' && selected.segments?.length" data-testid="editor-buffer">
                <p class="text-caption text-medium-emphasis mb-2">{{ t('editor.bufferHint') }}</p>
                <v-btn-toggle v-model="segment" mandatory density="compact" variant="outlined" color="primary" class="mb-2 editor__parts" data-testid="editor-buffer-parts">
                  <v-btn v-for="(_, i) in selected.segments" :key="i" :value="i" size="small" :data-testid="`editor-buffer-part-${i}`">
                    {{ t('editor.bufferPart', { n: i + 1 }) }}
                    <v-icon v-if="capturePending(selected, i)" icon="mdi-alert-circle-outline" color="warning" size="14" class="ml-1" />
                  </v-btn>
                </v-btn-toggle>
                <VideoEditor :key="`${selected.id}:${segment}`" :capture="selected" :segment="Math.min(segment, selected.segments.length - 1)" @still="onStill" @rekey="rekey" @drop="remove(selected.id)" />
              </div>
              <p v-else-if="!draft.captures.length" class="text-medium-emphasis pa-4" data-testid="editor-no-image">{{ t('editor.noImage') }}</p>
            </div>
          </section>
          <aside class="editor__side" data-testid="editor-side">
            <ReportForm ref="reportForm" :draft="draft" :prepare="prepare" :save="saveNow" :reloading="reloading" @sent="onSent" @saved="onSent" @select="select" />
          </aside>
        </template>
      </div>
      <v-dialog v-model="adding" max-width="520" scrollable>
        <v-card data-testid="editor-add-dialog">
          <v-card-title class="text-subtitle-1 editor__wrap">{{ t('editor.addTitle') }}</v-card-title>
          <v-card-text>
            <p class="text-body-2 mb-3">{{ t('editor.addHint') }}</p>
            <v-list density="comfortable" class="pa-0">
              <v-list-item
                v-for="k in ADD_KINDS"
                :key="k.kind"
                :prepend-icon="k.icon"
                :title="t(`editor.addKind.${k.kind}`)"
                :subtitle="t(`editor.addKindHint.${k.kind}`)"
                :disabled="full || ((k.kind === 'video' || k.kind === 'buffer') && !!draft?.production)"
                class="editor__wrap"
                :data-testid="`editor-add-${k.kind}`"
                @click="chooseAdd(k.kind)"
              />
            </v-list>
          </v-card-text>
          <v-card-actions class="justify-end">
            <v-btn variant="text" @click="adding = false">{{ t('common.cancel') }}</v-btn>
          </v-card-actions>
        </v-card>
      </v-dialog>
      <v-dialog :model-value="!!textAt" max-width="420" @update:model-value="(v: boolean) => !v && (textAt = null)">
        <v-card>
          <v-card-text>
            <v-text-field v-model="textValue" :label="t('editor.tool.text')" autofocus maxlength="500" data-testid="editor-text-input" @keyup.enter="addText" />
          </v-card-text>
          <v-card-actions class="justify-end">
            <v-btn variant="text" @click="textAt = null">{{ t('common.cancel') }}</v-btn>
            <v-btn color="primary" data-testid="editor-text-add" @click="addText">{{ t('common.save') }}</v-btn>
          </v-card-actions>
        </v-card>
      </v-dialog>
      <v-snackbar :model-value="!!toast" timeout="5000" data-testid="editor-toast" @update:model-value="(v: boolean) => !v && ((toast = ''), (lastRemoved = null))">
        {{ toast }}
        <template v-if="lastRemoved" #actions>
          <v-btn variant="text" color="primary" data-testid="editor-undo-remove" @click="undoRemove">{{ t('editor.undoRemove') }}</v-btn>
        </template>
      </v-snackbar>
    </v-main>
  </v-app>
</template>

<style scoped>
.editor { display: grid; grid-template-columns: minmax(0, 1fr) minmax(320px, 400px); min-height: 100vh; }
.editor__stage { display: flex; flex-direction: column; min-width: 0; }
.editor__stage--sent { opacity: 0.6; }
.editor__hint { padding: 4px 12px; }
.editor__meta { display: flex; flex-wrap: wrap; align-items: flex-start; gap: 4px 16px; padding: 8px 12px 0; }
.editor__caption { flex: 1 1 280px; min-width: 0; }
.editor__meta-side { display: flex; flex-direction: column; flex: 0 1 260px; min-width: 0; }
.editor__page { overflow-wrap: anywhere; padding-left: 8px; }
.editor__actions { display: flex; flex-wrap: wrap; gap: 4px; }
.editor__parts { flex-wrap: wrap; height: auto; }
.editor__wrap { white-space: normal; overflow-wrap: anywhere; }
.editor__canvas { flex: 1; overflow: auto; padding: 12px; background: rgb(var(--v-theme-surface-light)); }
.editor__side { border-left: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); background: rgb(var(--v-theme-surface)); overflow: auto; max-height: 100vh; }
@media (max-width: 960px) {
  .editor { grid-template-columns: 1fr; }
  .editor__side { border-left: 0; max-height: none; }
}
</style>
