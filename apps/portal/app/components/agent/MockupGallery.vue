<script setup lang="ts">
import { isImageArtifact, type AgentArtifact, type AgentTask, type ArtifactComment } from '@yoda/shared'
import { agentErrorText } from '~/utils/agentTasks'
import { mockupScreens } from '~/utils/mockups'

/**
 * A UI mockup's screenshots (1.52) as a gallery: desktop and phone side by side per screen, in a grid that uses the
 * page's width (1.100.1). A picture opens in the viewer (MockupViewer: nearly full screen, zoom and pan, the screens
 * one after another, the comments in a side panel); reviewers comment per image while the result is shown. "แก้ตามคอมเมนต์" sends the open comments (and a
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
const viewing = ref<string | null>(null)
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
/** The clickable prototype (1.100.1): the task handed back `prototype.zip`; core serves its screens for the mock frame. */
const prototypeBase = computed(() => ((props.task.artifacts ?? []).some(a => a.fileName === 'prototype.zip') ? `/agent-tasks/${props.task.id}/prototype` : null))
const isPhone = (a: AgentArtifact) => a.fileName.endsWith('-phone.png')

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
    const c = await api<ArtifactComment>(`/agent-tasks/${props.task.id}/artifact-comments`, { method: 'POST', body: { attachmentId: viewing.value, body: draft.value.trim() } })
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
    <div v-if="screens.length" class="mockup__grid">
      <div v-for="(s, i) in screens" :key="s.key" class="mockup__screen" data-testid="mockup-screen">
        <p class="mockup__title text-body-2 font-weight-medium mb-1" :title="s.title">
          <span class="mockup__n">{{ i + 1 }}</span>{{ s.title }}
        </p>
        <div class="mockup__row">
          <button
            v-for="a in s.images"
            :key="a.id"
            type="button"
            class="mockup__tile"
            :class="{ 'mockup__tile--phone': isPhone(a), 'mockup__tile--alone': s.images.length === 1 && !isPhone(a) }"
            :aria-label="t('agentTasks.mockup.open', { title: a.title })"
            data-testid="mockup-tile"
            @click="viewing = a.id"
          >
            <img v-if="urls[a.id]" :src="urls[a.id]" :alt="a.title" loading="lazy">
            <span v-else class="mockup__placeholder text-caption">{{ a.title }}</span>
            <span class="mockup__device" aria-hidden="true"><v-icon :icon="isPhone(a) ? 'mdi-cellphone' : 'mdi-monitor'" size="12" /></span>
            <span v-if="commentsOf(a.id).length" class="mockup__badge" data-testid="mockup-badge">
              <v-icon icon="mdi-comment-outline" size="12" aria-hidden="true" /> {{ commentsOf(a.id).length }}
            </span>
          </button>
        </div>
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

    <AgentMockupViewer
      v-model="viewing"
      v-model:draft="draft"
      :screens="screens"
      :urls="urls"
      :comments="comments"
      :can-comment="canComment"
      :busy="busy"
      :me-id="me?.id ?? null"
      :prototype-base="prototypeBase"
      @send="addComment"
      @remove="removeComment"
    />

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
/* As many screens across as the page has room for (1.100.1): a desktop picture about 400–560 px wide with its phone. */
.mockup__grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 500px), 1fr)); gap: 16px 20px; margin-bottom: 12px; }
.mockup__screen { min-width: 0; }
.mockup__title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.mockup__n { display: inline-block; min-width: 20px; margin-right: 6px; padding: 0 5px; border-radius: 4px; text-align: center; font-size: .75rem; background: rgba(31, 95, 191, .1); color: #1F5FBF; }
.mockup__row { display: flex; gap: 10px; align-items: flex-start; }
.mockup__tile { position: relative; flex: 1 1 0; min-width: 0; aspect-ratio: 16 / 10; overflow: hidden; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 6px; background: #fff; padding: 0; cursor: zoom-in; transition: box-shadow .15s, border-color .15s; }
/* The phone beside it about as tall as the desktop picture. */
.mockup__tile--phone { flex: 0 0 22%; aspect-ratio: 9 / 19.5; }
.mockup__tile--alone { flex-basis: 100%; }
.mockup__tile:hover { border-color: rgba(31, 95, 191, .55); box-shadow: 0 2px 8px rgba(11, 37, 69, .12); }
.mockup__tile:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 2px; }
.mockup__tile img { width: 100%; height: 100%; object-fit: cover; object-position: top; display: block; }
.mockup__placeholder { display: flex; align-items: center; justify-content: center; height: 100%; padding: 4px; color: #555; }
.mockup__device { position: absolute; left: 4px; top: 4px; display: flex; padding: 2px; border-radius: 4px; background: rgba(255, 255, 255, .85); color: #4A5568; }
.mockup__badge { position: absolute; right: 4px; bottom: 4px; padding: 0 6px; border-radius: 10px; font-size: .75rem; background: rgb(var(--v-theme-primary)); color: rgb(var(--v-theme-on-primary)); }
</style>
