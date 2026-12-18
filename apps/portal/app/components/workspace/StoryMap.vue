<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, useI18n } from '#imports'
import { shown, type WorkspaceModel, type WsChange, type WsOp, type WsStory } from '@yoda/shared'
import { useDisplay } from 'vuetify'
import { changeClass, storyMap } from '~/utils/workspace'
import WorkspaceChangeMark from './ChangeMark.vue'
import WorkspaceOthersOn from './OthersOn.vue'
import { cellAt, focusMoved, listKeyOp, listMoveOp, movedId, nextInCell, nextOf, preview, stepKeyOp, stepMoveOp, storyKeyOp, storyMoveOp, undoOp, type Cell, type Dir, type MoveKind } from '~/utils/storyMapMove'

/**
 * The story map (§8.2): the users' activities and their steps across, release slices down, a card per story. New and
 * changed stories of the version looked at are marked. A card opens the story in the editor.
 *
 * 1.95.0: editors arrange the map by hand. A story is dragged to another step or release row, or up and down its cell;
 * a step along its activity or into another one; an activity or a release row along the others. With the keyboard,
 * Alt+arrow keys move the focused card or header the same way. Each move is one `move` operation sent like any edit
 * (a version in the history, marked changed, core's lock and "changed since" checks); the map shows it at once and
 * puts it back when core refuses. The last move can be undone (the button, or Ctrl/⌘+Z on the map).
 */
const props = defineProps<{ model: WorkspaceModel; changes: Map<string, WsChange> | null; canEdit: boolean; busy?: boolean; error?: string }>()
const emit = defineEmits<{ open: [id: string]; add: [kind: 'story' | 'activity' | 'slice']; edit: [ops: WsOp[], done: (ok: boolean) => void] }>()
const { t } = useI18n()

/** The model shown: a move in flight is shown before core answers. */
const pending = shallowRef<WorkspaceModel | null>(null)
const shownModel = computed(() => pending.value ?? props.model)
const map = computed(() => storyMap(shownModel.value))
const openQs = (s: WsStory) => shownModel.value.questions.filter((q) => q.blocks.includes(s.id) && !shown(q.answer).trim()).map((q) => q.id)
const { xs } = useDisplay()
const change = (id: string) => props.changes?.get(id)
const cols = computed(() => `${xs.value ? 96 : 140}px repeat(${Math.max(1, map.value.columns.length)}, minmax(${xs.value ? 140 : 150}px, 1fr))`)
/** Activity header cells: one per activity, spanning its steps. */
const activityHeads = computed(() => {
  const out: { id: string; title: string; span: number }[] = []
  for (const c of map.value.columns) {
    const last = out.at(-1)
    if (last && last.id === c.activity) last.span++
    else out.push({ id: c.activity, title: c.activityTitle, span: 1 })
  }
  return out
})
const stepTitle = (id: string) => shownModel.value.activities.flatMap((a) => a.steps).find((s) => s.id === id)
const titleOf = (id: string): string => {
  const step = stepTitle(id)
  if (step) return shown(step.title)
  const el = [...shownModel.value.stories, ...shownModel.value.activities, ...shownModel.value.slices].find((x) => x.id === id)
  return el ? shown(el.title) || shown((el as WsStory).want) : id
}

// ---------------------------------------------------------------------------------------------------------------
// Moving

const movable = computed(() => props.canEdit && !props.busy && !pending.value)
const failed = ref(false)
/** What a screen reader hears after a move. */
const live = ref('')
/** The last move, undoable while the map still shows its result. */
const last = shallowRef<{ model: WorkspaceModel; undo: WsOp; label: string } | null>(null)
const canUndo = computed(() => !!last.value && last.value.model === props.model && movable.value)

/** Sends one move; `focus` is the card or header to keep the focus on (the keyboard's moves). */
function perform(op: Extract<WsOp, { op: 'move' }> | null, focus = false, isUndo = false) {
  if (!op || !movable.value) return
  const before = props.model
  const after = preview(before, op)
  if (!after) return
  const id = movedId(before, after, op)
  const label = t('workspace.map.moved', { title: titleOf(op.id) })
  const undo = undoOp(before, after, op)
  pending.value = after
  failed.value = false
  if (focus) void nextTick(() => focusMoved(id))
  emit('edit', [op], (ok) => {
    pending.value = null
    if (!ok) {
      failed.value = true
      live.value = t('workspace.map.moveFailed')
      return
    }
    live.value = isUndo ? t('workspace.map.undone') : label
    // The new model arrives with the answer; the undo holds while the map shows it.
    void nextTick(() => {
      last.value = !isUndo && undo ? { model: props.model, undo, label } : null
      if (focus) focusMoved(id)
    })
  })
}
function undo() {
  if (!canUndo.value || !last.value) return
  perform(last.value.undo as Extract<WsOp, { op: 'move' }>, false, true)
}

