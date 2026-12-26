<script setup lang="ts">
import type { AgentKind, Attachment, HandoffIssued, OutsideLinkView, OutsideView, TaskViewData, WaitingDraft } from '@yoda/shared'
import { waitingDraftOf } from '~/utils/waitingDraft'

/**
 * Work outside Yoda (docs/design/code-agent-handoff.md §6, §14): mark a step as done outside, show what it must
 * deliver, and for a code step open it in the developer's own code agent with a one-time code. The code is shown
 * once; the token it becomes never reaches the portal. 1.128.1: beside it, sending the task to a runner (any round).
 */
const props = defineProps<{ taskId: string; seed?: TaskViewData | null; /** Saves what is being typed; false when it could not. */ flush?: () => Promise<boolean> }>()
const emit = defineEmits<{ changed: []; pasted: []; files: [Attachment[]] }>()
const { t, te, locale } = useI18n()
const api = useApi()

const view = ref<OutsideView | null>(null)
const busy = ref('')
const error = ref('')
const reason = ref('')
const agent = ref<AgentKind>('claude-code')
const issued = ref<HandoffIssued | null>(null)
const copied = ref(false)

const AGENTS: AgentKind[] = ['claude-code', 'codex', 'opencode', 'cursor', 'orca', 'other']
const th = computed(() => locale.value === 'th')
const isCode = computed(() => view.value?.expected.kind === 'code')
const live = computed(() => !!view.value?.handoff && ['issued', 'open'].includes(view.value.handoff.state))
const offer = computed(() => view.value?.runner ?? null)
/** An AI step a person holds: the card is the choice of who does this round. */
const choice = computed(() => !!offer.value && offer.value.kind !== 'review')
const show = computed(() => !!view.value && (!!offer.value || !!view.value.mark || view.value.canMark || !!view.value.handoff || ['no_ai', 'sensitive', 'needs_pm'].includes(view.value.blocked ?? '')))

function fail(e: unknown, first = 'outside.reason') {
  const r = (e as { data?: { reason?: string } })?.data?.reason
  const key = [first, 'outside.reason', 'outside.runner.block'].map((k) => `${k}.${r}`).find((k) => r && te(k))
  error.value = key ? t(key) : t(errorKey(e))
}

async function load() {
  stopPoll()
  try {
    view.value = await api<OutsideView>(`/tasks/${props.taskId}/outside`)
    syncPoll()
  } catch (e) {
    fail(e)
  }
}

async function act(name: string, run: () => Promise<unknown>, changed = true) {
  busy.value = name
  error.value = ''
  try {
    await run()
    await load()
    if (changed) emit('changed')
  } catch (e) {
    fail(e)
  } finally {
    busy.value = ''
  }
}

const mark = () =>
  act('mark', () =>
    api(`/tasks/${props.taskId}/outside`, {
      method: 'PUT',
      body: { mode: isCode.value ? 'code_agent' : 'outside', ...(reason.value.trim() ? { reason: reason.value.trim() } : {}) },
    }),
  )
const take = () => act('take', () => api(`/tasks/${props.taskId}/outside`, { method: 'PUT', body: { mode: view.value!.mark!.mode, take: true } }))
const clear = () =>
  act('clear', async () => {
    issued.value = null
    await api(`/tasks/${props.taskId}/outside`, { method: 'DELETE' })
  })
const waiting = ref<WaitingDraft | null>(null)
/** `drop`: the person's own unsent files they agreed to lose. What is being typed is saved first, so nothing goes unseen. */
async function toRunner(drop?: string[]) {
  busy.value = 'runner'
  error.value = ''
  try {
    if (offer.value?.kind !== 'review' && props.flush && !(await props.flush())) {
      error.value = t('outside.runner.notSaved')
      return
    }
    await api(`/tasks/${props.taskId}/to-runner`, { method: 'POST', body: drop ? { drop } : {} })
    waiting.value = null
    issued.value = null
    await load()
    emit('changed')
  } catch (e) {
    waiting.value = waitingDraftOf(e)
    if (!waiting.value) fail(e, 'outside.runner.block')
  } finally {
    busy.value = ''
  }
}
const issue = () =>
  act(
    'issue',
    async () => {
      copied.value = false
      issued.value = await api<HandoffIssued>(`/tasks/${props.taskId}/handoffs`, { method: 'POST', body: { agentKind: agent.value } })
    },
    false,
  )
const revoke = () =>
  act('revoke', async () => {
    issued.value = null
    await api(`/handoffs/${view.value!.handoff!.id}/revoke`, { method: 'POST' })
  })

async function copy() {
  try {
    await navigator.clipboard.writeText(issued.value!.command)
    copied.value = true
  } catch {
    // the command stays visible to copy by hand
  }
}

const time = (iso: string | null) => (iso ? new Date(iso).toLocaleString(th.value ? 'th-TH' : 'en-GB', { dateStyle: 'medium', timeStyle: 'short' }) : '')

