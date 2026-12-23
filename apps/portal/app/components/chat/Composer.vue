<script setup lang="ts">
import type { Attachment, ComposerInfo, Message } from '@yoda/shared'
import { chipToken, extensionLabel, insertToken, isImageType, removeAttachmentRef, segments } from '~/utils/composer'

/**
 * The chat input (every chat with the secretary): one rounded card. Attachments (pasted, dropped or picked) show
 * as numbered thumbnails above the text, and the text refers to them with chips (`[รูป #1]`) inserted at the
 * caret. The toolbar: + to attach, a shield that keeps this message's files from the AI, the thread's project as a
 * context chip, and a round send button that turns into stop while the secretary answers. Enter sends,
 * Shift+Enter adds a line; the box grows with the text. Chips are drawn by a mirror behind a transparent textarea,
 * so typing (Thai input methods included) stays a plain textarea.
 */
const props = defineProps<{
  conversationId: string
  /** The secretary is answering this person: the send button becomes stop. */
  answering?: boolean
  /** 1.117.7: the caller's latest prompt id, when it can be taken back and edited again. */
  undoMessageId?: string | null
  info?: ComposerInfo | null
  /** The thread's name for the context chip when it has no project (e.g. "My assistant"). */
  contextLabel?: string
}>()
const emit = defineEmits<{ sent: [message: Message]; stop: []; undone: [] }>()
const { t, locale } = useI18n()
const api = useApi()
const { uploadToConversation, fetchBlob } = useUpload()

type Item = { key: number; attachment: Attachment | null; name: string; type: string; preview: string | null; failed: boolean }

const text = ref('')
const items = ref<Item[]>([])
/** Files of this message are kept from the AI (the shield). */
const keepFromAi = ref(false)
const busy = ref(false)
const stopping = ref(false)
const undoing = ref(false)
const error = ref('')
const dragging = ref(false)
const fileInput = ref<HTMLInputElement | null>(null)
const area = ref<HTMLTextAreaElement | null>(null)
const mirror = ref<HTMLElement | null>(null)
let nextKey = 1

function reset() {
  for (const i of items.value) if (i.preview) URL.revokeObjectURL(i.preview)
  text.value = ''
  items.value = []
  keepFromAi.value = false
  error.value = ''
}
// A draft belongs to its conversation.
watch(() => props.conversationId, reset)
onBeforeUnmount(() => {
  for (const i of items.value) if (i.preview) URL.revokeObjectURL(i.preview)
})

const uploading = computed(() => items.value.some(i => !i.attachment && !i.failed))
const ready = computed(() => items.value.filter(i => i.attachment))
const pieces = computed(() => segments(text.value))
const imagesUnread = computed(() => props.info?.images === false && items.value.some(i => isImageType(i.type)) && !keepFromAi.value)
const canSend = computed(() => !busy.value && !undoing.value && !uploading.value && text.value.trim().length > 0)
/** Text or files not sent yet: undo would replace them, so it waits until they are sent or cleared. */
const hasDraft = computed(() => text.value.trim().length > 0 || items.value.length > 0)
const contextName = computed(() => props.info?.project?.name ?? props.contextLabel ?? '')

async function addFiles(files: File[]) {
  const cid = props.conversationId
  error.value = ''
  for (const f of files) {
    const n = items.value.length + 1
    const image = isImageType(f.type)
    const item: Item = reactive({ key: nextKey++, attachment: null, name: f.name || (image ? 'image.png' : 'file'), type: f.type, preview: image ? URL.createObjectURL(f) : null, failed: false })
    items.value.push(item)
    insertChip(image ? 'image' : 'file', n)
    try {
      const a = await uploadToConversation(cid, f, { noAi: keepFromAi.value })
      if (cid === props.conversationId) item.attachment = a
    } catch (e) {
      if (cid !== props.conversationId) return
      item.failed = true
      error.value = t((e as { key?: string }).key ?? 'errors.generic')
      remove(item)
    }
  }
}

function insertChip(kind: 'image' | 'file', n: number) {
  const el = area.value
  const pos = el && document.activeElement === el ? el.selectionStart : text.value.length
  const out = insertToken(text.value, pos, chipToken(kind, n, locale.value))
  text.value = out.text
  void nextTick(() => {
    if (el && document.activeElement === el) el.setSelectionRange(out.caret, out.caret)
    grow()
  })
}

