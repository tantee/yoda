<script setup lang="ts">
import type { KnowledgeEntry, ProjectDetail, Repo } from '@yoda/shared'
import KnowledgeReader from '~/components/knowledge/Reader.vue'
import { isNavKey, knowledgeHref, neighbours, sortEntries } from '~/utils/knowledgeView'

/**
 * The knowledge reader at its own address (/projects/:id/knowledge/:entryId), so an entry can be linked and shared.
 * Reading first: the rendered text, its details, table of contents and related entries; แก้ไข opens the editor.
 * ← / → go to the previous / next entry (newest first, as the list shows by default).
 */
const { t } = useI18n()
const { me } = useMe()
const route = useRoute()
const router = useRouter()
const api = useApi()
const projectId = route.params.id as string
const entryId = computed(() => route.params.entryId as string)

const project = ref<ProjectDetail | null>(null)
const entries = ref<KnowledgeEntry[]>([])
const repos = ref<Repo[]>([])
const loadFailure = ref<unknown>(null)
const notFound = computed(() => (loadFailure.value as { statusCode?: number } | null)?.statusCode === 404)
const reader = ref<InstanceType<typeof KnowledgeReader> | null>(null)
const editing = ref(false)
const dirty = ref(false)

const title = computed(() => reader.value?.entry?.title ?? '')
useBreadcrumb(() =>
  project.value
    ? [
        { label: project.value.name, to: `/projects/${projectId}` },
        { label: t('projects.tabs.knowledge'), to: `/projects/${projectId}?tab=knowledge` },
        { label: title.value || '…' },
      ]
    : [],
)
useHead(() => ({ title: title.value || t('projects.tabs.knowledge') }))

const isMember = computed(() => !!project.value?.members.some(m => m.personId === me.value?.id))
const order = computed(() => sortEntries(entries.value, 'recent'))
const near = computed(() => neighbours(order.value, entryId.value))

async function loadList() {
  entries.value = await api<KnowledgeEntry[]>('/knowledge', { query: { projectId } }).catch(() => entries.value)
}

async function load() {
  try {
    project.value = await api<ProjectDetail>(`/projects/${projectId}`)
    loadFailure.value = null
  } catch (e) {
    loadFailure.value = e
  }
}

onMounted(() => {
  load()
  loadList()
  api<Repo[]>(`/projects/${projectId}/repos`).then(r => (repos.value = r)).catch(() => {})
})

function go(id: string | null | undefined) {
  if (!id) return
  const move = () => router.push(knowledgeHref(projectId, id))
  if (editing.value && reader.value) reader.value.cancelEdit(move)
  else move()
}
function onMoved(id: string) {
  if (id !== entryId.value) router.replace(knowledgeHref(projectId, id))
}
function onKey(e: KeyboardEvent) {
  if (editing.value) return
  const dir = isNavKey(e)
  if (!dir || document.querySelector('.v-overlay--active')) return
  const to = dir === 'prev' ? near.value.prev : near.value.next
  if (!to) return
  e.preventDefault()
  go(to.id)
}
onMounted(() => window.addEventListener('keydown', onKey))
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))

// Leaving with unsaved text asks first.
onBeforeRouteLeave((_to, _from, next) => {
  if (!dirty.value || !reader.value) return next()
  reader.value.cancelEdit(() => next())
  next(false)
})
</script>

<template>
  <div class="kpage" data-testid="knowledge-page">
    <EmptyState
      v-if="loadFailure && notFound"
      icon="mdi-folder-lock-outline"
      wisdom="notFound"
      :title="t('projects.notFound')"
      :text="t('projects.notFoundHint')"
      data-testid="load-error"
    >
      <v-btn color="primary" variant="flat" to="/projects">{{ t('projects.toProjects') }}</v-btn>
    </EmptyState>
    <ErrorState v-else-if="loadFailure" :error="loadFailure" class="mb-4" data-testid="load-error" @retry="load" />
    <template v-else>
      <div class="kpage__bar">
        <v-btn variant="text" prepend-icon="mdi-arrow-left" :to="`/projects/${projectId}?tab=knowledge`" data-testid="back-to-list">{{ t('knowledge.reader.backToList') }}</v-btn>
        <v-spacer />
        <v-btn icon="mdi-chevron-left" variant="text" size="small" :disabled="!near.prev" :aria-label="t('knowledge.reader.prev')" :title="`${t('knowledge.reader.prev')} (←)`" data-testid="page-prev" @click="go(near.prev?.id)" />
        <v-btn icon="mdi-chevron-right" variant="text" size="small" :disabled="!near.next" :aria-label="t('knowledge.reader.next')" :title="`${t('knowledge.reader.next')} (→)`" data-testid="page-next" @click="go(near.next?.id)" />
      </div>
      <v-card class="kpage__card">
        <KnowledgeReader
          ref="reader"
          :project-id="projectId"
          :entry-id="entryId"
          :is-member="isMember"
          :entries="entries"
          :repos="repos"
          mode="page"
          @changed="loadList"
          @moved="onMoved"
          @editing="(e: boolean, d: boolean) => { editing = e; dirty = d }"
        />
      </v-card>
    </template>
  </div>
</template>

<style scoped>
.kpage__bar { display: flex; align-items: center; gap: 4px; margin: -4px 0 8px -8px; }
.kpage__card { padding: 24px 28px 36px; }
@media (max-width: 599px) {
  .kpage__card { padding: 16px; }
}
</style>
