<script setup lang="ts">
import { computed, useI18n } from '#imports'
import { TASK_VIEWS, inferTaskView, viewMisfit, type LocalizedText, type TemplateTask } from '@yoda/shared'

/**
 * มุมมองงาน (task views §7.5, D3): the page a person works on for this task, whether it gets an AI briefing, the
 * done-when items they tick by hand (at most ten, Thai and English) and the example of a good result. Views that do
 * not fit the task (a decision view on a person's task, a requester view on a staff task) are not offered.
 */
const props = defineProps<{ task: TemplateTask; readonly: boolean }>()
const emit = defineEmits<{ update: [TemplateTask] }>()
const { t } = useI18n()

function patch(fn: (n: TemplateTask) => void) {
  const next = { ...props.task }
  fn(next)
  emit('update', next)
}
const viewItems = computed(() => TASK_VIEWS.filter(v => !viewMisfit(props.task, v)).map(v => ({ value: v, title: t(`workflowEditor.viewName.${v}`), subtitle: t(`workflowEditor.viewAbout.${v}`) })))
const inferred = computed(() => inferTaskView({ ...props.task, view: undefined }))
const shown = computed(() => props.task.view ?? inferred.value)
function setView(v: TemplateTask['view'] | null) {
  patch((n) => {
    if (v) n.view = v
    else delete n.view
  })
}
function setBriefing(on: boolean) {
  patch((n) => {
    if (on) delete n.briefing
    else n.briefing = false
  })
}

const checklist = computed<LocalizedText[]>(() => props.task.checklist ?? [])
function setChecklist(list: LocalizedText[]) {
  patch((n) => {
    if (list.length) n.checklist = list
    else delete n.checklist
  })
}
const setItem = (i: number, lang: 'th' | 'en', v: string) => setChecklist(checklist.value.map((c, j) => (j === i ? { ...c, [lang]: v.slice(0, 300) } : c)))
const addItem = () => setChecklist([...checklist.value, { th: '', en: '' }])
const removeItem = (i: number) => setChecklist(checklist.value.filter((_, j) => j !== i))
function moveItem(i: number, by: -1 | 1) {
  const list = [...checklist.value]
  const j = i + by
  if (j < 0 || j >= list.length) return
  ;[list[i], list[j]] = [list[j]!, list[i]!]
  setChecklist(list)
}

function setExample(lang: 'th' | 'en', v: string) {
  patch((n) => {
    const ex = { th: n.example?.th ?? '', en: n.example?.en ?? '', [lang]: v.slice(0, 2000) }
    if (ex.th.trim() || ex.en.trim()) n.example = ex
    else delete n.example
  })
}
</script>

<template>
  <section class="tve" data-testid="task-view-editor">
    <div class="tve__title">
      <v-icon icon="mdi-view-dashboard-edit-outline" size="18" aria-hidden="true" />{{ t('workflowEditor.viewSection') }}
    </div>
    <v-select
      :model-value="task.view ?? null"
      :items="viewItems"
      :label="t('workflowEditor.view')"
      :hint="task.view ? t(`workflowEditor.viewAbout.${task.view}`) : t('workflowEditor.viewHint', { view: t(`workflowEditor.viewName.${inferred}`) })"
      persistent-hint
      clearable
      :readonly="readonly"
      :item-props="true"
      data-testid="task-view"
      class="mb-3"
      @update:model-value="setView"
    />
    <v-switch
      :model-value="task.briefing !== false"
      :label="t('workflowEditor.briefing')"
      :hint="t('workflowEditor.briefingHint')"
      persistent-hint
      :readonly="readonly"
      color="primary"
      inset
      density="compact"
      class="mb-3"
      data-testid="task-briefing-switch"
      @update:model-value="(v: boolean | null) => setBriefing(!!v)"
    />

    <div class="tve__sub">{{ t('workflowEditor.checklist') }}</div>
    <p class="tve__hint">{{ t('workflowEditor.checklistHint', { view: t(`workflowEditor.viewName.${shown}`) }) }}</p>
    <div v-for="(c, i) in checklist" :key="i" class="tve__item" data-testid="task-checklist-item">
      <span class="tve__no">{{ i + 1 }}</span>
      <v-text-field :model-value="c.th" :label="t('workflowEditor.inThai')" maxlength="300" :readonly="readonly" hide-details data-testid="task-checklist-th" @update:model-value="(v: string) => setItem(i, 'th', v)" />
      <v-text-field :model-value="c.en" :label="t('workflowEditor.inEnglish')" maxlength="300" :readonly="readonly" hide-details @update:model-value="(v: string) => setItem(i, 'en', v)" />
      <div class="tve__btns">
        <v-btn icon="mdi-arrow-up" size="small" variant="text" :disabled="readonly || i === 0" :aria-label="t('workflowEditor.moveUp')" @click="moveItem(i, -1)" />
        <v-btn icon="mdi-arrow-down" size="small" variant="text" :disabled="readonly || i === checklist.length - 1" :aria-label="t('workflowEditor.moveDown')" @click="moveItem(i, 1)" />
        <v-btn icon="mdi-close" size="small" variant="text" :disabled="readonly" :aria-label="t('workflowEditor.removeItem')" @click="removeItem(i)" />
      </div>
    </div>
    <v-btn variant="text" size="small" color="primary" prepend-icon="mdi-plus" :disabled="readonly || checklist.length >= 10" data-testid="task-checklist-add" @click="addItem">{{ t('workflowEditor.addChecklist') }}</v-btn>

    <div class="tve__sub mt-3">{{ t('workflowEditor.example') }}</div>
    <p class="tve__hint">{{ t('workflowEditor.exampleHint') }}</p>
    <div class="tve__grid">
      <v-textarea :model-value="task.example?.th ?? ''" :label="t('workflowEditor.inThai')" rows="2" auto-grow maxlength="2000" :readonly="readonly" hide-details data-testid="task-example-th" @update:model-value="(v: string) => setExample('th', v)" />
      <v-textarea :model-value="task.example?.en ?? ''" :label="t('workflowEditor.inEnglish')" rows="2" auto-grow maxlength="2000" :readonly="readonly" hide-details @update:model-value="(v: string) => setExample('en', v)" />
    </div>
  </section>
</template>

<style scoped>
.tve { margin: 4px 0 12px; padding: 12px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; }
.tve__title { display: flex; align-items: center; gap: 6px; font-size: .875rem; font-weight: 600; margin-bottom: 10px; }
.tve__sub { font-size: .8125rem; font-weight: 600; }
.tve__hint { font-size: .75rem; color: rgba(var(--v-theme-on-surface), .72); margin: 0 0 6px; }
.tve__item { display: grid; grid-template-columns: 20px minmax(0, 1fr) minmax(0, 1fr) auto; gap: var(--field-gap) 6px; align-items: center; margin-bottom: var(--field-gap); }
.tve__hint + .tve__item { margin-top: 12px; }
.tve__no { font-size: .75rem; color: rgba(var(--v-theme-on-surface), .72); text-align: end; }
.tve__btns { display: flex; }
.tve__grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--field-gap) 8px; }
@media (max-width: 599px) {
  .tve__item { grid-template-columns: 20px minmax(0, 1fr) auto; }
  .tve__item > :nth-child(3) { grid-column: 2; }
  .tve__grid { grid-template-columns: minmax(0, 1fr); }
}
</style>
