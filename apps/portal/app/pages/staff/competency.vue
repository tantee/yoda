<script setup lang="ts">
import type { CareerTrackOption, Idp, MyCompetency, MyPortfolio, PersonalGoal } from '@yoda/shared'
import CertificationTable from '~/components/staff/CertificationTable.vue'
import { beYear } from '~/utils/competency'
import { CERT_STATUS_COLOR, levelsUpTo } from '~/utils/planning'
import { countdownOf } from '~/utils/portfolio'
import { hrErrorKey } from '~/utils/staff'

/**
 * สมรรถนะของฉัน (บุคลากรและสมรรถนะ, phase 3, §6.3): my certification status (derived from history and the policy),
 * the level my supervisor expects of me this cycle and the skills their plan chose for it, my IDP (the supervisor's
 * text, once the plan is approved; never the AI draft) with my comment, and my own goal, which is mine alone.
 */
const { t } = useI18n()
const api = useApi()
const route = useRoute()
const router = useRouter()
const { date, dateTime } = useDateFormat()

const data = ref<MyCompetency | null>(null)
const portfolio = ref<MyPortfolio | null>(null)
const countdown = computed(() => (portfolio.value ? countdownOf(portfolio.value.cutoff) : null))
const tracks = ref<CareerTrackOption[]>([])
const loadFailure = ref<unknown>(null)
async function load(cycleId?: string) {
  loadFailure.value = null
  try {
    const q = cycleId ? `?cycleId=${cycleId}` : ''
    const [d, tr] = await Promise.all([api<MyCompetency>(`/hr/me/competency${q}`), tracks.value.length ? Promise.resolve(tracks.value) : api<CareerTrackOption[]>('/hr/planning/tracks')])
    data.value = d
    tracks.value = tr
    resetGoal(d.goal)
    comment.value = d.idp?.staffComment ?? ''
    // แฟ้มผลงาน (phase 4): a summary with a link; the page works without it.
    portfolio.value = d.cycle ? await api<MyPortfolio>(`/hr/portfolio/mine?cycleId=${d.cycle.id}`).catch(() => null) : null
  } catch (e) {
    loadFailure.value = e
  }
}
onMounted(() => load(route.query.cycle as string | undefined))
const cycleId = computed({
  get: () => data.value?.cycle?.id ?? null,
  set: (id) => {
    if (!id) return
    void router.replace({ query: { ...route.query, cycle: id } })
    void load(id)
  },
})

// ---- my goal ----
const goal = reactive({ trackId: '', targetLevel: 1, note: '' })
const goalBusy = ref(false)
const goalError = ref('')
const goalSaved = ref(false)
function resetGoal(g: PersonalGoal | null) {
  goal.trackId = g?.trackId ?? data.value?.expectation?.trackId ?? tracks.value[0]?.id ?? ''
  goal.targetLevel = g?.targetLevel ?? 1
  goal.note = g?.note ?? ''
}
const goalMax = computed(() => tracks.value.find((x) => x.id === goal.trackId)?.maxLevel ?? 4)
async function saveGoal() {
  if (!data.value?.cycle) return
  goalBusy.value = true
  goalError.value = ''
  goalSaved.value = false
  try {
    data.value.goal = await api<PersonalGoal>('/hr/me/goal', { method: 'PUT', body: { cycleId: data.value.cycle.id, trackId: goal.trackId, targetLevel: goal.targetLevel, note: goal.note, version: data.value.goal?.version ?? 0 } })
    goalSaved.value = true
  } catch (e) {
    goalError.value = t(hrErrorKey(e))
  } finally {
    goalBusy.value = false
  }
}

