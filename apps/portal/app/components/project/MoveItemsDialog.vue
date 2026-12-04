<script setup lang="ts">
import type { MoveWorkItemsResult, ProjectListItem, WorkItem } from '@yoda/shared'

/**
 * Move work items of the shared space (งานส่วนกลาง) to a project (1.43.0): one the person works in, or, for an
 * administrator, a new project created from them. The core checks each item's workflow against the target and moves
 * all or none; a refusal names the item and what to do.
 */
const props = defineProps<{
  modelValue: boolean
  /** The shared space. */
  projectId: string
  /** Its active items to choose from. */
  items: WorkItem[]
  /** Items ticked when the dialog opens (the work item page passes its own). */
  preselected?: string[]
}>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; moved: [MoveWorkItemsResult] }>()

const { t } = useI18n()
const { me } = useMe()
const api = useApi()

const picked = ref<string[]>([])
const mode = ref<'existing' | 'new'>('existing')
const targetId = ref<string | null>(null)
const name = ref('')
const description = ref('')
const reason = ref('')
const projects = ref<ProjectListItem[] | null>(null)
const error = ref('')
const busy = ref(false)

const targets = computed(() => (projects.value ?? []).filter(p => p.kind !== 'shared' && p.status === 'active').map(p => ({ title: p.name, value: p.id })))
const canSubmit = computed(() => picked.value.length > 0 && (mode.value === 'existing' ? !!targetId.value : !!name.value.trim()))

watch(() => props.modelValue, (open) => {
  if (!open) return
  picked.value = props.preselected?.length ? [...props.preselected] : []
  mode.value = 'existing'
  targetId.value = null
  name.value = ''
  description.value = ''
  reason.value = ''
  error.value = ''
  api<ProjectListItem[]>('/projects').then((list) => { projects.value = list }).catch(() => { projects.value = [] })
}, { immediate: true })

function refusal(e: unknown): string {
  const data = (e as { data?: { error?: string; reason?: string; workItemId?: string; missing?: string[] } })?.data
  const code = data?.reason ?? data?.error
  const title = props.items.find(w => w.id === data?.workItemId)?.title ?? ''
  const key = `move.errors.${code}`
  return code && t(key) !== key ? t(key, { title, missing: (data?.missing ?? []).join(', ') }) : t(errorKey(e))
}

async function submit() {
  if (!canSubmit.value) return
  busy.value = true
  error.value = ''
  try {
    const body = mode.value === 'existing'
      ? { workItemIds: picked.value, projectId: targetId.value, reason: reason.value }
      : { workItemIds: picked.value, newProject: { name: name.value.trim(), description: description.value }, reason: reason.value }
    const result = await api<MoveWorkItemsResult>(`/projects/${props.projectId}/move-items`, { method: 'POST', body })
    emit('update:modelValue', false)
    emit('moved', result)
  } catch (e) {
    error.value = refusal(e)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog
    :model-value="modelValue"
    :title="t('move.title')"
    :busy="busy"
    :dirty="!!reason.trim() || !!name.trim()"
    data-testid="move-dialog"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <p class="text-body-2 text-medium-emphasis mb-3">{{ t('move.intro') }}</p>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="move-error">{{ error }}</v-alert>

    <fieldset class="move-field mb-3">
      <legend class="text-body-2 mb-1">{{ t('move.items') }}</legend>
      <p v-if="!items.length" class="text-body-2 text-medium-emphasis mb-0">{{ t('move.noItems') }}</p>
      <div class="move-items">
        <v-checkbox
          v-for="w in items"
          :key="w.id"
          v-model="picked"
          :value="w.id"
          :label="w.title"
          hide-details
          density="compact"
          :data-testid="`move-item-${w.id}`"
        />
      </div>
    </fieldset>

    <v-radio-group v-model="mode" :label="t('move.target')" hide-details class="mb-2" data-testid="move-mode">
      <v-radio value="existing" :label="t('move.existing')" data-testid="move-mode-existing" />
      <v-radio v-if="me?.isAdmin" value="new" :label="t('move.new')" data-testid="move-mode-new" />
    </v-radio-group>

    <v-autocomplete
      v-if="mode === 'existing'"
      v-model="targetId"
      :items="targets"
      :loading="projects === null"
      :label="t('move.project')"
      class="mb-3"
      data-testid="move-target"
    />
    <template v-else>
      <v-text-field v-model="name" :label="t('move.name')" :hint="t('move.newHint')" persistent-hint class="mb-3" data-testid="move-name" />
      <v-textarea v-model="description" :label="t('move.description')" rows="2" class="mb-3" />
    </template>
    <v-textarea v-model="reason" :label="t('move.reason')" rows="2" data-testid="move-reason" />

    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" :disabled="!canSubmit" data-testid="move-submit" @click="submit">{{ t('move.submit') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.move-field { border: 0; padding: 0; margin: 0; }
.move-items { max-height: 220px; overflow-y: auto; }
</style>
