<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useApi, useI18n, useLiveEvents, usePollWhile } from '#imports'
import { ASK_DAILY_LIMIT, ASK_HISTORY_TURNS, StepProgress, type BriefingSource, type ChatStep, type TaskAskHistory, type TaskAskResponse } from '@yoda/shared'
import { useDisplay } from 'vuetify'
import { VBottomSheet } from 'vuetify/components'
import { SOURCE_ICONS, sourceLink } from '~/utils/taskView'

/**
 * ถาม AI (task views §3.4, phase B): a short chat that only knows this task: its briefing sources and the knowledge
 * the question finds. Answers are plain text with the sources they rest on; a question that needs the code or a long
 * look is handed to the agent task panel. A card in the side column; on a phone a floating button opens a sheet.
 * 1.64.0: the AI looks things up step by step (knowledge, decisions, related items, the code): its steps show live
 * while it works, and each answer keeps how many it took (open to see them).
 * 1.117.22: core keeps the person's recent questions and answers, and goes on answering when the page is left.
 */
const props = defineProps<{
  taskId: string
  suggestions?: string[]
  context: { workItemId: string; projectId: string }
  /** Turns to start with (the dev mockup's screenshots). */
  seed?: { question: string; answer: string[]; sources: BriefingSource[]; handoff: boolean }[]
}>()
const emit = defineEmits<{ handoff: [question: string] }>()
const { t } = useI18n()
const api = useApi()
const { smAndDown } = useDisplay()

type Turn = { id?: string | null; question: string; answer: string[]; sources: BriefingSource[]; handoff: boolean; steps?: ChatStep[] }
const turns = ref<Turn[]>([...(props.seed ?? [])])
const question = ref('')
const busy = ref(false)
const error = ref('')
const left = ref<number | null>(null)
const sheet = ref(false)
const list = ref<HTMLElement | null>(null)
/** The steps of the answer being prepared (live), and which answers show theirs. */
const working = ref<ChatStep[]>([])
const opened = ref<Set<number>>(new Set())
const lastStep = computed(() => working.value.at(-1)?.label ?? null)

/** The run this question follows: the first ถาม AI run of this task to report while waiting (another tab's is not). */
let following: string | null = null
useLiveEvents((e) => {
  // Core sends an ask's progress to the asker only (review M1); one person's two tabs still keep their own runs apart.
  if (e.type !== 'ai_step.progress' || !busy.value) return
  const p = StepProgress.safeParse(e.payload)
  if (!p.success || p.data.kind !== 'ask' || p.data.taskId !== props.taskId) return
  if (p.data.state === 'running' && !following) following = p.data.runId
  if (p.data.runId !== following) return
  working.value = p.data.steps
})
function toggle(i: number) {
  const next = new Set(opened.value)
  if (next.has(i)) next.delete(i)
  else next.add(i)
  opened.value = next
}

const shownSuggestions = computed(() => {
  const own = (props.suggestions ?? []).filter(Boolean)
  return (own.length ? own : [t('taskView.ask.suggest1'), t('taskView.ask.suggest2')]).slice(0, 3)
})

const reasonOf = (e: unknown) => (e as { data?: { reason?: string }; statusCode?: number; status?: number })
const errorOf = (reason: string | undefined) =>
  reason === 'ask_limit' ? t('taskView.ask.error.limit', { n: ASK_DAILY_LIMIT })
  : reason === 'ask_person_limit' ? t('taskView.ask.error.personLimit')
  : reason === 'budget_exceeded' ? t('taskView.ask.error.budget')
  : reason === 'ai_unavailable' || reason === 'ask_unavailable' ? t('taskView.ask.error.unavailable')
  : t('taskView.ask.error.failed')
async function toEnd() {
  await nextTick()
  list.value?.scrollTo({ top: list.value.scrollHeight })
}

/** The question core still answers without this page's request (the page was left, or the connection lost). */
const resumed = ref<string | null>(null)
/** Reads what core keeps; true when `asked` (or, without it, anything) was found: running, answered or failed. */
async function load(asked?: string): Promise<boolean> {
  const h = await api<TaskAskHistory>(`/tasks/${props.taskId}/ask`)
  // A question asked here meanwhile brings its own answer.
  if (asked === undefined && busy.value && !resumed.value) return false
  const newest = h.turns.at(-1)?.id
  const more = !!newest && newest !== turns.value.at(-1)?.id
  const waited = asked ?? resumed.value
  turns.value = h.turns
  left.value = h.left
  resumed.value = h.running?.question ?? null
  busy.value = !!h.running
  // The box holds the question while it is answered, as when it is asked here; what the person types meanwhile stays.
  const open = h.running ?? h.failed
  if (open && !question.value && waited === null) question.value = open.question
  if (h.failed) error.value = errorOf(h.failed.reason)
  else if (!h.running && waited !== null && more && question.value.trim() === waited) question.value = ''
  if (more) await toEnd()
  return !!h.running || !!h.failed || more
}
onMounted(() => {
  if (!props.seed) void load().catch(() => {})
})
usePollWhile(() => resumed.value !== null, () => void load().catch(() => {}), 3000)

