<script setup lang="ts">
import type { CycleDetail } from '@yoda/shared'
import { timelineRows, timelineToPublish } from '~/utils/competency'
import { hrErrorKey } from '~/utils/staff'

/**
 * เผยแพร่ตารางเวลา (HR admins): the dates of the cycle's phases. Each publish is a new revision (the earlier ones stay
 * in the history); every publish after the first needs a reason. Dates are Asia/Bangkok, both days included.
 */
const open = defineModel<boolean>({ required: true })
const props = defineProps<{ cycle: CycleDetail }>()
const emit = defineEmits<{ published: [CycleDetail] }>()
const { t } = useI18n()
const api = useApi()

const rows = ref(timelineRows([]))
const reason = ref('')
const busy = ref(false)
const error = ref('')
watch(open, (v) => {
  if (!v) return
  rows.value = timelineRows(props.cycle.phases)
  reason.value = ''
  error.value = ''
})
const first = computed(() => props.cycle.timelineRevision === 0)
const check = computed(() => timelineToPublish(rows.value))
const problem = computed(() => ('problem' in check.value ? check.value : null))

async function publish() {
  if (!('phases' in check.value)) return
  busy.value = true
  error.value = ''
  try {
    const out = await api<CycleDetail>(`/hr/cycles/${props.cycle.id}/timeline`, { method: 'POST', body: { version: props.cycle.version, phases: check.value.phases, reason: reason.value.trim() } })
    emit('published', out)
    open.value = false
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog v-model="open" size="editor" :busy="busy" dirty data-testid="timeline-dialog">
    <template #title>{{ t('staff.cycle.timelineTitle', { cycle: cycle.label }) }}</template>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
    <p class="text-body-2 text-medium-emphasis mb-3">{{ t(first ? 'staff.cycle.timelineFirst' : 'staff.cycle.timelineAgain') }}</p>
    <v-table density="compact" class="mb-3">
      <thead><tr><th>{{ t('staff.cycle.phaseCol') }}</th><th>{{ t('staff.cycle.opens') }}</th><th>{{ t('staff.cycle.closes') }}</th></tr></thead>
      <tbody>
        <tr v-for="r in rows" :key="r.phase" data-testid="timeline-row">
          <td><v-checkbox v-model="r.on" :label="t(`staff.cycle.phase.${r.phase}`)" density="compact" hide-details /></td>
          <td><v-text-field v-model="r.opensOn" type="date" density="compact" hide-details :disabled="!r.on" :aria-label="t('staff.cycle.opens')" /></td>
          <td><v-text-field v-model="r.closesOn" type="date" density="compact" hide-details :disabled="!r.on" :aria-label="t('staff.cycle.closes')" /></td>
        </tr>
      </tbody>
    </v-table>
    <v-alert v-if="problem && problem.problem !== 'none'" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="timeline-problem">{{ t(`staff.cycle.problem.${problem.problem}`, { phase: problem.phase ? t(`staff.cycle.phase.${problem.phase}`) : '' }) }}</v-alert>
    <v-text-field v-model="reason" :label="t('staff.cycle.reason')" :hint="first ? t('staff.cycle.reasonOptional') : t('staff.cycle.reasonRequired')" persistent-hint data-testid="timeline-reason" />
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="open = false">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" :disabled="!!problem || (!first && !reason.trim())" data-testid="timeline-publish" @click="publish">{{ t('staff.cycle.publish') }}</v-btn>
    </template>
  </AppDialog>
</template>
