<script setup lang="ts">
import { isImageArtifact, type AgentArtifact, type AgentTask, type ArtifactComment } from '@yoda/shared'
import { agentErrorText } from '~/utils/agentTasks'
import { mockupScreens } from '~/utils/mockups'

/**
 * A UI mockup's screenshots (1.52) as a gallery: desktop and phone side by side per screen. A picture opens large with
 * its comments; reviewers comment per image while the result is shown. "แก้ตามคอมเมนต์" sends the open comments (and a
 * note) back to the same runner and session as a new round; a kept mockup can be saved to knowledge as the screen spec.
 */
const props = defineProps<{ task: AgentTask; canDecide: boolean }>()
const emit = defineEmits<{ changed: []; revised: [] }>()

const { t, te } = useI18n()
const api = useApi()
const { fetchBlob } = useUpload()
const { relative } = useDateFormat()
const urls = ref<Record<string, string>>({})
const comments = ref<ArtifactComment[]>([])
const viewing = ref<AgentArtifact | null>(null)
const viewOpen = computed({ get: () => !!viewing.value, set: (v: boolean) => { if (!v) viewing.value = null } })
const draft = ref('')
const note = ref('')
const reviseOpen = ref(false)
const busy = ref(false)
const error = ref('')
const savedSpec = ref(false)

const images = computed(() => (props.task.artifacts ?? []).filter(a => isImageArtifact(a.format)))
const screens = computed(() => mockupScreens(images.value))
const canComment = computed(() => props.task.state === 'submitted' || props.task.state === 'accepted')
const openComments = computed(() => comments.value.filter(c => !c.addressedBy))
const commentsOf = (id: string) => comments.value.filter(c => c.attachmentId === id)

async function loadImages() {
  for (const a of images.value) {
    if (urls.value[a.id]) continue
    try {
      const blob = await fetchBlob(a.id)
      urls.value = { ...urls.value, [a.id]: URL.createObjectURL(new Blob([blob], { type: a.format === 'png' ? 'image/png' : 'image/svg+xml' })) }
    } catch {
      // The tile shows its title only.
    }
  }
}
async function loadComments() {
  try {
    comments.value = await api<ArtifactComment[]>(`/agent-tasks/${props.task.id}/artifact-comments`)
  } catch (e) {
    error.value = agentErrorText(e, t, te)
  }
}
watch(() => props.task.artifacts.map(a => a.id).join(','), () => { void loadImages() }, { immediate: true })
watch(() => [props.task.id, props.task.commentCount, props.task.state], () => { void loadComments() }, { immediate: true })
onBeforeUnmount(() => Object.values(urls.value).forEach(u => URL.revokeObjectURL(u)))

async function addComment() {
  if (!viewing.value || !draft.value.trim()) return
  busy.value = true
  error.value = ''
  try {
    const c = await api<ArtifactComment>(`/agent-tasks/${props.task.id}/artifact-comments`, { method: 'POST', body: { attachmentId: viewing.value.id, body: draft.value.trim() } })
    comments.value = [...comments.value, c]
    draft.value = ''
  } catch (e) {
    error.value = agentErrorText(e, t, te)
  } finally {
    busy.value = false
  }
}
async function removeComment(c: ArtifactComment) {
  try {
    await api(`/artifact-comments/${c.id}`, { method: 'DELETE' })
    comments.value = comments.value.filter(x => x.id !== c.id)
  } catch (e) {
    error.value = agentErrorText(e, t, te)
  }
}
async function revise() {
  busy.value = true
  error.value = ''
  try {
    await api(`/agent-tasks/${props.task.id}/revise`, { method: 'POST', body: note.value.trim() ? { note: note.value.trim() } : {} })
    reviseOpen.value = false
    note.value = ''
    emit('revised')
  } catch (e) {
    error.value = agentErrorText(e, t, te)
  } finally {
    busy.value = false
  }
}
async function saveSpec() {
  busy.value = true
  error.value = ''
  try {
    await api(`/agent-tasks/${props.task.id}/save-spec`, { method: 'POST' })
    savedSpec.value = true
    emit('changed')
  } catch (e) {
    error.value = agentErrorText(e, t, te)
  } finally {
    busy.value = false
  }
}
const { me } = useMe()
</script>

