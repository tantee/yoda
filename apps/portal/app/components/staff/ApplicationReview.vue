<script setup lang="ts">
import type { ApplicationDetail, ApplicationEvidence } from '@yoda/shared'
import { OUTCOME_COLOR, APPLICATION_STATE_COLOR } from '~/utils/assessment'
import { hrErrorKey } from '~/utils/staff'

/**
 * One application under review (บุคลากรและสมรรถนะ, phase 5, §6.4, §7.1): the submitted snapshot (evidence versions,
 * flagged and stale ones marked), the deterministic scorer beside it for the committee and HR admins, every decision
 * with who and why, and the reader's next step as the server allows it: the supervisor approves or returns with a
 * reason; the committee scores manual-review criteria with reasons and decides the document review. Nobody acts on
 * their own application (the server refuses it whatever grants they hold).
 */
const props = defineProps<{ id: string }>()
const { t } = useI18n()
const api = useApi()
const { date, dateTime } = useDateFormat()
const { downloadPath } = useUpload()

const app = ref<ApplicationDetail | null>(null)
const loadFailure = ref<unknown>(null)
async function load() {
  loadFailure.value = null
  try {
    app.value = await api<ApplicationDetail>(`/hr/applications/${props.id}`)
  } catch (e) {
    loadFailure.value = e
  }
}
onMounted(load)
watch(() => props.id, load)

const busy = ref(false)
const error = ref('')
async function run(path: string, body: Record<string, unknown>) {
  busy.value = true
  error.value = ''
  try {
    app.value = await api<ApplicationDetail>(`/hr/applications/${props.id}/${path}`, { method: 'POST', body: { ...body, commandId: crypto.randomUUID() } })
    reason.value = ''
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    busy.value = false
  }
}
const reason = ref('')
const manual = reactive<Record<string, { points: number | null; reason: string }>>({})
const manualOf = (id: string) => (manual[id] ??= { points: null, reason: '' })
async function download(e: ApplicationEvidence) {
  try {
    await downloadPath(`/hr/applications/${props.id}/evidence/${e.id}/file`, e.title)
  } catch (err) {
    error.value = t(hrErrorKey(err))
  }
}
</script>

