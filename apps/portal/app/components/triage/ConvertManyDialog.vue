<script setup lang="ts">
import { Priority, type InboxRequest, type RequestConvertedMany, type WorkflowTemplateSummary } from '@yoda/shared'
import { errorParams } from '~/utils/errors'
import { localized } from '~/utils/localized'
import { bulkErrorKey, requestLabel } from '~/utils/inbox'

/**
 * "สร้างงานจากหลายคำขอ" (request triage phase C, §10 and §9.4): the selected requests become one work item each, each
 * with its own workflow, or one work item with a phase per request (the plan is proposed; a person confirms it on the
 * work item). The requests must be of one project (or all unassigned: then the project is picked here).
 */
const props = defineProps<{ modelValue: boolean; requests: InboxRequest[] }>()
const emit = defineEmits<{ 'update:modelValue': [v: boolean]; done: []; converted: [workItemId: string] }>()
const { t, locale } = useI18n()
const api = useApi()

const PRIORITIES = [...Priority.options].reverse()
const mode = ref<'each' | 'phases'>('each')
const order = ref<InboxRequest[]>([])
const rows = reactive<Record<string, { templateKey: string | null; priority: Priority; title: string }>>({})
const phase = reactive({ title: '', templateKey: null as string | null, priority: 'normal' as Priority })
const projectId = ref<string | null>(null)
const projects = ref<{ id: string; name: string }[]>([])
const templates = ref<WorkflowTemplateSummary[]>([])
const busy = ref(false)
const error = ref('')
const failed = ref<{ number: number; error: string }[]>([])

const projectIds = computed(() => [...new Set(props.requests.map(r => r.projectId))])
const mixed = computed(() => projectIds.value.length > 1)
const unassigned = computed(() => !mixed.value && projectIds.value[0] === null)
const target = computed(() => unassigned.value ? projectId.value : (projectIds.value[0] ?? null))

watch(() => props.modelValue, async (open) => {
  if (!open) return
  order.value = [...props.requests].sort((a, b) => a.number - b.number)
  for (const k of Object.keys(rows)) delete rows[k]
  for (const r of order.value) rows[r.id] = { templateKey: r.templateKey, priority: r.priority, title: r.title }
  Object.assign(phase, { title: order.value[0]?.title ?? '', templateKey: null, priority: order.value.reduce<Priority>((p, r) => (PRIORITIES.indexOf(r.priority) < PRIORITIES.indexOf(p) ? r.priority : p), 'low') })
  mode.value = 'each'
  projectId.value = null
  error.value = ''
  failed.value = []
  templates.value = []
  if (unassigned.value) projects.value = (await api<{ id: string; name: string; status: string }[]>('/projects').catch(() => [])).filter(p => p.status === 'active')
}, { immediate: true })

watch(target, async (pid) => {
  templates.value = pid ? await api<WorkflowTemplateSummary[]>(`/projects/${pid}/workflow-templates`).catch(() => []) : []
  const keys = templates.value.map(w => w.key)
  for (const r of order.value) {
    const row = rows[r.id]
    if (row && (!row.templateKey || !keys.includes(row.templateKey))) row.templateKey = keys[0] ?? null
  }
  if (!phase.templateKey || !keys.includes(phase.templateKey)) phase.templateKey = keys[0] ?? null
}, { immediate: true })

const workflowItems = computed(() => templates.value.map(w => ({ title: localized(w.name, locale.value), value: w.key })))
const priorityItems = computed(() => PRIORITIES.map(p => ({ title: t(`priority.${p}`), value: p })))
function moveUp(i: number) {
  if (i <= 0) return
  const a = [...order.value]
  ;[a[i - 1], a[i]] = [a[i]!, a[i - 1]!]
  order.value = a
}
const ready = computed(() => {
  if (mixed.value || !target.value) return false
  if (mode.value === 'phases') return order.value.length >= 2 && order.value.length <= 12 && !!phase.title.trim() && !!phase.templateKey
  return order.value.every(r => !!rows[r.id]?.templateKey && !!rows[r.id]?.title.trim())
})

