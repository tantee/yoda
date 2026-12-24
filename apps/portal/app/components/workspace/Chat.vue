<script setup lang="ts">
import { computed, nextTick, ref, useDateFormat, useI18n, watch } from '#imports'
import type { ChatStep, WorkspaceMessage, WorkspaceView } from '@yoda/shared'
import { chatClosedKey, shortStepLabel } from '~/utils/workspace'
import { initials, mentionsIn, teamColour } from '~/utils/workspaceTeam'

/**
 * The workspace chat (§8.1): the BA says what they learnt; the AI looks things up first, changes the requirement as a
 * new version and says what it did. Its steps show live while it works; each reply links the version it made. Closed
 * (with why) for a "no AI" project, a sensitive item, a reader, or when today's turns are used.
 * 1.117.4: while the AI works, the composer stays open and the next prompts wait in a queue, sent in order when each
 * turn ends; a closed chat or a used-up day keeps them with a notice instead of losing them.
 */
const props = defineProps<{
  messages: WorkspaceMessage[]
  ai: WorkspaceView['ai']
  busy: boolean
  /** The steps of the turn being worked on (live). */
  working: ChatStep[]
  error: string
  /** The alternatives' names by id (1.93.0): a message said on an alternative is tagged with it. */
  altNames?: Record<string, string>
  /** The SA's design workspace (1.92.0): its own title, hint and suggestions. */
  design?: boolean
  /** 1.98.0: the people a message may mention (the owner, the teammates, the role editors); none: no @ button. */
  people?: { personId: string; name: string }[]
  /** 1.117.7: stop / undo in the composer (the page broadcasts who may stop the running turn). */
  canStop?: boolean
  canUndo?: boolean
  stopping?: boolean
  undoing?: boolean
  /** 1.117.7: a taken-back prompt to put in the box (nonce changes once per undo). */
  restored?: { text: string; nonce: number } | null
  /** 1.117.18: false while the chat is hidden (it cannot scroll then); shown again, it goes to the latest message. */
  shown?: boolean
}>()
const emit = defineEmits<{ send: [text: string, mentions: string[]]; version: [n: number]; stop: []; undo: [] }>()
const { t } = useI18n()
const { dateTime } = useDateFormat()
const text = ref('')
const list = ref<HTMLElement | null>(null)
const formEl = ref<HTMLElement | null>(null)
const opened = ref<Set<string>>(new Set())
const closedKey = computed(() => chatClosedKey(props.ai))
const lastStep = computed(() => props.working.at(-1)?.label ?? null)
const k = (key: string) => (props.design && ['title', 'empty', 'placeholder', 'suggest1', 'suggest2', 'suggest3'].includes(key) ? `workspace.design.chat.${key}` : `workspace.chat.${key}`)
const suggestions = computed(() => [t(k('suggest1')), t(k('suggest2')), t(k('suggest3'))])

type QueuedPrompt = { id: number; text: string; mentions: string[]; picked: { personId: string; name: string }[] }
const queue = ref<QueuedPrompt[]>([])
let nextQueuedId = 1
const editingId = ref<number | null>(null)
const editText = ref('')
/** The prompt handed to the parent, kept until the turn really starts (busy true) and ends. */
const sending = ref<QueuedPrompt | null>(null)
let turnStarted = false
let turnFailed = false
/** A send failed, so the queue waits for a person instead of retrying the same prompt forever. */
const paused = ref(false)
/** 1.117.7: the person stopped or took back a turn: the queue waits until they send something or resume it. */
const held = ref(false)
/** The queued prompt whose turn failed (it is back at the head of the queue). */
let failedId: number | null = null

