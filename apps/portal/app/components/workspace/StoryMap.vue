<script setup lang="ts">
import { computed, useI18n } from '#imports'
import { shown, type WorkspaceModel, type WsChange, type WsStory } from '@yoda/shared'
import { useDisplay } from 'vuetify'
import { changeClass, storyMap } from '~/utils/workspace'
import WorkspaceChangeMark from './ChangeMark.vue'

/**
 * The story map (§8.2): the users' activities and their steps across, release slices down, a card per story. New and
 * changed stories of the version looked at are marked. A card opens the story in the editor.
 */
const props = defineProps<{ model: WorkspaceModel; changes: Map<string, WsChange> | null; canEdit: boolean }>()
const emit = defineEmits<{ open: [id: string]; add: [kind: 'story' | 'activity' | 'slice'] }>()
const { t } = useI18n()
const map = computed(() => storyMap(props.model))
const openQs = (s: WsStory) => props.model.questions.filter((q) => q.blocks.includes(s.id) && !shown(q.answer).trim()).map((q) => q.id)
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
</script>

<template>
  <section class="ws-card" data-testid="ws-story-map">
    <header class="ws-card__head">
      <h2 class="text-subtitle-2">{{ t('workspace.map.title') }}</h2>
      <div class="ws-legend text-caption">
        <span><i class="ws-dot ws-dot--new" />{{ t('workspace.legend.new') }}</span>
        <span><i class="ws-dot ws-dot--changed" />{{ t('workspace.legend.changed') }}</span>
      </div>
      <template v-if="canEdit">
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
      <p v-if="!map.columns.length" class="text-body-2 text-medium-emphasis mb-3" data-testid="ws-map-empty">{{ t('workspace.map.noActivities') }}</p>
      <div v-else class="ws-map" :style="{ gridTemplateColumns: cols }">
        <div />
        <button v-for="a in activityHeads" :key="a.id" type="button" class="ws-map__activity" :class="changeClass(changes, a.id)" :style="{ gridColumn: `span ${a.span}` }" @click="emit('open', a.id)">
          <span class="ws-map__activity-title">{{ a.title }}</span>
          <WorkspaceChangeMark :change="change(a.id)" on-dark />
        </button>
        <div />
        <div v-for="(c, i) in map.columns" :key="`${c.activity}-${c.step ?? i}`" class="ws-map__step">{{ c.stepTitle ?? '' }}</div>
        <template v-for="row in map.rows" :key="row.slice ?? 'none'">
          <div class="ws-map__slice">
            <button v-if="row.slice" type="button" class="ws-map__slice-btn text-body-2" @click="emit('open', row.slice)">{{ row.title }}</button>
            <span v-else class="text-body-2 text-medium-emphasis">{{ model.slices.length ? t('workspace.map.noSlice') : t('workspace.map.allStories') }}</span>
            <div class="text-caption text-medium-emphasis">{{ t('workspace.map.storyCount', { n: row.stories.reduce((a, x) => a + x.length, 0) }) }}</div>
          </div>
          <div v-for="(cell, ci) in row.stories" :key="ci" class="ws-map__cell">
            <button v-for="s in cell" :key="s.id" type="button" class="ws-story" :class="changeClass(changes, s.id)" data-testid="ws-story" @click="emit('open', s.id)">
              <span class="ws-story__top"><span class="ws-story__id">{{ s.id }}</span><WorkspaceChangeMark :change="change(s.id)" /></span>
              <span class="ws-story__title">{{ shown(s.title) || shown(s.want) }}</span>
              <span v-if="openQs(s).length" class="ws-story__q">{{ t('workspace.map.hasQuestion', { ids: openQs(s).join(', ') }) }}</span>
            </button>
          </div>
        </template>
      </div>
      <div v-if="map.unplaced.length" class="ws-unplaced" data-testid="ws-unplaced">
        <h3 class="text-body-2 font-weight-medium mb-2">{{ t('workspace.map.unplaced', { n: map.unplaced.length }) }}</h3>
        <div class="ws-unplaced__list">
          <button v-for="s in map.unplaced" :key="s.id" type="button" class="ws-story" :class="changeClass(changes, s.id)" data-testid="ws-story" @click="emit('open', s.id)">
            <span class="ws-story__top"><span class="ws-story__id">{{ s.id }}</span><WorkspaceChangeMark :change="change(s.id)" /></span>
            <span class="ws-story__title">{{ shown(s.title) || shown(s.want) }}</span>
          </button>
        </div>
      </div>
      <p v-if="!model.stories.length" class="text-body-2 text-medium-emphasis">{{ t('workspace.map.noStories') }}</p>
    </div>
  </section>
</template>

<style scoped>
/* Colours (1.94.1): activities navy with white text, steps soft blue with dark-blue text, stories white with gray
   borders and dark text. New / changed only add the quiet accent and the worded mark (main.css, ChangeMark.vue). */
.ws-map { display: grid; gap: 8px; overflow-x: auto; padding-bottom: 4px; }
.ws-map__activity { display: flex; align-items: flex-start; gap: 8px; background: rgb(var(--v-theme-secondary)); color: #fff; border-radius: 6px; padding: 8px 10px; font-size: 14px; font-weight: 500; text-align: left; border: 0; cursor: pointer; }
.ws-map__activity-title { flex: 1; min-width: 0; }
.ws-map__activity:hover { background: rgb(var(--v-theme-nav-hover)); }
.ws-map__activity:focus-visible { outline-offset: 2px; }
.ws-map__step { background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-on-primary-soft)); border-radius: 6px; padding: 6px 10px; font-size: 13px; min-height: 30px; }
.ws-map__slice { border-top: 2px dashed rgb(var(--v-theme-on-surface), 0.12); padding-top: 8px; }
.ws-map__slice-btn { background: none; border: 0; padding: 0; cursor: pointer; text-align: left; font-weight: 500; color: rgb(var(--v-theme-on-surface)); }
.ws-map__cell { border-top: 2px dashed rgb(var(--v-theme-on-surface), 0.12); padding-top: 8px; display: flex; flex-direction: column; gap: 8px; min-height: 48px; }
.ws-story { text-align: left; background: rgb(var(--v-theme-surface)); color: rgb(var(--v-theme-on-surface)); border: 1px solid rgb(var(--v-theme-on-surface), 0.14); border-radius: 6px; padding: 6px 10px; display: flex; flex-direction: column; gap: 2px; cursor: pointer; font-size: 13px; }
.ws-story:hover, .ws-story:focus-visible { border-color: rgb(var(--v-theme-primary)); }
/* A marked story: its left border carries the accent (the inset one would sit inside the gray border). */
.ws-story.ws-new, .ws-story.ws-changed { box-shadow: none; border-left: 3px solid var(--ws-mark); padding-left: 8px; }
.ws-story__top { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.ws-story__id { font-family: ui-monospace, monospace; font-size: 11px; color: rgb(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.ws-story__q { font-size: 12px; color: rgb(var(--v-theme-warning)); }
.ws-unplaced { margin-top: 16px; padding-top: 12px; border-top: 1px solid rgb(var(--v-theme-on-surface), 0.08); }
.ws-unplaced__list { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 8px; }
</style>