async function submit() {
  if (!ready.value) return
  busy.value = true
  error.value = ''
  failed.value = []
  try {
    const extra = unassigned.value && projectId.value ? { projectId: projectId.value } : {}
    const body = mode.value === 'phases'
      ? { mode: 'phases', ...extra, requestIds: order.value.map(r => r.id), title: phase.title.trim(), templateKey: phase.templateKey, priority: phase.priority }
      : { mode: 'each', ...extra, items: order.value.map(r => ({ requestId: r.id, templateKey: rows[r.id]!.templateKey, title: rows[r.id]!.title.trim(), priority: rows[r.id]!.priority })) }
    const res = await api<RequestConvertedMany>('/requests/convert-many', { method: 'POST', body })
    if (res.workItemId) {
      emit('update:modelValue', false)
      emit('converted', res.workItemId)
      return
    }
    const byId = new Map(order.value.map(r => [r.id, r.number]))
    failed.value = res.results.filter(x => x.error).map(x => ({ number: byId.get(x.requestId) ?? 0, error: x.error! }))
    emit('done')
    if (!failed.value.length) emit('update:modelValue', false)
  } catch (e) {
    error.value = t(errorKey(e), errorParams(e, t))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog :model-value="modelValue" :title="t('triage.c.convertManyTitle', { n: requests.length })" :busy="busy" scrollable size="editor" data-testid="convert-many-dialog" @update:model-value="v => emit('update:modelValue', v)">
    <div class="cm-form">
      <v-alert v-if="error" type="error" variant="tonal" density="compact" data-testid="convert-many-error">{{ error }}</v-alert>
      <v-alert v-if="mixed" type="warning" variant="tonal" density="compact" data-testid="convert-many-mixed">{{ t('triage.c.convertSameProject') }}</v-alert>
      <v-alert v-if="failed.length" type="warning" variant="tonal" density="compact" data-testid="convert-many-failed">
        {{ t('triage.c.convertSomeFailed') }}
        <div v-for="f in failed" :key="f.number" class="text-caption">{{ requestLabel(f.number) }}: {{ t(bulkErrorKey(f.error)) }}</div>
      </v-alert>
      <v-radio-group v-model="mode" hide-details inline data-testid="convert-many-mode">
        <v-radio value="each" color="primary" :label="t('triage.c.convertEach')" data-testid="convert-many-each" />
        <v-radio value="phases" color="primary" :label="t('triage.c.convertPhases')" :disabled="requests.length < 2 || requests.length > 12" data-testid="convert-many-phases" />
      </v-radio-group>
      <p class="text-caption text-medium-emphasis mb-0">{{ mode === 'each' ? t('triage.c.convertEachHelp') : t('triage.c.convertPhasesHelp') }}</p>
      <v-select v-if="unassigned" v-model="projectId" :items="projects" item-title="name" item-value="id" :label="t('inbox.project')" hide-details="auto" data-testid="convert-many-project" />

      <div v-if="mode === 'each'" class="cm-rows">
        <div v-for="r in order" :key="r.id" class="cm-row" data-testid="convert-many-row">
          <div class="cm-row__head text-caption text-medium-emphasis"><span class="tabular-nums">{{ requestLabel(r.number) }}</span> · {{ r.requesters.map(p => p.name).join(', ') || '–' }}</div>
          <v-text-field v-model="rows[r.id]!.title" :label="t('workItems.titleRequired')" maxlength="200" density="compact" hide-details="auto" />
          <div class="cm-pair">
            <v-select v-model="rows[r.id]!.templateKey" :items="workflowItems" :label="t('workflow.label')" density="compact" hide-details :data-testid="`convert-many-workflow-${r.number}`" />
            <v-select v-model="rows[r.id]!.priority" :items="priorityItems" :label="t('workItems.priority')" density="compact" hide-details />
          </div>
        </div>
      </div>
      <template v-else>
        <v-text-field v-model="phase.title" :label="t('workItems.titleRequired')" maxlength="200" hide-details="auto" data-testid="convert-many-title" />
        <div class="cm-pair">
          <v-select v-model="phase.templateKey" :items="workflowItems" :label="t('workflow.label')" hide-details data-testid="convert-many-workflow" />
          <v-select v-model="phase.priority" :items="priorityItems" :label="t('workItems.priority')" hide-details />
        </div>
        <div class="text-body-2 font-weight-medium">{{ t('triage.c.phaseOrder') }}</div>
        <ol class="cm-phases" data-testid="convert-many-order">
          <li v-for="(r, i) in order" :key="r.id" class="cm-phase">
            <span class="tabular-nums text-medium-emphasis">{{ requestLabel(r.number) }}</span>
            <span class="cm-phase__title">{{ r.title }}</span>
            <v-btn icon="mdi-arrow-up" size="x-small" variant="text" :disabled="i === 0" :aria-label="t('triage.c.moveUp')" @click="moveUp(i)" />
          </li>
        </ol>
        <p class="text-caption text-medium-emphasis mb-0">{{ t('triage.c.phasesFirst') }}</p>
      </template>
      <p class="text-caption text-medium-emphasis mb-0"><v-icon icon="mdi-bell-outline" size="14" aria-hidden="true" /> {{ t('inbox.requestersTold') }}</p>
    </div>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" :disabled="!ready" data-testid="convert-many-submit" @click="submit">{{ mode === 'each' ? t('triage.c.convertEachSubmit', { n: order.length }) : t('triage.c.convertPhasesSubmit') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.cm-form { display: flex; flex-direction: column; gap: 12px; }
.cm-rows { display: flex; flex-direction: column; gap: 10px; }
.cm-row { border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; padding: 8px 10px; display: flex; flex-direction: column; gap: 8px; }
.cm-pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.cm-phases { margin: 0; padding-left: 20px; display: flex; flex-direction: column; gap: 2px; }
.cm-phase { display: list-item; }
.cm-phase > * { vertical-align: middle; }
.cm-phase__title { margin: 0 4px; overflow-wrap: anywhere; }
@media (max-width: 599px) { .cm-pair { grid-template-columns: minmax(0, 1fr); } }
</style>
