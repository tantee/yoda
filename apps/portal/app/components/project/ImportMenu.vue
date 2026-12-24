<script setup lang="ts">
import type { Repo, WorkItemDetail } from '@yoda/shared'

/**
 * "นำเข้า" in งาน and คำขอ: every way to bring work in from a linked repository. `canWork`: may start work items here
 * (from an issue, a merge request or a branch); `canRequest`: reads the request inbox, which takes issues as requests.
 * The server decides who may; each dialog says why not, and lets the person choose the repository.
 */
const props = defineProps<{ projectId: string; canWork: boolean; canRequest: boolean }>()
const emit = defineEmits<{ requests: [] }>()
const { t } = useI18n()
const api = useApi()

/** null: not known (yet), so nothing is held back. Read at each opening: a repository may have just been linked. */
const repos = ref<number | null>(null)
async function onMenu(open: boolean) {
  if (open) repos.value = await api<Repo[]>(`/projects/${props.projectId}/repos`).then(r => r.length, () => null)
}
const noRepo = computed(() => repos.value === 0)

const issueOpen = ref(false)
const branchOpen = ref(false)
const requestsOpen = ref(false)
const openItem = (item: WorkItemDetail) => navigateTo(`/work-items/${item.id}`)
</script>

<template>
  <div v-if="canWork || canRequest" class="import-menu">
    <v-menu location="bottom end" @update:model-value="onMenu">
      <template #activator="{ props: menu }">
        <v-btn v-bind="menu" variant="outlined" prepend-icon="mdi-tray-arrow-down" append-icon="mdi-menu-down" data-testid="import-menu">{{ t('projects.import.action') }}</v-btn>
      </template>
      <v-list max-width="380" class="import-menu__list" data-testid="import-menu-list">
        <v-list-item v-if="noRepo" :title="t('triage.c.import.noRepo')" data-testid="import-no-repo" />
        <template v-if="canWork">
          <v-list-item :disabled="noRepo" prepend-icon="mdi-source-branch-plus" :title="t('gitlab.import.title')" :subtitle="t('projects.import.issueHint')" data-testid="import-issue-open" @click="issueOpen = true" />
          <v-list-item :disabled="noRepo" prepend-icon="mdi-source-pull" :title="t('branchImport.newOpen')" :subtitle="t('branchImport.newHint')" data-testid="branch-import-new" @click="branchOpen = true" />
        </template>
        <v-list-item v-if="canRequest" :disabled="noRepo" prepend-icon="mdi-inbox-arrow-down-outline" :title="t('triage.c.import.title')" :subtitle="t('projects.import.requestsHint')" data-testid="issue-import-open" @click="requestsOpen = true" />
      </v-list>
    </v-menu>
    <template v-if="canWork">
      <ProjectImportIssueDialog v-model="issueOpen" :project-id="projectId" @created="openItem" />
      <WorkItemImportBranchDialog v-model="branchOpen" :project-id="projectId" @created="openItem" />
    </template>
    <TriageIssueImportDialog v-if="canRequest" v-model="requestsOpen" :project-id="projectId" @imported="emit('requests')" />
  </div>
</template>

<style scoped>
.import-menu { display: flex; }
/* The hints say which import to pick: never cut them. */
.import-menu__list :deep(.v-list-item-title), .import-menu__list :deep(.v-list-item-subtitle) { white-space: normal; -webkit-line-clamp: unset; }
</style>