async function ask(text = question.value) {
  const q = text.trim()
  if (!q || busy.value) return
  busy.value = true
  error.value = ''
  working.value = []
  following = null
  const history = turns.value.slice(-ASK_HISTORY_TURNS).map(x => ({ question: x.question.slice(0, 500), answer: x.answer.join('\n\n').slice(0, 2000) }))
  try {
    const r = await api<TaskAskResponse>(`/tasks/${props.taskId}/ask`, { method: 'POST', body: { question: q.slice(0, 500), history } })
    turns.value.push({ id: r.id, question: q, answer: r.answer, sources: r.sources, handoff: r.handoff, steps: r.steps ?? [] })
    left.value = r.left
    question.value = ''
    busy.value = false
    await toEnd()
  } catch (e) {
    const reason = reasonOf(e).data?.reason
    // Without an answer of core's only the connection was lost: core may still be on the question, or done with it.
    if (!reason && (await load(q).catch(() => false))) return
    busy.value = false
    error.value = errorOf(reason)
    if (reason === 'ask_limit' || reason === 'ask_person_limit') left.value = 0
  }
}
function handoff(q: string) {
  sheet.value = false
  emit('handoff', q)
}
</script>

<template>
  <div>
    <v-btn
      v-if="smAndDown"
      class="ask__fab"
      color="primary"
      size="large"
      rounded="pill"
      prepend-icon="mdi-creation-outline"
      data-testid="ask-fab"
      @click="sheet = true"
    >{{ t('taskView.ask.title') }}</v-btn>
    <component :is="smAndDown ? VBottomSheet : 'div'" v-bind="smAndDown ? { modelValue: sheet, 'onUpdate:modelValue': (v: boolean) => (sheet = v), scrollable: true } : {}">
      <v-card class="ask" :class="{ 'mb-4': !smAndDown }" data-testid="task-ask">
        <div class="card-head">
          <h2 class="text-subtitle-2 d-flex align-center ga-2"><v-icon icon="mdi-creation-outline" size="18" color="ai" aria-hidden="true" />{{ t('taskView.ask.title') }}</h2>
          <v-btn v-if="smAndDown" icon="mdi-close" size="small" variant="text" class="ml-auto" :aria-label="t('common.close')" @click="sheet = false" />
        </div>
        <div class="card-body">
          <p class="text-body-2 text-medium-emphasis mb-2">{{ t('taskView.ask.hint') }}</p>
          <div v-if="!turns.length" class="ask__suggest">
            <v-chip
              v-for="s in shownSuggestions"
              :key="s"
              size="small"
              variant="outlined"
              :disabled="busy"
              data-testid="ask-suggestion"
              @click="ask(s)"
            >{{ s }}</v-chip>
          </div>
          <div ref="list" class="ask__turns" aria-live="polite">
            <div v-for="(x, i) in turns" :key="i" class="ask__turn" data-testid="ask-turn">
              <div class="ask__q">{{ x.question }}</div>
              <div class="ask__a">
                <p v-for="(p, j) in x.answer" :key="j">{{ p }}</p>
                <div v-if="x.sources.length" class="ask__sources">
                  <template v-for="s in x.sources" :key="s.id">
                    <NuxtLink v-if="sourceLink(s, context).to" :to="sourceLink(s, context).to!" class="ask__src" data-testid="ask-source">
                      <v-icon :icon="SOURCE_ICONS[s.kind]" size="14" aria-hidden="true" />{{ s.title }}
                    </NuxtLink>
                    <a v-else :href="sourceLink(s, context).href" class="ask__src" data-testid="ask-source" @click="sheet = false">
                      <v-icon :icon="SOURCE_ICONS[s.kind]" size="14" aria-hidden="true" />{{ s.title }}
                    </a>
                  </template>
                </div>
                <div v-if="x.steps?.length" class="ask__steps">
                  <button type="button" class="ask__steps-toggle text-caption text-medium-emphasis" :aria-expanded="opened.has(i)" data-testid="ask-steps" @click="toggle(i)">
                    <v-icon icon="mdi-magnify" size="14" aria-hidden="true" />{{ t('taskView.ask.steps', { n: x.steps.length }) }}
                  </button>
                  <ul v-if="opened.has(i)" class="ask__steps-list text-caption" data-testid="ask-steps-list">
                    <li v-for="(st, k) in x.steps" :key="k">{{ st.label }}</li>
                  </ul>
                </div>
                <v-btn
                  v-if="x.handoff"
                  size="small"
                  variant="tonal"
                  color="primary"
                  class="ask__handoff mt-2"
                  prepend-icon="mdi-robot-outline"
                  data-testid="ask-handoff"
                  @click="handoff(x.question)"
                >{{ t('taskView.ask.handoff') }}</v-btn>
              </div>
            </div>
          </div>
          <v-alert v-if="error" type="warning" variant="tonal" density="compact" class="mt-2" data-testid="ask-error">{{ error }}</v-alert>
          <p v-if="busy" class="ask__working text-caption text-medium-emphasis" aria-live="polite" data-testid="ask-working">
            <v-progress-circular indeterminate size="12" width="2" color="ai" class="mr-1" />{{ lastStep ? t('taskView.ask.working', { step: lastStep, n: working.length }) : t('taskView.ask.thinking') }}
          </p>
          <form class="ask__form" @submit.prevent="ask()">
            <v-textarea
              v-model="question"
              :placeholder="t('taskView.ask.placeholder')"
              :aria-label="t('taskView.ask.placeholder')"
              rows="1"
              auto-grow
              max-rows="4"
              hide-details
              maxlength="500"
              :disabled="left === 0"
              data-testid="ask-input"
              @keydown.enter.exact.prevent="ask()"
            />
            <v-btn
              type="submit"
              icon="mdi-send"
              color="primary"
              variant="flat"
              size="small"
              :loading="busy"
              :disabled="!question.trim() || left === 0"
              :aria-label="t('taskView.ask.send')"
              data-testid="ask-send"
            />
          </form>
          <p v-if="left !== null" class="text-caption text-medium-emphasis mt-1 mb-0" data-testid="ask-left">{{ t('taskView.ask.left', { n: left }) }}</p>
        </div>
      </v-card>
    </component>
  </div>
