<script setup lang="ts">
import type { CareerTrack, Competency, CompetencyContext, DuplicateCheckResult, SkillAiDraft, SkillContent, SkillDetail, SkillReceipt } from '@yoda/shared'
import { aiBlockKey, contentToSave, editableContent, revisionBase } from '~/utils/competency'
import { hrErrorKey } from '~/utils/staff'

/**
 * เพิ่มทักษะ / แก้ไขทักษะ: a new skill or a new draft revision of one. The duplicate check runs on the name (trigram;
 * the AI compares when HR AI is on); the AI can fill a draft from the name (only the skill's name, kind, track and the
 * competency texts go to it). Saving makes a draft that still needs someone to approve it. Each save carries one
 * command id, so a double click saves once.
 */
const open = defineModel<boolean>({ required: true })
const props = defineProps<{ skill: SkillDetail | null; context: CompetencyContext; competencies: Competency[]; tracks: CareerTrack[] }>()
const emit = defineEmits<{ saved: [SkillReceipt] }>()
const { t } = useI18n()
const api = useApi()

const draft = ref<SkillContent>(editableContent(null))
const reason = ref('')
const aiReceiptId = ref<string | null>(null)
const aiDropped = ref<string[]>([])
const trackId = ref<string | null>(null)
const busy = ref(false)
const aiBusy = ref(false)
const error = ref('')
const dupes = ref<DuplicateCheckResult | null>(null)
const dupBusy = ref(false)
let commandId = ''

watch(open, (v) => {
  if (!v) return
  draft.value = editableContent(props.skill ? revisionBase(props.skill) : null)
  reason.value = ''
  aiReceiptId.value = null
  aiDropped.value = []
  trackId.value = null
  error.value = ''
  dupes.value = null
  commandId = crypto.randomUUID()
})

const fcItems = computed(() => props.competencies.filter(c => c.active || draft.value.fcLinks.some(l => l.code === c.code)).map(c => ({ value: c.code, title: `${c.code} · ${c.titleTh}` })))
const trackItems = computed(() => props.tracks.filter(x => x.active).map(x => ({ value: x.id, title: x.nameTh })))
const linkedCodes = computed({
  get: () => draft.value.fcLinks.map(l => l.code),
  set: (codes: string[]) => {
    draft.value.fcLinks = codes.map(code => draft.value.fcLinks.find(l => l.code === code) ?? { code, rationale: '' })
  },
})
const titleOf = (code: string) => props.competencies.find(c => c.code === code)?.titleTh ?? code
const evidenceText = (i: number) => computed({
  get: () => draft.value.levels[i]!.evidence.join('\n'),
  set: (v: string) => { draft.value.levels[i]!.evidence = v.split('\n') },
})
const evidence = [0, 1, 2, 3].map(evidenceText)
const canSave = computed(() => !!draft.value.title.trim() && !busy.value)
// Edited by hand after the AI filled it: still marked as AI-drafted (the receipt names the AI's draft).

async function checkDuplicates(ai = false) {
  const title = draft.value.title.trim()
  if (!title || !props.context.canDraft) return
  dupBusy.value = true
  try {
    dupes.value = await api<DuplicateCheckResult>('/hr/skills/duplicates', { method: 'POST', body: { title, description: draft.value.description.trim(), ai, ...(props.skill ? { excludeId: props.skill.id } : {}) } })
  } catch {
    dupes.value = null
  } finally {
    dupBusy.value = false
  }
}

async function aiFill() {
  aiBusy.value = true
  error.value = ''
  try {
    const r = await api<SkillAiDraft>('/hr/skills/ai-draft', { method: 'POST', body: { title: draft.value.title.trim(), kind: draft.value.kind, ...(trackId.value ? { trackId: trackId.value } : {}) } })
    draft.value = editableContent(r.content)
    aiReceiptId.value = r.receiptId
    aiDropped.value = r.dropped
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    aiBusy.value = false
  }
}

