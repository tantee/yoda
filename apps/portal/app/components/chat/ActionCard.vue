<script setup lang="ts">
import { INTAKE_CONFIRM, INTAKE_EDIT, INTAKE_SKIP, type ActionCard, type CardAnswer, type ConversationKind, type IntakeView, type Proposal } from '@yoda/shared'
import { proposalFallbackKey } from '~/utils/requests'
import { guardOf } from '~/utils/guards'
import { DECISION_KINDS } from '~/utils/todo'
import { questionLive, summaryState, workItemCardLink } from '~/utils/chat'

/**
 * One action card in a chat message (proposal §8.2 chat): kind icon + kind label, a title naming the object,
 * a state chip and a real button. Proposal cards carry the same content as To-do decision cards.
 */
const props = defineProps<{
  card: ActionCard
  /** The message holding the card (the timesheet card's undo is tied to it). */
  messageId?: string
  proposal?: Proposal
  canDecide?: boolean
  conversationKind?: ConversationKind
  /** The intake this card is about (own conversations): whether question / summary buttons still apply. */
  intake?: IntakeView | null
  /** This message holds the newest question: only its answer buttons are live. */
  latestQuestion?: boolean
  busy?: boolean
  /** A personal entry card's place among the message's personal entry cards (what confirming it names). */
  personalIndex?: number
  /** A proposal card whose proposal could not load: its error (shown to staff, with a retry). */
  loadFailure?: unknown
}>()
const emit = defineEmits<{ decided: []; retry: []; answer: [text: string, answer?: CardAnswer]; confirmIntake: [intakeId: string, version: number]; editIntake: [intakeId: string, version: number] }>()
/** An answer button: sends the card's identity when it has one, so a stale card can never answer a newer step. */
function answer(text: string, payload?: CardAnswer) {
  if (payload) emit('answer', text, payload)
  else emit('answer', text)
}
const { t, locale } = useI18n()
const { me } = useMe()

/** Only same-site paths: a card's `to` is data, never a way off the portal. */
function internal(to: string): string | null {
  return to.startsWith('/') && !to.startsWith('//') ? to : null
}
const staff = computed(() => !!me.value?.isStaff)
const workItemLink = computed(() => {
  if (props.card.type !== 'work_item_created') return null
  return workItemCardLink(props.card.workItemId, staff.value)
})
const kind = computed(() => (props.proposal ? DECISION_KINDS[props.proposal.kind] : null))
const th = computed(() => locale.value === 'th')
const L = (l: { th: string; en: string }) => (th.value ? l.th : l.en)
const questionIsLive = computed(() => questionLive(props.card, props.intake, !!props.latestQuestion))
const summary = computed(() => summaryState(props.card, props.intake))
const proposalTitle = computed(() => {
  const p = props.proposal
  if (!p) return ''
  if (p.kind === 'create_work_item' && typeof p.payload.title === 'string' && p.payload.title.trim()) return p.payload.title
  if (p.summary.trim()) return p.summary
  const key = proposalFallbackKey(p)
  return key ? t(key) : ''
})
/** The summary when the title is the request title (so nothing is lost). */
const proposalSummary = computed(() => (props.proposal && props.proposal.summary.trim() && props.proposal.summary !== proposalTitle.value ? props.proposal.summary : ''))
const guard = computed(() => (props.proposal ? guardOf(props.proposal.payload) : null))
/**
 * Requesters cannot load proposals, so their cards name only where it went. In their own (intake) thread the
 * only proposal is their request (create_work_item); in a work item thread they can read, staff-made proposals
 * (create_work_item, priority_change) get a neutral label.
 */
const ownRequest = computed(() => props.conversationKind === 'intake' || props.conversationKind === 'personal')
/** A requester's own pending request reads "sent to the team" rather than "awaiting a decision". */
const stateLabel = computed(() => {
  const p = props.proposal
  if (!p) return ''
  return p.state === 'pending' && !staff.value ? t('chat.card.state.sentToTeam') : t(`chat.card.state.${p.state}`)
})
</script>

