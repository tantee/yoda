<script setup lang="ts">
import type { ExamCandidate, ExamComponentInput, ExamGroup } from '@yoda/shared'
import { draftProblem, scoresComplete, weightTotal } from '~/utils/assessment'
import { hrErrorKey } from '~/utils/staff'

/**
 * One exam group (บุคลากรและสมรรถนะ, phase 5, §6.4, D13). HR admins prepare a draft configuration (components whose
 * weights total 100, the pass total per target level: data, D10), publish it (never changed after: a new version),
 * add sessions and assign candidates who passed the document review. Committee members of the group enter scores
 * after the exam (no exam is taken in Yoda) and finalize them. Drafts are shown here only.
 */
const props = defineProps<{ group: ExamGroup }>()
const emit = defineEmits<{ changed: [ExamGroup] }>()
const { t } = useI18n()
const api = useApi()
const { dateTime } = useDateFormat()
const { hr } = useHr()

const busy = ref(false)
const error = ref('')
async function run(fn: () => Promise<ExamGroup | void>) {
  busy.value = true
  error.value = ''
  try {
    const g = await fn()
    emit('changed', g ?? (await api<ExamGroup>(`/hr/exam-groups/${props.group.id}`)))
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    busy.value = false
  }
}
const committee = computed(() => !!hr.value?.committeeGroups?.includes(props.group.trackGroup))

// ---- the draft (HR admins) ----
const base = props.group.draft ?? props.group.config
const draft = reactive({
  components: (base?.components ?? [{ name: '', maxScore: 100, weight: 100, minPercent: null }]).map((c) => ({ name: c.name, maxScore: c.maxScore, weight: c.weight, minPercent: c.minPercent })) as ExamComponentInput[],
  rules: Object.fromEntries(['1', '2', '3', '4'].map((l) => [l, { on: !!base?.passRules[l as '1'], minTotal: base?.passRules[l as '1']?.minTotal ?? 60, operator: base?.passRules[l as '1']?.operator ?? '>=' }])) as Record<string, { on: boolean; minTotal: number; operator: '>' | '>=' }>,
  reason: '',
})
const passRules = computed(() => Object.fromEntries(Object.entries(draft.rules).filter(([, r]) => r.on).map(([l, r]) => [l, { minTotal: Number(r.minTotal), operator: r.operator }])))
const problem = computed(() => draftProblem({ components: draft.components, passRules: passRules.value }))
const total = computed(() => weightTotal(draft.components))
const saveDraft = () => run(() => api<ExamGroup>(`/hr/exam-groups/${props.group.id}/draft`, { method: 'PUT', body: { components: draft.components.map((c) => ({ ...c, maxScore: Number(c.maxScore), weight: Number(c.weight), minPercent: c.minPercent === null || (c.minPercent as unknown) === '' ? null : Number(c.minPercent) })), passRules: passRules.value, reason: draft.reason } }))
const publish = () => run(() => api<ExamGroup>(`/hr/exam-groups/${props.group.id}/publish`, { method: 'POST', body: { reason: draft.reason } }))

// ---- sessions and candidates (HR admins) ----
const session = reactive({ startsAt: '', endsAt: '', place: '' })
const addSession = () => run(() => api<ExamGroup>(`/hr/exam-groups/${props.group.id}/sessions`, { method: 'POST', body: { startsAt: new Date(session.startsAt).toISOString(), endsAt: new Date(session.endsAt).toISOString(), place: session.place } }))
const assign = (applicationId: string, sessionId: string | null = null) => run(() => api<ExamGroup>(`/hr/exam-groups/${props.group.id}/candidates`, { method: 'POST', body: { applicationId, sessionId } }))

// ---- scores (committee) ----
const entry = reactive<Record<string, Record<string, number | null>>>({})
const scoresOf = (c: ExamCandidate) => (entry[c.applicationId] ??= Object.fromEntries(c.scores.map((s) => [s.componentId, s.score])))
const comps = computed(() => props.group.config?.components ?? [])
const saveScores = (c: ExamCandidate) => run(async () => {
  const s = scoresOf(c)
  await api(`/hr/applications/${c.applicationId}/exam-scores`, { method: 'PUT', body: { scores: comps.value.filter((x) => typeof s[x.id] === 'number').map((x) => ({ componentId: x.id, score: Number(s[x.id]) })), commandId: crypto.randomUUID() } })
})
const finalizing = ref<ExamCandidate | null>(null)
const absent = ref(false)
const absentReason = ref('')
const finalize = () => run(async () => {
  await api(`/hr/applications/${finalizing.value!.applicationId}/exam-finalize`, { method: 'POST', body: { absent: absent.value, reason: absentReason.value, commandId: crypto.randomUUID() } })
  finalizing.value = null
  absent.value = false
  absentReason.value = ''
})
</script>

