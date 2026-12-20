<script setup lang="ts">
import {
  diffWorkflows,
  PolicyTag,
  WorkflowTemplateDef as WorkflowDefSchema,
  type TemplateStep,
  type TemplateTask,
  type WorkflowDetail,
  type WorkflowDraftResult,
  type WorkflowProblemView,
  type WorkflowTemplateDef,
} from '@yoda/shared'
import { useDisplay } from 'vuetify'
import { localized } from '~/utils/localized'
import {
  floorTaskKeys,
  moveStep,
  moveTask,
  newStep,
  newTask,
  problemsAt,
  problemText,
  pruneInputs,
  removeTask,
  renameTask,
  taskIcon,
  uniqueKey,
} from '~/utils/workflowEditor'

/**
 * The workflow editor (workflow customization §6.3, Thai first): the steps and their tasks on the left, the selected
 * step or task on the right (a full-screen dialog on a phone), the diagram above. Edits go to the draft; "ตรวจสอบ"
 * saves and checks it, "เผยแพร่" publishes it as the next version once no error remains. Built-in workflows and
 * workflows `me` may not edit open read-only, with "clone to edit".
 */
const { t, locale } = useI18n()
const api = useApi()
const route = useRoute()
const router = useRouter()
const { mdAndUp } = useDisplay()
const { dateTime } = useDateFormat()
const key = computed(() => String(route.params.key))

const detail = ref<WorkflowDetail | null>(null)
const def = ref<WorkflowTemplateDef | null>(null)
const saved = ref('')
const problems = ref<WorkflowProblemView[]>([])
const loadError = ref('')
const loadFailure = ref<unknown>(null)
const busy = ref(false)
const error = ref('')
const notice = ref('')
const selected = ref<{ step: number; task?: string } | null>({ step: 0 })
const panelOpen = ref(false)
const moveOpen = ref(false)
const cloneOpen = ref(false)
const confirmDiscard = ref(false)
const showChanges = ref(false)

useBreadcrumb(computed(() => (detail.value ? [{ label: localized(detail.value.entry.name, locale.value) }] : [])))

const editable = computed(() => !!detail.value?.entry.canEdit && !detail.value.entry.archived)
const dirty = computed(() => !!def.value && JSON.stringify(def.value) !== saved.value)
const errors = computed(() => problems.value.filter(p => p.severity === 'error'))
const floorKeys = computed(() => (def.value ? floorTaskKeys(def.value) : new Set<string>()))
const changes = computed(() => (detail.value?.published && def.value ? diffWorkflows(detail.value.published, def.value) : []))

function apply(d: WorkflowDetail) {
  detail.value = d
  const base = d.draft?.definition ?? d.published
  def.value = base ? structuredClone(base) : null
  saved.value = JSON.stringify(def.value)
  problems.value = d.problems
  if (selected.value && def.value && selected.value.step >= def.value.steps.length) selected.value = { step: 0 }
}

async function load() {
  loadError.value = ''
  try {
    apply(await api<WorkflowDetail>(`/workflows/${key.value}`))
  } catch (e) {
    loadError.value = t(errorKey(e))
    loadFailure.value = e
  }
}
onMounted(load)
watch(key, load)
onBeforeRouteLeave(() => (dirty.value ? window.confirm(t('workflowEditor.leaveUnsaved')) : true))

function mutate(fn: (d: WorkflowTemplateDef) => void) {
  if (!def.value || !editable.value) return
  const next = structuredClone(toRaw(def.value))
  fn(next)
  def.value = next
}

// --- Selection ---
const step = computed<TemplateStep | null>(() => (def.value && selected.value ? (def.value.steps[selected.value.step] ?? null) : null))
const task = computed<TemplateTask | null>(() => step.value?.tasks.find(x => x.key === selected.value?.task) ?? null)
const earlier = computed(() => {
  if (!step.value || !task.value) return []
  const i = step.value.tasks.findIndex(x => x.key === task.value!.key)
  return step.value.tasks.slice(0, i).map(x => ({ key: x.key, title: x.title }))
})
/** What the task may read without waiting (`inputs`): the tasks of earlier steps and the other tasks of its own step. */
const readable = computed(() => {
  if (!def.value || !selected.value || !task.value) return []
  return def.value.steps.slice(0, selected.value.step + 1).flatMap(s => s.tasks
    .filter(x => x.key !== task.value!.key && !task.value!.dependsOn.includes(x.key))
    .map(x => ({ key: x.key, title: x.title, step: s.name })))
})
const earlierSteps = computed(() => (def.value && selected.value ? def.value.steps.slice(0, selected.value.step) : []))
function select(s: { step: number; task?: string }) {
  selected.value = s
  if (!mdAndUp.value) panelOpen.value = true
}
const stepProblems = (s: TemplateStep) => problems.value.filter(p => p.step === s.key || (p.task && s.tasks.some(x => x.key === p.task)))
const generalProblems = computed(() => problemsAt(problems.value))

