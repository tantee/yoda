<script setup lang="ts">
import type { ProjectListItem, WorkflowDetail, WorkflowEntry, WorkflowList } from '@yoda/shared'
import { localized } from '~/utils/localized'

/**
 * Workflows (workflow customization §6): the built-in library, the department's workflows and, for a chosen
 * project, its own. Admins add department workflows and set the department policy; a project's PMs add its own.
 */
const { t, locale } = useI18n()
const api = useApi()
const router = useRouter()
const route = useRoute()
const { me } = useMe()
const { date } = useDateFormat()

const list = ref<WorkflowList | null>(null)
const projects = ref<ProjectListItem[]>([])
const projectId = ref<string | null>(typeof route.query.project === 'string' ? route.query.project : null)
const loadError = ref('')
const loadFailure = ref<unknown>(null)
const showArchived = ref(false)
const createOpen = ref(false)
const createMode = ref<'clone' | 'new' | 'import'>('new')
const source = ref<{ key: string; name: string; scope: string; projectId: string | null } | null>(null)

async function load() {
  loadError.value = ''
  try {
    const [l, ps] = await Promise.all([
      api<WorkflowList>('/workflows', { query: projectId.value ? { projectId: projectId.value } : {} }),
      projects.value.length ? Promise.resolve(projects.value) : api<ProjectListItem[]>('/projects'),
    ])
    list.value = l
    projects.value = ps.filter(p => p.status === 'active')
  } catch (e) {
    loadError.value = t(errorKey(e))
    loadFailure.value = e
  }
}
onMounted(load)
watch(projectId, (v) => {
  void router.replace({ query: v ? { project: v } : {} })
  void load()
})

const groups = computed(() => {
  const ws = (list.value?.workflows ?? []).filter(w => showArchived.value || !w.archived)
  return (['project', 'department', 'builtin'] as const)
    .map(scope => ({ scope, items: ws.filter(w => w.scope === scope) }))
    .filter(g => g.items.length || (g.scope === 'project' && projectId.value) || g.scope === 'department')
})
const projectItems = computed(() => projects.value.map(p => ({ value: p.id, title: p.name })))
const createProjects = computed(() => {
  if (me.value?.isAdmin) return projects.value.map(p => ({ id: p.id, name: p.name }))
  return list.value?.canEditProject && projectId.value ? projects.value.filter(p => p.id === projectId.value).map(p => ({ id: p.id, name: p.name })) : []
})
const canCreate = computed(() => !!list.value?.canEditDepartment || createProjects.value.length > 0)

function open(mode: 'clone' | 'new' | 'import', w?: WorkflowEntry) {
  createMode.value = mode
  source.value = w ? { key: w.key, name: localized(w.name, locale.value), scope: w.scope, projectId: w.projectId } : null
  createOpen.value = true
}
function created(d: WorkflowDetail) {
  void router.push(`/workflows/${d.entry.key}`)
}
const scopeIcon = (s: string) => (s === 'builtin' ? 'mdi-package-variant-closed' : s === 'department' ? 'mdi-domain' : 'mdi-folder-outline')
</script>