const canSendNow = computed(() => !closedKey.value && props.ai.turnsLeft > 0)
const holdKey = computed(() => {
  if (!queue.value.length) return null
  if (closedKey.value === 'workspace.chat.closed.limit' || (!closedKey.value && props.ai.turnsLeft <= 0)) return 'workspace.chat.queued.limit'
  if (closedKey.value) return 'workspace.chat.queued.closed'
  if (props.ai.turnsLeft <= 0) return 'workspace.chat.queued.limit'
  if (props.busy || sending.value) return 'workspace.chat.queued.waiting'
  if (held.value) return 'workspace.chat.queued.held'
  return null
})

function enqueue(v: string) {
  const pickedNow = picked.value.map((p) => ({ ...p }))
  queue.value = [...queue.value, { id: nextQueuedId++, text: v, mentions: mentionsIn(v, pickedNow), picked: pickedNow }]
}

function send(s = text.value) {
  const v = s.trim()
  if (!v || closedKey.value || props.undoing) return
  if (props.busy) {
    enqueue(v)
    text.value = ''
    picked.value = []
    return
  }
  paused.value = false
  held.value = false
  // Only the people picked from the @ list whose "@Name" is still in the text are mentioned (D11).
  emit('send', v, mentionsIn(v, picked.value))
  text.value = ''
  picked.value = []
}
const picked = ref<{ personId: string; name: string }[]>([])
function mention(p: { personId: string; name: string }) {
  const sep = text.value && !/\s$/.test(text.value) ? ' ' : ''
  text.value = `${text.value}${sep}@${p.name} `
  if (!picked.value.some((x) => x.personId === p.personId)) picked.value = [...picked.value, p]
}
function startEdit(q: QueuedPrompt) {
  editingId.value = q.id
  editText.value = q.text
}
function cancelEdit() {
  editingId.value = null
  editText.value = ''
  flush()
}
function saveEdit(q: QueuedPrompt) {
  const v = editText.value.trim()
  if (!v) return
  const at = queue.value.findIndex((x) => x.id === q.id)
  if (at >= 0) {
    const next: QueuedPrompt = { ...q, text: v, mentions: mentionsIn(v, q.picked) }
    queue.value = [...queue.value.slice(0, at), next, ...queue.value.slice(at + 1)]
  }
  editingId.value = null
  editText.value = ''
  paused.value = false
  flush()
}
function removeQueued(id: number) {
  queue.value = queue.value.filter((x) => x.id !== id)
  if (editingId.value === id) {
    editingId.value = null
    editText.value = ''
  }
  paused.value = false
  flush()
}
function resume() {
  paused.value = false
  held.value = false
  flush()
}

function restoreSending() {
  const item = sending.value
  if (!item) return
  sending.value = null
  turnStarted = false
  turnFailed = false
  paused.value = true
  failedId = item.id
  if (!queue.value.some((x) => x.id === item.id)) queue.value = [item, ...queue.value]
}
function stop() {
  if (props.stopping) return
  held.value = true
  emit('stop')
}
function undo() {
  if (props.undoing || !props.canUndo || text.value.trim()) return
  held.value = true
  emit('undo')
}
/** 1.117.7: puts a taken-back prompt in the box, its @mentions picked again and the caret at the end. */
async function restore(prompt: { text: string }) {
  text.value = prompt.text
  // A queued prompt whose turn failed went back to the queue; it is in the box now, so it is not sent twice.
  if (queue.value[0]?.id === failedId && queue.value[0]?.text === prompt.text) queue.value = queue.value.slice(1)
  picked.value = (props.people ?? []).filter((p) => prompt.text.includes(`@${p.name}`))
  await nextTick()
  const el = formEl.value?.querySelector('textarea')
  if (el) {
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }
}
watch(
  () => props.restored?.nonce,
  async (n) => {
    if (n && props.restored) await restore(props.restored)
  },
)
defineExpose({ restore })

