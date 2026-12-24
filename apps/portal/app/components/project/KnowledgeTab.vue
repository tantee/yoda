<script setup lang="ts">
import type { Attachment, KnowledgeEntry, KnowledgeSearchHit, KnowledgeType, Repo } from '@yoda/shared'
import KnowledgeCard from '~/components/knowledge/Card.vue'
import KnowledgePanel from '~/components/knowledge/Panel.vue'
import KnowledgeReviewList from '~/components/knowledge/ReviewList.vue'
import {
  authorOf,
  facetsOf,
  KNOWLEDGE_TYPES,
  knowledgeHref,
  matchesFilters,
  needsReview,
  sortEntries,
  type KnowledgeAuthor,
  type KnowledgeSort,
  type KnowledgeStatusFilter,
} from '~/utils/knowledgeView'

/**
 * Project knowledge as a wiki for people: a sidebar of types (with counts), sources and authors; a search with
 * filters (type, status incl. "may be out of date", source repository, AI or person); cards with a plain-text
 * excerpt; a "needs review" section for AI drafts and entries due for review; grouping and sorting; and "show
 * more" paging. Clicking a card opens the reader in a wide side panel (the card is also a real link to the
 * reader page). Uploaded files are listed below.
 */
const props = defineProps<{ projectId: string; isMember?: boolean; canManage?: boolean }>()
const emit = defineEmits<{ changed: [] }>()

const { t } = useI18n()
const api = useApi()
const route = useRoute()
const router = useRouter()
const { download } = useUpload()
const { date } = useDateFormat()

const PAGE = 24
/** Loaded in pages of 200 (the API maximum), up to this many: projects keep tens to hundreds of entries. */
const LOAD_PAGE = 200
const LOAD_MAX = 2000
const REVIEW_SHOWN = 6

const all = ref<KnowledgeEntry[]>([])
const total = ref(0)
const loading = ref(true)
const loadFailure = ref<unknown>(null)
const repos = ref<Repo[]>([])
const attachments = ref<Attachment[]>([])
const error = ref('')
const uploadOpen = ref(false)

const q = ref('')
const type = ref<KnowledgeType | null>(null)
const status = ref<KnowledgeStatusFilter | null>(null)
const repo = ref<string | null>(null)
const author = ref<KnowledgeAuthor | null>(null)
const decision = ref<'active' | 'open' | 'superseded' | null>(null)
const decisionItems = computed(() => (['active', 'open', 'superseded'] as const).map(x => ({ title: t(`decisionRecords.state.${x}`), value: x })))
const sort = ref<KnowledgeSort>('recent')
const groupBy = ref<'type' | 'none'>('type')
const shown = ref(PAGE)
const showProgressDrafts = ref(false)
const hits = ref<KnowledgeSearchHit[] | null>(null)
const searching = ref(false)

// The side panel follows `?entry=` so the browser's back button closes it and the address can be shared.
const panelOpen = ref(false)
const panelEntry = ref<string | null>(null)

let seq = 0
async function loadEntries() {
  const mine = ++seq
  loading.value = true
  try {
    const list: KnowledgeEntry[] = []
    let count = 0
    for (let offset = 0; offset < LOAD_MAX; offset += LOAD_PAGE) {
      const res = await api.raw<KnowledgeEntry[]>('/knowledge', { query: { projectId: props.projectId, limit: LOAD_PAGE, offset } })
      if (mine !== seq) return
      const page = res._data ?? []
      list.push(...page)
      count = Number(res.headers.get('x-total-count') ?? list.length)
      if (page.length < LOAD_PAGE || list.length >= count) break
    }
    all.value = list
    total.value = count
    loadFailure.value = null
  } catch (e) {
    if (mine === seq) loadFailure.value = e
  } finally {
    if (mine === seq) loading.value = false
  }
}

async function loadRepos() {
  repos.value = await api<Repo[]>(`/projects/${props.projectId}/repos`).catch(() => [])
}

let attSeq = 0
async function loadAttachments() {
  const mine = ++attSeq
  try {
    const list = await api<Attachment[]>(`/projects/${props.projectId}/attachments`)
    if (mine === attSeq) attachments.value = list
  } catch (e) {
    if (mine === attSeq) error.value = t(errorKey(e))
  }
}

