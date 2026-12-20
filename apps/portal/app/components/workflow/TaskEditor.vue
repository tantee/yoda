<script setup lang="ts">
import { TaskCapability, TaskCaptureKind, TaskOutput, TaskType, WORKFLOW_ROLES, type LocalizedText, type SkipRule, type TemplateTask, type WorkflowProblemView } from '@yoda/shared'
import { localized } from '~/utils/localized'
import { problemText, retype, runnerBacked } from '~/utils/workflowEditor'

/**
 * One task (งานย่อย) of a step (§6.3): type, role, title and instructions (Thai and English), what it follows
 * (ทำต่อจาก; tasks without one run side by side), what it reads without waiting (ข้อมูลที่ใช้), the key output it produces, the AI capability or runner agent with its preset, a file template,
 * a service level, and skip rules. A task a policy floor rests on is locked 🔒 (its type and role stay).
 */
const props = defineProps<{
  task: TemplateTask
  /** Earlier tasks of the same step: what it may follow. */
  earlier: { key: string; title: LocalizedText }[]
  /** Tasks it may read without waiting (inputs): earlier steps' and the other tasks of its step. */
  readable?: { key: string; title: LocalizedText; step: LocalizedText }[]
  presets: { key: string; name: LocalizedText }[]
  fileTemplates: { key: string; name: string }[]
  floor: boolean
  readonly: boolean
  problems: WorkflowProblemView[]
}>()
const emit = defineEmits<{ update: [TemplateTask]; rename: [string] }>()
const { t, locale } = useI18n()

const set = (patch: Partial<TemplateTask>) => emit('update', { ...props.task, ...patch })
const setText = (field: 'title' | 'instructions', lang: 'th' | 'en', v: string) => set({ [field]: { ...props.task[field], [lang]: v } })

const typeItems = computed(() => TaskType.options.map(x => ({ value: x, title: t(`workflowEditor.taskType.${x}`) })))
const roleItems = computed(() => WORKFLOW_ROLES
  .filter(r => r !== 'REQUESTER' || props.task.type === 'human' || props.task.type === 'approval')
  .map(r => ({ value: r, title: t(`workflowEditor.role.${r}`) })))
const capabilityItems = computed(() => TaskCapability.options.map(x => ({ value: x, title: t(`workflowEditor.capability.${x}`) })))
const presetItems = computed(() => props.presets.map(p => ({ value: p.key, title: `${localized(p.name, locale.value)} (${p.key})` })))
const fileItems = computed(() => props.fileTemplates.map(f => ({ value: f.key, title: `${f.name} (${f.key})` })))
/** Knowledge capture (1.48): `code` on a code-change task (drafted when the code merges); the others when people accept work. */
const captureItems = computed(() => {
  const kinds = props.task.capability === 'code-change' ? ['code'] : props.task.type === 'ai' ? [] : TaskCaptureKind.options.filter(k => k !== 'code')
  return kinds.length ? [{ value: null, title: t('capture.editor.none') }, ...kinds.map(k => ({ value: k, title: t(`capture.kind.${k}`) }))] : []
})
function setCapture(v: TemplateTask['capture'] | null) {
  const n = { ...props.task }
  if (v) n.capture = v
  else delete n.capture
  emit('update', n)
}
const dependItems = computed(() => props.earlier.map(e => ({ value: e.key, title: localized(e.title, locale.value) })))
const inputItems = computed(() => (props.readable ?? []).map(e => ({ value: e.key, title: `${localized(e.title, locale.value)} · ${localized(e.step, locale.value)}` })))
const outputItems = computed(() => TaskOutput.options.map(x => ({ value: x, title: t(`workflowEditor.output.${x}`) })))
/** Starting after a task already reads its result: it leaves the inputs. */
function setDepends(v: string[]) {
  const next: TemplateTask = { ...props.task, dependsOn: v }
  const inputs = (props.task.inputs ?? []).filter(k => !v.includes(k))
  if (inputs.length) next.inputs = inputs
  else delete next.inputs
  emit('update', next)
}
function setInputs(v: string[]) {
  const next = { ...props.task }
  if (v.length) next.inputs = v
  else delete next.inputs
  emit('update', next)
}
function setProduces(v: TemplateTask['produces'] | null) {
  const next = { ...props.task }
  if (v) next.produces = v
  else delete next.produces
  emit('update', next)
}

