<script setup lang="ts">
import type { CardAnswer, ChatProgress, ConversationKind, IntakeView, Message, Proposal } from '@yoda/shared'
import { hasTrace } from '~/utils/chatAgent'
import { chatFailureOf, groupMessages, isNearBottom, liveQuestionId, retryTextFor, scrollPlan, systemMarkerKey } from '~/utils/chat'
import { relativeDay } from '~/utils/timeline'
import { segments } from '~/utils/composer'

const props = defineProps<{
  messages: Message[]
  conversationId: string
  kind: ConversationKind
  hasMore: boolean
  typing: boolean
  proposals: Record<string, Proposal>
  decidable: string[]
  /** The proposals could not load: a proposal card without its proposal says so, with a retry. */
  proposalsFailure?: unknown
  /** Own conversations: their intakes, for the question / summary buttons. */
  intakes?: IntakeView[]
  intakeBusy?: boolean
  /** Own conversations: the AI summary of messages older than the assistant's window ("สรุปก่อนหน้า"). */
  summary?: string | null
  /** The secretary's live progress on the current turn (the asker only, 1.41.0). */
  progress?: ChatProgress | null
  /** A clock for the live panel. */
  now?: number
}>()
const emit = defineEmits<{ loadOlder: []; decided: []; retryProposals: []; newConversation: []; answer: [text: string, answer?: CardAnswer]; confirmIntake: [intakeId: string, version: number]; editIntake: [intakeId: string, version: number] }>()
/** The newest message, when it asks an intake question: only its answer buttons are live. */
const latestQuestionId = computed(() => liveQuestionId(props.messages))
const { t } = useI18n()
const { me } = useMe()
const scroller = ref<HTMLElement | null>(null)

const groups = computed(() => groupMessages(props.messages))

const { date, dateTime, time } = useDateFormat()
function dayLabel(day: string): string {
  const rel = relativeDay(day)
  return rel ? t(`timeline.${rel}`, { date: date(day) }) : date(day)
}
function author(m: Message): string {
  if (m.authorKind === 'ai') return t('chat.ai')
  if (m.authorKind === 'system') return t('chat.system')
  return m.authorName ?? ''
}
function text(m: Message): string {
  const key = systemMarkerKey(m)
  return key ? t(key) : m.text
}
const mine = (m: Message) => m.authorKind === 'person' && !!me.value && m.authorId === me.value.id
/** A failed answer (1.40): "ลองใหม่" sends the viewer's message again; admins also get the failure log's entry. */
const failureOf = (m: Message) => chatFailureOf(m)
const retryText = (m: Message) => (failureOf(m) ? retryTextFor(props.messages, m.id, me.value?.id) : null)

// Keep the view stable: stick to the bottom for new messages when the reader is there (or sent them), hold the
// position when older ones are prepended, and offer a "new messages" pill when someone posts while scrolled up.
const pill = ref(false)
/** The reader is at the bottom: content that grows later (markdown, attachments, proposal cards) keeps them there. */
let stuck = true
let lastCid = ''
let prevFirst: string | undefined
let prevLast: string | undefined
watch(
  () => [props.conversationId, props.messages[0]?.id, props.messages.at(-1)?.id, props.typing || !!props.progress] as const,
  async ([cid, first, last]) => {
    const el = scroller.value // flush 'pre': the DOM still shows the old content here
    const oldHeight = el?.scrollHeight ?? 0
    const switched = cid !== lastCid
    const plan = scrollPlan({
      switched,
      prepended: !switched && first !== prevFirst && last === prevLast,
      appended: !switched && last !== prevLast && last !== undefined,
      nearBottom: !el || isNearBottom(el),
      lastMine: props.messages.length > 0 && mine(props.messages[props.messages.length - 1]!),
    })
    lastCid = cid
    prevFirst = first
    prevLast = last
    if (switched) pill.value = false
    await nextTick()
    const after = scroller.value
    if (!after) return
    if (plan === 'hold') after.scrollTop += after.scrollHeight - oldHeight
    else if (plan === 'bottom') toBottom()
    else if (plan === 'pill') {
      pill.value = true
      stuck = false
    }
  },
  { flush: 'pre' },
)
function toBottom(smooth = false) {
  const el = scroller.value
  if (!el) return
  el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' })
  pill.value = false
  stuck = true
}
const content = ref<HTMLElement | null>(null)
let observer: ResizeObserver | null = null
onMounted(() => {
  if (typeof ResizeObserver === 'undefined' || !content.value) return
  observer = new ResizeObserver(() => {
    const el = scroller.value
    if (el && stuck) el.scrollTop = el.scrollHeight
  })
  observer.observe(content.value)
})
onBeforeUnmount(() => observer?.disconnect())
function onScroll() {
  const el = scroller.value
  if (!el) return
  stuck = isNearBottom(el)
  if (pill.value && stuck) pill.value = false
  if (el.scrollTop < 40 && props.hasMore) emit('loadOlder')
}
</script>