/** Alt+arrow on a focused card or header: the keyboard's drag. */
function onKey(e: KeyboardEvent, kind: MoveKind, id: string) {
  const dir = ({ ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' } as Record<string, Dir>)[e.key]
  if (dir && e.altKey && !e.ctrlKey && !e.metaKey) {
    e.preventDefault()
    if (!movable.value) return
    const m = props.model
    const op =
      kind === 'story'
        ? storyKeyOp(m, id, dir)
        : kind === 'step'
          ? stepKeyOp(m, id, dir)
          : kind === 'activity'
            ? dir === 'left' || dir === 'right'
              ? listKeyOp(m.activities.map((a) => a.id), id, dir)
              : null
            : dir === 'up' || dir === 'down'
              ? listKeyOp(m.slices.map((s) => s.id), id, dir)
              : null
    if (op) perform(op, true)
    else live.value = t('workspace.map.cannotMove')
    return
  }
  if ((e.key === 'Enter' || e.key === ' ') && kind !== 'step') {
    e.preventDefault()
    emit('open', id)
  }
}
function onMapKey(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && e.key.toLowerCase() === 'z' && canUndo.value) {
    e.preventDefault()
    undo()
  }
}

// Drag and drop (the browser's own: no library). Only an editor at the newest version drags.
const drag = ref<{ kind: MoveKind; id: string } | null>(null)
/** The drop place under the pointer: a target and the side the dragged thing goes. */
const over = ref<{ key: string; side: 'before' | 'after' | 'in' } | null>(null)

function start(e: DragEvent, kind: MoveKind, id: string) {
  if (!movable.value) return void e.preventDefault()
  drag.value = { kind, id }
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', id)
  }
}
function end() {
  drag.value = null
  over.value = null
}
/** The half of the target the pointer is on (left / right across, top / bottom down). */
function side(e: DragEvent, across: boolean): 'before' | 'after' {
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect()
  return across ? (e.clientX < r.left + r.width / 2 ? 'before' : 'after') : e.clientY < r.top + r.height / 2 ? 'before' : 'after'
}
function hover(e: DragEvent, accepts: MoveKind[], key: string, how: 'across' | 'down' | 'in') {
  if (!drag.value || !accepts.includes(drag.value.kind)) return
  e.preventDefault()
  e.stopPropagation()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
  over.value = { key, side: how === 'in' ? 'in' : side(e, how === 'across') }
}
const marks = (key: string) => (over.value?.key === key ? `ws-drop--${over.value.side}` : null)
const dragging = (kind: MoveKind, id: string) => drag.value?.kind === kind && drag.value.id === id

function drop(e: DragEvent, target: { kind: 'story'; id: string } | { kind: 'cell'; cell: Cell } | { kind: 'step' | 'activity' | 'slice'; id: string }) {
  e.preventDefault()
  e.stopPropagation()
  const d = drag.value
  const where = over.value?.side ?? 'in'
  end()
  if (!d) return
  const m = props.model
  if (d.kind === 'story') {
    if (target.kind === 'cell') return perform(storyMoveOp(m, d.id, target.cell))
    if (target.kind !== 'story' || target.id === d.id) return
    const cell = cellOfStory(target.id)
    if (!cell) return
    return perform(storyMoveOp(m, d.id, cell, where === 'before' ? target.id : nextInCell(m, target.id, d.id)))
  }
  if (d.kind === 'step') {
    if (target.kind === 'activity') return perform(stepMoveOp(d.id, target.id, null))
    if (target.kind !== 'step' || target.id === d.id) return
    const a = m.activities.find((x) => x.steps.some((s) => s.id === target.id))
    if (!a) return
    return perform(stepMoveOp(d.id, a.id, where === 'before' ? target.id : nextOf(a.steps.map((s) => s.id), target.id, d.id)))
  }
  if ((d.kind === 'activity' && target.kind === 'activity') || (d.kind === 'slice' && target.kind === 'slice')) {
    if (target.id === d.id) return
    const ids = (d.kind === 'activity' ? m.activities : m.slices).map((x) => x.id)
    perform(listMoveOp(d.id, where === 'before' ? target.id : nextOf(ids, target.id, d.id)))
  }
}
/** The cell a story sits in on the map shown. */
function cellOfStory(id: string): Cell | null {
  if (map.value.unplaced.some((s) => s.id === id)) return { activity: null, step: null }
  for (const [r, row] of map.value.rows.entries()) for (const [c, cell] of row.stories.entries()) if (cell.some((s) => s.id === id)) return cellAt(props.model, r, c)
  return null
}
/** An activity with no steps shows one empty step header: a step dropped there joins that activity. */
const columnTarget = (c: { activity: string; step: string | null }) => (c.step ? { kind: 'step' as const, id: c.step } : { kind: 'activity' as const, id: c.activity })
</script>

