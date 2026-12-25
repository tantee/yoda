<script setup lang="ts">
import { AGENT_PRESETS, type AgentTask, type AgentTaskList, type KnowledgeRepoStatus, type ProjectDesignSystem } from '@yoda/shared'
import AgentTaskCard from '~/components/agent/TaskCard.vue'
import ReadDialog from '~/components/knowledge/ReadDialog.vue'
import { agentErrorText, canDecideAgentTask, isLiveAgentTask } from '~/utils/agentTasks'
import { saveText } from '~/utils/knowledgeReview'

/**
 * Knowledge from code (1.117.13, preset เริ่มความรู้จากโค้ด): when a repository is linked a read-only runner agent
 * reads it and drafts knowledge for people to confirm. 1.118.0: the card shows when each repository was last read, at
 * which commit and whether its code moved since; staff who see the project start a read of the ones they pick (what to
 * look for, and a check of the knowledge Yoda has); and the project's design document opens and downloads here. One read
 * runs at a time: a waiting one takes more in, a running one has to finish first.
 */
const props = defineProps<{ projectId: string; canStart: boolean; canManage: boolean }>()
const emit = defineEmits<{ changed: []; open: [id: string] }>()

const { t, te } = useI18n()
const { relative } = useDateFormat()
const { me } = useMe()
const api = useApi()
const list = ref<AgentTaskList | null>(null)
const error = ref('')
const notice = ref('')
const repos = ref<KnowledgeRepoStatus[]>([])
const design = ref<ProjectDesignSystem | null>(null)
const dialog = ref(false)
const busyId = ref<string | null>(null)
const showAll = ref(false)

const tasks = computed(() => list.value?.tasks ?? [])
const shown = computed(() => (showAll.value ? tasks.value : tasks.value.slice(0, 3)))
const live = computed(() => tasks.value.some(isLiveAgentTask))
/** Past the queue: its scope is fixed until it ends. */
const running = computed(() => tasks.value.some((x) => isLiveAgentTask(x) && x.state !== 'queued'))
const ready = computed(() => tasks.value.some((x) => x.state === 'submitted'))
/** The newest read that checks existing knowledge, when it had no room for all of it. */
const partial = computed(() => {
  const x = tasks.value.find((r) => r.knowledgeIds?.length && (isLiveAgentTask(r) || r.state === 'submitted' || r.state === 'accepted'))
  return x?.knowledgeLeft ? { live: isLiveAgentTask(x), n: x.knowledgeIds.length, left: x.knowledgeLeft } : null
})
const hasHistory = computed(() => tasks.value.some((x) => x.state === 'submitted' || x.state === 'accepted'))

async function load() {
  try {
    list.value = await api<AgentTaskList>(`/projects/${props.projectId}/agent-tasks`, { query: { preset: 'codebase-onboarding' } })
    error.value = ''
  } catch (e) {
    error.value = t(errorKey(e))
  }
}

/** Asks the code hosts where each branch is, so only on opening and when a read ends, not on every poll. */
async function loadRepos() {
  const [r, d] = await Promise.all([
    api<KnowledgeRepoStatus[]>(`/projects/${props.projectId}/knowledge/repos`).catch(() => null),
    api<ProjectDesignSystem>(`/projects/${props.projectId}/design-system`).catch(() => null),
  ])
  if (r) repos.value = r
  design.value = d
}

let poll: ReturnType<typeof setInterval> | null = null
function syncPoll() {
  if (typeof window === 'undefined') return
  if (live.value && !poll) {
    poll = setInterval(() => {
      if (!document.hidden) void load()
    }, 5000)
  } else if (!live.value && poll) {
    clearInterval(poll)
    poll = null
  }
}
watch(live, (now, before) => {
  syncPoll()
  // A read ended: its drafts and what it read are new.
  if (before && !now) {
    void loadRepos()
    emit('changed')
  }
})
onBeforeUnmount(() => {
  if (poll) clearInterval(poll)
})

async function onStarted() {
  notice.value = t('knowledge.onboarding.queued')
  await load()
  emit('changed')
}

async function act(x: AgentTask, what: 'cancel' | 'accept' | 'discard') {
  busyId.value = x.id
  error.value = ''
  try {
    await api(`/agent-tasks/${x.id}/${what}`, { method: 'POST' })
  } catch (e) {
    error.value = agentErrorText(e, t, te)
  } finally {
    busyId.value = null
    await load()
    emit('changed')
  }
}

const STATE_COLOR = { never: undefined, current: 'success', moved: 'warning', unknown: undefined } as const
const reload = async () => {
  await Promise.all([load(), loadRepos()])
}
defineExpose({ reload })
onMounted(reload)
</script>

