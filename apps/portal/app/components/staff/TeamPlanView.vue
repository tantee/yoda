<script setup lang="ts">
import type { CareerTrackOption, Expectation, PlanMember, PlanRequirement, PlanningContext, SkillSummary, TeamPlan } from '@yoda/shared'
import IdpDialog from '~/components/staff/IdpDialog.vue'
import { CERT_STATUS_COLOR, levelsUpTo, PLAN_STATE_COLOR, problemOf, skillsFor } from '~/utils/planning'
import { hrErrorKey } from '~/utils/staff'

/**
 * One team plan (บุคลากรและสมรรถนะ, phase 3, §6.3): the members with their certified level, personal goal,
 * expectation and IDP; what the team's tracks need per competency with the skills chosen for it (at least the
 * minimum each); and the supervisor's basket. `supervisor` mode writes the caller's own plan (in the window);
 * `hr` mode is an HR reader's view, where HR admins set expectations any time and reopen a person.
 */
const props = defineProps<{ plan: TeamPlan; mode: 'supervisor' | 'hr'; context: PlanningContext; skills: SkillSummary[]; tracks: CareerTrackOption[] }>()
const emit = defineEmits<{ changed: [plan: TeamPlan]; reload: []; reopen: [member: PlanMember]; certifications: [member: PlanMember] }>()
const { t } = useI18n()
const api = useApi()
const { date, dateTime } = useDateFormat()

const supervising = computed(() => props.mode === 'supervisor')
const canEdit = computed(() => supervising.value && props.plan.editable)

// ---- expectation ----
const expOpen = ref(false)
const expFor = ref<PlanMember | null>(null)
const expForm = reactive({ trackId: '', level: 1, reason: '' })
const expBusy = ref(false)
const expError = ref('')
let expCommand = ''
const maxLevel = computed(() => props.tracks.find((x) => x.id === expForm.trackId)?.maxLevel ?? 4)
function editExpectation(m: PlanMember) {
  expFor.value = m
  const e: Expectation | null = m.expectation
  expForm.trackId = e?.trackId ?? m.goal?.trackId ?? props.tracks[0]?.id ?? ''
  expForm.level = e?.expectedLevel ?? m.goal?.targetLevel ?? 1
  expForm.reason = ''
  expError.value = ''
  expCommand = crypto.randomUUID()
  expOpen.value = true
}
async function saveExpectation() {
  if (!expFor.value) return
  expBusy.value = true
  expError.value = ''
  try {
    await api('/hr/expectations', {
      method: 'POST',
      body: { cycleId: props.plan.cycle.id, staffId: expFor.value.staffId, trackId: expForm.trackId, expectedLevel: expForm.level, reason: expForm.reason, seq: expFor.value.expectation?.seq ?? 0, commandId: expCommand },
    })
    expOpen.value = false
    emit('reload')
  } catch (e) {
    expError.value = t(hrErrorKey(e))
  } finally {
    expBusy.value = false
  }
}

// ---- skills per competency, and the basket ----
const pickOpen = ref(false)
const pickFor = ref<PlanRequirement | null>(null)
const picked = ref<string[]>([])
const pickBusy = ref(false)
const pickError = ref('')
const pickOptions = computed(() => skillsFor(props.skills, pickFor.value?.competencyCode ?? null))
function editSkills(r: PlanRequirement | null) {
  pickFor.value = r
  picked.value = (r ? r.skills : props.plan.basket).map((s) => s.skillId)
  pickError.value = ''
  pickOpen.value = true
}
async function saveSkills() {
  pickBusy.value = true
  pickError.value = ''
  try {
    const r = pickFor.value
    const plan = r
      ? await api<TeamPlan>('/hr/plans/mine/skills', { method: 'PUT', body: { cycleId: props.plan.cycle.id, version: props.plan.version, trackId: r.trackId, competencyCode: r.competencyCode, skillIds: picked.value } })
      : await api<TeamPlan>('/hr/plans/mine/basket', { method: 'PUT', body: { cycleId: props.plan.cycle.id, version: props.plan.version, skillIds: picked.value } })
    pickOpen.value = false
    emit('changed', plan)
  } catch (e) {
    pickError.value = t(hrErrorKey(e))
  } finally {
    pickBusy.value = false
  }
}

