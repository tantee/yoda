<script setup lang="ts">
import type { XpDependencyView } from '@yoda/shared'
import { errorParams } from '~/utils/errors'
import { localized } from '~/utils/localized'
import { requestLabel } from '~/utils/inbox'
import type { XpDraft } from './RequestDialog.vue'

/**
 * What a work item (or one of its phases) waits on in other projects (work across projects §10.3, 1.108.0): a chip per
 * wait (รอ nuxt-commons · R-12 · กำลังพิจารณา) and, on a click, the wait's panel: B's answer and plan in plain words,
 * the history, and A's actions (PM, SA or DEV): mark delivered, stop waiting (and withdraw), send a new request,
 * resume the phase (เริ่มเฟสต่อ) when the coordinator is off.
 */
const props = defineProps<{
  workItemId: string
  /** Only the waits of this phase (null: the whole item's, and every phase's). */
  phaseId?: string | null
  /** The dependencies, when the parent already loaded them. */
  items?: XpDependencyView[] | null
}>()
const emit = defineEmits<{ changed: [] }>()
const { t, locale } = useI18n()
const { date, dateTime } = useDateFormat()
const api = useApi()
const route = useRoute()

const own = ref<XpDependencyView[] | null>(null)
async function load() {
  if (props.items) return
  own.value = await api<XpDependencyView[]>(`/work-items/${props.workItemId}/dependencies`).catch(() => own.value ?? [])
}
onMounted(load)
watch(() => props.workItemId, load)
useLiveEvents(() => load(), () => load())
const all = computed(() => props.items ?? own.value ?? [])
/** Open and recent waits; a dropped one only while its panel is open. */
const shown = computed(() =>
  all.value.filter((d) => (props.phaseId === undefined ? true : props.phaseId === null ? !d.waiting.phaseId : d.waiting.phaseId === props.phaseId) && (d.state !== 'dropped' || d.id === openId.value)),
)

const openId = ref<string | null>(null)
const current = computed(() => all.value.find((d) => d.id === openId.value) ?? null)
onMounted(() => {
  const q = route.query.dependency
  if (typeof q === 'string' && all.value.some((d) => d.id === q)) openId.value = q
})
watch(all, (list) => {
  const q = route.query.dependency
  if (!openId.value && typeof q === 'string' && list.some((d) => d.id === q)) openId.value = q
})

function chipLabel(d: XpDependencyView): string {
  const p = d.provider.projectName
  const head = d.state === 'met' ? t('xp.dep.chipMet', { project: p }) : d.state === 'blocked' ? t('xp.dep.chipBlocked', { project: p }) : t('xp.dep.chip', { project: p })
  return `${head} · ${requestLabel(d.request.number)}${d.state === 'waiting' ? ` · ${t(`chip.myRequest.${d.request.state}`)}` : ''}`
}
function plan(d: XpDependencyView): string {
  const w = d.providerWork
  if (!w) return t('xp.dep.notStarted')
  return [
    w.stepName ? t('xp.panels.step', { step: localized(w.stepName, locale.value) }) : '',
    w.targetRelease ? t('xp.panels.targetRelease', { version: w.targetRelease.version }) + (w.targetRelease.targetDate ? ` (${date(w.targetRelease.targetDate)})` : '') : '',
    !w.targetRelease && w.targetDate ? t('xp.panels.targetDate', { date: date(w.targetDate) }) : '',
  ].filter(Boolean).join(' · ') || t(`chip.workItem.${w.state}`)
}

const busy = ref(false)
const error = ref('')
const action = ref<'met' | 'drop' | null>(null)
const reason = ref('')
const withdraw = ref(false)
// B decided the request in the meantime: the wait was dropped, the request not withdrawn (review L6).
const notWithdrawn = ref(false)
async function post(path: string, body: Record<string, unknown> = {}) {
  if (!current.value) return
  busy.value = true
  error.value = ''
  notWithdrawn.value = false
  try {
    const v = await api<XpDependencyView & { withdrawn?: boolean }>(`/xp-dependencies/${current.value.id}/${path}`, { method: 'POST', body })
    notWithdrawn.value = body.withdraw === true && v.withdrawn === false
    if (own.value) own.value = own.value.map((d) => (d.id === v.id ? v : d))
    action.value = null
    emit('changed')
    await load()
  } catch (e) {
    error.value = t(errorKey(e), errorParams(e, t))
  } finally {
    busy.value = false
  }
}
function startAction(a: 'met' | 'drop') {
  action.value = a
  reason.value = ''
  withdraw.value = false
  error.value = ''
}
const UNDECIDED = ['received', 'considering', 'needs_info', 'deferred', 'parked']

