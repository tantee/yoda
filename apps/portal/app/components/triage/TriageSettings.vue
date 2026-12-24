<script setup lang="ts">
import { BUILTIN_REQUEST_TYPES, LABEL_COLORS, type LabelColor, type ProjectTriage, type RequestLabel } from '@yoda/shared'
import { errorParams } from '~/utils/errors'
import { localized } from '~/utils/localized'

/**
 * Request triage phase B settings (docs/design/request-triage.md §5, §6). For a project: the categories the PM always
 * reviews, what may start without triage (1.117.2: nothing but incidents until the PM says so) and the most work that may wait to start before a request stops skipping triage (auto-assign projects),
 * and the project's own labels. With no `projectId`: the department's labels (admins).
 */
const props = defineProps<{ projectId: string | null; triage?: ProjectTriage; canManage: boolean; autoAssign?: boolean }>()
const emit = defineEmits<{ changed: [] }>()
const { t, locale } = useI18n()
const api = useApi()

// --- Skip rules (a project) ---
const alwaysReview = ref<string[]>([])
const maxWaiting = ref<string>('')
// By content: a reload with the same saved rules keeps what is typed.
watch(() => JSON.stringify([props.triage?.alwaysReview, props.triage?.maxWaiting]), () => {
  const v = props.triage
  alwaysReview.value = [...(v?.alwaysReview ?? [])]
  maxWaiting.value = v?.maxWaiting === null || v?.maxWaiting === undefined ? '' : String(v.maxWaiting)
}, { immediate: true })
const typeItems = computed(() => BUILTIN_REQUEST_TYPES.map(k => ({ title: t(`requestType.${k}`, k), value: k })))
const waitingValid = computed(() => maxWaiting.value.trim() === '' || /^\d{1,4}$/.test(maxWaiting.value.trim()))
const rulesDirty = computed(() =>
  JSON.stringify([...alwaysReview.value].sort()) !== JSON.stringify([...(props.triage?.alwaysReview ?? [])].sort())
  || (maxWaiting.value.trim() === '' ? null : Number(maxWaiting.value)) !== (props.triage?.maxWaiting ?? null))
// --- What may start without a triager (1.117.2) ---
const directBusy = ref(false)
async function saveDirect(patch: Partial<Pick<ProjectTriage, 'autoAccept' | 'incidentsAtOnce'>>) {
  if (!props.projectId) return
  directBusy.value = true
  rulesError.value = ''
  try {
    await api(`/projects/${props.projectId}`, { method: 'PATCH', body: { triage: patch } })
    emit('changed')
  } catch (e) {
    rulesError.value = t(errorKey(e), errorParams(e, t))
  } finally {
    directBusy.value = false
  }
}
const rulesBusy = ref(false)
const rulesError = ref('')
async function saveRules() {
  if (!props.projectId || !waitingValid.value) return
  rulesBusy.value = true
  rulesError.value = ''
  try {
    await api(`/projects/${props.projectId}`, { method: 'PATCH', body: { triage: { alwaysReview: alwaysReview.value, maxWaiting: maxWaiting.value.trim() === '' ? null : Number(maxWaiting.value) } } })
    emit('changed')
  } catch (e) {
    rulesError.value = t(errorKey(e), errorParams(e, t))
  } finally {
    rulesBusy.value = false
  }
}

// --- Labels ---
const labels = ref<RequestLabel[] | null>(null)
const labelError = ref('')
async function loadLabels() {
  labels.value = await api<RequestLabel[]>(props.projectId ? `/projects/${props.projectId}/request-labels` : '/request-labels').catch(() => [])
}
onMounted(loadLabels)
const draft = reactive({ th: '', en: '', color: 'slate' as LabelColor })
const editing = ref<string | null>(null)
const labelBusy = ref(false)
function startNew() {
  Object.assign(draft, { th: '', en: '', color: 'slate' })
  editing.value = 'new'
  labelError.value = ''
}
function startEdit(l: RequestLabel) {
  Object.assign(draft, { th: l.name.th, en: l.name.en, color: l.color })
  editing.value = l.id
  labelError.value = ''
}
const draftReady = computed(() => !!draft.th.trim() && !!draft.en.trim())
async function labelCall(fn: () => Promise<unknown>) {
  labelBusy.value = true
  labelError.value = ''
  try {
    await fn()
    editing.value = null
    await loadLabels()
  } catch (e) {
    labelError.value = t(errorKey(e), errorParams(e, t))
  } finally {
    labelBusy.value = false
  }
}
function saveLabel() {
  const body = { name: { th: draft.th.trim(), en: draft.en.trim() }, color: draft.color }
  return labelCall(() => editing.value === 'new'
    ? api(props.projectId ? `/projects/${props.projectId}/request-labels` : '/admin/request-labels', { method: 'POST', body })
    : api(`/request-labels/${editing.value}`, { method: 'PATCH', body }))
}
const setArchived = (l: RequestLabel, archived: boolean) => labelCall(() => api(`/request-labels/${l.id}`, { method: 'PATCH', body: { archived } }))
const swatchItems = computed(() => LABEL_COLORS.map(c => ({ title: t(`triage.color.${c}`), value: c })))
</script>