<template>
  <v-card v-if="canStart || tasks.length" data-testid="knowledge-onboarding">
    <div class="card-head">
      <h2 class="d-flex align-center ga-2">
        <v-icon icon="mdi-book-plus-outline" size="18" aria-hidden="true" />{{ t('knowledge.onboarding.title') }}
      </h2>
      <span v-if="list" class="text-caption text-medium-emphasis tabular-nums">
        {{ list.monthBudget == null ? t('agentTasks.monthMinutes', { n: list.monthMinutes }) : t('agentTasks.monthMinutesOf', { n: list.monthMinutes, budget: list.monthBudget }) }}
      </span>
    </div>
    <div class="card-body">
      <p class="text-body-2 text-medium-emphasis mb-3">{{ t('knowledge.onboarding.intro') }}</p>
      <RunnerMinutesNote v-if="list?.minutes" :project-id="list.minutes.projectId" :minutes="list.minutes" class="mb-3" />
      <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="onboarding-error">{{ error }}</v-alert>
      <v-alert v-if="notice" type="info" variant="tonal" density="compact" class="mb-3" data-testid="onboarding-notice">{{ notice }}</v-alert>
      <v-alert v-if="ready" type="info" variant="tonal" density="compact" class="mb-3" data-testid="onboarding-ready">{{ t('knowledge.onboarding.readyHint') }}</v-alert>
      <v-alert v-else-if="hasHistory && !live" type="success" variant="tonal" density="compact" class="mb-3" data-testid="onboarding-done">{{ t('knowledge.onboarding.doneHint') }}</v-alert>
      <v-alert v-if="partial" type="warning" variant="tonal" density="compact" class="mb-3" data-testid="read-left">{{ t(partial.live ? 'knowledge.read.leftLive' : 'knowledge.read.leftDone', { n: partial.n, left: partial.left }) }}</v-alert>
      <ul v-if="repos.length" class="ko__repos" data-testid="read-repos">
        <li v-for="r in repos" :key="r.repoId" class="ko__repo" :data-state="r.state" data-testid="read-repo-row">
          <a :href="r.webUrl" target="_blank" rel="noopener noreferrer" class="ko__path">{{ r.path }}</a>
          <v-chip size="x-small" variant="tonal" :color="r.live ? 'primary' : STATE_COLOR[r.state]">{{ t(r.live ? 'knowledge.read.reading' : `knowledge.read.state.${r.state}`) }}</v-chip>
          <span class="ko__when">
            <template v-if="r.readAt">{{ t('knowledge.read.last', { when: relative(r.readAt) }) }}<template v-if="r.readCommit"> · <code>{{ r.readCommit.slice(0, 8) }}</code></template><template v-if="r.state === 'moved' && r.headCommit"> → <code>{{ r.headCommit.slice(0, 8) }}</code></template></template>
          </span>
        </li>
      </ul>
      <div v-if="design" class="ko__repo ko__design" data-testid="design-row-doc">
        <v-icon icon="mdi-palette-outline" size="18" aria-hidden="true" />
        <span class="font-weight-medium">{{ t('knowledge.design.title') }}</span>
        <v-chip size="x-small" variant="tonal" :color="design.status === 'draft' || design.proposalId ? 'warning' : 'success'">{{ t(design.proposalId ? 'knowledge.design.proposal' : `knowledge.statuses.${design.status}`) }}</v-chip>
        <v-spacer />
        <v-btn variant="text" size="small" color="primary" data-testid="design-open" @click="emit('open', design.proposalId ?? design.entryId)">{{ t('knowledge.design.open') }}</v-btn>
        <v-btn variant="text" size="small" color="primary" prepend-icon="mdi-download" data-testid="design-doc-download" @click="saveText('DESIGN.md', design.markdown)">DESIGN.md</v-btn>
      </div>
      <v-btn v-if="canStart" color="primary" variant="flat" prepend-icon="mdi-robot-outline" :disabled="running" data-testid="knowledge-onboard" @click="dialog = true">
        {{ running ? t('knowledge.onboarding.running') : live ? t('knowledge.read.addToQueued') : hasHistory ? t('knowledge.onboarding.rerun') : t('knowledge.onboarding.start') }}
      </v-btn>
    </div>
    <AgentTaskCard
      v-for="x in shown"
      :key="x.id"
      :task="x"
      :preset-title="AGENT_PRESETS['codebase-onboarding'].title"
      :can-decide="canDecideAgentTask(x, me, canManage)"
      :busy="busyId === x.id"
      @cancel="act(x, 'cancel')"
      @accept="act(x, 'accept')"
      @discard="act(x, 'discard')"
    />
    <div v-if="tasks.length > 3" class="px-4 pb-2">
      <v-btn variant="text" size="small" color="primary" data-testid="onboarding-show-all" @click="showAll = !showAll">{{ showAll ? t('status.showLess') : t('status.showAll') }}</v-btn>
    </div>
    <ReadDialog v-model="dialog" :project-id="projectId" :repos="repos" @started="onStarted" />
  </v-card>
</template>

<style scoped>
.ko__repos { list-style: none; margin: 0 0 12px; padding: 0; }
.ko__repo { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; padding: 7px 0; font-size: .875rem; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.ko__path { color: inherit; font-weight: 500; text-decoration: none; overflow-wrap: anywhere; min-width: 0; }
.ko__path:hover { color: rgb(var(--v-theme-primary)); }
.ko__when { font-size: .8125rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.ko__design { margin-bottom: 12px; }
</style>