// ส่งคำขอใหม่: a blocked wait sent again, the form filled from it.
const againOpen = ref(false)
const again = computed<XpDraft | null>(() => (current.value ? { toProjectId: current.value.provider.projectId, toProjectName: current.value.provider.projectName, title: current.value.request.title, condition: current.value.condition, versionRange: current.value.versionRange } : null))
async function sentAgain() {
  openId.value = null
  emit('changed')
  await load()
}
</script>

<template>
  <div v-if="shown.length" class="xp-deps" data-testid="xp-deps">
    <button
      v-for="d in shown"
      :key="d.id"
      type="button"
      class="xp-dep-chip"
      :class="`xp-dep-chip--${d.state}`"
      data-testid="xp-dep-chip"
      @click="openId = d.id; error = ''; notWithdrawn = false"
    >
      <StatusChip kind="xpDependency" :value="d.state" :label="chipLabel(d)" size="x-small" />
      <span v-if="d.late" class="xp-dep-chip__late text-caption">{{ t('xp.dep.chipLate') }}</span>
    </button>

    <AppDialog :model-value="!!current" :title="current ? t('xp.dep.title', { project: current.provider.projectName }) : ''" :busy="busy" scrollable data-testid="xp-dep-panel" @update:model-value="v => { if (!v) openId = null }">
      <div v-if="current" class="xp-dep">
        <v-alert v-if="error && !action" type="error" variant="tonal" density="compact">{{ error }}</v-alert>
        <div class="xp-dep__head">
          <StatusChip kind="xpDependency" :value="current.state" />
          <span v-if="current.late" class="text-caption text-error">{{ t('xp.dep.chipLate') }}</span>
        </div>
        <div v-if="current.state === 'met'" class="xp-dep__delivered" data-testid="xp-dep-delivered">
          <div class="font-weight-medium">{{ current.delivered?.version ? t('xp.dep.deliveredIn', { v: current.delivered.version }) : t('xp.dep.delivered') }}</div>
          <div v-if="current.metReason && current.metByName" class="text-body-2">{{ t('xp.dep.metBy', { name: current.metByName, reason: current.metReason }) }}</div>
          <div v-if="current.delivered?.notes" class="text-body-2 xp-dep__notes"><MarkdownView :source="current.delivered.notes" /></div>
        </div>
        <div v-if="current.state === 'blocked'" class="xp-dep__blocked text-body-2" data-testid="xp-dep-blocked">
          <div v-if="current.request.availableIn" class="font-weight-medium">{{ t('xp.dep.availableIn', { v: current.request.availableIn }) }}</div>
          <div v-if="current.request.reason || current.blockedReason">{{ t('xp.dep.blockedReason', { r: current.request.reason ?? current.blockedReason }) }}</div>
        </div>
        <dl class="xp-dep__facts text-body-2">
          <dt>{{ t('xp.dep.waits') }}</dt><dd>{{ current.waiting.phaseTitle ?? t('xp.dep.whole') }}</dd>
          <dt>{{ t('xp.dep.request') }}</dt>
          <dd>
            <span class="tabular-nums">{{ requestLabel(current.request.number) }}</span> {{ current.request.title }}
            <div><StatusChip kind="myRequest" :value="current.request.state" size="x-small" /></div>
            <div v-if="current.request.deferUntil" class="text-caption">{{ t('xp.dep.deferUntil', { date: date(current.request.deferUntil) }) }}<span v-if="current.request.reason"> · {{ current.request.reason }}</span></div>
          </dd>
          <dt>{{ t('xp.dep.theirWork', { project: current.provider.projectName }) }}</dt><dd>{{ plan(current) }}</dd>
          <dt>{{ t('xp.dep.condition') }}</dt><dd>{{ t(`xp.condition.${current.condition}`) }}<span v-if="current.versionRange"> ({{ current.versionRange }})</span></dd>
          <template v-if="current.neededBy"><dt>{{ t('xp.dep.neededBy') }}</dt><dd :class="{ 'text-error': current.late }">{{ date(current.neededBy) }}</dd></template>
        </dl>
        <div v-if="current.request.question" class="xp-question text-body-2" data-testid="xp-dep-question">
          <div class="text-caption text-medium-emphasis">{{ t('xp.panels.question', { name: current.provider.projectName }) }}</div>
          {{ current.request.question }}
          <div class="mt-1"><v-btn size="small" variant="text" color="primary" :to="`/projects/${current.waiting.projectId}?tab=requests&xp=out`">{{ t('xp.dep.answer') }}</v-btn></div>
        </div>
        <div v-if="current.history.length">
          <div class="text-caption text-medium-emphasis mb-1">{{ t('xp.dep.history') }}</div>
          <ol class="xp-dep__history text-body-2" data-testid="xp-dep-history">
            <li v-for="(h, i) in current.history" :key="i"><span class="text-medium-emphasis tabular-nums">{{ dateTime(h.at) }}</span> · {{ t(`chip.myRequest.${h.state}`) }}</li>
          </ol>
        </div>
        <v-alert v-if="notWithdrawn" type="info" variant="tonal" density="compact" data-testid="xp-dep-not-withdrawn">{{ t('xp.dep.notWithdrawn', { project: current.provider.projectName }) }}</v-alert>
        <v-alert v-if="current.held" type="info" variant="tonal" density="compact" data-testid="xp-dep-held">{{ t('xp.dep.resumeHelp') }}</v-alert>
      </div>
      <template #actions>
        <template v-if="current?.canAct">
          <v-btn v-if="current.held" color="primary" variant="flat" prepend-icon="mdi-play" :loading="busy" data-testid="xp-dep-resume" @click="post('resume')">{{ t('xp.dep.resume') }}</v-btn>
          <v-btn v-if="current.state === 'blocked'" variant="outlined" prepend-icon="mdi-send-outline" :disabled="busy" data-testid="xp-dep-again" @click="againOpen = true">{{ t('xp.dep.sendAgain') }}</v-btn>
          <v-btn v-if="current.state === 'waiting' || current.state === 'blocked'" variant="outlined" prepend-icon="mdi-check" :disabled="busy" data-testid="xp-dep-met" @click="startAction('met')">{{ t('xp.dep.markMet') }}</v-btn>
          <v-btn v-if="current.state === 'waiting' || current.state === 'blocked'" variant="text" color="error" :disabled="busy" data-testid="xp-dep-drop" @click="startAction('drop')">{{ t('xp.dep.drop') }}</v-btn>
        </template>
        <v-btn variant="text" @click="openId = null">{{ t('common.close') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog :model-value="!!action" :title="action === 'met' ? t('xp.dep.markMetTitle') : t('xp.dep.dropTitle')" :busy="busy" :dirty="!!reason" size="confirm" data-testid="xp-dep-action" @update:model-value="v => { if (!v) action = null }">
      <div class="d-flex flex-column ga-3">
        <v-alert v-if="error" type="error" variant="tonal" density="compact">{{ error }}</v-alert>
        <p class="text-body-2 text-medium-emphasis mb-0">{{ action === 'met' ? t('xp.dep.markMetHelp') : t('xp.dep.dropHelp') }}</p>
        <v-textarea v-model="reason" :label="t('xp.dep.reason')" rows="2" auto-grow autofocus maxlength="2000" data-testid="xp-dep-reason" />
        <v-checkbox
          v-if="action === 'drop' && current && UNDECIDED.includes(current.request.state)"
          v-model="withdraw"
          density="compact"
          hide-details
          color="primary"
          :label="t('xp.dep.dropWithdraw', { project: current.provider.projectName })"
          data-testid="xp-dep-withdraw"
        />
      </div>
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="action = null">{{ t('common.cancel') }}</v-btn>
        <v-btn
          :color="action === 'drop' ? 'error' : 'primary'"
          variant="flat"
          :loading="busy"
          :disabled="action === 'met' && !reason.trim()"
          data-testid="xp-dep-action-submit"
          @click="action === 'met' ? post('met', { reason: reason.trim() }) : post('drop', { reason: reason.trim(), withdraw })"
        >{{ action === 'met' ? t('xp.dep.markMet') : t('xp.dep.drop') }}</v-btn>
      </template>
    </AppDialog>
    <XpRequestDialog
      v-if="current"
      v-model="againOpen"
      :from-project-id="current.waiting.projectId"
      :blocks="{ workItemId: current.waiting.workItemId, phaseId: current.waiting.phaseId, title: current.waiting.title, phaseTitle: current.waiting.phaseTitle }"
      :draft="again"
      @sent="sentAgain"
    />
  </div>
</template>

<style scoped>
.xp-deps { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
.xp-dep-chip { display: inline-flex; align-items: center; gap: 6px; background: none; border: 0; padding: 0; cursor: pointer; font: inherit; color: inherit; }
.xp-dep-chip__late { color: rgb(var(--v-theme-error)); }
.xp-dep { display: flex; flex-direction: column; gap: 12px; }
.xp-dep__head { display: flex; align-items: center; gap: 8px; }
.xp-dep__delivered { background: rgb(var(--v-theme-success-soft)); border-radius: 6px; padding: 8px 12px; }
.xp-dep__notes { max-height: 200px; overflow: auto; }
.xp-dep__blocked { border-left: 3px solid rgb(var(--v-theme-error)); padding-left: 8px; }
.xp-dep__facts { display: grid; grid-template-columns: 140px minmax(0, 1fr); gap: 4px 8px; margin: 0; }
.xp-dep__facts dt { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.xp-dep__facts dd { margin: 0; overflow-wrap: anywhere; }
.xp-dep__history { margin: 0; padding-left: 18px; }
.xp-question { background: rgb(var(--v-theme-warning-soft)); border-radius: 6px; padding: 6px 10px; white-space: pre-wrap; }
</style>
