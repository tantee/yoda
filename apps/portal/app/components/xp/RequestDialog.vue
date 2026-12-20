<script setup lang="ts">
import { XP_VERSION_RANGE, XpCondition, XpInterfaceKind, type DirectoryCard, type XpInterfaceItem, type XpRequestSent } from '@yoda/shared'
import { errorParams } from '~/utils/errors'

/**
 * The send form of a request to another project (work across projects §10.2, 1.109.0): what A needs, why, when it
 * counts as delivered, and (PM, SA or DEV of A) which of A's work waits on it. Opened from a work item or phase
 * (ขอจากโครงการอื่น), the directory card or the relations tab (ส่งคำขอ), and the chat's send card (แก้ไข).
 */
export interface XpDraft {
  toProjectId?: string | null
  toProjectName?: string | null
  title?: string
  summary?: string
  reason?: string
  acceptance?: string
  interface?: XpInterfaceItem[]
  neededBy?: string | null
  condition?: XpCondition | null
  versionRange?: string | null
  workingText?: string
}
const props = defineProps<{
  modelValue: boolean
  /** A (null: the person chooses one of their projects). */
  fromProjectId?: string | null
  /** The work that waits (null: a request only). */
  blocks?: { workItemId: string; phaseId?: string | null; title: string; phaseTitle?: string | null } | null
  draft?: XpDraft | null
  /** The chat's send card this form edits (settled by the send). */
  proposalId?: string | null
}>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; sent: [XpRequestSent & { toProjectName: string }] }>()
const { t } = useI18n()
const api = useApi()
const open = computed({ get: () => props.modelValue, set: (v) => emit('update:modelValue', v) })

const busy = ref(false)
const error = ref('')
const myProjects = ref<{ id: string; name: string }[]>([])
const found = ref<{ id: string; name: string }[]>([])
const search = ref('')
const form = reactive({
  from: null as string | null,
  to: null as string | null,
  toName: '',
  title: '',
  summary: '',
  reason: '',
  acceptance: '',
  iface: [] as XpInterfaceItem[],
  neededBy: '',
  condition: null as XpCondition | null,
  versionRange: '',
  block: true,
})

watch(open, async (v) => {
  if (!v) return
  error.value = ''
  const d = props.draft ?? {}
  Object.assign(form, {
    from: props.fromProjectId ?? null,
    to: d.toProjectId ?? null,
    toName: d.toProjectName ?? '',
    title: d.title ?? '',
    summary: d.summary ?? '',
    reason: d.reason ?? '',
    acceptance: d.acceptance ?? '',
    iface: (d.interface ?? []).map((i) => ({ ...i })),
    neededBy: d.neededBy ?? '',
    condition: d.condition ?? null,
    versionRange: d.versionRange ?? '',
    block: !!props.blocks,
  })
  found.value = form.to ? [{ id: form.to, name: form.toName }] : []
  if (!props.fromProjectId) {
    myProjects.value = (await api<{ id: string; name: string; status: string; kind?: string }[]>('/projects').catch(() => []))
      .filter((p) => p.status === 'active' && (p.kind ?? 'project') === 'project')
    if (!form.from) form.from = myProjects.value[0]?.id ?? null
  }
  await lookUp('')
}, { immediate: true })

let seq = 0
async function lookUp(q: string) {
  const mine = ++seq
  const cards = await api<DirectoryCard[]>('/directory', { query: q.trim() ? { q: q.trim() } : {} }).catch(() => [] as DirectoryCard[])
  if (mine !== seq) return
  const keep = form.to ? [{ id: form.to, name: form.toName }] : []
  found.value = [...keep, ...cards.filter((c) => c.id !== form.to).map((c) => ({ id: c.id, name: c.name }))].filter((c) => c.id !== (props.fromProjectId ?? form.from))
}
watch(search, (q) => lookUp(q ?? ''))
watch(() => form.to, (id) => {
  form.toName = found.value.find((c) => c.id === id)?.name ?? form.toName
})

const conditions = computed(() => [
  { title: t('xp.send.conditionDefault'), value: null },
  ...XpCondition.options.map((c) => ({ title: t(`xp.condition.${c}`), value: c })),
])
const kinds = computed(() => XpInterfaceKind.options.map((k) => ({ title: t(`xp.ifKind.${k}`), value: k })))
const rangeOk = computed(() => !form.versionRange.trim() || XP_VERSION_RANGE.test(form.versionRange.trim()))
const showRange = computed(() => form.condition === 'released' || (form.condition === null && !!form.versionRange))
const ready = computed(() => !!(props.fromProjectId ?? form.from) && !!form.to && !!form.title.trim() && !!form.reason.trim() && rangeOk.value)
const today = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10)

function addInterface() {
  form.iface.push({ kind: 'component_prop', name: '', detail: '' })
}

