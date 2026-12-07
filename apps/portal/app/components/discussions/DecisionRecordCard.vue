<script setup lang="ts">
import type { Discussion, RelatedDecision, TopicKnowledge } from '@yoda/shared'
import { entryHref } from '~/utils/knowledgeView'

/**
 * บันทึกข้อตัดสินใจ (1.58): the topic as decision knowledge. The record written when it was decided, the AI's ADR draft
 * waiting for review (รอตรวจ) that its owner, a meeting chair or a PM confirms in one click, the earlier decision it
 * replaces (แทนที่ข้อตัดสินใจเดิม), and a ประเด็นเปิด summary while it is undecided.
 */
const props = defineProps<{ discussion: Discussion; related: RelatedDecision[] }>()
const emit = defineEmits<{ changed: [] }>()

const { t } = useI18n()
const api = useApi()
const { dateTime: fmt } = useDateFormat()
const tk = ref<TopicKnowledge | null>(null)
const busy = ref<string | null>(null)
const error = ref('')
const editing = ref<string | null>(null)
const editBody = ref('')
const replaceOpen = ref(false)
const replaceId = ref<string | null>(null)

const waiting = computed(() => tk.value?.drafts.filter(d => d.state === 'drafted') ?? [])
const STATE_COLOR = { active: 'success', open: 'warning', superseded: 'grey' } as const
const replaceable = computed(() => props.related.filter(r => r.decisionState === 'active').map(r => ({ value: r.id, title: r.title })))

async function load() {
  try {
    tk.value = await api<TopicKnowledge>(`/discussions/${props.discussion.id}/decision-records`)
  } catch (e) {
    error.value = t(errorKey(e))
  }
}
onMounted(load)
watch(() => props.discussion.updatedAt, load)
defineExpose({ load })

async function post(key: string, path: string, body?: Record<string, unknown>) {
  busy.value = key
  error.value = ''
  try {
    await api(path, { method: 'POST', body })
    await load()
    emit('changed')
    return true
  } catch (e) {
    const reason = (e as { data?: { reason?: string } }).data?.reason
    error.value = reason ? t(`decisionRecords.refused.${reason}`, t(errorKey(e))) : t(errorKey(e))
    return false
  } finally {
    busy.value = null
  }
}
async function confirmEdited(captureId: string) {
  if (await post(captureId, `/decision-records/${captureId}/confirm`, { body: editBody.value })) editing.value = null
}
async function replace() {
  if (!replaceId.value) return
  if (await post('replace', `/discussions/${props.discussion.id}/decision-records/replace`, { entryId: replaceId.value })) replaceOpen.value = false
}
</script>