function setCapability(c: TemplateTask['capability']) {
  const next: TemplateTask = { ...props.task, capability: c }
  if (c === 'agent') next.agent = props.task.agent ?? { preset: props.presets[0]?.key ?? 'explore', goal: { ...props.task.title }, web: true }
  else delete next.agent
  if (!c || c === 'draft-text') delete next.fileTemplate
  emit('update', next)
}
function setAgent(patch: Partial<NonNullable<TemplateTask['agent']>>) {
  set({ agent: { ...(props.task.agent ?? { preset: 'explore', goal: props.task.title, web: true }), ...patch } })
}
function setSla(field: 'respondMinutes' | 'completeHours', v: string) {
  const n = v.trim() ? Math.max(1, Math.round(Number(v))) : undefined
  const sla = { ...(props.task.sla ?? {}), [field]: Number.isFinite(n) ? n : undefined }
  if (sla.respondMinutes === undefined) delete sla.respondMinutes
  if (sla.completeHours === undefined) delete sla.completeHours
  const next = { ...props.task }
  if (sla.respondMinutes === undefined && sla.completeHours === undefined) delete next.sla
  else next.sla = sla as TemplateTask['sla']
  emit('update', next)
}
function setRules(optional: boolean, rules: SkipRule[]) {
  const next = { ...props.task }
  if (optional) next.optional = true
  else delete next.optional
  if (rules.length) next.skipWhen = rules
  else delete next.skipWhen
  emit('update', next)
}
const keyDraft = ref(props.task.key)
watch(() => props.task.key, (k) => { keyDraft.value = k })
function commitKey() {
  const k = keyDraft.value.trim()
  if (k !== props.task.key && /^[a-z0-9-]+$/.test(k)) emit('rename', k)
  else keyDraft.value = props.task.key
}
/** The workspace a task opens (1.89.0 requirements, 1.92.0 design): an AI task may only draft the design's first version. */
const workspaceItems = computed(() => [
  { value: null, title: t('workflowEditor.workspaceNone') },
  ...(props.task.type === 'ai' ? [] : [{ value: 'requirements', title: t('workflowEditor.workspaceRequirements') }]),
  { value: 'design', title: t('workflowEditor.workspaceDesign') },
])
</script>