<template>
  <div class="triage-settings" data-testid="triage-settings">
    <template v-if="projectId">
      <div class="text-body-2 font-weight-medium">{{ t('triage.settings.direct') }}</div>
      <v-switch
        :model-value="!!triage?.autoAccept"
        :label="t('triage.settings.autoAccept')"
        :disabled="!canManage || directBusy"
        color="primary"
        density="compact"
        hide-details
        inset
        data-testid="triage-auto-accept"
        @update:model-value="(v: boolean | null) => saveDirect({ autoAccept: !!v })"
      />
      <p class="text-caption text-medium-emphasis mb-1">{{ t('triage.settings.autoAcceptHelp') }}</p>
      <v-switch
        :model-value="triage?.incidentsAtOnce !== false"
        :label="t('triage.settings.incidentsAtOnce')"
        :disabled="!canManage || directBusy"
        color="primary"
        density="compact"
        hide-details
        inset
        data-testid="triage-incidents"
        @update:model-value="(v: boolean | null) => saveDirect({ incidentsAtOnce: !!v })"
      />
      <p class="text-caption text-medium-emphasis mb-4">{{ t('triage.settings.incidentsAtOnceHelp') }}</p>
      <div class="text-body-2 font-weight-medium">{{ t('triage.settings.rules') }}</div>
      <p class="text-caption text-medium-emphasis mb-2">{{ autoAssign && triage?.autoAccept ? t('triage.settings.rulesHelp') : t('triage.settings.rulesProposeOnly') }}</p>
      <div class="triage-settings__rules">
        <v-select
          v-model="alwaysReview"
          :items="typeItems"
          :label="t('triage.settings.alwaysReview')"
          multiple
          chips
          closable-chips
          :disabled="!canManage"
          hide-details
          data-testid="triage-always-review"
        />
        <v-text-field
          v-model="maxWaiting"
          :label="t('triage.settings.maxWaiting')"
          :hint="t('triage.settings.maxWaitingHint')"
          persistent-hint
          inputmode="numeric"
          :disabled="!canManage"
          :error-messages="waitingValid ? [] : [t('triage.settings.maxWaitingInvalid')]"
          data-testid="triage-max-waiting"
        />
      </div>
      <v-alert v-if="rulesError" type="error" variant="tonal" density="compact" class="mt-2">{{ rulesError }}</v-alert>
      <v-btn v-if="canManage" class="mt-2" size="small" color="primary" variant="flat" :disabled="!rulesDirty || !waitingValid" :loading="rulesBusy" data-testid="triage-rules-save" @click="saveRules">{{ t('common.save') }}</v-btn>
    </template>

    <div class="text-body-2 font-weight-medium mt-4">{{ projectId ? t('triage.settings.projectLabels') : t('triage.settings.departmentLabels') }}</div>
    <p class="text-caption text-medium-emphasis mb-2">{{ projectId ? t('triage.settings.projectLabelsHelp') : t('triage.settings.departmentLabelsHelp') }}</p>
    <v-alert v-if="labelError" type="error" variant="tonal" density="compact" class="mb-2">{{ labelError }}</v-alert>
    <SkeletonList v-if="!labels" :rows="2" quiet />
    <div v-else class="triage-labels" data-testid="triage-label-list">
      <div v-for="l in labels" :key="l.id" class="triage-labels__row" data-testid="triage-label-row">
        <TriageLabelChip :label="l" />
        <span class="text-caption text-medium-emphasis">{{ localized(l.name, locale === 'en' ? 'th' : 'en') }}</span>
        <span v-if="l.archived" class="text-caption text-medium-emphasis">· {{ t('triage.settings.archived') }}</span>
        <v-spacer />
        <template v-if="canManage">
          <v-btn size="x-small" variant="text" icon="mdi-pencil-outline" :aria-label="t('triage.settings.edit')" @click="startEdit(l)" />
          <v-btn size="x-small" variant="text" :disabled="labelBusy" :data-testid="`triage-label-archive-${l.id}`" @click="setArchived(l, !l.archived)">{{ l.archived ? t('triage.settings.restore') : t('triage.settings.archive') }}</v-btn>
        </template>
      </div>
      <span v-if="!labels.length" class="text-caption text-medium-emphasis">{{ t('triage.settings.noLabels') }}</span>
    </div>
    <div v-if="canManage && editing" class="triage-labels__form mt-2" data-testid="triage-label-form">
      <v-text-field v-model="draft.th" :label="t('triage.settings.nameTh')" maxlength="40" hide-details data-testid="triage-label-th" />
      <v-text-field v-model="draft.en" :label="t('triage.settings.nameEn')" maxlength="40" hide-details data-testid="triage-label-en" />
      <v-select v-model="draft.color" :items="swatchItems" :label="t('triage.settings.color')" hide-details data-testid="triage-label-color" />
      <div class="d-flex ga-1">
        <v-btn size="small" variant="text" :disabled="labelBusy" @click="editing = null">{{ t('common.cancel') }}</v-btn>
        <v-btn size="small" color="primary" variant="flat" :loading="labelBusy" :disabled="!draftReady" data-testid="triage-label-save" @click="saveLabel">{{ t('common.save') }}</v-btn>
      </div>
    </div>
    <v-btn v-else-if="canManage" class="mt-2" size="small" variant="outlined" prepend-icon="mdi-plus" data-testid="triage-label-add" @click="startNew">{{ t('triage.settings.addLabel') }}</v-btn>
  </div>
</template>

<style scoped>
.triage-settings__rules { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 1fr); gap: 12px; }
.triage-labels { display: flex; flex-direction: column; gap: 4px; }
.triage-labels__row { display: flex; align-items: center; gap: 6px; }
.triage-labels__form { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)) auto; gap: 12px 8px; align-items: center; }
@media (max-width: 599px) {
  .triage-settings__rules, .triage-labels__form { grid-template-columns: minmax(0, 1fr); }
}
</style>
