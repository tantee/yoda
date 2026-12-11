<script setup lang="ts">
import type { CareerTrack, CertPolicy, CertPolicyRules, Competency, CompetencyContext, RubricDetail, RubricVersion } from '@yoda/shared'
import { LEVELS } from '@yoda/shared'
import CatalogueImportDialog from '~/components/staff/CatalogueImportDialog.vue'
import { hrErrorKey } from '~/utils/staff'
import { bangkokToday } from '~/utils/status'

/**
 * สมรรถนะและสายงาน (บุคลากรและสมรรถนะ, phase 2): the organisation's competencies, career tracks, rubric versions and
 * certification policies (D11: its own data, imported or entered; nothing ships with Yoda). Everyone in the directory
 * reads it; HR admins change it; an approved rubric version never changes.
 */
const { t } = useI18n()
const api = useApi()
const route = useRoute()
const router = useRouter()
const { date } = useDateFormat()
const { downloadPath } = useUpload()

type Tab = 'competencies' | 'tracks' | 'rubrics' | 'policies'
const TABS: Tab[] = ['competencies', 'tracks', 'rubrics', 'policies']
const tab = computed<Tab>({
  get: () => (TABS.includes(route.query.tab as Tab) ? (route.query.tab as Tab) : 'competencies'),
  set: (v) => void router.replace({ query: { ...route.query, tab: v === 'competencies' ? undefined : v } }),
})

const context = ref<CompetencyContext | null>(null)
const competencies = ref<Competency[]>([])
const tracks = ref<CareerTrack[]>([])
const rubrics = ref<RubricVersion[]>([])
const policies = ref<CertPolicy[]>([])
const loaded = ref(false)
const loadFailure = ref<unknown>(null)
async function load() {
  loadFailure.value = null
  try {
    const [c, f, tr, r, p] = await Promise.all([
      api<CompetencyContext>('/hr/competency/context'),
      api<Competency[]>('/hr/competencies'),
      api<CareerTrack[]>('/hr/tracks'),
      api<RubricVersion[]>('/hr/rubrics'),
      api<CertPolicy[]>('/hr/policies'),
    ])
    context.value = c
    competencies.value = f
    tracks.value = tr
    rubrics.value = r
    policies.value = p
    loaded.value = true
  } catch (e) {
    loadFailure.value = e
  }
}
onMounted(load)
const manage = computed(() => !!context.value?.manage)
const counts = computed<Record<Tab, number>>(() => ({ competencies: competencies.value.length, tracks: tracks.value.length, rubrics: rubrics.value.length, policies: policies.value.length }))

const busy = ref(false)
const error = ref('')
async function run(fn: () => Promise<void>): Promise<boolean> {
  busy.value = true
  error.value = ''
  try {
    await fn()
    await load()
    return true
  } catch (e) {
    error.value = t(hrErrorKey(e))
    return false
  } finally {
    busy.value = false
  }
}

// ---- competencies and tracks ----
const compOpen = ref(false)
const compEditing = ref<Competency | null>(null)
const comp = reactive({ code: '', titleTh: '', titleEn: '', description: '', active: true })
function editComp(c: Competency | null) {
  compEditing.value = c
  Object.assign(comp, { code: c?.code ?? '', titleTh: c?.titleTh ?? '', titleEn: c?.titleEn ?? '', description: c?.description ?? '', active: c?.active ?? true })
  error.value = ''
  compOpen.value = true
}
const saveComp = async () => {
  const body = { titleTh: comp.titleTh.trim(), titleEn: comp.titleEn.trim(), description: comp.description.trim(), active: comp.active }
  if (await run(async () => {
    if (compEditing.value) await api(`/hr/competencies/${compEditing.value.id}`, { method: 'PATCH', body })
    else await api('/hr/competencies', { method: 'POST', body: { ...body, code: comp.code.trim() } })
  })) compOpen.value = false
}