<template>
  <div class="action-card" :class="`action-card--${card.type}`" data-testid="action-card">
    <template v-if="card.type === 'work_item_created'">
      <div class="action-card__row">
        <span class="action-card__icon action-card__icon--success"><v-icon icon="mdi-clipboard-check-outline" size="18" aria-hidden="true" /></span>
        <div class="action-card__main">
          <div class="action-card__kind">{{ t('chat.card.workItemCreated') }}</div>
          <div class="action-card__title">{{ card.title }}</div>
        </div>
        <v-btn :to="workItemLink!" size="small" variant="tonal" color="primary" data-testid="action-card-open">
          {{ staff ? t('chat.card.openWorkItem') : t('chat.card.openRequest') }}
        </v-btn>
      </div>
    </template>
    <template v-else-if="card.type === 'request_filed'">
      <div class="action-card__row">
        <span class="action-card__icon action-card__icon--info"><v-icon icon="mdi-inbox-arrow-down-outline" size="18" aria-hidden="true" /></span>
        <div class="action-card__main">
          <div class="action-card__kind">{{ t('chat.card.requestFiled', { number: card.number }) }}</div>
          <div class="action-card__title">{{ card.title }}</div>
        </div>
        <v-btn to="/requests" size="small" variant="tonal" color="primary" data-testid="action-card-open">{{ t('chat.card.openRequest') }}</v-btn>
      </div>
    </template>
    <template v-else-if="card.type === 'knowledge_saved'">
      <div class="action-card__row">
        <span class="action-card__icon action-card__icon--info"><v-icon icon="mdi-lightbulb-outline" size="18" aria-hidden="true" /></span>
        <div class="action-card__main">
          <div class="action-card__kind">{{ t('chat.card.knowledgeSaved') }}</div>
          <div class="action-card__title">{{ card.title }}</div>
        </div>
      </div>
    </template>
    <template v-else-if="card.type === 'intake_question'">
      <div v-if="card.about" class="text-caption text-medium-emphasis" data-testid="intake-question-about">{{ t('chat.intake.about', { title: card.about }) }}</div>
      <div v-if="card.question" class="text-body-2 font-weight-medium mb-2" data-testid="intake-question">{{ card.question }}</div>
      <div class="action-card__choices" role="group" :aria-label="t('chat.intake.answers')" data-testid="intake-choices">
        <v-btn
          v-for="c in card.choices"
          :key="c"
          size="small"
          variant="tonal"
          color="primary"
          rounded="pill"
          :disabled="!questionIsLive || busy"
          data-testid="intake-choice"
          @click="answer(c, card.questionId ? { intakeId: card.intakeId, questionId: card.questionId } : undefined)"
        >{{ c }}</v-btn>
        <v-btn
          size="small"
          variant="outlined"
          rounded="pill"
          :disabled="!questionIsLive || busy"
          data-testid="intake-skip"
          @click="answer(th ? INTAKE_SKIP.th : INTAKE_SKIP.en, card.questionId ? { intakeId: card.intakeId, questionId: card.questionId } : undefined)"
        >{{ th ? INTAKE_SKIP.th : INTAKE_SKIP.en }}</v-btn>
      </div>
      <div v-if="questionIsLive" class="text-caption text-medium-emphasis mt-1">{{ t('chat.intake.orType') }}</div>
    </template>
    <template v-else-if="card.type === 'choice'">
      <div class="action-card__choices" role="group" :aria-label="t('chat.choice.label')" data-testid="choice-buttons">
        <v-btn
          v-for="c in card.choices"
          :key="c"
          size="small"
          :variant="c === card.choices[card.choices.length - 1] ? 'outlined' : 'tonal'"
          color="primary"
          rounded="pill"
          :prepend-icon="c === card.choices[card.choices.length - 1] ? undefined : card.purpose === 'timesheet' ? 'mdi-clock-outline' : card.purpose === 'meeting' ? 'mdi-calendar-outline' : card.purpose === 'me_too' ? 'mdi-account-multiple-plus-outline' : 'mdi-folder-outline'"
          :disabled="!latestQuestion || busy"
          data-testid="choice-button"
          @click="answer(c, card.purpose === 'me_too' && card.intakeId && card.offerId ? { intakeId: card.intakeId, offerId: card.offerId } : undefined)"
        >{{ c }}</v-btn>
      </div>
      <div v-if="latestQuestion" class="text-caption text-medium-emphasis mt-1">{{ t('chat.intake.orType') }}</div>
    </template>
    <template v-else-if="card.type === 'intake_summary'">
      <div class="action-card__row">
        <span class="action-card__icon action-card__icon--info"><v-icon icon="mdi-clipboard-text-outline" size="18" aria-hidden="true" /></span>
        <div class="action-card__main">
          <div class="action-card__kind">{{ t('chat.intake.summary') }} · {{ L(card.summary.typeLabel) }}</div>
          <div class="action-card__title" data-testid="intake-title">{{ card.summary.title }}</div>
        </div>
        <StatusChip v-if="summary === 'sent'" kind="proposal" value="accepted" :label="t('chat.intake.sent')" size="x-small" data-testid="intake-state" />
        <StatusChip v-else-if="summary === 'outdated'" kind="proposal" value="superseded" :label="t('chat.intake.outdated')" size="x-small" data-testid="intake-state" />
      </div>
      <div class="action-card__body" data-testid="intake-summary">
        <div v-if="card.summary.projectName" class="text-body-2"><span class="text-medium-emphasis">{{ t('chat.intake.project') }}:</span> {{ card.summary.projectName }}</div>
        <div v-if="card.summary.description" class="text-body-2">{{ card.summary.description }}</div>
        <dl class="intake-fields">
          <template v-for="f in card.summary.fields" :key="f.key">
            <dt>{{ L(f.label) }}</dt>
            <dd v-if="f.skipped" class="text-medium-emphasis">{{ t('chat.intake.notKnown') }}</dd>
            <dd v-else><q>{{ f.value }}</q></dd>
          </template>
          <template v-if="card.summary.urgency">
            <dt>{{ t('chat.intake.urgency') }}</dt>
            <dd><PriorityMark :priority="card.summary.urgency" /></dd>
          </template>
          <template v-if="card.summary.workflow">
            <dt>{{ t('workflow.label') }}</dt>
            <dd data-testid="intake-workflow">
              {{ L(card.summary.workflow.name) }}
              <span v-if="staff" class="text-caption text-medium-emphasis">· {{ t(`workflow.confidence.${card.summary.workflow.confidence}`) }}</span>
              <div v-if="card.summary.workflow.reason" class="text-caption text-medium-emphasis">{{ L(card.summary.workflow.reason) }}</div>
            </dd>
          </template>
          <template v-if="card.summary.attachments.length">
            <dt>{{ t('chat.intake.files') }}</dt>
            <dd>{{ card.summary.attachments.map(a => a.fileName).join(', ') }}</dd>
          </template>
        </dl>
        <div v-if="staff && (card.summary.confidence === 'low' || card.summary.missing.length || !card.summary.complete)" class="action-card__reason text-body-2" data-testid="intake-unsure">
          <v-icon icon="mdi-alert-circle-outline" size="16" color="warning" aria-hidden="true" />
          {{ card.summary.complete ? t('chat.intake.unsure') : t('chat.intake.incomplete') }}<template v-if="card.summary.missing.length">: {{ card.summary.missing.join(', ') }}</template>
        </div>
        <div v-if="summary === 'live'" class="d-flex flex-wrap ga-2 mt-1">
          <v-btn color="primary" variant="flat" size="small" prepend-icon="mdi-send" :loading="busy" data-testid="intake-confirm" @click="emit('confirmIntake', card.intakeId, card.version)">{{ th ? INTAKE_CONFIRM.th : INTAKE_CONFIRM.en }}</v-btn>
          <v-btn variant="outlined" size="small" prepend-icon="mdi-pencil-outline" :disabled="busy" data-testid="intake-edit" @click="emit('editIntake', card.intakeId, card.version)">{{ th ? INTAKE_EDIT.th : INTAKE_EDIT.en }}</v-btn>
        </div>
        <div v-if="summary === 'live'" class="text-caption text-medium-emphasis" data-testid="intake-next">{{ t('chat.intake.afterConfirm') }}</div>
      </div>
    </template>
    <template v-else-if="card.type === 'agent_task'">
      <AgentChatTask v-if="staff" :id="card.agentTaskId" />
    </template>
    <template v-else-if="card.type === 'timesheet_logged'">
      <TimesheetLoggedCard :card="card" :message-id="messageId ?? ''" />
    </template>
    <template v-else-if="card.type === 'meeting_proposal'">
      <MeetingsProposalCard :card="card" :message-id="messageId ?? ''" />
    </template>
    <template v-else-if="card.type === 'meeting_response'">
      <MeetingsAnswerCard :card="card" :message-id="messageId ?? ''" />
    </template>
    <template v-else-if="card.type === 'personal_entry'">
      <MeetingsPersonalCard :card="card" :message-id="messageId ?? ''" :n="personalIndex ?? 0" />
    </template>
    <template v-else-if="card.type === 'server_targets'">
      <InfraServerTargetsCard v-if="staff" :asset-ids="card.assetIds" :label="card.label" />
    </template>
    <template v-else-if="card.type === 'server_facts'">
      <InfraServerFactsCard v-if="staff" :job-ids="card.jobIds" />
    </template>
    <template v-else-if="card.type === 'server_plan'">
      <InfraServerPlanCard v-if="staff" :plan-id="card.planId" />
    </template>
    <template v-else-if="card.type === 'server_look'">
      <div v-if="staff" class="action-card__row align-start">
        <span class="action-card__icon action-card__icon--info"><v-icon icon="mdi-magnify-scan" size="18" aria-hidden="true" /></span>
        <div class="action-card__main">
          <div class="action-card__title mb-1">{{ t('infra.look.title') }}</div>
          <InfraServerLookStart :asset-id="card.assetId" :offer-id="card.offerId" :question="card.question" show-name />
        </div>
      </div>
    </template>
    <template v-else-if="card.type === 'server_run'">
      <div v-if="staff" class="action-card__row align-start">
        <InfraServerRunCard :run-id="card.runId" class="flex-grow-1" />
      </div>
    </template>
    <template v-else-if="card.type === 'xp_delivered'">
      <XpDeliveredCard v-if="staff" :dependency-id="card.dependencyId" />
    </template>
    <template v-else-if="card.type === 'xp_answer'">
      <XpAnswerCard v-if="staff" :question-id="card.questionId" />
    </template>
    <template v-else-if="card.type === 'link'">
      <div class="action-card__row">
        <span class="action-card__icon action-card__icon--info"><v-icon icon="mdi-link-variant" size="18" aria-hidden="true" /></span>
        <div class="action-card__main">
          <div class="action-card__title">{{ card.label }}</div>
        </div>
        <v-btn v-if="internal(card.to)" :to="internal(card.to)!" size="small" variant="tonal" color="primary" data-testid="action-card-open">{{ t('chat.card.open') }}</v-btn>
      </div>
    </template>
    <template v-else>
      <div class="action-card__row">
        <span class="action-card__icon action-card__icon--warning"><v-icon :icon="kind?.icon ?? 'mdi-file-document-check-outline'" size="18" aria-hidden="true" /></span>
        <div class="action-card__main">
          <div class="action-card__kind">
            {{ kind ? t(kind.label) : t('chat.card.proposal') }}
            <span v-if="proposal?.createdByKind === 'ai' && staff" class="action-card__ai">
              <v-icon icon="mdi-creation-outline" size="14" aria-hidden="true" />{{ t('todo.aiProposed') }}
            </span>
          </div>
          <div v-if="proposal" class="action-card__title" data-testid="proposal-summary">{{ proposalTitle }}</div>
          <div v-else-if="!staff" class="action-card__title" data-testid="proposal-summary">{{ ownRequest ? t('chat.card.requestSent') : t('chat.card.sentToTeam') }}</div>
        </div>
        <v-btn v-if="!proposal && !staff && ownRequest" to="/requests" size="small" variant="tonal" color="primary" data-testid="action-card-open">{{ t('chat.card.myRequests') }}</v-btn>
        <StatusChip
          v-if="proposal && (proposal.state !== 'pending' || !canDecide)"
          kind="proposal"
          :value="proposal.state"
          :label="stateLabel"
          size="x-small"
          data-testid="proposal-state"
        />
      </div>
      <ErrorState
        v-if="!proposal && staff && loadFailure"
        :error="loadFailure"
        :title="t('chat.card.loadError')"
        compact
        class="mt-2"
        data-testid="proposal-load-error"
        @retry="emit('retry')"
      />
      <div v-if="proposal" class="action-card__body">
        <div v-if="proposalSummary" class="text-body-2">{{ proposalSummary }}</div>
        <ProposalPreview :proposal="proposal" />
        <XpSendCardPreview v-if="proposal.kind === 'xp_request'" :proposal="proposal" :can-edit="!!canDecide" @sent="emit('decided')" />
        <XpQuestionCardPreview v-else-if="proposal.kind === 'xp_question'" :proposal="proposal" />
        <div v-if="proposal.requesterName && staff" class="text-body-2 text-medium-emphasis" data-testid="proposal-requester">
          {{ t('todo.requester', { name: proposal.requesterName }) }}
        </div>
        <GuardNote v-if="guard" :guard="guard" />
        <div v-else-if="proposal.reason" class="action-card__reason text-body-2">{{ proposal.reason }}</div>
        <ProposalDecide
          v-if="proposal.state === 'pending' && canDecide"
          :proposal="proposal"
          :confirm-label="kind ? t(kind.confirm) : undefined"
          :dismiss-label="kind ? t(kind.dismiss) : undefined"
          @decided="emit('decided')"
        />
      </div>
    </template>
  </div>
