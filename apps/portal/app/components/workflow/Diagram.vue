<script setup lang="ts">
import type { WorkflowTemplateDef } from '@yoda/shared'
import { localized } from '~/utils/localized'
import { parallelRows, taskIcon } from '~/utils/workflowEditor'

/**
 * The workflow at a glance (แผนภาพ, §6.3): steps in order, each with its tasks in rows that run side by side
 * (ทำพร้อมกัน). Read-only, generated from the steps; optional steps and tasks are dashed, floor tasks locked.
 * Scrolls sideways inside itself on a phone.
 */
const props = defineProps<{ def: WorkflowTemplateDef; floorKeys: Set<string>; selected?: { step: number; task?: string } | null }>()
const emit = defineEmits<{ select: [{ step: number; task?: string }] }>()
const { t, locale } = useI18n()
const rows = computed(() => props.def.steps.map(s => parallelRows(s)))
</script>

<template>
  <div class="wf-diagram" role="list" :aria-label="t('workflowEditor.diagram')" data-testid="workflow-diagram">
    <template v-for="(s, si) in def.steps" :key="s.key">
      <v-icon v-if="si > 0" icon="mdi-chevron-right" class="wf-diagram__arrow" aria-hidden="true" />
      <div
        class="wf-diagram__step"
        :class="{ 'is-optional': s.optional, 'is-selected': selected?.step === si && !selected?.task }"
        role="listitem"
      >
        <button type="button" class="wf-diagram__name" :data-testid="`diagram-step-${s.key}`" @click="emit('select', { step: si })">
          <span class="wf-diagram__num">{{ si + 1 }}</span>{{ localized(s.name, locale) }}
        </button>
        <div v-for="(row, ri) in rows[si]" :key="ri" class="wf-diagram__row">
          <span v-if="ri > 0" class="wf-diagram__then" aria-hidden="true">↓</span>
          <div class="wf-diagram__tasks">
            <button
              v-for="tk in row"
              :key="tk.key"
              type="button"
              class="wf-diagram__task"
              :class="{ 'is-optional': tk.optional, 'is-selected': selected?.task === tk.key }"
              :title="row.length > 1 ? t('workflowEditor.parallel') : undefined"
              @click="emit('select', { step: si, task: tk.key })"
            >
              <v-icon :icon="taskIcon(tk)" size="14" />
              <span class="wf-diagram__task-title">{{ localized(tk.title, locale) }}</span>
              <v-icon v-if="floorKeys.has(tk.key)" icon="mdi-lock-outline" size="12" :aria-label="t('workflowEditor.locked')" />
            </button>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.wf-diagram { display: flex; align-items: flex-start; gap: 4px; overflow-x: auto; padding: 4px 2px 8px; }
.wf-diagram__arrow { margin-top: 10px; color: rgb(var(--v-theme-on-surface), 0.4); flex: none; }
.wf-diagram__step { flex: 0 0 auto; min-width: 150px; max-width: 220px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; padding: 6px; background: rgb(var(--v-theme-surface)); }
.wf-diagram__step.is-optional, .wf-diagram__task.is-optional { border-style: dashed; }
.wf-diagram__step.is-selected, .wf-diagram__task.is-selected { border-color: rgb(var(--v-theme-primary)); box-shadow: 0 0 0 1px rgb(var(--v-theme-primary)); }
.wf-diagram__name { display: flex; align-items: center; gap: 6px; width: 100%; font-weight: 600; font-size: 0.875rem; text-align: start; padding: 2px; border-radius: 4px; }
.wf-diagram__num { display: inline-grid; place-items: center; width: 20px; height: 20px; border-radius: 50%; background: rgb(var(--v-theme-primary)); color: rgb(var(--v-theme-on-primary)); font-size: 0.75rem; flex: none; }
.wf-diagram__row { margin-top: 4px; }
.wf-diagram__then { display: block; text-align: center; font-size: 0.75rem; color: rgb(var(--v-theme-on-surface), 0.5); line-height: 1; }
.wf-diagram__tasks { display: flex; flex-wrap: wrap; gap: 4px; }
.wf-diagram__task { display: inline-flex; align-items: center; gap: 4px; max-width: 100%; padding: 2px 6px; font-size: 0.75rem; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 12px; background: rgb(var(--v-theme-background)); text-align: start; }
.wf-diagram__task-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 150px; }
button:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 1px; }
</style>