// --- Edits ---
function addStep(after: number) {
  mutate((d) => {
    const s = newStep(d, { th: t('workflowEditor.newStepName'), en: 'New step' })
    d.steps.splice(after + 1, 0, s)
  })
  selected.value = { step: after + 1 }
}
function deleteStep(i: number) {
  mutate((d) => {
    d.steps.splice(i, 1)
    if (d.intake && i === 0 && d.steps[0]) d.intake.step = d.steps[0].key
    pruneInputs(d)
  })
  selected.value = { step: Math.max(0, i - 1) }
}
function addTask(si: number, type: TemplateTask['type']) {
  let k = ''
  mutate((d) => {
    const s = d.steps[si]!
    const tk = newTask(d, type, { th: t(`workflowEditor.newTask.${type}`), en: `New ${type} task` })
    // Reviews and approvals follow the task before them (validation needs it unless first).
    if ((type === 'review' || type === 'approval') && s.tasks.length) tk.dependsOn = [s.tasks[s.tasks.length - 1]!.key]
    s.tasks.push(tk)
    k = tk.key
  })
  selected.value = { step: si, task: k }
  if (!mdAndUp.value) panelOpen.value = true
}
function updateStep(s: TemplateStep) {
  const i = selected.value?.step ?? 0
  mutate((d) => { d.steps[i] = { ...s, tasks: d.steps[i]!.tasks } })
}
function updateTask(tk: TemplateTask) {
  const si = selected.value?.step ?? 0
  mutate((d) => {
    const s = d.steps[si]!
    s.tasks = s.tasks.map(x => (x.key === tk.key ? tk : x))
  })
}
function renameSelectedTask(to: string) {
  const from = selected.value?.task
  if (!from || !def.value) return
  const k = uniqueKey(to, def.value.steps.flatMap(s => s.tasks.map(x => x.key)).filter(x => x !== from))
  mutate(d => renameTask(d, from, k))
  selected.value = { step: selected.value!.step, task: k }
}
function setMeta(patch: Partial<WorkflowTemplateDef>) {
  mutate(d => Object.assign(d, patch))
}
const lockedTags = computed(() => new Set(detail.value?.lockedTags ?? []))
function setTags(tags: string[]) {
  setMeta({ policyTags: [...new Set([...(detail.value?.lockedTags ?? []), ...tags])] as WorkflowTemplateDef['policyTags'] })
}
const tagItems = computed(() => PolicyTag.options.map(x => ({ value: x, title: t(`policyTag.${x}`) })))

