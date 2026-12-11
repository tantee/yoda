<script setup lang="ts">
import type { CareerTrackOption, PlanningContext, SkillSummary, StaffDetail, TeamMember, TeamPlan } from '@yoda/shared'
import TeamPlanView from '~/components/staff/TeamPlanView.vue'
import { beYear } from '~/utils/competency'
import { hrErrorKey } from '~/utils/staff'
import { datedFileName } from '~/utils/staff'
import { bangkokToday } from '~/utils/status'
import StaffLines from '~/components/staff/StaffLines.vue'
import StaffRecordFields from '~/components/staff/StaffRecordFields.vue'

/**
 * ทีมของฉัน (staff directory, phase 1): my direct reports today, read-only (§7.1). A line that ended, starts later
 * or was revoked gives no access. The CSV export is recorded in each person's own access history.
 * Phase 3 (1.75.0): แผนทีม, my team plan for a cycle (expectations, IDPs, skills per competency, the basket).
 */
const { t } = useI18n()
const api = useApi()
const { hr } = useHr()
const { date } = useDateFormat()
const { downloadPath } = useUpload()

const team = ref<TeamMember[]>([])
const loaded = ref(false)
const loadFailure = ref<unknown>(null)
async function load() {
  loadFailure.value = null
  try {
    team.value = await api<TeamMember[]>('/hr/team')
    loaded.value = true
  } catch (e) {
    loadFailure.value = e
  }
}

const open = ref(false)
const shown = ref<StaffDetail | null>(null)
const showError = ref('')
async function show(m: TeamMember) {
  showError.value = ''
  shown.value = null
  open.value = true
  try {
    shown.value = await api<StaffDetail>(`/hr/staff/${m.staffId}`)
  } catch (e) {
    showError.value = t(errorKey(e))
  }
}

const exporting = ref(false)
const exportError = ref('')
async function exportTeam() {
  exporting.value = true
  exportError.value = ''
  try {
    await downloadPath('/hr/team/export', datedFileName('my-team', 'csv', bangkokToday()))
  } catch (e) {
    exportError.value = t(errorKey(e))
  } finally {
    exporting.value = false
  }
}

// ---- แผนทีม (phase 3) ----
const route = useRoute()
const router = useRouter()
const tab = ref<'members' | 'plan'>(route.query.tab === 'plan' ? 'plan' : 'members')
const context = ref<PlanningContext | null>(null)
const cycleId = ref<string | null>(null)
const plan = ref<TeamPlan | null>(null)
const skills = ref<SkillSummary[]>([])
const tracks = ref<CareerTrackOption[]>([])
const planError = ref('')
async function loadPlanning() {
  planError.value = ''
  try {
    const [c, s, tr] = await Promise.all([api<PlanningContext>('/hr/planning'), api<SkillSummary[]>('/hr/skills'), api<CareerTrackOption[]>('/hr/planning/tracks')])
    context.value = c
    skills.value = s
    tracks.value = tr
    cycleId.value = (route.query.cycle as string | undefined) ?? c.window?.cycleId ?? c.cycles[0]?.id ?? null
    await loadPlan()
  } catch (e) {
    planError.value = t(hrErrorKey(e))
  }
}
async function loadPlan() {
  if (!cycleId.value) return
  planError.value = ''
  try {
    plan.value = await api<TeamPlan>(`/hr/plans/mine?cycleId=${cycleId.value}`)
  } catch (e) {
    plan.value = null
    planError.value = t(hrErrorKey(e))
  }
}
watch(tab, (v) => {
  void router.replace({ query: { ...route.query, tab: v === 'plan' ? 'plan' : undefined } })
  if (v === 'plan' && !context.value) void loadPlanning()
}, { immediate: true })
watch(cycleId, (v, old) => {
  if (old !== undefined && old !== null && v) void loadPlan()
})

onMounted(load)
</script>

