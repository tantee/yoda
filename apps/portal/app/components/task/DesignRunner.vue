<script setup lang="ts">
import { DESIGN_REVIEW_FEW_LEFT, DESIGN_REVIEW_NOTE_MAX, type DesignRunnerLook } from '@yoda/shared'
import { computed, ref, useDateFormat, useI18n } from '#imports'
import { agentReasonText } from '../../utils/agentTasks'
import RunnerMinutesNote from '../RunnerMinutesNote.vue'
import { closestReason, waitReasonLine } from '../../utils/runnerQueue'

/**
 * A runner's deeper look at the design (docs/design/design-review-qa.md §6): how the one asked for goes, and the button
 * that sends the design to one, with what the person is not satisfied with. `first`: there is no review yet, so the
 * runner is the way to get one. `summary`: what it found, unless the card already says it.
 */
const props = defineProps<{ look: DesignRunnerLook; canSend?: boolean; canAnswer?: boolean; first?: boolean; summary?: string; busy?: boolean; projectId?: string }>()
const emit = defineEmits<{ send: [note: string]; stop: []; add: [] }>()
const { t, te } = useI18n()
const { relative, dateTime } = useDateFormat()

const writing = ref(false)
const note = ref('')
const live = computed(() => props.look.state === 'queued' || props.look.state === 'running')
const waits = computed(() => {
  const r = props.look.state === 'queued' ? closestReason(props.look.waitReasons) : null
  return r && r.code !== 'ready' ? waitReasonLine(r, t) : ''
})
const why = computed(() => {
  const r = props.look.reason
  return r === 'unreadable_result' ? t('taskView.designReview.runner.unreadable') : agentReasonText(r, t, te)
})
const again = computed(() => props.look.state !== 'none')
const label = computed(() => t(`taskView.designReview.runner.${again.value ? 'again' : props.first ? 'first' : 'send'}`))
const offer = computed(() => !!props.canSend && !live.value)
const shown = computed(() => live.value || offer.value || again.value)

function open() {
  // After a run that did not work out, what was asked is still what is wanted.
  note.value = ['failed', 'stopped', 'outdated'].includes(props.look.state) ? props.look.note : ''
  writing.value = true
}
function send() {
  emit('send', note.value.trim())
  writing.value = false
}
</script>