let searchSeq = 0
async function runSearch() {
  const term = q.value?.trim() ?? ''
  const mine = ++searchSeq
  if (!term) {
    hits.value = null
    searching.value = false
    return
  }
  searching.value = true
  try {
    const list = await api<KnowledgeSearchHit[]>('/knowledge/search', { query: { q: term, projectId: props.projectId, limit: 50 } })
    if (mine !== searchSeq) return
    hits.value = list
    error.value = ''
  } catch (e) {
    if (mine === searchSeq) error.value = t(errorKey(e))
  } finally {
    if (mine === searchSeq) searching.value = false
  }
}

let timer: ReturnType<typeof setTimeout> | null = null
watch(q, () => {
  if (timer) clearTimeout(timer)
  timer = setTimeout(runSearch, 300)
})
watch([type, status, repo, author, sort, groupBy, q], () => {
  shown.value = PAGE
})
onBeforeUnmount(() => {
  if (timer) clearTimeout(timer)
})

const filters = computed(() => ({ type: type.value, status: status.value, repo: repo.value, author: author.value, decision: type.value === 'decision' ? decision.value : null }))
const facets = computed(() => facetsOf(all.value))
const filtered = computed(() => {
  // A search ranks by relevance; the filters still apply to its hits.
  const base = hits.value ?? all.value
  const list = base.filter(e => matchesFilters(e, filters.value))
  return hits.value ? list : sortEntries(list, sort.value)
})
const anyFilter = computed(() => !!(type.value || status.value || repo.value || author.value || (type.value === 'decision' && decision.value) || q.value?.trim()))
const isProgressDraft = (e: KnowledgeEntry) => e.type === 'progress' && e.status === 'draft'
/** AI drafts, proposed new versions and entries due for review (not the automatic progress notes). */
const toReview = computed(() => sortEntries(all.value.filter(e => needsReview(e) && !isProgressDraft(e)), 'recent'))
/** Drafts (1.118.0): decided in their own list, which follows the page's search and filters. */
const drafts = computed(() => {
  const found = hits.value && new Set(hits.value.map(h => h.id))
  return toReview.value.filter(e => e.status === 'draft' && matchesFilters(e, filters.value) && (!found || found.has(e.id)))
})
const review = computed(() => (anyFilter.value || sort.value === 'review' ? [] : toReview.value.filter(e => e.status !== 'draft')))
/** Automatic progress drafts fold away unless asked for (or filtered for). */
const hiddenProgressDrafts = computed(() => (anyFilter.value || showProgressDrafts.value ? 0 : filtered.value.filter(isProgressDraft).length))
const listed = computed(() => (hiddenProgressDrafts.value ? filtered.value.filter(e => !isProgressDraft(e)) : filtered.value))
const page = computed(() => listed.value.slice(0, shown.value))
const groups = computed(() => {
  if (groupBy.value === 'none' || hits.value) return [{ key: 'all', title: '', entries: page.value }]
  return KNOWLEDGE_TYPES.map(ty => ({ key: ty, title: t(`knowledge.types.${ty}`), entries: page.value.filter(e => e.type === ty) })).filter(g => g.entries.length)
})
/** ← / → in the panel follow what is on screen: review cards first, then the list. */
const order = computed(() => {
  const seen = new Set<string>()
  return [...drafts.value, ...review.value.slice(0, REVIEW_SHOWN), ...groups.value.flatMap(g => g.entries)].filter(e => (seen.has(e.id) ? false : (seen.add(e.id), true)))
})
const partial = computed(() => total.value > all.value.length)

