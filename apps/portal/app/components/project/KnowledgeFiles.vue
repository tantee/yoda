<script setup lang="ts">
import type { Attachment, KnowledgeEntry, KnowledgeScreening } from '@yoda/shared'
import KnowledgeFileRow from '~/components/project/KnowledgeFileRow.vue'
import { knowledgeHref } from '~/utils/knowledgeView'
import { matchesFile, splitFiles } from '~/utils/knowledgeFiles'

/**
 * The project's files on the Knowledge tab (1.122.0). The AI screens every file: the ones that matter show here under
 * the entry they became; raw results, copies and files the AI left out are folded away, each with the reason. A member
 * can overrule it either way, and every file can still be downloaded.
 */
const props = defineProps<{ projectId: string; entries: KnowledgeEntry[]; canDecide: boolean; canManage: boolean }>()
const emit = defineEmits<{ changed: []; open: [id: string] }>()

const { t } = useI18n()
const api = useApi()
const { download } = useUpload()

const PAGE = 20
const files = ref<Attachment[]>([])
const loaded = ref(false)
const screening = ref<KnowledgeScreening | null>(null)
const error = ref('')
const busyId = ref<string | null>(null)
const starting = ref(false)
const started = ref(false)
const restOpen = ref(false)
const q = ref('')
const shownGroups = ref(PAGE)
const shownRest = ref(PAGE)

const split = computed(() => splitFiles(files.value, props.entries))
const rest = computed(() => split.value.rest.filter(a => matchesFile(a, q.value ?? '')))
watch(q, () => {
  shownRest.value = PAGE
})

let seq = 0
async function load() {
  const mine = ++seq
  try {
    const [list, state] = await Promise.all([
      api<Attachment[]>(`/projects/${props.projectId}/attachments`),
      // The line above the list only: without it the files still show.
      api<KnowledgeScreening>(`/projects/${props.projectId}/knowledge/screening`).catch(() => null),
    ])
    if (mine !== seq) return
    files.value = list
    screening.value = state
    if (!state?.waiting) started.value = false
    loaded.value = true
  } catch (e) {
    if (mine === seq) error.value = t(errorKey(e))
  }
}

async function patch(a: Attachment, body: { noAi?: boolean; knowledge?: 'keep' | 'skip' }) {
  busyId.value = a.id
  error.value = ''
  try {
    await api(`/attachments/${a.id}`, { method: 'PATCH', body })
    emit('changed')
  } catch (e) {
    error.value = t(errorKey(e))
  }
  await load()
  busyId.value = null
}

async function screenNow() {
  starting.value = true
  error.value = ''
  try {
    await api(`/projects/${props.projectId}/knowledge/screening`, { method: 'POST' })
    started.value = true
  } catch (e) {
    error.value = t(errorKey(e))
  } finally {
    starting.value = false
  }
}

async function save(a: Attachment) {
  try {
    await download(a.id, a.fileName)
  } catch (e) {
    error.value = t((e as { key?: string }).key ?? 'errors.generic')
  }
}

function openEntry(e: MouseEvent, id: string) {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
  e.preventDefault()
  emit('open', id)
}

onMounted(load)
defineExpose({ reload: load })
</script>