<template>
  <section class="ws-card" data-testid="ws-story-map" @keydown="onMapKey">
    <header class="ws-card__head">
      <h2 class="text-subtitle-2">{{ t('workspace.map.title') }}</h2>
      <div class="ws-legend text-caption">
        <span><i class="ws-dot ws-dot--new" />{{ t('workspace.legend.new') }}</span>
        <span><i class="ws-dot ws-dot--changed" />{{ t('workspace.legend.changed') }}</span>
      </div>
      <template v-if="canEdit">
        <v-btn v-if="canUndo" size="small" variant="text" prepend-icon="mdi-undo" data-testid="ws-map-undo" :title="last?.label" :aria-keyshortcuts="'Control+Z Meta+Z'" @click="undo">{{ t('workspace.map.undo') }}</v-btn>
        <v-btn size="small" variant="text" color="primary" prepend-icon="mdi-plus" data-testid="ws-add-story" @click="emit('add', 'story')">{{ t('workspace.map.addStory') }}</v-btn>
        <v-menu>
          <template #activator="{ props: p }"><v-btn v-bind="p" size="small" variant="text" icon="mdi-dots-vertical" :aria-label="t('workspace.map.more')" /></template>
          <v-list density="compact">
            <v-list-item prepend-icon="mdi-view-column-outline" :title="t('workspace.map.addActivity')" @click="emit('add', 'activity')" />
            <v-list-item prepend-icon="mdi-view-sequential-outline" :title="t('workspace.map.addSlice')" @click="emit('add', 'slice')" />
          </v-list>
        </v-menu>
      </template>
    </header>
    <div class="ws-card__body">
      <p v-if="canEdit && map.columns.length" id="ws-map-hint" class="ws-map-hint text-caption" data-testid="ws-map-hint"><v-icon icon="mdi-drag" size="14" />{{ t('workspace.map.hint') }}</p>
      <v-alert v-if="failed && error" type="error" variant="tonal" density="compact" class="mb-3" closable data-testid="ws-map-error" @click:close="failed = false">{{ error }}</v-alert>
      <p v-if="!map.columns.length" class="text-body-2 text-medium-emphasis mb-3" data-testid="ws-map-empty">{{ t('workspace.map.noActivities') }}</p>
      <div v-else class="ws-map" :class="[drag ? `ws-map--drag-${drag.kind}` : null, { 'ws-map--saving': !!pending }]" :style="{ gridTemplateColumns: cols }" :aria-busy="!!pending">
        <div />
        <div
          v-for="a in activityHeads"
          :key="a.id"
          role="button"
          :tabindex="0"
          class="ws-map__activity"
          :class="[changeClass(changes, a.id), marks(`a:${a.id}`), { 'is-dragging': dragging('activity', a.id), 'is-movable': canEdit }]"
          :style="{ gridColumn: `span ${a.span}` }"
          :data-move="a.id"
          :draggable="canEdit"
          :aria-describedby="canEdit ? 'ws-map-hint' : undefined"
          :aria-keyshortcuts="canEdit ? 'Alt+ArrowLeft Alt+ArrowRight' : undefined"
          data-testid="ws-map-activity"
          @click="emit('open', a.id)"
          @keydown="onKey($event, 'activity', a.id)"
          @dragstart="start($event, 'activity', a.id)"
          @dragend="end"
          @dragover="hover($event, ['activity', 'step'], `a:${a.id}`, drag?.kind === 'step' ? 'in' : 'across')"
          @dragleave="over = null"
          @drop="drop($event, { kind: 'activity', id: a.id })"
        >
          <v-icon v-if="canEdit" icon="mdi-drag-vertical" size="16" class="ws-grip" />
          <span class="ws-map__activity-title">{{ a.title }}</span>
          <WorkspaceChangeMark :change="change(a.id)" on-dark />
        </div>
        <div />
        <div
          v-for="(c, i) in map.columns"
          :key="`${c.activity}-${c.step ?? i}`"
          class="ws-map__step"
          :class="[c.step ? marks(`s:${c.step}`) : marks(`a:${c.activity}`), { 'is-dragging': !!c.step && dragging('step', c.step), 'is-movable': canEdit && !!c.step }]"
          :role="c.step && canEdit ? 'button' : undefined"
          :tabindex="c.step && canEdit ? 0 : undefined"
          :data-move="c.step ?? undefined"
          :draggable="canEdit && !!c.step"
          :aria-describedby="c.step && canEdit ? 'ws-map-hint' : undefined"
          :aria-keyshortcuts="c.step && canEdit ? 'Alt+ArrowLeft Alt+ArrowRight' : undefined"
          :aria-roledescription="c.step && canEdit ? t('workspace.map.stepRole') : undefined"
          data-testid="ws-map-step"
          @keydown="c.step && onKey($event, 'step', c.step)"
          @dragstart="c.step ? start($event, 'step', c.step) : $event.preventDefault()"
          @dragend="end"
          @dragover="hover($event, ['step'], c.step ? `s:${c.step}` : `a:${c.activity}`, c.step ? 'across' : 'in')"
          @dragleave="over = null"
          @drop="drop($event, columnTarget(c))"
        >
          <v-icon v-if="canEdit && c.step" icon="mdi-drag-vertical" size="14" class="ws-grip" />{{ c.stepTitle ?? '' }}
        </div>
        <template v-for="(row, ri) in map.rows" :key="row.slice ?? 'none'">
          <div
            class="ws-map__slice"
            :class="[row.slice ? marks(`r:${row.slice}`) : null, { 'is-dragging': !!row.slice && dragging('slice', row.slice) }]"
            :draggable="canEdit && !!row.slice"
            @dragstart="row.slice ? start($event, 'slice', row.slice) : $event.preventDefault()"
            @dragend="end"
            @dragover="row.slice && hover($event, ['slice'], `r:${row.slice}`, 'down')"
            @dragleave="over = null"
            @drop="row.slice && drop($event, { kind: 'slice', id: row.slice })"
          >
            <div
              v-if="row.slice"
              role="button"
              :tabindex="0"
              class="ws-map__slice-btn text-body-2"
              :class="{ 'is-movable': canEdit }"
              :data-move="row.slice"
              :aria-describedby="canEdit ? 'ws-map-hint' : undefined"
              :aria-keyshortcuts="canEdit ? 'Alt+ArrowUp Alt+ArrowDown' : undefined"
              data-testid="ws-map-slice"
              @click="emit('open', row.slice)"
              @keydown="onKey($event, 'slice', row.slice)"
            >
              <v-icon v-if="canEdit" icon="mdi-drag-horizontal" size="14" class="ws-grip" />{{ row.title }}
            </div>
            <span v-else class="text-body-2 text-medium-emphasis">{{ shownModel.slices.length ? t('workspace.map.noSlice') : t('workspace.map.allStories') }}</span>
            <div class="text-caption text-medium-emphasis">{{ t('workspace.map.storyCount', { n: row.stories.reduce((a, x) => a + x.length, 0) }) }}</div>
          </div>
          <div
            v-for="(cell, ci) in row.stories"
            :key="ci"
            class="ws-map__cell"
            :class="marks(`c:${ri}:${ci}`)"
            data-testid="ws-map-cell"
            @dragover="hover($event, ['story'], `c:${ri}:${ci}`, 'in')"
            @dragleave="over = null"
            @drop="drop($event, { kind: 'cell', cell: cellAt(props.model, ri, ci) })"
          >
            <div
              v-for="s in cell"
              :key="s.id"
              role="button"
              :tabindex="0"
              class="ws-story"
              :class="[changeClass(changes, s.id), marks(`t:${s.id}`), { 'is-dragging': dragging('story', s.id), 'is-movable': canEdit }]"
              :data-move="s.id"
              :draggable="canEdit"
              :aria-describedby="canEdit ? 'ws-map-hint' : undefined"
              :aria-keyshortcuts="canEdit ? 'Alt+ArrowLeft Alt+ArrowRight Alt+ArrowUp Alt+ArrowDown' : undefined"
              data-testid="ws-story"
              @click="emit('open', s.id)"
              @keydown="onKey($event, 'story', s.id)"
              @dragstart="start($event, 'story', s.id)"
              @dragend="end"
              @dragover="hover($event, ['story'], `t:${s.id}`, 'down')"
              @drop="drop($event, { kind: 'story', id: s.id })"
            >
              <span class="ws-story__top"><span class="ws-story__id">{{ s.id }}<WorkspaceOthersOn :id="s.id" /></span><WorkspaceChangeMark :change="change(s.id)" /></span>
              <span class="ws-story__title">{{ shown(s.title) || shown(s.want) }}</span>
              <span v-if="openQs(s).length" class="ws-story__q">{{ t('workspace.map.hasQuestion', { ids: openQs(s).join(', ') }) }}</span>
            </div>
          </div>
        </template>
      </div>
      <div
        v-if="map.unplaced.length || drag?.kind === 'story'"
        class="ws-unplaced"
        :class="marks('c:unplaced')"
        data-testid="ws-unplaced"
        @dragover="hover($event, ['story'], 'c:unplaced', 'in')"
        @dragleave="over = null"
        @drop="drop($event, { kind: 'cell', cell: { activity: null, step: null } })"
      >
        <h3 class="text-body-2 font-weight-medium mb-2">{{ t('workspace.map.unplaced', { n: map.unplaced.length }) }}</h3>
        <div class="ws-unplaced__list">
          <div
            v-for="s in map.unplaced"
            :key="s.id"
            role="button"
            :tabindex="0"
            class="ws-story"
            :class="[changeClass(changes, s.id), marks(`t:${s.id}`), { 'is-dragging': dragging('story', s.id), 'is-movable': canEdit }]"
            :data-move="s.id"
            :draggable="canEdit"
            :aria-describedby="canEdit ? 'ws-map-hint' : undefined"
            :aria-keyshortcuts="canEdit ? 'Alt+ArrowRight' : undefined"
            data-testid="ws-story"
            @click="emit('open', s.id)"
            @keydown="onKey($event, 'story', s.id)"
            @dragstart="start($event, 'story', s.id)"
            @dragend="end"
            @dragover="hover($event, ['story'], `t:${s.id}`, 'down')"
            @drop="drop($event, { kind: 'story', id: s.id })"
          >
            <span class="ws-story__top"><span class="ws-story__id">{{ s.id }}<WorkspaceOthersOn :id="s.id" /></span><WorkspaceChangeMark :change="change(s.id)" /></span>
            <span class="ws-story__title">{{ shown(s.title) || shown(s.want) }}</span>
          </div>
        </div>
      </div>
      <p v-if="!shownModel.stories.length" class="text-body-2 text-medium-emphasis">{{ t('workspace.map.noStories') }}</p>
      <div class="ws-sr-only" aria-live="polite" data-testid="ws-map-live">{{ live }}</div>
    </div>
  </section>