const typeItems = computed(() => KNOWLEDGE_TYPES.map(x => ({ title: t(`knowledge.types.${x}`), value: x })))
const statusItems = computed(() => [
  { title: t('knowledge.statuses.draft'), value: 'draft' },
  { title: t('knowledge.statuses.confirmed'), value: 'confirmed' },
  { title: t('knowledge.review.due'), value: 'stale' },
])
const repoItems = computed(() => facets.value.repos.map(r => ({ title: r.repo, value: r.repo })))
const authorItems = computed(() => [
  { title: t('knowledge.list.authorAi'), value: 'ai' },
  { title: t('knowledge.list.authorPerson'), value: 'person' },
])
const sortItems = computed(() => [
  { title: t('knowledge.list.sortRecent'), value: 'recent' },
  { title: t('knowledge.list.sortTitle'), value: 'title' },
  { title: t('knowledge.list.sortReview'), value: 'review' },
])
const groupItems = computed(() => [
  { title: t('knowledge.list.groupType'), value: 'type' },
  { title: t('knowledge.list.groupNone'), value: 'none' },
])

function clearFilters() {
  q.value = ''
  type.value = null
  status.value = null
  repo.value = null
  author.value = null
  decision.value = null
}
function showReview() {
  clearFilters()
  sort.value = 'review'
}
const pickType = (ty: KnowledgeType | null) => (type.value = type.value === ty ? null : ty)
const pickRepo = (r: string) => (repo.value = repo.value === r ? null : r)
const pickAuthor = (a: KnowledgeAuthor) => (author.value = author.value === a ? null : a)

function open(id: string | null) {
  panelEntry.value = id
  panelOpen.value = true
}
watch([panelOpen, panelEntry], ([o, id]) => {
  const want = o && id ? id : undefined
  if ((route.query.entry as string | undefined) === want) return
  router.replace({ query: { ...route.query, entry: want } })
})
watch(() => route.query.entry, (v) => {
  if (typeof v === 'string' && v) {
    panelEntry.value = v
    panelOpen.value = true
  } else if (panelOpen.value && panelEntry.value) panelOpen.value = false
}, { immediate: true })

// Infinite scroll: the sentinel under the list shows the next page as it comes into view (the button also does).
const sentinel = ref<HTMLElement | null>(null)
let io: IntersectionObserver | null = null
watch(sentinel, (el) => {
  io?.disconnect()
  if (!el || typeof IntersectionObserver === 'undefined') return
  io = new IntersectionObserver((list) => {
    if (list.some(x => x.isIntersecting) && shown.value < listed.value.length) shown.value += PAGE
  }, { rootMargin: '200px' })
  io.observe(el)
})
onBeforeUnmount(() => io?.disconnect())

const refresh = ref<{ reload: () => Promise<void> } | null>(null)
const onboarding = ref<{ reload: () => Promise<void> } | null>(null)
async function onChanged() {
  await Promise.all([loadEntries(), onboarding.value?.reload(), refresh.value?.reload(), q.value?.trim() ? runSearch() : null])
  emit('changed')
}

async function onUploaded() {
  uploadOpen.value = false
  await Promise.all([loadEntries(), loadAttachments()])
  emit('changed')
}

async function toggleNoAi(a: Attachment, v: boolean | null) {
  try {
    await api(`/attachments/${a.id}`, { method: 'PATCH', body: { noAi: !!v } })
  } catch (e) {
    error.value = t(errorKey(e))
  }
  await loadAttachments()
}

async function save(a: Attachment) {
  try {
    await download(a.id, a.fileName)
  } catch (e) {
    error.value = t((e as { key?: string }).key ?? 'errors.generic')
  }
}

onMounted(() => {
  loadEntries()
  loadRepos()
  loadAttachments()
})

defineExpose({ reload: loadEntries })
const href = (id: string) => knowledgeHref(props.projectId, id)
const snippetOf = (e: KnowledgeEntry | KnowledgeSearchHit) => ('snippet' in e ? e.snippet ?? undefined : undefined)
</script>