function flush() {
  if (props.busy || props.undoing || !canSendNow.value || paused.value || held.value || sending.value || editingId.value !== null) return
  const next = queue.value[0]
  if (!next) return
  queue.value = queue.value.slice(1)
  sending.value = next
  turnStarted = false
  turnFailed = false
  emit('send', next.text, next.mentions)
}
watch(
  () => props.error,
  (err) => {
    if (err) {
      if (sending.value) {
        turnFailed = true
        if (!props.busy) restoreSending()
      }
    } else {
      paused.value = false
    }
  },
)
watch(
  () => [props.busy, props.undoing, closedKey.value, props.ai.turnsLeft, queue.value.length, sending.value?.id, editingId.value] as const,
  ([busy]) => {
    if (busy) {
      if (sending.value) turnStarted = true
      return
    }
    if (sending.value) {
      if (turnStarted) {
        if (turnFailed || props.error) {
          restoreSending()
          return
        }
        sending.value = null
        turnStarted = false
        turnFailed = false
      } else if (turnFailed || props.error) {
        restoreSending()
        return
      } else {
        // The parent has not set busy yet: wait for the turn to start rather than send another prompt.
        return
      }
    }
    flush()
  },
)
function toggle(id: string) {
  const next = new Set(opened.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  opened.value = next
}
watch(
  () => [props.messages.length, props.busy, props.shown],
  async () => {
    await nextTick()
    list.value?.scrollTo({ top: list.value.scrollHeight })
  },
  { immediate: true },
)
</script>

<template>
  <section class="ws-chat" :aria-label="t(k('title'))" data-testid="ws-chat">
    <header class="ws-chat__head">
      <v-icon icon="mdi-creation-outline" color="ai" size="18" aria-hidden="true" />
      <h2 class="text-subtitle-2">{{ t(k('title')) }}</h2>
      <v-chip v-if="!closedKey" size="x-small" color="ai" variant="tonal" class="ml-auto">{{ t('workspace.chat.stepwise') }}</v-chip>
    </header>
    <div ref="list" class="ws-chat__list" aria-live="polite">
      <p v-if="!messages.length" class="text-body-2 text-medium-emphasis">{{ closedKey ? t('workspace.chat.emptyClosed') : t(k('empty')) }}</p>
      <div v-for="m in messages" :key="m.id" class="ws-msg" :class="`ws-msg--${m.authorKind}`" data-testid="ws-message">
        <div class="ws-msg__meta text-caption">
          <template v-if="m.authorKind === 'ai'"><v-icon icon="mdi-creation-outline" size="12" color="ai" aria-hidden="true" /> AI</template>
          <template v-else><span v-if="m.authorId" class="ws-msg__dot" :style="{ background: teamColour(m.authorId) }" :title="m.authorName ?? ''">{{ initials(m.authorName) }}</span>{{ m.authorName ?? '' }}</template>
          · {{ dateTime(m.createdAt) }}
          <v-chip v-if="m.alternativeId && altNames?.[m.alternativeId]" size="x-small" variant="tonal" color="secondary" prepend-icon="mdi-source-branch" class="ml-1" data-testid="ws-message-alt">{{ altNames[m.alternativeId] }}</v-chip>
        </div>
        <!-- 1.100.0: the AI's reply is Markdown (code, tables), drawn without links; a person's message is plain text. -->
        <div v-if="m.authorKind === 'ai'" class="ws-msg__body ws-msg__body--md text-body-2"><MarkdownView :source="m.text" :links="false" /></div>
        <div v-else class="ws-msg__body ws-msg__body--plain text-body-2">{{ m.text }}</div>
        <div v-if="m.authorKind === 'ai' && (m.steps.length || m.versionN)" class="ws-msg__foot">
          <button v-if="m.steps.length" type="button" class="ws-msg__steps text-caption" :aria-expanded="opened.has(m.id)" @click="toggle(m.id)">
            <v-icon icon="mdi-format-list-checks" size="14" aria-hidden="true" />{{ t('workspace.chat.steps', { n: m.steps.length }) }}
          </button>
          <v-btn v-if="m.versionN" size="x-small" variant="tonal" color="primary" prepend-icon="mdi-source-branch" data-testid="ws-message-version" @click="emit('version', m.versionN)">
            {{ t('workspace.chat.madeVersion', { n: m.versionN }) }}
          </v-btn>
        </div>
        <ul v-if="opened.has(m.id)" class="ws-msg__step-list text-caption">
          <li v-for="(s, i) in m.steps" :key="i" :title="s.label" data-testid="ws-step"><v-icon icon="mdi-check" size="12" color="success" aria-hidden="true" /><span class="ws-step__label">{{ shortStepLabel(s.label) }}</span></li>
        </ul>
      </div>
      <div v-if="busy" class="ws-msg ws-msg--ai ws-msg--working" data-testid="ws-working">
        <div class="ws-msg__meta text-caption"><v-icon icon="mdi-creation-outline" size="12" color="ai" aria-hidden="true" /> AI · {{ t('workspace.chat.working') }}</div>
        <ul class="ws-msg__step-list text-caption">
          <li v-for="(s, i) in working" :key="i" :title="s.label" data-testid="ws-step">
            <v-icon :icon="s.status === 'running' ? 'mdi-dots-horizontal' : 'mdi-check'" size="12" :color="s.status === 'running' ? 'ai' : 'success'" aria-hidden="true" /><span class="ws-step__label">{{ shortStepLabel(s.label) }}</span>
          </li>
          <li v-if="!working.length"><v-progress-circular indeterminate size="10" width="2" color="ai" class="mr-1" />{{ t('workspace.chat.thinking') }}</li>
        </ul>
        <span class="sr-only">{{ lastStep ?? t('workspace.chat.thinking') }}</span>
      </div>
    </div>
    <footer class="ws-chat__foot">
      <v-alert v-if="error" type="warning" variant="tonal" density="compact" class="mb-2" data-testid="ws-chat-error">{{ error }}</v-alert>
      <v-alert v-if="closedKey" type="info" variant="tonal" density="compact" data-testid="ws-chat-closed">{{ t(closedKey) }}</v-alert>
      <div v-if="queue.length" class="ws-chat__queue" data-testid="ws-queue">
        <div class="ws-chat__queue-head text-caption">
          <span class="ws-chat__queue-title">{{ t('workspace.chat.queued.title', { n: queue.length }) }}</span>
          <span v-if="holdKey" class="ws-chat__queue-hold" data-testid="ws-queue-hold">{{ t(holdKey) }}</span>
          <v-btn v-if="held && !busy && !undoing && canSendNow" size="x-small" variant="tonal" color="primary" data-testid="ws-queue-resume" @click="resume">{{ t('workspace.chat.queued.resume') }}</v-btn>
        </div>
        <div v-for="q in queue" :key="q.id" class="ws-chat__queued" data-testid="ws-queued">
          <template v-if="editingId === q.id">
            <v-text-field
              v-model="editText"
              hide-details
              maxlength="4000"
              :aria-label="t('workspace.chat.queued.edit')"
              class="ws-chat__queued-edit"
              data-testid="ws-queued-edit-input"
              @keydown.enter.exact.prevent="saveEdit(q)"
              @keydown.esc.prevent="cancelEdit"
            />
            <v-btn icon="mdi-check" size="x-small" variant="text" color="primary" :disabled="!editText.trim()" :aria-label="t('workspace.chat.queued.save')" :title="t('workspace.chat.queued.save')" data-testid="ws-queued-save" @click="saveEdit(q)" />
            <v-btn icon="mdi-close" size="x-small" variant="text" :aria-label="t('workspace.chat.queued.cancel')" :title="t('workspace.chat.queued.cancel')" data-testid="ws-queued-cancel" @click="cancelEdit" />
          </template>
          <template v-else>
            <v-chip size="x-small" color="secondary" variant="tonal" data-testid="ws-queued-label">{{ t('workspace.chat.queued.label') }}</v-chip>
            <span class="ws-chat__queued-text text-body-2">{{ q.text }}</span>
            <v-btn icon="mdi-pencil-outline" size="x-small" variant="text" :aria-label="t('workspace.chat.queued.edit')" :title="t('workspace.chat.queued.edit')" data-testid="ws-queued-edit" @click="startEdit(q)" />
            <v-btn icon="mdi-close" size="x-small" variant="text" :aria-label="t('workspace.chat.queued.remove')" :title="t('workspace.chat.queued.remove')" data-testid="ws-queued-remove" @click="removeQueued(q.id)" />
          </template>
        </div>
      </div>
      <template v-if="!closedKey">
        <div v-if="!messages.length" class="ws-chat__suggest">
          <v-chip v-for="s in suggestions" :key="s" size="small" variant="outlined" :disabled="busy" @click="send(s)">{{ s }}</v-chip>
        </div>
        <form ref="formEl" class="ws-chat__form" @submit.prevent="send()">
          <v-textarea
            v-model="text"
            :readonly="undoing"
            :placeholder="t(k('placeholder'))"
            :aria-label="t(k('placeholder'))"
            rows="2"
            auto-grow
            max-rows="6"
            hide-details
            maxlength="4000"
            data-testid="ws-input"
            @keydown.enter.exact.prevent="send()"
          />
          <v-menu v-if="people?.length" location="top">
            <template #activator="{ props: mp }">
              <v-btn v-bind="mp" icon="mdi-at" variant="text" size="small" :aria-label="t('workspace.team.mentionHint')" :title="t('workspace.team.mentionHint')" data-testid="ws-mention" />
            </template>
            <v-list density="compact" data-testid="ws-mention-list">
              <v-list-subheader>{{ t('workspace.team.mention') }}</v-list-subheader>
              <v-list-item v-for="p in people" :key="p.personId" :title="p.name" @click="mention(p)">
                <template #prepend><span class="ws-msg__dot ws-msg__dot--lg" :style="{ background: teamColour(p.personId) }">{{ initials(p.name) }}</span></template>
              </v-list-item>
            </v-list>
          </v-menu>
          <v-btn
            v-if="busy && canStop !== false"
            type="button"
            icon="mdi-stop"
            color="primary"
            variant="flat"
            size="small"
            :loading="stopping"
            :aria-label="t('workspace.chat.stop')"
            :title="t('workspace.chat.stop')"
            data-testid="ws-stop"
            @click="stop"
          />
          <v-btn
            v-else-if="!busy && canUndo"
            type="button"
            icon="mdi-undo-variant"
            color="primary"
            variant="tonal"
            size="small"
            :loading="undoing"
            :disabled="!!text.trim()"
            :aria-label="t('workspace.chat.undo')"
            :title="t('workspace.chat.undoHint')"
            data-testid="ws-undo"
            @click="undo"
          />
          <v-btn type="submit" icon="mdi-send" color="primary" variant="flat" size="small" :disabled="!text.trim()" :aria-label="t('workspace.chat.send')" data-testid="ws-send" />
        </form>
        <p class="ws-chat__note text-caption text-medium-emphasis">
          <span>{{ t('workspace.chat.lookupFirst') }}</span>
          <span data-testid="ws-turns-left">{{ t('workspace.chat.turnsLeft', { n: ai.turnsLeft }) }}</span>
        </p>
      </template>
    </footer>
  </section>
</template>

<style scoped>
.ws-chat { display: flex; flex-direction: column; min-height: 0; height: 100%; background: rgb(var(--v-theme-surface)); }
.ws-chat__head { display: flex; align-items: center; gap: 8px; padding: 14px 16px; border-bottom: 1px solid rgb(var(--v-theme-on-surface), 0.08); }
.ws-chat__head h2 { margin: 0; }
.ws-chat__list { flex: 1; overflow-y: auto; overflow-x: hidden; padding: 12px 16px; display: flex; flex-direction: column; gap: 12px; min-height: 0; }
/* 1.100.0: nothing in a message is wider than the panel: long words and paths wrap, code and tables scroll inside. */
.ws-msg { max-width: 92%; min-width: 0; }
.ws-msg--person { align-self: flex-end; }
.ws-msg--person .ws-msg__meta { text-align: right; }
.ws-msg__meta { color: rgb(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); margin-bottom: 4px; display: flex; align-items: center; gap: 4px; }
.ws-msg--person .ws-msg__meta { justify-content: flex-end; }
.ws-msg__dot { display: inline-flex; align-items: center; justify-content: center; width: 16px; height: 16px; border-radius: 50%; color: #fff; font-size: 9px; font-weight: 600; margin-right: 2px; }
.ws-msg__dot--lg { width: 24px; height: 24px; font-size: 11px; margin-right: 10px; }
.ws-msg__body { padding: 10px 12px; border-radius: 10px; border: 1px solid rgb(var(--v-theme-on-surface), 0.1); min-width: 0; overflow-wrap: anywhere; }
.ws-msg__body--plain { white-space: pre-wrap; }
.ws-msg__body--md :deep(.markdown-view) { font-size: inherit; line-height: 1.6; }
.ws-msg__body--md :deep(.markdown-view > :last-child) { margin-bottom: 0; }
.ws-msg__body--md :deep(pre) { max-width: 100%; overflow-x: auto; white-space: pre; font-size: 12px; line-height: 1.5; background: #F3F6FA; border: 1px solid rgba(26, 36, 51, 0.08); border-radius: 6px; }
.ws-msg__body--md :deep(pre code) { overflow-wrap: normal; }
.ws-msg__body--md :deep(table) { display: block; max-width: 100%; overflow-x: auto; font-size: 12px; margin-bottom: 0.75rem; }
.ws-msg__body--md :deep(th), .ws-msg__body--md :deep(td) { white-space: nowrap; }
.ws-msg__body--md :deep(code) { font-size: 0.9em; }
.ws-msg--person .ws-msg__body { background: rgb(var(--v-theme-primary-soft)); border-color: transparent; }
.ws-msg__foot { display: flex; align-items: center; gap: 8px; margin-top: 6px; flex-wrap: wrap; }
.ws-msg__steps { display: inline-flex; align-items: center; gap: 4px; color: rgb(var(--v-theme-on-surface), 0.7); background: none; border: 0; cursor: pointer; padding: 0; }
.ws-msg__step-list { list-style: none; padding: 8px 10px; margin: 6px 0 0; border: 1px dashed rgb(var(--v-theme-on-surface), 0.15); border-radius: 8px; display: grid; grid-template-columns: minmax(0, 1fr); gap: 4px; min-width: 0; }
.ws-msg__step-list li { display: flex; align-items: baseline; gap: 4px; min-width: 0; }
.ws-step__label { min-width: 0; overflow-wrap: anywhere; }
.ws-msg--working .ws-msg__step-list { margin-top: 0; }
.ws-chat__foot { padding: 12px 16px; border-top: 1px solid rgb(var(--v-theme-on-surface), 0.08); }
.ws-chat__suggest { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
.ws-chat__form { display: flex; align-items: flex-end; gap: 8px; }
.ws-chat__note { display: flex; justify-content: space-between; gap: 8px; margin: 6px 0 0; }
.ws-chat__queue { display: flex; flex-direction: column; gap: 4px; margin-bottom: 8px; }
.ws-chat__queue-head { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 8px; color: rgb(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.ws-chat__queue-hold { color: rgb(var(--v-theme-primary)); }
.ws-chat__queued { display: flex; align-items: center; gap: 6px; min-width: 0; padding: 4px 6px; border: 1px solid rgb(var(--v-theme-on-surface), 0.12); border-radius: 8px; background: rgb(var(--v-theme-surface-light)); }
.ws-chat__queued-text { flex: 1; min-width: 0; overflow-wrap: anywhere; white-space: pre-wrap; }
.ws-chat__queued-edit { flex: 1; min-width: 0; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
</style>