<template>
  <ErrorState v-if="loadFailure" :error="loadFailure" data-testid="review-error" @retry="load" />
  <v-card v-else-if="!app"><SkeletonList :rows="4" quiet /></v-card>
  <div v-else data-testid="review-detail">
    <v-card class="mb-4">
      <v-card-title class="d-flex align-center flex-wrap ga-2">
        {{ app.name }} <span class="text-medium-emphasis text-body-2">{{ app.employeeId }}</span>
        <v-chip size="small" variant="tonal" :color="APPLICATION_STATE_COLOR[app.state]">{{ t(`staff.assess.state.${app.state}`) }}</v-chip>
        <v-chip size="small" variant="outlined">{{ t(`staff.assess.kind.${app.kind}`) }}</v-chip>
      </v-card-title>
      <v-card-subtitle>
        {{ app.cycleLabel }} · {{ app.trackCode }} {{ t('staff.plan.levelN', { n: app.targetLevel }) }} · {{ t('staff.assess.mine.submittedAt', { at: dateTime(app.submittedAt) }) }}
        <template v-if="app.autoSubmitted"> · {{ t('staff.assess.mine.autoSubmitted') }}</template>
      </v-card-subtitle>
      <v-card-text>
        <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
        <div class="text-caption text-medium-emphasis mb-2">{{ t('staff.assess.review.snapshot', { hash: app.snapshotHash.slice(0, 12) }) }}</div>
        <v-table density="compact" data-testid="review-evidence">
          <thead><tr><th>{{ t('staff.portfolio.evidenceTitle') }}</th><th>{{ t('staff.portfolio.workDate') }}</th><th>{{ t('staff.assess.review.flags') }}</th><th><span class="d-sr-only">{{ t('people.actions') }}</span></th></tr></thead>
          <tbody>
            <tr v-for="e in app.evidence" :key="e.id">
              <td>{{ e.title }} <span class="text-caption text-medium-emphasis">v{{ e.version }}</span></td>
              <td>{{ date(e.workDate) }}</td>
              <td>
                <v-chip v-if="e.flagged" size="x-small" color="warning" variant="tonal" class="me-1">{{ t('staff.assess.review.flagged') }}</v-chip>
                <v-chip v-if="e.stale" size="x-small" variant="tonal">{{ t('staff.portfolio.stale') }}</v-chip>
              </td>
              <td class="text-right"><v-btn v-if="e.source === 'file'" size="small" variant="text" prepend-icon="mdi-download-outline" @click="download(e)">{{ t('staff.portfolio.download') }}</v-btn></td>
            </tr>
          </tbody>
        </v-table>
      </v-card-text>
    </v-card>

    <v-card v-if="app.score" class="mb-4" data-testid="review-score">
      <v-card-title class="text-subtitle-1">{{ t('staff.assess.review.scorer') }}</v-card-title>
      <v-card-subtitle>{{ t('staff.assess.review.scorerHint') }}</v-card-subtitle>
      <v-card-text>
        <div v-for="k in app.score.competencies" :key="k.competencyId" class="mb-3">
          <div class="font-weight-medium">
            {{ k.code }} {{ k.title }} · {{ k.points }}/{{ k.maxPoints }} ({{ k.percent }}%)
            <v-chip v-if="k.reaches !== null" size="x-small" variant="tonal" :color="k.reaches ? 'success' : 'error'">{{ t(k.reaches ? 'staff.assess.review.reaches' : 'staff.assess.review.below') }}</v-chip>
            <span v-if="k.threshold" class="text-caption text-medium-emphasis"> {{ t('staff.portfolio.threshold', { op: k.threshold.operator, n: k.threshold.minPercent }) }}</span>
          </div>
          <div v-for="c in k.criteria" :key="c.criterionId" class="d-flex flex-wrap align-center ga-2 text-body-2 ms-4">
            <span>{{ c.code }} {{ c.title }}: {{ c.points }}/{{ c.maxPoints }} ({{ t('staff.assess.review.evidenceN', { n: c.evidenceCount }) }})</span>
            <v-chip v-if="c.pendingManual" size="x-small" color="warning" variant="tonal">{{ t('staff.assess.review.pendingManual') }}</v-chip>
            <template v-if="c.manualReview && app.can.score">
              <v-text-field v-model.number="manualOf(c.criterionId).points" type="number" min="0" :max="c.maxPoints" :label="t('staff.assess.review.points')" density="compact" hide-details style="max-width: 110px" />
              <v-text-field v-model="manualOf(c.criterionId).reason" :label="t('staff.assess.reason')" density="compact" hide-details style="min-width: 220px" />
              <v-btn size="small" variant="tonal" :loading="busy" :disabled="manualOf(c.criterionId).points === null || !manualOf(c.criterionId).reason.trim()" data-testid="review-manual-save" @click="run('scores', { criterionId: c.criterionId, points: manualOf(c.criterionId).points, reason: manualOf(c.criterionId).reason })">{{ t('common.save') }}</v-btn>
            </template>
          </div>
        </div>
        <v-chip size="small" variant="tonal" :color="app.score.passes ? 'success' : 'error'">{{ t(app.score.passes ? 'staff.assess.review.scorerPass' : 'staff.assess.review.scorerFail') }}</v-chip>
      </v-card-text>
    </v-card>

    <v-card v-if="app.can.supervisor || app.can.committee" class="mb-4" data-testid="review-actions">
      <v-card-title class="text-subtitle-1">{{ t(app.can.supervisor ? 'staff.assess.review.supervisorStep' : 'staff.assess.review.committeeStep') }}</v-card-title>
      <v-card-text>
        <v-text-field v-model="reason" :label="t('staff.assess.reason')" :hint="t(app.can.committee ? 'staff.assess.review.reasonRequired' : 'staff.assess.review.reasonOnReturn')" persistent-hint data-testid="review-reason" />
        <div class="d-flex flex-wrap ga-2 mt-2">
          <template v-if="app.can.supervisor">
            <v-btn color="primary" variant="flat" :loading="busy" data-testid="review-approve" @click="run('supervisor', { decision: 'approve', reason })">{{ t('staff.assess.review.approve') }}</v-btn>
            <v-btn variant="outlined" color="warning" :loading="busy" :disabled="!reason.trim()" data-testid="review-return" @click="run('supervisor', { decision: 'return', reason })">{{ t('staff.assess.review.return') }}</v-btn>
          </template>
          <template v-else>
            <v-btn color="success" variant="flat" :loading="busy" :disabled="!reason.trim()" data-testid="review-doc-pass" @click="run('committee', { decision: 'document_pass', reason })">{{ t('staff.assess.review.docPass') }}</v-btn>
            <v-btn color="error" variant="outlined" :loading="busy" :disabled="!reason.trim()" data-testid="review-doc-fail" @click="run('committee', { decision: 'document_fail', reason })">{{ t('staff.assess.review.docFail') }}</v-btn>
          </template>
        </div>
      </v-card-text>
    </v-card>

    <v-card class="mb-4" data-testid="review-decisions">
      <v-card-title class="text-subtitle-1">{{ t('staff.assess.review.history') }}</v-card-title>
      <v-list density="compact">
        <v-list-item v-for="d in app.decisions" :key="d.id" :title="`${t(`staff.assess.stage.${d.stage}`)}: ${d.decision}`" :subtitle="`${d.actorName ?? t('staff.assess.system')} (${t(`staff.assess.role.${d.actorRole}`)}) · ${dateTime(d.createdAt)}${d.reason ? ` · ${d.reason}` : ''}`">
          <template v-if="d.alsoSupervisor" #append><v-chip size="x-small" color="warning" variant="tonal" data-testid="decision-also-supervisor">{{ t('staff.assess.review.alsoSupervisor') }}</v-chip></template>
        </v-list-item>
      </v-list>
      <v-card-text v-if="app.result">
        <v-chip size="small" variant="tonal" :color="OUTCOME_COLOR[app.result.outcome]">{{ t(`staff.assess.outcome.${app.result.outcome}`) }}</v-chip>
        <span class="text-body-2 ms-2">{{ t('staff.assess.mine.meeting', { title: app.result.meetingTitle, at: date(app.result.meetingAt) }) }}</span>
      </v-card-text>
    </v-card>
  </div>
</template>