<template>
  <div class="kb" data-testid="knowledge-tab">
    <v-alert v-if="error" type="error" variant="tonal" class="mb-4" closable data-testid="knowledge-error" @click:close="error = ''">{{ error }}</v-alert>

    <div class="kb__layout">
      <!-- Sidebar: types, needing review, sources and authors, each with its count. -->
      <aside class="kb__side" :aria-label="t('knowledge.list.browse')" data-testid="knowledge-sidebar">
        <nav class="kb__nav">
          <button type="button" class="kb__nav-item" :class="{ 'kb__nav-item--on': !type }" :aria-pressed="!type" data-testid="side-all" @click="pickType(null)">
            <v-icon icon="mdi-book-open-page-variant-outline" size="18" aria-hidden="true" />
            <span>{{ t('knowledge.list.all') }}</span><span class="kb__count">{{ facets.total }}</span>
          </button>
          <button
            v-for="ty in KNOWLEDGE_TYPES"
            :key="ty"
            type="button"
            class="kb__nav-item"
            :class="{ 'kb__nav-item--on': type === ty }"
            :aria-pressed="type === ty"
            :data-testid="`side-type-${ty}`"
            @click="pickType(ty)"
          >
            <v-icon :icon="`mdi-${({ fact: 'information-outline', decision: 'scale-balance', document: 'file-document-outline', progress: 'progress-check', memory: 'brain' } as const)[ty]}`" size="18" aria-hidden="true" />
            <span>{{ t(`knowledge.types.${ty}`) }}</span><span class="kb__count">{{ facets.types[ty] }}</span>
          </button>
        </nav>
        <button v-if="toReview.length" type="button" class="kb__nav-item kb__nav-item--review" :class="{ 'kb__nav-item--on': sort === 'review' && !anyFilter }" data-testid="side-review" @click="showReview">
          <v-icon icon="mdi-clipboard-check-outline" size="18" aria-hidden="true" />
          <span>{{ t('knowledge.list.needsReview') }}</span><span class="kb__count kb__count--warn">{{ toReview.length }}</span>
        </button>
        <div v-if="facets.repos.length" class="kb__side-group">
          <div class="kb__side-title">{{ t('knowledge.list.sources') }}</div>
          <button
            v-for="r in facets.repos.slice(0, 8)"
            :key="r.repo"
            type="button"
            class="kb__nav-item kb__nav-item--small"
            :class="{ 'kb__nav-item--on': repo === r.repo }"
            :aria-pressed="repo === r.repo"
            data-testid="side-repo"
            @click="pickRepo(r.repo)"
          >
            <v-icon icon="mdi-source-branch" size="16" aria-hidden="true" />
            <span class="kb__mono">{{ r.repo }}</span><span class="kb__count">{{ r.count }}</span>
          </button>
        </div>
        <div class="kb__side-group">
          <div class="kb__side-title">{{ t('knowledge.list.author') }}</div>
          <button
            v-for="a in (['ai', 'person'] as const)"
            :key="a"
            type="button"
            class="kb__nav-item kb__nav-item--small"
            :class="{ 'kb__nav-item--on': author === a }"
            :aria-pressed="author === a"
            :data-testid="`side-author-${a}`"
            @click="pickAuthor(a)"
          >
            <v-icon :icon="a === 'ai' ? 'mdi-creation-outline' : 'mdi-account-outline'" size="16" aria-hidden="true" />
            <span>{{ t(a === 'ai' ? 'knowledge.list.authorAi' : 'knowledge.list.authorPerson') }}</span><span class="kb__count">{{ facets.authors[a] }}</span>
          </button>
        </div>
      </aside>

      <div class="kb__main card-stack">
        <div>
          <div class="kb__toolbar">
            <v-text-field v-model="q" :placeholder="t('knowledge.search')" :aria-label="t('knowledge.search')" prepend-inner-icon="mdi-magnify" clearable hide-details :loading="searching" class="kb__search" data-testid="knowledge-search" />
            <div class="kb__actions field-actions">
              <v-btn variant="outlined" prepend-icon="mdi-upload-outline" data-testid="upload-open" @click="uploadOpen = true">{{ t('knowledge.uploadFile') }}</v-btn>
              <v-btn color="primary" prepend-icon="mdi-plus" data-testid="add-entry" @click="open(null)">{{ t('knowledge.add') }}</v-btn>
            </div>
          </div>
          <div class="kb__filters">
            <v-select v-model="type" :items="typeItems" :label="t('knowledge.type')" clearable hide-details class="kb__filter" data-testid="knowledge-type" />
            <v-select v-if="type === 'decision'" v-model="decision" :items="decisionItems" :label="t('decisionRecords.filter')" clearable hide-details class="kb__filter" data-testid="knowledge-decision-state" />
            <v-select v-model="status" :items="statusItems" :label="t('knowledge.status')" clearable hide-details class="kb__filter" data-testid="knowledge-status" />
            <v-select v-if="repoItems.length" v-model="repo" :items="repoItems" :label="t('knowledge.list.repo')" clearable hide-details class="kb__filter" data-testid="knowledge-repo" />
            <v-select v-model="author" :items="authorItems" :label="t('knowledge.list.author')" clearable hide-details class="kb__filter" data-testid="knowledge-author" />
            <v-spacer class="d-none d-md-block" />
            <v-select v-if="!hits" v-model="sort" :items="sortItems" :label="t('knowledge.list.sort')" hide-details class="kb__filter" data-testid="knowledge-sort" />
            <v-select v-if="!hits" v-model="groupBy" :items="groupItems" :label="t('knowledge.list.group')" hide-details class="kb__filter" data-testid="knowledge-group-by" />
          </div>
        </div>

        <ProjectKnowledgeOnboarding ref="onboarding" :project-id="projectId" :can-start="!!(isMember || canManage)" :can-manage="canManage ?? false" @changed="onChanged" @open="open" />
        <ProjectKnowledgeRefresh ref="refresh" :project-id="projectId" :can-manage="canManage ?? false" @changed="onChanged" />

        <ErrorState v-if="loadFailure && !all.length" :error="loadFailure" data-testid="knowledge-load-error" @retry="loadEntries" />
        <v-card v-else-if="loading && !all.length"><SkeletonList :rows="4" quiet /></v-card>
        <EmptyState v-else-if="!all.length" icon="mdi-book-open-page-variant-outline" :title="t('knowledge.empty')" :text="t('knowledge.list.emptyHint')" data-testid="knowledge-empty">
          <v-btn color="primary" prepend-icon="mdi-plus" @click="open(null)">{{ t('knowledge.add') }}</v-btn>
        </EmptyState>
        <div v-else>
          <section v-if="drafts.length" class="kb__review" data-testid="knowledge-drafts">
            <div class="kb__section-head">
              <h2><v-icon icon="mdi-clipboard-check-outline" size="18" color="warning" aria-hidden="true" /> {{ t('knowledge.bulk.title') }} <span class="count-pill ml-1">{{ drafts.length }}</span></h2>
            </div>
            <p class="kb__section-hint">{{ t('knowledge.bulk.hint') }}</p>
            <KnowledgeReviewList :project-id="projectId" :entries="drafts" :all="all" :repos="repos" :can-decide="!!(isMember || canManage)" @open="open" @changed="onChanged" />
          </section>
          <!-- Entries in force that may be out of date. -->
          <section v-if="review.length" class="kb__review" data-testid="knowledge-review">
            <div class="kb__section-head">
              <h2><v-icon icon="mdi-clipboard-check-outline" size="18" color="warning" aria-hidden="true" /> {{ t('knowledge.list.mayBeStale') }} <span class="count-pill ml-1">{{ review.length }}</span></h2>
              <v-btn v-if="review.length > REVIEW_SHOWN" variant="text" color="primary" size="small" data-testid="review-all" @click="showReview">{{ t('knowledge.list.showAll') }}</v-btn>
            </div>
            <p class="kb__section-hint">{{ t('knowledge.list.mayBeStaleHint') }}</p>
            <div class="kb__cards">
              <KnowledgeCard v-for="e in review.slice(0, REVIEW_SHOWN)" :key="e.id" :entry="e" :href="href(e.id)" show-type @open="open" />
            </div>
          </section>

          <div class="kb__result-line" data-testid="knowledge-result-line">
            <span v-if="hits">{{ t('knowledge.list.searchCount', { n: filtered.length, q: q.trim() }) }}</span>
            <span v-else-if="anyFilter">{{ t('knowledge.list.filteredCount', { n: filtered.length, total: all.length }) }}</span>
            <span v-else>{{ t('knowledge.list.count', { n: all.length }) }}</span>
            <v-btn v-if="anyFilter" variant="text" size="small" color="primary" data-testid="clear-filters" @click="clearFilters">{{ t('knowledge.list.clear') }}</v-btn>
          </div>

          <EmptyState v-if="!listed.length && !hiddenProgressDrafts" icon="mdi-text-search" :title="t('knowledge.list.noMatch')" :text="t('knowledge.list.noMatchHint')" data-testid="knowledge-empty">
            <v-btn variant="outlined" @click="clearFilters">{{ t('knowledge.list.clear') }}</v-btn>
          </EmptyState>
          <div v-else data-testid="knowledge-list">
            <section v-for="g in groups" :key="g.key" class="kb__group" :data-group="g.key" data-testid="knowledge-group">
              <h2 v-if="g.title" class="kb__group-title">{{ g.title }} <span class="count-pill ml-1">{{ g.key === 'all' ? listed.length : listed.filter(e => e.type === g.key).length }}</span></h2>
              <div class="kb__cards">
                <KnowledgeCard v-for="e in g.entries" :key="e.id" :entry="e" :href="href(e.id)" :snippet="snippetOf(e)" :show-type="groupBy === 'none' || !!hits" @open="open" />
              </div>
            </section>
            <div v-if="shown < listed.length" ref="sentinel" class="kb__more">
              <v-btn variant="outlined" data-testid="knowledge-more" @click="shown += PAGE">{{ t('knowledge.list.more', { n: Math.min(PAGE, listed.length - shown), left: listed.length - shown }) }}</v-btn>
            </div>
            <div v-if="hiddenProgressDrafts" class="kb__more">
              <v-btn variant="text" color="primary" prepend-icon="mdi-creation-outline" data-testid="knowledge-toggle-progressDrafts" @click="showProgressDrafts = true">{{ t('knowledge.list.showProgressDrafts', { n: hiddenProgressDrafts }) }}</v-btn>
            </div>
            <p v-if="partial" class="kb__section-hint text-center">{{ t('knowledge.list.partial', { n: all.length, total }) }}</p>
          </div>
        </div>

        <v-card>
          <div class="card-head">
            <h2>{{ t('knowledge.attachments') }} <span class="count-pill ml-1">{{ attachments.length }}</span></h2>
          </div>
          <p v-if="!attachments.length" class="card-body text-medium-emphasis mb-0" data-testid="attachments-empty">{{ t('knowledge.noAttachments') }}</p>
          <ul v-else class="attachment-list" data-testid="attachments">
            <li v-for="a in attachments" :key="a.id" class="attachment-row" data-testid="attachment-row">
              <v-icon icon="mdi-file-document-outline" size="20" class="text-medium-emphasis" aria-hidden="true" />
              <div class="attachment-row__main">
                <div class="font-weight-medium">{{ a.fileName }}</div>
                <div class="text-caption text-medium-emphasis">
                  {{ (a.sizeBytes / 1024).toFixed(1) }} KB · {{ a.uploadedByName }} · {{ date(a.createdAt) }}<template v-if="a.hasText"> · {{ t('knowledge.hasText') }}</template>
                </div>
              </div>
              <div class="attachment-row__actions">
                <v-checkbox :model-value="a.noAi" :label="t('knowledge.noAi')" density="compact" hide-details @update:model-value="(v) => toggleNoAi(a, v)" />
                <v-btn variant="text" color="primary" size="small" prepend-icon="mdi-download" data-testid="attachment-download" @click="save(a)">{{ t('knowledge.download') }}</v-btn>
              </div>
            </li>
          </ul>
        </v-card>
      </div>
    </div>

    <AppDialog v-model="uploadOpen" :title="t('knowledge.uploadTitle')" data-testid="upload-dialog">
      <AttachmentUpload :project-id="projectId" @uploaded="onUploaded" />
      <template #actions>
        <v-btn variant="text" @click="uploadOpen = false">{{ t('common.close') }}</v-btn>
      </template>
    </AppDialog>

    <KnowledgePanel
      v-model="panelOpen"
      v-model:entry-id="panelEntry"
      :project-id="projectId"
      :is-member="isMember ?? false"
      :order="order"
      :entries="all"
      :repos="repos"
      @changed="onChanged"
    />
  </div>
