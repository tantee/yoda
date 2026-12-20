<script setup lang="ts">
import { Priority, type InboxRequest, type RequestLabel, type RequestLink, type WorkflowTemplateSummary } from '@yoda/shared'
import { errorParams } from '~/utils/errors'
import { localized } from '~/utils/localized'
import { requestLabel } from '~/utils/inbox'
import { labelsOf, scorePercent, suggestionOpen } from '~/utils/triage'

/**
 * Request triage phase B in the inbox panel (docs/design/request-triage.md §6–§8): the AI's suggestion (italic until a
 * person uses it, changes it or converts the request), labels, impact × urgency and the PM's pinned priority, and the
 * possible duplicates with "not the same". Triagers edit; the PM pins and adds a suggested label.
 */
const props = defineProps<{
  request: InboxRequest
  labels: RequestLabel[]
  templates: WorkflowTemplateSummary[]
  canTriage: boolean
  canDecide: boolean
  /** The inbox's project (where a new label goes). */
  projectId: string
}>()
const emit = defineEmits<{ changed: []; open: [link: RequestLink]; merge: [requestId: string]; attach: [workItemId: string] }>()
/** Phase C (§9.1, §9.2): a possible duplicate may be merged here, or the request added to the work item. */
const WAITING = ['new', 'triaging', 'needs_info', 'ready', 'deferred', 'parked']
const { t, locale } = useI18n()
const api = useApi()

const r = computed(() => props.request)
const s = computed(() => r.value.aiSuggestion)
const open = computed(() => suggestionOpen(r.value))
const active = computed(() => props.labels.filter(l => !l.archived))
const mine = computed(() => labelsOf(r.value.labelIds, props.labels))
const suggestedLabels = computed(() => labelsOf(s.value?.labelIds ?? [], props.labels))
const levelText = (v: number | null | undefined) => (v ? t(`triage.level.${v}`) : '–')
const typeText = (v: string | null | undefined) => (v ? t(`requestType.${v}`, v) : '–')
const workflowText = (key: string | null | undefined) => {
  if (!key) return '–'
  const w = props.templates.find(x => x.key === key)
  return w ? localized(w.name, locale.value) : key
}

const busy = ref(false)
const error = ref('')
async function run(fn: () => Promise<unknown>) {
  busy.value = true
  error.value = ''
  try {
    await fn()
    emit('changed')
    return true
  } catch (e) {
    error.value = t(errorKey(e), errorParams(e, t))
    return false
  } finally {
    busy.value = false
  }
}
const patch = (body: Record<string, unknown>) => run(() => api(`/requests/${r.value.id}`, { method: 'PATCH', body }))
const acceptAll = () => run(() => api(`/requests/${r.value.id}/suggestion/accept`, { method: 'POST', body: {} }))
const dismiss = (l: RequestLink) => run(() => api(`/request-links/${l.id}/dismiss`, { method: 'POST' }))

// Labels
const editingLabels = ref(false)
const labelDraft = ref<string[]>([])
function startLabels() {
  labelDraft.value = [...r.value.labelIds]
  editingLabels.value = true
}
async function saveLabels() {
  if (await patch({ labelIds: labelDraft.value })) editingLabels.value = false
}
const labelItems = computed(() => [...active.value, ...mine.value.filter(l => l.archived)].map(l => ({ title: localized(l.name, locale.value), value: l.id })))
async function addSuggestedLabel() {
  const n = s.value?.newLabel
  if (!n) return
  await run(async () => {
    const created = await api<RequestLabel>(`/projects/${props.projectId}/request-labels`, { method: 'POST', body: { name: n, color: 'slate' } })
    await api(`/requests/${r.value.id}`, { method: 'PATCH', body: { labelIds: [...r.value.labelIds, created.id] } })
  })
}

// Impact × urgency
const setLevel = (field: 'impact' | 'urgency', v: number | null) => patch({ [field]: v })

// The PM's pinned priority
const pinOpen = ref(false)
const pin = reactive({ priority: 'normal' as Priority, note: '' })
function startPin() {
  pin.priority = r.value.priority
  pin.note = r.value.priorityOverride?.note ?? ''
  error.value = ''
  pinOpen.value = true
}
async function savePin() {
  if (await patch({ priority: pin.priority, priorityOverride: { note: pin.note.trim() } })) pinOpen.value = false
}
const PRIORITIES = [...Priority.options].reverse()
</script>

