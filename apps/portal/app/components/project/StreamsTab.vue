<script setup lang="ts">
import type { ProjectMember, Stream, StreamStatus } from '@yoda/shared'

/**
 * Large projects D1/D2/D3: the project's streams (สายงาน). The PM adds them and names each lead; a lead edits their own
 * stream (names, description, status). A stream in "stream branch" mode gets `stream/<key>` on every repo when the PM
 * or its lead asks; trunk (the default) keeps everything on main behind feature flags.
 */
const props = defineProps<{ projectId: string; members: ProjectMember[]; canManage: boolean; meId: string | null }>()
const emit = defineEmits<{ changed: [] }>()

const { t, locale } = useI18n()
const api = useApi()
const streams = ref<Stream[] | null>(null)
const error = ref('')
const dialogOpen = ref(false)
const editing = ref<Stream | null>(null)
const branchBusy = ref<string | null>(null)
const branchResult = ref<{ streamId: string; ok: boolean; text: string } | null>(null)

const name = (s: Stream) => (locale.value === 'en' && s.nameEn ? s.nameEn : s.nameTh)
const isLead = (s: Stream) => !!props.meId && s.leadId === props.meId
const canEdit = (s: Stream) => props.canManage || isLead(s)
const STATUS_COLOR: Record<StreamStatus, string> = { planning: 'default', active: 'primary', awaiting_release: 'warning', released: 'success', paused: 'grey' }

async function load() {
  try {
    streams.value = await api<Stream[]>(`/projects/${props.projectId}/streams`)
    error.value = ''
  } catch (e) {
    error.value = t(errorKey(e))
  }
}

function openNew() {
  editing.value = null
  dialogOpen.value = true
}
function openEdit(s: Stream) {
  editing.value = s
  dialogOpen.value = true
}
async function onSaved() {
  await load()
  emit('changed')
}

async function createBranch(s: Stream) {
  branchBusy.value = s.id
  branchResult.value = null
  try {
    const r = await api<{ repos: { repoPath: string; error: string | null }[] }>(`/streams/${s.id}/branch`, { method: 'POST' })
    const failed = r.repos.filter(x => x.error)
    branchResult.value = {
      streamId: s.id,
      ok: !failed.length,
      text: failed.length ? t('streams.branchFailed', { repos: failed.map(x => x.repoPath).join(', ') }) : t('streams.branchDone', { branch: `stream/${s.key}`, n: r.repos.length }),
    }
    await load()
  } catch (e) {
    const reason = (e as { data?: { reason?: string } })?.data?.reason
    branchResult.value = { streamId: s.id, ok: false, text: reason === 'no_repos' ? t('streams.noRepos') : t(errorKey(e)) }
  } finally {
    branchBusy.value = null
  }
}

onMounted(load)
defineExpose({ reload: load })
</script>

<template>
  <div data-testid="streams-tab">
    <div class="d-flex align-center justify-space-between flex-wrap ga-2 mb-3">
      <p class="text-body-2 text-medium-emphasis mb-0 streams-intro">{{ t('streams.intro') }}</p>
      <v-btn v-if="canManage" color="primary" prepend-icon="mdi-plus" data-testid="stream-new" @click="openNew">{{ t('streams.new') }}</v-btn>
    </div>
    <ErrorState v-if="error && !streams" @retry="load" />
    <SkeletonDetail v-else-if="!streams" quiet />
    <EmptyState v-else-if="!streams.length" icon="mdi-source-branch" :title="t('streams.empty')" :text="t('streams.emptyHint')" data-testid="streams-empty" />
    <div v-else class="streams-grid">
      <v-card v-for="s in streams" :key="s.id" class="stream-card" data-testid="stream-card" :data-key="s.key">
        <div class="d-flex align-start justify-space-between ga-2">
          <div class="min-w-0">
            <h3 class="text-subtitle-1 font-weight-medium mb-0">{{ name(s) }}</h3>
            <div class="text-caption text-medium-emphasis"><code>{{ s.key }}</code></div>
          </div>
          <v-btn v-if="canEdit(s)" icon="mdi-pencil-outline" size="small" variant="text" :aria-label="t('streams.edit')" :title="t('streams.edit')" data-testid="stream-edit" @click="openEdit(s)" />
        </div>
        <p v-if="s.description" class="text-body-2 mt-2 mb-0 stream-desc">{{ s.description }}</p>
        <div class="d-flex flex-wrap align-center ga-2 mt-3">
          <v-chip size="small" :color="STATUS_COLOR[s.status]" variant="tonal" data-testid="stream-status">{{ t(`streams.status.${s.status}`) }}</v-chip>
          <v-chip size="small" variant="outlined" prepend-icon="mdi-account-star-outline">{{ s.leadName ?? t('streams.noLead') }}</v-chip>
          <v-chip size="small" variant="outlined" :prepend-icon="s.branchMode === 'stream' ? 'mdi-source-branch' : 'mdi-source-commit'">
            {{ s.branchMode === 'stream' ? `stream/${s.key}` : t('streams.trunk') }}
          </v-chip>
        </div>
        <div class="text-body-2 mt-3 tabular-nums" data-testid="stream-counts">
          {{ t('streams.counts', { active: s.counts.active, done: s.counts.done, total: s.counts.total }) }}
        </div>
        <v-alert v-if="s.suggestAwaitingRelease && canEdit(s)" type="info" variant="tonal" density="compact" class="mt-3" data-testid="stream-suggest">{{ t('streams.suggestAwaiting') }}</v-alert>
        <div v-if="s.branchMode === 'stream' && !s.branchCreatedAt && canEdit(s)" class="mt-3">
          <v-btn size="small" variant="tonal" color="primary" prepend-icon="mdi-source-branch-plus" :loading="branchBusy === s.id" data-testid="stream-branch" @click="createBranch(s)">
            {{ t('streams.createBranch', { branch: `stream/${s.key}` }) }}
          </v-btn>
        </div>
        <v-alert v-if="branchResult?.streamId === s.id" :type="branchResult.ok ? 'success' : 'warning'" variant="tonal" density="compact" class="mt-2" data-testid="stream-branch-result">{{ branchResult.text }}</v-alert>
      </v-card>
    </div>
    <ProjectStreamDialog v-model="dialogOpen" :project-id="projectId" :stream="editing" :members="members" :can-manage="canManage" @saved="onSaved" />
  </div>
</template>

<style scoped>
.streams-intro { max-width: 70ch; }
.streams-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 16px; }
.stream-card { padding: 16px; min-width: 0; }
.stream-desc { white-space: pre-wrap; overflow-wrap: anywhere; }
.min-w-0 { min-width: 0; }
</style>
