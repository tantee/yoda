<script setup lang="ts">
import { isImageArtifact, type AgentArtifact, type AgentTask } from '@yoda/shared'
import { localized } from '~/utils/localized'
import { agentErrorText, agentReasonText, artifactPreview, partialCodeKey, fileSize, isLiveAgentTask, listedArtifacts } from '~/utils/agentTasks'
import { canOfferApply } from '~/utils/agentApply'
import { waitAdvice } from '~/utils/runnerQueue'

/**
 * One agent task: state, who asked, the goal, the latest progress while it runs, and the result as a draft
 * (summary, full report, evidence, proposed patch) with keep / discard. Every action is the parent's. Files it
 * handed back (phase 4) are listed with a preview (drafts until kept; a PDF render sits under its original), and the
 * decisions minutes found, which keeping turns into proposals on their discussions.
 */
const props = defineProps<{
  task: AgentTask
  presetTitle?: { th: string; en: string } | null
  canDecide: boolean
  busy?: boolean
  taskTitle?: string | null
  /** No runner that can take it is online: offer the built-in AI (D13). */
  noRunner?: boolean
  /** The viewer is a DEV or PM of the project: may approve a write task waiting for approval (phase 5). */
  canGrantWrite?: boolean
  /** On the work item's page: offer "ใช้ผลนี้กับงาน" (1.50.0); the server decides who may apply what. */
  canApply?: boolean
}>()
const emit = defineEmits<{ cancel: []; accept: []; discard: []; confirm: []; edit: []; decline: []; gateway: []; changed: []; approveWrite: []; declineWrite: []; apply: []; cancelApply: [] }>()

const { t, te, locale } = useI18n()
/** A runner's partial reason is a code worded here (1.62); an agent's own reason shows as it wrote it. */
const partialReason = (p: string) => {
  const key = partialCodeKey(p)
  return key ? t(key) : p
}
const api = useApi()
const { relative, dateTime, time } = useDateFormat()
const showReport = ref(false)
const showGoal = ref(false)
const copied = ref(false)
const sessionOpen = ref(false)
const shareOpen = ref(false)
const withdrawing = ref<string | null>(null)
const shareError = ref('')
/** D9: a kept result on a request may be shared with its requester by those who may decide it. */
const canShare = computed(() => props.canDecide && props.task.state === 'accepted' && props.task.toRequest)
const fileTitle = (attachmentId: string | null) => props.task.artifacts.find(a => a.id === attachmentId)?.title ?? ''
async function withdraw(shareId: string) {
  withdrawing.value = shareId
  shareError.value = ''
  try {
    await api(`/request-shares/${shareId}`, { method: 'DELETE' })
    emit('changed')
  } catch (e) {
    shareError.value = agentErrorText(e, t, te)
  } finally {
    withdrawing.value = null
  }
}
const previewing = ref<AgentArtifact | null>(null)
const showPreview = ref(false)
/** The files to list: originals, each with its PDF preview (a preview is not listed on its own). */
const files = computed(() => listedArtifacts(props.task.artifacts ?? []).filter(a => !(mockup.value && isImageArtifact(a.format))))
/** A UI mockup (1.52): its screenshots show as a gallery with comments; the other files are listed as usual. */
const mockup = computed(() => props.task.presetKey === 'ui-mockup')
const previewOf = (a: AgentArtifact | null) => artifactPreview(props.task.artifacts ?? [], a)
const FILE_ICONS: Record<string, string> = { md: 'mdi-language-markdown-outline', html: 'mdi-presentation', svg: 'mdi-vector-square', mermaid: 'mdi-sitemap-outline', csv: 'mdi-table', pdf: 'mdi-file-pdf-box', docx: 'mdi-file-word-outline', pptx: 'mdi-file-powerpoint-outline', xlsx: 'mdi-file-excel-outline', png: 'mdi-image-outline', zip: 'mdi-folder-zip-outline', webm: 'mdi-movie-open-outline' }
function open(a: AgentArtifact) {
  previewing.value = a
  showPreview.value = true
}

