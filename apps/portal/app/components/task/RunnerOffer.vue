<script setup lang="ts">
import type { RunnerOffer, WaitingDraft } from '@yoda/shared'
import { closestReason, waitFix, waitReasonLine } from '~/utils/runnerQueue'

/**
 * 1.128.1: sending a task to a runner, in any round: the button, what the runner gets, and which limit stops it with what
 * to do. A review of code asks a runner to read the merge request; the person still decides.
 */
const props = defineProps<{
  offer: RunnerOffer
  taskId: string
  /** A code agent has the task open: its access ends. */
  live?: boolean
  busy?: boolean
  /** The caller's own unsent work that would be lost: asked about first. */
  waiting?: WaitingDraft | null
}>()
const emit = defineEmits<{ send: [drop?: string[]] }>()
const { t } = useI18n()

const again = computed(() => props.offer.round > 1)
const hint = computed(() => t(`outside.runner.hint.${props.offer.kind === 'do' && again.value ? 'again' : props.offer.kind}`))
const wait = computed(() => {
  const r = closestReason(props.offer.waits)
  return r ? { why: waitReasonLine(r, t), fix: waitFix(r, t, props.taskId) } : null
})
</script>

<template>
  <section class="runner-offer" :aria-label="t(`outside.runner.title.${offer.kind}`)" data-testid="runner-offer">
    <h3 class="text-subtitle-2 mb-1">
      <v-icon icon="mdi-server-network-outline" size="18" class="me-1" aria-hidden="true" />{{ t(`outside.runner.title.${offer.kind}`) }}
    </h3>
    <p class="text-body-2 mb-2">{{ hint }}</p>
    <p v-if="offer.running" class="text-body-2 text-medium-emphasis" role="status" data-testid="runner-offer-running">{{ t('outside.runner.running') }}</p>
    <p v-else-if="offer.blocked" class="text-body-2 runner-offer__stop" data-testid="runner-offer-blocked">
      <v-icon icon="mdi-information-outline" size="18" aria-hidden="true" />
      <span>{{ t(`outside.runner.block.${offer.blocked}`) }}</span>
    </p>
    <template v-else>
      <div v-if="wait" class="text-body-2 mb-2 runner-offer__stop" data-testid="runner-offer-waits">
        <v-icon icon="mdi-timer-sand" size="18" aria-hidden="true" />
        <span>
          {{ t('outside.runner.waits', { why: wait.why }) }}
          <template v-if="wait.fix"> {{ wait.fix.text }} <code v-if="wait.fix.command" class="runner-offer__command">{{ wait.fix.command }}</code></template>
        </span>
      </div>
      <p v-if="live" class="text-body-2 text-medium-emphasis mb-2" data-testid="runner-offer-live">{{ t('outside.runner.live') }}</p>
      <TaskWaitingDraft v-if="waiting" :waiting="waiting" :busy="busy" class="mb-2" @confirm="(ids: string[]) => emit('send', ids)" />
      <v-btn v-else color="primary" variant="flat" prepend-icon="mdi-server-network-outline" :loading="busy" :disabled="!offer.can" data-testid="runner-offer-send" @click="emit('send')">{{ t(`outside.runner.send.${offer.kind}`) }}</v-btn>
    </template>
  </section>
</template>

<style scoped>
.runner-offer { min-width: 0; }
.runner-offer__stop { display: flex; gap: 6px; align-items: flex-start; overflow-wrap: anywhere; }
.runner-offer__stop > span { min-width: 0; }
.runner-offer__command { font-family: 'IBM Plex Mono', ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .8125rem; }
</style>