// ---- submit ----
const submitBusy = ref(false)
const submitError = ref('')
async function submit() {
  submitBusy.value = true
  submitError.value = ''
  try {
    emit('changed', await api<TeamPlan>('/hr/plans/mine/submit', { method: 'POST', body: { cycleId: props.plan.cycle.id, version: props.plan.version, commandId: crypto.randomUUID() } }))
  } catch (e) {
    submitError.value = t(hrErrorKey(e))
  } finally {
    submitBusy.value = false
  }
}

// ---- IDP ----
const idpOpen = ref(false)
const idpFor = ref<PlanMember | null>(null)
function openIdp(m: PlanMember) {
  idpFor.value = m
  idpOpen.value = true
}
</script>

<template>
  <div data-testid="team-plan">
    <div class="d-flex flex-wrap align-center ga-2 mb-3">
      <v-chip :color="PLAN_STATE_COLOR[plan.state]" size="small" label data-testid="plan-state">{{ t(`staff.plan.state.${plan.state}`) }}</v-chip>
      <span v-if="plan.approvedAt" class="text-body-2 text-medium-emphasis">{{ t('staff.plan.approvedBy', { name: plan.approvedBy ?? '–', at: dateTime(plan.approvedAt) }) }}</span>
      <v-chip v-if="plan.selfApproved" size="x-small" color="warning" variant="tonal">{{ t('staff.plan.selfApproved') }}</v-chip>
      <span v-else-if="plan.submittedAt" class="text-body-2 text-medium-emphasis">{{ t('staff.plan.submittedAt', { at: dateTime(plan.submittedAt) }) }}</span>
      <v-spacer />
      <span v-if="plan.cycle.planning" class="text-body-2 text-medium-emphasis">{{ t('staff.plan.window', { from: date(plan.cycle.planning.opensOn), to: date(plan.cycle.planning.closesOn) }) }}</span>
      <v-btn v-if="canEdit && plan.state === 'draft'" color="primary" variant="flat" :loading="submitBusy" :disabled="plan.problems.length > 0" data-testid="plan-submit" @click="submit">{{ t('staff.plan.submit') }}</v-btn>
      <slot name="actions" />
    </div>
    <v-alert v-if="submitError" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ submitError }}</v-alert>
    <v-alert v-if="supervising && !plan.editable && plan.state === 'draft'" type="info" variant="tonal" density="compact" class="mb-3">{{ t('staff.plan.notEditable') }}</v-alert>
    <v-alert v-if="plan.problems.length && plan.state === 'draft'" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="plan-problems">
      <div class="font-weight-medium mb-1">{{ t('staff.plan.problemsTitle', { min: plan.minSkills }) }}</div>
      <ul class="ps-4">
        <li v-for="p in plan.problems" :key="p">{{ t(problemOf(p, plan).key, problemOf(p, plan).values) }}</li>
      </ul>
    </v-alert>

    <v-card class="mb-4">
      <v-card-title class="text-subtitle-1">{{ t('staff.plan.members') }}</v-card-title>
      <v-table density="compact">
        <thead>
          <tr>
            <th>{{ t('staff.field.name') }}</th>
            <th>{{ t('staff.plan.certified') }}</th>
            <th>{{ t('staff.plan.goal') }}</th>
            <th>{{ t('staff.plan.expectation') }}</th>
            <th>{{ t('staff.plan.idp') }}</th>
            <th><span class="d-sr-only">{{ t('people.actions') }}</span></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="m in plan.members" :key="m.staffId" data-testid="plan-member">
            <td>
              <div class="font-weight-medium">{{ m.name }}</div>
              <div class="text-caption text-medium-emphasis">{{ m.position || m.employeeId }}</div>
            </td>
            <td>
              <span v-if="m.certification.level">{{ m.certification.trackCode }} {{ t('staff.plan.levelN', { n: m.certification.level }) }}</span>
              <v-chip :color="CERT_STATUS_COLOR[m.certification.status]" size="x-small" variant="tonal" class="ms-1">{{ t(`staff.cert.status.${m.certification.status}`) }}</v-chip>
            </td>
            <td>
              <span v-if="m.goal" :title="m.goal.note">{{ m.goal.trackCode }} {{ t('staff.plan.levelN', { n: m.goal.targetLevel }) }}</span>
              <span v-else class="text-medium-emphasis">–</span>
            </td>
            <td>
              <template v-if="m.expectation">
                <span class="font-weight-medium">{{ m.expectation.trackCode }} {{ t('staff.plan.levelN', { n: m.expectation.expectedLevel }) }}</span>
                <span class="text-caption text-medium-emphasis ms-1">v{{ m.expectation.seq }}</span>
              </template>
              <span v-else class="text-error">{{ t('staff.plan.noExpectation') }}</span>
              <v-chip v-if="m.reopened" size="x-small" color="warning" variant="tonal" class="ms-1">{{ t('staff.plan.reopened') }}</v-chip>
            </td>
            <td>
              <template v-if="m.idp">
                <span v-if="m.idp.humanText">{{ t('staff.idp.written') }}</span>
                <span v-else-if="m.idp.aiText">{{ t('staff.idp.aiOnly') }}</span>
                <span v-else class="text-medium-emphasis">–</span>
                <v-chip v-if="m.idp.stale" size="x-small" color="warning" variant="tonal" class="ms-1">{{ t('staff.idp.stale') }}</v-chip>
                <v-icon v-if="m.idp.staffComment" icon="mdi-comment-text-outline" size="16" class="ms-1" :title="m.idp.staffComment" />
              </template>
              <span v-else class="text-medium-emphasis">–</span>
            </td>
            <td class="text-right text-no-wrap">
              <v-btn v-if="m.editable" size="small" variant="text" color="primary" data-testid="plan-set-expectation" @click="editExpectation(m)">{{ t('staff.plan.setExpectation') }}</v-btn>
              <v-btn v-if="m.idp" size="small" variant="text" data-testid="plan-open-idp" @click="openIdp(m)">{{ t('staff.plan.idp') }}</v-btn>
              <v-btn v-if="mode === 'hr' && context.manage && plan.state === 'approved' && !m.reopened" size="small" variant="text" data-testid="plan-reopen" @click="emit('reopen', m)">{{ t('staff.plan.reopen') }}</v-btn>
              <v-btn v-if="mode === 'hr'" size="small" variant="text" data-testid="plan-certifications" @click="emit('certifications', m)">{{ t('staff.cert.title') }}</v-btn>
            </td>
          </tr>
        </tbody>
      </v-table>
    </v-card>

    <v-card class="mb-4">
      <v-card-title class="text-subtitle-1">{{ t('staff.plan.requirements') }}</v-card-title>
      <v-card-subtitle>{{ t('staff.plan.requirementsHint', { min: plan.minSkills, rubric: plan.cycle.rubricLabel ?? '–' }) }}</v-card-subtitle>
      <v-table density="compact">
        <thead>
          <tr>
            <th>{{ t('staff.plan.track') }}</th>
            <th>{{ t('staff.plan.competency') }}</th>
            <th class="text-right">{{ t('staff.plan.requiredLevel') }}</th>
            <th>{{ t('staff.plan.chosen') }}</th>
            <th><span class="d-sr-only">{{ t('people.actions') }}</span></th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!plan.requirements.length"><td colspan="5" class="text-medium-emphasis">{{ t('staff.plan.noRequirements') }}</td></tr>
          <tr v-for="r in plan.requirements" :key="`${r.trackId}:${r.competencyCode}`" data-testid="plan-requirement">
            <td>{{ r.trackCode }}</td>
            <td>{{ r.competencyCode }} {{ r.competencyTitle }}</td>
            <td class="text-right">{{ r.requiredLevel }}</td>
            <td>
              <v-icon :icon="r.met ? 'mdi-check-circle' : 'mdi-alert-circle-outline'" :color="r.met ? 'success' : 'warning'" size="16" class="me-1" />
              <v-chip v-for="s in r.skills" :key="s.skillId" size="x-small" class="me-1">{{ s.title }}</v-chip>
            </td>
            <td class="text-right"><v-btn v-if="canEdit" size="small" variant="text" color="primary" data-testid="plan-choose-skills" @click="editSkills(r)">{{ t('staff.plan.choose') }}</v-btn></td>
          </tr>
        </tbody>
      </v-table>
    </v-card>

    <v-card>
      <v-card-title class="d-flex align-center text-subtitle-1">
        {{ t('staff.plan.basket') }}
        <v-spacer />
        <v-btn v-if="canEdit" size="small" variant="text" color="primary" data-testid="plan-edit-basket" @click="editSkills(null)">{{ t('staff.plan.choose') }}</v-btn>
      </v-card-title>
      <v-card-subtitle>{{ t('staff.plan.basketHint') }}</v-card-subtitle>
      <v-card-text>
        <v-chip v-for="s in plan.basket" :key="s.skillId" size="small" class="me-1 mb-1">{{ s.title }}</v-chip>
        <span v-if="!plan.basket.length" class="text-medium-emphasis">–</span>
      </v-card-text>
    </v-card>

    <AppDialog v-model="expOpen" :busy="expBusy" data-testid="plan-expectation-dialog">
      <template #title>{{ t('staff.plan.expectationFor', { name: expFor?.name ?? '' }) }}</template>
      <v-alert v-if="expError" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ expError }}</v-alert>
      <p v-if="expFor" class="text-body-2 mb-3">
        {{ t('staff.plan.certified') }}: {{ expFor.certification.level ? `${expFor.certification.trackCode} ${t('staff.plan.levelN', { n: expFor.certification.level })}` : t(`staff.cert.status.${expFor.certification.status}`) }}
        <template v-if="expFor.goal"> · {{ t('staff.plan.goal') }}: {{ expFor.goal.trackCode }} {{ t('staff.plan.levelN', { n: expFor.goal.targetLevel }) }}</template>
      </p>
      <v-select v-model="expForm.trackId" :items="tracks" item-value="id" :item-title="(x: CareerTrackOption) => `${x.code} ${x.nameTh}`" :label="t('staff.plan.track')" />
      <v-select v-model="expForm.level" :items="levelsUpTo(maxLevel)" :label="t('staff.plan.expectedLevel')" />
      <v-textarea v-model="expForm.reason" :label="t('staff.plan.reason')" rows="2" auto-grow />
      <template #actions>
        <v-btn variant="text" :disabled="expBusy" @click="expOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="expBusy" :disabled="!expForm.trackId" data-testid="plan-expectation-save" @click="saveExpectation">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog v-model="pickOpen" :busy="pickBusy" data-testid="plan-skills-dialog">
      <template #title>{{ pickFor ? `${pickFor.trackCode} · ${pickFor.competencyCode} ${pickFor.competencyTitle}` : t('staff.plan.basket') }}</template>
      <v-alert v-if="pickError" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ pickError }}</v-alert>
      <p class="text-body-2 mb-3">{{ pickFor ? t('staff.plan.chooseHint', { min: plan.minSkills }) : t('staff.plan.basketHint') }}</p>
      <v-autocomplete v-model="picked" :items="pickOptions" item-value="id" item-title="title" multiple chips closable-chips :label="t('staff.plan.skills')" data-testid="plan-skills-pick" />
      <template #actions>
        <v-btn variant="text" :disabled="pickBusy" @click="pickOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="pickBusy" data-testid="plan-skills-save" @click="saveSkills">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>

    <IdpDialog v-if="idpFor?.idp" v-model="idpOpen" :member="idpFor" :writable="supervising || context.manage" :ai-block="context.aiBlock" @changed="emit('reload')" />
  </div>
</template>
