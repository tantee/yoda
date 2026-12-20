<script setup lang="ts">
import { computed, markRaw, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useI18n, watch } from '#imports'
import {
  canHold,
  dropAt,
  duplicate,
  duplicateFits,
  fits,
  elAt,
  hitAt,
  insertBlock,
  labelOf,
  moveTo,
  outline,
  PALETTE,
  pageHtml,
  pageOfDoc,
  parsePage,
  removeEl,
  serialize,
  setAttr,
  setSize,
  setText,
  sizeOf,
  step,
  textOf,
  type Drop,
  type LayoutEl,
  type MockPage,
  type PaletteKind,
  type PaletteWords,
} from '~/utils/mockEditor'

/**
 * The hand editor of a mock screen (1.96.0): pick an element on the page (or in the list of elements), move it, size
 * it, change its words, add blocks from the palette, take it out, then save the page as the screen's next round.
 *
 * The page is edited in an inert copy here and shown in the same sandboxed frame as always (Yoda's script builds it
 * again from the allow-lists); the pointer works on a layer above the frame, from the layout the frame reports. Every
 * drag has a keyboard way (Alt+arrows move, Shift+arrows size, Delete, Ctrl+D, Ctrl+Z) and buttons in the panel. The
 * page goes to core as a whole and is sanitized there as any page is.
 */
const props = defineProps<{
  /** The frame document of the round the edit starts from. */
  doc: string | null
  device: 'desktop' | 'phone'
  state: string | null
  states: { id: string; label: string }[]
  /** The other screens (for a click-through). */
  screens: { id: string; title: string }[]
  title: string
  busy: boolean
  error: string
  /** A newer page of the screen arrived while editing: saving would be refused. */
  stale?: boolean
  /** Select this element first (the mockup's screenshots). */
  initialSelect?: string
}>()
const emit = defineEmits<{ save: [html: string]; cancel: []; dirty: [dirty: boolean] }>()
const { t } = useI18n()

const work = shallowRef<Document | null>(null)
const page = ref<MockPage | null>(null)
const layout = shallowRef<LayoutEl[]>([])
const selected = ref<string | null>(null)
const hover = ref<string | null>(null)
/** Bumped on every change of the working copy (computed reads of the inert document depend on it). */
const rev = ref(0)
const dirty = ref(false)
const undoStack: { page: MockPage; sel: string | null }[] = []
const redoStack: { page: MockPage; sel: string | null }[] = []
const canUndo = ref(false)
const canRedo = ref(false)
const announce = ref('')
/** An edit was refused as too large: said on screen too, not only to a screen reader. */
const tooBig = ref(false)
const broken = ref(false)
const UNDO_MAX = 40

function syncHistory() {
  canUndo.value = undoStack.length > 0
  canRedo.value = redoStack.length > 0
}
function init() {
  const p = props.doc ? pageOfDoc(props.doc) : null
  if (!p) {
    broken.value = !!props.doc
    return
  }
  work.value = markRaw(parsePage(p))
  page.value = serialize(work.value)
  undoStack.length = 0
  redoStack.length = 0
  syncHistory()
  dirty.value = false
  selected.value = props.initialSelect && elAt(work.value, props.initialSelect) ? props.initialSelect : null
  rev.value++
}
watch(() => props.doc, init, { immediate: true })
watch(dirty, (d) => emit('dirty', d))

function refresh() {
  page.value = serialize(work.value!)
  rev.value++
  dirty.value = true
}
/** One change: kept for undo, applied, shown. `fn` returns the element to select (false or null: not possible). */
function commit(fn: (doc: Document) => string | null | boolean, said: string): boolean {
  const doc = work.value
  if (!doc) return false
  const before = { page: serialize(doc), sel: selected.value }
  const out = fn(doc)
  if (out === false || out === null) {
    announce.value = t('workspace.handEdit.cannot')
    return false
  }
  if (!fits(doc)) {
    // Too large to keep (core's cap): the edit is undone here, before it can grow further.
    work.value = markRaw(parsePage(before.page))
    selected.value = before.sel
    refresh()
    announce.value = t('workspace.handEdit.tooBig')
    tooBig.value = true
    return false
  }
  tooBig.value = false
  undoStack.push(before)
  if (undoStack.length > UNDO_MAX) undoStack.shift()
  redoStack.length = 0
  syncHistory()
  if (typeof out === 'string') selected.value = out
  refresh()
  announce.value = said
  return true
}
function restore(from: typeof undoStack, to: typeof undoStack) {
  const last = from.pop()
  if (!last || !work.value) return
  to.push({ page: serialize(work.value), sel: selected.value })
  work.value = markRaw(parsePage(last.page))
  selected.value = last.sel && elAt(work.value, last.sel) ? last.sel : null
  syncHistory()
  refresh()
}
const undo = () => {
  restore(undoStack, redoStack)
  announce.value = t('workspace.handEdit.undone')
}
const redo = () => {
  restore(redoStack, undoStack)
  announce.value = t('workspace.handEdit.redone')
}

