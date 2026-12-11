<script setup lang="ts">
import type { CareerTrack, Competency, CompetencyContext, SkillDetail, SkillSummary } from '@yoda/shared'
import SkillDetailDialog from '~/components/staff/SkillDetailDialog.vue'
import SkillEditDialog from '~/components/staff/SkillEditDialog.vue'
import { SKILL_STATE_COLOR, skillCounts, skillRows, type SkillFilter } from '~/utils/competency'

/**
 * ทะเบียนทักษะ (บุคลากรและสมรรถนะ, phase 2): one registry for the department. Staff see approved skills; supervisors
 * and HR readers see drafts and history; supervisors add, revise and approve while the skill revision window is open,
 * HR admins at any time (docs/design/staff-management-proposal.md §7.1).
 */
const { t } = useI18n()
const api = useApi()
const { date } = useDateFormat()

const skills = ref<SkillSummary[]>([])
const context = ref<CompetencyContext | null>(null)
const competencies = ref<Competency[]>([])
const tracks = ref<CareerTrack[]>([])
const loaded = ref(false)
const loadFailure = ref<unknown>(null)
async function load() {
  loadFailure.value = null
  try {
    const [s, c, f, tr] = await Promise.all([
      api<SkillSummary[]>('/hr/skills'),
      api<CompetencyContext>('/hr/competency/context'),
      api<Competency[]>('/hr/competencies'),
      api<CareerTrack[]>('/hr/tracks'),
    ])
    skills.value = s
    context.value = c
    competencies.value = f
    tracks.value = tr
    loaded.value = true
  } catch (e) {
    loadFailure.value = e
  }
}
onMounted(load)

const q = ref('')
const filter = ref<SkillFilter>('all')
const fc = ref<string | null>(null)
const rows = computed(() => skillRows(skills.value, q.value, filter.value, fc.value))
const counts = computed(() => skillCounts(skills.value))
const seesDrafts = computed(() => !!context.value?.seesDrafts)
const fcItems = computed(() => competencies.value.map(c => ({ value: c.code, title: `${c.code} · ${c.titleTh}` })))

const detailOpen = ref(false)
const detailId = ref<string | null>(null)
function show(s: SkillSummary) {
  detailId.value = s.id
  detailOpen.value = true
}
const editOpen = ref(false)
const editing = ref<SkillDetail | null>(null)
function add() {
  editing.value = null
  editOpen.value = true
}
function revise(d: SkillDetail) {
  editing.value = d
  detailOpen.value = false
  editOpen.value = true
}
async function saved(r: { skillId: string }) {
  await load()
  detailId.value = r.skillId
  detailOpen.value = true
}
</script>

<template>
  <div>
    <PageHeader :title="t('nav.staff.skills')">
      <template #meta><span>{{ t('staff.skills.hint') }}</span></template>
      <template v-if="context?.canDraft" #actions>
        <v-btn color="primary" variant="flat" prepend-icon="mdi-plus" data-testid="skill-add" @click="add">{{ t('staff.skills.add') }}</v-btn>
      </template>
    </PageHeader>

    <ErrorState v-if="loadFailure" :error="loadFailure" data-testid="skills-error" @retry="load" />
    <v-card v-else-if="!loaded" data-testid="skills-loading"><SkeletonList :rows="5" /></v-card>
    <template v-else>
      <v-alert v-if="context?.window" type="info" variant="tonal" density="compact" icon="mdi-calendar-clock" class="mb-4" data-testid="skills-window">
        <div class="font-weight-medium">{{ t('staff.skills.windowOpen', { cycle: context.window.label, date: date(context.window.closesOn) }) }}</div>
        <div v-if="context.canDraft && !context.manage" class="text-body-2">{{ t('staff.skills.windowHint') }}</div>
      </v-alert>

      <div class="d-flex flex-wrap ga-3 align-center mb-4">
        <v-text-field v-model="q" :placeholder="t('staff.skills.search')" prepend-inner-icon="mdi-magnify" density="compact" hide-details clearable style="max-width: 320px; min-width: 220px" data-testid="skills-search" />
        <v-chip-group v-if="seesDrafts" v-model="filter" mandatory selected-class="text-primary" data-testid="skills-filter">
          <v-chip v-for="f in (['all', 'waiting', 'approved', 'closed'] as const)" :key="f" :value="f" size="small" variant="outlined" filter>{{ t(`staff.skills.filter.${f}`) }} {{ counts[f] }}</v-chip>
        </v-chip-group>
        <v-autocomplete v-model="fc" :items="fcItems" :placeholder="t('staff.skills.allFc')" density="compact" hide-details clearable style="max-width: 260px; min-width: 200px" data-testid="skills-fc" />
      </div>

      <EmptyState v-if="!skills.length" icon="mdi-lightbulb-group-outline" :title="t('staff.skills.empty')" :text="context?.canDraft ? t('staff.skills.emptyText') : undefined" data-testid="skills-empty" />
      <v-card v-else data-testid="skills-list">
        <v-table>
          <thead>
            <tr>
              <th>{{ t('staff.skills.field.title') }}</th>
              <th>{{ t('staff.skills.field.kind') }}</th>
              <th>{{ t('staff.skills.field.fc') }}</th>
              <th v-if="seesDrafts">{{ t('staff.skills.field.state') }}</th>
              <th>{{ t('staff.skills.field.updated') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="s in rows" :key="s.id" class="skills-row" data-testid="skill-row" @click="show(s)">
              <td>
                <a href="#" class="font-weight-medium" @click.prevent="show(s)">{{ s.title }}</a>
                <div class="text-caption text-medium-emphasis">{{ s.code }}<template v-if="s.aliases.length"> · {{ t('staff.skills.aliases', { names: s.aliases.join(', ') }) }}</template></div>
              </td>
              <td>{{ t(`staff.skills.kind.${s.kind}`) }}</td>
              <td><v-chip v-for="c in s.fcCodes" :key="c" size="x-small" variant="outlined" class="mr-1">{{ c }}</v-chip></td>
              <td v-if="seesDrafts" class="text-no-wrap">
                <v-chip size="x-small" variant="tonal" :color="SKILL_STATE_COLOR[s.state]">{{ t(`staff.skills.state.${s.state}`) }}</v-chip>
                <v-chip v-if="s.draftSeq !== null && s.state === 'approved'" size="x-small" variant="tonal" color="warning" class="ml-1">{{ t('staff.skills.hasDraft') }}</v-chip>
                <v-chip v-if="s.draftOrigin === 'ai'" size="x-small" variant="tonal" color="secondary" class="ml-1">{{ t('staff.skills.origin.ai') }}</v-chip>
              </td>
              <td class="text-caption text-medium-emphasis text-no-wrap">{{ date(s.updatedAt) }}</td>
            </tr>
            <tr v-if="!rows.length"><td :colspan="seesDrafts ? 5 : 4" class="text-medium-emphasis text-center py-6">{{ t('staff.skills.noMatch') }}</td></tr>
          </tbody>
        </v-table>
      </v-card>
      <p v-if="!seesDrafts && skills.length" class="text-caption text-medium-emphasis mt-2">{{ t('staff.skills.staffNote') }}</p>
    </template>

    <SkillDetailDialog v-if="context" v-model="detailOpen" :skill-id="detailId" :context="context" :skills="skills" @changed="load" @revise="revise" />
    <SkillEditDialog v-if="context" v-model="editOpen" :skill="editing" :context="context" :competencies="competencies" :tracks="tracks" @saved="saved" />
  </div>
</template>

<style scoped>
.skills-row { cursor: pointer; }
</style>
