<script setup lang="ts">
import type { ReviewCommentList } from '@yoda/shared'

/**
 * D10 "ความเห็นจากการรีวิวโค้ด / Code review comments": comments people left on the item's merge request, with their
 * file and line. They never reach the AI on their own: a DEV, PM or the reviewer picks open ones and presses
 * "ส่งให้ AI แก้" (the code task goes back to the AI, on the runner that wrote it when it is online).
 */
const props = defineProps<{ workItemId: string }>()
const emit = defineEmits<{ sent: [] }>()

const { t } = useI18n()
const { dateTime } = useDateFormat()
const api = useApi()
const list = ref<ReviewCommentList | null>(null)
const picked = ref<string[]>([])
const note = ref('')
const error = ref('')
const done = ref('')
const busy = ref(false)
const showSent = ref(false)

const open = computed(() => list.value?.comments.filter(c => c.state === 'open') ?? [])
const sent = computed(() => list.value?.comments.filter(c => c.state !== 'open') ?? [])
const allPicked = computed(() => open.value.length > 0 && picked.value.length === open.value.length)
const where = (c: { path: string | null; line: number | null }) => (c.path ? `${c.path}${c.line ? `:${c.line}` : ''}` : t('reviewComments.general'))

let seq = 0
async function load() {
  const mine = ++seq
  try {
    const l = await api<ReviewCommentList>(`/work-items/${props.workItemId}/review-comments`)
    if (mine !== seq) return
    list.value = l
    // Keep only picks that are still open.
    picked.value = picked.value.filter(id => l.comments.some(c => c.id === id && c.state === 'open'))
    error.value = ''
  } catch (e) {
    if (mine === seq) error.value = t(errorKey(e))
  }
}

function toggleAll() {
  picked.value = allPicked.value ? [] : open.value.map(c => c.id)
}

async function send() {
  if (!picked.value.length) return
  error.value = ''
  done.value = ''
  busy.value = true
  try {
    const out = await api<{ taskId: string; sent: number }>(`/work-items/${props.workItemId}/review-comments/send`, {
      method: 'POST',
      body: { ids: picked.value, ...(note.value.trim() ? { note: note.value.trim() } : {}) },
    })
    done.value = t('reviewComments.sentDone', { n: out.sent })
    picked.value = []
    note.value = ''
    emit('sent')
    await load()
  } catch (e) {
    const reason = (e as { data?: { reason?: string } })?.data?.reason
    const message = reason ? t(`reviewComments.why.${reason}`) : t(errorKey(e))
    // Reload first (the list may have changed), then show why: a reload clears the error.
    await load()
    error.value = message
  } finally {
    busy.value = false
  }
}

defineExpose({ reload: load })
onMounted(load)
</script>

<template>
  <div v-if="list && list.comments.length" class="mt-3" data-testid="review-comments">
    <div class="d-flex align-center justify-space-between ga-2">
      <h3 class="rc-label mb-0">{{ t('reviewComments.title') }}</h3>
      <v-btn
        v-if="list.canSend && open.length > 1"
        size="x-small"
        variant="text"
        color="primary"
        data-testid="review-comments-all"
        @click="toggleAll"
      >{{ allPicked ? t('reviewComments.none') : t('reviewComments.all') }}</v-btn>
    </div>
    <p class="text-caption text-medium-emphasis mb-2">{{ t('reviewComments.hint') }}</p>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-2" data-testid="review-comments-error">{{ error }}</v-alert>
    <v-alert v-if="done" type="success" variant="tonal" density="compact" class="mb-2" data-testid="review-comments-done">{{ done }}</v-alert>

    <p v-if="!open.length" class="text-caption text-medium-emphasis mb-1" data-testid="review-comments-none-open">{{ t('reviewComments.noneOpen') }}</p>
    <div v-for="c in open" :key="c.id" class="rc-item" data-testid="review-comment">
      <v-checkbox-btn
        v-if="list.canSend"
        v-model="picked"
        :value="c.id"
        density="compact"
        class="rc-check"
        :aria-label="t('reviewComments.pick', { where: where(c) })"
        data-testid="review-comment-pick"
      />
      <div class="rc-body">
        <div class="text-caption text-medium-emphasis">
          <code class="rc-where">{{ where(c) }}</code> · {{ c.author }} · {{ dateTime(c.createdAt) }}
          <a v-if="c.url" :href="c.url" target="_blank" rel="noopener noreferrer" class="ml-1">{{ t('reviewComments.open') }}</a>
        </div>
        <div class="rc-text text-body-2">{{ c.body }}</div>
      </div>
    </div>

    <template v-if="list.canSend && open.length">
      <v-textarea
        v-model="note"
        :label="t('reviewComments.note')"
        rows="2"
        auto-grow
        counter="2000"
        maxlength="2000"
        density="compact"
        hide-details="auto"
        class="mt-2"
        data-testid="review-comments-note"
      />
      <div class="d-flex justify-end mt-2">
        <v-btn
          color="primary"
          variant="flat"
          size="small"
          prepend-icon="mdi-robot-outline"
          :disabled="!picked.length"
          :loading="busy"
          data-testid="review-comments-send"
          @click="send"
        >{{ t('reviewComments.send', { n: picked.length }) }}</v-btn>
      </div>
    </template>
    <p v-else-if="open.length && list.why" class="text-caption text-medium-emphasis mt-1 mb-0" data-testid="review-comments-why">{{ t(`reviewComments.why.${list.why}`) }}</p>

    <template v-if="sent.length">
      <v-btn size="x-small" variant="text" class="px-0 mt-1" :aria-expanded="showSent" data-testid="review-comments-show-sent" @click="showSent = !showSent">
        {{ showSent ? t('reviewComments.hideSent') : t('reviewComments.showSent', { n: sent.length }) }}
      </v-btn>
      <div v-if="showSent">
        <div v-for="c in sent" :key="c.id" class="rc-item rc-item--sent" data-testid="review-comment-sent">
          <div class="rc-body">
            <div class="text-caption text-medium-emphasis">
              <code class="rc-where">{{ where(c) }}</code> · {{ c.author }}
              · {{ c.sentByName ? t('reviewComments.sentBy', { name: c.sentByName }) : t('reviewComments.sentAuto') }}
            </div>
            <div class="rc-text text-body-2">{{ c.body }}</div>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<style scoped>
.rc-label { font-size: .75rem; font-weight: 500; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.rc-item { display: flex; align-items: flex-start; gap: 4px; padding: 6px 0; min-width: 0; }
.rc-item + .rc-item { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.rc-item--sent { opacity: .75; }
.rc-check { flex: 0 0 auto; margin-top: -4px; }
.rc-body { min-width: 0; flex: 1 1 auto; }
.rc-where { font-size: .75rem; overflow-wrap: anywhere; }
.rc-text { white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