<template>
  <section v-if="shown" class="design-runner" :aria-label="t('taskView.designReview.runner.title')" data-testid="design-runner">
    <template v-if="live">
      <div class="design-runner__row">
        <p class="design-runner__line text-body-2" role="status" data-testid="design-runner-live">
          <v-progress-circular indeterminate size="16" width="2" color="primary" aria-hidden="true" />{{ t(`taskView.designReview.runner.${look.state}`) }}
        </p>
        <v-btn v-if="canAnswer" size="small" variant="outlined" prepend-icon="mdi-stop" :disabled="busy" data-testid="design-runner-stop" @click="emit('stop')">{{ t('taskView.designReview.runner.stop') }}</v-btn>
      </div>
      <p v-if="look.at" class="text-caption text-medium-emphasis" :title="dateTime(look.at)">{{ t('taskView.designReview.runner.asked', { name: look.byName ?? t('taskView.designReview.someone'), time: relative(look.at) }) }}</p>
      <p v-if="waits" class="text-body-2" data-testid="design-runner-waits">{{ waits }}</p>
      <p v-if="look.progress" class="text-body-2" data-testid="design-runner-progress">{{ t('taskView.designReview.runner.progress', { text: look.progress }) }}</p>
    </template>

    <div v-else-if="look.state === 'done'" class="design-runner__part" data-testid="design-runner-done">
      <p class="design-runner__line text-body-2 font-weight-medium"><v-icon icon="mdi-check" size="18" color="primary" aria-hidden="true" />{{ t('taskView.designReview.runner.done') }}</p>
      <p v-if="summary" class="text-body-2 design-runner__text">{{ summary }}</p>
    </div>

    <v-alert v-else-if="look.state === 'outdated'" type="info" variant="tonal" density="compact" data-testid="design-runner-outdated">
      <p>{{ t('taskView.designReview.runner.outdated') }}</p>
      <p v-if="look.summary" class="design-runner__text mt-2">{{ look.summary }}</p>
      <v-btn v-if="canAnswer" class="mt-2" size="small" variant="outlined" :disabled="busy" data-testid="design-runner-add" @click="emit('add')">{{ t('taskView.designReview.runner.add') }}</v-btn>
    </v-alert>

    <p v-else-if="look.state === 'failed'" class="text-body-2" role="status" data-testid="design-runner-failed">{{ t('taskView.designReview.runner.failed', { why: why || t('taskView.designReview.runner.unknown') }) }}</p>
    <p v-else-if="look.state === 'stopped'" class="text-body-2" role="status" data-testid="design-runner-stopped">{{ t('taskView.designReview.runner.stopped') }}</p>

    <p v-if="again && look.note && !(offer && writing)" class="text-body-2 text-medium-emphasis design-runner__text" data-testid="design-runner-note">{{ t('taskView.designReview.runner.noteWas', { note: look.note }) }}</p>

    <template v-if="offer">
      <template v-if="look.blocked">
        <p class="design-runner__line text-body-2" data-testid="design-runner-blocked">
          <v-icon icon="mdi-information-outline" size="18" color="primary" aria-hidden="true" />{{ t(`taskView.designReview.runner.blocked.${look.blocked}`) }}
        </p>
        <RunnerMinutesNote v-if="look.blocked === 'runner_minutes' && projectId" :project-id="projectId" stopped />
      </template>
      <template v-else-if="writing">
        <v-textarea v-model="note" :label="t('taskView.designReview.runner.noteLabel')" :maxlength="DESIGN_REVIEW_NOTE_MAX" rows="2" auto-grow autofocus hide-details :disabled="busy" data-testid="design-runner-note-input" />
        <div class="design-runner__actions">
          <v-btn size="small" color="primary" variant="flat" prepend-icon="mdi-send-outline" :disabled="busy" data-testid="design-runner-send" @click="send">{{ t('taskView.designReview.runner.sendNow') }}</v-btn>
          <v-btn size="small" variant="text" :disabled="busy" @click="writing = false">{{ t('common.cancel') }}</v-btn>
        </div>
      </template>
      <div v-else class="design-runner__row">
        <p class="text-body-2 text-medium-emphasis design-runner__hint">{{ t(first ? 'taskView.designReview.runner.firstHint' : 'taskView.designReview.runner.hint') }}</p>
        <v-btn size="small" :color="first ? 'primary' : undefined" :variant="first ? 'flat' : 'outlined'" prepend-icon="mdi-magnify-scan" :disabled="busy" data-testid="design-runner-open" @click="open">{{ label }}</v-btn>
      </div>
      <p v-if="!look.blocked && look.runsLeft <= DESIGN_REVIEW_FEW_LEFT" class="text-caption text-medium-emphasis" data-testid="design-runner-few">{{ t('taskView.designReview.runner.few', { n: look.runsLeft }) }}</p>
    </template>
  </section>
</template>

<style scoped>
.design-runner { display: flex; flex-direction: column; gap: 8px; padding: 12px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 6px; min-width: 0; overflow-wrap: anywhere; }
.design-runner p { margin: 0; }
.design-runner .mt-2 { margin-top: 8px !important; }
.design-runner__part { display: flex; flex-direction: column; gap: 4px; }
.design-runner__row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
.design-runner__line { display: flex; align-items: center; gap: 8px; }
.design-runner__line > :first-child { flex: none; }
.design-runner__hint { flex: 1 1 240px; }
.design-runner__text { white-space: pre-wrap; }
.design-runner__actions { display: flex; flex-wrap: wrap; gap: 8px; }
</style>