</template>

<style scoped>
/* Colours (1.94.1): activities navy with white text, steps soft blue with dark-blue text, stories white with gray
   borders and dark text. New / changed only add the quiet accent and the worded mark (main.css, ChangeMark.vue). */
.ws-map { display: grid; gap: 8px; overflow-x: auto; padding-bottom: 4px; }
.ws-map__activity { display: flex; align-items: flex-start; gap: 4px; background: rgb(var(--v-theme-secondary)); color: #fff; border-radius: 6px; padding: 8px 10px; font-size: 14px; font-weight: 500; text-align: left; border: 0; cursor: pointer; }
.ws-map__activity-title { flex: 1; min-width: 0; }
.ws-map__activity:hover { background: rgb(var(--v-theme-nav-hover)); }
.ws-map__activity:focus-visible { outline-offset: 2px; }
.ws-map__step { background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-on-primary-soft)); border-radius: 6px; padding: 6px 10px; font-size: 13px; min-height: 30px; display: flex; align-items: center; gap: 4px; }
.ws-map__slice { border-top: 2px dashed rgb(var(--v-theme-on-surface), 0.12); padding-top: 8px; }
.ws-map__slice-btn { background: none; border: 0; padding: 0; cursor: pointer; text-align: left; font-weight: 500; color: rgb(var(--v-theme-on-surface)); display: flex; align-items: center; gap: 2px; border-radius: 4px; }
.ws-map__cell { border-top: 2px dashed rgb(var(--v-theme-on-surface), 0.12); padding-top: 8px; display: flex; flex-direction: column; gap: 8px; min-height: 48px; border-radius: 0 0 6px 6px; transition: background-color 0.12s; }
.ws-story { text-align: left; background: rgb(var(--v-theme-surface)); color: rgb(var(--v-theme-on-surface)); border: 1px solid rgb(var(--v-theme-on-surface), 0.14); border-radius: 6px; padding: 6px 10px; display: flex; flex-direction: column; gap: 2px; cursor: pointer; font-size: 13px; position: relative; }
.ws-story:hover, .ws-story:focus-visible { border-color: rgb(var(--v-theme-primary)); }
/* A marked story: its left border carries the accent (the inset one would sit inside the gray border). */
.ws-story.ws-new, .ws-story.ws-changed { box-shadow: none; border-left: 3px solid var(--ws-mark); padding-left: 8px; }
.ws-story__top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.ws-story__id { font-family: ui-monospace, monospace; font-size: 11px; color: rgb(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.ws-story__q { font-size: 12px; color: rgb(var(--v-theme-warning)); }
.ws-unplaced { margin-top: 16px; padding-top: 12px; border-top: 1px solid rgb(var(--v-theme-on-surface), 0.08); border-radius: 6px; }
.ws-unplaced__list { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 8px; min-height: 40px; }

/* 1.95.0: arranging by hand. Grips show what moves; while dragging, every place it can go is outlined, the one under the pointer filled, and a bar shows the exact spot. */
.ws-map-hint { display: flex; align-items: center; gap: 4px; margin: -4px 0 8px; color: rgb(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.ws-grip { opacity: 0.55; flex: none; margin-left: -4px; }
.is-movable { cursor: grab; }
.is-movable:active { cursor: grabbing; }
.is-movable:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 2px; }
.is-dragging { opacity: 0.4; }
.ws-map--saving { cursor: progress; }
.ws-map--drag-story .ws-map__cell, .ws-map--drag-story ~ .ws-unplaced { outline: 1px dashed rgb(var(--v-theme-primary), 0.35); outline-offset: -1px; }
.ws-map--drag-step .ws-map__step, .ws-map--drag-step .ws-map__activity, .ws-map--drag-activity .ws-map__activity, .ws-map--drag-slice .ws-map__slice { outline: 1px dashed rgb(var(--v-theme-primary), 0.5); outline-offset: 1px; }
.ws-drop--in { background-color: rgb(var(--v-theme-primary), 0.08); outline: 2px solid rgb(var(--v-theme-primary)) !important; outline-offset: -2px; }
.ws-map__activity.ws-drop--in { outline-color: #fff !important; }
.ws-drop--before, .ws-drop--after { position: relative; }
.ws-drop--before::before, .ws-drop--after::after { content: ''; position: absolute; background: rgb(var(--v-theme-primary)); border-radius: 2px; pointer-events: none; }
/* Down (stories, release rows): a bar above or below. */
.ws-story.ws-drop--before::before, .ws-map__slice.ws-drop--before::before { left: 0; right: 0; top: -6px; height: 3px; }
.ws-story.ws-drop--after::after, .ws-map__slice.ws-drop--after::after { left: 0; right: 0; bottom: -6px; height: 3px; }
/* Across (activities, steps): a bar to the left or right. */
.ws-map__activity.ws-drop--before::before, .ws-map__step.ws-drop--before::before { top: 0; bottom: 0; left: -6px; width: 3px; }
.ws-map__activity.ws-drop--after::after, .ws-map__step.ws-drop--after::after { top: 0; bottom: 0; right: -6px; width: 3px; }
.ws-sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
