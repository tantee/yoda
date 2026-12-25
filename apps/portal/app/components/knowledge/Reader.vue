<script setup lang="ts">
import { splitDesignDoc, type AgentTask, type Attachment, type KnowledgeEntry, type KnowledgeSearchHit, type Repo } from '@yoda/shared'
import type { KnowledgeDraft } from './Editor.vue'
import { agentErrorText, errorReason } from '~/utils/agentTasks'
import { renderMarkdownDoc } from '~/utils/markdown'
import { authorOf, entryHref, knowledgeHref, relatedEntries, repoOf, sourceHref } from '~/utils/knowledgeView'

/**
 * One knowledge entry for people to read (the reader page and the side panel): the rendered text first, never the
 * Markdown source, with its type, status, freshness, sources (as links), who wrote and confirmed it, the version
 * history with differences, a table of contents and related entries. `แก้ไข` switches to the editor; a new entry
 * (`entryId` null) opens in it. A proposed new version (from a knowledge refresh) shows side by side with the current one.
 */
const props = defineProps<{
  projectId: string
  entryId: string | null
  isMember: boolean
  /** The project's entries the page already loaded: related entries and a waiting proposed version. */
  entries?: KnowledgeEntry[]
  repos?: Repo[]
  /** `page` (its own URL) or `panel` (the drawer over the list). */
  mode?: 'page' | 'panel'
}>()
const emit = defineEmits<{
  /** Something changed on the server: the list reloads. */
  changed: []
  /** Saving made a new version (or a new entry): the URL / panel moves to its id. */
  moved: [id: string]
  /** Editing started or ended, and whether anything is typed (← / → and Escape wait while it is). */
  editing: [editing: boolean, dirty: boolean]
  /** Cancelled a new entry: nothing to show. */
  cancelNew: []
}>()

const { t, te } = useI18n()
const { dateTime, relative } = useDateFormat()
const api = useApi()
const { download } = useUpload()
const { me } = useMe()

const entry = ref<KnowledgeEntry | null>(null)
const versions = ref<KnowledgeEntry[]>([])
/** The live entry a proposed new version would replace. */
const current = ref<KnowledgeEntry | null>(null)
const loading = ref(false)
const loadFailure = ref<unknown>(null)
const error = ref('')
const notice = ref('')
const busy = ref(false)
const editing = ref(false)
const draft = ref<KnowledgeDraft>({ type: 'fact', title: '', body: '', noAi: false })
const confirmDiscard = ref(false)
let afterDiscard: (() => void) | null = null
const diffFor = ref<string | null>(null)
const searchRelated = ref<KnowledgeSearchHit[]>([])
/** The project files the entry was written from (1.122.0). */
const originals = ref<Attachment[]>([])
const ownRepos = ref<Repo[]>([])
const activeHeading = ref<string | null>(null)
const bodyEl = ref<HTMLElement | null>(null)

const isNew = computed(() => !props.entryId)
const proposal = computed(() => !!entry.value && entry.value.status === 'draft' && !!entry.value.supersedesId)
/** 1.118.0: the proposal says the entry is no longer true. */
const retires = computed(() => proposal.value && entry.value?.proposes === 'retire')
/** No version is in force: a draft someone dropped, or an entry taken out of use (which can come back). */
const gone = computed(() => !!entry.value?.supersededAt && versions.value.length > 0 && versions.value.every(v => v.supersededAt))
const retired = computed(() => gone.value && versions.value[0]?.status === 'confirmed')
const design = computed(() => entry.value?.topic === 'design')
// Mirrors core: department entries are admin-only to change; project entries need membership (or admin).
const canEdit = computed(() => {
  if (isNew.value || !entry.value) return true
  if (me.value?.isAdmin) return true
  return entry.value.scope !== 'department' && props.isMember
})
const dirty = computed(() => {
  if (!editing.value) return false
  if (!entry.value) return !!draft.value.title.trim() || !!draft.value.body.trim()
  return draft.value.title !== entry.value.title || draft.value.body !== entry.value.body || draft.value.noAi !== entry.value.noAi
})
watch([editing, dirty], ([e, d]) => emit('editing', e, d))