<template>
  <v-card data-testid="decision-records">
    <div class="card-head">
      <h2><v-icon icon="mdi-book-check-outline" size="20" class="mr-1" aria-hidden="true" />{{ t('decisionRecords.title') }}</h2>
      <v-btn v-if="tk?.canDecide && !tk.withheld && !tk.pending && !waiting.length && discussion.state !== 'withdrawn'" size="small" variant="text" prepend-icon="mdi-creation-outline" :loading="busy === 'draft'" data-testid="record-draft" @click="post('draft', `/discussions/${discussion.id}/decision-records/draft`)">
        {{ discussion.state === 'decided' ? t('decisionRecords.redraft') : t('decisionRecords.openQuestion') }}
      </v-btn>
    </div>
    <div class="card-body">
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3">{{ error }}</v-alert>
      <p v-if="tk?.withheld" class="text-caption text-medium-emphasis" data-testid="record-withheld">{{ t(`decisionRecords.withheld.${tk.withheld}`) }}</p>
      <div v-if="tk?.pending" class="text-body-2 mb-3" data-testid="record-pending"><v-progress-circular indeterminate size="16" width="2" class="mr-2" />{{ t('decisionRecords.pending') }}</div>

      <div v-for="d in waiting" :key="d.captureId" class="rec-draft mb-3" data-testid="record-waiting">
        <div class="d-flex align-center flex-wrap ga-2 mb-2">
          <v-chip size="x-small" color="ai" variant="tonal">{{ t('decisionRecords.waiting') }}</v-chip>
          <span class="text-caption text-medium-emphasis">{{ t(`decisionRecords.kind.${d.kind}`) }}<template v-if="d.confidence"> · {{ t(`decisionRecords.confidence.${d.confidence}`) }}</template></span>
        </div>
        <v-alert v-if="d.replaces" type="info" variant="tonal" density="compact" class="mb-2" data-testid="record-replaces">
          {{ t('decisionRecords.willReplace') }} <NuxtLink :to="entryHref(d.replaces.projectId, d.replaces.id)">{{ d.replaces.title }}</NuxtLink>
        </v-alert>
        <template v-if="d.draft">
          <v-textarea v-if="editing === d.captureId" v-model="editBody" rows="8" auto-grow :label="t('decisionRecords.editBody')" />
          <AiDraft v-else>
            <div class="font-weight-medium mb-1">{{ d.draft.title }}</div>
            <MarkdownView :source="d.draft.body" class="rec-body" />
          </AiDraft>
        </template>
        <div v-if="tk?.canDecide" class="d-flex flex-wrap ga-2 mt-2">
          <template v-if="editing === d.captureId">
            <v-btn size="small" color="primary" :loading="busy === d.captureId" @click="confirmEdited(d.captureId)">{{ t('decisionRecords.confirmEdited') }}</v-btn>
            <v-btn size="small" variant="text" @click="editing = null">{{ t('common.cancel') }}</v-btn>
          </template>
          <template v-else>
            <v-btn size="small" color="primary" prepend-icon="mdi-check" :loading="busy === d.captureId" data-testid="record-confirm" @click="post(d.captureId, `/decision-records/${d.captureId}/confirm`, {})">{{ t('decisionRecords.confirm') }}</v-btn>
            <v-btn size="small" variant="text" prepend-icon="mdi-pencil-outline" @click="editing = d.captureId; editBody = d.draft?.body ?? ''">{{ t('decisionRecords.editFirst') }}</v-btn>
            <v-btn size="small" variant="text" :loading="busy === `drop-${d.captureId}`" data-testid="record-drop" @click="post(`drop-${d.captureId}`, `/decision-records/${d.captureId}/drop`)">{{ t('decisionRecords.drop') }}</v-btn>
          </template>
        </div>
      </div>

      <ul v-if="tk?.entries.length" class="rec-list">
        <li v-for="e in tk.entries" :key="e.id" data-testid="record-entry">
          <v-chip size="x-small" :color="STATE_COLOR[e.decisionState ?? 'active']" variant="tonal" class="mr-2">{{ t(`decisionRecords.state.${e.decisionState ?? 'active'}`) }}</v-chip>
          <NuxtLink :to="entryHref(e.projectId, e.id)">{{ e.title }}</NuxtLink>
          <span class="text-caption text-medium-emphasis"> · v{{ e.version }} · {{ fmt(e.createdAt) }}</span>
          <div v-if="e.replacedById" class="text-caption">{{ t('decisionRecords.replacedBy') }} <NuxtLink :to="entryHref(e.projectId, e.replacedById)">{{ t('decisionRecords.newer') }}</NuxtLink></div>
        </li>
      </ul>
      <p v-else-if="!waiting.length && !tk?.pending" class="text-body-2 text-medium-emphasis mb-0">{{ t('decisionRecords.none') }}</p>
      <v-btn v-if="tk?.canDecide && discussion.state === 'decided' && replaceable.length" size="small" variant="text" prepend-icon="mdi-swap-horizontal" class="mt-2" data-testid="record-replace" @click="replaceId = null; replaceOpen = true">{{ t('decisionRecords.replaceOld') }}</v-btn>
    </div>
    <AppDialog v-model="replaceOpen" :title="t('decisionRecords.replaceOld')" size="form" :busy="busy === 'replace'">
      <p class="text-body-2 mb-3">{{ t('decisionRecords.replaceText') }}</p>
      <v-select v-model="replaceId" :items="replaceable" :label="t('decisionRecords.replacePick')" />
      <template #actions>
        <v-btn variant="text" @click="replaceOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" :disabled="!replaceId" :loading="busy === 'replace'" @click="replace">{{ t('decisionRecords.replaceSubmit') }}</v-btn>
      </template>
    </AppDialog>
  </v-card>
</template>

<style scoped>
.rec-draft { border: 1px dashed rgba(var(--v-theme-ai), .5); border-radius: 8px; padding: 10px 12px; }
.rec-body { font-size: .875rem; max-height: 420px; overflow: auto; }
.rec-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; font-size: .875rem; }
</style>
