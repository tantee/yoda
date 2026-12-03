<script setup lang="ts">
import { WorkflowKey, type WorkflowDetail } from '@yoda/shared'
import { customKey, slugKey } from '~/utils/workflowEditor'

/**
 * Clone a workflow, start a new one, or import a file (workflow customization §6.2, §6.7). The copy lands as a draft
 * in the department (admins) or a project (its PMs and admins); keys are unique everywhere.
 */
const props = defineProps<{
  modelValue: boolean
  mode: 'clone' | 'new' | 'import'
  /** Clone: the workflow copied, and its Thai name. */
  source?: { key: string; name: string; scope: string; projectId: string | null } | null
  /** Projects `me` may add workflows to (PM or admin), and whether the department is offered. */
  projects: { id: string; name: string }[]
  canDepartment: boolean
  /** Preselected project (the list's filter). */
  projectId?: string | null
}>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; created: [WorkflowDetail] }>()
const { t } = useI18n()
const api = useApi()

const scope = ref<'department' | 'project'>('project')
const project = ref<string | null>(null)
const nameTh = ref('')
const nameEn = ref('')
const key = ref('')
const keyTouched = ref(false)
const file = ref<File | null>(null)
const busy = ref(false)
const error = ref('')

const scopeItems = computed(() => [
  ...(props.canDepartment && props.source?.scope !== 'project' ? [{ value: 'department', title: t('workflowEditor.scope.department') }] : []),
  { value: 'project', title: t('workflowEditor.scope.project') },
])
const projectItems = computed(() => props.projects
  .filter(p => props.source?.scope !== 'project' || p.id === props.source.projectId)
  .map(p => ({ value: p.id, title: p.name })))

watch(() => props.modelValue, (open) => {
  if (!open) return
  error.value = ''
  file.value = null
  keyTouched.value = false
  scope.value = props.canDepartment && !props.projects.length ? 'department' : 'project'
  project.value = props.source?.scope === 'project' ? props.source.projectId : (props.projectId ?? projectItems.value[0]?.value ?? null)
  nameTh.value = props.source ? `${props.source.name} (${t('workflowEditor.copy')})` : ''
  nameEn.value = ''
  key.value = props.source ? customKey(`${props.source.key}-copy`) : ''
})
watch(nameEn, (v) => {
  if (!keyTouched.value && props.mode === 'new') key.value = customKey(slugKey(v, 'workflow'))
})

const keyOk = computed(() => WorkflowKey.safeParse(key.value).success)
const canSubmit = computed(() =>
  keyOk.value
  && (scope.value === 'department' || !!project.value)
  && (props.mode === 'import' ? !!file.value : !!nameTh.value.trim()),
)
const title = computed(() => t(`workflowEditor.create.${props.mode}Title`))

async function submit() {
  if (!canSubmit.value) return
  busy.value = true
  error.value = ''
  const where = { scope: scope.value, ...(scope.value === 'project' ? { projectId: project.value } : {}), key: key.value }
  const name = { th: nameTh.value.trim(), en: nameEn.value.trim() || nameTh.value.trim() }
  try {
    let detail: WorkflowDetail
    if (props.mode === 'import') {
      let parsed: unknown
      try {
        parsed = JSON.parse(await file.value!.text())
      } catch {
        error.value = t('workflowEditor.create.badFile')
        return
      }
      detail = await api<WorkflowDetail>('/workflows/import', { method: 'POST', body: { ...where, file: parsed } })
    } else if (props.mode === 'clone') {
      detail = await api<WorkflowDetail>(`/workflows/${props.source!.key}/clone`, { method: 'POST', body: { ...where, name } })
    } else {
      detail = await api<WorkflowDetail>('/workflows', { method: 'POST', body: { ...where, name } })
    }
    emit('update:modelValue', false)
    emit('created', detail)
  } catch (e) {
    error.value = workflowErrorText(e, t)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog
    :model-value="modelValue"
    :title="title"
    :busy="busy"
    :dirty="!!nameTh || !!file"
    data-testid="workflow-create-dialog"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <p v-if="mode === 'clone'" class="text-body-2 mb-4">{{ t('workflowEditor.create.cloneHint', { name: source?.name ?? '' }) }}</p>
    <p v-else-if="mode === 'import'" class="text-body-2 mb-4">{{ t('workflowEditor.create.importHint') }}</p>
    <p v-else class="text-body-2 mb-4">{{ t('workflowEditor.create.newHint') }}</p>
    <v-radio-group v-if="scopeItems.length > 1" v-model="scope" inline hide-details class="mb-2" data-testid="workflow-create-scope">
      <v-radio v-for="s in scopeItems" :key="s.value" :value="s.value" :label="s.title" color="primary" />
    </v-radio-group>
    <v-select
      v-if="scope === 'project'"
      v-model="project"
      :items="projectItems"
      :label="t('workflowEditor.create.project')"
      data-testid="workflow-create-project"
    />
    <v-file-input
      v-if="mode === 'import'"
      v-model="file"
      accept="application/json,.json"
      :label="t('workflowEditor.create.file')"
      prepend-icon=""
      prepend-inner-icon="mdi-file-upload-outline"
      data-testid="workflow-create-file"
    />
    <template v-else>
      <v-text-field v-model="nameTh" :label="t('workflowEditor.nameTh')" maxlength="120" autofocus data-testid="workflow-create-name-th" />
      <v-text-field v-model="nameEn" :label="t('workflowEditor.nameEn')" maxlength="120" data-testid="workflow-create-name-en" />
    </template>
    <v-text-field
      v-model="key"
      :label="t('workflowEditor.key')"
      :hint="t('workflowEditor.keyHint')"
      persistent-hint
      :error-messages="key && !keyOk ? [t('workflowEditor.keyInvalid')] : []"
      data-testid="workflow-create-key"
      @update:model-value="keyTouched = true"
    />
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-3" data-testid="workflow-create-error">{{ error }}</v-alert>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :disabled="!canSubmit" :loading="busy" data-testid="workflow-create-confirm" @click="submit">
        {{ t(`workflowEditor.create.${mode}Action`) }}
      </v-btn>
    </template>
  </AppDialog>
</template>
