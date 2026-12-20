<script setup lang="ts">
import type { XpOutgoingRow, XpPanels, XpProviderWork } from '@yoda/shared'
import { errorParams } from '~/utils/errors'
import { localized } from '~/utils/localized'
import { requestLabel } from '~/utils/inbox'

/**
 * The incoming and outgoing panels of a project's requests tab (work across projects §10.2, 1.108.0). Incoming:
 * requests from other projects, those with work waiting first (triaged in the inbox). Outgoing: what this project asked
 * of others, B's answer and plan, the work waiting; B's question is answered here by any PM, SA or DEV of this project.
 */
const props = defineProps<{ projectId: string; side: 'incoming' | 'outgoing' }>()
const emit = defineEmits<{ open: [requestId: string]; counts: [{ incoming: number; outgoing: number }] }>()
const { t, locale } = useI18n()
const { date } = useDateFormat()
const api = useApi()

const panels = ref<XpPanels | null>(null)
const loadError = ref<unknown>(null)
async function load() {
  try {
    panels.value = await api<XpPanels>(`/projects/${props.projectId}/xp-requests`)
    loadError.value = null
    emit('counts', { incoming: panels.value.incoming.length, outgoing: panels.value.outgoing.length })
  } catch (e) {
    loadError.value = e
  }
}
onMounted(load)
useLiveEvents(() => load(), () => load())
defineExpose({ load })

function plan(w: XpProviderWork | null): string {
  if (!w) return ''
  return [
    w.stepName ? t('xp.panels.step', { step: localized(w.stepName, locale.value) }) : '',
    w.targetRelease ? t('xp.panels.targetRelease', { version: w.targetRelease.version }) + (w.targetRelease.targetDate ? ` (${date(w.targetRelease.targetDate)})` : '') : '',
    !w.targetRelease && w.targetDate ? t('xp.panels.targetDate', { date: date(w.targetDate) }) : '',
  ].filter(Boolean).join(' · ')
}

const busy = ref(false)
const error = ref('')
const answering = ref<XpOutgoingRow | null>(null)
const answer = ref('')
const withdrawing = ref<XpOutgoingRow | null>(null)
async function sendAnswer() {
  if (!answering.value || !answer.value.trim()) return
  busy.value = true
  error.value = ''
  try {
    await api(`/xp-requests/${answering.value.requestId}/answer`, { method: 'POST', body: { text: answer.value.trim() } })
    answering.value = null
    answer.value = ''
    await load()
  } catch (e) {
    error.value = t(errorKey(e), errorParams(e, t))
  } finally {
    busy.value = false
  }
}
async function withdraw() {
  if (!withdrawing.value) return
  busy.value = true
  error.value = ''
  try {
    await api(`/xp-requests/${withdrawing.value.requestId}/withdraw`, { method: 'POST' })
    withdrawing.value = null
    await load()
  } catch (e) {
    error.value = t(errorKey(e), errorParams(e, t))
  } finally {
    busy.value = false
  }
}
const UNDECIDED = ['received', 'considering', 'needs_info', 'deferred', 'parked']
</script>