function remove(item: Item) {
  const n = items.value.indexOf(item) + 1
  if (!n) return
  if (item.preview) URL.revokeObjectURL(item.preview)
  items.value.splice(n - 1, 1)
  text.value = removeAttachmentRef(text.value, n)
  void nextTick(grow)
}

/** The shield: this message's files (also the ones already attached) are kept from the AI, or not. */
async function toggleAi() {
  keepFromAi.value = !keepFromAi.value
  const cid = props.conversationId
  for (const i of ready.value) {
    try {
      i.attachment = await api<Attachment>(`/conversations/${cid}/attachments/${i.attachment!.id}`, { method: 'PATCH', body: { noAi: keepFromAi.value } })
    } catch (e) {
      error.value = t(errorKey(e))
    }
  }
}

function onPaste(e: ClipboardEvent) {
  const files = [...(e.clipboardData?.files ?? [])]
  if (files.length) {
    e.preventDefault()
    void addFiles(files)
  }
}
function onDrop(e: DragEvent) {
  dragging.value = false
  void addFiles([...(e.dataTransfer?.files ?? [])])
}
function onPick(e: Event) {
  const input = e.target as HTMLInputElement
  void addFiles([...(input.files ?? [])])
  input.value = ''
}

/** The textarea's height follows the mirror (up to its max, then it scrolls). */
function grow() {
  const el = area.value
  const m = mirror.value
  if (!el || !m) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, 200)}px`
  m.style.height = el.style.height
  m.scrollTop = el.scrollTop
}
watch(text, () => void nextTick(grow))
onMounted(grow)

async function send() {
  if (!canSend.value) return
  const cid = props.conversationId
  busy.value = true
  error.value = ''
  try {
    const message = await api<Message>(`/conversations/${cid}/messages`, {
      method: 'POST',
      body: { text: text.value.trim(), attachmentIds: ready.value.map(i => i.attachment!.id) },
    })
    if (cid === props.conversationId) reset()
    emit('sent', message)
  } catch (e) {
    if (cid === props.conversationId) error.value = errorKey(e) === 'errors.generic' ? t('chat.sendFailed') : t(errorKey(e))
  } finally {
    busy.value = false
  }
}

async function stop() {
  if (stopping.value) return
  stopping.value = true
  try {
    await api(`/conversations/${props.conversationId}/stop`, { method: 'POST' })
    emit('stop')
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    stopping.value = false
  }
}

/** Puts a taken-back prompt (its text and already uploaded files) back in the box, chips and all, and focuses it. */
async function restore(value: string, attachments: Attachment[] = []) {
  const cid = props.conversationId
  for (const i of items.value) if (i.preview) URL.revokeObjectURL(i.preview)
  error.value = ''
  keepFromAi.value = attachments.some((a) => a.noAi)
  items.value = attachments.map((a) => {
    const item: Item = reactive({ key: nextKey++, attachment: a, name: a.fileName, type: a.contentType, preview: null, failed: false })
    if (isImageType(a.contentType)) {
      void fetchBlob(a.id)
        .then((blob) => {
          if (cid !== props.conversationId || !items.value.includes(item)) return
          item.preview = URL.createObjectURL(blob)
        })
        .catch(() => {})
    }
    return item
  })
  text.value = value
  await nextTick()
  grow()
  const el = area.value
  if (el) {
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }
}

async function undo() {
  const messageId = props.undoMessageId
  if (!messageId || undoing.value || hasDraft.value) return
  const cid = props.conversationId
  undoing.value = true
  error.value = ''
  try {
    const r = await api<{ messageId: string; text: string; attachments?: Attachment[] }>(`/conversations/${cid}/undo`, { method: 'POST', body: { messageId } })
    if (cid === props.conversationId) {
      await restore(r.text, r.attachments ?? [])
      emit('undone')
    }
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    undoing.value = false
  }
}

defineExpose({ restore })

function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault()
    void send()
  }
}
</script>

<template>
  <div class="composer-wrap" data-testid="composer">
    <v-alert v-if="error" type="error" density="compact" variant="tonal" class="mb-2" closable data-testid="composer-error" @click:close="error = ''">{{ error }}</v-alert>
    <div
      class="composer"
      :class="{ 'composer--drag': dragging }"
      @dragover.prevent="dragging = true"
      @dragleave="dragging = false"
      @drop.prevent="onDrop"
    >
      <div v-if="items.length" class="thumbs" data-testid="composer-thumbs">
        <div
          v-for="(item, i) in items"
          :key="item.key"
          class="thumb"
          :class="{ 'thumb--loading': !item.attachment }"
          :title="item.name"
          data-testid="pending-attachment"
        >
          <img v-if="item.preview" :src="item.preview" :alt="item.name" class="thumb__img">
          <div v-else class="thumb__file"><v-icon icon="mdi-file-document-outline" size="20" aria-hidden="true" /><span>{{ extensionLabel(item.name) }}</span></div>
          <span class="thumb__n">#{{ i + 1 }}</span>
          <v-icon v-if="keepFromAi || item.attachment?.noAi" class="thumb__shield" icon="mdi-shield-lock" size="14" :aria-label="t('chat.composer.notToAi')" />
          <v-progress-circular v-if="!item.attachment" class="thumb__spin" indeterminate size="18" width="2" color="primary" />
          <button type="button" class="thumb__x" :aria-label="t('chat.composer.remove', { n: i + 1 })" data-testid="remove-attachment" @click="remove(item)">
            <v-icon icon="mdi-close" size="14" aria-hidden="true" />
          </button>
        </div>
      </div>
      <div v-if="imagesUnread" class="note" data-testid="composer-no-images"><v-icon icon="mdi-information-outline" size="14" aria-hidden="true" />{{ t('chat.composer.imagesUnread') }}</div>
      <div v-if="info?.noAi" class="note" data-testid="composer-no-ai"><v-icon icon="mdi-shield-lock-outline" size="14" aria-hidden="true" />{{ t('chat.composer.projectNoAi') }}</div>

      <div class="field">
        <div ref="mirror" class="field__mirror" aria-hidden="true"><template v-for="(p, i) in pieces" :key="i"><span v-if="'chip' in p" class="chip" :class="`chip--${p.kind}`">{{ p.chip }}</span><template v-else>{{ p.text }}</template></template>{{ '​' }}</div>
        <textarea
          ref="area"
          v-model="text"
          class="field__input"
          rows="1"
          :readonly="undoing"
          :placeholder="t('chat.placeholder')"
          :aria-label="t('chat.placeholder')"
          data-testid="composer-text"
          @keydown="onKeydown"
          @paste="onPaste"
          @scroll="mirror && (mirror.scrollTop = ($event.target as HTMLElement).scrollTop)"
        />
      </div>

      <div class="toolbar">
        <input ref="fileInput" type="file" hidden multiple data-testid="file-input" @change="onPick">
        <v-btn icon variant="text" size="small" :aria-label="t('chat.attach')" :title="t('chat.attach')" data-testid="composer-attach" @click="fileInput?.click()">
          <v-icon icon="mdi-plus" />
        </v-btn>
        <v-btn
          icon
          variant="text"
          size="small"
          :color="keepFromAi ? 'warning' : undefined"
          :aria-pressed="keepFromAi"
          :aria-label="t('chat.composer.keepFromAi')"
          :title="keepFromAi ? t('chat.composer.keptFromAi') : t('chat.composer.keepFromAi')"
          data-testid="composer-no-ai-toggle"
          @click="toggleAi"
        >
          <v-icon :icon="keepFromAi ? 'mdi-shield-lock' : 'mdi-shield-outline'" />
        </v-btn>
        <span v-if="contextName" class="context" :title="contextName" data-testid="composer-context">
          <v-icon :icon="info?.project ? 'mdi-folder-outline' : 'mdi-robot-outline'" size="14" aria-hidden="true" />{{ contextName }}
        </span>
        <v-spacer />
        <span class="hint text-caption">{{ t('chat.enterHint') }}</span>
        <v-btn
          v-if="!answering && undoMessageId"
          icon
          color="primary"
          variant="tonal"
          size="small"
          class="round"
          :loading="undoing"
          :disabled="hasDraft"
          :aria-label="t('chat.composer.undo')"
          :title="t('chat.composer.undoHint')"
          data-testid="composer-undo"
          @click="undo"
        >
          <v-icon icon="mdi-undo-variant" />
        </v-btn>
        <v-btn
          v-if="answering"
          icon
          color="primary"
          variant="flat"
          size="small"
          class="round"
          :loading="stopping"
          :aria-label="t('chat.composer.stop')"
          :title="t('chat.composer.stop')"
          data-testid="composer-stop"
          @click="stop"
        >
          <v-icon icon="mdi-stop" />
        </v-btn>
        <v-btn
          v-else
          icon
          color="primary"
          :variant="canSend ? 'flat' : 'tonal'"
          size="small"
          class="round"
          :aria-disabled="!canSend"
          :loading="busy"
          :aria-label="t('chat.send')"
          :title="t('chat.send')"
          data-testid="composer-send"
          @click="send"
        >
          <v-icon icon="mdi-arrow-up" />
        </v-btn>
      </div>
    </div>
  </div>
</template>

<style scoped>
.composer-wrap { padding: 8px 12px 12px; background: rgb(var(--v-theme-background)); }
.composer {
  border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 14px;
  background: rgb(var(--v-theme-surface)); padding: 8px 8px 4px; transition: border-color .15s, box-shadow .15s;
}
.composer:focus-within { border-color: rgb(var(--v-theme-primary)); box-shadow: 0 0 0 3px rgba(var(--v-theme-primary), .12); }
.composer--drag { outline: 2px dashed rgb(var(--v-theme-primary)); outline-offset: 2px; }

.thumbs { display: flex; flex-wrap: wrap; gap: 8px; padding: 4px 4px 8px; }
.thumb {
  position: relative; width: 64px; height: 64px; border-radius: 8px; overflow: hidden; flex: none;
  border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); background: rgb(var(--v-theme-background));
}
.thumb--loading .thumb__img { opacity: .5; }
.thumb__img { width: 100%; height: 100%; object-fit: cover; display: block; }
.thumb__file { height: 100%; padding-bottom: 14px; box-sizing: border-box; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; font-size: .625rem; font-weight: 600; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.thumb__n {
  position: absolute; left: 4px; bottom: 4px; padding: 0 4px; border-radius: 4px; font-size: .6875rem; font-weight: 600; line-height: 16px;
  background: rgba(var(--v-theme-surface), .92); color: rgb(var(--v-theme-on-surface));
}
.thumb__shield { position: absolute; right: 4px; bottom: 4px; color: rgb(var(--v-theme-warning)); background: rgba(var(--v-theme-surface), .92); border-radius: 4px; }
.thumb__spin { position: absolute; inset: 0; margin: auto; }
.thumb__x {
  position: absolute; top: 3px; right: 3px; width: 20px; height: 20px; border-radius: 50%; display: inline-flex; align-items: center; justify-content: center;
  background: rgba(var(--v-theme-on-surface), .7); color: rgb(var(--v-theme-surface)); cursor: pointer;
}
.thumb__x:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 1px; }

.note { display: flex; align-items: center; gap: 4px; padding: 0 6px 6px; font-size: .75rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }

/* The mirror and the textarea share every metric, so a chip sits exactly under its token. */
.field { position: relative; }
.field__mirror, .field__input {
  font: inherit; font-size: 1rem; line-height: 1.5; letter-spacing: normal; padding: 4px 6px; margin: 0; border: 0;
  white-space: pre-wrap; overflow-wrap: anywhere; word-break: normal; box-sizing: border-box; width: 100%;
}
.field__mirror { position: absolute; inset: 0; overflow: hidden; color: rgb(var(--v-theme-on-surface)); pointer-events: none; }
.field__input {
  position: relative; display: block; resize: none; outline: none; background: transparent; min-height: 32px; max-height: 200px; overflow-y: auto;
  color: transparent; caret-color: rgb(var(--v-theme-on-surface));
}
.field__input::placeholder { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.field__input::selection { color: transparent; background: rgba(var(--v-theme-primary), .25); }
/* No padding (it would move the text): the box-shadow makes the chip's room. */
.chip { border-radius: 4px; background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-primary)); box-shadow: 0 0 0 2px rgb(var(--v-theme-primary-soft)); font-weight: 500; }

.toolbar { display: flex; align-items: center; gap: 2px; padding-top: 2px; min-width: 0; }
.context {
  display: inline-flex; align-items: center; gap: 4px; min-width: 0; max-width: 40%; margin-left: 4px; padding: 0 8px; height: 24px; border-radius: 12px;
  font-size: .75rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity));
  border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); overflow: hidden; white-space: nowrap; text-overflow: ellipsis;
}
.hint { margin-right: 8px; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); white-space: nowrap; }
@media (max-width: 767px) { .hint { display: none; } }
.round { border-radius: 50% !important; }
</style>
