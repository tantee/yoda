<script setup lang="ts">
import type { AnalysisSuggestion, EvidenceAiResult, EvidenceItem, EvidenceLink, Portfolio } from '@yoda/shared'
import EvidenceDialog from '~/components/staff/EvidenceDialog.vue'
import YodaWorkDialog from '~/components/staff/YodaWorkDialog.vue'
import { CONFIDENCE_COLOR, countdownOf, coverageColor, evidenceOrder, linkTargets, openSuggestions, portfolioAiBlockKey, type LinkTarget } from '~/utils/portfolio'
import { hrErrorKey } from '~/utils/staff'

/**
 * แฟ้มผลงาน (บุคลากรและสมรรถนะ, phase 4, §6.4): the countdown to the cut-off, the coverage checklist of the rubric
 * version (criteria at the required level, the plan's skills, a threshold from the rubric: a checklist, not a score),
 * the gaps, and the evidence. The person adds, links and removes until the cut-off; their supervisor today and HR
 * readers read (§7.1). The AI only reads a document on request and suggests links with a page and a quote; the person
 * confirms each one.
 */
const props = defineProps<{ portfolio: Portfolio }>()
const emit = defineEmits<{ changed: [Portfolio] }>()
const { t } = useI18n()
const api = useApi()
const { date, dateTime } = useDateFormat()
const { downloadPath } = useUpload()

const p = computed(() => props.portfolio)
const countdown = computed(() => countdownOf(p.value.cutoff))
const evidence = computed(() => evidenceOrder(p.value.evidence))
const error = ref('')
const busyId = ref<string | null>(null)

async function reload() {
  emit('changed', await api<Portfolio>(`/hr/portfolios/${p.value.id}`))
}
async function act(id: string | null, fn: () => Promise<unknown>) {
  busyId.value = id
  error.value = ''
  try {
    await fn()
    await reload()
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    busyId.value = null
  }
}

// ---- the portfolio's "do not send to AI" ----
const setNoAi = (noAi: boolean | null) =>
  act(null, async () => emit('changed', await api<Portfolio>(`/hr/portfolios/${p.value.id}/ai`, { method: 'PUT', body: { noAi: !!noAi, version: p.value.version } })))

// ---- add and edit ----
const fileOpen = ref(false)
const yodaOpen = ref(false)
const editing = ref<EvidenceItem | null>(null)
function addFile() {
  editing.value = null
  fileOpen.value = true
}
function edit(e: EvidenceItem) {
  editing.value = e
  fileOpen.value = true
}

// ---- remove ----
const removing = ref<EvidenceItem | null>(null)
const removeReason = ref('')
const removeOpen = computed({ get: () => !!removing.value, set: (v) => { if (!v) removing.value = null } })
async function remove() {
  const e = removing.value
  if (!e) return
  await act(e.id, () => api(`/hr/evidence/${e.id}/remove`, { method: 'POST', body: { version: e.version, reason: removeReason.value } }))
  removing.value = null
  removeReason.value = ''
}

// ---- links ----
const linking = ref<EvidenceItem | null>(null)
const linkTarget = ref<LinkTarget | null>(null)
const linkOpen = computed({ get: () => !!linking.value, set: (v) => { if (!v) linking.value = null } })
const targets = computed(() => (linking.value ? linkTargets(p.value, linking.value) : []))
async function link() {
  const e = linking.value
  const target = linkTarget.value
  if (!e || !target) return
  await act(e.id, () => api(`/hr/evidence/${e.id}/links`, { method: 'POST', body: target.kind === 'criterion' ? { criterionId: target.id } : { skillId: target.id } }))
  linking.value = null
  linkTarget.value = null
}
const unlink = (e: EvidenceItem, l: EvidenceLink) => act(e.id, () => api(`/hr/evidence/${e.id}/links/${l.id}`, { method: 'DELETE' }))
const accept = (e: EvidenceItem, s: AnalysisSuggestion) =>
  act(e.id, () => api(`/hr/evidence/${e.id}/links`, { method: 'POST', body: { [s.kind === 'criterion' ? 'criterionId' : 'skillId']: s.id, analysisId: e.analysis!.id } }))
const linkLabel = (l: EvidenceLink) => (l.criterionCode ? `${l.criterionCode} ${l.criterionTitle ?? ''}` : (l.skillTitle ?? ''))

// ---- AI reading ----
const aiNote = ref<Record<string, string>>({})
async function aiRead(e: EvidenceItem) {
  await act(e.id, async () => {
    const r = await api<EvidenceAiResult>(`/hr/evidence/${e.id}/ai-read`, { method: 'POST' })
    aiNote.value = { ...aiNote.value, [e.id]: t(`staff.portfolio.aiOutcome.${r.outcome}`) }
  })
}

