<script setup lang="ts">
import type { PublishedSurface, SurfaceFile } from '@yoda/shared'
import { CONTRACT_KIND_LABEL, RELATION_KIND_ICON } from '~/utils/relations'
import { errorParams } from '~/utils/errors'

/**
 * สิ่งที่โครงการเปิดให้ (work across projects phase C, 1.112.0, §7.2): what another project publishes for other projects,
 * for any staff member who may see it in the directory: its packages, API contract files at its latest release (or
 * its default branch), release notes of released versions, and knowledge it shared. Never its work items, discussions
 * or other code. From here a person asks its people (ถามโครงการนี้) or sends a request (ส่งคำขอ).
 */
const { t } = useI18n()
const { date } = useDateFormat()
const api = useApi()
const route = useRoute()
const id = computed(() => String(route.params.id))

const surface = ref<PublishedSurface | null>(null)
const loadError = ref<unknown>(null)
async function load() {
  try {
    surface.value = await api<PublishedSurface>(`/projects/${id.value}/published`)
    loadError.value = null
  } catch (e) {
    loadError.value = e
  }
}
onMounted(load)
watch(id, load)
useHead(() => ({ title: surface.value?.project.name ?? t('xp.surfacePage.title') }))

const file = ref<SurfaceFile | null>(null)
const fileLoading = ref<string | null>(null)
const fileError = ref('')
async function openFile(repoId: string, path: string) {
  fileLoading.value = `${repoId}:${path}`
  fileError.value = ''
  try {
    file.value = await api<SurfaceFile>(`/projects/${id.value}/published/file`, { query: { repoId, path } })
  } catch (e) {
    fileError.value = t(errorKey(e), errorParams(e, t))
  } finally {
    fileLoading.value = null
  }
}
const fileOpen = computed({ get: () => !!file.value, set: (v) => { if (!v) file.value = null } })

const asking = ref(false)
const requesting = ref(false)
const sentNote = ref('')
const FILE_ICON: Record<string, string> = { graphql: 'mdi-graphql', openapi: 'mdi-api', proto: 'mdi-protocol', types: 'mdi-language-typescript', readme: 'mdi-book-open-variant', other: 'mdi-file-document-outline' }
const fileCount = computed(() => surface.value?.contracts.reduce((n, r) => n + r.files.length, 0) ?? 0)
</script>