const title = computed(() => {
  const own = props.task.presetTitle ?? props.presetTitle
  if (own) return localized(own, locale.value)
  return te(`agentTasks.presets.${props.task.presetKey}`) ? t(`agentTasks.presets.${props.task.presetKey}`) : props.task.presetKey
})
/** Who started it, in words: a person, the assistant for a person, a workflow step, the schedule. */
const startedBy = computed(() => {
  const x = props.task
  if (x.origin === 'workflow') return t('agentTasks.card.workflow')
  if (x.origin === 'coordinator') return t('agentTasks.card.coordinator')
  if (x.origin === 'step') return t('agentTasks.card.step')
  if (x.origin === 'schedule' || !x.createdById) return t('agentTasks.card.schedule')
  return x.origin === 'secretary' ? t('agentTasks.card.secretaryFor', { name: x.createdByName }) : x.createdByName
})
/** D13: a runner task still waiting, with no runner online, may run on the built-in AI instead (without the code). */
const offerGateway = computed(() => props.noRunner && props.task.state === 'queued' && props.task.route === 'runner' && props.task.presetKey !== 'refresh' && props.task.presetKey !== 'codebase-onboarding' && !props.task.write)
const live = computed(() => isLiveAgentTask(props.task))
/** 1.99.0: a queued runner task says why no runner takes it (the closest runner's reason) and what to do about it. */
const wait = computed(() => (props.task.state === 'queued' && props.task.route === 'runner' ? waitAdvice(props.task.waitReasons, t, { id: props.task.id, title: title.value }) : null))
/** Waiting for (or on) a runner: the state chip opens its row in the runner queue, with why it waits (1.40). */
const inQueue = computed(() => props.task.route === 'runner' && ['queued', 'approval', 'running'].includes(props.task.state))
const result = computed(() => props.task.result)
/** "ใช้ผลนี้กับงาน": a result of a work item's task, not applied yet (or about to land on its own). */
const offerApply = computed(() => !!props.canApply && canOfferApply(props.task))
const applyState = computed(() => props.task.apply)
const why = computed(() => agentReasonText(props.task.reason ?? props.task.run?.error ?? null, t, te))
/** A long goal is folded; a short one shows in full. */
const longGoal = computed(() => props.task.goal.length > 240 || props.task.goal.includes('\n'))

async function copyPatch() {
  if (!result.value?.patch) return
  try {
    await navigator.clipboard.writeText(result.value.patch)
    copied.value = true
    setTimeout(() => { copied.value = false }, 2000)
  } catch {
    copied.value = false
  }
}
</script>