async function send() {
  if (!ready.value || !form.to) return
  busy.value = true
  error.value = ''
  try {
    const iface = form.iface.filter((i) => i.name.trim()).map((i) => ({ kind: i.kind, name: i.name.trim(), detail: i.detail.trim() }))
    const res = await api<XpRequestSent>(`/projects/${form.to}/xp-requests`, {
      method: 'POST',
      body: {
        fromProjectId: props.fromProjectId ?? form.from,
        title: form.title.trim(),
        summary: form.summary.trim(),
        reason: form.reason.trim(),
        acceptance: form.acceptance.trim(),
        interface: iface,
        ...(form.neededBy ? { neededBy: form.neededBy } : {}),
        ...(props.blocks && form.block ? { blocks: { workItemId: props.blocks.workItemId, ...(props.blocks.phaseId ? { phaseId: props.blocks.phaseId } : {}) } } : {}),
        ...(form.condition ? { condition: form.condition } : {}),
        ...(showRange.value && form.versionRange.trim() ? { versionRange: form.versionRange.trim() } : {}),
        ...(props.draft?.workingText ? { workingText: props.draft.workingText } : {}),
        ...(props.proposalId ? { proposalId: props.proposalId } : {}),
      },
    })
    emit('sent', { ...res, toProjectName: form.toName })
    open.value = false
  } catch (e) {
    error.value = t(errorKey(e), errorParams(e, t))
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog v-model="open" :title="proposalId ? t('xp.send.editTitle') : t('xp.send.title')" :busy="busy" :dirty="!!form.title || !!form.reason" size="editor" scrollable data-testid="xp-send-dialog">
    <div class="xp-form">
      <v-alert v-if="error" type="error" variant="tonal" density="compact" data-testid="xp-send-error">{{ error }}</v-alert>
      <div class="xp-pair">
        <v-select
          v-if="!fromProjectId"
          v-model="form.from"
          :items="myProjects"
          item-title="name"
          item-value="id"
          :label="t('xp.send.from')"
          data-testid="xp-send-from"
        />
        <v-autocomplete
          v-model="form.to"
          v-model:search="search"
          :items="found"
          item-title="name"
          item-value="id"
          :label="t('xp.send.to')"
          :hint="t('xp.send.toHint')"
          persistent-hint
          no-filter
          prepend-inner-icon="mdi-folder-search-outline"
          data-testid="xp-send-to"
        />
      </div>
      <div v-if="blocks" class="xp-blocks" data-testid="xp-send-blocks">
        <v-checkbox v-model="form.block" density="compact" hide-details color="primary">
          <template #label>
            <span>
              <span class="d-block font-weight-medium">{{ t('xp.send.blocks') }}: {{ blocks.phaseTitle ? t('xp.send.blocksPhase', { title: blocks.title, phase: blocks.phaseTitle }) : blocks.title }}</span>
              <span class="d-block text-caption text-medium-emphasis">{{ form.block ? t('xp.send.blocksHint') : t('xp.send.noBlock') }}</span>
            </span>
          </template>
        </v-checkbox>
      </div>
      <v-text-field v-model="form.title" :label="t('xp.send.titleLabel')" maxlength="200" counter data-testid="xp-send-title" />
      <v-textarea v-model="form.reason" :label="t('xp.send.reason')" :hint="t('xp.send.reasonHint')" persistent-hint rows="2" auto-grow maxlength="4000" data-testid="xp-send-reason" />
      <v-textarea v-model="form.summary" :label="t('xp.send.summary')" rows="2" auto-grow maxlength="10000" data-testid="xp-send-summary" />
      <v-textarea v-model="form.acceptance" :label="t('xp.send.acceptance')" rows="2" auto-grow maxlength="4000" data-testid="xp-send-acceptance" />
      <div>
        <div class="text-body-2 font-weight-medium mb-1">{{ t('xp.send.interface') }}</div>
        <div v-for="(i, n) in form.iface" :key="n" class="xp-iface" data-testid="xp-send-iface">
          <v-select v-model="i.kind" :items="kinds" :label="t('xp.send.ifKind')" density="compact" hide-details />
          <v-text-field v-model="i.name" :label="t('xp.send.ifName')" density="compact" hide-details maxlength="200" />
          <v-text-field v-model="i.detail" :label="t('xp.send.ifDetail')" density="compact" hide-details maxlength="1000" />
          <v-btn icon="mdi-close" variant="text" size="small" :aria-label="t('xp.send.remove')" @click="form.iface.splice(n, 1)" />
        </div>
        <v-btn v-if="form.iface.length < 20" size="small" variant="text" prepend-icon="mdi-plus" data-testid="xp-send-add-iface" @click="addInterface">{{ t('xp.send.addInterface') }}</v-btn>
      </div>
      <div class="xp-pair">
        <v-text-field v-model="form.neededBy" type="date" :min="today" :label="t('xp.send.neededBy')" data-testid="xp-send-needed-by" />
        <v-select v-model="form.condition" :items="conditions" :label="t('xp.send.condition')" data-testid="xp-send-condition" />
      </div>
      <v-text-field
        v-if="showRange"
        v-model="form.versionRange"
        :label="t('xp.send.versionRange')"
        :placeholder="t('xp.send.versionHint')"
        :error-messages="rangeOk ? [] : [t('xp.send.versionHint')]"
        data-testid="xp-send-range"
      />
      <p class="text-caption text-medium-emphasis mb-0"><v-icon icon="mdi-shield-lock-outline" size="14" aria-hidden="true" /> {{ t('xp.send.private') }}</p>
    </div>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="open = false">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" prepend-icon="mdi-send-outline" :loading="busy" :disabled="!ready" data-testid="xp-send-submit" @click="send">{{ t('xp.send.submit') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.xp-form { display: flex; flex-direction: column; gap: 12px; }
.xp-pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.xp-blocks { border: 1px solid rgb(var(--v-theme-primary)); background: rgb(var(--v-theme-primary-soft)); border-radius: 8px; padding: 4px 8px; }
.xp-blocks :deep(.v-label) { opacity: 1; white-space: normal; }
.xp-iface { display: grid; grid-template-columns: 150px minmax(0, 1fr) minmax(0, 1.4fr) auto; gap: 12px 8px; align-items: center; margin-bottom: 8px; }
@media (max-width: 599px) {
  .xp-pair { grid-template-columns: minmax(0, 1fr); }
  .xp-iface { grid-template-columns: minmax(0, 1fr) auto; }
}
</style>