<template>
  <div data-testid="exam-group">
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
    <div v-if="group.config" class="mb-3" data-testid="exam-config">
      <div class="font-weight-medium">{{ t('staff.assess.exam.published', { v: group.config.version }) }}</div>
      <div class="text-body-2">
        <span v-for="c in group.config.components" :key="c.id" class="me-3">{{ c.name }}: {{ t('staff.assess.exam.componentLine', { max: c.maxScore, weight: c.weight }) }}<template v-if="c.minPercent !== null"> · {{ t('staff.assess.exam.minLine', { n: c.minPercent }) }}</template></span>
      </div>
      <div class="text-caption text-medium-emphasis">
        <span v-for="(r, l) in group.config.passRules" :key="l" class="me-3"><template v-if="r">{{ t('staff.plan.levelN', { n: l }) }} {{ r.operator }} {{ r.minTotal }}</template></span>
      </div>
    </div>

    <v-expansion-panels v-if="group.canManage" class="mb-3">
      <v-expansion-panel :title="t(group.draft ? 'staff.assess.exam.draftOpen' : 'staff.assess.exam.newVersion')">
        <v-expansion-panel-text>
          <div v-for="(c, i) in draft.components" :key="i" class="d-flex flex-wrap ga-2 mb-2">
            <v-text-field v-model="c.name" :label="t('staff.assess.exam.component')" density="compact" hide-details style="min-width: 200px" />
            <v-text-field v-model.number="c.maxScore" type="number" :label="t('staff.assess.exam.maxScore')" density="compact" hide-details style="max-width: 120px" />
            <v-text-field v-model.number="c.weight" type="number" :label="t('staff.assess.exam.weight')" density="compact" hide-details style="max-width: 120px" />
            <v-text-field v-model.number="c.minPercent" type="number" :label="t('staff.assess.exam.minPercent')" density="compact" hide-details style="max-width: 140px" />
            <v-btn icon="mdi-close" size="small" variant="text" :aria-label="t('staff.portfolio.remove')" @click="draft.components.splice(i, 1)" />
          </div>
          <v-btn size="small" variant="text" prepend-icon="mdi-plus" @click="draft.components.push({ name: '', maxScore: 100, weight: 0, minPercent: null })">{{ t('staff.assess.exam.addComponent') }}</v-btn>
          <div class="text-body-2 my-2" :class="total === 100 ? 'text-success' : 'text-error'" data-testid="exam-weight-total">{{ t('staff.assess.exam.weightTotal', { n: total }) }}</div>
          <div class="font-weight-medium mt-2">{{ t('staff.assess.exam.passRules') }}</div>
          <div v-for="(r, l) in draft.rules" :key="l" class="d-flex flex-wrap align-center ga-2">
            <v-checkbox v-model="r.on" :label="t('staff.plan.levelN', { n: l })" density="compact" hide-details />
            <v-select v-model="r.operator" :items="['>=', '>']" density="compact" hide-details style="max-width: 90px" :disabled="!r.on" />
            <v-text-field v-model.number="r.minTotal" type="number" :label="t('staff.assess.exam.minTotal')" density="compact" hide-details style="max-width: 140px" :disabled="!r.on" />
          </div>
          <v-text-field v-model="draft.reason" :label="t('staff.assess.reason')" class="mt-2" />
          <v-alert v-if="problem" type="info" variant="tonal" density="compact" class="mb-2">{{ t(problem) }}</v-alert>
          <div class="d-flex ga-2">
            <v-btn variant="tonal" :loading="busy" :disabled="!!problem" data-testid="exam-draft-save" @click="saveDraft">{{ t('staff.assess.exam.saveDraft') }}</v-btn>
            <v-btn color="primary" variant="flat" :loading="busy" :disabled="!group.draft || total !== 100" data-testid="exam-publish" @click="publish">{{ t('staff.assess.exam.publish') }}</v-btn>
          </div>
        </v-expansion-panel-text>
      </v-expansion-panel>
      <v-expansion-panel :title="t('staff.assess.exam.sessions', { n: group.sessions.length })">
        <v-expansion-panel-text>
          <div v-for="s in group.sessions" :key="s.id" class="text-body-2">{{ dateTime(s.startsAt) }} – {{ dateTime(s.endsAt) }} · {{ s.place || '–' }}</div>
          <div class="d-flex flex-wrap ga-2 mt-2">
            <v-text-field v-model="session.startsAt" type="datetime-local" :label="t('staff.assess.exam.startsAt')" density="compact" hide-details />
            <v-text-field v-model="session.endsAt" type="datetime-local" :label="t('staff.assess.exam.endsAt')" density="compact" hide-details />
            <v-text-field v-model="session.place" :label="t('staff.assess.exam.place')" density="compact" hide-details />
            <v-btn variant="tonal" :loading="busy" :disabled="!session.startsAt || !session.endsAt" @click="addSession">{{ t('staff.assess.exam.addSession') }}</v-btn>
          </div>
        </v-expansion-panel-text>
      </v-expansion-panel>
    </v-expansion-panels>

    <div v-if="group.eligible.length" class="mb-3" data-testid="exam-eligible">
      <div class="font-weight-medium">{{ t('staff.assess.exam.eligible') }}</div>
      <div v-for="e in group.eligible" :key="e.applicationId" class="d-flex align-center ga-2 text-body-2">
        {{ e.name }} · {{ e.trackCode }} {{ t('staff.plan.levelN', { n: e.targetLevel }) }}
        <v-btn size="small" variant="text" color="primary" :loading="busy" @click="assign(e.applicationId, group.sessions[0]?.id ?? null)">{{ t('staff.assess.exam.assign') }}</v-btn>
      </div>
    </div>

    <EmptyState v-if="!group.candidates.length" icon="mdi-account-multiple-outline" :title="t('staff.assess.exam.noCandidates')" />
    <v-table v-else density="compact" data-testid="exam-candidates">
      <thead>
        <tr>
          <th>{{ t('staff.field.name') }}</th>
          <th v-for="c in comps" :key="c.id">{{ c.name }}</th>
          <th class="text-right">{{ t('staff.assess.totalLabel') }}</th>
          <th><span class="d-sr-only">{{ t('people.actions') }}</span></th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="c in group.candidates" :key="c.applicationId" data-testid="exam-candidate">
          <td>{{ c.name }} <span class="text-caption text-medium-emphasis">{{ c.trackCode }} {{ t('staff.plan.levelN', { n: c.targetLevel }) }}</span></td>
          <td v-for="x in comps" :key="x.id">
            <v-text-field v-if="committee && !c.finalized" v-model.number="scoresOf(c)[x.id]" type="number" min="0" :max="x.maxScore" density="compact" hide-details style="max-width: 100px" />
            <span v-else>{{ c.scores.find((s) => s.componentId === x.id)?.score ?? '–' }}<v-icon v-if="c.scores.find((s) => s.componentId === x.id)?.state === 'draft'" icon="mdi-pencil-outline" size="x-small" class="ms-1" :title="t('staff.assess.exam.draftScore')" /></span>
          </td>
          <td class="text-right">
            <template v-if="c.absent">{{ t('staff.assess.outcome.absent') }}</template>
            <template v-else>{{ c.total ?? '–' }}<v-chip v-if="c.passes !== null" size="x-small" variant="tonal" class="ms-1" :color="c.passes ? 'success' : 'error'">{{ t(c.passes ? 'staff.assess.exam.passes' : 'staff.assess.exam.fails') }}</v-chip></template>
          </td>
          <td class="text-right">
            <v-chip v-if="c.finalized" size="x-small" variant="outlined">{{ t('staff.assess.exam.finalized') }}</v-chip>
            <template v-else-if="committee">
              <v-btn size="small" variant="text" :loading="busy" data-testid="exam-scores-save" @click="saveScores(c)">{{ t('common.save') }}</v-btn>
              <v-btn size="small" variant="text" color="primary" :loading="busy" data-testid="exam-finalize" @click="finalizing = c; absent = !scoresComplete(comps, scoresOf(c))">{{ t('staff.assess.exam.finalize') }}</v-btn>
            </template>
          </td>
        </tr>
      </tbody>
    </v-table>

    <ConfirmDialog :model-value="!!finalizing" :title="t('staff.assess.exam.finalize')" :text="t('staff.assess.exam.finalizeText')" :confirm-label="t('staff.assess.exam.finalize')" :busy="busy" :error="error" confirm-testid="exam-finalize-ok" @update:model-value="(v: boolean) => { if (!v) finalizing = null }" @confirm="finalize">
      <v-checkbox v-model="absent" :label="t('staff.assess.exam.absent')" density="compact" hide-details />
      <v-text-field v-if="absent" v-model="absentReason" :label="t('staff.assess.reason')" />
    </ConfirmDialog>
  </div>
</template>