// ---- what is selected

const items = computed(() => (rev.value, work.value ? outline(work.value) : []))
const shown = computed(() => new Set(layout.value.map((e) => e.p)))
const el = computed(() => (rev.value, work.value ? elAt(work.value, selected.value) : null))
const tagName = (tag: string) => t(`workspace.handEdit.tag.${tag}`, tag)
const info = computed(() => {
  const e = el.value
  if (!e) return null
  return {
    tag: e.localName,
    text: textOf(e),
    placeholder: ['input', 'textarea'].includes(e.localName) ? (e.getAttribute('placeholder') ?? '') : null,
    alt: e.localName === 'img' ? (e.getAttribute('alt') ?? '') : e.getAttribute('role') === 'img' ? (e.getAttribute('aria-label') ?? '') : null,
    goto: e.getAttribute('data-goto') ?? '',
    states: (e.getAttribute('data-state') ?? '').split(/\s+/).filter(Boolean),
    size: sizeOf(e),
    holds: canHold(e),
    first: !e.previousElementSibling,
    last: !e.nextElementSibling,
    top: e.parentElement === e.ownerDocument.body,
    intoPrev: canHold(e.previousElementSibling),
  }
})
const box = computed(() => layout.value.find((e) => e.p === selected.value) ?? null)
const hoverBox = computed(() => (hover.value && hover.value !== selected.value ? (layout.value.find((e) => e.p === hover.value) ?? null) : null))
function select(path: string | null, say = true) {
  selected.value = path
  const e = work.value && path ? elAt(work.value, path) : null
  if (say && e) announce.value = t('workspace.handEdit.selected', { what: `${tagName(e.localName)} ${labelOf(e)}`.trim() })
  if (path) void nextTick(() => keepInView(document.getElementById(optionId(path))))
}
/** Scrolls the element list only (never the page or the workspace sideways) to show the item picked. */
function keepInView(li: HTMLElement | null) {
  const ul = li?.parentElement
  if (!li || !ul) return
  if (li.offsetTop < ul.scrollTop) ul.scrollTop = li.offsetTop
  else if (li.offsetTop + li.offsetHeight > ul.scrollTop + ul.clientHeight) ul.scrollTop = li.offsetTop + li.offsetHeight - ul.clientHeight
}
const optionId = (path: string) => `ws-ed-o-${path.replace(/\./g, '-')}`

// ---- edits

const words = computed<PaletteWords>(() => ({
  heading: t('workspace.handEdit.sample.heading'),
  text: t('workspace.handEdit.sample.text'),
  label: t('workspace.handEdit.sample.label'),
  placeholder: t('workspace.handEdit.sample.placeholder'),
  option: t('workspace.handEdit.sample.option'),
  checkbox: t('workspace.handEdit.sample.checkbox'),
  button: t('workspace.handEdit.sample.button'),
  column: t('workspace.handEdit.sample.column'),
  cell: t('workspace.handEdit.sample.cell'),
  item: t('workspace.handEdit.sample.item'),
  image: t('workspace.handEdit.sample.image'),
  card: t('workspace.handEdit.sample.card'),
}))
const ICONS: Record<PaletteKind, string> = {
  heading: 'mdi-format-header-2',
  text: 'mdi-text',
  input: 'mdi-form-textbox',
  select: 'mdi-form-dropdown',
  checkbox: 'mdi-checkbox-marked-outline',
  button: 'mdi-gesture-tap-button',
  table: 'mdi-table',
  list: 'mdi-format-list-bulleted',
  image: 'mdi-image-outline',
  card: 'mdi-card-outline',
  divider: 'mdi-minus',
}
/** A palette block: dropped where the pointer left it, else after the element selected, else at the end. */
function add(kind: PaletteKind, at: Drop | null = selected.value ? { path: selected.value, where: 'after' } : null) {
  commit((d) => insertBlock(d, kind, words.value, at), t('workspace.handEdit.added', { what: t(`workspace.handEdit.palette.${kind}`) }))
}
const move = (dir: 'up' | 'down' | 'out' | 'in') => selected.value && commit((d) => step(d, selected.value!, dir), t(`workspace.handEdit.moved.${dir}`))
const remove = () => selected.value && commit((d) => removeEl(d, selected.value!) ?? true, t('workspace.handEdit.removed'))
function copy() {
  if (!selected.value || !work.value) return
  if (!duplicateFits(work.value, selected.value)) {
    announce.value = t('workspace.handEdit.tooBig')
    tooBig.value = true
    return
  }
  commit((d) => duplicate(d, selected.value!), t('workspace.handEdit.duplicated'))
}
function resize(size: { width?: number | null; height?: number | null }) {
  if (!selected.value) return
  commit((d) => setSize(d, selected.value!, size) && selected.value!, t('workspace.handEdit.resized'))
}
function setGoto(v: string | null) {
  if (selected.value) commit((d) => setAttr(d, selected.value!, 'data-goto', v) && selected.value!, t('workspace.handEdit.changed'))
}
function setStates(list: string[]) {
  if (selected.value) commit((d) => setAttr(d, selected.value!, 'data-state', list.join(' ')) && selected.value!, t('workspace.handEdit.changed'))
}
/** The text fields apply as the person types (one undo step per field visit). */
let fieldSnap: { page: MockPage; sel: string | null } | null = null
let fieldTimer: ReturnType<typeof setTimeout> | null = null
function beginField() {
  fieldSnap = work.value ? { page: serialize(work.value), sel: selected.value } : null
}
function typeField(kind: 'text' | 'placeholder' | 'alt', value: string) {
  const path = selected.value
  if (!work.value || !path) return
  const ok = kind === 'text' ? setText(work.value, path, value) : setAttr(work.value, path, kind, value)
  if (!ok) return
  if (fieldSnap) {
    undoStack.push(fieldSnap)
    if (undoStack.length > UNDO_MAX) undoStack.shift()
    redoStack.length = 0
    syncHistory()
    fieldSnap = null
  }
  if (fieldTimer) clearTimeout(fieldTimer)
  // The frame is told after a short pause (one build per burst of typing).
  fieldTimer = setTimeout(refresh, 180)
  rev.value++
  dirty.value = true
}
function sizeField(kind: 'width' | 'height', raw: string) {
  const v = raw.trim() === '' ? null : Number(raw)
  if (v !== null && !Number.isFinite(v)) return
  resize({ [kind]: v })
}

