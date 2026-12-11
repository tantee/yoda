<script setup lang="ts">
import type { CertPolicy, CompetencyContext, Cycle, CycleDetail, CycleState, RubricVersion, SkillReleaseDetail } from '@yoda/shared'
import { CYCLE_MOVES } from '@yoda/shared'
import CycleTimelineDialog from '~/components/staff/CycleTimelineDialog.vue'
import ReleaseView from '~/components/staff/ReleaseView.vue'
import { beYear, CYCLE_STATE_COLOR, phaseStatus } from '~/utils/competency'
import { hrErrorKey } from '~/utils/staff'
import { bangkokToday } from '~/utils/status'

/**
 * รอบประเมิน (บุคลากรและสมรรถนะ, phase 2): each cycle's phase timeline (published by HR admins, every change a new
 * revision with its reason), its state, and the skill set frozen for it. Everyone in the directory reads published
 * cycles; the phases also show on their calendar and come as reminders.
 */
const { t } = useI18n()
const api = useApi()
const route = useRoute()
const router = useRouter()
const { date, dateTime } = useDateFormat()

const context = ref<CompetencyContext | null>(null)
const cycles = ref<Cycle[]>([])
const loaded = ref(false)
const loadFailure = ref<unknown>(null)
async function load() {
  loadFailure.value = null
  try {
    const [c, list] = await Promise.all([api<CompetencyContext>('/hr/competency/context'), api<Cycle[]>('/hr/cycles')])
    context.value = c
    cycles.value = list
    loaded.value = true
    const id = (route.query.id as string | undefined) ?? list[0]?.id
    if (id) await select(id)
  } catch (e) {
    loadFailure.value = e
  }
}
onMounted(load)
const manage = computed(() => !!context.value?.manage)
const today = bangkokToday()

const cycle = ref<CycleDetail | null>(null)
const release = ref<SkillReleaseDetail | null>(null)
const detailError = ref('')
async function select(id: string) {
  detailError.value = ''
  if (route.query.id !== id) void router.replace({ query: { ...route.query, id } })
  try {
    cycle.value = await api<CycleDetail>(`/hr/cycles/${id}`)
    release.value = cycle.value.releaseId ? await api<SkillReleaseDetail>(`/hr/releases/${cycle.value.releaseId}`) : null
  } catch (e) {
    cycle.value = null
    detailError.value = t(hrErrorKey(e))
  }
}

const busy = ref(false)
const error = ref('')
async function run(fn: () => Promise<void>): Promise<boolean> {
  busy.value = true
  error.value = ''
  try {
    await fn()
    return true
  } catch (e) {
    error.value = t(hrErrorKey(e))
    return false
  } finally {
    busy.value = false
  }
}
async function refresh() {
  cycles.value = await api<Cycle[]>('/hr/cycles')
  if (cycle.value) await select(cycle.value.id)
}

// ---- new cycle ----
const newOpen = ref(false)
const policies = ref<CertPolicy[]>([])
const rubrics = ref<RubricVersion[]>([])
const fresh = reactive({ label: '', assessmentFy: 0, certificationFy: 0, policyId: null as string | null, rubricVersionId: null as string | null })
async function openNew() {
  const fy = Number(today.slice(0, 4)) + (Number(today.slice(5, 7)) >= 10 ? 1 : 0)
  Object.assign(fresh, { label: t('staff.cycle.defaultLabel', { year: beYear(fy) }), assessmentFy: fy, certificationFy: fy + 1, policyId: null, rubricVersionId: null })
  error.value = ''
  newOpen.value = true
  ;[policies.value, rubrics.value] = await Promise.all([api<CertPolicy[]>('/hr/policies'), api<RubricVersion[]>('/hr/rubrics')])
  fresh.policyId = policies.value[0]?.id ?? null
  fresh.rubricVersionId = rubrics.value.find(r => r.state === 'approved')?.id ?? null
}
const policyItems = computed(() => policies.value.map(p => ({ value: p.id, title: `${t('staff.catalogue.policy.version', { n: p.version })} · ${p.label}` })))
const rubricItems = computed(() => rubrics.value.filter(r => r.state === 'approved').map(r => ({ value: r.id, title: r.label })))
const createCycle = async () => {
  let made: Cycle | null = null
  if (await run(async () => { made = await api<Cycle>('/hr/cycles', { method: 'POST', body: { ...fresh, label: fresh.label.trim() } }) })) {
    newOpen.value = false
    await refresh()
    if (made) await select((made as Cycle).id)
  }
}