</template>

<style scoped>
.ask { border-top: 3px solid rgb(var(--v-theme-ai)) !important; }
.ask__steps { margin-top: 6px; min-width: 0; }
.ask__steps-toggle { display: inline-flex; align-items: center; gap: 4px; max-width: 100%; background: none; border: 0; padding: 0; cursor: pointer; text-align: start; }
.ask__steps-list { margin: 4px 0 0; padding-left: 1.2em; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.ask__working { display: flex; align-items: center; margin: 6px 0; overflow-wrap: anywhere; }
.ask__fab { position: fixed; right: 16px; bottom: calc(88px + env(safe-area-inset-bottom)); z-index: 5; }
.ask__suggest { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
.ask__suggest :deep(.v-chip) { max-width: 100%; height: auto; min-height: 28px; white-space: normal; padding-block: 4px; }
/* The card is 340px wide in the side column: tracks may shrink below their content, so one long source or word wraps
   instead of widening every turn past the card, which clips it. */
.ask__turns { max-height: 50vh; overflow: hidden auto; display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
.ask__q { justify-self: end; min-width: 0; margin-left: 24px; padding: 6px 10px; border-radius: 10px 10px 2px 10px; background: rgb(var(--v-theme-primary)); color: rgb(var(--v-theme-on-primary)); font-size: .875rem; white-space: pre-wrap; overflow-wrap: anywhere; }
.ask__a { min-width: 0; margin-right: 12px; padding: 8px 10px; border-radius: 10px 10px 10px 2px; background: rgb(var(--v-theme-surface-light)); font-size: .875rem; line-height: 1.55; overflow-wrap: anywhere; }
.ask__a p { margin: 0 0 6px; white-space: pre-wrap; }
.ask__a p:last-of-type { margin-bottom: 0; }
.ask__turn { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; min-width: 0; }
.ask__sources { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 6px; }
.ask__src { display: inline-flex; align-items: center; gap: 4px; min-width: 0; max-width: 100%; font-size: .6875rem; padding: 1px 6px; border-radius: 4px; background: rgb(var(--v-theme-ai-soft)); color: rgb(var(--v-theme-ai)); text-decoration: none; overflow-wrap: anywhere; }
.ask__src :deep(.v-icon) { flex: none; }
.ask__handoff { max-width: 100%; height: auto; min-height: 28px; padding-block: 4px; }
.ask__handoff :deep(.v-btn__content) { white-space: normal; overflow-wrap: anywhere; min-width: 0; }
.ask__form { display: flex; align-items: flex-end; gap: 6px; margin-top: 10px; }
.ask__form :deep(.v-textarea) { min-width: 0; }
</style>