// ---- the pointer (a layer above the frame, in page pixels)

const overlay = ref<HTMLElement | null>(null)
type Drag =
  | { mode: 'move'; path: string; sx: number; sy: number; started: boolean; drop: ReturnType<typeof dropAt> }
  | { mode: 'resize'; edge: 'e' | 's' | 'se'; start: LayoutEl; sx: number; sy: number; started: boolean; w: number; h: number }
  | { mode: 'insert'; kind: PaletteKind; sx: number; sy: number; started: boolean; drop: ReturnType<typeof dropAt> }
const drag = ref<Drag | null>(null)
let suppressClick = false
function toPage(e: { clientX: number; clientY: number }): { x: number; y: number; inside: boolean } {
  const o = overlay.value
  if (!o) return { x: 0, y: 0, inside: false }
  const r = o.getBoundingClientRect()
  const s = r.width / Math.max(1, o.offsetWidth)
  return { x: (e.clientX - r.left) / s, y: (e.clientY - r.top) / s, inside: e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom }
}
const holds = (path: string) => !!work.value && canHold(elAt(work.value, path))
const far = (d: { sx: number; sy: number }, e: PointerEvent) => Math.abs(e.clientX - d.sx) + Math.abs(e.clientY - d.sy) > 4

function onDown(e: PointerEvent) {
  if (e.button !== 0) return
  overlay.value?.focus({ preventScroll: true })
  const pt = toPage(e)
  const hit = hitAt(layout.value, pt.x, pt.y)
  select(hit?.p ?? null)
  if (hit) {
    drag.value = { mode: 'move', path: hit.p, sx: e.clientX, sy: e.clientY, started: false, drop: null }
    overlay.value?.setPointerCapture?.(e.pointerId)
  }
}
/** The selected element's tag is its grip: dragging it moves the element itself (a click inside picks what is under). */
function onGrip(e: PointerEvent) {
  if (e.button !== 0 || !selected.value) return
  drag.value = { mode: 'move', path: selected.value, sx: e.clientX, sy: e.clientY, started: false, drop: null }
  overlay.value?.setPointerCapture?.(e.pointerId)
}
function onHandle(e: PointerEvent, edge: 'e' | 's' | 'se') {
  if (e.button !== 0 || !box.value) return
  drag.value = { mode: 'resize', edge, start: box.value, sx: e.clientX, sy: e.clientY, started: false, w: box.value.w, h: box.value.h }
  overlay.value?.setPointerCapture?.(e.pointerId)
}
function onMove(e: PointerEvent) {
  const d = drag.value
  if (!d) {
    const pt = toPage(e)
    hover.value = hitAt(layout.value, pt.x, pt.y)?.p ?? null
    return
  }
  if (!d.started && !far(d, e)) return
  d.started = true
  const pt = toPage(e)
  if (d.mode === 'resize') {
    const s = (overlay.value?.getBoundingClientRect().width ?? 1) / Math.max(1, overlay.value?.offsetWidth ?? 1)
    if (d.edge !== 's') d.w = Math.max(8, d.start.w + (e.clientX - d.sx) / s)
    if (d.edge !== 'e') d.h = Math.max(8, d.start.h + (e.clientY - d.sy) / s)
  } else {
    d.drop = pt.inside ? dropAt(layout.value, pt.x, pt.y, d.mode === 'move' ? d.path : null, holds) : null
  }
  drag.value = { ...d }
}
function onUp() {
  const d = drag.value
  drag.value = null
  if (!d || !d.started) return
  if (d.mode === 'resize') resize({ ...(d.edge !== 's' ? { width: d.w } : {}), ...(d.edge !== 'e' ? { height: d.h } : {}) })
  else if (d.mode === 'move' && d.drop) commit((doc) => moveTo(doc, d.path, d.drop!), t('workspace.handEdit.movedTo'))
  else if (d.mode === 'insert' && d.drop) add(d.kind, d.drop)
}
/** A palette block dragged onto the page (a click, or Enter, adds it after the selection instead). */
function onPaletteDown(e: PointerEvent, kind: PaletteKind) {
  if (e.button !== 0) return
  drag.value = { mode: 'insert', kind, sx: e.clientX, sy: e.clientY, started: false, drop: null }
  const up = () => {
    window.removeEventListener('pointermove', onMove)
    window.removeEventListener('pointerup', up)
    if (drag.value?.started) suppressClick = true
    onUp()
  }
  window.addEventListener('pointermove', onMove)
  window.addEventListener('pointerup', up)
}
function onPaletteClick(kind: PaletteKind) {
  if (suppressClick) {
    suppressClick = false
    return
  }
  add(kind)
}
const ghost = computed(() => {
  const d = drag.value
  if (!d?.started) return null
  if (d.mode === 'resize') return { x: d.start.x, y: d.start.y, w: d.w, h: d.h, kind: 'size' as const }
  if (!d.drop) return null
  const b = d.drop.box
  if (d.drop.where === 'inside') return { x: b.x, y: b.y, w: b.w, h: b.h, kind: 'inside' as const }
  const after = d.drop.where === 'after'
  return d.drop.row ? { x: after ? b.x + b.w : b.x, y: b.y, w: 0, h: b.h, kind: 'col' as const } : { x: b.x, y: after ? b.y + b.h : b.y, w: b.w, h: 0, kind: 'line' as const }
})