<template>
  <div class="message-pane">
    <div ref="scroller" class="message-scroll" data-testid="message-list" @scroll.passive="onScroll">
      <div ref="content">
        <div v-if="hasMore" class="text-center mb-2">
          <v-btn size="small" variant="text" color="primary" data-testid="load-older" @click="emit('loadOlder')">{{ t('chat.loadOlder') }}</v-btn>
        </div>
        <details v-if="summary" class="prior-summary" data-testid="prior-summary">
          <summary class="prior-summary__head">
            <v-icon icon="mdi-text-box-outline" size="16" aria-hidden="true" />
            <span class="font-weight-medium">{{ t('chat.summary.title') }}</span>
            <span class="text-caption text-medium-emphasis">{{ t('chat.summary.hint') }}</span>
          </summary>
          <MarkdownView :source="summary" class="prior-summary__body" />
        </details>
        <slot v-if="!messages.length" name="empty">
          <p class="text-medium-emphasis text-center" data-testid="chat-empty">{{ t('chat.empty') }}</p>
        </slot>
        <template v-for="g in groups" :key="g.day">
          <div class="day-divider" data-testid="day-divider"><span>{{ dayLabel(g.day) }}</span></div>
          <div
            v-for="m in g.items"
            :key="m.id"
            class="message"
            :class="[`message--${m.authorKind}`, { 'message--mine': mine(m) }]"
            :data-testid="`message-${m.authorKind}`"
          >
            <div class="bubble">
              <div class="bubble__meta">
                <span v-if="m.authorKind === 'ai'" class="bubble__ai"><v-icon icon="mdi-robot-outline" size="14" aria-hidden="true" />{{ author(m) }}</span>
                <span v-else-if="!mine(m)" class="bubble__author">{{ author(m) }}</span>
                <span v-if="m.source && m.source !== 'web'" class="bubble__source" :title="t(`chat.source.${m.source}Hint`)" :data-testid="`message-source-${m.source}`">
                  <v-icon :icon="m.source === 'line' ? 'mdi-chat-processing-outline' : 'mdi-send-outline'" size="12" aria-hidden="true" />{{ t(`chat.source.${m.source}`) }}
                </span>
                <time :datetime="m.createdAt" :title="dateTime(m.createdAt)" class="tabular-nums">{{ time(m.createdAt) }}</time>
              </div>
              <ChatThinkingPanel v-if="m.authorKind === 'ai' && hasTrace(m)" :plan="m.trace!.plan" :steps="m.trace!.steps" :reasoning="m.trace!.reasoning" :stats="m.trace!.stats" />
              <MarkdownView v-if="m.authorKind === 'ai'" :source="m.text" />
              <div v-if="m.authorKind === 'ai' && m.trace?.newTopic && m.id === messages.at(-1)?.id" class="failure-actions" data-testid="chat-new-topic">
                <span class="text-caption text-medium-emphasis">{{ t('chat.newTopicHint') }}</span>
                <v-btn size="small" variant="tonal" color="primary" prepend-icon="mdi-chat-plus-outline" data-testid="chat-new-topic-start" @click="emit('newConversation')">{{ t('chat.newTopicStart') }}</v-btn>
              </div>
              <div v-if="m.authorKind !== 'ai'" class="message-text"><template v-for="(p, i) in segments(text(m))" :key="i"><span v-if="'chip' in p" class="message-chip"><v-icon :icon="p.kind === 'image' ? 'mdi-image-outline' : 'mdi-file-outline'" size="12" aria-hidden="true" />{{ p.chip.slice(1, -1) }}</span><template v-else>{{ p.text }}</template></template></div>
              <div v-if="failureOf(m)" class="failure-actions" data-testid="chat-failure-actions">
                <v-btn
                  v-if="retryText(m) && m.id === messages.at(-1)?.id"
                  size="small"
                  variant="tonal"
                  color="primary"
                  prepend-icon="mdi-refresh"
                  data-testid="chat-retry"
                  @click="emit('answer', retryText(m)!)"
                >{{ t('chat.retry') }}</v-btn>
                <v-btn
                  v-if="me?.isAdmin && failureOf(m)!.failureId"
                  size="small"
                  variant="text"
                  prepend-icon="mdi-alert-circle-outline"
                  :to="`/admin/ai-errors?id=${failureOf(m)!.failureId}`"
                  data-testid="chat-failure-log"
                >{{ t('chat.failureLog') }}</v-btn>
              </div>
              <AttachmentList :attachments="m.attachments" :conversation-id="conversationId" class="mt-1" />
              <ChatActionCard
                v-for="(card, i) in m.actions"
                :key="i"
                :card="card"
                :message-id="m.id"
                :personal-index="card.type === 'personal_entry' ? m.actions.slice(0, i).filter(a => a.type === 'personal_entry').length : undefined"
                :proposal="card.type === 'proposal' ? proposals[card.proposalId] : undefined"
                :can-decide="card.type === 'proposal' && decidable.includes(card.proposalId)"
                :load-failure="card.type === 'proposal' && !proposals[card.proposalId] ? proposalsFailure : null"
                :conversation-kind="kind"
                :intake="'intakeId' in card ? intakes?.find(v => v.id === card.intakeId) ?? null : null"
                :latest-question="m.id === latestQuestionId"
                :busy="intakeBusy"
                @decided="emit('decided')"
                @retry="emit('retryProposals')"
                @answer="(text, answer) => answer ? emit('answer', text, answer) : emit('answer', text)"
                @confirm-intake="(id, v) => emit('confirmIntake', id, v)"
                @edit-intake="(id, v) => emit('editIntake', id, v)"
              />
            </div>
          </div>
        </template>
        <div v-if="progress" class="message message--ai" data-testid="live-progress">
          <div class="bubble bubble--live">
            <div class="bubble__meta"><span class="bubble__ai"><v-icon icon="mdi-robot-outline" size="14" aria-hidden="true" />{{ t('chat.ai') }}</span></div>
            <ChatThinkingPanel
              :plan="progress.plan"
              :steps="progress.steps"
              :reasoning="progress.reasoning"
              :live="{ phase: progress.phase, startedAt: progress.startedAt, now: now ?? Date.now() }"
            />
            <MarkdownView v-if="progress.text" :source="progress.text" data-testid="live-text" />
          </div>
        </div>
        <div v-else-if="typing" class="typing text-body-2 text-medium-emphasis" data-testid="typing">
          <v-progress-circular indeterminate size="14" width="2" color="ai" aria-hidden="true" />{{ t('chat.typing') }}
        </div>
      </div>
    </div>
    <v-btn
      v-if="pill"
      class="new-pill"
      color="primary"
      variant="flat"
      size="small"
      rounded="pill"
      append-icon="mdi-arrow-down"
      data-testid="new-messages-pill"
      @click="toBottom(true)"
    >{{ t('chat.newMessages') }}</v-btn>
  </div>