// ---- timeline, state, release ----
const timelineOpen = ref(false)
async function published(out: CycleDetail) {
  cycle.value = out
  await refresh()
}
const moves = computed(() => (cycle.value ? CYCLE_MOVES[cycle.value.state] : []))
const moveTo = ref<CycleState | null>(null)
const moveReason = ref('')
const move = async () => {
  if (!cycle.value || !moveTo.value) return
  const c = cycle.value
  if (await run(async () => { await api(`/hr/cycles/${c.id}`, { method: 'PATCH', body: { version: c.version, state: moveTo.value, reason: moveReason.value.trim() } }) })) {
    moveTo.value = null
    moveReason.value = ''
    await refresh()
  }
}
const freezeOpen = ref(false)
let freezeCommand = ''
function openFreeze() {
  freezeCommand = crypto.randomUUID()
  error.value = ''
  freezeOpen.value = true
}
const freeze = async () => {
  const c = cycle.value
  if (!c) return
  if (await run(async () => { release.value = await api<SkillReleaseDetail>(`/hr/cycles/${c.id}/release`, { method: 'POST', body: { commandId: freezeCommand } }) })) {
    freezeOpen.value = false
    await refresh()
  }
}
const statusColor = { open: 'info', upcoming: undefined, closed: undefined } as const
</script>