// --- Server actions ---
async function saveDraft(): Promise<boolean> {
  if (!def.value) return false
  const parsed = WorkflowDefSchema.safeParse(def.value)
  if (!parsed.success) {
    error.value = t('workflowEditor.error.incomplete', { path: parsed.error.issues[0]?.path.join('.') ?? '' })
    return false
  }
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    const r = await api<WorkflowDraftResult>(`/workflows/${key.value}/draft`, { method: 'PUT', body: { definition: def.value } })
    problems.value = r.problems
    saved.value = JSON.stringify(def.value)
    if (detail.value) detail.value.entry.hasDraft = true
    notice.value = r.problems.some(p => p.severity === 'error') ? '' : t('workflowEditor.checkedOk')
    return true
  } catch (e) {
    error.value = workflowErrorText(e, t)
    return false
  } finally {
    busy.value = false
  }
}
async function publish() {
  if (dirty.value && !(await saveDraft())) return
  if (errors.value.length) return
  busy.value = true
  error.value = ''
  try {
    apply(await api<WorkflowDetail>(`/workflows/${key.value}/publish`, { method: 'POST' }))
    notice.value = t('workflowEditor.published', { n: detail.value?.entry.version ?? '' })
  } catch (e) {
    error.value = workflowErrorText(e, t)
    const p = (e as { data?: { problems?: WorkflowProblemView[] } })?.data?.problems
    if (p) problems.value = p
  } finally {
    busy.value = false
  }
}
async function post(path: string, body?: Record<string, unknown>) {
  busy.value = true
  error.value = ''
  try {
    apply(await api<WorkflowDetail>(`/workflows/${key.value}/${path}`, { method: 'POST', body }))
  } catch (e) {
    error.value = workflowErrorText(e, t)
  } finally {
    busy.value = false
  }
}
async function discard() {
  busy.value = true
  try {
    await api(`/workflows/${key.value}/draft`, { method: 'DELETE' })
    confirmDiscard.value = false
    if (!detail.value?.entry.version) {
      saved.value = JSON.stringify(def.value)
      await router.push('/workflows')
      return
    }
    await load()
  } catch (e) {
    error.value = workflowErrorText(e, t)
  } finally {
    busy.value = false
  }
}
async function exportFile() {
  try {
    const file = await api<unknown>(`/workflows/${key.value}/export`)
    const url = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: 'application/json' }))
    const a = document.createElement('a')
    a.href = url
    a.download = `workflow-${key.value}.json`
    a.click()
    URL.revokeObjectURL(url)
  } catch (e) {
    error.value = workflowErrorText(e, t)
  }
}
const olderOpen = computed(() => (detail.value?.versions ?? []).filter(v => v.version !== detail.value?.entry.version && v.openItems > 0).reduce((n, v) => n + v.openItems, 0))
const cloneSource = computed(() => (detail.value ? { key: detail.value.entry.key, name: localized(detail.value.entry.name, locale.value), scope: detail.value.entry.scope, projectId: detail.value.entry.projectId } : null))
const cloneProjects = computed(() => (detail.value?.entry.projectId ? [{ id: detail.value.entry.projectId, name: detail.value.entry.projectName ?? '' }] : []))
const { me } = useMe()
const scopeLine = computed(() => {
  const e = detail.value?.entry
  if (!e) return ''
  return e.scope === 'project' ? `${t('workflowEditor.scope.project')}: ${e.projectName ?? ''}` : t(`workflowEditor.scope.${e.scope}`)
})
</script>