<template>
  <div class="xp-panels" :data-testid="`xp-panel-${side}`">
    <ErrorState v-if="loadError && !panels" :error="loadError" @retry="load" />
    <v-card v-else-if="!panels"><SkeletonList :rows="3" quiet /></v-card>
    <template v-else-if="side === 'incoming'">
      <p class="text-body-2 text-medium-emphasis mb-3">{{ t('xp.panels.incomingHint') }}</p>
      <EmptyState v-if="!panels.incoming.length" icon="mdi-transit-connection-variant" :title="t('xp.panels.incomingEmpty')" />
      <v-card v-else>
        <button
          v-for="r in panels.incoming"
          :key="r.requestId"
          type="button"
          class="xp-row"
          data-testid="xp-incoming-row"
          @click="emit('open', r.requestId)"
        >
          <div class="xp-row__main">
            <div class="xp-row__title">{{ r.title }}</div>
            <div class="xp-row__meta text-caption">
              <span class="tabular-nums">{{ requestLabel(r.number) }}</span>
              <span>· {{ t('xp.panels.from', { name: r.fromProject.name }) }}</span>
              <span v-if="r.neededBy">· {{ t('xp.panels.neededBy', { date: date(r.neededBy) }) }}</span>
            </div>
            <div v-if="r.blocks.length" class="text-caption" data-testid="xp-incoming-blocks">
              <v-icon icon="mdi-pause-circle-outline" size="13" color="warning" aria-hidden="true" />
              {{ t('xp.panels.blocks', { titles: r.blocks.map(b => b.title).join(', ') }) }}
            </div>
            <div v-else-if="r.noLongerNeeded" class="text-caption text-medium-emphasis">{{ t('xp.panels.noLongerNeeded') }}</div>
          </div>
          <div class="xp-row__side">
            <v-chip v-if="r.waitingProjects" size="x-small" color="warning" variant="tonal" label>{{ t('xp.panels.waitingProjects', { n: r.waitingProjects }) }}</v-chip>
            <StatusChip kind="inbox" :value="r.state" size="x-small" />
          </div>
        </button>
      </v-card>
    </template>
    <template v-else>
      <p class="text-body-2 text-medium-emphasis mb-3">{{ t('xp.panels.outgoingHint') }}</p>
      <v-alert v-if="error && !answering && !withdrawing" type="error" variant="tonal" density="compact" class="mb-2">{{ error }}</v-alert>
      <EmptyState v-if="!panels.outgoing.length" icon="mdi-send-outline" :title="t('xp.panels.outgoingEmpty')" />
      <div v-else class="xp-out">
        <v-card v-for="r in panels.outgoing" :key="r.requestId" class="xp-out__card" :class="{ 'xp-out__card--ask': r.state === 'needs_info' }" data-testid="xp-outgoing-row">
          <div class="xp-out__head">
            <div class="xp-row__main">
              <div class="xp-row__title">{{ r.title }}</div>
              <div class="xp-row__meta text-caption">
                <span class="tabular-nums">{{ requestLabel(r.number) }}</span>
                <span>· {{ t('xp.panels.to', { name: r.toProject.name }) }}</span>
                <span v-if="r.neededBy">· {{ t('xp.panels.neededBy', { date: date(r.neededBy) }) }}</span>
              </div>
            </div>
            <StatusChip kind="myRequest" :value="r.state" size="x-small" />
          </div>
          <div v-if="r.question" class="xp-question text-body-2" data-testid="xp-outgoing-question">
            <div class="text-caption text-medium-emphasis">{{ t('xp.panels.question', { name: r.toProject.name }) }}</div>
            {{ r.question }}
          </div>
          <div v-if="r.reason" class="text-body-2 xp-reason">{{ r.reason }}</div>
          <div v-if="plan(r.providerWork)" class="text-caption text-medium-emphasis" data-testid="xp-outgoing-plan">{{ plan(r.providerWork) }}</div>
          <div v-for="w in r.waiting" :key="w.dependencyId" class="text-caption">
            <v-icon :icon="w.state === 'met' ? 'mdi-check-circle-outline' : w.state === 'dropped' ? 'mdi-minus-circle-outline' : 'mdi-pause-circle-outline'" size="13" aria-hidden="true" />
            <NuxtLink :to="`/work-items/${w.workItemId}?dependency=${w.dependencyId}`">{{ w.title }}<span v-if="w.phaseTitle"> · {{ w.phaseTitle }}</span></NuxtLink>
            · {{ t(`xp.dep.state.${w.state}`) }}
          </div>
          <div v-if="r.canAnswer && (r.state === 'needs_info' || UNDECIDED.includes(r.state))" class="xp-out__actions">
            <v-btn v-if="r.state === 'needs_info'" size="small" color="primary" variant="flat" prepend-icon="mdi-reply-outline" data-testid="xp-answer" @click="answering = r; answer = ''; error = ''">{{ t('xp.panels.answer') }}</v-btn>
            <v-btn size="small" variant="text" prepend-icon="mdi-undo" data-testid="xp-withdraw" @click="withdrawing = r; error = ''">{{ t('xp.panels.withdraw') }}</v-btn>
          </div>
        </v-card>
      </div>
    </template>

    <AppDialog :model-value="!!answering" :title="answering ? t('xp.panels.answerTitle', { name: answering.toProject.name }) : ''" :busy="busy" :dirty="!!answer" data-testid="xp-answer-dialog" @update:model-value="v => { if (!v) answering = null }">
      <div class="d-flex flex-column ga-3">
        <v-alert v-if="error" type="error" variant="tonal" density="compact">{{ error }}</v-alert>
        <div v-if="answering?.question" class="xp-question text-body-2">{{ answering.question }}</div>
        <v-textarea v-model="answer" :label="t('xp.panels.answerLabel')" rows="3" auto-grow autofocus maxlength="8000" data-testid="xp-answer-text" />
      </div>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="answering = null">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!answer.trim()" data-testid="xp-answer-submit" @click="sendAnswer">{{ t('xp.panels.answer') }}</v-btn>
      </template>
    </AppDialog>
    <ConfirmDialog
      :model-value="!!withdrawing"
      :title="t('xp.panels.withdrawTitle')"
      :text="t('xp.panels.withdrawText', { name: withdrawing?.toProject.name ?? '' })"
      :confirm-label="t('xp.panels.withdraw')"
      destructive
      :busy="busy"
      :error="error"
      @update:model-value="v => { if (!v) withdrawing = null }"
      @confirm="withdraw"
    />
  </div>
</template>

<style scoped>
.xp-row {
  display: flex; align-items: center; gap: 12px; width: 100%; padding: 10px 16px; text-align: left; background: none; border: 0;
  border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); color: inherit; font: inherit; cursor: pointer;
}
.xp-row:last-child { border-bottom: 0; }
.xp-row:hover { background: rgb(var(--v-theme-background)); }
.xp-row__main { flex: 1 1 auto; min-width: 0; }
.xp-row__title { font-weight: 500; overflow-wrap: anywhere; }
.xp-row__meta { display: flex; flex-wrap: wrap; gap: 0 4px; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.xp-row__side { display: flex; flex-direction: column; align-items: flex-end; gap: 4px; flex: none; }
.xp-out { display: flex; flex-direction: column; gap: 8px; }
.xp-out__card { padding: 12px 16px; display: flex; flex-direction: column; gap: 6px; }
.xp-out__card--ask { box-shadow: inset 3px 0 0 rgb(var(--v-theme-warning)); }
.xp-out__head { display: flex; align-items: flex-start; gap: 8px; }
.xp-out__actions { display: flex; gap: 8px; flex-wrap: wrap; }
.xp-question { background: rgb(var(--v-theme-warning-soft)); border-radius: 6px; padding: 6px 10px; white-space: pre-wrap; }
.xp-reason { border-left: 3px solid rgb(var(--v-theme-warning-dot)); padding-left: 8px; }
</style>