// ---- my comment on the IDP ----
const comment = ref('')
const commentBusy = ref(false)
const commentError = ref('')
async function saveComment() {
  const idp = data.value?.idp
  if (!idp) return
  commentBusy.value = true
  commentError.value = ''
  try {
    data.value!.idp = await api<Idp>(`/hr/idps/${idp.id}/comment`, { method: 'POST', body: { comment: comment.value, version: idp.version } })
  } catch (e) {
    commentError.value = t(hrErrorKey(e))
  } finally {
    commentBusy.value = false
  }
}
</script>

<template>
  <div>
    <PageHeader :title="t('nav.staff.competency')">
      <template #meta><span>{{ t('staff.mine.hint') }}</span></template>
    </PageHeader>
    <ErrorState v-if="loadFailure" :error="loadFailure" data-testid="my-competency-error" @retry="load()" />
    <v-card v-else-if="!data"><SkeletonList :rows="4" /></v-card>
    <template v-else>
      <v-select v-if="data.cycles.length" v-model="cycleId" :items="data.cycles" item-value="id" :item-title="(c) => `${c.label} (${beYear(c.assessmentFy)})`" :label="t('staff.plan.cycle')" density="compact" style="max-width: 420px" data-testid="my-cycle" />

      <v-row>
        <v-col cols="12" md="6">
          <v-card class="mb-4" data-testid="my-certification">
            <v-card-title class="text-subtitle-1">{{ t('staff.mine.certification') }}</v-card-title>
            <v-card-text>
              <div class="d-flex align-center ga-2">
                <span v-if="data.certification.level" class="text-h6">{{ data.certification.trackCode }} {{ t('staff.plan.levelN', { n: data.certification.level }) }}</span>
                <v-chip :color="CERT_STATUS_COLOR[data.certification.status]" size="small" variant="tonal">{{ t(`staff.cert.status.${data.certification.status}`) }}</v-chip>
              </div>
              <p v-if="data.certification.expiresOn" class="text-body-2 mt-1">{{ t('staff.cert.expiresOn', { date: date(data.certification.expiresOn) }) }}</p>
              <p class="text-caption text-medium-emphasis mt-2">{{ t(`staff.cert.explain.${data.certification.status}`) }}</p>
            </v-card-text>
          </v-card>

          <v-card class="mb-4" data-testid="my-expectation">
            <v-card-title class="text-subtitle-1">{{ t('staff.mine.expectation') }}</v-card-title>
            <v-card-text>
              <template v-if="data.expectation">
                <div class="text-h6">{{ data.expectation.trackCode }} {{ data.expectation.trackName }} · {{ t('staff.plan.levelN', { n: data.expectation.expectedLevel }) }}</div>
                <p class="text-body-2">{{ t('staff.mine.setBy', { name: data.expectation.setBy ?? t('staff.mine.imported'), at: dateTime(data.expectation.createdAt) }) }}</p>
                <p v-if="data.expectation.reason" class="text-body-2">{{ data.expectation.reason }}</p>
                <p v-if="data.portfolioClosesOn" class="text-body-2 mt-2">{{ t('staff.mine.portfolioCloses', { date: date(data.portfolioClosesOn) }) }}</p>
                <div v-for="g in data.skills" :key="g.competencyCode" class="mt-3">
                  <div class="text-subtitle-2">{{ g.competencyCode }} {{ g.competencyTitle }}</div>
                  <v-chip v-for="s in g.skills" :key="s.skillId" size="small" class="me-1 mt-1">{{ s.title }}</v-chip>
                </div>
              </template>
              <p v-else class="text-body-2 text-medium-emphasis" data-testid="my-expectation-none">{{ t(data.cycle ? 'staff.mine.noExpectation' : 'staff.mine.noCycle') }}</p>
            </v-card-text>
          </v-card>
        </v-col>

        <v-col cols="12" md="6">
          <v-card v-if="portfolio && countdown" class="mb-4" data-testid="my-portfolio-summary">
            <v-card-title class="text-subtitle-1">{{ t('nav.staff.portfolio') }}</v-card-title>
            <v-card-text>
              <v-chip :color="countdown.color" size="small" variant="tonal" prepend-icon="mdi-timer-sand">{{ t(countdown.key, { ...countdown.values, date: countdown.values.date ? date(String(countdown.values.date)) : '' }) }}</v-chip>
              <p v-if="portfolio.portfolio" class="text-body-2 mt-2">
                {{ t('staff.portfolio.summary', { met: portfolio.portfolio.coverage.criteriaMet, total: portfolio.portfolio.coverage.criteria, n: portfolio.portfolio.evidence.length }) }}
              </p>
              <p v-else class="text-body-2 text-medium-emphasis mt-2">{{ t('staff.portfolio.notOpenedYet') }}</p>
              <v-btn size="small" variant="tonal" class="mt-2" :to="`/staff/portfolio?cycle=${portfolio.cycleId}`" data-testid="my-portfolio-link">{{ t('staff.portfolio.goTo') }}</v-btn>
            </v-card-text>
          </v-card>

          <v-card class="mb-4" data-testid="my-idp">
            <v-card-title class="text-subtitle-1">{{ t('staff.idp.title') }}</v-card-title>
            <v-card-text>
              <template v-if="data.idp && data.idp.humanText">
                <div style="white-space: pre-wrap" data-testid="my-idp-text">{{ data.idp.humanText }}</div>
                <p v-if="data.idp.editedBy && data.idp.editedAt" class="text-caption text-medium-emphasis mt-1">{{ t('staff.idp.editedBy', { name: data.idp.editedBy, at: dateTime(data.idp.editedAt) }) }}</p>
                <v-alert v-if="commentError" type="error" variant="tonal" density="compact" class="mt-3" data-testid="action-error">{{ commentError }}</v-alert>
                <v-textarea v-model="comment" :label="t('staff.idp.myComment')" rows="2" auto-grow counter="1000" class="mt-3" data-testid="my-idp-comment" />
                <v-btn size="small" variant="tonal" :loading="commentBusy" :disabled="comment.trim() === data.idp.staffComment" data-testid="my-idp-comment-save" @click="saveComment">{{ t('staff.idp.sendComment') }}</v-btn>
              </template>
              <p v-else class="text-body-2 text-medium-emphasis">{{ t('staff.idp.none') }}</p>
            </v-card-text>
          </v-card>

          <v-card v-if="data.cycle" class="mb-4" data-testid="my-goal">
            <v-card-title class="text-subtitle-1">{{ t('staff.mine.goal') }}</v-card-title>
            <v-card-subtitle>{{ t('staff.mine.goalHint') }}</v-card-subtitle>
            <v-card-text>
              <v-alert v-if="goalError" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ goalError }}</v-alert>
              <v-select v-model="goal.trackId" :items="tracks" item-value="id" :item-title="(x: CareerTrackOption) => `${x.code} ${x.nameTh}`" :label="t('staff.plan.track')" />
              <v-select v-model="goal.targetLevel" :items="levelsUpTo(goalMax)" :label="t('staff.mine.targetLevel')" />
              <v-textarea v-model="goal.note" :label="t('staff.mine.goalNote')" rows="2" auto-grow counter="1000" />
              <div class="d-flex align-center ga-2">
                <v-btn color="primary" variant="flat" :loading="goalBusy" :disabled="!goal.trackId" data-testid="my-goal-save" @click="saveGoal">{{ t('common.save') }}</v-btn>
                <span v-if="goalSaved" class="text-caption text-success">{{ t('staff.mine.goalSaved') }}</span>
              </div>
            </v-card-text>
          </v-card>
        </v-col>
      </v-row>

      <v-card v-if="data.certifications.length || data.legacyResults.length" data-testid="my-history">
        <v-card-title class="text-subtitle-1">{{ t('staff.cert.history') }}</v-card-title>
        <CertificationTable :certifications="data.certifications" :legacy-results="data.legacyResults" />
      </v-card>
    </template>
  </div>
</template>