<template>
  <section class="triage" data-testid="inbox-triage">
    <v-alert v-if="error" type="error" variant="tonal" density="compact" data-testid="triage-error">{{ error }}</v-alert>

    <div v-if="s && canTriage" class="triage-ai" :class="{ 'triage-ai--open': open }" data-testid="triage-ai">
      <div class="triage-ai__head">
        <v-icon icon="mdi-robot-outline" size="16" aria-hidden="true" />
        <span class="font-weight-medium">{{ t('triage.ai.title') }}</span>
        <span class="text-caption text-medium-emphasis">· {{ t(`triage.ai.confidence.${s.confidence}`) }}</span>
        <v-spacer />
        <v-btn v-if="open" size="small" color="primary" variant="tonal" :loading="busy" data-testid="triage-accept" @click="acceptAll">{{ t('triage.ai.useAll') }}</v-btn>
        <span v-else class="text-caption text-medium-emphasis" data-testid="triage-settled">{{ t(`triage.ai.settled.${s.confirmed?.how ?? 'accepted'}`) }}</span>
      </div>
      <dl class="triage-ai__facts text-body-2" :class="{ 'triage-ai__facts--open': open }">
        <template v-if="s.type"><dt>{{ t('inbox.category') }}</dt><dd>{{ typeText(s.type) }}<span v-if="s.reasons.type" class="triage-why">{{ s.reasons.type }}</span></dd></template>
        <template v-if="suggestedLabels.length || s.newLabel">
          <dt>{{ t('triage.labels') }}</dt>
          <dd>
            <span class="triage-chips"><TriageLabelChip v-for="l in suggestedLabels" :key="l.id" :label="l" :suggested="open" /></span>
            <span v-if="s.newLabel" class="triage-new" data-testid="triage-new-label">
              {{ t('triage.ai.newLabel', { name: localized(s.newLabel, locale) }) }}
              <v-btn v-if="canDecide" size="x-small" variant="text" color="primary" prepend-icon="mdi-plus" :disabled="busy" data-testid="triage-add-label" @click="addSuggestedLabel">{{ t('triage.ai.addLabel') }}</v-btn>
            </span>
            <span v-if="s.reasons.labels" class="triage-why">{{ s.reasons.labels }}</span>
          </dd>
        </template>
        <template v-if="s.impact"><dt>{{ t('triage.impact') }}</dt><dd>{{ levelText(s.impact) }}<span v-if="s.reasons.impact" class="triage-why">{{ s.reasons.impact }}</span></dd></template>
        <template v-if="s.urgency"><dt>{{ t('triage.urgency') }}</dt><dd>{{ levelText(s.urgency) }}<span v-if="s.reasons.urgency" class="triage-why">{{ s.reasons.urgency }}</span></dd></template>
        <template v-if="s.workflow"><dt>{{ t('workflow.label') }}</dt><dd>{{ workflowText(s.workflow) }}</dd></template>
      </dl>
    </div>

    <dl class="triage-facts text-body-2">
      <dt>{{ t('triage.labels') }}</dt>
      <dd data-testid="triage-labels">
        <template v-if="!editingLabels">
          <span class="triage-chips">
            <TriageLabelChip v-for="l in mine" :key="l.id" :label="l" />
            <span v-if="!mine.length" class="text-medium-emphasis">–</span>
          </span>
          <v-btn v-if="canTriage" size="x-small" variant="text" icon="mdi-pencil-outline" :aria-label="t('triage.editLabels')" data-testid="triage-edit-labels" @click="startLabels" />
        </template>
        <div v-else class="triage-label-edit">
          <v-autocomplete v-model="labelDraft" :items="labelItems" multiple chips closable-chips density="compact" hide-details :label="t('triage.labels')" data-testid="triage-label-select" />
          <div class="d-flex ga-1 mt-1">
            <v-btn size="small" variant="text" :disabled="busy" @click="editingLabels = false">{{ t('common.cancel') }}</v-btn>
            <v-btn size="small" color="primary" variant="flat" :loading="busy" data-testid="triage-save-labels" @click="saveLabels">{{ t('common.save') }}</v-btn>
          </div>
        </div>
      </dd>
      <dt>{{ t('triage.impact') }}</dt>
      <dd>
        <v-btn-toggle v-if="canTriage" :model-value="r.impact" density="compact" variant="outlined" divided :disabled="busy" data-testid="triage-impact" @update:model-value="(v: number | null) => setLevel('impact', v ?? null)">
          <v-btn v-for="v in [1, 2, 3]" :key="v" :value="v" size="small" :class="{ 'triage-suggested': open && !r.impact && s?.impact === v }">{{ t(`triage.level.${v}`) }}</v-btn>
        </v-btn-toggle>
        <span v-else>{{ levelText(r.impact) }}</span>
      </dd>
      <dt>{{ t('triage.urgency') }}</dt>
      <dd>
        <v-btn-toggle v-if="canTriage" :model-value="r.urgency" density="compact" variant="outlined" divided :disabled="busy" data-testid="triage-urgency" @update:model-value="(v: number | null) => setLevel('urgency', v ?? null)">
          <v-btn v-for="v in [1, 2, 3]" :key="v" :value="v" size="small" :class="{ 'triage-suggested': open && !r.urgency && s?.urgency === v }">{{ t(`triage.level.${v}`) }}</v-btn>
        </v-btn-toggle>
        <span v-else>{{ levelText(r.urgency) }}</span>
      </dd>
      <dt>{{ t('workItems.priority') }}</dt>
      <dd data-testid="triage-priority">
        <PriorityMark :priority="r.priority" />
        <span v-if="r.priorityOverride" class="triage-pin" :title="r.priorityOverride.note" data-testid="triage-pinned">
          <v-icon icon="mdi-pin" size="14" aria-hidden="true" /> {{ t('triage.pinnedBy', { name: r.priorityOverride.byName ?? '' }) }}: {{ r.priorityOverride.note }}
        </span>
        <span v-else-if="r.impact && r.urgency" class="text-caption text-medium-emphasis">{{ t('triage.fromMatrix') }}</span>
        <template v-if="canDecide">
          <v-btn size="x-small" variant="text" :prepend-icon="r.priorityOverride ? 'mdi-pencil-outline' : 'mdi-pin-outline'" data-testid="triage-pin" @click="startPin">{{ r.priorityOverride ? t('triage.editPin') : t('triage.pin') }}</v-btn>
          <v-btn v-if="r.priorityOverride" size="x-small" variant="text" prepend-icon="mdi-pin-off-outline" :disabled="busy" data-testid="triage-unpin" @click="patch({ priorityOverride: null })">{{ t('triage.unpin') }}</v-btn>
        </template>
      </dd>
    </dl>

    <div v-if="r.links.length" class="triage-similar" data-testid="triage-similar">
      <div class="text-body-2 font-weight-medium mb-1">{{ t('triage.similar.title') }}</div>
      <div v-for="l in r.links" :key="l.id" class="triage-link" :class="`triage-link--${l.kind}`" data-testid="triage-link">
        <div class="triage-link__main">
          <v-chip size="x-small" :color="l.kind === 'possible_duplicate' ? 'warning' : undefined" variant="tonal" label>{{ t(`triage.similar.${l.kind}`) }}</v-chip>
          <button type="button" class="triage-link__title" @click="emit('open', l)">
            <span v-if="l.target.number" class="tabular-nums">{{ requestLabel(l.target.number) }} · </span>
            <span v-else>{{ t('triage.similar.workItem') }} · </span>{{ l.target.title }}
          </button>
          <span class="text-caption text-medium-emphasis tabular-nums">{{ scorePercent(l.score) }}</span>
        </div>
        <div class="text-caption text-medium-emphasis">
          <span v-if="l.method === 'title'">{{ t('triage.similar.byTitle') }}</span>
          <span v-if="l.aiVerdict">{{ l.method === 'title' ? ' · ' : '' }}{{ t(`triage.similar.verdict.${l.aiVerdict}`) }}<template v-if="l.reason">: {{ l.reason }}</template></span>
        </div>
        <div class="triage-link__actions">
          <v-btn v-if="canTriage && l.target.kind === 'request' && WAITING.includes(l.target.state)" size="x-small" variant="tonal" color="primary" prepend-icon="mdi-call-merge" :disabled="busy" data-testid="triage-merge" @click="emit('merge', l.target.id)">{{ t('triage.c.mergeThis') }}</v-btn>
          <v-btn v-if="canDecide && l.target.kind === 'work_item' && l.target.state === 'active'" size="x-small" variant="tonal" color="primary" prepend-icon="mdi-link-variant-plus" :disabled="busy" data-testid="triage-attach" @click="emit('attach', l.target.id)">{{ t('triage.c.attachThis') }}</v-btn>
          <v-btn v-if="canTriage" size="x-small" variant="text" :disabled="busy" data-testid="triage-dismiss" @click="dismiss(l)">{{ t('triage.similar.dismiss') }}</v-btn>
        </div>
      </div>
    </div>

    <AppDialog v-model="pinOpen" :title="t('triage.pinTitle')" :busy="busy" data-testid="triage-pin-dialog">
      <div class="d-flex flex-column ga-3">
        <v-alert v-if="error" type="error" variant="tonal" density="compact">{{ error }}</v-alert>
        <p class="text-body-2 text-medium-emphasis mb-0">{{ t('triage.pinHelp') }}</p>
        <v-select v-model="pin.priority" :items="PRIORITIES.map(p => ({ title: t(`priority.${p}`), value: p }))" :label="t('workItems.priority')" data-testid="triage-pin-priority" />
        <v-textarea v-model="pin.note" :label="t('triage.pinNote')" rows="2" auto-grow maxlength="500" autofocus data-testid="triage-pin-note" />
      </div>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="pinOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!pin.note.trim()" data-testid="triage-pin-save" @click="savePin">{{ t('common.save') }}</v-btn>
      </template>
    </AppDialog>
  </section>