</template>

<style scoped>
.message-pane { position: relative; flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
.message-scroll { overflow-y: auto; flex: 1 1 auto; min-height: 0; padding: 12px 16px; background: rgb(var(--v-theme-background)); }
.day-divider { display: flex; justify-content: center; margin: 12px 0 8px; }
.day-divider span {
  font-size: .75rem; font-weight: 500; padding: 2px 10px; border-radius: 10px;
  background: rgb(var(--v-theme-surface)); border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
  color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity));
}
.message { display: flex; margin-bottom: 8px; justify-content: flex-start; }
.message--mine { justify-content: flex-end; }
.message--system { justify-content: center; }
.bubble {
  max-width: min(680px, 88%); min-width: 0; padding: 8px 12px; border-radius: 12px;
  background: rgb(var(--v-theme-surface)); border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
}
.message--mine .bubble { background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-on-primary-soft)); border-color: transparent; border-bottom-right-radius: 4px; }
.message--ai .bubble { border-bottom-left-radius: 4px; }
.message--person:not(.message--mine) .bubble { background: rgb(var(--v-theme-surface-light)); border-color: transparent; border-bottom-left-radius: 4px; }
.message--system .bubble { background: transparent; border-style: dashed; font-style: italic; font-size: .875rem; text-align: center; }
.bubble__meta { display: flex; align-items: center; gap: 8px; font-size: .75rem; margin-bottom: 2px; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.message--mine .bubble__meta { justify-content: flex-end; color: rgb(var(--v-theme-on-primary-soft)); }
.bubble__ai { display: inline-flex; align-items: center; gap: 4px; color: rgb(var(--v-theme-ai)); font-weight: 600; }
.bubble__author { font-weight: 600; color: rgb(var(--v-theme-on-surface)); }
.bubble__source {
  display: inline-flex; align-items: center; gap: 2px; padding: 0 6px; border-radius: 8px; font-size: .6875rem; font-weight: 500;
  border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity));
}
.message-text { white-space: pre-wrap; overflow-wrap: anywhere; }
.message-chip {
  display: inline-flex; align-items: center; gap: 2px; padding: 0 6px; border-radius: 4px; font-size: .875em; font-weight: 500; vertical-align: baseline;
  background: rgba(var(--v-theme-primary), .12); color: rgb(var(--v-theme-primary));
}
.failure-actions { display: flex; flex-wrap: wrap; justify-content: center; gap: 4px; margin-top: 6px; font-style: normal; }
.bubble--live { width: min(680px, 88%); }
.typing { display: flex; align-items: center; gap: 8px; padding: 4px 0; }
.new-pill { position: absolute; left: 50%; bottom: 12px; transform: translateX(-50%); z-index: 2; }
.prior-summary { margin: 0 auto 12px; max-width: 720px; border: 1px dashed rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; background: rgba(var(--v-theme-surface-variant), .35); }
.prior-summary__head { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 8px 12px; cursor: pointer; list-style: none; }
.prior-summary__head::-webkit-details-marker { display: none; }
.prior-summary[open] .prior-summary__head { border-bottom: 1px dashed rgba(var(--v-border-color), var(--v-border-opacity)); }
.prior-summary__body { padding: 8px 12px; font-size: .875rem; }
</style>
