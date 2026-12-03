<script setup lang="ts">
import type { ProjectListItem, WorkflowReport } from '@yoda/shared'
import { localized } from '~/utils/localized'

/**
 * ภาพรวมขั้นตอนงาน (workflow customization §9.3): how each workflow runs in the projects the viewer looks after
 * (admins: every project; PMs: theirs): time to finish, time per step, how often the AI's workflow pick was corrected,
 * and what may need editing. Numbers only.
 */
const { t, locale } = useI18n()
const api = useApi()
const route = useRoute()
const router = useRouter()

const report = ref<WorkflowReport | null>(null)
const projects = ref<ProjectListItem[]>([])
const projectId = ref<string | null>(typeof route.query.project === 'string' ? route.query.project : null)
const days = ref<number>(Number(route.query.days) || 90)
const loadError = ref('')
const loadFailure = ref<unknown>(null)
const forbidden = ref(false)
const loading = ref(false)

async function load() {
  loadError.value = ''
  forbidden.value = false
  loading.value = true
  try {
    const [r, ps] = await Promise.all([
      api<WorkflowReport>('/workflows/report', { query: { days: days.value, ...(projectId.value ? { projectId: projectId.value } : {}) } }),
      projects.value.length ? Promise.resolve(projects.value) : api<ProjectListItem[]>('/projects'),
    ])
    report.value = r
    projects.value = ps
  } catch (e) {
    if (errorKey(e) === 'errors.forbidden') forbidden.value = true
    else {
      loadError.value = t(errorKey(e))
      loadFailure.value = e
    }
  } finally {
    loading.value = false
  }
}
onMounted(load)
watch([projectId, days], () => {
  void router.replace({ query: { ...(projectId.value ? { project: projectId.value } : {}), days: String(days.value) } })
  void load()
})

/** Projects the viewer may pick: those the report covers (it only lists what they may see). */
const projectItems = computed(() => {
  const covered = new Set((report.value?.projects ?? []).map(p => p.projectId))
  return projects.value.filter(p => covered.has(p.id) || p.id === projectId.value).map(p => ({ value: p.id, title: p.name }))
})
const dayItems = computed(() => [30, 90, 180, 365].map(n => ({ value: n, title: t('workflowReport.lastDays', { n }) })))

/** Hours as "2.5 ชม." or "3.1 วัน". */
function span(h: number | null): string {
  if (h === null) return '–'
  return h < 48 ? t('workflowReport.hours', { n: h }) : t('workflowReport.daysN', { n: Math.round((h / 24) * 10) / 10 })
}
const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : '–')
const totals = computed(() => {
  const ps = report.value?.projects ?? []
  return { decided: ps.reduce((a, p) => a + p.decided, 0), corrected: ps.reduce((a, p) => a + p.corrected, 0) }
})
const suggestionRows = computed(() => {
  const s = report.value?.stepSuggestions
  if (!s) return []
  return (['skip', 'add'] as const).map(action => ({
    action,
    total: Object.values(s[action]).reduce((a, n) => a + n, 0),
    outcomes: Object.entries(s[action]).sort((a, b) => b[1] - a[1]),
  }))
})
const empty = computed(() => !!report.value && !report.value.workflows.length)
</script>

