<script setup lang="ts">
import type { CareerTrackOption, PlanMember, PlanningContext, PlanSummary, SkillSummary, TeamPlan } from '@yoda/shared'
import CertificationsDialog from '~/components/staff/CertificationsDialog.vue'
import CutoverImportDialog from '~/components/staff/CutoverImportDialog.vue'
import TeamPlanView from '~/components/staff/TeamPlanView.vue'
import { beYear } from '~/utils/competency'
import { PLAN_STATE_COLOR } from '~/utils/planning'
import { hrErrorKey } from '~/utils/staff'

/**
 * แผนทีม (HR readers, phase 3, §6.3): every supervisor's plan for a cycle, with how far each got. Opening one is
 * recorded in each member's access history. HR admins approve a submitted plan (it locks), return it with a reason,
 * reset an approved one to draft, reopen one person, set the minimum of skills per competency, keep certifications,
 * and run the cut-over import (D19).
 */
const { t } = useI18n()
const api = useApi()
const route = useRoute()
const router = useRouter()
const { dateTime } = useDateFormat()

const context = ref<PlanningContext | null>(null)
const skills = ref<SkillSummary[]>([])
const tracks = ref<CareerTrackOption[]>([])
const list = ref<PlanSummary[]>([])
const cycleId = ref<string | null>(null)
const loadFailure = ref<unknown>(null)
async function load() {
  loadFailure.value = null
  try {
    const [c, s, tr] = await Promise.all([api<PlanningContext>('/hr/planning'), api<SkillSummary[]>('/hr/skills'), api<CareerTrackOption[]>('/hr/planning/tracks')])
    context.value = c
    skills.value = s
    tracks.value = tr
    minSkills.value = c.minSkills
    cycleId.value = (route.query.cycle as string | undefined) ?? c.window?.cycleId ?? c.cycles[0]?.id ?? null
    await loadList()
  } catch (e) {
    loadFailure.value = e
  }
}
onMounted(load)
const manage = computed(() => !!context.value?.manage)

async function loadList() {
  if (!cycleId.value) return
  list.value = await api<PlanSummary[]>(`/hr/plans?cycleId=${cycleId.value}`)
}
watch(cycleId, (v, old) => {
  if (!old || !v) return
  void router.replace({ query: { ...route.query, cycle: v } })
  plan.value = null
  void loadList()
})

// ---- one plan ----
const plan = ref<TeamPlan | null>(null)
const planError = ref('')
async function openPlan(s: PlanSummary) {
  planError.value = ''
  try {
    plan.value = await api<TeamPlan>(`/hr/plans/by-supervisor/${s.supervisor.staffId}?cycleId=${cycleId.value}`)
  } catch (e) {
    planError.value = t(hrErrorKey(e))
  }
}
async function reloadPlan() {
  if (plan.value) plan.value = await api<TeamPlan>(`/hr/plans/by-supervisor/${plan.value.supervisor.staffId}?cycleId=${cycleId.value}`)
  await loadList()
}

// ---- decisions: approve, return, reset (a reason for the last two) and reopen one person ----
type Decision = 'approve' | 'return' | 'reset' | 'reopen'
const decOpen = ref(false)
const decision = ref<Decision>('approve')
const decMember = ref<PlanMember | null>(null)
const reason = ref('')
const decBusy = ref(false)
const decError = ref('')
let commandId = ''
function decide(d: Decision, m: PlanMember | null = null) {
  decision.value = d
  decMember.value = m
  reason.value = ''
  decError.value = ''
  commandId = crypto.randomUUID()
  decOpen.value = true
}
async function confirmDecision() {
  if (!plan.value?.id) return
  decBusy.value = true
  decError.value = ''
  try {
    plan.value =
      decision.value === 'reopen'
        ? await api<TeamPlan>(`/hr/plans/${plan.value.id}/reopen`, { method: 'POST', body: { staffId: decMember.value!.staffId, version: plan.value.version, reason: reason.value } })
        : await api<TeamPlan>(`/hr/plans/${plan.value.id}/decision`, { method: 'POST', body: { decision: decision.value, version: plan.value.version, reason: reason.value, commandId } })
    decOpen.value = false
    await loadList()
  } catch (e) {
    decError.value = t(hrErrorKey(e))
  } finally {
    decBusy.value = false
  }
}
const needsReason = computed(() => decision.value !== 'approve')

// ---- certifications, settings, cut-over ----
const certOpen = ref(false)
const certFor = ref<PlanMember | null>(null)
function showCerts(m: PlanMember) {
  certFor.value = m
  certOpen.value = true
}
const minSkills = ref(2)
const settingsBusy = ref(false)
const settingsError = ref('')
async function saveMinSkills() {
  settingsBusy.value = true
  settingsError.value = ''
  try {
    await api('/hr/planning/settings', { method: 'PUT', body: { minSkills: minSkills.value } })
    if (context.value) context.value.minSkills = minSkills.value
    await reloadPlan()
  } catch (e) {
    settingsError.value = t(hrErrorKey(e))
  } finally {
    settingsBusy.value = false
  }
}
const cutoverOpen = ref(false)
</script>

