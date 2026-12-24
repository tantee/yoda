<script setup lang="ts">
import MissingFields from '~/components/MissingFields.vue'
import type { InfraImportResult } from '@yoda/shared'
import { parseInfraImport } from '~/utils/infra'

/** A prepared list for one project (CSV or JSON), pasted or read from a file. Same names update hand-entered assets. */
const props = defineProps<{ modelValue: boolean; projectId: string }>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; imported: [] }>()

const { t } = useI18n()
const api = useApi()
const text = ref('')
const error = ref('')
const busy = ref(false)
const result = ref<InfraImportResult | null>(null)

const SAMPLE = 'kind,name,environment,ip,ramGb,os\nvm,appt-test-01,test,10.0.0.5,8,ubuntu-24.04\ndatabase,appt-test-db,test,,,'

watch(() => props.modelValue, (open) => {
  if (!open) return
  text.value = ''
  error.value = ''
  result.value = null
})

const parsed = computed(() => (text.value.trim() ? parseInfraImport(text.value, props.projectId) : null))
/** Text that cannot be read is explained by `summary` under the field. */
const missing = computed(() => (text.value.trim() || result.value ? [] : [t('infra.import.missingList')]))
const summary = computed(() => {
  const p = parsed.value
  if (!p) return ''
  if (!p.body) return p.format === 'json' ? t('infra.import.badJson') : t('infra.import.nothing')
  const n = p.body.assets.length
  return p.errors.length ? t('infra.import.readWithErrors', { n, lines: p.errors.join(', ') }) : t('infra.import.read', { n })
})

async function onFile(files: File | File[] | null) {
  const f = Array.isArray(files) ? files[0] : files
  if (f) text.value = await f.text()
}

async function run() {
  const body = parsed.value?.body
  if (!body || busy.value) return
  busy.value = true
  error.value = ''
  try {
    result.value = await api<InfraImportResult>('/infra/import', { method: 'POST', body })
    emit('imported')
  } catch (e) {
    const code = (e as { data?: { error?: string } }).data?.error
    error.value = code === 'secret_value' ? t('infra.dialog.secretRefused') : t(errorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog :model-value="modelValue" :title="t('infra.import.title')" size="editor" :busy="busy" :dirty="!!text.trim() && !result" data-testid="infra-import-dialog" @update:model-value="(v: boolean) => emit('update:modelValue', v)">
    <p class="text-body-2 mb-2">{{ t('infra.import.intro') }}</p>
    <pre class="sample text-caption mb-4">{{ SAMPLE }}</pre>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4">{{ error }}</v-alert>
    <v-alert v-if="result" type="success" variant="tonal" density="compact" class="mb-4" data-testid="infra-import-result">
      {{ t('infra.import.done', { created: result.created, updated: result.updated, links: result.links }) }}
      <div v-if="result.skipped.length" class="text-caption mt-1">{{ t('infra.import.skipped', { names: result.skipped.join(', ') }) }}</div>
    </v-alert>
    <v-file-input :label="t('infra.import.file')" accept=".csv,.json,text/csv,application/json" prepend-icon="mdi-file-upload-outline" class="mb-2" @update:model-value="onFile" />
    <v-textarea v-model="text" :label="t('infra.import.paste')" rows="8" spellcheck="false" class="mono" data-testid="infra-import-text" />
    <p v-if="summary" class="text-caption text-medium-emphasis" data-testid="infra-import-summary">{{ summary }}</p>
    <template #start><MissingFields id="infra-import-list-missing" :items="missing" /></template>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ result ? t('common.close') : t('common.cancel') }}</v-btn>
      <v-btn v-if="!result" color="primary" :aria-describedby="missing.length ? 'infra-import-list-missing' : undefined" :disabled="!parsed?.body" :loading="busy" data-testid="infra-import-run" @click="run">{{ t('infra.import.run') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.sample { background: rgb(var(--v-theme-surface-variant), .35); padding: 8px 12px; border-radius: 6px; overflow-x: auto; white-space: pre; }
.mono :deep(textarea) { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .8125rem; }
</style>