async function save() {
  busy.value = true
  error.value = ''
  try {
    const body = { ...contentToSave(draft.value), reason: reason.value.trim(), commandId, ...(aiReceiptId.value ? { aiReceiptId: aiReceiptId.value } : {}) }
    const r = props.skill
      ? await api<SkillReceipt>(`/hr/skills/${props.skill.id}/revisions`, { method: 'POST', body: { ...body, version: props.skill.version } })
      : await api<SkillReceipt>('/hr/skills', { method: 'POST', body })
    emit('saved', r)
    open.value = false
  } catch (e) {
    error.value = t(hrErrorKey(e))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog v-model="open" size="editor" :busy="busy" dirty data-testid="skill-edit-dialog">
    <template #title>{{ skill ? t('staff.skills.reviseTitle', { code: skill.code }) : t('staff.skills.addTitle') }}</template>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="action-error">{{ error }}</v-alert>
    <div class="d-flex ga-3 flex-wrap align-start">
      <v-text-field v-model="draft.title" :label="t('staff.skills.field.title')" class="flex-grow-1" style="min-width: 260px" autofocus data-testid="skill-title" @blur="checkDuplicates()" />
      <v-btn-toggle v-model="draft.kind" mandatory density="comfortable" variant="outlined" color="primary" divided data-testid="skill-kind">
        <v-btn value="hard">{{ t('staff.skills.kind.hard') }}</v-btn>
        <v-btn value="soft">{{ t('staff.skills.kind.soft') }}</v-btn>
      </v-btn-toggle>
    </div>

    <v-alert v-if="dupes?.candidates.length" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="skill-duplicates">
      <div class="font-weight-medium">{{ t('staff.skills.similar') }}</div>
      <div v-for="c in dupes.candidates.slice(0, 5)" :key="c.id" class="text-body-2" data-testid="skill-duplicate">
        {{ c.title }} <span class="text-medium-emphasis">({{ c.code }} · {{ Math.round(c.similarity * 100) }}%)</span>
        <v-chip v-if="c.verdict" size="x-small" variant="tonal" color="secondary" class="ml-1">{{ t(`staff.skills.verdict.${c.verdict}`) }}</v-chip>
        <span v-if="c.verdictReason" class="text-medium-emphasis"> {{ c.verdictReason }}</span>
      </div>
      <v-btn v-if="!context.aiBlock && dupes.ai === 'not_asked'" size="small" variant="text" prepend-icon="mdi-creation-outline" :loading="dupBusy" class="mt-1" data-testid="skill-duplicates-ai" @click="checkDuplicates(true)">{{ t('staff.skills.compareAi') }}</v-btn>
      <div v-else-if="dupes.ai === 'failed'" class="text-caption">{{ t('staff.skills.compareFailed') }}</div>
    </v-alert>

    <div class="d-flex ga-3 align-center flex-wrap mb-3">
      <template v-if="!context.aiBlock">
        <v-autocomplete v-model="trackId" :items="trackItems" :label="t('staff.skills.trackContext')" clearable density="compact" hide-details style="max-width: 260px" data-testid="skill-ai-track" />
        <v-btn variant="tonal" color="secondary" prepend-icon="mdi-creation-outline" :loading="aiBusy" :disabled="!draft.title.trim()" data-testid="skill-ai-draft" @click="aiFill">{{ t('staff.skills.aiDraft') }}</v-btn>
        <span class="text-caption text-medium-emphasis">{{ t('staff.skills.aiPrivacy') }}</span>
      </template>
      <span v-else-if="context.manage" class="text-caption text-medium-emphasis" data-testid="skill-ai-blocked">{{ t(aiBlockKey(context.aiBlock)) }}</span>
    </div>
    <v-alert v-if="aiReceiptId" type="info" variant="tonal" density="compact" icon="mdi-creation-outline" class="mb-3" data-testid="skill-ai-note">
      {{ t('staff.skills.aiNote') }}
      <div v-if="aiDropped.length" class="text-caption">{{ t('staff.skills.aiDropped', { codes: aiDropped.join(', ') }) }}</div>
    </v-alert>

    <v-textarea v-model="draft.description" :label="t('staff.skills.field.description')" rows="2" auto-grow data-testid="skill-description" />
    <v-autocomplete v-model="linkedCodes" :items="fcItems" :label="t('staff.skills.field.fc')" multiple chips closable-chips data-testid="skill-fc" />
    <div v-for="l in draft.fcLinks" :key="l.code" class="mb-2">
      <v-text-field v-model="l.rationale" :label="t('staff.skills.field.rationale', { fc: `${l.code} ${titleOf(l.code)}` })" density="compact" hide-details data-testid="skill-fc-rationale" />
    </div>

    <h3 class="text-subtitle-2 mt-4 mb-2">{{ t('staff.skills.levels') }}</h3>
    <div v-for="(l, i) in draft.levels" :key="l.level" class="skill-level field-stack mb-3" data-testid="skill-level">
      <div class="text-body-2 font-weight-medium mb-1">{{ t(`staff.level.${l.level}`) }}</div>
      <v-text-field v-model="l.expectation" :label="t('staff.skills.field.expectation')" density="compact" hide-details class="mb-2" />
      <v-textarea v-model="evidence[i]!.value" :label="t('staff.skills.field.evidence')" density="compact" rows="1" auto-grow hide-details />
    </div>
    <v-text-field v-model="reason" :label="t('staff.skills.field.reason')" :hint="t('staff.skills.reasonHint')" persistent-hint data-testid="skill-reason" />

    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="open = false">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" :disabled="!canSave" data-testid="skill-save" @click="save">{{ t('staff.skills.saveDraft') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.skill-level { border-left: 3px solid rgba(var(--v-theme-primary), .3); padding-left: 12px; }
</style>
