<script setup lang="ts">
import { CUTOVER_SECTIONS, type CutoverResult } from '@yoda/shared'
import { parseBundle } from '~/utils/competency'
import { cutoverApplicable } from '~/utils/planning'
import { hrErrorKey } from '~/utils/staff'

/**
 * นำเข้าข้อมูลจากระบบเดิม (cut-over, D19; HR admins): a `yoda-staff-bundle` JSON file of plans, expectations, IDPs,
 * certifications and exam history, after the staff CSV and the catalogue. Checked first; written all or nothing,
 * only with no error; what Yoda already holds is never overwritten (a conflict). One command id per file.
 */
const open = defineModel<boolean>({ required: true })
const emit = defineEmits<{ applied: [] }>()
const { t } = useI18n()
const api = useApi()

const file = ref<File | null>(null)
const bundle = ref<unknown>(null)
const result = ref<CutoverResult | null>(null)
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
    result.value = await api<CutoverResult>('/hr/cutover/import', { method: 'POST', body: { bundle: bundle.value, dryRun: true } })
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
    result.value = await api<CutoverResult>('/hr/cutover/import', { method: 'POST', body: { bundle: bundle.value, dryRun: false, commandId } })
    if (result.value.applied) emit('applied')
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog v-model="open" size="editor" :busy="busy" :dirty="!!result && !result.applied" data-testid="cutover-dialog">
    <template #title>{{ t('staff.cutover.title') }}</template>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
    <template v-if="!result || result.fileError">
      <p class="text-body-2 mb-4">{{ t('staff.cutover.hint') }}</p>
      <v-alert v-if="result?.fileError" type="error" variant="tonal" density="compact" class="mb-3">{{ t(`staff.cutover.fileError.${result.fileError}`) }}</v-alert>
      <v-file-input v-model="file" accept=".json,application/json" :label="t('staff.catalogue.import.file')" prepend-icon="" prepend-inner-icon="mdi-code-json" show-size data-testid="cutover-file" />
    </template>
    <template v-else>
      <v-alert v-if="result.applied" type="success" variant="tonal" density="compact" class="mb-3" data-testid="cutover-applied">{{ t('staff.cutover.applied') }}</v-alert>
      <v-alert v-else-if="result.errors.length" type="warning" variant="tonal" density="compact" class="mb-3">{{ t('staff.catalogue.import.hasErrors') }}</v-alert>
      <p class="text-body-2 mb-2" data-testid="cutover-people">{{ t('staff.cutover.people', result.people) }}</p>
      <v-table density="compact" class="mb-3" data-testid="cutover-counts">
        <thead>
          <tr>
            <th>{{ t('staff.catalogue.import.section') }}</th>
            <th class="text-right">{{ t('staff.import.count.create') }}</th>
            <th class="text-right">{{ t('staff.import.count.unchanged') }}</th>
            <th class="text-right">{{ t('staff.cutover.conflict') }}</th>
            <th class="text-right">{{ t('staff.import.count.error') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="s in CUTOVER_SECTIONS" :key="s">
            <td>{{ t(`staff.cutover.sections.${s}`) }}</td>
            <td class="text-right">{{ result.counts[s].create }}</td>
            <td class="text-right">{{ result.counts[s].unchanged }}</td>
            <td class="text-right" :class="{ 'text-warning': result.counts[s].conflict }">{{ result.counts[s].conflict }}</td>
            <td class="text-right" :class="{ 'text-error': result.counts[s].error }">{{ result.counts[s].error }}</td>
          </tr>
        </tbody>
      </v-table>
      <div v-for="(e, i) in result.errors" :key="`e${i}`" class="text-body-2 text-error" data-testid="cutover-error">
        {{ t(`staff.cutover.sections.${e.section}`) }}<template v-if="e.index >= 0"> #{{ e.index + 1 }}</template>: {{ t(`staff.cutover.error.${e.code}`, { value: e.value ?? '' }) }}
      </div>
      <div v-for="(c, i) in result.conflicts" :key="`c${i}`" class="text-body-2 text-warning" data-testid="cutover-conflict">
        {{ t(`staff.cutover.sections.${c.section}`) }} #{{ c.index + 1 }}: {{ t(`staff.cutover.error.${c.code}`, { value: '' }) }}
      </div>
    </template>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="open = false">{{ t(result?.applied ? 'common.close' : 'common.cancel') }}</v-btn>
      <v-btn v-if="!result || result.fileError" color="primary" variant="flat" :loading="busy" :disabled="!file" data-testid="cutover-check" @click="check">{{ t('staff.import.check') }}</v-btn>
      <template v-else-if="!result.applied">
        <v-btn variant="text" :disabled="busy" @click="result = null">{{ t('staff.import.another') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!cutoverApplicable(result)" data-testid="cutover-apply" @click="apply">{{ t('staff.cutover.apply') }}</v-btn>
      </template>
    </template>
  </AppDialog>
</template>