<template>
  <div data-testid="workflow-report-page">
    <PageHeader :title="t('workflowReport.title')">
      <template #context><NuxtLink to="/workflows">{{ t('workflowEditor.title') }}</NuxtLink></template>
      <template #meta><span>{{ t('workflowReport.hint') }}</span></template>
    </PageHeader>

    <EmptyState v-if="forbidden" data-testid="workflow-report-forbidden" icon="mdi-lock-outline" :title="t('workflowReport.forbidden')" :text="t('workflowReport.forbiddenHint')" />
    <ErrorState v-else-if="loadError" :title="loadError" :error="loadFailure" @retry="load" />
    <SkeletonList v-else-if="!report" />
    <template v-else>
      <div class="wr-filters mb-4">
        <v-autocomplete
          v-model="projectId"
          :items="projectItems"
          :label="t('workflowReport.project')"
          :placeholder="t('workflowReport.allProjects')"
          persistent-placeholder
          clearable
          hide-details
          density="compact"
          data-testid="workflow-report-project"
        />
        <v-select v-model="days" :items="dayItems" :label="t('workflowReport.period')" hide-details density="compact" data-testid="workflow-report-days" />
        <v-progress-circular v-if="loading" indeterminate size="20" width="2" color="primary" />
      </div>

      <section class="mb-6" data-testid="workflow-report-picks">
        <h2 class="text-subtitle-1 font-weight-medium mb-1">{{ t('workflowReport.picks') }}</h2>
        <p class="text-body-2 text-medium-emphasis mb-3">{{ t('workflowReport.picksHint') }}</p>
        <div class="wr-tiles mb-3">
          <v-card variant="outlined" class="pa-3">
            <div class="text-caption text-medium-emphasis">{{ t('workflowReport.decided') }}</div>
            <div class="text-h6">{{ totals.decided }}</div>
          </v-card>
          <v-card variant="outlined" class="pa-3">
            <div class="text-caption text-medium-emphasis">{{ t('workflowReport.corrected') }}</div>
            <div class="text-h6">{{ totals.corrected }} <span class="text-body-2 text-medium-emphasis">({{ pct(totals.corrected, totals.decided) }})</span></div>
          </v-card>
        </div>
        <v-card v-if="report.projects.length">
          <v-list lines="two" class="py-0">
            <template v-for="(p, i) in report.projects" :key="p.projectId">
              <v-divider v-if="i > 0" />
              <v-list-item :data-testid="`workflow-report-project-${p.projectId}`">
                <v-list-item-title class="wr-title">
                  <span class="font-weight-medium">{{ p.name }}</span>
                  <v-chip v-if="p.calibration.held" size="x-small" color="warning" variant="tonal" prepend-icon="mdi-hand-back-left-outline">{{ t('workflowReport.held') }}</v-chip>
                </v-list-item-title>
                <v-list-item-subtitle>
                  {{ t('workflowReport.projectPicks', { decided: p.decided, corrected: p.corrected }) }}
                  <span v-if="p.calibration.decided" class="d-block">{{ t('workflowReport.calibration', { days: p.calibration.windowDays, decided: p.calibration.decided, corrected: p.calibration.corrected }) }}</span>
                </v-list-item-subtitle>
              </v-list-item>
            </template>
          </v-list>
        </v-card>
      </section>

      <section class="mb-6" data-testid="workflow-report-workflows">
        <h2 class="text-subtitle-1 font-weight-medium mb-1">{{ t('workflowReport.workflows') }}</h2>
        <p class="text-body-2 text-medium-emphasis mb-3">{{ t('workflowReport.workflowsHint') }}</p>
        <EmptyState v-if="empty" data-testid="workflow-report-empty" icon="mdi-chart-timeline-variant" :title="t('workflowReport.none')" :text="t('workflowReport.noneHint')" />
        <v-expansion-panels v-else variant="accordion">
          <v-expansion-panel v-for="w in report.workflows" :key="w.key" :data-testid="`workflow-report-${w.key}`">
            <v-expansion-panel-title>
              <div class="wr-head">
                <span class="font-weight-medium">{{ localized(w.name, locale) }}</span>
                <span class="text-body-2 text-medium-emphasis">
                  {{ t('workflowReport.startedDone', { started: w.started, done: w.done }) }}
                  · {{ t('workflowReport.cycle', { median: span(w.cycle.medianHours), p90: span(w.cycle.p90Hours) }) }}
                </span>
              </div>
            </v-expansion-panel-title>
            <v-expansion-panel-text>
              <div class="wr-chips mb-3">
                <v-chip size="small" variant="tonal" prepend-icon="mdi-robot-outline">{{ t('workflowReport.wfPicks', { decided: w.picks.decided, corrected: w.picks.corrected }) }}</v-chip>
                <v-chip v-if="w.switchedAway" size="small" variant="tonal" prepend-icon="mdi-swap-horizontal">{{ t('workflowReport.switchedAway', { n: w.switchedAway }) }}</v-chip>
                <v-chip v-if="w.slaBreaches" size="small" color="error" variant="tonal" prepend-icon="mdi-timer-alert-outline">{{ t('workflowReport.slaBreaches', { n: w.slaBreaches }) }}</v-chip>
              </div>
              <div class="wr-table">
                <v-table density="compact">
                  <thead>
                    <tr>
                      <th>{{ t('workflowReport.step') }}</th>
                      <th class="text-end">{{ t('workflowReport.median') }}</th>
                      <th class="text-end">{{ t('workflowReport.p90') }}</th>
                      <th class="text-end">{{ t('workflowReport.passed') }}</th>
                      <th class="text-end">{{ t('workflowReport.skipped') }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="s in w.steps" :key="s.key">
                      <td>{{ localized(s.name, locale) }}</td>
                      <td class="text-end">{{ span(s.durations.medianHours) }}</td>
                      <td class="text-end">{{ span(s.durations.p90Hours) }}</td>
                      <td class="text-end">{{ s.passed }}</td>
                      <td class="text-end">{{ s.skipped }}</td>
                    </tr>
                    <tr v-if="!w.steps.length"><td colspan="5" class="text-medium-emphasis">{{ t('workflowReport.noSteps') }}</td></tr>
                  </tbody>
                </v-table>
              </div>
            </v-expansion-panel-text>
          </v-expansion-panel>
        </v-expansion-panels>
      </section>

      <section class="mb-6" data-testid="workflow-report-suggestions">
        <h2 class="text-subtitle-1 font-weight-medium mb-1">{{ t('workflowReport.adaptive') }}</h2>
        <p class="text-body-2 text-medium-emphasis mb-3">{{ t('workflowReport.adaptiveHint') }}</p>
        <div class="wr-tiles">
          <v-card v-for="r in suggestionRows" :key="r.action" variant="outlined" class="pa-3">
            <div class="text-caption text-medium-emphasis">{{ t(`workflowReport.action.${r.action}`) }}</div>
            <div class="text-h6">{{ r.total }}</div>
            <div class="text-body-2 text-medium-emphasis">
              <span v-for="([o, n], i) in r.outcomes" :key="o">{{ i ? ' · ' : '' }}{{ t(`workflowReport.outcome.${o}`) }} {{ n }}</span>
            </div>
          </v-card>
        </div>
      </section>

      <section v-if="report.unused.length || report.alwaysSkipped.length" class="mb-6" data-testid="workflow-report-review">
        <h2 class="text-subtitle-1 font-weight-medium mb-1">{{ t('workflowReport.review') }}</h2>
        <p class="text-body-2 text-medium-emphasis mb-3">{{ t('workflowReport.reviewHint') }}</p>
        <v-card>
          <v-list class="py-0">
            <v-list-item v-for="s in report.alwaysSkipped" :key="`${s.key}:${s.step}`" :to="`/workflows/${s.key}`" prepend-icon="mdi-debug-step-over">
              <v-list-item-title class="wr-wrap">{{ t('workflowReport.alwaysSkipped', { step: localized(s.name, locale), n: s.count }) }}</v-list-item-title>
              <v-list-item-subtitle>{{ s.key }}</v-list-item-subtitle>
            </v-list-item>
            <v-list-item v-for="u in report.unused" :key="u.key" :to="`/workflows/${u.key}`" prepend-icon="mdi-sleep">
              <v-list-item-title class="wr-wrap">{{ t('workflowReport.unused', { name: localized(u.name, locale) }) }}</v-list-item-title>
            </v-list-item>
          </v-list>
        </v-card>
      </section>
    </template>
  </div>
</template>

<style scoped>
.wr-filters { display: flex; flex-wrap: wrap; gap: 12px 16px; align-items: center; }
.wr-filters > :first-child { flex: 1 1 240px; max-width: 420px; }
.wr-filters > :nth-child(2) { flex: 0 1 200px; }
.wr-tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(160px, 1fr)); gap: 12px; }
.wr-title, .wr-chips { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; white-space: normal; }
.wr-head { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.wr-table { overflow-x: auto; }
.wr-wrap { white-space: normal; }
</style>
