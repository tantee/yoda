<script setup lang="ts">
import type { Dashboard, EligibilityRow, PlanningContext } from '@yoda/shared'
import { cellText } from '~/utils/assessment'
import { beYear } from '~/utils/competency'
import { hrErrorKey } from '~/utils/staff'

/**
 * รายงานสมรรถนะ (บุคลากรและสมรรถนะ, phase 5): the skill dashboard (per track and expected level: how many people, how
 * many hold the level, their certification statuses; counts below five hidden from all but HR admins) for a
 * supervisor's team, a committee member's track groups or everyone (HR readers), and for HR readers the compensation
 * eligibility list (D14): who qualifies and why, never an amount. Reading the list is recorded as an export.
 */
const { t } = useI18n()
const api = useApi()
const route = useRoute()
const router = useRouter()
const { date } = useDateFormat()
const { downloadPath } = useUpload()

const context = ref<PlanningContext | null>(null)
const cycleId = ref<string | null>(null)
const dashboard = ref<Dashboard | null>(null)
const eligibility = ref<EligibilityRow[] | null>(null)
const loadFailure = ref<unknown>(null)
const error = ref('')
async function load() {
  loadFailure.value = null
  try {
    context.value = await api<PlanningContext>('/hr/planning')
    cycleId.value = (route.query.cycle as string | undefined) ?? context.value.window?.cycleId ?? context.value.cycles[0]?.id ?? null
    await loadCycle()
  } catch (e) {
    loadFailure.value = e
  }
}
async function loadCycle() {
  if (!cycleId.value) return
  error.value = ''
  dashboard.value = null
  try {
    dashboard.value = await api<Dashboard>(`/hr/reports/dashboard?cycleId=${cycleId.value}`)
    eligibility.value = context.value?.reader ? await api<EligibilityRow[]>(`/hr/reports/eligibility?cycleId=${cycleId.value}`) : null
  } catch (e) {
    error.value = t(hrErrorKey(e))
  }
}
onMounted(load)
watch(cycleId, (v, old) => {
  if (!old || !v) return
  void router.replace({ query: { ...route.query, cycle: v } })
  void loadCycle()
})
const statuses = computed(() => [...new Set((dashboard.value?.cells ?? []).flatMap((c) => Object.keys(c.statuses)))].sort())
async function downloadCsv() {
  try {
    await downloadPath(`/hr/reports/eligibility?cycleId=${cycleId.value}&format=csv`, 'eligibility.csv')
  } catch (e) {
    error.value = t(hrErrorKey(e))
  }
}
</script>

<template>
  <div>
    <PageHeader :title="t('nav.staff.reports')">
      <template #meta><span>{{ t('staff.assess.reports.hint') }}</span></template>
    </PageHeader>
    <ErrorState v-if="loadFailure" :error="loadFailure" data-testid="reports-error" @retry="load" />
    <v-card v-else-if="!context"><SkeletonList :rows="4" /></v-card>
    <EmptyState v-else-if="!context.cycles.length" icon="mdi-timeline-clock-outline" :title="t('staff.plan.noCycle')" />
    <template v-else>
      <v-select v-model="cycleId" :items="context.cycles" item-value="id" :item-title="(c) => `${c.label} (${beYear(c.assessmentFy)})`" :label="t('staff.plan.cycle')" density="compact" hide-details class="mb-3" style="max-width: 420px" data-testid="reports-cycle" />
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
      <v-card class="mb-4" data-testid="reports-dashboard">
        <v-card-title class="text-subtitle-1">{{ t('staff.assess.reports.dashboard') }}</v-card-title>
        <v-card-subtitle v-if="dashboard">{{ t(`staff.assess.reports.scope.${dashboard.scope}`) }} · {{ t('staff.assess.reports.small') }}</v-card-subtitle>
        <SkeletonList v-if="!dashboard" :rows="3" quiet />
        <EmptyState v-else-if="!dashboard.cells.length" icon="mdi-chart-bar" :title="t('staff.assess.reports.noCells')" />
        <v-table v-else density="compact">
          <thead>
            <tr>
              <th>{{ t('staff.plan.track') }}</th>
              <th>{{ t('staff.assess.reports.expected') }}</th>
              <th class="text-right">{{ t('staff.assess.reports.people') }}</th>
              <th class="text-right">{{ t('staff.assess.reports.atExpected') }}</th>
              <th v-for="s in statuses" :key="s" class="text-right">{{ t(`staff.cert.status.${s}`) }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="c in dashboard.cells" :key="`${c.trackCode}:${c.expectedLevel}`" data-testid="reports-cell">
              <td>{{ c.trackCode }} {{ c.trackName }}</td>
              <td>{{ t('staff.plan.levelN', { n: c.expectedLevel }) }}</td>
              <td class="text-right">{{ cellText(c.people) }}</td>
              <td class="text-right">{{ cellText(c.atExpected) }}</td>
              <td v-for="s in statuses" :key="s" class="text-right">{{ s in c.statuses ? cellText(c.statuses[s] ?? null) : '–' }}</td>
            </tr>
          </tbody>
        </v-table>
      </v-card>

      <v-card v-if="eligibility" data-testid="reports-eligibility">
        <v-card-title class="text-subtitle-1 d-flex align-center">
          {{ t('staff.assess.reports.eligibility') }}
          <v-spacer />
          <v-btn size="small" variant="text" prepend-icon="mdi-download-outline" :disabled="!eligibility.length" data-testid="reports-csv" @click="downloadCsv">{{ t('staff.export') }}</v-btn>
        </v-card-title>
        <v-card-subtitle>{{ t('staff.assess.reports.eligibilityHint') }}</v-card-subtitle>
        <EmptyState v-if="!eligibility.length" icon="mdi-certificate-outline" :title="t('staff.assess.reports.noEligible')" />
        <v-table v-else density="compact">
          <thead><tr><th>{{ t('staff.field.name') }}</th><th>{{ t('staff.field.employeeId') }}</th><th>{{ t('staff.plan.track') }}</th><th>{{ t('staff.assess.reports.level') }}</th><th>{{ t('staff.assess.reports.why') }}</th><th>{{ t('staff.assess.reports.publishedOn') }}</th><th>{{ t('staff.assess.reports.verification') }}</th></tr></thead>
          <tbody>
            <tr v-for="r in eligibility" :key="`${r.staffId}:${r.trackCode}`">
              <td>{{ r.name }}</td>
              <td>{{ r.employeeId }}</td>
              <td>{{ r.trackCode }}</td>
              <td>{{ t('staff.plan.levelN', { n: r.level }) }}</td>
              <td>{{ t(`staff.assess.outcome.${r.reason}`) }}</td>
              <td>{{ date(r.publishedAt) }}</td>
              <td><v-chip size="x-small" variant="tonal" :color="r.verification === 'verified' ? 'success' : 'warning'">{{ t(`staff.assess.reports.verify.${r.verification}`) }}</v-chip></td>
            </tr>
          </tbody>
        </v-table>
      </v-card>
    </template>
  </div>
</template>
