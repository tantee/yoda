<script setup lang="ts">
import type { ToolApprovalAnswer, ToolApprovalList, ToolApprovalView } from '@yoda/shared'

/**
 * 1.80.0 (docs/design/runner-supervised-approvals.md): what a code run's agent asked to run that the runner's policy did
 * not decide, and who decided it (a standing approval, Yoda's AI, a person, or nobody in time). A PM or lead, an admin
 * or the run's owner answers a pending one while the agent waits: approve once, always for this project, or refuse.
 * A PM or admin takes a standing approval back. Nothing shows for a task without approvals.
 *
 * 1.82.0: never a dead end. One nobody answered in time can still be answered (a late answer counts when the agent asks
 * for the call again). When the agent stopped its round for one (`parked`), it comes first, with what the agent said
 * and three ways on: approve and go on, refuse and go on another way, or end the round.
 */
const props = defineProps<{ taskId: string }>()
const { t, locale } = useI18n()
const api = useApi()

const list = ref<ToolApprovalList | null>(null)
const notes = reactive<Record<string, string>>({})
const busy = ref<string | null>(null)
const error = ref('')
const showAll = ref(false)
let timer: ReturnType<typeof setInterval> | null = null

async function load() {
  try {
    list.value = await api<ToolApprovalList>(`/tasks/${props.taskId}/tool-approvals`)
  } catch {
    // An extra panel: the page works without it.
  }
}

const pending = computed(() => list.value?.approvals.filter((a) => a.status === 'pending' || a.parked) ?? [])
const decided = computed(() => list.value?.approvals.filter((a) => a.status !== 'pending' && !a.parked) ?? [])
/** 1.82.0: a late answer is opened per row ("Answer now"), so the list stays short. */
const answering = reactive<Record<string, boolean>>({})
// 1.84.0: an approval's texts core translated, or the texts as the agent and Yoda's AI wrote them.
const originals = reactive<Record<string, boolean>>({})
type ApprovalText = 'purpose' | 'aiReason' | 'note' | 'awaitWhy'
const txt = (a: ToolApprovalView, f: ApprovalText) => (originals[a.id] ? (a.original?.[f] ?? a[f]) : a[f])
const shownDecided = computed(() => (showAll.value ? decided.value : decided.value.slice(0, 5)))
const statusColor = (a: ToolApprovalView) => ({ pending: 'warning', approved: 'success', denied: 'error', expired: undefined })[a.status]
const riskColor = (r: ToolApprovalView['aiRisk']) => (r === 'low' ? 'success' : r === 'medium' ? 'warning' : 'error')
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleTimeString(locale.value === 'th' ? 'th-TH' : 'en-GB', { hour: '2-digit', minute: '2-digit' }) : '')

const emit = defineEmits<{ answered: [] }>()

async function decide(a: ToolApprovalView, answer: ToolApprovalAnswer) {
  error.value = ''
  busy.value = a.id
  try {
    await api(`/tool-approvals/${a.id}/decide`, { method: 'POST', body: { answer, ...(notes[a.id]?.trim() ? { note: notes[a.id]!.trim() } : {}) } })
    answering[a.id] = false
    // A round that stopped for it goes on (or ends): the page's task state changes too.
    if (a.parked) emit('answered')
    await load()
  } catch (e) {
    error.value = t(errorKey(e))
    await load()
  } finally {
    busy.value = null
  }
}

async function revoke(id: string) {
  error.value = ''
  busy.value = id
  try {
    await api(`/command-allowances/${id}/revoke`, { method: 'POST' })
    await load()
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    busy.value = null
  }
}

// While something waits for an answer, look again now and then (the live event is the fast path).
watch(
  () => pending.value.length,
  (n) => {
    if (n && !timer) timer = setInterval(load, 15_000)
    if (!n && timer) {
      clearInterval(timer)
      timer = null
    }
  },
)
onMounted(load)
onBeforeUnmount(() => timer && clearInterval(timer))
watch(() => props.taskId, load)
useLiveEvents((e) => {
  if (e.taskId === props.taskId && (e.type === 'code.tool_approval_requested' || e.type === 'code.tool_approval_decided' || e.type === 'project.command_allowed')) void load()
}, load)
</script>

