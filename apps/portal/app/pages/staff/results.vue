<script setup lang="ts">
import type { Agenda, ApplicationDetail, ExamGroup, PlanningContext, Publication, Publishable, Rollover } from '@yoda/shared'
import { OUTCOME_COLOR } from '~/utils/assessment'
import { beYear } from '~/utils/competency'
import { hrErrorKey } from '~/utils/staff'

/**
 * ผลการประเมิน (บุคลากรและสมรรถนะ, phase 5, §6.4): what is ready to publish, the publications of a cycle (each citing
 * the committee meeting that approved it; never changed: a correction is a new publication with a reason) and the
 * rollover into the next cycle. HR admins publish, correct and roll over (never about themselves); HR viewers read.
 * A pass becomes a certification another HR admin verifies (four eyes).
 */
const { t } = useI18n()
const api = useApi()
const route = useRoute()
const router = useRouter()
const { date, dateTime } = useDateFormat()

const context = ref<PlanningContext | null>(null)
const cycleId = ref<string | null>(null)
const ready = ref<Publishable[]>([])
const pubs = ref<Publication[] | null>(null)
const meetings = ref<Agenda[]>([])
const rollover = ref<(Rollover & { pending: number }) | null>(null)
const loadFailure = ref<unknown>(null)
const error = ref('')
const manage = computed(() => !!context.value?.manage)
async function load() {
  loadFailure.value = null
  try {
    context.value = await api<PlanningContext>('/hr/planning')
    cycleId.value = (route.query.cycle as string | undefined) ?? context.value.window?.cycleId ?? context.value.cycles[0]?.id ?? null
    if (manage.value) meetings.value = (await api<Agenda[]>('/agendas').catch(() => [] as Agenda[])).filter((m) => m.state !== 'cancelled' && Date.parse(m.meetingAt) <= Date.now())
    await loadCycle()
  } catch (e) {
    loadFailure.value = e
  }
}
async function loadCycle() {
  if (!cycleId.value) return
  pubs.value = null
  error.value = ''
  try {
    const [p, r, roll] = await Promise.all([
      api<Publication[]>(`/hr/publications?cycleId=${cycleId.value}`),
      manage.value ? api<Publishable[]>(`/hr/publishable?cycleId=${cycleId.value}`) : Promise.resolve([]),
      manage.value ? api<Rollover & { pending: number }>(`/hr/cycles/${cycleId.value}/rollover`) : Promise.resolve(null),
    ])
    pubs.value = p
    ready.value = r
    rollover.value = roll
    picked.value = r.map((x) => x.applicationId)
  } catch (e) {
    pubs.value = []
    error.value = t(hrErrorKey(e))
  }
}
onMounted(load)
watch(cycleId, (v, old) => {
  if (!old || !v) return
  void router.replace({ query: { ...route.query, cycle: v } })
  void loadCycle()
})

const busy = ref(false)
async function run(fn: () => Promise<unknown>) {
  busy.value = true
  error.value = ''
  try {
    await fn()
    await loadCycle()
    return true
  } catch (e) {
    error.value = t(hrErrorKey(e))
    return false
  } finally {
    busy.value = false
  }
}

// ---- publish ----
const picked = ref<string[]>([])
const agendaId = ref<string | null>(null)
const pubReason = ref('')
const publish = () => run(() => api('/hr/publications', { method: 'POST', body: { cycleId: cycleId.value, agendaId: agendaId.value, applicationIds: picked.value, reason: pubReason.value, commandId: crypto.randomUUID() } }))

// ---- correct ----
const correcting = ref<{ applicationId: string; name: string } | null>(null)
const fix = reactive({ agendaId: null as string | null, reason: '', documentPassed: true, absent: false, scores: {} as Record<string, number | null> })
const fixComponents = ref<{ id: string; name: string; maxScore: number }[]>([])
async function startCorrection(applicationId: string, name: string) {
  correcting.value = { applicationId, name }
  Object.assign(fix, { agendaId: null, reason: '', documentPassed: true, absent: false, scores: {} })
  fixComponents.value = []
  const a = await api<ApplicationDetail>(`/hr/applications/${applicationId}`).catch(() => null)
  if (a?.examGroupId) {
    const g = await api<ExamGroup>(`/hr/exam-groups/${a.examGroupId}`).catch(() => null)
    fixComponents.value = g?.config?.components.map((c) => ({ id: c.id, name: c.name, maxScore: c.maxScore })) ?? []
  }
}
const correct = async () => {
  const scores = fixComponents.value.filter((c) => typeof fix.scores[c.id] === 'number').map((c) => ({ componentId: c.id, score: Number(fix.scores[c.id]) }))
  const ok = await run(() => api('/hr/corrections', { method: 'POST', body: { agendaId: fix.agendaId, applicationId: correcting.value!.applicationId, reason: fix.reason, documentPassed: fix.documentPassed, absent: fix.absent, ...(scores.length === fixComponents.value.length && scores.length ? { scores } : {}), commandId: crypto.randomUUID() } }))
  if (ok) correcting.value = null
}

