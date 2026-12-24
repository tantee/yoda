<script setup lang="ts">
import type { Repo, WorkItemDetail } from '@yoda/shared'

/** A new work item from one issue of a linked repository, chosen by its number (the project's นำเข้า menu). */
const props = defineProps<{ modelValue: boolean; projectId: string }>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; created: [WorkItemDetail] }>()
const { t } = useI18n()
const api = useApi()

const repos = ref<Repo[]>([])
const repoId = ref<string | null>(null)
const number = ref('')
const error = ref('')
const busy = ref(false)
const iid = computed(() => (/^\d+$/.test(number.value.trim()) ? Number(number.value.trim()) : null))

watch(() => props.modelValue, async (open) => {
  if (!open) return
  number.value = ''
  error.value = ''
  try {
    repos.value = await api<Repo[]>(`/projects/${props.projectId}/repos`)
    if (!repos.value.some(r => r.id === repoId.value)) repoId.value = repos.value[0]?.id ?? null
  } catch (e) {
    error.value = t(errorKey(e))
  }
}, { immediate: true })

async function submit() {
  if (!repoId.value || !iid.value || busy.value) return
  error.value = ''
  busy.value = true
  try {
    const item = await api<WorkItemDetail>(`/projects/${props.projectId}/import-issue`, { method: 'POST', body: { repoId: repoId.value, issueIid: iid.value } })
    emit('update:modelValue', false)
    emit('created', item)
  } catch (e) {
    error.value = (e as { data?: { error?: string } })?.data?.error === 'invalid_state' ? t('gitlab.import.duplicate') : t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog
    :model-value="modelValue"
    :title="t('gitlab.import.title')"
    size="form"
    :busy="busy"
    :dirty="!!number.trim()"
    data-testid="import-issue-dialog"
    @update:model-value="emit('update:modelValue', $event)"
  >
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4" data-testid="import-error">{{ error }}</v-alert>
    <v-select v-model="repoId" :items="repos" item-title="pathWithNamespace" item-value="id" :label="t('gitlab.import.repo')" hide-details data-testid="import-repo" />
    <v-text-field v-model="number" :label="t('gitlab.import.issueIid')" prefix="#" inputmode="numeric" hide-details autofocus data-testid="import-iid" @keydown.enter="submit" />
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :disabled="!repoId || !iid" :loading="busy" data-testid="import-submit" @click="submit">{{ t('gitlab.import.submit') }}</v-btn>
    </template>
  </AppDialog>
</template>