<template>
  <section v-if="list && (list.approvals.length || list.allowances.length)" class="approvals" :class="{ 'approvals--waiting': pending.length }" data-testid="tool-approvals">
    <div class="approvals__head">
      <v-icon icon="mdi-shield-check-outline" size="16" color="ai" aria-hidden="true" />
      <span class="font-weight-medium">{{ t('toolApprovals.title') }}</span>
      <v-chip v-if="pending.length" size="x-small" variant="tonal" color="warning" data-testid="tool-approvals-pending">{{ t('toolApprovals.waiting', { n: pending.length }) }}</v-chip>
    </div>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mt-2">{{ error }}</v-alert>

    <div v-for="a in pending" :key="a.id" class="approvals__item approvals__item--pending mt-2" :data-testid="a.parked ? 'tool-approval-parked' : 'tool-approval-pending'">
      <p v-if="a.parked" class="mb-1 font-weight-medium" data-testid="tool-approval-parked-title">
        <v-icon icon="mdi-pause-circle-outline" size="16" color="warning" aria-hidden="true" /> {{ t('toolApprovals.parkedTitle') }}
      </p>
      <code class="approvals__cmd">{{ a.normalized }}</code>
      <p v-if="a.parked && a.awaitWhy" class="mb-0">{{ t('toolApprovals.parkedWhy', { why: txt(a, 'awaitWhy') }) }}</p>
      <p v-if="a.purpose" class="mb-0">{{ t('toolApprovals.purpose') }}: {{ txt(a, 'purpose') }}</p>
      <p class="mb-0 text-medium-emphasis">
        {{ t('toolApprovals.why') }}: {{ a.why }}<span v-if="a.repoPath"> · {{ a.repoPath }}</span>
      </p>
      <p v-if="a.aiReason" class="mb-0">
        <v-chip v-if="a.aiRisk" size="x-small" variant="tonal" :color="riskColor(a.aiRisk)" class="mr-1">{{ t(`toolApprovals.risk.${a.aiRisk}`) }}</v-chip>{{ txt(a, 'aiReason') }}
      </p>
      <p v-if="a.original" class="mb-0 text-caption text-medium-emphasis" data-testid="tool-approval-original">
        {{ t('common.original.translated') }} ·
        <a href="#" @click.prevent="originals[a.id] = !originals[a.id]">{{ t(originals[a.id] ? 'common.original.hide' : 'common.original.show') }}</a>
      </p>
      <p v-if="a.parked" class="mb-0 text-caption text-medium-emphasis">{{ t('toolApprovals.parkedHelp') }}</p>
      <p v-else-if="a.waitUntil" class="mb-0 text-caption text-medium-emphasis">{{ t('toolApprovals.until', { time: when(a.waitUntil) }) }}</p>
      <template v-if="list.canDecide && a.parked">
        <v-text-field v-model="notes[a.id]" density="compact" hide-details variant="outlined" class="mt-2" :label="t('toolApprovals.note')" maxlength="500" />
        <div class="d-flex flex-wrap ga-2 mt-2">
          <v-btn size="small" color="success" variant="flat" :loading="busy === a.id" data-testid="tool-approval-resume" @click="decide(a, 'once')">{{ t('toolApprovals.approveResume') }}</v-btn>
          <v-btn v-if="a.alwaysAllowed" size="small" color="success" variant="outlined" :disabled="busy === a.id" data-testid="tool-approval-always" @click="decide(a, 'always')">{{ t('toolApprovals.alwaysResume') }}</v-btn>
          <v-btn size="small" color="warning" variant="outlined" :disabled="busy === a.id" data-testid="tool-approval-deny" @click="decide(a, 'deny')">{{ t('toolApprovals.denyResume') }}</v-btn>
          <v-btn size="small" color="error" variant="text" :disabled="busy === a.id" data-testid="tool-approval-end" @click="decide(a, 'end')">{{ t('toolApprovals.endRound') }}</v-btn>
        </div>
      </template>
      <template v-else-if="list.canDecide">
        <v-text-field v-model="notes[a.id]" density="compact" hide-details variant="outlined" class="mt-2" :label="t('toolApprovals.note')" maxlength="500" />
        <div class="d-flex flex-wrap ga-2 mt-2">
          <v-btn size="small" color="success" variant="flat" :loading="busy === a.id" data-testid="tool-approval-once" @click="decide(a, 'once')">{{ t('toolApprovals.once') }}</v-btn>
          <v-btn v-if="a.alwaysAllowed" size="small" color="success" variant="outlined" :disabled="busy === a.id" data-testid="tool-approval-always" @click="decide(a, 'always')">{{ t('toolApprovals.always') }}</v-btn>
          <v-btn size="small" color="error" variant="outlined" :disabled="busy === a.id" data-testid="tool-approval-deny" @click="decide(a, 'deny')">{{ t('toolApprovals.deny') }}</v-btn>
        </div>
      </template>
      <p v-else class="mb-0 mt-1 text-caption text-medium-emphasis">{{ t('toolApprovals.whoDecides') }}</p>
    </div>

    <ul v-if="decided.length" class="approvals__list mt-2" data-testid="tool-approvals-decided">
      <li v-for="a in shownDecided" :key="a.id">
        <v-chip size="x-small" variant="tonal" :color="statusColor(a)">{{ t(`toolApprovals.status.${a.status}`) }}</v-chip>
        <code class="approvals__cmd approvals__cmd--inline">{{ a.normalized }}</code>
        <span class="text-medium-emphasis">
          {{ a.decidedBy ? t(`toolApprovals.by.${a.decidedBy}`, { name: a.deciderName ?? '' }) : '' }}<template v-if="a.scope === 'always'"> · {{ t('toolApprovals.forGood') }}</template><template v-if="a.lateAt"> · {{ t('toolApprovals.lateAnswered') }}<template v-if="a.lateUsed"> · {{ t('toolApprovals.lateUsed') }}</template></template><template v-if="a.note"> · {{ txt(a, 'note') }}</template><template v-if="a.original"> · <a href="#" @click.prevent="originals[a.id] = !originals[a.id]">{{ t(originals[a.id] ? 'common.original.hide' : 'common.original.show') }}</a></template>
        </span>
        <v-btn v-if="a.answerable && list.canDecide && !answering[a.id]" size="x-small" variant="text" color="primary" data-testid="tool-approval-answer-late" @click="answering[a.id] = true">{{ t('toolApprovals.answerLate') }}</v-btn>
        <div v-if="a.answerable && list.canDecide && answering[a.id]" class="approvals__item mt-1" data-testid="tool-approval-late">
          <p class="mb-0 text-caption text-medium-emphasis">{{ t('toolApprovals.late') }}</p>
          <v-text-field v-model="notes[a.id]" density="compact" hide-details variant="outlined" class="mt-1" :label="t('toolApprovals.note')" maxlength="500" />
          <div class="d-flex flex-wrap ga-2 mt-1">
            <v-btn size="small" color="success" variant="flat" :loading="busy === a.id" data-testid="tool-approval-late-once" @click="decide(a, 'once')">{{ t('toolApprovals.once') }}</v-btn>
            <v-btn v-if="a.alwaysAllowed" size="small" color="success" variant="outlined" :disabled="busy === a.id" @click="decide(a, 'always')">{{ t('toolApprovals.always') }}</v-btn>
            <v-btn size="small" color="error" variant="outlined" :disabled="busy === a.id" data-testid="tool-approval-late-deny" @click="decide(a, 'deny')">{{ t('toolApprovals.deny') }}</v-btn>
          </div>
        </div>
      </li>
    </ul>
    <v-btn v-if="decided.length > 5" size="x-small" variant="text" class="mt-1" @click="showAll = !showAll">{{ showAll ? t('toolApprovals.fewer') : t('toolApprovals.more', { n: decided.length - 5 }) }}</v-btn>

    <div v-if="list.allowances.length" class="mt-2" data-testid="tool-approvals-allowances">
      <h4 class="approvals__label">{{ t('toolApprovals.allowances') }}</h4>
      <ul class="approvals__list">
        <li v-for="al in list.allowances" :key="al.id">
          <code class="approvals__cmd approvals__cmd--inline">{{ al.command }}</code>
          <span class="text-medium-emphasis">{{ al.repoPath ?? t('toolApprovals.anyRepo') }}<template v-if="al.createdByName"> · {{ al.createdByName }}</template></span>
          <v-btn v-if="list.canRevoke" size="x-small" variant="text" color="error" :loading="busy === al.id" data-testid="tool-allowance-revoke" @click="revoke(al.id)">{{ t('toolApprovals.revoke') }}</v-btn>
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
.approvals { border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; padding: 8px 10px; font-size: .8125rem; }
.approvals--waiting { border-color: rgba(var(--v-theme-warning), .6); }
.approvals__head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.approvals__item { display: flex; flex-direction: column; gap: 2px; padding: 6px 8px; border-radius: 6px; background: rgba(var(--v-theme-warning), .06); }
.approvals__cmd { display: block; white-space: pre-wrap; word-break: break-all; font-size: .75rem; }
.approvals__cmd--inline { display: inline; margin: 0 4px; }
.approvals__list { margin: 0; padding-left: 0; list-style: none; display: flex; flex-direction: column; gap: 4px; }
.approvals__label { font-size: .6875rem; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; margin: 0 0 2px; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
</style>