<template>
  <div data-testid="workflow-editor">
    <ErrorState v-if="loadError" :title="loadError" :error="loadFailure" @retry="load" />
    <SkeletonDetail v-else-if="!detail || !def" />
    <template v-else>
      <PageHeader :title="localized(def.name, locale)">
        <template #context>
          <NuxtLink to="/workflows">{{ t('workflowEditor.title') }}</NuxtLink>
          <span>{{ scopeLine }}</span>
        </template>
        <template #meta>
          <v-chip size="small" variant="tonal">{{ detail.entry.version ? t('workflowEditor.version', { n: detail.entry.version }) : t('workflowEditor.unpublished') }}</v-chip>
          <v-chip v-if="detail.entry.hasDraft || dirty" size="small" color="info" variant="tonal" data-testid="editor-draft-chip">{{ dirty ? t('workflowEditor.unsaved') : t('workflowEditor.draft') }}</v-chip>
          <v-chip v-if="detail.entry.archived" size="small" variant="tonal">{{ t('workflowEditor.archived') }}</v-chip>
          <span v-if="detail.draft">{{ t('workflowEditor.draftBy', { name: detail.draft.updatedByName ?? '—', at: dateTime(detail.draft.updatedAt) }) }}</span>
          <span v-if="detail.entry.openItems">{{ t('workflowEditor.openItems', { n: detail.entry.openItems }) }}</span>
        </template>
        <template #actions>
          <template v-if="editable">
            <v-btn variant="outlined" :loading="busy" prepend-icon="mdi-check-all" data-testid="editor-check" @click="saveDraft">{{ t('workflowEditor.check') }}</v-btn>
            <v-btn color="primary" variant="flat" :loading="busy" :disabled="!dirty && !detail.entry.hasDraft" prepend-icon="mdi-publish" data-testid="editor-publish" @click="publish">{{ t('workflowEditor.publish') }}</v-btn>
          </template>
          <v-btn v-else-if="!detail.entry.archived" color="primary" variant="flat" prepend-icon="mdi-content-copy" data-testid="editor-clone" @click="cloneOpen = true">{{ t('workflowEditor.cloneToEdit') }}</v-btn>
          <v-menu>
            <template #activator="{ props: menu }">
              <v-btn v-bind="menu" icon="mdi-dots-vertical" variant="text" :aria-label="t('workflowEditor.more')" data-testid="editor-more" />
            </template>
            <v-list density="compact">
              <v-list-item v-if="editable" prepend-icon="mdi-content-copy" :title="t('workflowEditor.clone')" @click="cloneOpen = true" />
              <v-list-item v-if="editable || detail.entry.scope === 'builtin'" prepend-icon="mdi-download-outline" :title="t('workflowEditor.export')" data-testid="editor-export" @click="exportFile" />
              <v-list-item prepend-icon="mdi-swap-horizontal" :title="t('workflowEditor.move.title')" data-testid="editor-move" @click="moveOpen = true" />
              <v-list-item v-if="editable && detail.entry.hasDraft" prepend-icon="mdi-undo" :title="t('workflowEditor.discard')" @click="confirmDiscard = true" />
              <v-list-item
                v-if="detail.entry.canEdit && detail.entry.version"
                :prepend-icon="detail.entry.archived ? 'mdi-archive-arrow-up-outline' : 'mdi-archive-outline'"
                :title="detail.entry.archived ? t('workflowEditor.restore') : t('workflowEditor.archive')"
                data-testid="editor-archive"
                @click="post(detail.entry.archived ? 'restore' : 'archive')"
              />
            </v-list>
          </v-menu>
        </template>
      </PageHeader>

      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4" closable data-testid="editor-error" @click:close="error = ''">{{ error }}</v-alert>
      <v-alert v-if="notice" type="success" variant="tonal" density="compact" class="mb-4" closable @click:close="notice = ''">{{ notice }}</v-alert>
      <v-alert v-if="!editable && detail.entry.scope === 'builtin'" type="info" variant="tonal" density="compact" class="mb-4">{{ t('workflowEditor.builtinReadonly') }}</v-alert>
      <v-alert v-if="detail.entry.baseUpdate" type="warning" variant="tonal" class="mb-4" data-testid="editor-base-update">
        {{ t('workflowEditor.baseUpdateText', { key: detail.entry.basedOn?.key ?? '', v: detail.entry.baseUpdate }) }}
        <template v-if="editable" #append>
          <div class="d-flex flex-wrap ga-2">
            <v-btn size="small" variant="flat" color="warning" :loading="busy" data-testid="editor-base-adopt" @click="post('base', { action: 'adopt' })">{{ t('workflowEditor.adopt') }}</v-btn>
            <v-btn size="small" variant="text" :disabled="busy" @click="post('base', { action: 'dismiss' })">{{ t('workflowEditor.dismiss') }}</v-btn>
          </div>
        </template>
      </v-alert>
      <v-alert v-if="olderOpen && detail.entry.canEdit" type="info" variant="tonal" density="compact" class="mb-4">
        {{ t('workflowEditor.olderOpen', { n: olderOpen }) }}
        <template #append><v-btn size="small" variant="text" @click="moveOpen = true">{{ t('workflowEditor.move.title') }}</v-btn></template>
      </v-alert>

      <!-- Problems not tied to a step: shown first, Thai first. -->
      <v-card v-if="problems.length" class="mb-4" data-testid="editor-problems">
        <div class="card-head">
          <h2>{{ t('workflowEditor.problems', { n: errors.length }) }}</h2>
        </div>
        <div class="card-body">
          <ul class="problems">
            <li v-for="(p, i) in problems" :key="i" :class="p.severity === 'error' ? 'text-error' : 'text-warning'">
              <v-icon :icon="p.severity === 'error' ? 'mdi-alert-circle-outline' : 'mdi-alert-outline'" size="16" />
              <span>{{ problemText(p, t) }}</span>
            </li>
          </ul>
        </div>
      </v-card>

      <v-card class="mb-4">
        <div class="card-head"><h2>{{ t('workflowEditor.about') }}</h2></div>
        <div class="card-body">
          <div class="grid-2">
            <v-text-field :model-value="def.name.th" :label="t('workflowEditor.nameTh')" :readonly="!editable" maxlength="120" data-testid="editor-name-th" @update:model-value="(v: string) => setMeta({ name: { ...def!.name, th: v } })" />
            <v-text-field :model-value="def.name.en" :label="t('workflowEditor.nameEn')" :readonly="!editable" maxlength="120" @update:model-value="(v: string) => setMeta({ name: { ...def!.name, en: v } })" />
            <v-textarea :model-value="def.description?.th ?? ''" :label="t('workflowEditor.descriptionTh')" :readonly="!editable" rows="2" auto-grow @update:model-value="(v: string) => setMeta({ description: { th: v, en: def!.description?.en || v } })" />
            <v-textarea :model-value="def.description?.en ?? ''" :label="t('workflowEditor.descriptionEn')" :readonly="!editable" rows="2" auto-grow @update:model-value="(v: string) => setMeta({ description: { th: def!.description?.th || v, en: v } })" />
          </div>
          <v-select
            :model-value="def.policyTags"
            :items="tagItems"
            :label="t('workflowEditor.policyTags')"
            :hint="t('workflowEditor.policyTagsHint')"
            persistent-hint
            multiple
            chips
            :readonly="!editable"
            data-testid="editor-tags"
            class="mb-3"
            @update:model-value="setTags"
          >
            <template #chip="{ item, props: chip }">
              <v-chip v-bind="chip" :closable="editable && !lockedTags.has(item.value)" :prepend-icon="lockedTags.has(item.value) ? 'mdi-lock-outline' : undefined" size="small" />
            </template>
          </v-select>
          <div class="text-body-2 mb-1">{{ t('workflowEditor.weight') }}: {{ def.weight }}</div>
          <v-slider :model-value="def.weight" :min="1" :max="5" :step="1" show-ticks="always" :readonly="!editable" hide-details color="primary" :aria-label="t('workflowEditor.weight')" @update:model-value="(v: number) => setMeta({ weight: v })" />
          <p class="text-caption text-medium-emphasis">{{ t('workflowEditor.weightHint') }}</p>
          <v-switch
            :model-value="def.captureDecisions !== false"
            :label="t('capture.editor.decisions')"
            :readonly="!editable"
            color="primary"
            inset
            density="compact"
            hide-details
            data-testid="editor-capture-decisions"
            @update:model-value="(v: boolean | null) => setMeta({ captureDecisions: v ? undefined : false })"
          />
          <div v-if="def.intake" class="mt-3">
            <div class="text-body-2 font-weight-medium mb-1">{{ t('workflowEditor.requestTypes') }}</div>
            <v-chip v-for="rt in def.intake.types" :key="rt.type" size="small" variant="tonal" class="mr-1 mb-1">{{ localized(rt.label, locale) }}</v-chip>
          </div>
        </div>
      </v-card>

      <v-card class="mb-4">
        <div class="card-head">
          <h2>{{ t('workflowEditor.diagram') }}</h2>
          <v-btn v-if="changes.length" variant="text" size="small" data-testid="editor-changes-toggle" @click="showChanges = !showChanges">{{ t('workflowEditor.changes', { n: changes.length }) }}</v-btn>
        </div>
        <div class="card-body">
          <WorkflowDiagram :def="def" :floor-keys="floorKeys" :selected="selected" @select="select" />
          <ul v-if="showChanges" class="changes mt-3" data-testid="editor-changes">
            <li v-for="(c, i) in changes" :key="i">{{ t(`workflowEditor.change.${c.kind}`, { name: c.name ? localized(c.name, locale) : '' }) }}</li>
          </ul>
        </div>
      </v-card>

      <div class="editor-cols">
        <section class="editor-steps" :aria-label="t('workflowEditor.stepsTitle')">
          <v-card v-for="(s, si) in def.steps" :key="s.key" class="mb-3" :class="{ 'step-selected': selected?.step === si && !selected?.task }" :data-testid="`step-${s.key}`">
            <div class="step-head">
              <button type="button" class="step-title" @click="select({ step: si })">
                <span class="step-num">{{ si + 1 }}</span>
                <span class="font-weight-medium">{{ localized(s.name, locale) }}</span>
                <v-chip v-if="s.optional" size="x-small" variant="outlined">{{ t('workflowEditor.optionalChip') }}</v-chip>
                <v-icon v-if="stepProblems(s).some(p => p.severity === 'error')" icon="mdi-alert-circle-outline" color="error" size="16" />
              </button>
              <div v-if="editable" class="step-actions">
                <v-btn icon="mdi-arrow-up" size="x-small" variant="text" :disabled="si === 0" :aria-label="t('workflowEditor.moveUp')" @click="mutate(d => moveStep(d, si, -1))" />
                <v-btn icon="mdi-arrow-down" size="x-small" variant="text" :disabled="si === def.steps.length - 1" :aria-label="t('workflowEditor.moveDown')" @click="mutate(d => moveStep(d, si, 1))" />
                <v-btn icon="mdi-delete-outline" size="x-small" variant="text" :disabled="def.steps.length < 2 || s.tasks.some(x => floorKeys.has(x.key))" :aria-label="t('workflowEditor.deleteStep')" @click="deleteStep(si)" />
              </div>
            </div>
            <v-list density="compact" class="py-0">
              <v-list-item
                v-for="(tk, ti) in s.tasks"
                :key="tk.key"
                :active="selected?.task === tk.key"
                color="primary"
                :data-testid="`task-${tk.key}`"
                @click="select({ step: si, task: tk.key })"
              >
                <template #prepend><v-icon :icon="taskIcon(tk)" size="18" /></template>
                <v-list-item-title class="text-wrap">
                  {{ localized(tk.title, locale) }}
                  <v-icon v-if="floorKeys.has(tk.key)" icon="mdi-lock-outline" size="14" :aria-label="t('workflowEditor.locked')" />
                </v-list-item-title>
                <v-list-item-subtitle class="text-wrap">
                  {{ t(`workflowEditor.role.${tk.role}`) }} · {{ t(`workflowEditor.taskType.${tk.type}`) }}
                  <template v-if="tk.dependsOn.length"> · {{ t('workflowEditor.after', { n: tk.dependsOn.length }) }}</template>
                  <template v-else-if="ti > 0"> · {{ t('workflowEditor.parallel') }}</template>
                  <template v-if="tk.optional"> · {{ t('workflowEditor.optionalChip') }}</template>
                  <template v-if="tk.sla"> · {{ t('workflowEditor.slaChip') }}</template>
                </v-list-item-subtitle>
                <template v-if="editable" #append>
                  <v-btn icon="mdi-arrow-up" size="x-small" variant="text" :disabled="ti === 0" :aria-label="t('workflowEditor.moveUp')" @click.stop="mutate(d => moveTask(d, si, ti, -1))" />
                  <v-btn icon="mdi-arrow-down" size="x-small" variant="text" :disabled="ti === s.tasks.length - 1" :aria-label="t('workflowEditor.moveDown')" @click.stop="mutate(d => moveTask(d, si, ti, 1))" />
                  <v-btn icon="mdi-close" size="x-small" variant="text" :disabled="floorKeys.has(tk.key) || s.tasks.length < 2" :aria-label="t('workflowEditor.deleteTask')" @click.stop="mutate(d => removeTask(d, si, tk.key))" />
                </template>
              </v-list-item>
            </v-list>
            <div v-if="editable" class="step-foot">
              <v-menu>
                <template #activator="{ props: menu }">
                  <v-btn v-bind="menu" size="small" variant="text" prepend-icon="mdi-plus" :data-testid="`add-task-${s.key}`">{{ t('workflowEditor.addTask') }}</v-btn>
                </template>
                <v-list density="compact">
                  <v-list-item v-for="type in (['human', 'review', 'approval', 'ai'] as const)" :key="type" :prepend-icon="taskIcon({ type } as TemplateTask)" :title="t(`workflowEditor.taskType.${type}`)" :data-testid="`add-${type}`" @click="addTask(si, type)" />
                </v-list>
              </v-menu>
              <v-btn size="small" variant="text" prepend-icon="mdi-table-row-plus-after" :data-testid="`add-step-after-${s.key}`" @click="addStep(si)">{{ t('workflowEditor.addStep') }}</v-btn>
            </div>
          </v-card>
        </section>

        <aside v-if="mdAndUp" class="editor-panel">
          <v-card>
            <div class="card-head"><h2>{{ task ? t('workflowEditor.taskTitle') : t('workflowEditor.stepTitle') }}</h2></div>
            <div class="card-body">
              <WorkflowTaskEditor
                v-if="task"
                :key="task.key"
                :task="task"
                :earlier="earlier"
                :readable="readable"
                :presets="detail.presets"
                :file-templates="detail.fileTemplates"
                :floor="floorKeys.has(task.key)"
                :readonly="!editable"
                :problems="problemsAt(problems, undefined, task.key)"
                @update="updateTask"
                @rename="renameSelectedTask"
              />
              <WorkflowStepEditor
                v-else-if="step"
                :step="step"
                :edge="selected?.step === 0 || selected?.step === def.steps.length - 1"
                :readonly="!editable"
                :problems="problemsAt(problems, step.key)"
                :earlier-steps="earlierSteps"
                @update="updateStep"
              />
            </div>
          </v-card>
        </aside>
      </div>

      <AppDialog v-if="!mdAndUp" v-model="panelOpen" size="editor" :title="task ? t('workflowEditor.taskTitle') : t('workflowEditor.stepTitle')">
        <WorkflowTaskEditor
          v-if="task"
          :key="task.key"
          :task="task"
          :earlier="earlier"
          :readable="readable"
          :presets="detail.presets"
          :file-templates="detail.fileTemplates"
          :floor="floorKeys.has(task.key)"
          :readonly="!editable"
          :problems="problemsAt(problems, undefined, task.key)"
          @update="updateTask"
          @rename="renameSelectedTask"
        />
        <WorkflowStepEditor
          v-else-if="step"
          :step="step"
          :edge="selected?.step === 0 || selected?.step === def.steps.length - 1"
          :readonly="!editable"
          :problems="problemsAt(problems, step.key)"
          :earlier-steps="earlierSteps"
          @update="updateStep"
        />
        <template #actions>
          <v-btn color="primary" variant="flat" @click="panelOpen = false">{{ t('common.close') }}</v-btn>
        </template>
      </AppDialog>

      <v-card class="mt-2">
        <div class="card-head"><h2>{{ t('workflowEditor.versions') }}</h2></div>
        <v-table density="compact">
          <tbody>
            <tr v-for="v in detail.versions" :key="v.version">
              <td>{{ t('workflowEditor.version', { n: v.version }) }}</td>
              <td>{{ dateTime(v.createdAt) }}</td>
              <td>{{ v.createdByName ?? t('workflowEditor.byYoda') }}</td>
              <td>{{ t('workflowEditor.openItems', { n: v.openItems }) }}</td>
            </tr>
            <tr v-if="!detail.versions.length"><td class="text-medium-emphasis">{{ t('workflowEditor.unpublished') }}</td></tr>
          </tbody>
        </v-table>
      </v-card>

      <WorkflowMoveDialog v-model="moveOpen" :workflow-key="key" @moved="load" />
      <WorkflowCreateDialog
        v-model="cloneOpen"
        mode="clone"
        :source="cloneSource"
        :projects="me?.isAdmin && detail.entry.scope !== 'project' ? [] : cloneProjects"
        :can-department="!!me?.isAdmin"
        :project-id="detail.entry.projectId"
        @created="(d: WorkflowDetail) => router.push(`/workflows/${d.entry.key}`)"
      />
      <ConfirmDialog
        v-model="confirmDiscard"
        :title="t('workflowEditor.discard')"
        :text="detail.entry.version ? t('workflowEditor.discardText') : t('workflowEditor.discardNewText')"
        :confirm-label="t('workflowEditor.discard')"
        destructive
        :busy="busy"
        @confirm="discard"
      />
    </template>
  </div>
