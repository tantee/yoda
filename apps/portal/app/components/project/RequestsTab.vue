<script setup lang="ts">
import type { InboxLayout, WorkflowTemplateSummary, WorkItem } from '@yoda/shared'

/**
 * The project's "คำขอ" tab (request triage, docs/design/request-triage.md §11): the inbox (TriageInboxView: the list,
 * board and matrix, filters, saved views, bulk actions), or the incoming / outgoing panels of requests between
 * projects (work across projects, 1.109.0). Phase C (1.113.0) adds importing the open issues of a linked repository
 * as requests (D12).
 */
const props = defineProps<{ projectId: string; templates: WorkflowTemplateSummary[]; items: WorkItem[] | null; initialView?: InboxLayout }>()
const emit = defineEmits<{ changed: [] }>()
const { t } = useI18n()
const route = useRoute()
const router = useRouter()

// Work across projects (1.109.0): the inbox, or the incoming / outgoing panels of requests between projects.
// 1.112.0: and the questions between projects (คำถาม).
// The address names the view, so a link to another one works while this tab is open.
const XP = { incoming: 'in', outgoing: 'out', questions: 'questions' } as const
type View = 'inbox' | keyof typeof XP
const view = computed<View>({
  get: () => (Object.keys(XP) as (keyof typeof XP)[]).find(v => XP[v] === route.query.xp) ?? 'inbox',
  set: (v) => { void router.replace({ query: { ...route.query, xp: v === 'inbox' ? undefined : XP[v] } }) },
})
const xpCounts = ref<{ incoming: number; outgoing: number } | null>(null)
const questionsOpen = ref<number | null>(null)
const inbox = ref<{ load: () => Promise<void> } | null>(null)
async function openFromPanel(requestId: string) {
  await router.replace({ query: { ...route.query, xp: undefined, request: requestId } })
}
const sendOpen = ref(false)
const importOpen = ref(false)
const xpPanel = ref<{ load: () => Promise<void> } | null>(null)
</script>

<template>
  <div data-testid="requests-tab">
    <div class="inbox-views mb-3">
      <v-btn-toggle v-model="view" mandatory density="compact" variant="outlined" divided color="primary" data-testid="inbox-view">
        <v-btn value="inbox" data-testid="inbox-view-inbox">{{ t('xp.panels.inbox') }}</v-btn>
        <v-btn value="incoming" data-testid="inbox-view-incoming">{{ t('xp.panels.incoming') }}<span v-if="xpCounts" class="ml-1 tabular-nums">({{ xpCounts.incoming }})</span></v-btn>
        <v-btn value="outgoing" data-testid="inbox-view-outgoing">{{ t('xp.panels.outgoing') }}<span v-if="xpCounts" class="ml-1 tabular-nums">({{ xpCounts.outgoing }})</span></v-btn>
        <v-btn value="questions" data-testid="inbox-view-questions">{{ t('xp.questions.tab') }}<span v-if="questionsOpen" class="ml-1 tabular-nums">({{ questionsOpen }})</span></v-btn>
      </v-btn-toggle>
      <v-spacer />
      <v-btn variant="outlined" prepend-icon="mdi-source-branch-plus" data-testid="issue-import-open" @click="importOpen = true">{{ t('triage.c.import.button') }}</v-btn>
      <v-btn variant="outlined" prepend-icon="mdi-send-outline" data-testid="xp-send-open" @click="sendOpen = true">{{ t('xp.send.open') }}</v-btn>
    </div>
    <XpQuestions v-if="view === 'questions'" :project-id="projectId" @counts="c => (questionsOpen = c.open)" />
    <XpPanels v-else-if="view !== 'inbox'" ref="xpPanel" :key="view" :project-id="projectId" :side="view" @open="openFromPanel" @counts="c => (xpCounts = c)" />
    <TriageInboxView v-else ref="inbox" :project-id="projectId" :templates="templates" :items="items" :initial-view="props.initialView" @changed="emit('changed')" />
    <XpRequestDialog v-model="sendOpen" :from-project-id="projectId" @sent="() => { view = 'outgoing'; xpPanel?.load() }" />
    <TriageIssueImportDialog v-model="importOpen" :project-id="projectId" @imported="() => { inbox?.load(); emit('changed') }" />
  </div>
</template>

<style scoped>
.inbox-views { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
</style>