<template>
  <section class="mockup" data-testid="mockup-gallery" :aria-label="t('agentTasks.mockup.gallery')">
    <h3 class="agent-card__label">{{ t('agentTasks.mockup.gallery') }}</h3>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-2" closable @click:close="error = ''">{{ error }}</v-alert>
    <p v-if="!images.length" class="text-caption text-medium-emphasis mb-1" data-testid="mockup-empty">{{ t('agentTasks.mockup.none') }}</p>
    <div v-for="s in screens" :key="s.key" class="mockup__screen" data-testid="mockup-screen">
      <p class="text-body-2 font-weight-medium mb-1">{{ s.title }}</p>
      <div class="mockup__row">
        <button
          v-for="a in s.images"
          :key="a.id"
          type="button"
          class="mockup__tile"
          :class="{ 'mockup__tile--phone': a.fileName.endsWith('-phone.png') }"
          :aria-label="t('agentTasks.mockup.open', { title: a.title })"
          data-testid="mockup-tile"
          @click="viewing = a"
        >
          <img v-if="urls[a.id]" :src="urls[a.id]" :alt="a.title" loading="lazy">
          <span v-else class="mockup__placeholder text-caption">{{ a.title }}</span>
          <span v-if="commentsOf(a.id).length" class="mockup__badge" data-testid="mockup-badge">
            <v-icon icon="mdi-comment-outline" size="12" aria-hidden="true" /> {{ commentsOf(a.id).length }}
          </span>
        </button>
      </div>
    </div>
    <p class="text-caption text-medium-emphasis mb-1">{{ t('agentTasks.mockup.syntheticNote') }}</p>
    <div v-if="canDecide" class="d-flex flex-wrap ga-2 justify-end">
      <v-btn
        v-if="task.state === 'submitted' && !task.revisionInProgress"
        variant="outlined"
        size="small"
        color="primary"
        prepend-icon="mdi-comment-edit-outline"
        :disabled="busy"
        data-testid="mockup-revise-open"
        @click="reviseOpen = true"
      >{{ t('agentTasks.mockup.revise', { n: openComments.length }) }}</v-btn>
      <v-btn
        v-if="task.state === 'accepted' && !savedSpec"
        variant="outlined"
        size="small"
        color="primary"
        prepend-icon="mdi-book-plus-outline"
        :loading="busy"
        data-testid="mockup-save-spec"
        @click="saveSpec"
      >{{ t('agentTasks.mockup.saveSpec') }}</v-btn>
      <span v-if="savedSpec" class="text-caption text-success" data-testid="mockup-spec-saved">{{ t('agentTasks.mockup.specSaved') }}</span>
    </div>

    <AppDialog v-model="viewOpen" size="editor" :title="viewing?.title ?? ''" scrollable data-testid="mockup-viewer">
      <div v-if="viewing" class="mockup__viewer">
        <div class="mockup__big">
          <img v-if="urls[viewing.id]" :src="urls[viewing.id]" :alt="viewing.title">
        </div>
        <aside class="mockup__comments" :aria-label="t('agentTasks.mockup.comments')">
          <h4 class="text-subtitle-2 mb-2">{{ t('agentTasks.mockup.comments') }}</h4>
          <p v-if="!commentsOf(viewing.id).length" class="text-caption text-medium-emphasis">{{ t('agentTasks.mockup.noComments') }}</p>
          <ul class="mockup__list">
            <li v-for="c in commentsOf(viewing.id)" :key="c.id" data-testid="mockup-comment" :class="{ 'mockup__done': c.addressedBy }">
              <p class="text-body-2 mb-0">{{ c.body }}</p>
              <span class="text-caption text-medium-emphasis">
                {{ c.authorName }} · {{ relative(c.createdAt) }}<template v-if="c.addressedBy"> · {{ t('agentTasks.mockup.addressed') }}</template>
              </span>
              <v-btn v-if="!c.addressedBy && c.authorId === me?.id" variant="text" size="x-small" color="error" @click="removeComment(c)">{{ t('common.delete') }}</v-btn>
            </li>
          </ul>
          <template v-if="canComment">
            <v-textarea v-model="draft" :label="t('agentTasks.mockup.addComment')" rows="2" auto-grow maxlength="2000" hide-details class="mb-2" data-testid="mockup-comment-input" />
            <v-btn color="primary" size="small" variant="flat" :loading="busy" :disabled="!draft.trim()" data-testid="mockup-comment-send" @click="addComment">{{ t('agentTasks.mockup.send') }}</v-btn>
          </template>
        </aside>
      </div>
      <template #actions>
        <v-btn variant="text" @click="viewing = null">{{ t('common.close') }}</v-btn>
      </template>
    </AppDialog>

    <AppDialog v-model="reviseOpen" size="form" :title="t('agentTasks.mockup.reviseTitle')" :busy="busy" data-testid="mockup-revise">
      <p class="text-body-2 mb-2">{{ t('agentTasks.mockup.reviseIntro', { n: openComments.length }) }}</p>
      <v-textarea v-model="note" :label="t('agentTasks.mockup.reviseNote')" rows="3" auto-grow maxlength="2000" data-testid="mockup-revise-note" />
      <template #actions>
        <v-btn variant="text" :disabled="busy" @click="reviseOpen = false">{{ t('common.cancel') }}</v-btn>
        <v-btn color="primary" variant="flat" :loading="busy" :disabled="!openComments.length && !note.trim()" data-testid="mockup-revise-send" @click="revise">{{ t('agentTasks.mockup.reviseSend') }}</v-btn>
      </template>
    </AppDialog>
  </section>
</template>

<style scoped>
.mockup { margin-top: 8px; }
.mockup__screen { margin-bottom: 12px; }
.mockup__row { display: flex; flex-wrap: wrap; gap: 8px; align-items: flex-start; }
.mockup__tile { position: relative; width: 240px; max-width: 100%; aspect-ratio: 16 / 10; overflow: hidden; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 6px; background: #fff; padding: 0; cursor: zoom-in; }
.mockup__tile--phone { width: 90px; aspect-ratio: 9 / 19.5; }
.mockup__tile:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 2px; }
.mockup__tile img { width: 100%; height: 100%; object-fit: cover; object-position: top; display: block; }
.mockup__placeholder { display: flex; align-items: center; justify-content: center; height: 100%; padding: 4px; color: #555; }
.mockup__badge { position: absolute; right: 4px; bottom: 4px; padding: 0 6px; border-radius: 10px; font-size: .75rem; background: rgb(var(--v-theme-primary)); color: rgb(var(--v-theme-on-primary)); }
.mockup__viewer { display: grid; grid-template-columns: minmax(0, 1fr) 280px; gap: 16px; }
.mockup__big { max-height: 75vh; overflow: auto; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 4px; background: #fff; }
.mockup__big img { width: 100%; height: auto; display: block; }
.mockup__list { list-style: none; padding: 0; margin: 0 0 8px; }
.mockup__list li { padding: 6px 0; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.mockup__done { opacity: .65; }
@media (max-width: 720px) { .mockup__viewer { grid-template-columns: 1fr; } }
</style>