</template>

<style scoped>
.grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--field-gap) 12px; }
@media (max-width: 599px) { .grid-2 { grid-template-columns: minmax(0, 1fr); } }
.editor-cols { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; align-items: start; }
@media (min-width: 960px) { .editor-cols { grid-template-columns: minmax(0, 5fr) minmax(0, 6fr); } .editor-panel { position: sticky; top: 72px; max-height: calc(100vh - 88px); overflow-y: auto; } }
.step-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 8px 4px 12px; flex-wrap: wrap; }
.step-title { display: flex; align-items: center; gap: 8px; text-align: start; min-width: 0; flex: 1 1 auto; overflow-wrap: anywhere; }
.step-num { display: inline-grid; place-items: center; width: 22px; height: 22px; border-radius: 50%; background: rgb(var(--v-theme-primary)); color: rgb(var(--v-theme-on-primary)); font-size: 0.75rem; flex: none; }
.step-actions { display: flex; }
.step-foot { display: flex; flex-wrap: wrap; gap: 4px; padding: 4px 8px 8px; }
.step-selected { outline: 2px solid rgb(var(--v-theme-primary)); }
.problems, .changes { list-style: none; padding: 0; margin: 0; display: grid; gap: 6px; }
.problems li { display: flex; gap: 6px; align-items: flex-start; font-size: 0.875rem; }
.changes li { font-size: 0.875rem; }
button:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 2px; border-radius: 4px; }
</style>