<template>
  <div class="task-editor field-stack" data-testid="task-editor">
    <v-alert v-for="(p, i) in problems" :key="i" :type="p.severity === 'error' ? 'error' : 'warning'" variant="tonal" density="compact" class="mb-3">
      {{ problemText(p, t) }}
    </v-alert>
    <v-alert v-if="floor" type="info" variant="tonal" density="compact" icon="mdi-lock-outline" class="mb-3" data-testid="task-floor">
      {{ t('workflowEditor.floorTask') }}
    </v-alert>

    <div class="grid-2">
      <v-text-field :model-value="task.title.th" :label="t('workflowEditor.titleTh')" :readonly="readonly" maxlength="200" data-testid="task-title-th" @update:model-value="(v: string) => setText('title', 'th', v)" />
      <v-text-field :model-value="task.title.en" :label="t('workflowEditor.titleEn')" :readonly="readonly" maxlength="200" @update:model-value="(v: string) => setText('title', 'en', v)" />
    </div>
    <div class="grid-2">
      <v-select :model-value="task.type" :items="typeItems" :label="t('workflowEditor.taskTypeLabel')" :readonly="readonly || floor" data-testid="task-type" @update:model-value="(v: TemplateTask['type']) => emit('update', retype(task, v))" />
      <v-select :model-value="task.role" :items="roleItems" :label="t('workflowEditor.roleLabel')" :readonly="readonly || floor" data-testid="task-role" @update:model-value="(v: TemplateTask['role']) => set({ role: v })" />
    </div>
    <v-textarea :model-value="task.instructions.th" :label="t('workflowEditor.instructionsTh')" :readonly="readonly" rows="2" auto-grow maxlength="4000" @update:model-value="(v: string) => setText('instructions', 'th', v)" />
    <v-textarea :model-value="task.instructions.en" :label="t('workflowEditor.instructionsEn')" :readonly="readonly" rows="2" auto-grow maxlength="4000" @update:model-value="(v: string) => setText('instructions', 'en', v)" />
    <v-select
      :model-value="task.dependsOn"
      :items="dependItems"
      :label="t('workflowEditor.dependsOn')"
      :hint="t('workflowEditor.dependsOnHint')"
      persistent-hint
      multiple
      chips
      :readonly="readonly"
      :disabled="!dependItems.length"
      data-testid="task-depends"
      class="mb-3"
      @update:model-value="setDepends"
    />
    <v-select
      :model-value="task.inputs ?? []"
      :items="inputItems"
      :label="t('workflowEditor.inputs')"
      :hint="t('workflowEditor.inputsHint')"
      persistent-hint
      multiple
      chips
      :readonly="readonly"
      :disabled="!inputItems.length && !task.inputs?.length"
      data-testid="task-inputs"
      class="mb-3"
      @update:model-value="setInputs"
    />
    <v-select
      v-if="task.type === 'ai' || task.type === 'human'"
      :model-value="task.produces ?? null"
      :items="outputItems"
      :label="t('workflowEditor.produces')"
      :hint="t('workflowEditor.producesHint')"
      persistent-hint
      clearable
      :readonly="readonly"
      data-testid="task-produces"
      class="mb-3"
      @update:model-value="setProduces"
    />

    <WorkflowTaskViewEditor v-if="task.type !== 'ai'" :task="task" :readonly="readonly" @update="(n: TemplateTask) => emit('update', n)" />

    <template v-if="task.type === 'ai'">
      <v-select :model-value="task.capability" :items="capabilityItems" :label="t('workflowEditor.capabilityLabel')" :readonly="readonly" data-testid="task-capability" @update:model-value="setCapability" />
      <template v-if="task.capability === 'agent'">
        <v-select :model-value="task.agent?.preset" :items="presetItems" :label="t('workflowEditor.preset')" :readonly="readonly" data-testid="task-preset" @update:model-value="(v: string) => setAgent({ preset: v })" />
        <v-textarea :model-value="task.agent?.goal.th" :label="t('workflowEditor.goalTh')" :readonly="readonly" rows="2" auto-grow @update:model-value="(v: string) => setAgent({ goal: { ...(task.agent?.goal ?? task.title), th: v } })" />
        <v-textarea :model-value="task.agent?.goal.en" :label="t('workflowEditor.goalEn')" :readonly="readonly" rows="2" auto-grow @update:model-value="(v: string) => setAgent({ goal: { ...(task.agent?.goal ?? task.title), en: v } })" />
        <v-switch :model-value="task.agent?.web ?? true" :label="t('workflowEditor.web')" :readonly="readonly" color="primary" inset density="compact" hide-details class="mb-3" @update:model-value="(v: boolean | null) => setAgent({ web: !!v })" />
      </template>
      <v-select
        v-if="runnerBacked(task)"
        :model-value="task.fileTemplate ?? null"
        :items="fileItems"
        :label="t('workflowEditor.fileTemplate')"
        :hint="fileItems.length ? t('workflowEditor.fileTemplateHint') : t('workflowEditor.noFileTemplates')"
        persistent-hint
        clearable
        :readonly="readonly"
        data-testid="task-file-template"
        class="mb-3"
        @update:model-value="(v: string | null) => { const n = { ...task }; if (v) n.fileTemplate = v; else delete n.fileTemplate; emit('update', n) }"
      />
    </template>
    <v-switch
      v-if="task.type === 'human' && task.role !== 'REQUESTER'"
      :model-value="task.gate === 'test-deployment'"
      :label="t('workflowEditor.gate')"
      :readonly="readonly"
      color="primary"
      inset
      density="compact"
      hide-details
      @update:model-value="(v: boolean | null) => { const n = { ...task }; if (v) n.gate = 'test-deployment'; else delete n.gate; emit('update', n) }"
    />
    <v-select
      v-if="(task.type !== 'ai' && task.role !== 'REQUESTER') || (task.type === 'ai' && (!task.capability || task.capability === 'draft-text')) || task.workspace"
      :model-value="task.workspace ?? null"
      :items="workspaceItems"
      :label="t('workflowEditor.workspace')"
      :hint="t('workflowEditor.workspaceHint')"
      persistent-hint
      :readonly="readonly"
      density="compact"
      data-testid="task-workspace"
      class="mb-2"
      @update:model-value="(v: 'requirements' | 'design' | null) => { const n = { ...task }; if (v) n.workspace = v; else delete n.workspace; if (v !== 'requirements') delete n.aiDraft; emit('update', n) }"
    />
    <v-switch
      v-if="(task.workspace === 'requirements' && task.type !== 'ai') || task.aiDraft"
      :model-value="!!task.aiDraft"
      :label="t('workflowEditor.aiDraft')"
      :hint="t('workflowEditor.aiDraftHint')"
      persistent-hint
      :readonly="readonly"
      color="primary"
      inset
      density="compact"
      data-testid="task-ai-draft"
      class="mb-2"
      @update:model-value="(v: boolean | null) => { const n = { ...task }; if (v) n.aiDraft = true; else delete n.aiDraft; emit('update', n) }"
    />
    <v-switch
      v-if="task.type === 'approval'"
      :model-value="!!task.heldByBlockingDefects"
      :label="t('workflowEditor.held')"
      :readonly="readonly || floor"
      color="primary"
      inset
      density="compact"
      hide-details
      @update:model-value="(v: boolean | null) => { const n = { ...task }; if (v) n.heldByBlockingDefects = true; else delete n.heldByBlockingDefects; emit('update', n) }"
    />

    <v-select
      v-if="captureItems.length || task.capture"
      :model-value="task.capture ?? null"
      :items="captureItems"
      :label="t('capture.editor.label')"
      :hint="t('capture.editor.hint')"
      persistent-hint
      :readonly="readonly"
      prepend-inner-icon="mdi-book-plus-outline"
      data-testid="task-capture"
      class="mt-3"
      @update:model-value="setCapture"
    />

    <template v-if="task.role !== 'REQUESTER'">
      <div class="text-body-2 font-weight-medium mt-4 mb-2">{{ t('workflowEditor.sla') }}</div>
      <div class="grid-2">
        <v-text-field :model-value="task.sla?.respondMinutes ?? ''" type="number" min="1" :label="t('workflowEditor.respondMinutes')" :readonly="readonly" data-testid="task-sla-respond" @update:model-value="(v: string) => setSla('respondMinutes', String(v))" />
        <v-text-field :model-value="task.sla?.completeHours ?? ''" type="number" min="1" :label="t('workflowEditor.completeHours')" :readonly="readonly" @update:model-value="(v: string) => setSla('completeHours', String(v))" />
      </div>
    </template>

    <WorkflowSkipRules
      class="mt-2"
      :optional="!!task.optional"
      :rules="task.skipWhen ?? []"
      :disabled="readonly"
      :locked="floor"
      testid="task-skip"
      @update:optional="(v: boolean) => setRules(v, task.skipWhen ?? [])"
      @update:rules="(r: SkipRule[]) => setRules(!!task.optional || r.length > 0, r)"
    />

    <v-text-field
      v-model="keyDraft"
      class="mt-4"
      :label="t('workflowEditor.taskKey')"
      :hint="t('workflowEditor.taskKeyHint')"
      persistent-hint
      :readonly="readonly"
      density="compact"
      @blur="commitKey"
      @keydown.enter="commitKey"
    />
  </div>
</template>

<style scoped>
.grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--field-gap) 12px; }
@media (max-width: 599px) { .grid-2 { grid-template-columns: minmax(0, 1fr); } }
</style>