<template>
  <article class="agent-card" data-testid="agent-task" :data-state="task.state">
    <header class="agent-card__head">
      <div class="agent-card__title">
        <v-icon icon="mdi-robot-outline" size="18" aria-hidden="true" />
        <span class="font-weight-medium">{{ title }}</span>
        <v-chip v-if="task.round > 1" size="x-small" variant="tonal" data-testid="agent-round">{{ t('agentTasks.mockup.round', { n: task.round }) }}</v-chip>
        <NuxtLink
          v-if="inQueue"
          :to="`/runner-queue?task=${task.id}`"
          class="agent-card__queue-link"
          :title="t('agentTasks.card.queueLink')"
          data-testid="agent-queue-link"
        ><StatusChip kind="agentTask" :value="task.state" size="x-small" data-testid="agent-state" /></NuxtLink>
        <StatusChip v-else kind="agentTask" :value="task.state" size="x-small" data-testid="agent-state" />
      </div>
      <div class="text-caption text-medium-emphasis" :title="dateTime(task.createdAt)">
        {{ t('agentTasks.card.by', { name: startedBy, time: relative(task.createdAt) }) }}
        <template v-if="task.minutes"> · <span class="tabular-nums" data-testid="agent-minutes">{{ t('agentTasks.card.minutes', { n: task.minutes }) }}</span></template>
        <template v-if="task.costUsd"> · <span class="tabular-nums">{{ t('agentTasks.card.cost', { n: task.costUsd.toFixed(2) }) }}</span></template>
      </div>
    </header>

    <p v-if="taskTitle" class="text-caption text-medium-emphasis mb-1">{{ t('agentTasks.forTask', { title: taskTitle }) }}</p>
    <p v-if="!longGoal || showGoal" class="agent-card__goal text-body-2" data-testid="agent-goal-text">{{ task.goal }}</p>
    <v-btn v-else variant="text" size="small" color="primary" class="px-0 mb-1" @click="showGoal = true">{{ t('agentTasks.card.showGoal') }}</v-btn>
    <p v-if="task.why" class="text-caption text-medium-emphasis mb-1" data-testid="agent-why">
      <v-icon icon="mdi-lightbulb-on-outline" size="14" aria-hidden="true" /> {{ t('agentTasks.card.why', { why: task.why }) }}
    </p>
    <v-alert v-if="wait" type="info" variant="tonal" density="compact" icon="mdi-timer-sand" class="mb-2 agent-card__wait" data-testid="agent-wait">
      <div class="text-body-2" data-testid="agent-wait-why">
        {{ wait.why }}
        <NuxtLink v-if="wait.more" :to="`/runner-queue?task=${task.id}`" class="text-caption">{{ t('runnerQueue.more', { n: wait.more }) }}</NuxtLink>
      </div>
      <RunnerMinutesNote v-if="task.waitReasons?.some(r => r.code === 'minutes_budget')" :project-id="task.projectId" stopped class="mt-1" />
      <div v-if="wait.fix" class="text-caption mt-1" data-testid="agent-wait-fix">
        <span class="font-weight-medium">{{ t('agentTasks.wait.whatToDo') }}</span> {{ wait.fix.text }}
        <code v-if="wait.fix.command" class="agent-card__wait-cmd" data-testid="agent-wait-command">{{ wait.fix.command }}</code>
      </div>
    </v-alert>
    <p v-if="task.route === 'gateway'" class="text-caption text-medium-emphasis mb-1" data-testid="agent-gateway">
      <v-icon icon="mdi-creation-outline" size="14" aria-hidden="true" /> {{ t('agentTasks.card.gatewayRoute') }}
    </p>
    <p v-if="task.attachments?.length" class="text-caption text-medium-emphasis mb-1" data-testid="agent-inputs">
      <v-icon icon="mdi-paperclip" size="14" aria-hidden="true" /> {{ t('agentTasks.card.inputs', { files: task.attachments.map(a => a.fileName).join(', ') }) }}
    </p>
    <p v-if="task.fileTemplate" class="text-caption text-medium-emphasis mb-1" data-testid="agent-template">
      <v-icon icon="mdi-file-document-edit-outline" size="14" aria-hidden="true" /> {{ t('fileTemplates.usedBy', { name: task.fileTemplate.name }) }}
    </p>
    <RunnerStepFilesNote v-if="task.stepFiles" :state="task.stepFiles" :endpoint="`/agent-tasks/${task.id}/text-only`" :can-choose="canDecide && task.state === 'queued'" @changed="emit('changed')" />
    <p v-if="task.repos.length" class="text-caption text-medium-emphasis mb-2">
      <v-icon icon="mdi-source-branch" size="14" aria-hidden="true" />
      <code v-for="(r, i) in task.repos" :key="r.id">{{ i ? ', ' : ' ' }}{{ r.path }}</code>
    </p>
    <p v-if="task.write" class="text-caption mb-2 agent-card__write" data-testid="agent-write">
      <v-icon icon="mdi-source-merge" size="14" aria-hidden="true" />
      {{ t('agentTasks.card.writeRepo', { path: task.write.path, branch: task.write.branch }) }}
      <template v-if="task.write.approvedByName"> · {{ t('agentTasks.card.writeApproved', { name: task.write.approvedByName }) }}</template>
    </p>
    <div v-if="task.mergeRequest" class="agent-card__mr text-body-2 mb-2" data-testid="agent-merge-request">
      <v-btn :href="task.mergeRequest.url" target="_blank" rel="noopener" variant="tonal" size="small" color="primary" prepend-icon="mdi-source-pull" append-icon="mdi-open-in-new" class="text-none">
        {{ t('agentTasks.card.mergeRequest', { iid: task.mergeRequest.iid }) }}
      </v-btn>
      <span class="text-caption text-medium-emphasis">{{ t('agentTasks.card.mergeRequestNote') }}</span>
    </div>

    <div v-if="live && task.run" class="agent-card__progress text-body-2" data-testid="agent-progress">
      <RunnerRunChip :run="{ ...task.run, branch: null }" />
      <v-btn size="x-small" variant="text" color="primary" prepend-icon="mdi-text-box-search-outline" data-testid="agent-open-session" @click="sessionOpen = true">{{ t('runners.session.open') }}</v-btn>
      <span v-if="task.run.progress" class="text-medium-emphasis">{{ t('agentTasks.card.progress', { text: task.run.progress }) }}</span>
    </div>

    <v-alert v-if="why && ['failed', 'expired', 'cancelled'].includes(task.state)" type="warning" variant="tonal" density="compact" class="mb-2" data-testid="agent-reason">
      {{ why }}
      <RunnerMinutesNote v-if="task.reason === 'budget_exceeded'" :project-id="task.projectId" stopped class="mt-1" />
    </v-alert>

    <template v-if="result">
      <v-alert v-if="result.partial" type="info" variant="tonal" density="compact" class="mb-2">{{ t('agentTasks.card.partial', { reason: partialReason(result.partial) }) }}</v-alert>
      <div class="agent-card__summary" data-testid="agent-summary">
        <MarkdownView :source="result.summary" />
        <span class="text-caption text-medium-emphasis">{{ t(`agentTasks.confidence.${result.confidence}`) }}</span>
      </div>
      <div class="d-flex flex-wrap ga-1 mt-1">
        <v-btn variant="text" size="small" color="primary" :aria-expanded="showReport" :prepend-icon="showReport ? 'mdi-chevron-down' : 'mdi-chevron-right'" data-testid="agent-report-toggle" @click="showReport = !showReport">
          {{ t('agentTasks.card.report') }}
        </v-btn>
      </div>
      <div v-if="showReport" class="agent-card__report" data-testid="agent-report">
        <MarkdownView :source="result.report" />
        <template v-if="result.evidence.length">
          <h3 class="agent-card__label">{{ t('agentTasks.card.evidence') }}</h3>
          <ul class="agent-card__evidence">
            <li v-for="(ev, i) in result.evidence" :key="i"><code>{{ ev.ref }}</code><template v-if="ev.note"> — {{ ev.note }}</template></li>
          </ul>
        </template>
      </div>
      <AgentMockupGallery v-if="mockup" :task="task" :can-decide="canDecide" @changed="emit('changed')" @revised="emit('changed')" />
      <template v-if="files.length">
        <h3 class="agent-card__label">{{ t('agentTasks.files.title') }}</h3>
        <ul class="agent-card__files" data-testid="agent-files">
          <li v-for="f in files" :key="f.id">
            <v-btn variant="text" size="small" class="px-1 text-none" :prepend-icon="FILE_ICONS[f.format] ?? 'mdi-file-outline'" data-testid="agent-file" @click="open(f)">{{ f.title }}</v-btn>
            <span class="text-caption text-medium-emphasis">{{ f.fileName }} · {{ fileSize(f.sizeBytes) }}</span>
            <v-chip v-if="f.draft" size="x-small" color="warning" variant="tonal">{{ t('agentTasks.files.draft') }}</v-chip>
          </li>
        </ul>
        <p class="text-caption text-medium-emphasis mb-0">{{ t(task.state === 'submitted' ? 'agentTasks.files.keepNote' : 'agentTasks.files.byRunnerNote') }}</p>
      </template>
      <template v-if="result.decisions?.length">
        <h3 class="agent-card__label">{{ t('agentTasks.card.decisions') }}</h3>
        <ul class="agent-card__evidence" data-testid="agent-decisions">
          <li v-for="d in result.decisions" :key="d.discussionId">{{ d.text }}</li>
        </ul>
        <p v-if="task.state === 'submitted'" class="text-caption text-medium-emphasis mb-0">{{ t('agentTasks.card.decisionsNote') }}</p>
      </template>
      <template v-if="result.patch">
        <div class="d-flex align-center justify-space-between mt-2">
          <h3 class="agent-card__label mb-0">{{ t('agentTasks.card.patch') }}</h3>
          <v-btn variant="text" size="small" :prepend-icon="copied ? 'mdi-check' : 'mdi-content-copy'" data-testid="agent-copy-patch" @click="copyPatch">
            {{ copied ? t('agentTasks.card.copied') : t('agentTasks.card.copyPatch') }}
          </v-btn>
        </div>
        <pre class="agent-card__patch" data-testid="agent-patch">{{ result.patch }}</pre>
      </template>
    </template>

    <v-btn
      v-if="!live && task.run"
      variant="text"
      size="small"
      color="primary"
      class="px-1 mt-1"
      prepend-icon="mdi-text-box-search-outline"
      data-testid="agent-open-session"
      @click="sessionOpen = true"
    >{{ t('runners.session.open') }}</v-btn>

    <v-alert v-if="applyState?.state === 'scheduled'" type="info" variant="tonal" density="compact" class="mt-2" data-testid="agent-apply-scheduled">
      <div class="agent-card__apply-note">
        <span>{{ t('agentTasks.apply.scheduled', { time: applyState.applyAt ? time(applyState.applyAt) : '' }) }}</span>
        <v-btn v-if="canApply" variant="outlined" size="small" :loading="busy" data-testid="agent-apply-cancel" @click="emit('cancelApply')">{{ t('agentTasks.apply.undo') }}</v-btn>
      </div>
    </v-alert>
    <p v-else-if="applyState?.state === 'applied'" class="text-caption mt-2 mb-0 agent-card__applied" data-testid="agent-applied">
      <v-icon icon="mdi-check-decagram-outline" size="14" color="success" aria-hidden="true" />
      {{ applyState.auto ? t('agentTasks.apply.appliedAuto', { time: applyState.appliedAt ? relative(applyState.appliedAt) : '' }) : t('agentTasks.apply.appliedBy', { name: applyState.appliedByName ?? '', time: applyState.appliedAt ? relative(applyState.appliedAt) : '' }) }}
    </p>
    <p v-else-if="applyState?.state === 'failed'" class="text-caption text-warning mt-2 mb-0" data-testid="agent-apply-failed">{{ t('agentTasks.apply.failed') }}</p>
    <p v-else-if="applyState?.state === 'draft' && applyState.hold && applyState.hold !== 'not_auto'" class="text-caption text-medium-emphasis mt-2 mb-0" data-testid="agent-apply-held">{{ t(`agentTasks.apply.hold.${applyState.hold}`) }}</p>

    <p v-if="task.decidedByName && task.decidedAt && (task.state === 'accepted' || task.state === 'discarded' || task.state === 'cancelled')" class="text-caption text-medium-emphasis mt-2 mb-0">
      {{ t('agentTasks.card.decided', { name: task.decidedByName, time: relative(task.decidedAt) }) }}
    </p>

    <div v-if="task.shares.length || canShare" class="agent-card__shares" data-testid="agent-shares">
      <h3 class="agent-card__label">{{ t('agentTasks.share.sharedTitle') }}</h3>
      <v-alert v-if="shareError" type="error" variant="tonal" density="compact" class="mb-2">{{ shareError }}</v-alert>
      <p v-if="!task.shares.length" class="text-caption text-medium-emphasis mb-1">{{ t('agentTasks.share.none') }}</p>
      <ul v-else class="agent-card__files">
        <li v-for="sh in task.shares" :key="sh.id" data-testid="agent-share">
          <v-icon :icon="sh.kind === 'summary' ? 'mdi-text-short' : 'mdi-file-outline'" size="16" aria-hidden="true" />
          <span class="text-body-2 agent-card__share-text">{{ sh.kind === 'summary' ? sh.text : fileTitle(sh.attachmentId) }}</span>
          <span class="text-caption text-medium-emphasis">{{ t('agentTasks.share.by', { name: sh.sharedByName, time: relative(sh.sharedAt) }) }}</span>
          <v-btn v-if="canDecide" variant="text" size="x-small" color="error" :loading="withdrawing === sh.id" data-testid="agent-share-withdraw" @click="withdraw(sh.id)">{{ t('agentTasks.share.withdraw') }}</v-btn>
        </li>
      </ul>
      <v-btn v-if="canShare" variant="outlined" size="small" color="primary" prepend-icon="mdi-share-variant-outline" class="mt-1" data-testid="agent-share-open" @click="shareOpen = true">
        {{ t('agentTasks.share.open') }}
      </v-btn>
    </div>

    <div v-if="task.state === 'proposed'" class="agent-card__proposed text-body-2" data-testid="agent-proposed">
      {{ t('agentTasks.card.proposedNote') }}
      <span class="text-medium-emphasis">{{ t('agentTasks.card.limits', { exec: task.exec ? t('agentTasks.card.execYes') : t('agentTasks.card.execNo'), web: task.web ? t('agentTasks.card.webYes') : t('agentTasks.card.webNo'), cost: task.maxCostUsd.toFixed(2) }) }}</span>
    </div>
    <div v-if="task.state === 'approval'" class="agent-card__proposed text-body-2" data-testid="agent-approval">
      {{ t('agentTasks.card.approvalNote') }}
      <span class="text-medium-emphasis">{{ t('agentTasks.card.limits', { exec: task.exec ? t('agentTasks.card.execYes') : t('agentTasks.card.execNo'), web: task.web ? t('agentTasks.card.webYes') : t('agentTasks.card.webNo'), cost: task.maxCostUsd.toFixed(2) }) }}</span>
    </div>
    <div v-if="task.state === 'approval' && (canGrantWrite || canDecide)" class="agent-card__actions">
      <v-btn v-if="canDecide && !canGrantWrite" variant="text" size="small" color="error" :loading="busy" data-testid="agent-cancel" @click="emit('cancel')">{{ t('agentTasks.card.cancel') }}</v-btn>
      <template v-if="canGrantWrite">
        <v-btn variant="text" size="small" :disabled="busy" data-testid="agent-decline-write" @click="emit('declineWrite')">{{ t('agentTasks.card.declineWrite') }}</v-btn>
        <v-btn variant="flat" size="small" color="primary" :loading="busy" data-testid="agent-approve-write" @click="emit('approveWrite')">{{ t('agentTasks.card.approveWrite') }}</v-btn>
      </template>
    </div>
    <div v-if="canDecide && task.state === 'proposed'" class="agent-card__actions">
      <v-btn variant="text" size="small" :disabled="busy" data-testid="agent-decline" @click="emit('decline')">{{ t('agentTasks.card.decline') }}</v-btn>
      <v-btn variant="text" size="small" color="primary" :disabled="busy" data-testid="agent-edit" @click="emit('edit')">{{ t('agentTasks.card.edit') }}</v-btn>
      <v-btn variant="flat" size="small" color="primary" :loading="busy" data-testid="agent-confirm" @click="emit('confirm')">{{ t('agentTasks.card.confirm') }}</v-btn>
    </div>
    <div v-if="offerApply" class="agent-card__actions" :class="{ 'mb-n2': canDecide && task.state === 'submitted' }">
      <v-btn variant="tonal" size="small" color="primary" prepend-icon="mdi-clipboard-check-outline" :disabled="busy" data-testid="agent-apply-open" @click="emit('apply')">
        {{ applyState?.state === 'draft' ? t('agentTasks.apply.openDraft') : t('agentTasks.apply.open') }}
      </v-btn>
    </div>
    <div v-if="canDecide && (live || task.state === 'submitted')" class="agent-card__actions">
      <v-btn v-if="offerGateway" variant="text" size="small" color="primary" :disabled="busy" data-testid="agent-gateway-run" @click="emit('gateway')">{{ t('agentTasks.card.tryGateway') }}</v-btn>
      <v-btn v-if="live" variant="text" size="small" color="error" :loading="busy" data-testid="agent-cancel" @click="emit('cancel')">{{ t('agentTasks.card.cancel') }}</v-btn>
      <span v-if="task.state === 'submitted' && task.revisionInProgress" class="text-caption text-medium-emphasis" data-testid="agent-revision-in-progress">{{ t('agentTasks.mockup.revising') }}</span>
      <template v-if="task.state === 'submitted' && !task.revisionInProgress">
        <v-btn variant="text" size="small" :disabled="busy" data-testid="agent-discard" @click="emit('discard')">{{ t('agentTasks.card.discard') }}</v-btn>
        <v-btn variant="flat" size="small" color="primary" :loading="busy" data-testid="agent-accept" @click="emit('accept')">{{ t('agentTasks.card.keep') }}</v-btn>
      </template>
    </div>
    <RunnerSessionDialog v-model="sessionOpen" :source="{ kind: 'agentTask', id: task.id }" :subtitle="title" />
    <AgentShareDialog v-if="canShare" v-model="shareOpen" :task="task" @shared="emit('changed')" />
    <AgentArtifactPreview v-model="showPreview" :artifact="previewing" :preview="previewOf(previewing)" />
  </article>
