<script setup lang="ts">
import type { RequestTriageSettings } from '@yoda/shared'
import { errorParams } from '~/utils/errors'

/**
 * Request triage phase B (docs/design/request-triage.md §6, §8.1), admins: the department's labels (every project's
 * requests may carry them) and the similarity thresholds of the duplicate search.
 */
const { t } = useI18n()
const api = useApi()
const settings = ref<RequestTriageSettings | null>(null)
const likely = ref('')
const similar = ref('')
const busy = ref(false)
const error = ref('')
const saved = ref(false)
onMounted(async () => {
  settings.value = await api<RequestTriageSettings>('/admin/request-triage')
  likely.value = String(settings.value.similarity.likely)
  similar.value = String(settings.value.similarity.similar)
})
const valid = computed(() => {
  const l = Number(likely.value)
  const s = Number(similar.value)
  return l >= 0.5 && l <= 1 && s >= 0.5 && s <= 1 && s <= l
})
async function save() {
  busy.value = true
  error.value = ''
  saved.value = false
  try {
    settings.value = await api<RequestTriageSettings>('/admin/request-triage', { method: 'PUT', body: { similarity: { likely: Number(likely.value), similar: Number(similar.value) } } })
    saved.value = true
  } catch (e) {
    error.value = t(errorKey(e), errorParams(e, t))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div data-testid="admin-request-triage">
    <PageHeader :title="t('triage.admin.title')" />
    <p class="text-body-2 text-medium-emphasis mb-4">{{ t('triage.admin.intro') }}</p>
    <v-card class="pa-4 mb-4">
      <TriageSettings :project-id="null" :can-manage="true" />
    </v-card>
    <v-card class="pa-4">
      <div class="text-body-2 font-weight-medium">{{ t('triage.admin.similarity') }}</div>
      <p class="text-caption text-medium-emphasis mb-3">{{ t('triage.admin.similarityHelp') }}</p>
      <SkeletonList v-if="!settings" :rows="1" />
      <div v-else class="d-flex flex-wrap ga-3 align-start">
        <v-text-field v-model="likely" :label="t('triage.admin.likely')" type="number" step="0.01" min="0.5" max="1" density="compact" style="max-width: 200px" data-testid="triage-likely" />
        <v-text-field v-model="similar" :label="t('triage.admin.similar')" type="number" step="0.01" min="0.5" max="1" density="compact" style="max-width: 200px" data-testid="triage-similar-threshold" />
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!valid" data-testid="triage-thresholds-save" @click="save">{{ t('common.save') }}</v-btn>
      </div>
      <v-alert v-if="!valid && settings" type="warning" variant="tonal" density="compact">{{ t('triage.admin.invalid') }}</v-alert>
      <v-alert v-if="error" type="error" variant="tonal" density="compact">{{ error }}</v-alert>
      <span v-if="saved" class="text-caption text-success">{{ t('triage.admin.saved') }}</span>
    </v-card>
  </div>
</template>