const trackOpen = ref(false)
const trackEditing = ref<CareerTrack | null>(null)
const track = reactive({ code: '', nameTh: '', nameEn: '', groupCode: '', maxLevel: 4, active: true })
function editTrack(x: CareerTrack | null) {
  trackEditing.value = x
  Object.assign(track, { code: x?.code ?? '', nameTh: x?.nameTh ?? '', nameEn: x?.nameEn ?? '', groupCode: x?.groupCode ?? '', maxLevel: x?.maxLevel ?? 4, active: x?.active ?? true })
  error.value = ''
  trackOpen.value = true
}
const levelItems = computed(() => LEVELS.map(l => ({ value: l, title: t(`staff.level.${l}`) })))
const saveTrack = async () => {
  const body = { nameTh: track.nameTh.trim(), nameEn: track.nameEn.trim(), groupCode: track.groupCode.trim(), maxLevel: track.maxLevel, active: track.active }
  if (await run(async () => {
    if (trackEditing.value) await api(`/hr/tracks/${trackEditing.value.id}`, { method: 'PATCH', body })
    else await api('/hr/tracks', { method: 'POST', body: { ...body, code: track.code.trim() } })
  })) trackOpen.value = false
}

// ---- rubric versions ----
const rubricOpen = ref(false)
const rubric = ref<RubricDetail | null>(null)
async function showRubric(r: RubricVersion) {
  rubric.value = null
  error.value = ''
  rubricOpen.value = true
  try {
    rubric.value = await api<RubricDetail>(`/hr/rubrics/${r.id}`)
  } catch (e) {
    error.value = t(hrErrorKey(e))
  }
}
const setRubric = (r: RubricVersion, state: 'approved' | 'retired') => run(async () => {
  rubric.value = await api<RubricDetail>(`/hr/rubrics/${r.id}/state`, { method: 'POST', body: { state } })
})
const trackName = (code: string) => tracks.value.find(x => x.code === code)?.nameTh ?? code

// ---- policies ----
const policyOpen = ref(false)
type Validity = number | null
const policy = reactive<{ label: string; validity: Record<'1' | '2' | '3' | '4', Validity>; renewOnMajorUpdate: boolean; failStepDown: boolean; mandatorySitting: boolean; note: string }>({
  label: '', validity: { 1: null, 2: null, 3: null, 4: null }, renewOnMajorUpdate: false, failStepDown: false, mandatorySitting: false, note: '',
})
function newPolicy() {
  const latest = policies.value[0]?.rules
  Object.assign(policy, {
    label: '',
    validity: { ...(latest?.validityYears ?? { 1: null, 2: null, 3: null, 4: null }) },
    renewOnMajorUpdate: latest?.renewOnMajorUpdate ?? false,
    failStepDown: latest?.failStepDown ?? false,
    mandatorySitting: latest?.mandatorySitting ?? false,
    note: latest?.note ?? '',
  })
  error.value = ''
  policyOpen.value = true
}
const validityItems = computed(() => [{ value: null, title: t('staff.catalogue.policy.continues') }, ...[1, 2, 3, 4, 5].map(n => ({ value: n, title: t('staff.catalogue.policy.years', { n }) }))])
const savePolicy = async () => {
  const rules: CertPolicyRules = { validityYears: { ...policy.validity }, renewOnMajorUpdate: policy.renewOnMajorUpdate, failStepDown: policy.failStepDown, mandatorySitting: policy.mandatorySitting, note: policy.note.trim() }
  if (await run(async () => { await api('/hr/policies', { method: 'POST', body: { label: policy.label.trim(), rules } }) })) policyOpen.value = false
}
const validityText = (v: Validity) => (v === null ? t('staff.catalogue.policy.continues') : t('staff.catalogue.policy.years', { n: v }))

// ---- import / export ----
const importOpen = ref(false)
const exportError = ref('')
async function exportBundle() {
  exportError.value = ''
  try {
    await downloadPath('/hr/catalogue/export', `competency-catalogue-${bangkokToday()}.json`)
  } catch (e) {
    exportError.value = t(hrErrorKey(e))
  }
}
</script>