<template>
  <div>
    <PageHeader :title="surface?.project.name ?? t('xp.surfacePage.title')">
      <template #context><NuxtLink to="/directory">{{ t('xp.directory.title') }}</NuxtLink></template>
      <template #meta><span class="text-body-2 text-medium-emphasis">{{ t('xp.surfacePage.sub') }}</span></template>
      <template v-if="surface" #actions>
        <v-btn v-if="surface.askFrom.length" variant="flat" color="primary" prepend-icon="mdi-comment-question-outline" data-testid="surface-ask" @click="asking = true">{{ t('xp.surfacePage.ask') }}</v-btn>
        <v-btn v-if="surface.askFrom.length" variant="outlined" prepend-icon="mdi-send-outline" data-testid="surface-request" @click="requesting = true">{{ t('xp.send.open') }}</v-btn>
      </template>
    </PageHeader>
    <ErrorState v-if="loadError && !surface" :error="loadError" @retry="load" />
    <v-card v-else-if="!surface"><SkeletonList :rows="4" /></v-card>
    <template v-else>
      <p v-if="surface.project.description" class="text-body-1 mb-4 surface-desc">{{ surface.project.description }}</p>
      <v-alert v-if="surface.noAi" type="warning" variant="tonal" density="compact" class="mb-4" data-testid="surface-no-ai">{{ t('xp.surfacePage.noAi') }}</v-alert>
      <v-alert v-else-if="!surface.member && !surface.relations.length" type="info" variant="tonal" density="compact" class="mb-4" data-testid="surface-no-relation">{{ t('xp.surfacePage.noRelation') }}</v-alert>

      <div class="surface-grid">
        <div class="surface-col">
          <v-card class="mb-4">
            <v-card-title class="text-subtitle-1">{{ t('xp.surfacePage.contracts') }}<span class="text-medium-emphasis text-body-2 ml-1 tabular-nums">({{ fileCount }})</span></v-card-title>
            <v-card-text>
              <v-alert v-if="fileError" type="error" variant="tonal" density="compact" class="mb-2">{{ fileError }}</v-alert>
              <EmptyState v-if="!fileCount" icon="mdi-file-code-outline" :title="t('xp.surfacePage.noContracts')" />
              <div v-for="r in surface.contracts.filter(c => c.files.length)" :key="r.repoId" class="mb-3" data-testid="surface-repo">
                <div class="text-body-2 font-weight-medium d-flex align-center ga-2 flex-wrap">
                  <v-icon icon="mdi-source-repository" size="16" aria-hidden="true" /><code>{{ r.repoPath }}</code>
                  <v-chip size="x-small" :prepend-icon="r.refKind === 'tag' ? 'mdi-tag-outline' : 'mdi-source-branch'" variant="outlined">{{ r.ref }}</v-chip>
                  <span v-if="r.partial" class="text-caption text-medium-emphasis">{{ t('xp.surfacePage.partial') }}</span>
                </div>
                <v-list density="compact" class="py-0">
                  <v-list-item
                    v-for="f in r.files"
                    :key="f.path"
                    :prepend-icon="FILE_ICON[f.kind]"
                    :title="f.path"
                    link
                    data-testid="surface-file"
                    @click="openFile(r.repoId, f.path)"
                  >
                    <template #append><v-progress-circular v-if="fileLoading === `${r.repoId}:${f.path}`" size="16" width="2" indeterminate /></template>
                  </v-list-item>
                </v-list>
              </div>
            </v-card-text>
          </v-card>
          <v-card class="mb-4">
            <v-card-title class="text-subtitle-1">{{ t('xp.surfacePage.releases') }}</v-card-title>
            <v-card-text>
              <EmptyState v-if="!surface.releases.length" icon="mdi-tag-outline" :title="t('xp.surfacePage.noReleases')" />
              <v-expansion-panels v-else variant="accordion" data-testid="surface-releases">
                <v-expansion-panel v-for="r in surface.releases" :key="r.version">
                  <v-expansion-panel-title>
                    <span class="font-weight-medium">{{ r.version }}</span>
                    <span v-if="r.releasedAt" class="text-caption text-medium-emphasis ml-2">{{ date(r.releasedAt) }}</span>
                  </v-expansion-panel-title>
                  <v-expansion-panel-text><div class="surface-notes text-body-2">{{ r.notes || t('xp.surfacePage.noNotes') }}</div></v-expansion-panel-text>
                </v-expansion-panel>
              </v-expansion-panels>
            </v-card-text>
          </v-card>
          <v-card class="mb-4">
            <v-card-title class="text-subtitle-1">{{ t('xp.surfacePage.knowledge') }}</v-card-title>
            <v-card-text>
              <EmptyState v-if="!surface.knowledge.length" icon="mdi-book-open-page-variant-outline" :title="t('xp.surfacePage.noKnowledge')" />
              <v-expansion-panels v-else variant="accordion" data-testid="surface-knowledge">
                <v-expansion-panel v-for="k in surface.knowledge" :key="k.id">
                  <v-expansion-panel-title>
                    <span class="font-weight-medium">{{ k.title }}</span>
                    <v-chip size="x-small" variant="outlined" class="ml-2">{{ t(`xp.share.${k.share}`) }}</v-chip>
                  </v-expansion-panel-title>
                  <v-expansion-panel-text><div class="surface-notes text-body-2">{{ k.body }}</div></v-expansion-panel-text>
                </v-expansion-panel>
              </v-expansion-panels>
            </v-card-text>
          </v-card>
        </div>
        <div class="surface-side">
          <v-card class="mb-4">
            <v-card-text>
              <dl class="surface-facts">
                <dt>{{ t('xp.surface.packages') }}</dt>
                <dd>
                  <div v-for="p in surface.packages" :key="p.name"><code>{{ p.name }}</code><span v-if="p.version" class="text-caption text-medium-emphasis"> {{ p.version }}</span></div>
                  <span v-if="!surface.packages.length">–</span>
                </dd>
                <dt>{{ t('xp.surface.apis') }}</dt>
                <dd>{{ surface.apiKinds.map(k => CONTRACT_KIND_LABEL[k]).join(', ') || '–' }}</dd>
                <dt>{{ t('xp.surface.contacts') }}</dt>
                <dd>{{ surface.contacts.map(p => p.name).join(', ') || t('xp.surface.contactsDefault') }}</dd>
                <dt>{{ t('xp.surfacePage.linked') }}</dt>
                <dd>
                  <div v-for="r in surface.relations" :key="r.id">
                    <v-icon :icon="RELATION_KIND_ICON[r.kind]" size="14" aria-hidden="true" /> {{ r.project.name }} <span class="text-medium-emphasis">· {{ t(`xp.kind.${r.kind}`) }}</span>
                  </div>
                  <span v-if="!surface.relations.length">–</span>
                </dd>
              </dl>
            </v-card-text>
          </v-card>
          <p class="text-caption text-medium-emphasis">{{ t('xp.surfacePage.privacy') }}</p>
        </div>
      </div>
    </template>

    <AppDialog v-model="fileOpen" :title="file ? file.path : ''" size="editor" data-testid="surface-file-dialog">
      <template v-if="file">
        <div class="text-caption text-medium-emphasis mb-2">
          <code>{{ file.repoPath }}</code> @ {{ file.ref }}
          <span v-if="file.masked"> · {{ t('xp.surfacePage.masked', { n: file.masked }) }}</span>
          <span v-if="file.truncated"> · {{ t('xp.surfacePage.truncated') }}</span>
        </div>
        <pre class="surface-code" data-testid="surface-file-content">{{ file.content }}</pre>
      </template>
      <template #actions>
        <v-spacer />
        <v-btn variant="flat" color="primary" @click="file = null">{{ t('common.close') }}</v-btn>
      </template>
    </AppDialog>
    <XpAskDialog v-model="asking" :to="surface ? { id: surface.project.id, name: surface.project.name } : null" :ask-from="surface?.askFrom ?? null" @sent="sentNote = t('xp.ask.sent', { name: surface?.project.name ?? '' })" />
    <XpRequestDialog
      :model-value="requesting"
      :draft="surface ? { toProjectId: surface.project.id, toProjectName: surface.project.name } : null"
      @update:model-value="v => (requesting = v)"
      @sent="r => (sentNote = t('xp.send.sent', { number: `R-${r.number}`, project: r.toProjectName }))"
    />
    <v-snackbar :model-value="!!sentNote" color="success" timeout="4000" @update:model-value="v => { if (!v) sentNote = '' }">{{ sentNote }}</v-snackbar>
  </div>
</template>

<style scoped>
.surface-desc { white-space: pre-wrap; overflow-wrap: anywhere; max-width: 900px; }
.surface-grid { display: grid; grid-template-columns: minmax(0, 1fr) 300px; gap: 16px; align-items: start; }
.surface-col { min-width: 0; }
.surface-facts { display: grid; grid-template-columns: 1fr; gap: 4px; margin: 0; font-size: 14px; }
.surface-facts dt { color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); margin-top: 8px; }
.surface-facts dt:first-child { margin-top: 0; }
.surface-facts dd { margin: 0; overflow-wrap: anywhere; }
.surface-notes { white-space: pre-wrap; overflow-wrap: anywhere; }
.surface-code { white-space: pre; overflow: auto; max-height: 65vh; font-size: 12.5px; line-height: 1.5; background: rgb(var(--v-theme-background)); border-radius: 6px; padding: 12px; }
@media (max-width: 959px) { .surface-grid { grid-template-columns: minmax(0, 1fr); } }
</style>
