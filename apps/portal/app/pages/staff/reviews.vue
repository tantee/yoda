<script setup lang="ts">
import type { ApplicationSummary, PlanningContext } from '@yoda/shared'
import ApplicationReview from '~/components/staff/ApplicationReview.vue'
import { APPLICATION_STATE_COLOR } from '~/utils/assessment'
import { beYear } from '~/utils/competency'
import { hrErrorKey } from '~/utils/staff'

/**
 * พิจารณาใบสมัคร (บุคลากรและสมรรถนะ, phase 5, §6.4, §7.1): the review queues of a cycle. A supervisor sees their team
 * today; a committee member the applications of their track groups (flagged, unreadable and stale evidence first);
 * HR readers all of them. Committee and HR lists and openings are recorded in the person's access history.
 */
const { t } = useI18n()
const api = useApi()
const route = useRoute()
const router = useRouter()
const { dateTime } = useDateFormat()
const { hr } = useHr()

const viewId = computed(() => (route.query.id as string | undefined) ?? null)
const views = computed(() => {
  const out: ('supervisor' | 'committee' | 'hr')[] = []
  if (hr.value?.isSupervisor) out.push('supervisor')
  if (hr.value?.committeeGroups?.length) out.push('committee')
  if (hr.value?.grants.some((g) => g === 'hr_admin' || g === 'hr_viewer')) out.push('hr')
  return out
})
const view = ref<'supervisor' | 'committee' | 'hr'>('supervisor')
const context = ref<PlanningContext | null>(null)
const cycleId = ref<string | null>(null)
const list = ref<ApplicationSummary[] | null>(null)
const loadFailure = ref<unknown>(null)
const error = ref('')
async function load() {
  loadFailure.value = null
  try {
    context.value = await api<PlanningContext>('/hr/planning')
    cycleId.value = (route.query.cycle as string | undefined) ?? context.value.window?.cycleId ?? context.value.cycles[0]?.id ?? null
    view.value = (route.query.view as typeof view.value | undefined) ?? views.value[0] ?? 'supervisor'
    await loadList()
  } catch (e) {
    loadFailure.value = e
  }
}
async function loadList() {
  if (!cycleId.value || viewId.value) return
  error.value = ''
  list.value = null
  try {
    list.value = await api<ApplicationSummary[]>(`/hr/applications?cycleId=${cycleId.value}&view=${view.value}`)
  } catch (e) {
    list.value = []
    error.value = t(hrErrorKey(e))
  }
}
onMounted(load)
watch([cycleId, view], ([c, v], [oc, ov]) => {
  if (!oc || (c === oc && v === ov)) return
  void router.replace({ query: { ...route.query, cycle: c ?? undefined, view: v } })
  void loadList()
})
watch(viewId, (v) => { if (!v) void loadList() })
</script>

<template>
  <div>
    <PageHeader :title="t('nav.staff.reviews')">
      <template #meta><span>{{ t('staff.assess.review.hint') }}</span></template>
      <template v-if="viewId" #actions><v-btn variant="text" prepend-icon="mdi-arrow-left" :to="{ query: { ...route.query, id: undefined } }">{{ t('nav.staff.reviews') }}</v-btn></template>
    </PageHeader>
    <ApplicationReview v-if="viewId" :id="viewId" />
    <ErrorState v-else-if="loadFailure" :error="loadFailure" data-testid="reviews-error" @retry="load" />
    <v-card v-else-if="!context"><SkeletonList :rows="4" /></v-card>
    <EmptyState v-else-if="!context.cycles.length" icon="mdi-timeline-clock-outline" :title="t('staff.plan.noCycle')" />
    <template v-else>
      <div class="d-flex flex-wrap ga-3 mb-2">
        <v-select v-model="cycleId" :items="context.cycles" item-value="id" :item-title="(c) => `${c.label} (${beYear(c.assessmentFy)})`" :label="t('staff.plan.cycle')" density="compact" hide-details style="max-width: 420px" data-testid="reviews-cycle" />
        <v-btn-toggle v-if="views.length > 1" v-model="view" mandatory density="compact" variant="outlined" data-testid="reviews-view">
          <v-btn v-for="v in views" :key="v" :value="v">{{ t(`staff.assess.review.view.${v}`) }}</v-btn>
        </v-btn-toggle>
      </div>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
      <v-card v-if="!list"><SkeletonList :rows="4" quiet /></v-card>
      <EmptyState v-else-if="!list.length" icon="mdi-clipboard-text-search-outline" :title="t('staff.assess.review.empty')" data-testid="reviews-empty" />
      <v-card v-else data-testid="reviews-list">
        <v-table>
          <thead>
            <tr>
              <th>{{ t('staff.field.name') }}</th>
              <th>{{ t('staff.plan.track') }}</th>
              <th>{{ t('staff.assess.stateLabel') }}</th>
              <th>{{ t('staff.assess.submitted') }}</th>
              <th class="text-right">{{ t('staff.assess.review.flagged') }}</th>
              <th><span class="d-sr-only">{{ t('people.actions') }}</span></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="a in list" :key="a.id" data-testid="reviews-row">
              <td class="font-weight-medium">{{ a.name }} <span class="text-caption text-medium-emphasis">{{ a.employeeId }}</span></td>
              <td>{{ a.trackCode }} {{ t('staff.plan.levelN', { n: a.targetLevel }) }} · {{ t(`staff.assess.kind.${a.kind}`) }}</td>
              <td><v-chip size="x-small" variant="tonal" :color="APPLICATION_STATE_COLOR[a.state]">{{ t(`staff.assess.state.${a.state}`) }}</v-chip></td>
              <td class="text-caption">{{ dateTime(a.submittedAt) }}<template v-if="a.autoSubmitted"> · {{ t('staff.assess.mine.autoSubmitted') }}</template></td>
              <td class="text-right">{{ a.flaggedCount || '–' }}</td>
              <td class="text-right"><v-btn size="small" variant="text" color="primary" :to="{ query: { ...route.query, id: a.id } }" data-testid="reviews-open">{{ t('staff.team.view') }}</v-btn></td>
            </tr>
          </tbody>
        </v-table>
      </v-card>
    </template>
  </div>
</template>