const doc = computed(() => renderMarkdownDoc(design.value ? splitDesignDoc(entry.value!.body).prose : entry.value?.body ?? ''))
const repos = computed(() => props.repos ?? ownRepos.value)
const ai = computed(() => !!entry.value && authorOf(entry.value) === 'ai')
const firstVersion = computed(() => versions.value.at(-1) ?? null)
/** Who confirmed it: the first confirmed version after a draft (or a person's first version, confirmed as written). */
const confirmedBy = computed(() => {
  const asc = [...versions.value].sort((a, b) => a.version - b.version)
  const i = asc.findIndex(v => v.status === 'confirmed')
  if (i < 0) return null
  const v = asc[i]!
  return { name: v.createdByName, at: v.createdAt, ai: i === 0 && authorOf(v) === 'ai' }
})
/** A proposed new version of this entry is waiting for a person (from the loaded list). */
const waitingProposal = computed(() => (entry.value && entry.value.status === 'confirmed' ? props.entries?.find(e => e.status === 'draft' && e.supersedesId && versions.value.some(v => v.id === e.supersedesId)) ?? null : null))
const canAskAi = computed(() => !!entry.value && !!entry.value.projectId && entry.value.status === 'confirmed' && !entry.value.noAi && canEdit.value && !waitingProposal.value)
const related = computed(() => {
  if (!entry.value) return []
  const bySource = relatedEntries(entry.value, props.entries ?? [], 5)
  const seen = new Set([entry.value.lineageId, ...bySource.map(e => e.lineageId)])
  const byTopic = searchRelated.value.filter(h => !seen.has(h.lineageId) && h.status !== 'draft').slice(0, Math.max(0, 6 - bySource.length))
  return [...bySource, ...byTopic]
})

function startEdit() {
  if (!entry.value) return
  draft.value = { type: entry.value.type, title: entry.value.title, body: entry.value.body, noAi: entry.value.noAi }
  editing.value = true
}

/** Leaves the editor; asks first when something is typed. */
function cancelEdit(then?: () => void) {
  const leave = () => {
    editing.value = false
    if (isNew.value) emit('cancelNew')
    then?.()
  }
  if (dirty.value) {
    afterDiscard = leave
    confirmDiscard.value = true
  } else leave()
}
function discard() {
  confirmDiscard.value = false
  const f = afterDiscard
  afterDiscard = null
  f?.()
}

let loadSeq = 0
async function load(id: string) {
  const mine = ++loadSeq
  loading.value = true
  try {
    const [e, v] = await Promise.all([api<KnowledgeEntry>(`/knowledge/${id}`), api<KnowledgeEntry[]>(`/knowledge/${id}/versions`)])
    if (mine !== loadSeq) return
    entry.value = e
    versions.value = [...v].sort((a, b) => b.version - a.version)
    loadFailure.value = null
    current.value = null
    if (e.status === 'draft' && e.supersedesId) {
      const lineage = await api<KnowledgeEntry[]>(`/knowledge/${e.supersedesId}/versions`)
      if (mine === loadSeq) current.value = lineage.find(x => !x.supersededAt) ?? null
    }
    loadRelated(e, mine)
    loadOriginals(e, mine)
  } catch (err) {
    if (mine === loadSeq) loadFailure.value = err
  } finally {
    if (mine === loadSeq) loading.value = false
  }
}

async function loadOriginals(e: KnowledgeEntry, seq: number) {
  originals.value = []
  const list = await api<Attachment[]>(`/knowledge/${e.id}/files`).catch(() => [])
  if (seq === loadSeq) originals.value = list
}
async function saveOriginal(a: Attachment) {
  try {
    await download(a.id, a.fileName)
  } catch (e) {
    error.value = t((e as { key?: string }).key ?? 'errors.generic')
  }
}

/** Entries on the same topic (the knowledge search by title), besides the ones citing the same sources. */
async function loadRelated(e: KnowledgeEntry, seq: number) {
  searchRelated.value = []
  if (!e.projectId || !e.title.trim()) return
  try {
    const hits = await api<KnowledgeSearchHit[]>('/knowledge/search', { query: { q: e.title.slice(0, 200), projectId: e.projectId, limit: 8 } })
    if (seq === loadSeq) searchRelated.value = hits.filter(h => h.lineageId !== e.lineageId)
  } catch {
    // Related entries are a nicety: a failed search leaves the list to the source matches.
  }
}

async function loadRepos() {
  if (props.repos) return
  ownRepos.value = await api<Repo[]>(`/projects/${props.projectId}/repos`).catch(() => [])
}

function reset() {
  loadSeq++
  error.value = ''
  notice.value = ''
  diffFor.value = null
  entry.value = null
  versions.value = []
  current.value = null
  loadFailure.value = null
  searchRelated.value = []
  originals.value = []
  editing.value = false
  if (props.entryId) {
    load(props.entryId)
  } else {
    draft.value = { type: 'fact', title: '', body: '', noAi: false }
    editing.value = true
  }
}
watch(() => props.entryId, (id, old) => {
  // Our own save moved us to the new version: it is loaded already.
  if (id && entry.value?.id === id && old) return
  reset()
})
onMounted(() => {
  reset()
  loadRepos()
})