// ---- the keyboard (the layer and the element list share it)

const textField = ref<{ focus: () => void } | null>(null)
function onKey(e: KeyboardEvent) {
  const mod = e.ctrlKey || e.metaKey
  const key = e.key
  const done = () => e.preventDefault()
  if (mod && key.toLowerCase() === 'z') return done(), e.shiftKey ? redo() : undo()
  if (mod && key.toLowerCase() === 'y') return done(), redo()
  const list = items.value
  if (!selected.value) {
    if (['ArrowDown', 'ArrowUp', 'Home'].includes(key) && list.length) {
      done()
      select(list[0]!.path)
    }
    return
  }
  const at = list.findIndex((i) => i.path === selected.value)
  if (e.altKey && key.startsWith('Arrow')) {
    done()
    move(({ ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'out', ArrowRight: 'in' } as const)[key as 'ArrowUp'])
    return
  }
  if (e.shiftKey && key.startsWith('Arrow')) {
    done()
    const cur = info.value?.size
    const w = cur?.width ?? box.value?.w ?? 0
    const h = cur?.height ?? box.value?.h ?? 0
    const by = 8
    if (key === 'ArrowRight' || key === 'ArrowLeft') resize({ width: w + (key === 'ArrowRight' ? by : -by) })
    else resize({ height: h + (key === 'ArrowDown' ? by : -by) })
    return
  }
  if (mod && key.toLowerCase() === 'd') return done(), copy()
  switch (key) {
    case 'ArrowDown':
      done()
      if (at < list.length - 1) select(list[at + 1]!.path)
      break
    case 'ArrowUp':
      done()
      if (at > 0) select(list[at - 1]!.path)
      break
    case 'ArrowLeft': {
      done()
      const parent = selected.value.includes('.') ? selected.value.slice(0, selected.value.lastIndexOf('.')) : null
      if (parent) select(parent)
      break
    }
    case 'ArrowRight': {
      done()
      const child = list[at + 1]
      if (child && child.path.startsWith(`${selected.value}.`)) select(child.path)
      break
    }
    case 'Home':
      done()
      if (list.length) select(list[0]!.path)
      break
    case 'End':
      done()
      if (list.length) select(list[list.length - 1]!.path)
      break
    case 'Delete':
    case 'Backspace':
      done()
      remove()
      break
    case 'Enter':
      done()
      textField.value?.focus()
      break
    case 'Escape':
      done()
      select(null, false)
      break
  }
}

// ---- leaving