async function onPasted() {
  await load()
  emit('pasted')
}

/**
 * While a hand-back link is active, check the task every 15 s so files appear in the person's draft and a result shows
 * in the panel, where they choose whether to use it (their own typing is never replaced by itself). It goes on after a result: the AI may still add files or post again, and the
 * person must see everything their submit will send. Nothing here submits the task (D16).
 */
let poll: ReturnType<typeof setInterval> | null = null
function stopPoll() {
  if (poll) clearInterval(poll)
  poll = null
}
function syncPoll() {
  stopPoll()
  const l = view.value?.link
  if (!l || l.state !== 'active' || !view.value?.canLink) return
  poll = setInterval(() => void pollLink(), 15000)
}
let filesTouched = 0
async function pollLink() {
  const touched = filesTouched
  try {
    const next = await api<OutsideView>(`/tasks/${props.taskId}/outside`)
    // A file added or removed here meanwhile: this answer is older than the list on screen.
    if (next.taskId !== props.taskId || touched !== filesTouched) return
    view.value = next
    emit('files', next.draftFiles)
    syncPoll()
  } catch {
    // Keep the current view; the next tick tries again.
  }
}
function onLinkChanged(link: OutsideLinkView | null) {
  if (view.value) view.value.link = link
  syncPoll()
}
function onFiles(files: Attachment[]) {
  filesTouched++
  if (view.value) view.value.draftFiles = files
  emit('files', files)
}

defineExpose({ refresh: pollLink })
onMounted(load)
onBeforeUnmount(stopPoll)
watch(() => props.taskId, () => {
  waiting.value = null
  void load()
})
</script>