<template>
  <div>
    <PageHeader :title="t('nav.staff.team')">
      <template #meta><span>{{ t('staff.team.hint') }}</span></template>
      <template v-if="team.length" #actions>
        <v-btn variant="outlined" prepend-icon="mdi-download-outline" :loading="exporting" :title="t('staff.team.exportHint')" data-testid="staff-team-export" @click="exportTeam">{{ t('staff.team.export') }}</v-btn>
      </template>
    </PageHeader>
    <v-tabs v-model="tab" class="mb-3" data-testid="staff-team-tabs">
      <v-tab value="members">{{ t('staff.team.members') }}</v-tab>
      <v-tab value="plan" data-testid="staff-team-plan-tab">{{ t('staff.plan.title') }}</v-tab>
    </v-tabs>
    <template v-if="tab === 'plan'">
      <v-alert v-if="planError" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ planError }}</v-alert>
      <template v-if="context">
        <v-select v-if="context.cycles.length" v-model="cycleId" :items="context.cycles" item-value="id" :item-title="(c) => `${c.label} (${beYear(c.assessmentFy)})`" :label="t('staff.plan.cycle')" density="compact" style="max-width: 420px" data-testid="plan-cycle" />
        <EmptyState v-if="!context.cycles.length" icon="mdi-clipboard-text-clock-outline" :title="t('staff.plan.noCycle')" data-testid="plan-no-cycle" />
        <TeamPlanView v-else-if="plan" :plan="plan" mode="supervisor" :context="context" :skills="skills" :tracks="tracks" @changed="(p) => (plan = p)" @reload="loadPlan" />
      </template>
      <v-card v-else-if="!planError"><SkeletonList :rows="4" quiet /></v-card>
    </template>
    <template v-else>
    <v-alert v-if="exportError" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ exportError }}</v-alert>

    <ErrorState v-if="loadFailure" :error="loadFailure" data-testid="staff-team-error" @retry="load" />
    <v-card v-else-if="!loaded" data-testid="staff-team-loading"><SkeletonList :rows="4" /></v-card>
    <EmptyState v-else-if="!team.length" icon="mdi-account-supervisor-outline" :title="t('staff.team.empty')" :text="hr?.module ? t('staff.team.emptyText') : undefined" data-testid="staff-team-empty" />
    <v-card v-else data-testid="staff-team-list">
      <v-table>
        <thead>
          <tr>
            <th>{{ t('staff.field.name') }}</th>
            <th>{{ t('staff.field.employeeId') }}</th>
            <th>{{ t('staff.field.position') }}</th>
            <th>{{ t('staff.field.unit') }}</th>
            <th>{{ t('staff.team.since') }}</th>
            <th><span class="d-sr-only">{{ t('people.actions') }}</span></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="m in team" :key="m.staffId" data-testid="staff-team-row">
            <td class="font-weight-medium">{{ m.name }}</td>
            <td>{{ m.employeeId }}</td>
            <td>{{ m.position || '–' }}</td>
            <td>{{ m.unit ?? '–' }}</td>
            <td class="text-no-wrap">{{ date(m.since) }}</td>
            <td class="text-right"><v-btn size="small" variant="text" color="primary" :aria-label="t('staff.team.viewNamed', { name: m.name })" data-testid="staff-team-view" @click="show(m)">{{ t('staff.team.view') }}</v-btn></td>
          </tr>
        </tbody>
      </v-table>
    </v-card>
    </template>

    <AppDialog v-model="open" data-testid="staff-team-dialog">
      <template #title>{{ shown?.name ?? '' }}</template>
      <v-alert v-if="showError" type="error" variant="tonal" density="compact">{{ showError }}</v-alert>
      <SkeletonList v-else-if="!shown" :rows="3" quiet />
      <template v-else>
        <StaffRecordFields :profile="shown" class="mb-4" />
        <h3 class="text-subtitle-2 mb-1">{{ t('staff.lines.title') }}</h3>
        <StaffLines :lines="shown.lines" />
      </template>
      <template #actions><v-btn variant="text" @click="open = false">{{ t('common.close') }}</v-btn></template>
    </AppDialog>
  </div>
</template>