</template>

<style scoped>
.kb__layout { display: grid; grid-template-columns: minmax(0, 1fr); gap: 20px; }
.kb__main { min-width: 0; }
.kb__side { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.kb__nav { display: flex; flex-direction: column; gap: 2px; }
.kb__nav-item { display: flex; align-items: center; gap: 8px; width: 100%; padding: 7px 10px; border: 0; border-radius: 6px; background: none; color: rgba(var(--v-theme-on-surface), .85); font: inherit; font-size: .875rem; text-align: left; cursor: pointer; min-width: 0; }
.kb__nav-item > span:not(.kb__count) { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.kb__nav-item:hover { background: rgba(var(--v-theme-primary), .06); }
.kb__nav-item:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 1px; }
.kb__nav-item--on { background: rgba(var(--v-theme-primary), .1); color: rgb(var(--v-theme-primary)); font-weight: 600; }
.kb__nav-item--small { padding: 5px 10px; font-size: .8125rem; }
.kb__count { flex: none; font-size: .75rem; min-width: 22px; padding: 0 6px; border-radius: 10px; text-align: center; background: rgba(var(--v-theme-on-surface), .06); color: rgba(var(--v-theme-on-surface), .7); font-weight: 500; }
.kb__count--warn { background: rgba(var(--v-theme-warning), .16); color: rgb(var(--v-theme-warning)); }
.kb__side-group { display: flex; flex-direction: column; gap: 2px; }
.kb__side-title { font-size: .75rem; font-weight: 600; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); padding: 0 10px 4px; }
.kb__mono { font-family: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .75rem; }
.kb__toolbar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin-bottom: var(--field-gap); }
.kb__search { flex: 1 1 280px; min-width: 200px; }
.kb__actions { display: flex; flex-wrap: wrap; gap: 8px; }
.kb__filters { display: flex; flex-wrap: wrap; align-items: center; gap: var(--field-gap) 8px; }
.kb__filter { flex: 0 1 170px; min-width: 140px; }
.kb__review { padding: 14px 16px 16px; margin-bottom: 20px; border: 1px solid rgba(var(--v-theme-warning), .35); border-radius: 10px; background: rgba(var(--v-theme-warning), .04); }
.kb__section-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.kb__section-head h2, .kb__group-title { display: flex; align-items: center; gap: 6px; margin: 0; font-size: 1rem; font-weight: 600; }
.kb__section-hint { margin: 2px 0 12px; font-size: .8125rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.kb__result-line { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; margin-bottom: 8px; font-size: .8125rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.kb__group + .kb__group { margin-top: 24px; }
.kb__group-title { margin-bottom: 10px; }
.kb__cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 300px), 1fr)); gap: 12px; }
.kb__more { display: flex; justify-content: center; margin-top: 16px; }
.attachment-list { list-style: none; margin: 0; padding: 0; }
.attachment-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; padding: 10px 16px; }
.attachment-row + .attachment-row { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.attachment-row__main { flex: 1 1 240px; min-width: 0; overflow-wrap: anywhere; }
.attachment-row__actions { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; }
/* Wide: the sidebar on the left. Narrow: types as a scrolling row of chips above the list. */
@media (min-width: 960px) {
  .kb__layout { grid-template-columns: 232px minmax(0, 1fr); gap: 28px; }
  .kb__side { position: sticky; top: 72px; align-self: start; max-height: calc(100vh - 96px); overflow-y: auto; }
}
@media (max-width: 959px) {
  .kb__nav { flex-direction: row; overflow-x: auto; gap: 6px; padding-bottom: 2px; }
  .kb__nav .kb__nav-item { width: auto; flex: none; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 16px; padding: 4px 10px; }
  .kb__nav .kb__nav-item > span:not(.kb__count) { overflow: visible; }
  .kb__side-group { display: none; }
  .kb__nav-item--review { width: auto; align-self: flex-start; }
}
@media (max-width: 599px) {
  .kb__filter { flex: 1 1 calc(50% - 8px); }
  .kb__actions { width: 100%; }
  .kb__actions .v-btn { flex: 1 1 0; }
}
</style>
