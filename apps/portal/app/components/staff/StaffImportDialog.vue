<script setup lang="ts">
import { STAFF_CSV_COLUMNS, STAFF_IMPORT_MAX_ROWS, type StaffImportResult } from '@yoda/shared'
import { hrErrorKey, importApplicable, importRowsToShow } from '~/utils/staff'

/**
 * นำเข้า CSV (HR admins): the file is checked first (a dry run shows every row's changes and errors), then written
 * all or nothing. The same file applied twice (a retry) is written once: the apply carries one command id.
 */
const open = defineModel<boolean>({ required: true })
const emit = defineEmits<{ applied: [] }>()
const { t } = useI18n()
const api = useApi()

const file = ref<File | null>(null)
const csv = ref('')
const result = ref<StaffImportResult | null>(null)
const busy = ref(false)
const error = ref('')
let commandId = ''

watch(open, (v) => {
  if (!v) return
  file.value = null
  csv.value = ''
  result.value = null
  error.value = ''
})

async function check() {
  if (!file.value) return
  busy.value = true
  error.value = ''
  try {
    csv.value = await file.value.text()
    result.value = await api<StaffImportResult>('/hr/import', { method: 'POST', body: { csv: csv.value, dryRun: true } })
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
    const r = await api<StaffImportResult>('/hr/import', { method: 'POST', body: { csv: csv.value, dryRun: false, commandId } })
    result.value = r
    if (r.applied) emit('applied')
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    busy.value = false
  }
}

const rows = computed(() => (result.value ? importRowsToShow(result.value) : []))
const fieldLabel = (f: string) => t(`staff.import.field.${f}`)
</script>

<template>
  <AppDialog v-model="open" size="editor" :busy="busy" :dirty="!!result && !result.applied" data-testid="staff-import-dialog">
    <template #title>{{ t('staff.import.title') }}</template>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
    <template v-if="!result || result.fileError">
      <p class="text-body-2 mb-2">{{ t('staff.import.hint', { max: STAFF_IMPORT_MAX_ROWS }) }}</p>
      <p class="text-caption text-medium-emphasis mb-4"><code>{{ STAFF_CSV_COLUMNS.join(',') }}</code></p>
      <v-alert v-if="result?.fileError" type="error" variant="tonal" density="compact" class="mb-3" data-testid="staff-import-file-error">{{ t(`staff.import.fileError.${result.fileError}`, { max: STAFF_IMPORT_MAX_ROWS }) }}</v-alert>
      <v-file-input v-model="file" accept=".csv,text/csv" :label="t('staff.import.file')" prepend-icon="" prepend-inner-icon="mdi-file-delimited-outline" show-size data-testid="staff-import-file" />
    </template>
    <template v-else>
      <v-alert v-if="result.applied" type="success" variant="tonal" density="compact" class="mb-3" data-testid="staff-import-applied">{{ t('staff.import.applied') }}</v-alert>
      <v-alert v-else-if="result.counts.error" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="staff-import-has-errors">{{ t('staff.import.hasErrors') }}</v-alert>
      <div class="staff-import-counts mb-3" data-testid="staff-import-counts">
        <span><strong>{{ result.counts.create }}</strong> {{ t('staff.import.count.create') }}</span>
        <span><strong>{{ result.counts.update }}</strong> {{ t('staff.import.count.update') }}</span>
        <span><strong>{{ result.counts.unchanged }}</strong> {{ t('staff.import.count.unchanged') }}</span>
        <span :class="{ 'text-error': result.counts.error }"><strong>{{ result.counts.error }}</strong> {{ t('staff.import.count.error') }}</span>
        <span v-if="result.newUnits.length">{{ t('staff.import.newUnits', { codes: result.newUnits.join(', ') }) }}</span>
      </div>
      <v-table v-if="rows.length" density="compact" class="staff-import-rows">
        <thead><tr><th>{{ t('staff.import.line') }}</th><th>{{ t('staff.field.employeeId') }}</th><th>{{ t('staff.import.outcome') }}</th><th>{{ t('staff.import.details') }}</th></tr></thead>
        <tbody>
          <tr v-for="r in rows" :key="r.line" :class="{ 'staff-import-rows--error': r.outcome === 'error' }" data-testid="staff-import-row">
            <td>{{ r.line }}</td>
            <td>{{ r.employeeId || '–' }}</td>
            <td><v-chip size="x-small" variant="tonal" :color="r.outcome === 'error' ? 'error' : r.outcome === 'create' ? 'success' : 'primary'">{{ t(`staff.import.count.${r.outcome}`) }}</v-chip></td>
            <td>
              <div v-for="(e, i) in r.errors" :key="`e${i}`" class="text-error">{{ t(`staff.import.error.${e.code}`, { value: e.value ?? '' }) }}</div>
              <div v-for="c in r.changes" :key="c.field">{{ fieldLabel(c.field) }}: <span class="text-medium-emphasis">{{ c.before ?? '–' }}</span> → {{ c.after ?? '–' }}</div>
            </td>
          </tr>
        </tbody>
      </v-table>
    </template>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="open = false">{{ t(result?.applied ? 'common.close' : 'common.cancel') }}</v-btn>
      <v-btn v-if="!result || result.fileError" color="primary" variant="flat" :loading="busy" :disabled="!file" data-testid="staff-import-check" @click="check">{{ t('staff.import.check') }}</v-btn>
      <template v-else-if="!result.applied">
        <v-btn variant="text" :disabled="busy" @click="result = null">{{ t('staff.import.another') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!importApplicable(result)" data-testid="staff-import-apply" @click="apply">{{ t('staff.import.apply', { n: result.counts.create + result.counts.update }) }}</v-btn>
      </template>
    </template>
  </AppDialog>
</template>

<style scoped>
.staff-import-counts { display: flex; flex-wrap: wrap; gap: 4px 20px; }
.staff-import-rows--error > td { background: rgba(var(--v-theme-error), .06); }
</style>