</template>

<style scoped>
.agent-card__queue-link { text-decoration: none; display: inline-flex; }
.agent-card__queue-link:hover :deep(.v-chip) { text-decoration: underline; }
.agent-card { padding: 12px 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.agent-card:first-child { border-top: 0; }
.agent-card__head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 4px 12px; margin-bottom: 4px; }
.agent-card__title { display: flex; align-items: center; gap: 8px; }
.agent-card__goal { white-space: pre-wrap; overflow-wrap: anywhere; margin-bottom: 4px; }
.agent-card__progress { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 8px; }
.agent-card__summary { padding: 8px 12px; border-left: 3px solid rgb(var(--v-theme-primary)); background: rgba(var(--v-theme-primary), 0.04); border-radius: 0 4px 4px 0; }
.agent-card__summary :deep(.markdown-view p:last-child) { margin-bottom: 4px; }
.agent-card__report { margin-top: 8px; }
.agent-card__label { font-size: .8125rem; font-weight: 600; margin: 8px 0 4px; }
.agent-card__evidence { padding-left: 1.25rem; font-size: .875rem; }
.agent-card__evidence code { overflow-wrap: anywhere; }
.agent-card__patch { max-height: 360px; overflow: auto; padding: 8px; font-size: .8125rem; background: rgba(128, 128, 128, 0.12); border-radius: 4px; font-family: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace; }
.agent-card__files { list-style: none; padding: 0; margin: 0 0 4px; }
.agent-card__files li { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.agent-card__shares { margin-top: 8px; }
.agent-card__share-text { white-space: pre-wrap; overflow-wrap: anywhere; max-width: 100%; }
.agent-card__proposed { padding: 8px 12px; background: rgba(var(--v-theme-warning), 0.08); border-radius: 4px; }
.agent-card__write code, .agent-card__write { overflow-wrap: anywhere; }
.agent-card__wait-cmd { display: inline-block; margin-top: 2px; padding: 0 4px; border-radius: 4px; background: rgba(var(--v-theme-on-surface), 0.06); overflow-wrap: anywhere; user-select: all; }
.agent-card__mr { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; }
.agent-card__apply-note { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.agent-card__applied { display: flex; align-items: center; gap: 4px; }
.agent-card__actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; margin-top: 8px; }
</style>