<template>
  <div>
    <PageHeader :title="t('nav.staff.plans')">
      <template #meta><span>{{ t('staff.plans.hint') }}</span></template>
      <template v-if="manage" #actions>
        <v-btn variant="outlined" prepend-icon="mdi-database-import-outline" data-testid="cutover-open" @click="cutoverOpen = true">{{ t('staff.cutover.title') }}</v-btn>
      </template>
    </PageHeader>
    <ErrorState v-if="loadFailure" :error="loadFailure" data-testid="plans-error" @retry="load" />
    <v-card v-else-if="!context"><SkeletonList :rows="4" /></v-card>
    <template v-else>
      <div class="d-flex flex-wrap align-center ga-4 mb-2">
        <v-select v-if="context.cycles.length" v-model="cycleId" :items="context.cycles" item-value="id" :item-title="(c) => `${c.label} (${beYear(c.assessmentFy)})`" :label="t('staff.plan.cycle')" density="compact" style="max-width: 420px" hide-details data-testid="plans-cycle" />
        <template v-if="manage">
          <v-text-field v-model.number="minSkills" type="number" min="1" max="10" :label="t('staff.plans.minSkills')" density="compact" style="max-width: 220px" hide-details data-testid="plans-min-skills" />
          <v-btn size="small" variant="tonal" :loading="settingsBusy" :disabled="minSkills === context.minSkills" @click="saveMinSkills">{{ t('common.save') }}</v-btn>
        </template>
      </div>
      <v-alert v-if="settingsError" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ settingsError }}</v-alert>
      <EmptyState v-if="!context.cycles.length" icon="mdi-clipboard-text-clock-outline" :title="t('staff.plan.noCycle')" data-testid="plans-no-cycle" />
      <template v-else-if="!plan">
        <v-alert v-if="planError" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ planError }}</v-alert>
        <EmptyState v-if="!list.length" icon="mdi-account-supervisor-outline" :title="t('staff.plans.empty')" data-testid="plans-empty" />
        <v-card v-else data-testid="plans-list">
          <v-table>
            <thead>
              <tr>
                <th>{{ t('staff.plans.supervisor') }}</th>
                <th>{{ t('staff.plans.state') }}</th>
                <th class="text-right">{{ t('staff.plans.withExpectation') }}</th>
                <th>{{ t('staff.plans.updated') }}</th>
                <th><span class="d-sr-only">{{ t('people.actions') }}</span></th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="s in list" :key="s.supervisor.staffId" data-testid="plans-row">
                <td class="font-weight-medium">{{ s.supervisor.name }}</td>
                <td>
                  <v-chip :color="PLAN_STATE_COLOR[s.state]" size="x-small" label>{{ t(`staff.plan.state.${s.state}`) }}</v-chip>
                  <v-icon v-if="s.complete" icon="mdi-check-circle" color="success" size="16" class="ms-1" :title="t('staff.plans.complete')" />
                  <v-chip v-if="s.reopened" size="x-small" color="warning" variant="tonal" class="ms-1">{{ t('staff.plans.reopenedCount', { n: s.reopened }) }}</v-chip>
                </td>
                <td class="text-right">{{ s.withExpectation }} / {{ s.members }}</td>
                <td class="text-no-wrap">{{ s.approvedAt ? dateTime(s.approvedAt) : s.submittedAt ? dateTime(s.submittedAt) : '–' }}</td>
                <td class="text-right"><v-btn size="small" variant="text" color="primary" data-testid="plans-open" @click="openPlan(s)">{{ t('staff.team.view') }}</v-btn></td>
              </tr>
            </tbody>
          </v-table>
        </v-card>
      </template>
      <template v-else>
        <div class="d-flex align-center mb-3">
          <v-btn variant="text" prepend-icon="mdi-arrow-left" data-testid="plans-back" @click="plan = null">{{ t('staff.plans.back') }}</v-btn>
          <h2 class="text-h6 ms-2">{{ t('staff.plans.planOf', { name: plan.supervisor.name }) }}</h2>
        </div>
        <TeamPlanView :plan="plan" mode="hr" :context="context" :skills="skills" :tracks="tracks" @changed="(p) => (plan = p)" @reload="reloadPlan" @reopen="(m) => decide('reopen', m)" @certifications="showCerts">
          <template v-if="manage && plan.id" #actions>
            <v-btn v-if="plan.state === 'submitted' || (plan.state === 'approved' && plan.members.some((m) => m.reopened))" color="primary" variant="flat" data-testid="plan-approve" @click="decide('approve')">{{ t('staff.plan.approve') }}</v-btn>
            <v-btn v-if="plan.state === 'submitted'" variant="outlined" data-testid="plan-return" @click="decide('return')">{{ t('staff.plan.return') }}</v-btn>
            <v-btn v-if="plan.state === 'approved'" variant="outlined" color="warning" data-testid="plan-reset" @click="decide('reset')">{{ t('staff.plan.reset') }}</v-btn>
          </template>
        </TeamPlanView>
      </template>
    </template>

    <AppDialog v-model="decOpen" size="confirm" :busy="decBusy" :dirty="!!reason" data-testid="plan-decision-dialog">
      <template #title>{{ t(`staff.plan.decision.${decision}`, { name: decMember?.name ?? '' }) }}</template>
      <v-alert v-if="decError" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ decError }}</v-alert>
      <p class="text-body-2 mb-3">{{ t(`staff.plan.decisionHint.${decision}`) }}</p>
      <v-textarea v-model="reason" :label="t(needsReason ? 'staff.plan.reasonRequired' : 'staff.plan.reason')" rows="2" auto-grow data-testid="plan-decision-reason" />
      <template #actions>
        <v-btn variant="text" :disabled="decBusy" @click="decOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="decBusy" :disabled="needsReason && !reason.trim()" data-testid="plan-decision-confirm" @click="confirmDecision">{{ t('common.confirm') }}</v-btn>
      </template>
    </AppDialog>
    <CertificationsDialog v-if="certFor" v-model="certOpen" :staff-id="certFor.staffId" :name="certFor.name" :manage="manage" :tracks="tracks" @changed="reloadPlan" />
    <CutoverImportDialog v-model="cutoverOpen" @applied="reloadPlan" />
  </div>
</template>