</template>

<style scoped>
.action-card {
  margin-top: 8px; padding: 12px; border-radius: 8px; color: rgb(var(--v-theme-on-surface));
  background: rgb(var(--v-theme-surface)); border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
}
.action-card__row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.action-card__icon { flex: none; width: 32px; height: 32px; border-radius: 6px; display: inline-flex; align-items: center; justify-content: center; }
.action-card__icon--success { background: rgb(var(--v-theme-success-soft)); color: rgb(var(--v-theme-success)); }
.action-card__icon--info { background: rgb(var(--v-theme-info-soft)); color: rgb(var(--v-theme-info)); }
.action-card__icon--warning { background: rgb(var(--v-theme-warning-soft)); color: rgb(var(--v-theme-warning)); }
.action-card__main { flex: 1 1 160px; min-width: 0; }
.action-card__kind { display: flex; align-items: center; gap: 8px; font-size: .75rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.action-card__ai { display: inline-flex; align-items: center; gap: 2px; color: rgb(var(--v-theme-ai)); font-weight: 500; }
.action-card__title { font-weight: 600; overflow-wrap: anywhere; }
.action-card__body { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; }
.action-card__reason { padding: 8px 12px; border-radius: 6px; background: rgb(var(--v-theme-background)); }
.action-card--intake_question, .action-card--choice { padding: 8px; background: transparent; border-style: dashed; }
.action-card__choices { display: flex; flex-wrap: wrap; gap: 6px; }
.action-card__choices :deep(.v-btn) { text-transform: none; letter-spacing: normal; }
.intake-fields { display: grid; grid-template-columns: minmax(96px, max-content) 1fr; gap: 4px 12px; margin: 4px 0 0; font-size: .875rem; }
.intake-fields dt { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.intake-fields dd { margin: 0; overflow-wrap: anywhere; white-space: pre-wrap; }
.intake-fields q { quotes: '“' '”'; }
@media (max-width: 480px) { .intake-fields { grid-template-columns: 1fr; } .intake-fields dd { margin-bottom: 4px; } }
</style>
