<script setup lang="ts">
import type { CareerTrackOption, ExamGroup, ExamMode, PlanningContext } from '@yoda/shared'
import ExamGroupPanel from '~/components/staff/ExamGroupPanel.vue'
import { beYear } from '~/utils/competency'
import { hrErrorKey } from '~/utils/staff'

/**
 * การสอบ (บุคลากรและสมรรถนะ, phase 5, §6.4, D13): the exam groups of a cycle. HR admins see and manage every group;
 * committee members the groups of their track groups, where they enter scores. Nobody else reaches this page's data.
 */
const { t } = useI18n()
const api = useApi()
const route = useRoute()
const router = useRouter()

const context = ref<PlanningContext | null>(null)
const tracks = ref<CareerTrackOption[]>([])
const cycleId = ref<string | null>(null)
const groups = ref<ExamGroup[] | null>(null)
const loadFailure = ref<unknown>(null)
const error = ref('')
async function load() {
  loadFailure.value = null
  try {
    ;[context.value, tracks.value] = await Promise.all([api<PlanningContext>('/hr/planning'), api<CareerTrackOption[]>('/hr/planning/tracks')])
    cycleId.value = (route.query.cycle as string | undefined) ?? context.value.window?.cycleId ?? context.value.cycles[0]?.id ?? null
    await loadGroups()
  } catch (e) {
    loadFailure.value = e
  }
}
async function loadGroups() {
  if (!cycleId.value) return
  groups.value = null
  error.value = ''
  try {
    groups.value = await api<ExamGroup[]>(`/hr/exam-groups?cycleId=${cycleId.value}`)
  } catch (e) {
    groups.value = []
    error.value = t(hrErrorKey(e))
  }
}
onMounted(load)
watch(cycleId, (v, old) => {
  if (!old || !v) return
  void router.replace({ query: { ...route.query, cycle: v } })
  void loadGroups()
})
function changed(g: ExamGroup) {
  const i = groups.value?.findIndex((x) => x.id === g.id) ?? -1
  if (i >= 0) groups.value!.splice(i, 1, g)
}

const groupCodes = computed(() => [...new Set(tracks.value.map((x) => x.groupCode).filter(Boolean))].sort())
const form = reactive({ trackGroup: '', mode: 'computer' as ExamMode, title: '' })
const busy = ref(false)
async function create() {
  busy.value = true
  error.value = ''
  try {
    const g = await api<ExamGroup>('/hr/exam-groups', { method: 'POST', body: { cycleId: cycleId.value, ...form } })
    groups.value = [...(groups.value ?? []), g]
    form.title = ''
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div>
    <PageHeader :title="t('nav.staff.exams')">
      <template #meta><span>{{ t('staff.assess.exam.hint') }}</span></template>
    </PageHeader>
    <ErrorState v-if="loadFailure" :error="loadFailure" data-testid="exams-error" @retry="load" />
    <v-card v-else-if="!context"><SkeletonList :rows="4" /></v-card>
    <EmptyState v-else-if="!context.cycles.length" icon="mdi-timeline-clock-outline" :title="t('staff.plan.noCycle')" />
    <template v-else>
      <v-select v-model="cycleId" :items="context.cycles" item-value="id" :item-title="(c) => `${c.label} (${beYear(c.assessmentFy)})`" :label="t('staff.plan.cycle')" density="compact" hide-details class="mb-3" style="max-width: 420px" data-testid="exams-cycle" />
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
      <v-card v-if="context.manage" class="pa-4 mb-4" data-testid="exams-create">
        <div class="d-flex flex-wrap ga-3">
          <v-select v-model="form.trackGroup" :items="groupCodes" :label="t('staff.assess.exam.trackGroup')" density="compact" hide-details style="max-width: 200px" />
          <v-select v-model="form.mode" :items="(['computer', 'oral', 'pitching'] as const).map((m) => ({ value: m, title: t(`staff.assess.mode.${m}`) }))" :label="t('staff.assess.exam.mode')" density="compact" hide-details style="max-width: 200px" />
          <v-text-field v-model="form.title" :label="t('staff.assess.exam.title')" density="compact" hide-details style="min-width: 240px" />
          <v-btn color="primary" variant="flat" :loading="busy" :disabled="!form.trackGroup || !form.title.trim()" data-testid="exams-create-save" @click="create">{{ t('staff.assess.exam.create') }}</v-btn>
        </div>
      </v-card>
      <v-card v-if="!groups"><SkeletonList :rows="3" quiet /></v-card>
      <EmptyState v-else-if="!groups.length" icon="mdi-clipboard-edit-outline" :title="t('staff.assess.exam.empty')" data-testid="exams-empty" />
      <v-card v-for="g in groups" v-else :key="g.id" class="mb-4">
        <v-card-title class="text-subtitle-1">{{ g.title }} <span class="text-medium-emphasis text-body-2">· {{ g.trackGroup }} · {{ t(`staff.assess.mode.${g.mode}`) }}</span></v-card-title>
        <v-card-text><ExamGroupPanel :group="g" @changed="changed" /></v-card-text>
      </v-card>
    </template>
  </div>
</template>