async function download(e: EvidenceItem) {
  error.value = ''
  try {
    await downloadPath(`/hr/evidence/${e.id}/file`, e.file!.fileName)
  } catch (err) {
    error.value = t(hrErrorKey(err))
  }
}
</script>

<template>
  <div data-testid="portfolio-view">
    <div class="d-flex flex-wrap align-center ga-2 mb-3">
      <span class="text-h6">{{ p.trackCode }} {{ p.trackName }} · {{ t('staff.plan.levelN', { n: p.targetLevel }) }}</span>
      <v-chip :color="countdown.color" size="small" variant="tonal" prepend-icon="mdi-timer-sand" data-testid="portfolio-countdown">{{ t(countdown.key, { ...countdown.values, date: countdown.values.date ? date(String(countdown.values.date)) : '' }) }}</v-chip>
      <v-chip v-if="p.state !== 'open'" size="small">{{ t(`staff.portfolio.state.${p.state}`) }}</v-chip>
      <v-spacer />
      <v-switch v-if="p.canEdit" :model-value="p.noAi" :label="t('staff.portfolio.portfolioNoAi')" color="primary" density="compact" hide-details data-testid="portfolio-no-ai" @update:model-value="setNoAi" />
    </div>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>

    <v-row>
      <v-col cols="12" md="5">
        <v-card class="mb-4" data-testid="portfolio-coverage">
          <v-card-title class="text-subtitle-1">{{ t('staff.portfolio.coverage', { met: p.coverage.criteriaMet, total: p.coverage.criteria }) }}</v-card-title>
          <v-card-subtitle>{{ t('staff.portfolio.coverageHint') }}</v-card-subtitle>
          <v-card-text>
            <p v-if="!p.coverage.competencies.length" class="text-body-2 text-medium-emphasis">{{ t('staff.portfolio.noChecklist') }}</p>
            <div v-for="c in p.coverage.competencies" :key="c.competencyId" class="mb-4" data-testid="coverage-competency">
              <div class="d-flex align-center ga-2">
                <span class="text-subtitle-2">{{ c.code }} {{ c.title }}</span>
                <v-chip :color="coverageColor(c)" size="x-small" variant="tonal">{{ c.met }}/{{ c.total }}</v-chip>
              </div>
              <div class="text-caption text-medium-emphasis">
                {{ t('staff.portfolio.requiredLevel', { n: c.requiredLevel }) }}
                <template v-if="c.threshold"> · {{ t('staff.portfolio.threshold', { op: c.threshold.operator === '>' ? '>' : '≥', n: c.threshold.minPercent }) }}</template>
              </div>
              <v-list density="compact" class="py-0">
                <v-list-item v-for="x in c.criteria" :key="x.id" class="px-0" min-height="28">
                  <template #prepend><v-icon :icon="x.met ? 'mdi-check-circle' : 'mdi-circle-outline'" :color="x.met ? 'success' : undefined" size="small" class="me-2" /></template>
                  <span class="text-body-2">{{ x.code }} {{ x.title }}</span>
                  <span class="text-caption text-medium-emphasis ms-1">({{ x.evidenceCount }}/{{ x.minEvidence }})</span>
                  <v-chip v-if="x.manualReview" size="x-small" class="ms-1">{{ t('staff.portfolio.manualReview') }}</v-chip>
                </v-list-item>
              </v-list>
            </div>
            <template v-if="p.coverage.skills.length">
              <div class="text-subtitle-2 mt-2">{{ t('staff.portfolio.planSkills') }}</div>
              <v-chip v-for="s in p.coverage.skills" :key="s.skillId" size="small" class="me-1 mt-1" :color="s.evidenceCount ? 'success' : undefined" :prepend-icon="s.evidenceCount ? 'mdi-check' : undefined">{{ s.title }}</v-chip>
            </template>
          </v-card-text>
        </v-card>
        <v-card v-if="p.coverage.gaps.length" class="mb-4" data-testid="portfolio-gaps">
          <v-card-title class="text-subtitle-1">{{ t('staff.portfolio.gaps') }}</v-card-title>
          <v-card-text>
            <ul class="ps-4"><li v-for="(g, i) in p.coverage.gaps" :key="i" class="text-body-2">{{ g }}</li></ul>
          </v-card-text>
        </v-card>
      </v-col>

      <v-col cols="12" md="7">
        <div class="d-flex align-center ga-2 mb-2">
          <span class="text-subtitle-1">{{ t('staff.portfolio.evidence', { n: p.evidence.length }) }}</span>
          <v-spacer />
          <template v-if="p.canEdit">
            <v-btn size="small" variant="tonal" prepend-icon="mdi-paperclip" data-testid="evidence-add-file" @click="addFile">{{ t('staff.portfolio.addFile') }}</v-btn>
            <v-btn size="small" variant="tonal" prepend-icon="mdi-link-variant" data-testid="evidence-add-yoda" @click="yodaOpen = true">{{ t('staff.portfolio.addYoda') }}</v-btn>
          </template>
        </div>
        <p v-if="p.canEdit && p.aiBlock" class="text-caption text-medium-emphasis mb-2" data-testid="portfolio-ai-block">{{ t('staff.portfolio.aiUnavailable', { why: t(portfolioAiBlockKey(p.aiBlock)) }) }}</p>
        <EmptyState v-if="!evidence.length" icon="mdi-folder-open-outline" :title="t('staff.portfolio.noEvidence')" :text="p.canEdit ? t('staff.portfolio.noEvidenceText') : undefined" data-testid="evidence-empty" />
        <v-card v-for="e in evidence" :key="e.id" class="mb-3" :class="{ 'opacity-70': e.stale }" data-testid="evidence-item">
          <v-card-text>
            <div class="d-flex align-start ga-2">
              <v-icon :icon="e.file ? 'mdi-file-document-outline' : 'mdi-link-variant'" class="mt-1" />
              <div class="flex-grow-1">
                <div class="text-subtitle-2">{{ e.purged ? t('staff.portfolio.purged') : e.title }}</div>
                <div class="text-caption text-medium-emphasis">
                  {{ date(e.workDate) }} · {{ t(`staff.portfolio.role.${e.ownerRole}`) }}
                  <template v-if="e.file"> · {{ e.file.fileName }} · {{ t('staff.portfolio.pages', { n: e.file.pageCount }) }}</template>
                  <template v-if="e.yodaRef"> · {{ t(`staff.portfolio.yodaKind.${e.yodaRef.kind}`) }} · {{ e.yodaRef.projectName ?? t('staff.portfolio.yodaGone') }}<template v-if="e.yodaRef.author"> · {{ t('staff.portfolio.byAuthor', { author: e.yodaRef.author }) }}</template></template>
                </div>
                <p v-if="e.explanation" class="text-body-2 mt-1" style="white-space: pre-wrap">{{ e.explanation }}</p>
                <div class="mt-1">
                  <v-chip v-if="e.stale" size="x-small" color="warning" class="me-1" data-testid="evidence-stale">{{ t('staff.portfolio.stale') }}</v-chip>
                  <v-chip v-if="e.file?.unreadablePages.length" size="x-small" class="me-1">{{ t('staff.portfolio.unreadable', { pages: e.file.unreadablePages.join(', ') }) }}</v-chip>
                  <v-chip v-if="e.aiBlock && e.aiBlock !== 'not_readable'" size="x-small" prepend-icon="mdi-robot-off-outline" class="me-1">{{ t(portfolioAiBlockKey(e.aiBlock)) }}</v-chip>
                </div>
              </div>
              <v-menu v-if="!e.purged">
                <template #activator="{ props: a }"><v-btn v-bind="a" icon="mdi-dots-vertical" size="small" variant="text" :loading="busyId === e.id" :aria-label="t('people.actions')" data-testid="evidence-menu" /></template>
                <v-list density="compact">
                  <v-list-item v-if="e.file" prepend-icon="mdi-download-outline" :title="t('staff.portfolio.download')" @click="download(e)" />
                  <template v-if="p.canEdit">
                    <v-list-item prepend-icon="mdi-link-plus" :title="t('staff.portfolio.link')" data-testid="evidence-link" @click="linking = e" />
                    <v-list-item v-if="!e.aiBlock && !p.aiBlock" prepend-icon="mdi-robot-outline" :title="t('staff.portfolio.aiRead')" data-testid="evidence-ai-read" @click="aiRead(e)" />
                    <v-list-item prepend-icon="mdi-pencil-outline" :title="t('staff.portfolio.editEvidence')" @click="edit(e)" />
                    <v-list-item prepend-icon="mdi-delete-outline" :title="t('staff.portfolio.remove')" data-testid="evidence-remove" @click="removing = e" />
                  </template>
                </v-list>
              </v-menu>
            </div>

            <div v-if="e.links.length" class="mt-2">
              <v-chip v-for="l in e.links" :key="l.id" size="small" class="me-1 mt-1" :prepend-icon="l.origin === 'ai' ? 'mdi-robot-outline' : 'mdi-account-check-outline'" :closable="p.canEdit" data-testid="evidence-link-chip" @click:close="unlink(e, l)">{{ linkLabel(l) }}</v-chip>
            </div>

            <p v-if="aiNote[e.id]" class="text-caption mt-2">{{ aiNote[e.id] }}</p>
            <div v-if="e.analysis && e.analysis.state === 'proposed'" class="mt-3 pa-2 rounded border" data-testid="evidence-analysis">
              <div v-if="e.analysis.withheld" class="text-caption text-medium-emphasis mb-1" data-testid="analysis-withheld">
                {{ t('staff.portfolio.aiWithheld', { at: dateTime(e.analysis.createdAt), facts: e.analysis.factCount, missing: e.analysis.missingCount }) }}
              </div>
              <div v-else class="text-caption text-medium-emphasis mb-1">
                {{ t('staff.portfolio.aiReading', { type: e.analysis.documentType || '–', at: dateTime(e.analysis.createdAt) }) }}
              </div>
              <v-alert v-if="e.analysis.flags.injectionSuspected" type="warning" variant="tonal" density="compact" class="mb-1" data-testid="analysis-injection">{{ t('staff.portfolio.flagInjection') }}</v-alert>
              <v-alert v-if="e.analysis.flags.personalData" type="warning" variant="tonal" density="compact" class="mb-1">{{ t('staff.portfolio.flagPersonal') }}</v-alert>
              <div v-for="(f, i) in e.analysis.facts" :key="i" class="text-body-2">• {{ f.fact }} <span class="text-caption text-medium-emphasis">({{ t('staff.portfolio.pageN', { n: f.page }) }}: “{{ f.excerpt }}”)</span></div>
              <div v-for="s in openSuggestions(e)" :key="s.id" class="d-flex align-center ga-2 mt-1" data-testid="analysis-suggestion">
                <v-chip size="x-small" :color="CONFIDENCE_COLOR[s.confidence]" variant="tonal">{{ t(`staff.portfolio.confidence.${s.confidence}`) }}</v-chip>
                <span class="text-body-2">{{ s.code ? `${s.code} ` : '' }}{{ s.title }}</span>
                <span v-if="s.page" class="text-caption text-medium-emphasis">{{ t('staff.portfolio.pageN', { n: s.page }) }}</span>
                <v-spacer />
                <v-btn v-if="p.canEdit" size="x-small" variant="tonal" color="primary" data-testid="analysis-accept" @click="accept(e, s)">{{ t('staff.portfolio.accept') }}</v-btn>
              </div>
              <div v-if="e.analysis.missing.length" class="text-caption text-medium-emphasis mt-1">{{ t('staff.portfolio.missing', { list: e.analysis.missing.join(', ') }) }}</div>
              <div class="text-caption text-medium-emphasis mt-1">{{ t('staff.portfolio.aiDisclaimer') }}</div>
            </div>
          </v-card-text>
        </v-card>
      </v-col>
    </v-row>

    <EvidenceDialog v-model="fileOpen" :portfolio-id="p.id" :item="editing" @saved="reload" />
    <YodaWorkDialog v-model="yodaOpen" :portfolio-id="p.id" @saved="reload" />

    <AppDialog v-model="linkOpen" data-testid="evidence-link-dialog">
      <template #title>{{ t('staff.portfolio.link') }}</template>
      <v-autocomplete v-model="linkTarget" :items="targets" item-title="label" return-object :label="t('staff.portfolio.linkTo')" data-testid="evidence-link-target">
        <template #item="{ props: ip, item }"><v-list-item v-bind="ip" :subtitle="item.raw.group" /></template>
      </v-autocomplete>
      <template #actions>
        <v-btn variant="text" @click="linking = null">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :disabled="!linkTarget" data-testid="evidence-link-save" @click="link">{{ t('staff.portfolio.link') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog v-model="removeOpen" data-testid="evidence-remove-dialog">
      <template #title>{{ t('staff.portfolio.remove') }}</template>
      <p class="text-body-2 mb-2">{{ t('staff.portfolio.removeHint') }}</p>
      <v-text-field v-model="removeReason" :label="t('staff.portfolio.removeReason')" counter="500" />
      <template #actions>
        <v-btn variant="text" @click="removing = null">{{ t('common.cancel') }}</v-btn>
        <v-btn color="error" variant="flat" data-testid="evidence-remove-save" @click="remove">{{ t('staff.portfolio.remove') }}</v-btn>
      </template>
    </AppDialog>
  </div>
</template>