</template>

<style scoped>
.triage { display: flex; flex-direction: column; gap: 10px; }
.triage-ai { border: 1px dashed rgba(var(--v-theme-primary), .5); border-radius: 8px; padding: 8px 10px; }
.triage-ai:not(.triage-ai--open) { border-style: solid; border-color: rgba(var(--v-border-color), var(--v-border-opacity)); }
.triage-ai__head { display: flex; align-items: center; gap: 6px; margin-bottom: 4px; }
.triage-ai__facts { display: grid; grid-template-columns: 110px minmax(0, 1fr); gap: 4px 8px; margin: 0; }
.triage-ai__facts--open dd { font-style: italic; }
.triage-ai__facts dt, .triage-facts dt { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.triage-ai__facts dd, .triage-facts dd { margin: 0; overflow-wrap: anywhere; }
.triage-why { display: block; font-size: .75rem; font-style: normal; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.triage-new { display: inline-flex; align-items: center; gap: 4px; font-size: .8125rem; }
.triage-facts { display: grid; grid-template-columns: 110px minmax(0, 1fr); gap: 6px 8px; margin: 0; align-items: center; }
.triage-chips { display: inline-flex; flex-wrap: wrap; gap: 4px; vertical-align: middle; }
.triage-label-edit { width: 100%; }
.triage-suggested { outline: 1px dashed rgb(var(--v-theme-primary)); outline-offset: -3px; font-style: italic; }
.triage-pin { font-size: .8125rem; margin-left: 4px; }
.triage-similar { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); padding-top: 8px; display: flex; flex-direction: column; gap: 6px; }
.triage-link { border-radius: 6px; padding: 6px 8px; background: rgb(var(--v-theme-background)); }
.triage-link--possible_duplicate { box-shadow: inset 3px 0 0 rgb(var(--v-theme-warning)); }
.triage-link__main { display: flex; align-items: center; gap: 6px; }
.triage-link__title { flex: 1 1 auto; min-width: 0; text-align: left; background: none; border: 0; padding: 0; color: rgb(var(--v-theme-primary)); cursor: pointer; font: inherit; overflow-wrap: anywhere; }
.triage-link__actions { display: flex; flex-wrap: wrap; gap: 4px; }
</style>
