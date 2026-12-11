<script setup lang="ts">
import type { PlanningContext, PortfolioSummary } from '@yoda/shared'
import { beYear } from '~/utils/competency'
import { hrErrorKey } from '~/utils/staff'

/**
 * แฟ้มผลงานของทีม (บุคลากรและสมรรถนะ, phase 4, §7.1): counts per person for a cycle: my team today as a supervisor,
 * everyone as an HR reader (the list is recorded in the access history). Opening one shows it read-only.
 */
const { t } = useI18n()
const api = useApi()
const route = useRoute()
const router = useRouter()

const context = ref<PlanningContext | null>(null)
const cycleId = ref<string | null>(null)
const list = ref<PortfolioSummary[] | null>(null)
const search = ref('')
const loadFailure = ref<unknown>(null)
const error = ref('')
async function load() {
  loadFailure.value = null
  try {
    context.value = await api<PlanningContext>('/hr/planning')
    cycleId.value = (route.query.cycle as string | undefined) ?? context.value.window?.cycleId ?? context.value.cycles[0]?.id ?? null
    await Promise.all([loadList(), loadRetention()])
  } catch (e) {
    loadFailure.value = e
  }
}
async function loadList() {
  if (!cycleId.value) return
  error.value = ''
  list.value = null
  try {
    list.value = await api<PortfolioSummary[]>(`/hr/portfolios?cycleId=${cycleId.value}`)
  } catch (e) {
    list.value = []
    error.value = t(hrErrorKey(e))
  }
}
onMounted(load)
watch(cycleId, (v, old) => {
  if (!old || !v) return
  void router.replace({ query: { ...route.query, cycle: v } })
  void loadList()
})
// ---- retention (HR admins, D17): evidence files and text of people who left ----
const retention = ref<number | null>(null)
const retentionSaved = ref<number | null>(null)
const retentionBusy = ref(false)
async function loadRetention() {
  if (!context.value?.manage) return
  const r = await api<{ evidenceRetentionYears: number }>('/hr/portfolio/settings').catch(() => null)
  retention.value = retentionSaved.value = r?.evidenceRetentionYears ?? null
}
async function saveRetention() {
  if (retention.value === null) return
  retentionBusy.value = true
  error.value = ''
  try {
    const r = await api<{ evidenceRetentionYears: number }>('/hr/portfolio/settings', { method: 'PUT', body: { evidenceRetentionYears: retention.value } })
    retention.value = retentionSaved.value = r.evidenceRetentionYears
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    retentionBusy.value = false
  }
}
const shown = computed(() => {
  const q = search.value.trim().toLowerCase()
  return (list.value ?? []).filter((s) => !q || s.name.toLowerCase().includes(q) || s.employeeId.includes(q))
})
</script>

<template>
  <div>
    <PageHeader :title="t('nav.staff.portfolios')">
      <template #meta><span>{{ t('staff.portfolio.listHint') }}</span></template>
    </PageHeader>
    <ErrorState v-if="loadFailure" :error="loadFailure" data-testid="portfolios-error" @retry="load" />
    <v-card v-else-if="!context"><SkeletonList :rows="4" /></v-card>
    <EmptyState v-else-if="!context.cycles.length" icon="mdi-timeline-clock-outline" :title="t('staff.plan.noCycle')" data-testid="portfolios-no-cycle" />
    <template v-else>
      <div class="d-flex flex-wrap ga-3 mb-2">
        <v-select v-model="cycleId" :items="context.cycles" item-value="id" :item-title="(c) => `${c.label} (${beYear(c.assessmentFy)})`" :label="t('staff.plan.cycle')" density="compact" hide-details style="max-width: 420px" data-testid="portfolios-cycle" />
        <v-text-field v-model="search" :label="t('staff.search')" prepend-inner-icon="mdi-magnify" density="compact" hide-details style="max-width: 280px" />
        <template v-if="retention !== null">
          <v-text-field v-model.number="retention" type="number" min="1" max="10" :label="t('staff.portfolio.retention')" :title="t('staff.portfolio.retentionHint')" density="compact" hide-details style="max-width: 240px" data-testid="portfolios-retention" />
          <v-btn size="small" variant="tonal" :loading="retentionBusy" :disabled="retention === retentionSaved" @click="saveRetention">{{ t('common.save') }}</v-btn>
        </template>
      </div>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
      <v-card v-if="!list"><SkeletonList :rows="4" quiet /></v-card>
      <EmptyState v-else-if="!shown.length" icon="mdi-folder-account-outline" :title="t('staff.portfolio.listEmpty')" data-testid="portfolios-empty" />
      <v-card v-else data-testid="portfolios-list">
        <v-table>
          <thead>
            <tr>
              <th>{{ t('staff.field.name') }}</th>
              <th>{{ t('staff.field.employeeId') }}</th>
              <th>{{ t('staff.plan.track') }}</th>
              <th class="text-right">{{ t('staff.portfolio.colEvidence') }}</th>
              <th class="text-right">{{ t('staff.portfolio.colCriteria') }}</th>
              <th class="text-right">{{ t('staff.portfolio.colStale') }}</th>
              <th><span class="d-sr-only">{{ t('people.actions') }}</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="s in shown" :key="s.staffId" data-testid="portfolios-row">
              <td class="font-weight-medium">{{ s.name }}</td>
              <td>{{ s.employeeId }}</td>
              <td>{{ s.trackCode ? `${s.trackCode} ${t('staff.plan.levelN', { n: s.targetLevel })}` : t('staff.portfolio.notOpened') }}</td>
              <td class="text-right">{{ s.evidenceCount }}</td>
              <td class="text-right">{{ s.portfolioId ? `${s.criteriaMet}/${s.criteria}` : '–' }}</td>
              <td class="text-right">{{ s.staleCount || '–' }}</td>
              <td class="text-right">
                <v-btn v-if="s.portfolioId" size="small" variant="text" color="primary" :to="`/staff/portfolio?id=${s.portfolioId}`" :aria-label="t('staff.portfolio.openNamed', { name: s.name })" data-testid="portfolios-view">{{ t('staff.team.view') }}</v-btn>
              </td>
            </tr>
          </tbody>
        </v-table>
      </v-card>
    </template>
  </div>
</template>