<template>
  <v-card v-if="show && view" class="mb-4" data-testid="outside-work">
    <div class="card-head">
      <h2 class="text-subtitle-1">
        <template v-if="offer">{{ t(choice ? 'outside.runner.choose' : 'outside.runner.chooseReview') }}</template>
        <template v-else>
          <v-icon :icon="isCode ? 'mdi-console' : 'mdi-open-in-new'" size="18" class="me-1" aria-hidden="true" />
          {{ isCode ? t('outside.titleCode') : t('outside.title') }}
        </template>
      </h2>
    </div>
    <div class="card-body">
      <v-alert v-if="error" type="error" density="compact" class="mb-3" closable data-testid="outside-error" @click:close="error = ''">{{ error }}</v-alert>

      <template v-if="offer">
        <p v-if="choice && offer.last" class="text-body-2 text-medium-emphasis mb-3" data-testid="runner-offer-last">{{ t(`outside.runner.last.${offer.last}`, { n: offer.round, before: offer.round - 1 }) }}</p>
        <TaskRunnerOffer :offer="offer" :task-id="taskId" :live="live" :busy="busy === 'runner'" :waiting="waiting" @send="toRunner" />
        <v-divider class="my-4" />
        <h3 class="text-subtitle-2 mb-1">
          <v-icon :icon="isCode ? 'mdi-console' : 'mdi-open-in-new'" size="18" class="me-1" aria-hidden="true" />{{ isCode ? t('outside.titleCode') : t('outside.title') }}
        </h3>
      </template>

      <!-- Not marked: why this step can go outside, and the button. -->
      <template v-if="!view.mark">
        <p class="text-body-2 mb-2">{{ isCode ? t('outside.offerCode') : t('outside.offer') }}</p>
        <p v-if="view.blocked" class="text-body-2 text-medium-emphasis" data-testid="outside-blocked">{{ te(`outside.reason.${view.blocked}`) ? t(`outside.reason.${view.blocked}`) : view.blocked }}</p>
        <div v-else-if="view.canMark" class="d-flex flex-wrap align-center ga-2">
          <v-text-field v-model="reason" :label="t('outside.reasonLabel')" hide-details class="outside-reason" maxlength="500" data-testid="outside-reason" />
          <v-btn color="primary" variant="tonal" :loading="busy === 'mark'" data-testid="outside-mark" @click="mark">{{ isCode ? t('outside.markCode') : t('outside.mark') }}</v-btn>
        </div>
      </template>

      <!-- Marked. -->
      <template v-else>
        <p class="text-body-2 mb-2" data-testid="outside-marked">
          {{ t(view.mark.mode === 'code_agent' ? 'outside.markedCode' : 'outside.marked', { by: view.mark.byName ?? '—', who: view.mark.assigneeName ?? t('outside.nobody') }) }}
          <span v-if="view.mark.reason" class="text-medium-emphasis">— {{ view.mark.reason }}</span>
        </p>
        <p v-if="view.blocked === 'needs_pm'" class="text-body-2 text-medium-emphasis mb-2" data-testid="outside-needs-pm">{{ t('outside.reason.needs_pm') }}</p>
        <p v-if="view.canTake" class="text-body-2 text-medium-emphasis mb-2" data-testid="outside-take-hint">{{ t('outside.takeHint') }}</p>
        <div class="d-flex flex-wrap ga-2 mb-3">
          <v-btn v-if="view.canTake" color="primary" size="small" :loading="busy === 'take'" data-testid="outside-take" @click="take">{{ t('outside.take') }}</v-btn>
          <v-btn v-if="view.canMark && !choice" size="small" variant="text" :loading="busy === 'clear'" data-testid="outside-clear" @click="clear">{{ t('outside.clear') }}</v-btn>
        </div>
      </template>

      <!-- What the step must deliver (D14). -->
      <div v-if="view.mark && view.expected.checks.length" class="mb-3" data-testid="outside-expected">
        <h3 class="text-subtitle-2 mb-1">{{ t('outside.expected') }}</h3>
        <ul class="outside-list text-body-2">
          <li v-for="(c, i) in view.expected.checks" :key="i">{{ th ? c.th : c.en }}</li>
        </ul>
      </div>

      <!-- Any other task (§14): the brief, วางผลงาน, draft files and a temporary hand-back link. -->
      <TaskOutsideResult
        v-if="view.canBrief || view.canPaste || view.canRevokeLink"
        :task-id="taskId"
        :can-brief="view.canBrief"
        :can-paste="view.canPaste"
        :seed="seed"
        :expected="view.expected"
        :draft-files="view.draftFiles ?? []"
        :link="view.link ?? null"
        :can-link="!!view.canLink"
        :no-ai="!!view.noAi"
        :can-revoke-link="!!view.canRevokeLink"
        :proposal="view.proposal ?? null"
        :can-restore="!!view.canRestore"
        :flush="flush"
        @refresh="load"
        @pasted="onPasted"
        @files="onFiles"
        @link-changed="onLinkChanged"
      />

      <!-- Open in the code agent: one-time code and command. -->
      <div v-if="view.canIssue" class="mb-3">
        <div class="d-flex flex-wrap align-center ga-2">
          <v-select v-model="agent" :items="AGENTS.map(a => ({ value: a, title: t(`outside.agent.${a}`) }))" :label="t('outside.agentLabel')" hide-details class="outside-agent" data-testid="outside-agent" />
          <v-btn color="primary" :loading="busy === 'issue'" prepend-icon="mdi-console" data-testid="outside-issue" @click="issue">{{ live ? t('outside.issueAgain') : t('outside.issue') }}</v-btn>
        </div>
        <div v-if="issued" class="outside-issued mt-3" data-testid="outside-issued">
          <p class="text-body-2 mb-1">{{ t('outside.runThis', { time: time(issued.codeExpiresAt) }) }}</p>
          <div class="d-flex flex-wrap align-center ga-2">
            <code class="outside-command" data-testid="outside-command">{{ issued.command }}</code>
            <v-btn size="small" :variant="copied ? 'tonal' : 'outlined'" :color="copied ? 'success' : undefined" :prepend-icon="copied ? 'mdi-check' : 'mdi-content-copy'" data-testid="outside-copy" @click="copy">{{ copied ? t('outside.copied') : t('outside.copy') }}</v-btn>
          </div>
          <p class="text-caption text-medium-emphasis mt-1">{{ t('outside.codeOnce', { code: issued.code }) }}</p>
        </div>
      </div>

      <!-- The latest handoff. -->
      <div v-if="view.handoff" class="d-flex flex-wrap align-center ga-2 text-body-2" data-testid="outside-handoff" :data-state="view.handoff.state">
        <v-chip size="small" variant="tonal" :color="live ? 'primary' : undefined">{{ t(`outside.state.${view.handoff.state}`) }}</v-chip>
        <span>{{ view.handoff.personName }}<template v-if="view.handoff.agentKind"> · {{ t(`outside.agent.${view.handoff.agentKind}`) }}</template></span>
        <span v-if="view.handoff.lastSeenAt" class="text-medium-emphasis">{{ t('outside.lastSeen', { time: time(view.handoff.lastSeenAt) }) }}</span>
        <span v-if="live && view.handoff.absoluteExpiresAt" class="text-medium-emphasis">{{ t('outside.until', { time: time(view.handoff.absoluteExpiresAt) }) }}</span>
        <v-btn v-if="live && (view.canMark || view.canIssue)" size="small" variant="text" color="error" :loading="busy === 'revoke'" data-testid="outside-revoke" @click="revoke">{{ t('outside.revoke') }}</v-btn>
      </div>
    </div>
  </v-card>
</template>

<style scoped>
.outside-reason { flex: 1 1 260px; min-width: 0; }
.outside-agent { flex: 0 1 220px; }
.outside-list { padding-inline-start: 20px; }
.outside-command {
  flex: 1 1 320px;
  min-width: 0;
  padding: 6px 10px;
  border-radius: 6px;
  background: rgba(var(--v-theme-on-surface), 0.06);
  font-family: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.8125rem;
  overflow-wrap: anywhere;
}
</style>
