<script setup lang="ts">
import { computed, ref, useApi, useI18n, watch } from '#imports'
import { AGENT_IDLE_RULE_RUNNER_VERSION, AGENT_RUN_CEILING_MINUTES, AGENT_RUN_IDLE_MINUTES, KNOWLEDGE_READ_MAX_REPOS, KNOWLEDGE_REVIEW_MAX, KNOWLEDGE_TOPICS, knowledgeReadCostGuide, type AgentTask, type KnowledgeRepoStatus, type KnowledgeTopic } from '@yoda/shared'
import AppDialog from '~/components/AppDialog.vue'
import { agentErrorText } from '~/utils/agentTasks'

/**
 * Starting a read of the code (1.118.0): which repositories, what to look for, whether to check the knowledge Yoda
 * already has, and a note for the agent. The cost guide follows the number of topics; time follows the runner's shared rule.
 */
const props = defineProps<{ modelValue: boolean; projectId: string; repos: KnowledgeRepoStatus[] }>()
const emit = defineEmits<{ 'update:modelValue': [boolean]; started: [] }>()
const { t, te } = useI18n()
const api = useApi()

const repoIds = ref<string[]>([])
const topics = ref<KnowledgeTopic[]>([])
const review = ref(true)
const note = ref('')
const busy = ref(false)
const error = ref('')
const ids = computed(() => props.repos.slice(0, KNOWLEDGE_READ_MAX_REPOS).map(r => r.repoId))
const all = computed(() => ids.value.length > 0 && ids.value.every(id => repoIds.value.includes(id)))
const cost = computed(() => knowledgeReadCostGuide(topics.value.length))
const ready = computed(() => repoIds.value.length > 0 && repoIds.value.length <= KNOWLEDGE_READ_MAX_REPOS && (review.value || topics.value.length > 0))

watch(() => props.modelValue, (open) => {
  if (!open) return
  // The repositories whose code moved are the ones worth reading again; without any, all of them.
  const stale = props.repos.filter(r => r.state !== 'current').map(r => r.repoId)
  repoIds.value = (stale.length ? stale : ids.value).slice(0, KNOWLEDGE_READ_MAX_REPOS)
  topics.value = ['overview']
  review.value = true
  note.value = ''
  error.value = ''
}, { immediate: true })

async function start() {
  if (busy.value || !ready.value) return
  busy.value = true
  error.value = ''
  try {
    await api<AgentTask>(`/projects/${props.projectId}/knowledge/onboarding`, {
      method: 'POST',
      body: { repoIds: repoIds.value, topics: topics.value, review: review.value, ...(note.value.trim() ? { note: note.value.trim() } : {}) },
    })
    emit('started')
    emit('update:modelValue', false)
  } catch (e) {
    error.value = agentErrorText(e, t, te)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <AppDialog :model-value="modelValue" :title="t('knowledge.read.title')" size="form" scrollable :busy="busy" data-testid="read-dialog" @update:model-value="v => emit('update:modelValue', v)">
    <v-alert v-if="error" type="error" variant="tonal" density="compact" class="mb-3" data-testid="read-error">{{ error }}</v-alert>
    <fieldset class="rd">
      <legend>{{ t('knowledge.read.repos') }}</legend>
      <v-checkbox v-if="repos.length > 1" :model-value="all" :indeterminate="!all && repoIds.length > 0" :label="t('knowledge.read.allRepos', { n: ids.length })" density="compact" hide-details data-testid="read-all-repos" @update:model-value="repoIds = all ? [] : [...ids]" />
      <v-checkbox v-for="r in repos" :key="r.repoId" v-model="repoIds" :value="r.repoId" density="compact" hide-details data-testid="read-repo">
        <template #label><span class="rd__path">{{ r.path }}</span><span class="rd__state">{{ t(`knowledge.read.state.${r.state}`) }}</span></template>
      </v-checkbox>
      <p v-if="repos.length > ids.length" class="rd__hint">{{ t('knowledge.read.maxRepos', { n: ids.length }) }}</p>
    </fieldset>
    <fieldset class="rd">
      <legend>{{ t('knowledge.read.what') }}</legend>
      <v-checkbox v-model="review" density="compact" hide-details data-testid="read-review">
        <template #label><span>{{ t('knowledge.read.review') }}<span class="rd__hint">{{ t('knowledge.read.reviewHint', { n: KNOWLEDGE_REVIEW_MAX }) }}</span></span></template>
      </v-checkbox>
      <v-checkbox v-for="x in KNOWLEDGE_TOPICS" :key="x" v-model="topics" :value="x" density="compact" hide-details :data-testid="`read-topic-${x}`">
        <template #label><span>{{ t(`knowledge.read.topic.${x}`) }}<span class="rd__hint">{{ t(`knowledge.read.topicHint.${x}`) }}</span></span></template>
      </v-checkbox>
    </fieldset>
    <v-textarea v-model="note" :label="t('knowledge.read.note')" :placeholder="t('knowledge.read.notePlaceholder')" rows="2" auto-grow maxlength="500" hide-details class="mt-4" data-testid="read-note" />
    <p class="rd__hint mt-3 mb-0" data-testid="read-cost">{{ t('knowledge.read.costGuide', { cost }) }}</p>
    <p class="rd__hint mt-1 mb-0" data-testid="read-time-rule">{{ t('agentTasks.dialog.timeRule', { idle: AGENT_RUN_IDLE_MINUTES, hours: AGENT_RUN_CEILING_MINUTES / 60, version: AGENT_IDLE_RULE_RUNNER_VERSION }) }}</p>
    <template #actions>
      <v-btn variant="text" :disabled="busy" @click="emit('update:modelValue', false)">{{ t('common.cancel') }}</v-btn>
      <v-btn color="primary" variant="flat" :loading="busy" :disabled="!ready" data-testid="read-start" @click="start">{{ t('knowledge.read.start') }}</v-btn>
    </template>
  </AppDialog>
</template>

<style scoped>
.rd { border: 0; margin: 0; padding: 0; min-width: 0; }
.rd + .rd { margin-top: 16px; }
.rd legend { font-size: .875rem; font-weight: 600; padding: 0; }
.rd__path { overflow-wrap: anywhere; }
.rd__state { margin-left: 8px; font-size: .75rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); white-space: nowrap; }
.rd__hint { display: block; font-size: .8125rem; line-height: 1.5; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
</style>