<template>
  <div>
    <PageHeader :title="t('nav.staff.catalogue')">
      <template #meta><span>{{ t('staff.catalogue.hint') }}</span></template>
      <template v-if="context?.reader" #actions>
        <v-btn variant="outlined" prepend-icon="mdi-download-outline" data-testid="catalogue-export" @click="exportBundle">{{ t('staff.catalogue.export') }}</v-btn>
        <v-btn v-if="manage" variant="outlined" prepend-icon="mdi-file-upload-outline" data-testid="catalogue-import" @click="importOpen = true">{{ t('staff.catalogue.importAction') }}</v-btn>
      </template>
      <template #tabs>
        <v-tabs v-model="tab" density="compact" color="primary" data-testid="catalogue-tabs">
          <v-tab v-for="k in TABS" :key="k" :value="k" :data-testid="`catalogue-tab-${k}`">{{ t(`staff.catalogue.tab.${k}`) }} <span v-if="loaded" class="text-medium-emphasis ml-1">{{ counts[k] }}</span></v-tab>
        </v-tabs>
      </template>
    </PageHeader>
    <v-alert v-if="exportError" type="error" variant="tonal" density="compact" class="mb-3">{{ exportError }}</v-alert>
    <v-alert v-if="error && !compOpen && !trackOpen && !policyOpen && !rubricOpen" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>

    <ErrorState v-if="loadFailure" :error="loadFailure" @retry="load" />
    <v-card v-else-if="!loaded" data-testid="catalogue-loading"><SkeletonList :rows="4" /></v-card>

    <template v-else-if="tab === 'competencies'">
      <div v-if="manage" class="d-flex justify-end mb-4"><v-btn color="primary" variant="flat" prepend-icon="mdi-plus" data-testid="competency-add" @click="editComp(null)">{{ t('staff.catalogue.addCompetency') }}</v-btn></div>
      <EmptyState v-if="!competencies.length" icon="mdi-bookshelf" :title="t('staff.catalogue.emptyCompetencies')" :text="manage ? t('staff.catalogue.emptyText') : undefined" data-testid="competencies-empty" />
      <v-card v-else data-testid="competencies-list">
        <v-table>
          <thead><tr><th>{{ t('staff.catalogue.code') }}</th><th>{{ t('staff.catalogue.name') }}</th><th>{{ t('staff.catalogue.description') }}</th><th><span class="d-sr-only">{{ t('people.actions') }}</span></th></tr></thead>
          <tbody>
            <tr v-for="c in competencies" :key="c.id" :class="{ 'text-medium-emphasis': !c.active }" data-testid="competency-row">
              <td class="font-weight-medium text-no-wrap">{{ c.code }}</td>
              <td>{{ c.titleTh }}<div v-if="c.titleEn" class="text-caption text-medium-emphasis">{{ c.titleEn }}</div></td>
              <td class="text-body-2">{{ c.description || '–' }}<v-chip v-if="!c.active" size="x-small" variant="tonal" class="ml-1">{{ t('staff.catalogue.inactive') }}</v-chip></td>
              <td class="text-right"><v-btn v-if="manage" size="small" variant="text" color="primary" data-testid="competency-edit" @click="editComp(c)">{{ t('people.edit') }}</v-btn></td>
            </tr>
          </tbody>
        </v-table>
      </v-card>
    </template>

    <template v-else-if="tab === 'tracks'">
      <div v-if="manage" class="d-flex justify-end mb-4"><v-btn color="primary" variant="flat" prepend-icon="mdi-plus" data-testid="track-add" @click="editTrack(null)">{{ t('staff.catalogue.addTrack') }}</v-btn></div>
      <EmptyState v-if="!tracks.length" icon="mdi-stairs" :title="t('staff.catalogue.emptyTracks')" :text="manage ? t('staff.catalogue.emptyText') : undefined" data-testid="tracks-empty" />
      <v-card v-else data-testid="tracks-list">
        <v-table>
          <thead><tr><th>{{ t('staff.catalogue.code') }}</th><th>{{ t('staff.catalogue.name') }}</th><th>{{ t('staff.catalogue.group') }}</th><th>{{ t('staff.catalogue.maxLevel') }}</th><th><span class="d-sr-only">{{ t('people.actions') }}</span></th></tr></thead>
          <tbody>
            <tr v-for="x in tracks" :key="x.id" :class="{ 'text-medium-emphasis': !x.active }" data-testid="track-row">
              <td class="font-weight-medium text-no-wrap">{{ x.code }}</td>
              <td>{{ x.nameTh }}<div v-if="x.nameEn" class="text-caption text-medium-emphasis">{{ x.nameEn }}</div></td>
              <td>{{ x.groupCode || '–' }}</td>
              <td>{{ t(`staff.level.${x.maxLevel}`) }}</td>
              <td class="text-right"><v-btn v-if="manage" size="small" variant="text" color="primary" data-testid="track-edit" @click="editTrack(x)">{{ t('people.edit') }}</v-btn></td>
            </tr>
          </tbody>
        </v-table>
      </v-card>
    </template>

    <template v-else-if="tab === 'rubrics'">
      <EmptyState v-if="!rubrics.length" icon="mdi-clipboard-check-outline" :title="t('staff.catalogue.emptyRubrics')" :text="manage ? t('staff.catalogue.emptyRubricsText') : undefined" data-testid="rubrics-empty" />
      <v-card v-else data-testid="rubrics-list">
        <v-table>
          <thead><tr><th>{{ t('staff.catalogue.rubric.label') }}</th><th>{{ t('staff.catalogue.rubric.state') }}</th><th class="text-right">{{ t('staff.catalogue.rubric.requirements') }}</th><th class="text-right">{{ t('staff.catalogue.rubric.criteria') }}</th><th><span class="d-sr-only">{{ t('people.actions') }}</span></th></tr></thead>
          <tbody>
            <tr v-for="r in rubrics" :key="r.id" data-testid="rubric-row">
              <td class="font-weight-medium"><a href="#" @click.prevent="showRubric(r)">{{ r.label }}</a></td>
              <td>
                <v-chip size="x-small" variant="tonal" :color="r.state === 'approved' ? 'success' : r.state === 'draft' ? 'warning' : undefined">{{ t(`staff.catalogue.rubric.stateName.${r.state}`) }}</v-chip>
                <span v-if="r.approvedAt" class="text-caption text-medium-emphasis ml-1">{{ t('staff.catalogue.rubric.approvedBy', { name: r.approvedBy ?? '–', date: date(r.approvedAt) }) }}</span>
              </td>
              <td class="text-right">{{ r.counts.requirements }}</td>
              <td class="text-right">{{ r.counts.criteria }}</td>
              <td class="text-right text-no-wrap">
                <template v-if="manage">
                  <v-btn v-if="r.state === 'draft'" size="small" variant="flat" color="primary" :disabled="busy" data-testid="rubric-approve" @click="setRubric(r, 'approved')">{{ t('staff.catalogue.rubric.approve') }}</v-btn>
                  <v-btn v-else-if="r.state === 'approved'" size="small" variant="text" :disabled="busy" data-testid="rubric-retire" @click="setRubric(r, 'retired')">{{ t('staff.catalogue.rubric.retire') }}</v-btn>
                </template>
              </td>
            </tr>
          </tbody>
        </v-table>
      </v-card>
      <p class="text-caption text-medium-emphasis mt-2">{{ t('staff.catalogue.rubric.immutable') }}</p>
    </template>

    <template v-else>
      <div v-if="manage" class="d-flex justify-end mb-4"><v-btn color="primary" variant="flat" prepend-icon="mdi-plus" data-testid="policy-add" @click="newPolicy">{{ t('staff.catalogue.policy.add') }}</v-btn></div>
      <EmptyState v-if="!policies.length" icon="mdi-certificate-outline" :title="t('staff.catalogue.emptyPolicies')" :text="manage ? t('staff.catalogue.emptyText') : undefined" data-testid="policies-empty" />
      <template v-else>
      <v-card v-for="p in policies" :key="p.id" class="mb-3" data-testid="policy-card">
        <v-card-title class="text-subtitle-1">{{ t('staff.catalogue.policy.version', { n: p.version }) }} · {{ p.label }}</v-card-title>
        <v-card-text>
          <div class="text-caption text-medium-emphasis mb-2">{{ t('staff.skills.byOn', { name: p.createdBy ?? '–', date: date(p.createdAt) }) }}</div>
          <div class="d-flex flex-wrap ga-4 text-body-2 mb-2">
            <span v-for="l in LEVELS" :key="l">{{ t(`staff.level.${l}`) }}: <strong>{{ validityText(p.rules.validityYears[String(l) as '1']) }}</strong></span>
          </div>
          <div class="text-body-2">
            <div v-for="k in (['renewOnMajorUpdate', 'failStepDown', 'mandatorySitting'] as const)" :key="k"><v-icon :icon="p.rules[k] ? 'mdi-check' : 'mdi-minus'" size="16" class="mr-1" />{{ t(`staff.catalogue.policy.${k}`) }}</div>
          </div>
          <p v-if="p.rules.note" class="text-body-2 text-medium-emphasis mt-2 mb-0">{{ p.rules.note }}</p>
        </v-card-text>
      </v-card>
      </template>
    </template>

    <AppDialog v-model="compOpen" :busy="busy" data-testid="competency-dialog">
      <template #title>{{ t(compEditing ? 'staff.catalogue.editCompetency' : 'staff.catalogue.addCompetency') }}</template>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
      <v-text-field v-model="comp.code" :label="t('staff.catalogue.code')" :readonly="!!compEditing" autofocus data-testid="competency-code" />
      <v-text-field v-model="comp.titleTh" :label="t('staff.catalogue.nameTh')" data-testid="competency-title-th" />
      <v-text-field v-model="comp.titleEn" :label="t('staff.catalogue.nameEn')" />
      <v-textarea v-model="comp.description" :label="t('staff.catalogue.description')" rows="2" auto-grow />
      <v-switch v-model="comp.active" :label="t('staff.catalogue.active')" color="primary" hide-details />
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="compOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!comp.code.trim() || !comp.titleTh.trim()" data-testid="competency-save" @click="saveComp">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog v-model="trackOpen" :busy="busy" data-testid="track-dialog">
      <template #title>{{ t(trackEditing ? 'staff.catalogue.editTrack' : 'staff.catalogue.addTrack') }}</template>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
      <v-text-field v-model="track.code" :label="t('staff.catalogue.code')" :readonly="!!trackEditing" autofocus data-testid="track-code" />
      <v-text-field v-model="track.nameTh" :label="t('staff.catalogue.nameTh')" data-testid="track-name-th" />
      <v-text-field v-model="track.nameEn" :label="t('staff.catalogue.nameEn')" />
      <v-text-field v-model="track.groupCode" :label="t('staff.catalogue.group')" :hint="t('staff.catalogue.groupHint')" persistent-hint />
      <v-select v-model="track.maxLevel" :items="levelItems" :label="t('staff.catalogue.maxLevel')" class="mt-2" />
      <v-switch v-model="track.active" :label="t('staff.catalogue.active')" color="primary" hide-details />
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="trackOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!track.code.trim() || !track.nameTh.trim()" data-testid="track-save" @click="saveTrack">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog v-model="rubricOpen" size="editor" data-testid="rubric-dialog">
      <template #title>{{ rubric?.label ?? '' }}</template>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3">{{ error }}</v-alert>
      <SkeletonList v-if="!rubric" :rows="4" quiet />
      <template v-else>
        <h3 class="text-subtitle-2 mb-1">{{ t('staff.catalogue.rubric.requirements') }}</h3>
        <v-table density="compact" class="mb-4">
          <thead><tr><th>{{ t('staff.catalogue.tab.tracks') }}</th><th>{{ t('staff.catalogue.rubric.careerLevel') }}</th><th>{{ t('staff.catalogue.tab.competencies') }}</th><th>{{ t('staff.catalogue.rubric.required') }}</th></tr></thead>
          <tbody><tr v-for="(q, i) in rubric.requirements" :key="i"><td>{{ trackName(q.trackCode) }}</td><td>{{ q.careerLevel }}</td><td>{{ q.competencyCode }}</td><td>{{ q.requiredLevel ? t(`staff.level.${q.requiredLevel}`) : '–' }}</td></tr></tbody>
        </v-table>
        <h3 class="text-subtitle-2 mb-1">{{ t('staff.catalogue.rubric.criteria') }}</h3>
        <v-table density="compact" class="mb-4">
          <thead><tr><th>{{ t('staff.catalogue.code') }}</th><th>{{ t('staff.catalogue.tab.competencies') }}</th><th>{{ t('staff.skills.level') }}</th><th>{{ t('staff.catalogue.rubric.criterion') }}</th></tr></thead>
          <tbody><tr v-for="c in rubric.criteria" :key="c.code"><td class="text-no-wrap">{{ c.code }}</td><td>{{ c.competencyCode }}<template v-if="c.variant"> · {{ c.variant }}</template></td><td>{{ c.level }}</td><td>{{ c.title }}<v-chip v-if="c.manualReview" size="x-small" variant="tonal" class="ml-1">{{ t('staff.catalogue.rubric.manual') }}</v-chip></td></tr></tbody>
        </v-table>
        <h3 class="text-subtitle-2 mb-1">{{ t('staff.catalogue.rubric.thresholds') }}</h3>
        <v-table density="compact">
          <tbody><tr v-for="(x, i) in rubric.thresholds" :key="i"><td>{{ x.competencyCode }}<template v-if="x.variant"> · {{ x.variant }}</template></td><td>{{ t(`staff.level.${x.level}`) }}</td><td>{{ x.operator }} {{ x.minPercent }}%</td></tr></tbody>
        </v-table>
      </template>
      <template #actions><v-btn variant="text" @click="rubricOpen = false">{{ t('common.close') }}</v-btn></template>
    </AppDialog>

    <AppDialog v-model="policyOpen" :busy="busy" data-testid="policy-dialog">
      <template #title>{{ t('staff.catalogue.policy.add') }}</template>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
      <p class="text-body-2 text-medium-emphasis mb-3">{{ t('staff.catalogue.policy.hint') }}</p>
      <v-text-field v-model="policy.label" :label="t('staff.catalogue.policy.label')" autofocus data-testid="policy-label" />
      <div class="d-flex flex-wrap ga-3">
        <v-select v-for="l in LEVELS" :key="l" v-model="policy.validity[String(l) as '1']" :items="validityItems" :label="t('staff.catalogue.policy.validity', { level: t(`staff.level.${l}`) })" style="min-width: 200px" />
      </div>
      <v-switch v-for="k in (['renewOnMajorUpdate', 'failStepDown', 'mandatorySitting'] as const)" :key="k" v-model="policy[k]" :label="t(`staff.catalogue.policy.${k}`)" color="primary" hide-details density="compact" />
      <v-textarea v-model="policy.note" :label="t('staff.catalogue.policy.note')" rows="2" auto-grow class="mt-2" />
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="policyOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!policy.label.trim()" data-testid="policy-save" @click="savePolicy">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>

    <CatalogueImportDialog v-model="importOpen" @applied="load" />
  </div>
</template>