// ---- rollover ----
const toCycleId = ref<string | null>(null)
const rollReason = ref('')
const laterCycles = computed(() => {
  const from = context.value?.cycles.find((c) => c.id === cycleId.value)
  return (context.value?.cycles ?? []).filter((c) => from && c.assessmentFy > from.assessmentFy)
})
const runRollover = () => run(() => api(`/hr/cycles/${cycleId.value}/rollover`, { method: 'POST', body: { toCycleId: toCycleId.value, reason: rollReason.value, commandId: crypto.randomUUID() } }))
</script>

<template>
  <div>
    <PageHeader :title="t('nav.staff.results')">
      <template #meta><span>{{ t('staff.assess.results.hint') }}</span></template>
    </PageHeader>
    <ErrorState v-if="loadFailure" :error="loadFailure" data-testid="results-error" @retry="load" />
    <v-card v-else-if="!context"><SkeletonList :rows="4" /></v-card>
    <EmptyState v-else-if="!context.cycles.length" icon="mdi-timeline-clock-outline" :title="t('staff.plan.noCycle')" />
    <template v-else>
      <v-select v-model="cycleId" :items="context.cycles" item-value="id" :item-title="(c) => `${c.label} (${beYear(c.assessmentFy)})`" :label="t('staff.plan.cycle')" density="compact" hide-details class="mb-3" style="max-width: 420px" data-testid="results-cycle" />
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>

      <v-card v-if="manage" class="mb-4" data-testid="results-publishable">
        <v-card-title class="text-subtitle-1">{{ t('staff.assess.results.ready', { n: ready.length }) }}</v-card-title>
        <v-card-text>
          <EmptyState v-if="!ready.length" icon="mdi-certificate-outline" :title="t('staff.assess.results.nothingReady')" />
          <template v-else>
            <v-table density="compact">
              <tbody>
                <tr v-for="r in ready" :key="r.applicationId">
                  <td style="width: 40px"><v-checkbox-btn v-model="picked" :value="r.applicationId" :aria-label="r.name" /></td>
                  <td>{{ r.name }} <span class="text-caption text-medium-emphasis">{{ r.employeeId }}</span></td>
                  <td>{{ r.trackCode }} {{ t('staff.plan.levelN', { n: r.targetLevel }) }}</td>
                  <td><v-chip size="x-small" variant="tonal" :color="OUTCOME_COLOR[r.outcome]">{{ t(`staff.assess.outcome.${r.outcome}`) }}</v-chip></td>
                  <td class="text-right">{{ r.examTotal ?? '–' }}</td>
                </tr>
              </tbody>
            </v-table>
            <div class="d-flex flex-wrap ga-3 mt-3">
              <v-select v-model="agendaId" :items="meetings" item-value="id" :item-title="(m: Agenda) => `${m.title} (${date(m.meetingAt)})`" :label="t('staff.assess.results.meeting')" density="compact" hide-details style="min-width: 320px" data-testid="results-meeting" />
              <v-text-field v-model="pubReason" :label="t('staff.assess.reason')" density="compact" hide-details style="min-width: 220px" />
              <v-btn color="primary" variant="flat" :loading="busy" :disabled="!agendaId || !picked.length" data-testid="results-publish" @click="publish">{{ t('staff.assess.results.publish', { n: picked.length }) }}</v-btn>
            </div>
            <p class="text-caption text-medium-emphasis mt-2 mb-0">{{ t('staff.assess.results.publishHint') }}</p>
          </template>
        </v-card-text>
      </v-card>

      <v-card v-if="!pubs"><SkeletonList :rows="3" quiet /></v-card>
      <EmptyState v-else-if="!pubs.length" icon="mdi-certificate-outline" :title="t('staff.assess.results.none')" data-testid="results-empty" />
      <v-card v-for="p in pubs" v-else :key="p.id" class="mb-4" data-testid="results-publication">
        <v-card-title class="text-subtitle-1">
          {{ p.meetingTitle }} <span class="text-medium-emphasis text-body-2">· {{ date(p.meetingAt) }}</span>
          <v-chip v-if="p.correctsId" size="x-small" variant="outlined" color="warning" class="ms-2">{{ t('staff.assess.correction') }}</v-chip>
        </v-card-title>
        <v-card-subtitle>{{ t('staff.assess.results.publishedBy', { name: p.publishedBy ?? '–', at: dateTime(p.publishedAt) }) }}<template v-if="p.reason"> · {{ p.reason }}</template></v-card-subtitle>
        <v-table density="compact">
          <tbody>
            <tr v-for="r in p.results" :key="r.id">
              <td>{{ r.name }} <span class="text-caption text-medium-emphasis">{{ r.employeeId }}</span></td>
              <td>{{ r.trackCode }}</td>
              <td><v-chip size="x-small" variant="tonal" :color="OUTCOME_COLOR[r.outcome]">{{ t(`staff.assess.outcome.${r.outcome}`) }}</v-chip> <span v-if="r.levelAwarded">{{ t('staff.plan.levelN', { n: r.levelAwarded }) }}</span></td>
              <td class="text-right">{{ r.examTotal ?? '–' }}</td>
              <td class="text-right"><v-btn v-if="manage" size="small" variant="text" data-testid="results-correct" @click="startCorrection(r.applicationId, r.name)">{{ t('staff.assess.results.correct') }}</v-btn></td>
            </tr>
          </tbody>
        </v-table>
      </v-card>

      <v-card v-if="rollover" class="mb-4" data-testid="results-rollover">
        <v-card-title class="text-subtitle-1">{{ t('staff.assess.rollover.title') }}</v-card-title>
        <v-card-subtitle>{{ rollover.id ? t('staff.assess.rollover.done', { name: rollover.runBy ?? '–', at: dateTime(rollover.runAt!) }) : t('staff.assess.rollover.preview', { date: rollover.effectiveFrom ? date(rollover.effectiveFrom) : '–' }) }}</v-card-subtitle>
        <v-card-text>
          <v-alert v-if="rollover.pending" type="info" variant="tonal" density="compact" class="mb-2">{{ t('staff.assess.rollover.pending', { n: rollover.pending }) }}</v-alert>
          <v-table density="compact">
            <tbody>
              <tr v-for="r in rollover.rows" :key="r.staffId">
                <td>{{ r.name }}</td>
                <td>{{ r.trackCode ?? '–' }}</td>
                <td>{{ t(`staff.assess.rollover.outcome.${r.outcome}`) }}</td>
                <td>{{ r.fromLevel ?? '–' }} → {{ r.toLevel ?? '–' }}</td>
                <td><v-chip v-if="r.mandatory" size="x-small" color="warning" variant="tonal">{{ t('staff.assess.mine.mandatory') }}</v-chip></td>
              </tr>
            </tbody>
          </v-table>
          <div v-if="!rollover.id" class="d-flex flex-wrap ga-3 mt-3">
            <v-select v-model="toCycleId" :items="laterCycles" item-value="id" item-title="label" :label="t('staff.assess.rollover.to')" density="compact" hide-details style="min-width: 260px" />
            <v-text-field v-model="rollReason" :label="t('staff.assess.reason')" density="compact" hide-details style="min-width: 220px" />
            <v-btn color="primary" variant="flat" :loading="busy" :disabled="!toCycleId || !rollReason.trim() || !!rollover.pending" data-testid="results-rollover-run" @click="runRollover">{{ t('staff.assess.rollover.run') }}</v-btn>
          </div>
        </v-card-text>
      </v-card>
    </template>

    <ConfirmDialog :model-value="!!correcting" :title="t('staff.assess.results.correctNamed', { name: correcting?.name ?? '' })" :text="t('staff.assess.results.correctText')" :confirm-label="t('staff.assess.results.correct')" :busy="busy" :error="error" confirm-testid="results-correct-ok" @update:model-value="(v: boolean) => { if (!v) correcting = null }" @confirm="correct">
      <v-select v-model="fix.agendaId" :items="meetings" item-value="id" :item-title="(m: Agenda) => `${m.title} (${date(m.meetingAt)})`" :label="t('staff.assess.results.meeting')" />
      <v-text-field v-model="fix.reason" :label="t('staff.assess.reason')" />
      <v-checkbox v-model="fix.documentPassed" :label="t('staff.assess.results.documentPassed')" density="compact" hide-details />
      <v-checkbox v-model="fix.absent" :label="t('staff.assess.exam.absent')" density="compact" hide-details />
      <div v-if="fixComponents.length && fix.documentPassed && !fix.absent" class="d-flex flex-wrap ga-2 mt-2">
        <v-text-field v-for="c in fixComponents" :key="c.id" v-model.number="fix.scores[c.id]" type="number" min="0" :max="c.maxScore" :label="c.name" density="compact" hide-details style="max-width: 140px" />
      </div>
    </ConfirmDialog>
  </div>
</template>
