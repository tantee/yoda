<script setup lang="ts">
import {
  CHAT_AGENT_SECONDS_MAX,
  CHAT_AGENT_SECONDS_MIN,
  CHAT_AGENT_STEPS_MAX,
  CHAT_AGENT_STEPS_MIN,
  CHAT_AGENT_TOKENS_MAX,
  CHAT_AGENT_TOKENS_MIN,
  REASONING_LEVELS,
  type ChatAgentSettings,
  type ProjectChatAgent,
  type ReasoningLevel,
} from '@yoda/shared'
import { chatAgentIssue, chatAgentNumber } from '~/utils/chatAgent'

/**
 * The secretary's working limits (1.41.0): the most tool steps and time per reply, and the reasoning level.
 * Department (admins, `/admin/ai-settings`): the values. Project (its PM): each one empty = the department's, and
 * never above it (`ceiling`).
 */
const props = defineProps<{
  mode: 'department' | 'project'
  value: ChatAgentSettings | ProjectChatAgent
  /** Project mode: the department's limits. */
  ceiling?: ChatAgentSettings | null
  editable: boolean
  busy?: boolean
  saved?: boolean
  error?: string
}>()
const emit = defineEmits<{ save: [value: ChatAgentSettings | ProjectChatAgent] }>()
const { t } = useI18n()

const steps = ref('')
const seconds = ref('')
const tokens = ref('')
const reasoning = ref<ReasoningLevel | null>(null)
// By content: a reload with the same saved values keeps what is typed.
watch(() => JSON.stringify(props.value), () => {
  const v = props.value
  steps.value = v.maxSteps == null ? '' : String(v.maxSteps)
  seconds.value = v.maxSeconds == null ? '' : String(v.maxSeconds)
  tokens.value = v.maxTokens == null ? '' : String(v.maxTokens)
  reasoning.value = v.reasoning
}, { immediate: true })

const project = computed(() => props.mode === 'project')
const levels = computed(() => {
  const max = props.ceiling ? REASONING_LEVELS.indexOf(props.ceiling.reasoning) : REASONING_LEVELS.length - 1
  const items = REASONING_LEVELS.filter((_, i) => i <= max).map(v => ({ value: v as ReasoningLevel | null, title: t(`chatAgent.reasoning.${v}`) }))
  return project.value ? [{ value: null, title: t('chatAgent.settings.useDepartment', { value: t(`chatAgent.reasoning.${props.ceiling?.reasoning ?? 'medium'}`) }) }, ...items] : items
})
const issue = computed(() => chatAgentIssue({ steps: steps.value, seconds: seconds.value, tokens: tokens.value }, props.ceiling ?? null, !project.value))
const dirty = computed(() =>
  steps.value !== (props.value.maxSteps == null ? '' : String(props.value.maxSteps))
  || seconds.value !== (props.value.maxSeconds == null ? '' : String(props.value.maxSeconds))
  || tokens.value !== (props.value.maxTokens == null ? '' : String(props.value.maxTokens))
  || reasoning.value !== props.value.reasoning,
)

function save() {
  if (issue.value) return
  const value = { maxSteps: chatAgentNumber(steps.value), maxSeconds: chatAgentNumber(seconds.value), maxTokens: chatAgentNumber(tokens.value), reasoning: reasoning.value }
  emit('save', value as ChatAgentSettings | ProjectChatAgent)
}
</script>

<template>
  <v-card class="mt-4" data-testid="chat-agent-card">
    <div class="card-head">
      <h2>{{ t('chatAgent.settings.title') }}</h2>
      <span class="apply-live text-caption text-medium-emphasis"><v-icon icon="mdi-flash-outline" size="14" aria-hidden="true" />{{ t('settings.apply.live') }}</span>
    </div>
    <div class="card-body">
      <p class="setting-meta mt-0">{{ t(project ? 'chatAgent.settings.projectHint' : 'chatAgent.settings.departmentHint') }}</p>
      <div class="chat-agent-grid">
        <div>
          <label for="chat-agent-steps" class="setting-label">{{ t('chatAgent.settings.maxSteps') }}</label>
          <v-text-field
            id="chat-agent-steps"
            v-model="steps"
            type="number"
            :min="CHAT_AGENT_STEPS_MIN"
            :max="ceiling?.maxSteps ?? CHAT_AGENT_STEPS_MAX"
            :placeholder="project && ceiling ? String(ceiling.maxSteps) : ''"
            :suffix="t('chatAgent.settings.stepsUnit')"
            :disabled="!editable"
            hide-details
            data-testid="chat-agent-steps"
          />
        </div>
        <div>
          <label for="chat-agent-seconds" class="setting-label">{{ t('chatAgent.settings.maxSeconds') }}</label>
          <v-text-field
            id="chat-agent-seconds"
            v-model="seconds"
            type="number"
            :min="CHAT_AGENT_SECONDS_MIN"
            :max="ceiling?.maxSeconds ?? CHAT_AGENT_SECONDS_MAX"
            :placeholder="project && ceiling ? String(ceiling.maxSeconds) : ''"
            :suffix="t('chatAgent.settings.secondsUnit')"
            :disabled="!editable"
            hide-details
            data-testid="chat-agent-seconds"
          />
        </div>
        <div>
          <label for="chat-agent-tokens" class="setting-label">{{ t('chatAgent.settings.maxTokens') }}</label>
          <v-text-field
            id="chat-agent-tokens"
            v-model="tokens"
            type="number"
            :min="CHAT_AGENT_TOKENS_MIN"
            :max="ceiling?.maxTokens ?? CHAT_AGENT_TOKENS_MAX"
            :step="10000"
            :placeholder="project && ceiling ? String(ceiling.maxTokens) : ''"
            :suffix="t('chatAgent.settings.tokensUnit')"
            :disabled="!editable"
            hide-details
            data-testid="chat-agent-tokens"
          />
        </div>
        <div>
          <label for="chat-agent-reasoning" class="setting-label">{{ t('chatAgent.settings.reasoning') }}</label>
          <v-select id="chat-agent-reasoning" v-model="reasoning" :items="levels" :disabled="!editable" hide-details data-testid="chat-agent-reasoning" />
        </div>
      </div>
      <p class="setting-meta">{{ t('chatAgent.settings.tokensHint') }} {{ t('chatAgent.settings.reasoningHint') }}</p>
      <p v-if="issue" class="text-caption text-error mb-1" data-testid="chat-agent-issue">{{ t(issue.key, issue.params ?? {}) }}</p>
      <p v-if="error" class="text-caption text-error mb-1">{{ error }}</p>
      <div v-if="editable" class="d-flex align-center ga-3">
        <v-btn color="primary" :loading="busy" :disabled="!dirty || !!issue" data-testid="chat-agent-save" @click="save">{{ t('common.save') }}</v-btn>
        <span v-if="saved" class="text-caption text-success d-flex align-center ga-1" data-testid="chat-agent-saved"><v-icon icon="mdi-check" size="14" aria-hidden="true" />{{ t('ai.saved') }}</span>
      </div>
    </div>
  </v-card>
</template>

<style scoped>
.chat-agent-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; }
</style>