const confirmOpen = ref(false)
function cancel() {
  if (dirty.value) confirmOpen.value = true
  else emit('cancel')
}
function save() {
  if (!work.value) return
  if (fieldTimer) {
    clearTimeout(fieldTimer)
    fieldTimer = null
    page.value = serialize(work.value)
  }
  emit('save', pageHtml(serialize(work.value)))
}
const beforeUnload = (e: BeforeUnloadEvent) => {
  if (dirty.value) e.preventDefault()
}
onMounted(() => window.addEventListener('beforeunload', beforeUnload))
onBeforeUnmount(() => {
  window.removeEventListener('beforeunload', beforeUnload)
  if (fieldTimer) clearTimeout(fieldTimer)
})
defineExpose({ add, move, remove, select, undo, redo, save })
</script>

<template>
  <section class="ws-ed" :aria-label="t('workspace.handEdit.title')" data-testid="ws-hand-editor">
    <div class="ws-ed__bar" role="toolbar" :aria-label="t('workspace.handEdit.title')">
      <v-icon icon="mdi-cursor-default-click-outline" size="18" color="primary" aria-hidden="true" />
      <span class="text-subtitle-2">{{ t('workspace.handEdit.title') }}</span>
      <v-chip v-if="dirty" size="x-small" color="primary" variant="tonal" data-testid="ws-hand-dirty">{{ t('workspace.handEdit.unsaved') }}</v-chip>
      <v-spacer />
      <v-btn icon="mdi-undo" size="small" variant="text" :disabled="!canUndo || busy" :aria-label="t('workspace.handEdit.undo')" :title="t('workspace.handEdit.undo')" data-testid="ws-hand-undo" @click="undo" />
      <v-btn icon="mdi-redo" size="small" variant="text" :disabled="!canRedo || busy" :aria-label="t('workspace.handEdit.redo')" :title="t('workspace.handEdit.redo')" data-testid="ws-hand-redo" @click="redo" />
      <v-btn size="small" variant="text" :disabled="busy" data-testid="ws-hand-cancel" @click="cancel">{{ t('common.cancel') }}</v-btn>
      <v-btn size="small" color="primary" variant="flat" prepend-icon="mdi-content-save-outline" :loading="busy" :disabled="!dirty || !work || stale" data-testid="ws-hand-save" @click="save">{{ t('workspace.handEdit.save') }}</v-btn>
    </div>

    <div class="ws-ed__palette" role="toolbar" :aria-label="t('workspace.handEdit.palette.title')" data-testid="ws-hand-palette">
      <span class="ws-ed__palette-label text-caption">{{ t('workspace.handEdit.palette.title') }}</span>
      <button
        v-for="k in PALETTE"
        :key="k"
        type="button"
        class="ws-ed__block"
        :disabled="!work || busy"
        :title="t('workspace.handEdit.palette.hint')"
        :data-testid="`ws-hand-add-${k}`"
        @pointerdown="onPaletteDown($event, k)"
        @click="onPaletteClick(k)"
      >
        <v-icon :icon="ICONS[k]" size="16" aria-hidden="true" />{{ t(`workspace.handEdit.palette.${k}`) }}
      </button>
    </div>

    <v-alert v-if="stale" type="warning" variant="tonal" density="compact" class="mb-2" data-testid="ws-hand-stale">{{ t('workspace.handEdit.stale') }}</v-alert>
    <v-alert v-if="error" type="warning" variant="tonal" density="compact" class="mb-2" data-testid="ws-hand-error">{{ error }}</v-alert>
    <v-alert v-if="tooBig" type="warning" variant="tonal" density="compact" class="mb-2" data-testid="ws-hand-too-big">{{ t('workspace.handEdit.tooBig') }}</v-alert>
    <v-alert v-if="broken" type="warning" variant="tonal" density="compact" class="mb-2">{{ t('workspace.screens.loadFailed') }}</v-alert>

    <div class="ws-ed__grid">
      <div class="ws-ed__canvas">
        <WorkspaceMockFrame :doc="doc" :device="device" :state="state" :pins="[]" :pin-mode="false" :title="title" editing :page="page" @layout="(els: LayoutEl[]) => (layout = els)">
          <template #overlay="{ scale }">
            <div
              ref="overlay"
              class="ws-ed__overlay"
              :class="{ 'ws-ed__overlay--drag': drag?.started }"
              :style="{ '--s': String(scale) }"
              tabindex="0"
              role="application"
              :aria-label="t('workspace.handEdit.canvas')"
              aria-describedby="ws-ed-keys"
              data-testid="ws-hand-canvas"
              @pointerdown="onDown"
              @pointermove="onMove"
              @pointerup="onUp"
              @pointercancel="drag = null"
              @pointerleave="hover = null"
              @dblclick="textField?.focus()"
              @keydown="onKey"
            >
              <div v-if="hoverBox && !drag" class="ws-ed__hover" :style="{ left: `${hoverBox.x}px`, top: `${hoverBox.y}px`, width: `${hoverBox.w}px`, height: `${hoverBox.h}px` }" />
              <div v-if="box && !(drag?.mode === 'resize' && drag.started)" class="ws-ed__sel" :style="{ left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`, height: `${box.h}px` }" data-testid="ws-hand-selection">
                <span class="ws-ed__tag" :title="t('workspace.handEdit.dragHint')" @pointerdown.stop="onGrip">{{ tagName(box.t) }}</span>
                <span class="ws-ed__handle ws-ed__handle--e" @pointerdown.stop="onHandle($event, 'e')" />
                <span class="ws-ed__handle ws-ed__handle--s" @pointerdown.stop="onHandle($event, 's')" />
                <span class="ws-ed__handle ws-ed__handle--se" @pointerdown.stop="onHandle($event, 'se')" />
              </div>
              <div v-if="ghost" class="ws-ed__ghost" :class="`ws-ed__ghost--${ghost.kind}`" :style="{ left: `${ghost.x}px`, top: `${ghost.y}px`, width: `${ghost.w}px`, height: `${ghost.h}px` }" />
            </div>
          </template>
        </WorkspaceMockFrame>
        <p id="ws-ed-keys" class="ws-ed__keys text-caption">{{ t('workspace.handEdit.keys') }}</p>
      </div>

      <aside class="ws-ed__side" :aria-label="t('workspace.handEdit.panel')">
        <div v-if="info && selected" class="ws-ed__props field-stack" data-testid="ws-hand-props">
          <div class="ws-ed__props-head">
            <span class="ws-ed__props-tag">{{ tagName(info.tag) }}</span>
            <v-spacer />
            <v-btn icon="mdi-content-copy" size="x-small" variant="text" :aria-label="t('workspace.handEdit.duplicate')" :title="t('workspace.handEdit.duplicate')" :disabled="busy" @click="copy" />
            <v-btn icon="mdi-delete-outline" size="x-small" variant="text" color="error" :aria-label="t('workspace.handEdit.remove')" :title="t('workspace.handEdit.remove')" :disabled="busy" data-testid="ws-hand-remove" @click="remove" />
          </div>
          <v-textarea
            v-if="info.text !== null"
            ref="textField"
            :model-value="info.text"
            :label="t('workspace.handEdit.text')"
            rows="2"
            auto-grow
            density="compact"
            maxlength="2000"
            hide-details
            data-testid="ws-hand-text"
            @focus="beginField"
            @update:model-value="(v: string) => typeField('text', v)"
          />
          <v-text-field v-if="info.placeholder !== null" :model-value="info.placeholder" :label="t('workspace.handEdit.placeholder')" density="compact" maxlength="200" hide-details class="mt-2" @focus="beginField" @update:model-value="(v: string) => typeField('placeholder', v)" />
          <v-text-field v-if="info.alt !== null" :model-value="info.alt" :label="t('workspace.handEdit.alt')" density="compact" maxlength="200" hide-details class="mt-2" @focus="beginField" @update:model-value="(v: string) => typeField('alt', v)" />
          <p v-if="info.text === null && info.placeholder === null && info.alt === null" class="text-caption text-medium-emphasis mb-0">{{ t('workspace.handEdit.noText') }}</p>

          <div class="ws-ed__row mt-3">
            <v-text-field :model-value="info.size.width ?? ''" :label="t('workspace.handEdit.width')" :placeholder="box ? String(Math.round(box.w)) : ''" type="number" min="8" max="4000" suffix="px" density="compact" hide-details persistent-placeholder data-testid="ws-hand-width" @change="(e: Event) => sizeField('width', (e.target as HTMLInputElement).value)" />
            <v-text-field :model-value="info.size.height ?? ''" :label="t('workspace.handEdit.height')" :placeholder="box ? String(Math.round(box.h)) : ''" type="number" min="8" max="4000" suffix="px" density="compact" hide-details persistent-placeholder @change="(e: Event) => sizeField('height', (e.target as HTMLInputElement).value)" />
          </div>
          <v-btn v-if="info.size.width !== null || info.size.height !== null" size="x-small" variant="text" class="mt-1" @click="resize({ width: null, height: null })">{{ t('workspace.handEdit.autoSize') }}</v-btn>

          <div class="ws-ed__moves mt-3" role="group" :aria-label="t('workspace.handEdit.move')">
            <span class="text-caption text-medium-emphasis">{{ t('workspace.handEdit.move') }}</span>
            <v-btn icon="mdi-arrow-up" size="x-small" variant="tonal" :disabled="info.first || busy" :aria-label="t('workspace.handEdit.moveUp')" :title="t('workspace.handEdit.moveUp')" data-testid="ws-hand-up" @click="move('up')" />
            <v-btn icon="mdi-arrow-down" size="x-small" variant="tonal" :disabled="info.last || busy" :aria-label="t('workspace.handEdit.moveDown')" :title="t('workspace.handEdit.moveDown')" data-testid="ws-hand-down" @click="move('down')" />
            <v-btn icon="mdi-arrow-collapse-left" size="x-small" variant="tonal" :disabled="info.top || busy" :aria-label="t('workspace.handEdit.moveOut')" :title="t('workspace.handEdit.moveOut')" @click="move('out')" />
            <v-btn icon="mdi-arrow-collapse-right" size="x-small" variant="tonal" :disabled="!info.intoPrev || busy" :aria-label="t('workspace.handEdit.moveIn')" :title="t('workspace.handEdit.moveIn')" @click="move('in')" />
          </div>

          <v-select
            class="mt-3"
            :model-value="info.goto || null"
            :items="screens.map((s) => ({ value: s.id, title: `${s.id} ${s.title}` }))"
            :label="t('workspace.handEdit.goto')"
            density="compact"
            clearable
            hide-details
            @update:model-value="(v: string | null) => setGoto(v)"
          />
          <div v-if="states.length" class="mt-3">
            <div class="text-caption text-medium-emphasis mb-1">{{ t('workspace.handEdit.shownIn') }}</div>
            <v-chip-group :model-value="info.states" multiple column @update:model-value="(v: string[]) => setStates(v)">
              <v-chip v-for="s in states" :key="s.id" :value="s.id" size="small" filter variant="outlined">{{ s.label }}</v-chip>
            </v-chip-group>
            <div class="text-caption text-medium-emphasis">{{ info.states.length ? '' : t('workspace.handEdit.allStates') }}</div>
          </div>
        </div>
        <p v-else class="text-body-2 text-medium-emphasis ws-ed__empty">{{ t('workspace.handEdit.pick') }}</p>

        <h3 id="ws-ed-outline" class="text-caption text-medium-emphasis mt-3 mb-1">{{ t('workspace.handEdit.elements') }}</h3>
        <ul
          class="ws-ed__outline"
          role="listbox"
          tabindex="0"
          aria-labelledby="ws-ed-outline"
          aria-describedby="ws-ed-keys"
          :aria-activedescendant="selected ? optionId(selected) : undefined"
          data-testid="ws-hand-outline"
          @keydown="onKey"
        >
          <li
            v-for="i in items"
            :id="optionId(i.path)"
            :key="i.path"
            role="option"
            :aria-selected="i.path === selected"
            class="ws-ed__item"
            :class="{ 'ws-ed__item--on': i.path === selected, 'ws-ed__item--hidden': !shown.has(i.path) }"
            :style="{ paddingLeft: `${8 + Math.min(i.depth, 8) * 12}px` }"
            @click="select(i.path)"
          >
            <span class="ws-ed__item-tag">{{ tagName(i.tag) }}</span><span class="ws-ed__item-label">{{ i.label }}</span>
          </li>
        </ul>
      </aside>
    </div>
    <div class="ws-ed__live" aria-live="polite">{{ announce }}</div>

    <AppDialog v-model="confirmOpen" :title="t('workspace.handEdit.discardTitle')" size="form" data-testid="ws-hand-discard">
      <p class="text-body-2">{{ t('workspace.handEdit.discardText') }}</p>
      <template #actions>
        <v-btn variant="text" @click="confirmOpen = false">{{ t('workspace.handEdit.keep') }}</v-btn>
        <v-btn color="error" variant="flat" data-testid="ws-hand-discard-yes" @click="((confirmOpen = false), emit('cancel'))">{{ t('workspace.handEdit.discard') }}</v-btn>
      </template>
    </AppDialog>
  </section>