async function run<T>(fn: () => Promise<T>, after: (r: T) => Promise<void> | void) {
  if (busy.value) return
  busy.value = true
  error.value = ''
  notice.value = ''
  try {
    const r = await fn()
    emit('changed')
    await after(r)
  } catch (e) {
    const bad = /^design_tokens_invalid: (.*)/s.exec(errorReason(e) ?? '')
    error.value = bad ? t('knowledge.design.invalid', { detail: bad[1] }) : agentErrorText(e, t, te)
  } finally {
    busy.value = false
  }
}

/** Shows another entry id (a new version): load it and tell the page / panel. */
async function moveTo(id: string) {
  await load(id)
  emit('moved', id)
}

function save() {
  const d = draft.value
  if (!d.title.trim()) return
  if (isNew.value) {
    return run(
      () => api<KnowledgeEntry>('/knowledge', { method: 'POST', body: { scope: 'project', projectId: props.projectId, type: d.type, title: d.title.trim(), body: d.body, noAi: d.noAi } }),
      async (created) => {
        editing.value = false
        entry.value = created
        await moveTo(created.id)
      },
    )
  }
  if (!entry.value) return
  const id = entry.value.id
  if (proposal.value) {
    return run(
      () => api<KnowledgeEntry>(`/knowledge/${id}/accept-version`, { method: 'POST', body: { title: d.title.trim(), body: d.body } }),
      async (r) => {
        editing.value = false
        await moveTo(r.id)
      },
    )
  }
  return run(
    () => api<KnowledgeEntry>(`/knowledge/${id}`, { method: 'PATCH', body: { title: d.title.trim(), body: d.body, noAi: d.noAi } }),
    async (r) => {
      editing.value = false
      await moveTo(r.id)
    },
  )
}

const confirmEntry = () => run(() => api<KnowledgeEntry>(`/knowledge/${entry.value!.id}/confirm`, { method: 'POST' }), r => moveTo(r.id))
const acceptProposal = () => run(() => api<KnowledgeEntry>(`/knowledge/${entry.value!.id}/accept-version`, { method: 'POST', body: {} }), r => moveTo(r.id))
const keepCurrent = () => run(() => api<KnowledgeEntry>(`/knowledge/${entry.value!.id}/keep-version`, { method: 'POST' }), r => moveTo(r.id))
const reloadEntry = () => load(entry.value!.id)
const dropDraft = () => run(() => api(`/knowledge/${entry.value!.id}/discard`, { method: 'POST' }), reloadEntry)
const restore = () => run(() => api<KnowledgeEntry>(`/knowledge/${entry.value!.id}/restore`, { method: 'POST' }), r => moveTo(r.id))
/** Values corrected in the design panel: saved like an edit of the text. */
function saveDesign(body: string) {
  if (!entry.value) return
  draft.value = { type: entry.value.type, title: entry.value.title, body, noAi: entry.value.noAi }
  return save()
}
const markChecked = () =>
  run(
    () => api<KnowledgeEntry>(`/knowledge/${entry.value!.id}/check`, { method: 'POST' }),
    (r) => {
      entry.value = r
    },
  )
const askAi = () =>
  run(
    () => api<AgentTask>(`/knowledge/${entry.value!.id}/refresh`, { method: 'POST' }),
    () => {
      notice.value = t('knowledge.reader.askAiQueued')
    },
  )

const link = computed(() => (entry.value ? knowledgeHref(props.projectId, entry.value.id) : ''))
async function copyLink() {
  if (!entry.value) return
  try {
    await navigator.clipboard.writeText(new URL(link.value, window.location.origin).toString())
    notice.value = t('knowledge.reader.linkCopied')
  } catch {
    error.value = t('knowledge.reader.copyFailed')
  }
}

function goHeading(id: string) {
  const el = bodyEl.value?.querySelector<HTMLElement>(`#${CSS.escape(id)}`)
  if (!el) return
  el.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' })
  activeHeading.value = id
  history.replaceState(history.state, '', `#${id}`)
}

// The heading in view highlights in the table of contents.
let observer: IntersectionObserver | null = null
watch([() => doc.value.headings, bodyEl, editing], async () => {
  observer?.disconnect()
  activeHeading.value = doc.value.headings[0]?.id ?? null
  await nextTick()
  if (!bodyEl.value || typeof IntersectionObserver === 'undefined' || editing.value) return
  observer = new IntersectionObserver((list) => {
    const seen = list.filter(x => x.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0]
    if (seen) activeHeading.value = seen.target.id
  }, { rootMargin: '0px 0px -70% 0px' })
  bodyEl.value.querySelectorAll('h1[id], h2[id], h3[id], h4[id], h5[id], h6[id]').forEach(h => observer!.observe(h))
}, { flush: 'post' })
onBeforeUnmount(() => observer?.disconnect())