<template>
  <div>
    <PageHeader :title="t('nav.staff.cycles')">
      <template #meta><span>{{ t('staff.cycle.hint') }}</span></template>
      <template v-if="manage" #actions>
        <v-btn color="primary" variant="flat" prepend-icon="mdi-plus" data-testid="cycle-add" @click="openNew">{{ t('staff.cycle.add') }}</v-btn>
      </template>
    </PageHeader>
    <v-alert v-if="error && !newOpen && !freezeOpen" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>

    <ErrorState v-if="loadFailure" :error="loadFailure" @retry="load" />
    <v-card v-else-if="!loaded" data-testid="cycles-loading"><SkeletonList :rows="4" /></v-card>
    <EmptyState v-else-if="!cycles.length" icon="mdi-timeline-clock-outline" :title="t('staff.cycle.empty')" :text="manage ? t('staff.cycle.emptyText') : undefined" data-testid="cycles-empty" />
    <template v-else>
      <v-chip-group :model-value="cycle?.id" mandatory selected-class="text-primary" class="mb-3" data-testid="cycle-picker" @update:model-value="(id: string) => select(id)">
        <v-chip v-for="c in cycles" :key="c.id" :value="c.id" variant="outlined" filter>{{ c.label }}</v-chip>
      </v-chip-group>
      <v-alert v-if="detailError" type="error" variant="tonal" density="compact">{{ detailError }}</v-alert>
      <SkeletonList v-else-if="!cycle" :rows="4" quiet />
      <template v-else>
        <div class="d-flex flex-wrap align-center ga-3 mb-4" data-testid="cycle-head">
          <h2 class="text-h6">{{ cycle.label }}</h2>
          <v-chip size="small" variant="tonal" :color="CYCLE_STATE_COLOR[cycle.state]" data-testid="cycle-state">{{ t(`staff.cycle.state.${cycle.state}`) }}</v-chip>
          <span class="text-body-2 text-medium-emphasis">{{ t('staff.cycle.years', { a: beYear(cycle.assessmentFy), c: beYear(cycle.certificationFy) }) }}</span>
          <span v-if="cycle.policy" class="text-body-2 text-medium-emphasis">{{ t('staff.catalogue.policy.version', { n: cycle.policy.version }) }} · {{ cycle.policy.label }}</span>
          <span v-if="cycle.rubric" class="text-body-2 text-medium-emphasis">{{ cycle.rubric.label }}</span>
          <v-spacer />
          <template v-if="manage">
            <v-btn v-if="!['closed', 'archived'].includes(cycle.state)" variant="flat" color="primary" prepend-icon="mdi-publish" data-testid="cycle-timeline" @click="timelineOpen = true">{{ t(cycle.timelineRevision ? 'staff.cycle.editTimeline' : 'staff.cycle.publishTimeline') }}</v-btn>
            <v-btn v-if="!cycle.releaseId && ['published', 'active'].includes(cycle.state)" variant="outlined" prepend-icon="mdi-snowflake" data-testid="cycle-freeze" @click="openFreeze">{{ t('staff.release.freeze') }}</v-btn>
            <v-btn v-for="m in moves" :key="m" variant="text" :data-testid="`cycle-move-${m}`" @click="moveTo = m">{{ t(`staff.cycle.move.${m}`) }}</v-btn>
          </template>
        </div>

        <EmptyState v-if="!cycle.phases.length" icon="mdi-calendar-blank-outline" :title="t('staff.cycle.noTimeline')" data-testid="cycle-no-timeline" />
        <v-card v-else class="mb-4" data-testid="cycle-phases">
          <v-table>
            <thead><tr><th>{{ t('staff.cycle.phaseCol') }}</th><th>{{ t('staff.cycle.opens') }}</th><th>{{ t('staff.cycle.closes') }}</th><th>{{ t('staff.cycle.status') }}</th></tr></thead>
            <tbody>
              <tr v-for="p in cycle.phases" :key="p.phase" data-testid="cycle-phase">
                <td class="font-weight-medium">{{ t(`staff.cycle.phase.${p.phase}`) }}</td>
                <td class="text-no-wrap">{{ date(p.opensOn) }}</td>
                <td class="text-no-wrap">{{ date(p.closesOn) }}</td>
                <td><v-chip size="x-small" variant="tonal" :color="statusColor[phaseStatus(p, today)]">{{ t(`staff.cycle.phaseStatus.${phaseStatus(p, today)}`) }}</v-chip></td>
              </tr>
            </tbody>
          </v-table>
        </v-card>

        <template v-if="cycle.revisions.length">
          <h3 class="text-subtitle-1 mb-2">{{ t('staff.cycle.revisions') }}</h3>
          <v-card class="mb-4" data-testid="cycle-revisions">
            <v-card-text>
              <div v-for="r in cycle.revisions" :key="r.revision" class="text-body-2 mb-1">
                <span class="font-weight-medium">{{ t('staff.cycle.revision', { n: r.revision }) }}</span> · {{ r.publishedBy ?? '–' }} · {{ dateTime(r.publishedAt) }}<template v-if="r.reason"> · “{{ r.reason }}”</template>
              </div>
            </v-card-text>
          </v-card>
        </template>

        <h3 class="text-subtitle-1 mb-2">{{ t('staff.release.title') }}</h3>
        <ReleaseView v-if="release" :release="release" />
        <p v-else class="text-body-2 text-medium-emphasis" data-testid="cycle-no-release">{{ t('staff.release.none') }}</p>
      </template>
    </template>

    <CycleTimelineDialog v-if="cycle" v-model="timelineOpen" :cycle="cycle" @published="published" />

    <AppDialog v-model="newOpen" :busy="busy" data-testid="cycle-new-dialog">
      <template #title>{{ t('staff.cycle.add') }}</template>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
      <v-text-field v-model="fresh.label" :label="t('staff.cycle.label')" autofocus data-testid="cycle-label" />
      <div class="d-flex ga-3">
        <v-text-field :model-value="beYear(fresh.assessmentFy)" type="number" :label="t('staff.cycle.assessmentFy')" @update:model-value="(v: string) => (fresh.assessmentFy = Number(v) - 543)" />
        <v-text-field :model-value="beYear(fresh.certificationFy)" type="number" :label="t('staff.cycle.certificationFy')" @update:model-value="(v: string) => (fresh.certificationFy = Number(v) - 543)" />
      </div>
      <v-select v-model="fresh.policyId" :items="policyItems" :label="t('staff.cycle.policy')" clearable />
      <v-select v-model="fresh.rubricVersionId" :items="rubricItems" :label="t('staff.cycle.rubric')" clearable />
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="newOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!fresh.label.trim()" data-testid="cycle-create" @click="createCycle">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog :model-value="moveTo !== null" size="confirm" :busy="busy" data-testid="cycle-move-dialog" @update:model-value="(v: boolean) => { if (!v) moveTo = null }">
      <template #title>{{ moveTo ? t(`staff.cycle.move.${moveTo}`) : '' }}</template>
      <p class="text-body-2 mb-3">{{ moveTo ? t(`staff.cycle.moveHint.${moveTo}`) : '' }}</p>
      <v-text-field v-model="moveReason" :label="t('staff.cycle.reason')" />
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="moveTo = null">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" data-testid="cycle-move-ok" @click="move">{{ t('common.confirm') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog v-model="freezeOpen" size="confirm" :busy="busy" data-testid="cycle-freeze-dialog">
      <template #title>{{ t('staff.release.freeze') }}</template>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
      <p class="text-body-2">{{ t('staff.release.freezeHint') }}</p>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="freezeOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" data-testid="cycle-freeze-ok" @click="freeze">{{ t('staff.release.freeze') }}</v-btn>
      </template>
    </AppDialog>
  </div>
</template>
