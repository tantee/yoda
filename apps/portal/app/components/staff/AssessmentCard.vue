<script setup lang="ts">
import type { MyAssessment } from '@yoda/shared'
import { OUTCOME_COLOR, APPLICATION_STATE_COLOR } from '~/utils/assessment'
import { hrErrorKey } from '~/utils/staff'

/**
 * การประเมินของฉัน (บุคลากรและสมรรถนะ, phase 5, §6.4): submit my portfolio until the last day (what is still open after
 * it is submitted for me), withdraw before my supervisor decides, my exam (its published rules and my session; no
 * score before publication) and my published results, corrections included.
 */
const props = defineProps<{ cycleId: string; portfolioId: string | null }>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const api = useApi()
const { date, dateTime } = useDateFormat()

const data = ref<MyAssessment | null>(null)
const error = ref('')
const busy = ref(false)
async function load() {
  try {
    data.value = await api<MyAssessment>(`/hr/assessment/mine?cycleId=${props.cycleId}`)
  } catch (e) {
    error.value = t(hrErrorKey(e))
  }
}
onMounted(load)
watch(() => [props.cycleId, props.portfolioId], load)

const confirmSubmit = ref(false)
const confirmWithdraw = ref(false)
async function run(fn: () => Promise<unknown>) {
  busy.value = true
  error.value = ''
  try {
    await fn()
    confirmSubmit.value = confirmWithdraw.value = false
    await load()
    emit('changed')
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    busy.value = false
  }
}
const submit = () => run(() => api('/hr/applications', { method: 'POST', body: { portfolioId: props.portfolioId, commandId: crypto.randomUUID() } }))
const withdraw = () => run(() => api(`/hr/applications/${data.value!.application!.id}/withdraw`, { method: 'POST', body: {} }))
const lastReturn = computed(() => [...(data.value?.application?.decisions ?? [])].reverse().find((d) => d.stage === 'supervisor' && d.decision === 'return'))
</script>

<template>
  <v-card v-if="data" class="mb-4" data-testid="assessment-card">
    <v-card-title class="text-subtitle-1 d-flex align-center flex-wrap ga-2">
      {{ t('staff.assess.mine.title') }}
      <v-chip v-if="data.application" size="small" variant="tonal" :color="APPLICATION_STATE_COLOR[data.application.state]" data-testid="assessment-state">{{ t(`staff.assess.state.${data.application.state}`) }}</v-chip>
      <v-chip v-if="data.mandatory" size="small" variant="tonal" color="warning">{{ t('staff.assess.mine.mandatory') }}</v-chip>
    </v-card-title>
    <v-card-subtitle v-if="data.submitBy">{{ t('staff.assess.mine.submitBy', { date: date(data.submitBy) }) }}</v-card-subtitle>
    <v-card-text>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
      <p v-if="!data.application" class="text-body-2 mb-2">{{ t('staff.assess.mine.notSubmitted') }}</p>
      <template v-else>
        <p class="text-body-2 mb-1">
          {{ t('staff.assess.mine.submittedAt', { at: dateTime(data.application.submittedAt) }) }}
          <template v-if="data.application.autoSubmitted"> · {{ t('staff.assess.mine.autoSubmitted') }}</template>
        </p>
        <v-alert v-if="data.application.state === 'returned' && lastReturn" type="warning" variant="tonal" density="compact" class="my-2" data-testid="assessment-returned">
          {{ t('staff.assess.mine.returned', { reason: lastReturn.reason }) }}
        </v-alert>
      </template>
      <div class="d-flex flex-wrap ga-2 my-2">
        <v-btn v-if="data.canSubmit && portfolioId" color="primary" variant="flat" :loading="busy" data-testid="assessment-submit" @click="confirmSubmit = true">{{ t('staff.assess.mine.submit') }}</v-btn>
        <v-btn v-if="data.application?.can.withdraw" variant="outlined" :loading="busy" data-testid="assessment-withdraw" @click="confirmWithdraw = true">{{ t('staff.assess.mine.withdraw') }}</v-btn>
      </div>

      <div v-if="data.exam" class="mt-3" data-testid="assessment-exam">
        <div class="font-weight-medium">{{ t('staff.assess.mine.exam', { group: data.exam.group }) }} · {{ t(`staff.assess.mode.${data.exam.mode}`) }}</div>
        <div v-if="data.exam.session" class="text-body-2">{{ t('staff.assess.mine.session', { at: dateTime(data.exam.session.startsAt), place: data.exam.session.place || '–' }) }}</div>
        <div v-if="data.exam.config" class="text-caption text-medium-emphasis">
          {{ t('staff.assess.mine.rules') }}
          <span v-for="c in data.exam.config.components" :key="c.id" class="me-2">{{ c.name }} {{ c.weight }}%</span>
        </div>
      </div>

      <div v-if="data.results.length" class="mt-3" data-testid="assessment-results">
        <div class="font-weight-medium mb-1">{{ t('staff.assess.mine.results') }}</div>
        <div v-for="r in data.results" :key="r.id" class="d-flex flex-wrap align-center ga-2 mb-1">
          <v-chip size="small" variant="tonal" :color="OUTCOME_COLOR[r.outcome]">{{ t(`staff.assess.outcome.${r.outcome}`) }}</v-chip>
          <span v-if="r.levelAwarded" class="text-body-2">{{ t('staff.plan.levelN', { n: r.levelAwarded }) }}</span>
          <span v-if="r.examTotal" class="text-body-2">{{ t('staff.assess.total', { n: r.examTotal }) }}</span>
          <span class="text-caption text-medium-emphasis">{{ t('staff.assess.mine.meeting', { title: r.meetingTitle, at: date(r.meetingAt) }) }}</span>
          <v-chip v-if="r.correction" size="x-small" variant="outlined" color="warning">{{ t('staff.assess.correction') }}: {{ r.reason }}</v-chip>
        </div>
      </div>
    </v-card-text>

    <ConfirmDialog v-model="confirmSubmit" :title="t('staff.assess.mine.submit')" :text="t('staff.assess.mine.submitText')" :confirm-label="t('staff.assess.mine.submit')" :busy="busy" :error="error" confirm-testid="assessment-submit-ok" @confirm="submit" />
    <ConfirmDialog v-model="confirmWithdraw" :title="t('staff.assess.mine.withdraw')" :text="t('staff.assess.mine.withdrawText')" :confirm-label="t('staff.assess.mine.withdraw')" destructive :busy="busy" :error="error" confirm-testid="assessment-withdraw-ok" @confirm="withdraw" />
  </v-card>
</template>