const sourceLabel = (s: KnowledgeEntry['sources'][number]) =>
  'repo' in s ? `${s.repo}/${s.path.replace(/^\.?\//, '')}` : 'url' in s ? s.url.replace(/^https?:\/\//, '') : 'workItemId' in s ? t(s.taskId ? 'capture.sourceTask' : 'capture.source') : 'discussionId' in s ? t(s.agendaItemId ? 'decisionRecords.sourceMeeting' : 'decisionRecords.sourceTopic') : (props.entries?.find(e => e.id === s.knowledgeId)?.title ?? t('knowledge.review.otherEntry'))
const versionPrev = (v: KnowledgeEntry) => versions.value.find(x => x.version === v.version - 1) ?? null
const sourceKindText = (e: KnowledgeEntry) => t(`knowledge.sources.${e.sourceKind}`)

defineExpose({ cancelEdit, editing, dirty, entry })
/** 1.112.0 (D11): who outside the project reads the entry (a PM of the project or an admin; core checks). */
async function setShare(share: 'none' | 'related' | 'department') {
  if (!entry.value || entry.value.share === share) return
  error.value = ''
  try {
    await api(`/knowledge/${entry.value.id}/share`, { method: 'PUT', body: { share } })
    entry.value = { ...entry.value, share }
    emit('changed')
  } catch (e) {
    error.value = t(errorKey(e))
  }
}
</script>

<template>
  <div class="kr" :class="`kr--${mode ?? 'page'}`" data-testid="knowledge-reader">
    <SkeletonDetail v-if="loading && !entry && !editing" quiet />
    <ErrorState v-else-if="loadFailure && !entry" :error="loadFailure" data-testid="reader-load-error" @retry="reset" />

    <!-- Writing: a new entry, an edit, or a proposed version edited before it is confirmed. -->
    <div v-else-if="editing" class="kr__edit">
      <div class="kr__edit-head">
        <h2 class="kr__edit-title">{{ isNew ? t('knowledge.newEntry') : proposal ? t('knowledge.review.edit') : t('knowledge.reader.editing') }}</h2>
        <div class="kr__actions">
          <v-btn variant="text" :disabled="busy" data-testid="edit-cancel" @click="cancelEdit()">{{ t('common.cancel') }}</v-btn>
          <v-btn color="primary" variant="flat" :loading="busy" :disabled="!draft.title.trim()" data-testid="entry-save" @click="save">
            {{ isNew ? t('common.save') : proposal ? t('knowledge.review.accept') : t('knowledge.save') }}
          </v-btn>
        </div>
      </div>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="entry-error">{{ error }}</v-alert>
      <KnowledgeEditor v-model="draft" :is-new="isNew" :show-no-ai="!proposal" />
    </div>

    <template v-else-if="entry">
      <header class="kr__head">
        <div class="kr__chips">
          <v-chip size="small" variant="outlined" data-testid="entry-type-chip">{{ t(`knowledge.types.${entry.type}`) }}</v-chip>
          <StatusChip kind="knowledge" :value="entry.status" :label="t(`knowledge.statuses.${entry.status}`)" data-testid="entry-status" />
          <v-chip v-if="proposal" size="small" color="ai" variant="tonal" prepend-icon="mdi-file-compare" data-testid="entry-proposal">{{ t(retires ? 'knowledge.bulk.kinds.retired' : 'knowledge.review.proposalChip') }}</v-chip>
          <v-chip v-if="entry.due" size="small" color="warning" variant="tonal" prepend-icon="mdi-clock-alert-outline" data-testid="entry-due">{{ t('knowledge.review.due') }}</v-chip>
          <v-chip v-if="entry.noAi" size="small" color="warning" variant="tonal" prepend-icon="mdi-shield-lock-outline">{{ t('knowledge.noAi') }}</v-chip>
          <!-- 1.112.0 (D11): shared beyond the project; a PM changes it. -->
          <v-menu v-if="entry.scope === 'project' && !entry.supersededAt && canEdit" location="bottom start">
            <template #activator="{ props: menu }">
              <v-chip v-bind="menu" size="small" :variant="entry.share === 'none' ? 'outlined' : 'tonal'" :color="entry.share === 'none' ? undefined : 'primary'" prepend-icon="mdi-share-variant-outline" append-icon="mdi-menu-down" data-testid="entry-share">{{ t(`xp.share.${entry.share}`) }}</v-chip>
            </template>
            <v-list density="compact" :aria-label="t('xp.share.label')">
              <v-list-subheader>{{ t('xp.share.label') }}</v-list-subheader>
              <v-list-item v-for="s in (['none', 'related', 'department'] as const)" :key="s" :active="entry.share === s" :data-testid="`entry-share-${s}`" @click="setShare(s)">
                <v-list-item-title>{{ t(`xp.share.${s}`) }}</v-list-item-title>
                <v-list-item-subtitle class="kr-share-hint">{{ t(`xp.share.hint.${s}`) }}</v-list-item-subtitle>
              </v-list-item>
            </v-list>
          </v-menu>
          <v-chip v-else-if="entry.share && entry.share !== 'none'" size="small" variant="tonal" color="primary" prepend-icon="mdi-share-variant-outline">{{ t(`xp.share.${entry.share}`) }}</v-chip>
        </div>
        <component :is="mode === 'panel' ? 'h2' : 'h1'" class="kr__title" data-testid="entry-title-view">{{ entry.title }}</component>
        <p class="kr__byline">
          <v-icon v-if="ai" icon="mdi-creation-outline" size="16" color="ai" aria-hidden="true" />
          <span>{{ t('knowledge.reader.updatedBy', { who: entry.createdByName || sourceKindText(entry), when: relative(entry.createdAt) }) }}</span>
          <span>· {{ t('knowledge.version') }} {{ entry.version }}</span>
        </p>
        <div class="kr__actions" data-testid="reader-actions">
          <v-btn v-if="canEdit && !gone && !retires" color="primary" variant="flat" prepend-icon="mdi-pencil-outline" :disabled="busy" data-testid="entry-edit" @click="startEdit">{{ proposal ? t('knowledge.review.edit') : t('knowledge.edit') }}</v-btn>
          <template v-if="canEdit && entry.status === 'draft' && !proposal && !gone">
            <v-btn color="success" variant="tonal" prepend-icon="mdi-check-decagram-outline" :loading="busy" data-testid="entry-confirm" @click="confirmEntry">{{ t('knowledge.confirm') }}</v-btn>
            <v-btn variant="outlined" :disabled="busy" data-testid="entry-discard" @click="dropDraft">{{ t('knowledge.bulk.discard') }}</v-btn>
          </template>
          <template v-if="canEdit && proposal && !gone">
            <v-btn :color="retires ? 'warning' : 'success'" variant="tonal" :prepend-icon="retires ? 'mdi-archive-outline' : 'mdi-check-decagram-outline'" :loading="busy" data-testid="proposal-accept" @click="acceptProposal">{{ t(retires ? 'knowledge.bulk.takeOut' : 'knowledge.review.accept') }}</v-btn>
            <v-btn variant="outlined" :disabled="busy" data-testid="proposal-keep" @click="keepCurrent">{{ t('knowledge.review.keep') }}</v-btn>
          </template>
          <v-btn v-if="canAskAi" variant="outlined" prepend-icon="mdi-robot-outline" :loading="busy" :title="t('knowledge.reader.askAiHint')" data-testid="entry-ask-ai" @click="askAi">{{ t('knowledge.reader.askAi') }}</v-btn>
          <v-btn variant="text" prepend-icon="mdi-link-variant" data-testid="entry-copy-link" @click="copyLink">{{ t('knowledge.reader.copyLink') }}</v-btn>
        </div>
      </header>

      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-4" data-testid="entry-error">{{ error }}</v-alert>
      <v-alert v-if="notice" type="success" variant="tonal" density="compact" class="mb-4" closable data-testid="entry-notice" @click:close="notice = ''">{{ notice }}</v-alert>
      <v-alert v-if="entry.decisionState === 'superseded'" type="warning" variant="tonal" density="compact" icon="mdi-swap-horizontal" class="mb-4" data-testid="entry-superseded">
        {{ t('decisionRecords.supersededNote') }}
        <NuxtLink v-if="entry.replacedById" :to="entryHref(entry.projectId, entry.replacedById)">{{ t('decisionRecords.newer') }}</NuxtLink>
      </v-alert>
      <v-alert v-else-if="entry.decisionState === 'open'" type="info" variant="tonal" density="compact" icon="mdi-help-circle-outline" class="mb-4">{{ t('decisionRecords.openNote') }}</v-alert>
      <div v-if="entry.discussionId" class="text-caption mb-3"><v-icon icon="mdi-forum-outline" size="14" aria-hidden="true" /> <NuxtLink :to="`/discussions/${entry.discussionId}`">{{ t('decisionRecords.fromTopic') }}</NuxtLink></div>
      <v-alert v-if="gone" type="warning" variant="tonal" density="compact" icon="mdi-archive-outline" class="mb-4" data-testid="entry-gone">
        <div class="d-flex flex-wrap align-center ga-2">
          <span class="flex-1-1">{{ t(retired ? 'knowledge.bulk.retiredNote' : 'knowledge.bulk.discardedNote') }}</span>
          <v-btn v-if="retired && canEdit" size="small" variant="outlined" :loading="busy" data-testid="entry-restore" @click="restore">{{ t('knowledge.bulk.restore') }}</v-btn>
        </div>
      </v-alert>
      <v-alert v-if="entry.proposalReason" type="info" variant="tonal" density="compact" icon="mdi-text-box-search-outline" class="mb-4" data-testid="entry-reason"><strong>{{ t('knowledge.bulk.reason') }}</strong> {{ entry.proposalReason }}</v-alert>
      <v-alert v-if="entry.status === 'draft' && !proposal && !gone" type="info" variant="tonal" density="compact" icon="mdi-creation-outline" class="mb-4" data-testid="entry-draft-note">{{ t(ai ? 'knowledge.reader.draftAi' : 'knowledge.reader.draft') }}</v-alert>
      <v-alert v-if="entry.due && canEdit" type="warning" variant="tonal" density="compact" class="mb-4" data-testid="entry-due-alert">
        <div class="d-flex flex-wrap align-center ga-2">
          <span class="flex-1-1">{{ t(`knowledge.review.dueReason.${entry.due}`) }}</span>
          <v-btn size="small" variant="flat" color="warning" prepend-icon="mdi-check" :loading="busy" data-testid="entry-check" @click="markChecked">{{ t('knowledge.review.stillCorrect') }}</v-btn>
        </div>
      </v-alert>
      <v-alert v-if="waitingProposal" type="info" variant="tonal" density="compact" icon="mdi-file-compare" class="mb-4" data-testid="entry-waiting-proposal">
        <div class="d-flex flex-wrap align-center ga-2">
          <span class="flex-1-1">{{ t('knowledge.reader.proposalWaiting') }}</span>
          <v-btn size="small" variant="text" color="primary" data-testid="open-proposal" @click="emit('moved', waitingProposal.id)">{{ t('knowledge.reader.openProposal') }}</v-btn>
        </div>
      </v-alert>
      <section v-if="proposal" class="mb-6" data-testid="proposal">
        <p class="text-body-2 mb-2" data-testid="proposal-intro">{{ t(retires ? 'knowledge.bulk.retireIntro' : 'knowledge.review.intro') }}</p>
        <KnowledgeVersionDiff v-if="current && !retires" :old-title="current.title" :old-body="current.body" :new-title="entry.title" :new-body="entry.body" />
        <v-alert v-else-if="!current" type="info" variant="tonal" density="compact">{{ t('knowledge.review.noCurrent') }}</v-alert>
      </section>
      <KnowledgeDesignTokens v-if="design" :body="entry.body" :repos="repos" :project-id="projectId" :can-edit="canEdit && !entry.supersededAt && !retires" :busy="busy" :save-label="t(proposal ? 'knowledge.review.accept' : 'knowledge.save')" @save="saveDesign" />

      <div class="kr__grid">
        <div class="kr__main">
          <details v-if="doc.headings.length >= 2" class="kr__toc-inline">
            <summary>{{ t('knowledge.reader.toc') }}</summary>
            <KnowledgeToc :headings="doc.headings" :active="activeHeading" @go="goHeading" />
          </details>
          <div ref="bodyEl" class="kr__body">
            <KnowledgeArticle v-if="entry.body.trim()" :html="doc.html" />
            <p v-else class="text-body-2 text-medium-emphasis" data-testid="entry-empty-body">{{ t('knowledge.previewEmpty') }}</p>
          </div>
        </div>

        <aside class="kr__side" :aria-label="t('knowledge.reader.details')">
          <KnowledgeToc v-if="doc.headings.length >= 2" class="kr__toc" :headings="doc.headings" :active="activeHeading" @go="goHeading" />

          <section class="kr__box" data-testid="entry-details">
            <h3>{{ t('knowledge.reader.details') }}</h3>
            <dl>
              <dt>{{ t('knowledge.reader.writtenBy') }}</dt>
              <dd>
                <template v-if="firstVersion">{{ firstVersion.createdByName || sourceKindText(firstVersion) }} · {{ sourceKindText(firstVersion) }}</template>
                <template v-else>{{ sourceKindText(entry) }}</template>
              </dd>
              <dt>{{ t('knowledge.reader.confirmation') }}</dt>
              <dd data-testid="entry-confirmed-by">
                <template v-if="entry.status === 'draft'">{{ t('knowledge.reader.notConfirmed') }}</template>
                <template v-else-if="confirmedBy">{{ confirmedBy.name || t('knowledge.sources.person') }} · {{ dateTime(confirmedBy.at) }}</template>
                <template v-else>—</template>
              </dd>
              <dt>{{ t('knowledge.reader.freshness') }}</dt>
              <dd data-testid="entry-freshness">
                <span v-if="entry.due" class="text-warning font-weight-medium">{{ t('knowledge.review.due') }}</span>
                <span v-else-if="entry.status === 'confirmed'">{{ t('knowledge.reader.fresh') }}</span>
                <span v-else>—</span>
                <div class="text-caption text-medium-emphasis">{{ entry.checkedAt ? t('knowledge.review.checkedAt', { time: dateTime(entry.checkedAt) }) : t('knowledge.reader.neverChecked') }}</div>
              </dd>
            </dl>
          </section>

          <section class="kr__box" data-testid="entry-sources">
            <h3>{{ t('knowledge.review.sources') }}</h3>
            <ul v-if="entry.sources.length" class="kr__sources">
              <li v-for="(s, i) in entry.sources" :key="i">
                <v-icon :icon="'repo' in s ? 'mdi-source-branch' : 'url' in s ? 'mdi-web' : 'workItemId' in s ? 'mdi-clipboard-text-outline' : 'discussionId' in s ? 'mdi-forum-outline' : 'mdi-book-open-variant'" size="16" aria-hidden="true" />
                <div class="min-w-0">
                  <a v-if="sourceHref(s, repos, projectId)" :href="sourceHref(s, repos, projectId)!" target="_blank" rel="noopener noreferrer" class="kr__source-link">{{ sourceLabel(s) }}</a>
                  <span v-else class="kr__source-link">{{ sourceLabel(s) }}</span>
                  <div v-if="'repo' in s" class="text-caption text-medium-emphasis">
                    <template v-if="s.commit"><code>{{ s.commit.slice(0, 10) }}</code></template>
                    <template v-if="!repoOf(s, repos)"> {{ t('knowledge.reader.repoNotLinked') }}</template>
                  </div>
                </div>
              </li>
            </ul>
            <p v-else-if="!originals.length" class="text-body-2 text-medium-emphasis mb-0">{{ t('knowledge.reader.noSources') }}</p>
            <template v-if="originals.length">
              <div class="text-caption text-medium-emphasis mt-2">{{ t('knowledge.files.originals', { n: originals.length }) }}</div>
              <ul class="kr__sources" data-testid="entry-files">
                <li v-for="a in originals" :key="a.id">
                  <v-icon icon="mdi-file-document-outline" size="16" aria-hidden="true" />
                  <button type="button" class="kr__file" data-testid="entry-file" @click="saveOriginal(a)">{{ a.fileName }}</button>
                </li>
              </ul>
            </template>
          </section>

          <section v-if="versions.length" class="kr__box" data-testid="versions">
            <h3>{{ t('knowledge.versions') }} <span class="count-pill ml-1">{{ versions.length }}</span></h3>
            <ul class="kr__versions">
              <li v-for="v in versions" :key="v.id" data-testid="version-row">
                <div class="kr__version-row">
                  <div class="min-w-0">
                    <div class="font-weight-medium">
                      {{ t('knowledge.version') }} {{ v.version }}
                      <span v-if="!v.supersededAt" class="text-medium-emphasis font-weight-regular">({{ t('knowledge.current') }})</span>
                    </div>
                    <div class="text-caption text-medium-emphasis">{{ v.createdByName || sourceKindText(v) }} · {{ dateTime(v.createdAt) }} · {{ t(`knowledge.statuses.${v.status}`) }}</div>
                  </div>
                  <v-btn
                    size="small"
                    variant="text"
                    color="primary"
                    :aria-expanded="diffFor === v.id"
                    :data-testid="`version-diff-${v.version}`"
                    @click="diffFor = diffFor === v.id ? null : v.id"
                  >{{ diffFor === v.id ? t('knowledge.reader.hideChanges') : v.version > 1 ? t('knowledge.reader.showChanges') : t('knowledge.reader.showText') }}</v-btn>
                </div>
              </li>
            </ul>
          </section>

          <section v-if="related.length" class="kr__box" data-testid="entry-related">
            <h3>{{ t('knowledge.reader.related') }}</h3>
            <ul class="kr__related">
              <li v-for="r in related" :key="r.id">
                <a :href="knowledgeHref(projectId, r.id)" @click.prevent="emit('moved', r.id)">{{ r.title }}</a>
                <span class="text-caption text-medium-emphasis"> · {{ t(`knowledge.types.${r.type}`) }}</span>
              </li>
            </ul>
          </section>
        </aside>
      </div>

      <section v-if="diffFor" class="kr__diff" data-testid="version-diff-panel">
        <template v-for="v in versions.filter(x => x.id === diffFor)" :key="v.id">
          <h3 class="text-subtitle-1 font-weight-medium mb-2">{{ t('knowledge.reader.changesIn', { n: v.version }) }}</h3>
          <KnowledgeVersionDiff
            :old-title="versionPrev(v)?.title ?? ''"
            :old-body="versionPrev(v)?.body ?? ''"
            :new-title="v.title"
            :new-body="v.body"
            :old-label="versionPrev(v) ? `${t('knowledge.version')} ${v.version - 1}` : t('knowledge.reader.nothingBefore')"
            :new-label="`${t('knowledge.version')} ${v.version}`"
          />
        </template>
      </section>
    </template>

    <ConfirmDialog
      v-model="confirmDiscard"
      :title="t('knowledge.reader.discardTitle')"
      :text="t('knowledge.reader.discardText')"
      :confirm-label="t('knowledge.reader.discard')"
      :cancel-label="t('knowledge.reader.keepEditing')"
      destructive
      confirm-testid="discard-ok"
      @confirm="discard"
    />
  </div>
</template>

<style scoped>
.kr { container-type: inline-size; min-width: 0; }
.kr__head { margin-bottom: 16px; }
.kr__chips { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 10px; }
.kr__title { margin: 0; font-size: 1.625rem; font-weight: 600; line-height: 1.35; overflow-wrap: anywhere; color: rgb(var(--v-theme-on-surface)); }
.kr--panel .kr__title { font-size: 1.375rem; }
.kr__byline { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; margin: 6px 0 12px; font-size: .875rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.kr__actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.kr__edit-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; margin-bottom: 16px; }
.kr__edit-title { margin: 0; font-size: 1.25rem; font-weight: 600; }
.kr__grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: 24px; }
.kr__main { min-width: 0; max-width: 900px; }
.kr__side { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.kr__toc { display: none; }
.kr__toc-inline { margin-bottom: 16px; padding: 8px 12px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 6px; }
.kr__toc-inline summary { cursor: pointer; font-size: .875rem; font-weight: 500; }
.kr__toc-inline[open] summary { margin-bottom: 8px; }
.kr__box { border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; padding: 12px 14px; background: rgb(var(--v-theme-surface)); }
.kr__box h3 { display: flex; align-items: center; margin: 0 0 8px; font-size: .875rem; font-weight: 600; }
.kr__box dl { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 6px 12px; margin: 0; font-size: .875rem; }
.kr__box dt { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.kr__box dd { margin: 0; overflow-wrap: anywhere; }
.kr__sources, .kr__versions, .kr__related { list-style: none; margin: 0; padding: 0; font-size: .875rem; }
.kr__sources li { display: flex; gap: 8px; align-items: flex-start; padding: 4px 0; }
.kr__sources li .v-icon { margin-top: 3px; flex: none; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.kr__source-link { overflow-wrap: anywhere; font-family: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .8125rem; }
a.kr__source-link, .kr__related a { color: rgb(var(--v-theme-primary)); text-decoration: none; }
.kr__file { padding: 0; border: 0; background: none; color: rgb(var(--v-theme-primary)); font: inherit; text-align: left; overflow-wrap: anywhere; cursor: pointer; }
.kr__file:hover { text-decoration: underline; }
.kr__file:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: 2px; }
a.kr__source-link:hover, .kr__related a:hover { text-decoration: underline; }
.kr__versions li + li, .kr__related li + li { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.kr__version-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 0; }
.kr__related li { padding: 6px 0; overflow-wrap: anywhere; }
.kr__diff { margin-top: 24px; }
.min-w-0 { min-width: 0; }
/* Wide: the text in a reading column, the table of contents and details beside it (sticky). */
@container (min-width: 1000px) {
  .kr__grid { grid-template-columns: minmax(0, 900px) minmax(260px, 300px); justify-content: space-between; }
  .kr__side { position: sticky; top: 72px; align-self: start; max-height: calc(100vh - 96px); overflow-y: auto; }
  .kr--panel .kr__side { top: 0; max-height: none; }
  .kr__toc { display: block; }
  .kr__toc-inline { display: none; }
}
@media (max-width: 599px) {
  .kr__title { font-size: 1.3125rem; }
}
.kr-share-hint { white-space: normal; max-width: 320px; }
</style>