</template>

<style scoped>
.ws-ed { display: grid; gap: 8px; }
.ws-ed__bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 6px 8px; border: 1px solid rgb(var(--v-theme-primary), 0.25); border-radius: 8px; background: rgb(var(--v-theme-primary), 0.04); }
.ws-ed__palette { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
.ws-ed__palette-label { color: rgb(var(--v-theme-on-surface), 0.72); margin-right: 2px; }
.ws-ed__block { display: inline-flex; align-items: center; gap: 4px; padding: 4px 10px; font-size: 13px; color: #0B2545; background: #fff; border: 1px solid rgb(var(--v-theme-on-surface), 0.16); border-radius: 6px; cursor: grab; touch-action: none; user-select: none; }
.ws-ed__block:hover:not(:disabled) { border-color: #1F5FBF; color: #1F5FBF; background: rgba(31, 95, 191, 0.05); }
.ws-ed__block:focus-visible { outline: 2px solid #1F5FBF; outline-offset: 1px; }
.ws-ed__block:disabled { opacity: 0.5; cursor: default; }
.ws-ed__grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; align-items: start; }
.ws-ed__canvas { min-width: 0; }
.ws-ed__overlay { position: absolute; inset: 0; cursor: default; touch-action: none; outline: none; }
.ws-ed__overlay:focus-visible { box-shadow: inset 0 0 0 calc(3px / var(--s, 1)) rgba(31, 95, 191, 0.45); }
.ws-ed__overlay--drag { cursor: grabbing; }
.ws-ed__hover { position: absolute; pointer-events: none; outline: calc(1px / var(--s, 1)) dashed rgba(31, 95, 191, 0.7); }
.ws-ed__sel { position: absolute; outline: calc(2px / var(--s, 1)) solid #1F5FBF; background: rgba(31, 95, 191, 0.05); cursor: grab; }
.ws-ed__tag { position: absolute; left: 0; bottom: 100%; transform-origin: 0 100%; transform: scale(calc(1 / var(--s, 1))); background: #1F5FBF; color: #fff; font-size: 11px; line-height: 16px; padding: 0 6px; border-radius: 3px 3px 0 0; white-space: nowrap; cursor: grab; }
.ws-ed__handle { position: absolute; width: calc(10px / var(--s, 1)); height: calc(10px / var(--s, 1)); background: #fff; border: calc(2px / var(--s, 1)) solid #1F5FBF; border-radius: 2px; }
.ws-ed__handle--e { right: calc(-6px / var(--s, 1)); top: 50%; margin-top: calc(-5px / var(--s, 1)); cursor: ew-resize; }
.ws-ed__handle--s { bottom: calc(-6px / var(--s, 1)); left: 50%; margin-left: calc(-5px / var(--s, 1)); cursor: ns-resize; }
.ws-ed__handle--se { right: calc(-6px / var(--s, 1)); bottom: calc(-6px / var(--s, 1)); cursor: nwse-resize; }
.ws-ed__ghost { position: absolute; pointer-events: none; }
.ws-ed__ghost--line { border-top: calc(3px / var(--s, 1)) solid #0B2545; margin-top: calc(-1.5px / var(--s, 1)); }
.ws-ed__ghost--col { border-left: calc(3px / var(--s, 1)) solid #0B2545; margin-left: calc(-1.5px / var(--s, 1)); }
.ws-ed__ghost--inside { outline: calc(2px / var(--s, 1)) dashed #0B2545; background: rgba(11, 37, 69, 0.06); }
.ws-ed__ghost--size { outline: calc(2px / var(--s, 1)) dashed #1F5FBF; background: rgba(31, 95, 191, 0.06); }
.ws-ed__keys { color: rgb(var(--v-theme-on-surface), 0.72); margin: 6px 0 0; }
.ws-ed__side { display: grid; align-content: start; min-width: 0; }
.ws-ed__props { padding: 10px; border: 1px solid rgb(var(--v-theme-on-surface), 0.12); border-radius: 8px; background: rgb(var(--v-theme-surface)); }
.ws-ed__props-head { display: flex; align-items: center; gap: 2px; margin-bottom: 8px; }
.ws-ed__props-tag { font-size: 12px; font-weight: 600; color: #0B2545; background: rgba(31, 95, 191, 0.1); padding: 1px 8px; border-radius: 999px; }
.ws-ed__row { display: grid; grid-template-columns: 1fr 1fr; gap: var(--field-gap) 8px; }
.ws-ed__moves { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
.ws-ed__moves > span { margin-right: 4px; }
.ws-ed__empty { padding: 10px; border: 1px dashed rgb(var(--v-theme-on-surface), 0.18); border-radius: 8px; margin: 0; }
.ws-ed__outline { position: relative; list-style: none; margin: 0; padding: 4px 0; max-height: 360px; overflow: auto; border: 1px solid rgb(var(--v-theme-on-surface), 0.12); border-radius: 8px; outline: none; }
.ws-ed__outline:focus-visible { box-shadow: 0 0 0 2px rgba(31, 95, 191, 0.45); }
.ws-ed__item { display: flex; gap: 6px; align-items: baseline; padding: 2px 8px; font-size: 12px; cursor: pointer; white-space: nowrap; overflow: hidden; }
.ws-ed__item:hover { background: rgb(var(--v-theme-on-surface), 0.04); }
.ws-ed__item--on { background: rgba(31, 95, 191, 0.12); color: #0B2545; }
.ws-ed__item--hidden { opacity: 0.5; }
.ws-ed__item-tag { flex: none; color: #1F5FBF; font-weight: 500; }
.ws-ed__item-label { overflow: hidden; text-overflow: ellipsis; color: rgb(var(--v-theme-on-surface), 0.72); }
.ws-ed__live { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
@container (min-width: 900px) {
  .ws-ed__grid { grid-template-columns: minmax(0, 1fr) 280px; }
}
</style>
