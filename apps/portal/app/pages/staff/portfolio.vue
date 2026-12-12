<script setup lang="ts">
import type { CareerTrackOption, MyPortfolio, Portfolio } from '@yoda/shared'
import AssessmentCard from '~/components/staff/AssessmentCard.vue'
import PortfolioView from '~/components/staff/PortfolioView.vue'
import { levelsUpTo } from '~/utils/planning'
import { countdownOf } from '~/utils/portfolio'
import { hrErrorKey } from '~/utils/staff'

/**
 * แฟ้มผลงาน (บุคลากรและสมรรถนะ, phase 4, §6.4). Without `?id`: my portfolio for a cycle, opened with the level my
 * supervisor's approved plan expects (else my own goal); choosing another track closes the open one, which is kept.
 * With `?id`: a portfolio I may read (my team's as their supervisor today, anyone's as an HR reader, recorded in the
 * person's access history), read-only.
 */
const { t } = useI18n()
const api = useApi()
const route = useRoute()
const router = useRouter()
const { date, dateTime } = useDateFormat()

const viewId = computed(() => (route.query.id as string | undefined) ?? null)
const mine = ref<MyPortfolio | null>(null)
const other = ref<Portfolio | null>(null)
const tracks = ref<CareerTrackOption[]>([])
const loadFailure = ref<unknown>(null)
async function load() {
  loadFailure.value = null
  try {
    if (viewId.value) {
      other.value = await api<Portfolio>(`/hr/portfolios/${viewId.value}`)
      return
    }
    const q = route.query.cycle ? `?cycleId=${route.query.cycle as string}` : ''
    const [m, tr] = await Promise.all([api<MyPortfolio>(`/hr/portfolio/mine${q}`), tracks.value.length ? Promise.resolve(tracks.value) : api<CareerTrackOption[]>('/hr/planning/tracks')])
    mine.value = m
    tracks.value = tr
    form.trackId = m.portfolio?.trackId ?? m.suggested?.trackId ?? tr[0]?.id ?? ''
    form.targetLevel = m.portfolio?.targetLevel ?? m.suggested?.targetLevel ?? 1
  } catch (e) {
    loadFailure.value = e
  }
}
onMounted(load)
watch(viewId, load)

const cycleId = computed({
  get: () => mine.value?.cycleId ?? null,
  set: (id) => {
    if (!id) return
    void router.replace({ query: { ...route.query, cycle: id } }).then(load)
  },
})
function changed(p: Portfolio) {
  if (viewId.value) other.value = p
  else if (mine.value) mine.value.portfolio = p
}

// ---- open (or change track) ----
const form = reactive({ trackId: '', targetLevel: 1 })
const changing = ref(false)
const busy = ref(false)
const error = ref('')
const maxLevel = computed(() => tracks.value.find((x) => x.id === form.trackId)?.maxLevel ?? 4)
const countdown = computed(() => (mine.value ? countdownOf(mine.value.cutoff) : null))
async function openPortfolio() {
  if (!mine.value?.cycleId) return
  busy.value = true
  error.value = ''
  try {
    mine.value = await api<MyPortfolio>('/hr/portfolio', { method: 'POST', body: { cycleId: mine.value.cycleId, trackId: form.trackId, targetLevel: form.targetLevel } })
    changing.value = false
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div>
    <PageHeader :title="t('nav.staff.portfolio')">
      <template #meta><span>{{ viewId ? t('staff.portfolio.readHint') : t('staff.portfolio.hint') }}</span></template>
      <template v-if="viewId" #actions><v-btn variant="text" prepend-icon="mdi-arrow-left" to="/staff/portfolios">{{ t('nav.staff.portfolios') }}</v-btn></template>
    </PageHeader>
    <ErrorState v-if="loadFailure" :error="loadFailure" data-testid="portfolio-error" @retry="load" />
    <template v-else-if="viewId">
      <v-card v-if="!other"><SkeletonList :rows="4" /></v-card>
      <PortfolioView v-else :portfolio="other" @changed="changed" />
    </template>
    <v-card v-else-if="!mine"><SkeletonList :rows="4" /></v-card>
    <template v-else>
      <EmptyState v-if="!mine.cycles.length" icon="mdi-timeline-clock-outline" :title="t('staff.mine.noCycle')" data-testid="portfolio-no-cycle" />
      <template v-else>
        <div class="d-flex flex-wrap align-center ga-3 mb-2">
          <v-select v-model="cycleId" :items="mine.cycles" item-value="id" item-title="label" :label="t('staff.plan.cycle')" density="compact" hide-details style="max-width: 420px" data-testid="portfolio-cycle" />
          <v-btn v-if="mine.portfolio?.canEdit && !changing" size="small" variant="text" prepend-icon="mdi-swap-horizontal" data-testid="portfolio-change-track" @click="changing = true">{{ t('staff.portfolio.changeTrack') }}</v-btn>
        </div>
        <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
        <v-card v-if="!mine.portfolio || changing" class="mb-4" data-testid="portfolio-open">
          <v-card-title class="text-subtitle-1">{{ mine.portfolio ? t('staff.portfolio.changeTrack') : t('staff.portfolio.open') }}</v-card-title>
          <v-card-subtitle>
            <template v-if="mine.suggested">{{ t(`staff.portfolio.suggested.${mine.suggested.from}`) }}</template>
            <template v-if="countdown"> · {{ t(countdown.key, { ...countdown.values, date: countdown.values.date ? date(String(countdown.values.date)) : '' }) }}</template>
          </v-card-subtitle>
          <v-card-text>
            <p v-if="mine.portfolio" class="text-body-2 mb-2">{{ t('staff.portfolio.changeTrackHint') }}</p>
            <div class="d-flex flex-wrap ga-3">
              <v-select v-model="form.trackId" :items="tracks" item-value="id" :item-title="(x: CareerTrackOption) => `${x.code} ${x.nameTh}`" :label="t('staff.plan.track')" style="min-width: 260px" />
              <v-select v-model="form.targetLevel" :items="levelsUpTo(maxLevel)" :label="t('staff.mine.targetLevel')" style="max-width: 160px" />
            </div>
            <div class="d-flex ga-2">
              <v-btn color="primary" variant="flat" :loading="busy" :disabled="!form.trackId || !mine.cutoff.open" data-testid="portfolio-open-save" @click="openPortfolio">{{ mine.portfolio ? t('staff.portfolio.changeTrack') : t('staff.portfolio.open') }}</v-btn>
              <v-btn v-if="changing" variant="text" @click="changing = false">{{ t('common.cancel') }}</v-btn>
            </div>
          </v-card-text>
        </v-card>
        <AssessmentCard v-if="mine.cycleId" :cycle-id="mine.cycleId" :portfolio-id="mine.portfolio?.state === 'open' ? mine.portfolio.id : null" @changed="load" />
        <PortfolioView v-if="mine.portfolio" :portfolio="mine.portfolio" @changed="changed" />
        <div v-if="mine.closed.length" class="text-caption text-medium-emphasis mt-2" data-testid="portfolio-closed">
          {{ t('staff.portfolio.closedList') }}
          <span v-for="c in mine.closed" :key="c.id" class="me-2">{{ c.trackCode }} {{ t('staff.plan.levelN', { n: c.targetLevel }) }}<template v-if="c.closedAt"> ({{ dateTime(c.closedAt) }})</template></span>
        </div>
      </template>
    </template>
  </div>
</template>