<template>
  <div data-testid="workflows-page">
    <PageHeader :title="t('workflowEditor.title')">
      <template #meta><span>{{ t('workflowEditor.hint') }}</span></template>
      <template #actions>
        <v-btn variant="text" prepend-icon="mdi-chart-timeline-variant" to="/workflows/report" data-testid="workflow-report-link">{{ t('workflowReport.open') }}</v-btn>
        <v-btn v-if="canCreate" variant="outlined" prepend-icon="mdi-file-upload-outline" data-testid="workflow-import" @click="open('import')">{{ t('workflowEditor.import') }}</v-btn>
        <v-btn v-if="canCreate" color="primary" variant="flat" prepend-icon="mdi-plus" data-testid="workflow-new" @click="open('new')">{{ t('workflowEditor.new') }}</v-btn>
      </template>
    </PageHeader>

    <ErrorState v-if="loadError" :title="loadError" :error="loadFailure" @retry="load" />
    <SkeletonList v-else-if="!list" />
    <template v-else>
      <div class="wf-filters mb-4">
        <v-autocomplete
          v-model="projectId"
          :items="projectItems"
          :label="t('workflowEditor.project')"
          :placeholder="t('workflowEditor.allProjects')"
          persistent-placeholder
          clearable
          hide-details
          density="compact"
          data-testid="workflows-project"
        />
        <v-switch v-model="showArchived" :label="t('workflowEditor.showArchived')" color="primary" hide-details density="compact" inset />
      </div>

      <section v-for="g in groups" :key="g.scope" class="mb-6" :data-testid="`workflows-${g.scope}`">
        <h2 class="text-subtitle-1 font-weight-medium mb-1">{{ t(`workflowEditor.group.${g.scope}`) }}</h2>
        <p class="text-body-2 text-medium-emphasis mb-3">{{ t(`workflowEditor.groupHint.${g.scope}`) }}</p>
        <EmptyState v-if="!g.items.length" :data-testid="`workflows-empty-${g.scope}`" icon="mdi-sitemap-outline" :title="t('workflowEditor.none')" :text="t(`workflowEditor.noneHint.${g.scope}`)" />
        <v-card v-else>
          <v-list lines="three" class="py-0">
            <template v-for="(w, i) in g.items" :key="w.key">
              <v-divider v-if="i > 0" />
              <v-list-item :to="`/workflows/${w.key}`" :data-testid="`workflow-${w.key}`">
                <template #prepend><v-icon :icon="scopeIcon(w.scope)" color="primary" /></template>
                <v-list-item-title class="wf-title">
                  <span class="font-weight-medium">{{ localized(w.name, locale) }}</span>
                  <v-chip v-if="w.version" size="x-small" variant="tonal">{{ t('workflowEditor.version', { n: w.version }) }}</v-chip>
                  <v-chip v-if="w.hasDraft" size="x-small" color="info" variant="tonal">{{ t('workflowEditor.draft') }}</v-chip>
                  <v-chip v-if="w.archived" size="x-small" variant="tonal">{{ t('workflowEditor.archived') }}</v-chip>
                  <v-chip v-if="w.hidden" size="x-small" variant="tonal">{{ t('workflowEditor.hidden') }}</v-chip>
                  <v-chip v-if="w.baseUpdate" size="x-small" color="warning" variant="tonal">{{ t('workflowEditor.baseUpdate') }}</v-chip>
                  <v-chip v-for="tag in w.policyTags" :key="tag" size="x-small" variant="outlined" prepend-icon="mdi-lock-outline">{{ t(`policyTag.${tag}`) }}</v-chip>
                </v-list-item-title>
                <v-list-item-subtitle>
                  <span v-if="w.description">{{ localized(w.description, locale) }}</span>
                  <span class="d-block">
                    {{ t('workflowEditor.steps', { n: w.stepCount }) }}
                    <template v-if="w.projectName"> · {{ w.projectName }}</template>
                    <template v-if="w.openItems"> · {{ t('workflowEditor.openItems', { n: w.openItems }) }}</template>
                    · {{ t('workflowEditor.updated', { at: date(w.updatedAt) }) }}
                  </span>
                </v-list-item-subtitle>
                <template v-if="canCreate && !w.archived" #append>
                  <v-btn
                    variant="text"
                    size="small"
                    prepend-icon="mdi-content-copy"
                    :data-testid="`workflow-clone-${w.key}`"
                    @click.prevent.stop="open('clone', w)"
                  >{{ t('workflowEditor.clone') }}</v-btn>
                </template>
              </v-list-item>
            </template>
          </v-list>
        </v-card>
      </section>

      <WorkflowPolicyCard v-if="me?.isAdmin" class="mt-2" @changed="load" />
    </template>

    <WorkflowCreateDialog
      v-model="createOpen"
      :mode="createMode"
      :source="source"
      :projects="createProjects"
      :can-department="!!list?.canEditDepartment"
      :project-id="projectId"
      @created="created"
    />
  </div>
</template>

<style scoped>
.wf-filters { display: flex; flex-wrap: wrap; gap: 12px 24px; align-items: center; }
.wf-filters > :first-child { flex: 1 1 260px; max-width: 420px; }
.wf-title { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; white-space: normal; }
</style>
