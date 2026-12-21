<script setup lang="ts">
import type { IssueInboxImported, Repo, RepoIssue, RepoIssuePage } from '@yoda/shared'
import { errorParams } from '~/utils/errors'
import { requestLabel } from '~/utils/inbox'

/**
 * "นำเข้า issue เป็นคำขอ" (request triage phase C, D12): the open issues of one of the project's repositories, 20 a
 * page; the ticked ones become requests in the project's inbox (never twice, never one a work item already has). The
 * triagers get one notification for the lot.
 */
const props = defineProps<{ modelValue: boolean; projectId: string }>()
const emit = defineEmits<{ 'update:modelValue': [v: boolean]; imported: [] }>()
const { t } = useI18n()
const api = useApi()

const repos = ref<Repo[]>([])
const repoId = ref<string | null>(null)
const search = ref('')
const page = ref(1)
const issues = ref<RepoIssue[]>([])
const more = ref(false)
const loading = ref(false)
const busy = ref(false)
const error = ref('')
const picked = ref<number[]>([])
const result = ref<IssueInboxImported | null>(null)

watch(() => props.modelValue, async (open) => {
  if (!open) return
  error.value = ''
  result.value = null
  picked.value = []
  search.value = ''
  page.value = 1
  repos.value = await api<Repo[]>(`/projects/${props.projectId}/repos`).catch(() => [])
  repoId.value = repos.value[0]?.id ?? null
  await loadIssues()
})

let seq = 0
async function loadIssues() {
  issues.value = []
  more.value = false
  if (!repoId.value) return
  const mine = ++seq
  loading.value = true
  error.value = ''
  try {
    const res = await api<RepoIssuePage>(`/projects/${props.projectId}/repos/${repoId.value}/issues`, { query: { search: search.value.trim(), page: page.value } })
    if (mine !== seq) return
    issues.value = res.items
    more.value = res.more
  } catch (e) {
    if (mine === seq) error.value = t(errorKey(e), errorParams(e, t))
  } finally {
    if (mine === seq) loading.value = false
  }
}
watch(repoId, () => { page.value = 1; picked.value = []; loadIssues() })
let timer: ReturnType<typeof setTimeout> | undefined
watch(search, () => {
  clearTimeout(timer)
  timer = setTimeout(() => { page.value = 1; loadIssues() }, 350)
})
onBeforeUnmount(() => clearTimeout(timer))
function go(p: number) {
  page.value = p
  loadIssues()
}
function toggle(n: number, on: boolean) {
  picked.value = on ? [...new Set([...picked.value, n])].slice(0, 50) : picked.value.filter(x => x !== n)
}

async function submit() {
  if (!repoId.value || !picked.value.length) return
  busy.value = true
  error.value = ''
  try {
    result.value = await api<IssueInboxImported>(`/projects/${props.projectId}/import-issues-to-inbox`, { method: 'POST', body: { repoId: repoId.value, numbers: picked.value } })
    picked.value = []
    emit('imported')
    await loadIssues()
  } catch (e) {
    error.value = t(errorKey(e), errorParams(e, t))
  } finally {
    busy.value = false
  }
}
const importedCount = computed(() => result.value?.results.filter(r => r.requestId).length ?? 0)
const skippedCount = computed(() => result.value?.results.filter(r => r.skipped).length ?? 0)
const maskedCount = computed(() => result.value?.results.reduce((n, r) => n + (r.maskedIds ?? 0), 0) ?? 0)
</script>

<template>
  <AppDialog :model-value="modelValue" :title="t('triage.c.import.title')" :busy="busy" scrollable size="editor" data-testid="issue-import-dialog" @update:model-value="v => emit('update:modelValue', v)">
    <div class="ii-form">
      <p class="text-body-2 text-medium-emphasis mb-0">{{ t('triage.c.import.help') }}</p>
      <v-alert v-if="error" type="error" variant="tonal" density="compact" data-testid="issue-import-error">{{ error }}</v-alert>
      <v-alert v-if="result" type="success" variant="tonal" density="compact" data-testid="issue-import-result">
        {{ t('triage.c.import.done', { n: importedCount }) }}<span v-if="skippedCount"> · {{ t('triage.c.import.skipped', { n: skippedCount }) }}</span><span v-if="maskedCount" data-testid="issue-import-masked"> · {{ t('triage.c.import.masked', { n: maskedCount }) }}</span>
      </v-alert>
      <v-alert v-if="!repos.length && !loading" type="info" variant="tonal" density="compact" data-testid="issue-import-no-repo">{{ t('triage.c.import.noRepo') }}</v-alert>
      <div v-else class="ii-pair">
        <v-select v-model="repoId" :items="repos" item-title="pathWithNamespace" item-value="id" :label="t('triage.c.import.repo')" hide-details data-testid="issue-import-repo" />
        <v-text-field v-model="search" :label="t('triage.c.import.search')" prepend-inner-icon="mdi-magnify" clearable hide-details data-testid="issue-import-search" @click:clear="search = ''" />
      </div>
      <SkeletonList v-if="loading" :rows="4" quiet />
      <div v-else-if="repoId && !issues.length && !error" class="text-body-2 text-medium-emphasis py-4 text-center" data-testid="issue-import-empty">{{ t('triage.c.import.none') }}</div>
      <div v-else-if="issues.length" class="ii-list" data-testid="issue-import-list">
        <label v-for="i in issues" :key="i.number" class="ii-row" :class="{ 'ii-row--off': !!i.imported }" data-testid="issue-import-row">
          <v-checkbox-btn :model-value="picked.includes(i.number)" :disabled="!!i.imported" density="compact" class="flex-grow-0" @update:model-value="v => toggle(i.number, !!v)" />
          <span class="ii-row__main">
            <span class="tabular-nums text-medium-emphasis">#{{ i.number }}</span> {{ i.title }}
            <span v-if="i.imported" class="text-caption text-medium-emphasis d-block">
              {{ i.imported.requestNumber ? t('triage.c.import.asRequest', { number: requestLabel(i.imported.requestNumber) }) : t('triage.c.import.asWork') }}
            </span>
          </span>
          <a v-if="i.url" :href="i.url" target="_blank" rel="noopener" class="text-caption" @click.stop>{{ t('triage.c.import.open') }}</a>
        </label>
      </div>
      <div v-if="page > 1 || more" class="d-flex align-center ga-2">
        <v-btn size="small" variant="text" prepend-icon="mdi-chevron-left" :disabled="page <= 1 || loading" @click="go(page - 1)">{{ t('triage.c.import.prev') }}</v-btn>
        <span class="text-caption tabular-nums">{{ page }}</span>
        <v-btn size="small" variant="text" append-icon="mdi-chevron-right" :disabled="!more || loading" @click="go(page + 1)">{{ t('triage.c.import.next') }}</v-btn>
      </div>
    </div>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.close') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" :disabled="!picked.length" data-testid="issue-import-submit" @click="submit">{{ t('triage.c.import.submit', { n: picked.length }) }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.ii-form { display: flex; flex-direction: column; gap: 12px; }
.ii-pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.ii-list { border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px; overflow: hidden; }
.ii-row { display: flex; align-items: center; gap: 8px; padding: 6px 12px 6px 4px; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); cursor: pointer; }
.ii-row:last-child { border-bottom: 0; }
.ii-row--off { cursor: default; opacity: .7; }
.ii-row__main { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
@media (max-width: 599px) { .ii-pair { grid-template-columns: minmax(0, 1fr); } }
</style>
