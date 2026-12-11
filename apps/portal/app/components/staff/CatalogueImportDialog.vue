<script setup lang="ts">
import { CATALOGUE_SECTIONS, type CatalogueImportResult } from '@yoda/shared'
import { catalogueApplicable, parseBundle } from '~/utils/competency'
import { hrErrorKey } from '~/utils/staff'

/**
 * นำเข้าแคตตาล็อก (HR admins): a JSON bundle of competencies, tracks, a rubric version, a policy and skills. Checked
 * first (what each section creates, updates and leaves alone, and its errors), then written all or nothing. Rubric
 * versions arrive as drafts and skills as drafts waiting for approval. One command id per file: a retry writes once.
 */
const open = defineModel<boolean>({ required: true })
const emit = defineEmits<{ applied: [] }>()
const { t } = useI18n()
const api = useApi()

const file = ref<File | null>(null)
const bundle = ref<unknown>(null)
const result = ref<CatalogueImportResult | null>(null)
const busy = ref(false)
const error = ref('')
let commandId = ''

watch(open, (v) => {
  if (!v) return
  file.value = null
  bundle.value = null
  result.value = null
  error.value = ''
})

async function check() {
  if (!file.value) return
  busy.value = true
  error.value = ''
  try {
    bundle.value = parseBundle(await file.value.text())
    if (bundle.value === null) {
      error.value = t('staff.catalogue.import.notJson')
      return
    }
    result.value = await api<CatalogueImportResult>('/hr/catalogue/import', { method: 'POST', body: { bundle: bundle.value, dryRun: true } })
    commandId = crypto.randomUUID()
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    busy.value = false
  }
}

async function apply() {
  busy.value = true
  error.value = ''
  try {
    result.value = await api<CatalogueImportResult>('/hr/catalogue/import', { method: 'POST', body: { bundle: bundle.value, dryRun: false, commandId } })
    if (result.value.applied) emit('applied')
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog v-model="open" size="editor" :busy="busy" :dirty="!!result && !result.applied" data-testid="catalogue-import-dialog">
    <template #title>{{ t('staff.catalogue.import.title') }}</template>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
    <template v-if="!result || result.fileError">
      <p class="text-body-2 mb-4">{{ t('staff.catalogue.import.hint') }}</p>
      <v-alert v-if="result?.fileError" type="error" variant="tonal" density="compact" class="mb-3">{{ t(`staff.catalogue.import.fileError.${result.fileError}`) }}</v-alert>
      <v-file-input v-model="file" accept=".json,application/json" :label="t('staff.catalogue.import.file')" prepend-icon="" prepend-inner-icon="mdi-code-json" show-size data-testid="catalogue-import-file" />
    </template>
    <template v-else>
      <v-alert v-if="result.applied" type="success" variant="tonal" density="compact" class="mb-3" data-testid="catalogue-import-applied">{{ t('staff.catalogue.import.applied') }}</v-alert>
      <v-alert v-else-if="result.errors.length" type="warning" variant="tonal" density="compact" class="mb-3">{{ t('staff.catalogue.import.hasErrors') }}</v-alert>
      <v-table density="compact" class="mb-3" data-testid="catalogue-import-counts">
        <thead>
          <tr><th>{{ t('staff.catalogue.import.section') }}</th><th class="text-right">{{ t('staff.import.count.create') }}</th><th class="text-right">{{ t('staff.import.count.update') }}</th><th class="text-right">{{ t('staff.import.count.unchanged') }}</th><th class="text-right">{{ t('staff.import.count.error') }}</th></tr>
        </thead>
        <tbody>
          <tr v-for="s in CATALOGUE_SECTIONS" :key="s">
            <td>{{ t(`staff.catalogue.import.sections.${s}`) }}</td>
            <td class="text-right">{{ result.counts[s].create }}</td>
            <td class="text-right">{{ result.counts[s].update }}</td>
            <td class="text-right">{{ result.counts[s].unchanged }}</td>
            <td class="text-right" :class="{ 'text-error': result.counts[s].error }">{{ result.counts[s].error }}</td>
          </tr>
        </tbody>
      </v-table>
      <div v-for="(e, i) in result.errors" :key="i" class="text-body-2 text-error" data-testid="catalogue-import-error">
        {{ t(`staff.catalogue.import.sections.${e.section}`) }}<template v-if="e.index >= 0"> #{{ e.index + 1 }}</template>: {{ t(`staff.catalogue.import.error.${e.code}`, { value: e.value ?? '' }) }}
      </div>
    </template>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="open = false">{{ t(result?.applied ? 'common.close' : 'common.cancel') }}</v-btn>
      <v-btn v-if="!result || result.fileError" color="primary" variant="flat" :loading="busy" :disabled="!file" data-testid="catalogue-import-check" @click="check">{{ t('staff.import.check') }}</v-btn>
      <template v-else-if="!result.applied">
        <v-btn variant="text" :disabled="busy" @click="result = null">{{ t('staff.import.another') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!catalogueApplicable(result)" data-testid="catalogue-import-apply" @click="apply">{{ t('staff.catalogue.import.apply') }}</v-btn>
      </template>
    </template>
  </AppDialog>
</template>