<template>
  <v-card class="mt-6" data-testid="knowledge-files">
    <div class="card-head">
      <h2>{{ t('knowledge.files.title') }} <span class="count-pill ml-1" data-testid="files-known">{{ split.known }}</span></h2>
    </div>
    <p v-if="files.length" class="kf__intro text-body-2 text-medium-emphasis">
      <v-icon icon="mdi-creation-outline" size="16" color="ai" aria-hidden="true" /> {{ t('knowledge.files.intro') }}
    </p>
    <div v-if="screening?.waiting" class="kf__waiting text-body-2" data-testid="files-waiting">
      <span>{{ t('knowledge.files.waiting', { n: screening.waiting }) }} ·
        <span data-testid="files-waiting-why">{{ t(screening.blocked ? `knowledge.files.blocked.${screening.blocked}` : started ? 'knowledge.files.started' : 'knowledge.files.soon') }}</span></span>
      <v-btn v-if="canManage && !screening.blocked && !started" variant="text" size="small" color="primary" :loading="starting" data-testid="files-screen-now" @click="screenNow">{{ t('knowledge.files.screenNow') }}</v-btn>
    </div>
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mx-4 mb-3" closable data-testid="files-error" @click:close="error = ''">{{ error }}</v-alert>

    <p v-if="loaded && !files.length" class="card-body text-medium-emphasis mb-0" data-testid="attachments-empty">{{ t('knowledge.noAttachments') }}</p>
    <p v-else-if="loaded && !split.known" class="card-body text-medium-emphasis mb-0" data-testid="files-none-kept">{{ t('knowledge.files.noneKept') }}</p>
    <div v-else data-testid="attachments">
      <section v-for="g in split.groups.slice(0, shownGroups)" :key="g.entryId ?? g.files[0]!.id" class="kf__group" data-testid="file-group">
        <div class="kf__entry">
          <v-icon :icon="g.summary ? 'mdi-creation-outline' : 'mdi-bookmark-outline'" :color="g.summary ? 'ai' : undefined" size="16" aria-hidden="true" />
          <a v-if="g.entryId" :href="knowledgeHref(projectId, g.entryId)" class="kf__link" data-testid="file-entry" @click="openEntry($event, g.entryId)">{{ g.title }}</a>
          <span v-else class="font-weight-medium">{{ g.title }}</span>
          <span class="text-caption text-medium-emphasis">{{ t(g.summary ? 'knowledge.files.summaryOf' : 'knowledge.files.keptAs', { n: g.files.length }) }}</span>
        </div>
        <ul class="kf__list">
          <KnowledgeFileRow v-for="a in g.files" :key="a.id" :file="a" :can-decide="canDecide" :busy="busyId === a.id" @decide="w => patch(a, { knowledge: w })" @no-ai="v => patch(a, { noAi: v })" @download="save(a)" />
        </ul>
      </section>
      <div v-if="split.groups.length > shownGroups" class="kf__more">
        <v-btn variant="text" color="primary" data-testid="files-more" @click="shownGroups += PAGE">{{ t('knowledge.files.more', { n: split.groups.length - shownGroups }) }}</v-btn>
      </div>
    </div>

    <div v-if="split.rest.length" class="kf__rest">
      <button type="button" class="kf__toggle" :aria-expanded="restOpen" aria-controls="kf-rest" data-testid="files-rest-toggle" @click="restOpen = !restOpen">
        <v-icon :icon="restOpen ? 'mdi-chevron-up' : 'mdi-chevron-down'" size="20" aria-hidden="true" />
        <span>{{ t('knowledge.files.rest', { n: split.rest.length }) }}</span>
      </button>
      <div v-if="restOpen" id="kf-rest" data-testid="files-rest">
        <p class="kf__intro text-body-2 text-medium-emphasis">{{ t('knowledge.files.restHint') }}</p>
        <v-text-field v-if="split.rest.length > PAGE || q" v-model="q" :label="t('knowledge.files.find')" prepend-inner-icon="mdi-magnify" clearable hide-details class="kf__find" data-testid="files-find" />
        <ul class="kf__list">
          <KnowledgeFileRow v-for="a in rest.slice(0, shownRest)" :key="a.id" :file="a" :can-decide="canDecide" :busy="busyId === a.id" @decide="w => patch(a, { knowledge: w })" @no-ai="v => patch(a, { noAi: v })" @download="save(a)" />
        </ul>
        <p v-if="!rest.length" class="card-body text-medium-emphasis mb-0" data-testid="files-no-match">{{ t('knowledge.files.noMatch') }}</p>
        <div v-if="rest.length > shownRest" class="kf__more">
          <v-btn variant="text" color="primary" data-testid="files-rest-more" @click="shownRest += PAGE">{{ t('knowledge.files.more', { n: rest.length - shownRest }) }}</v-btn>
        </div>
      </div>
    </div>
  </v-card>
</template>

<style scoped>
.kf__intro { margin: 0; padding: 12px 16px; }
.kf__waiting { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; margin: 0 16px 12px; padding: 8px 12px; border-radius: 8px; background: rgba(var(--v-theme-on-surface), .04); }
.kf__waiting > span { flex: 1 1 240px; min-width: 0; }
.kf__group + .kf__group { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.kf__entry { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 8px; padding: 12px 16px 0; min-width: 0; }
.kf__link { font-weight: 600; color: rgb(var(--v-theme-primary)); text-decoration: none; overflow-wrap: anywhere; min-width: 0; }
.kf__link:hover { text-decoration: underline; }
.kf__list { list-style: none; margin: 0; padding: 0; }
.kf__more { display: flex; justify-content: center; padding: 4px 16px 12px; }
.kf__rest { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.kf__toggle { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 48px; padding: 10px 16px; border: 0; background: none; color: inherit; font: inherit; font-size: .875rem; font-weight: 500; text-align: left; cursor: pointer; }
.kf__toggle:hover { background: rgba(var(--v-theme-primary), .04); }
.kf__toggle:focus-visible { outline: 2px solid rgb(var(--v-theme-primary)); outline-offset: -2px; }
.kf__find { max-width: 360px; margin: 0 16px 8px; }
</style>
