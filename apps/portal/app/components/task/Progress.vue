<script setup lang="ts">
import { useI18n } from '#imports'
import type { LocalizedText } from '@yoda/shared'
import type { StepStatus } from '~/utils/steps'

/**
 * Task views §3.1: where the work item is (its step track), how far this task is (its done-when items) and the one
 * next action. Requesters get the plain step wording and no step track when the item's steps are not known.
 */
defineProps<{
  steps?: { key: string; name: LocalizedText | string; status: StepStatus }[]
  done: number
  total: number
  next: string | null
  requester?: boolean
}>()
const { t } = useI18n()
</script>

<template>
  <section class="tp mb-4" :aria-label="t('taskView.progress.label')" data-testid="task-progress">
    <div class="tp__band" :class="{ 'tp__band--single': !steps?.length }">
      <div v-if="steps?.length" class="tp__steps">
        <div class="tp__label">{{ requester ? t('taskView.progress.request') : t('taskView.progress.steps') }}</div>
        <StepTrack :steps="steps" show-names :plain="requester" />
      </div>
      <div v-if="total" class="tp__mine" data-testid="task-progress-count">
        <v-progress-circular :model-value="(done / total) * 100" :size="44" :width="5" color="primary">
          <span class="text-caption font-weight-bold tabular-nums">{{ done }}/{{ total }}</span>
        </v-progress-circular>
        <div>
          <div class="tp__label">{{ t('taskView.progress.thisTask') }}</div>
          <div class="text-body-2">{{ t('taskView.progress.count', { done, total }) }}</div>
        </div>
      </div>
    </div>
    <div v-if="next" class="tp__next" :class="{ 'tp__next--alone': !steps?.length && !total }" role="status" data-testid="task-next">
      <v-icon icon="mdi-arrow-right-circle" color="primary" size="22" aria-hidden="true" />
      <div><span class="tp__next-label">{{ t('taskView.progress.next') }}</span> {{ next }}</div>
    </div>
  </section>
</template>

<style scoped>
.tp__band { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 16px 24px; align-items: center; padding: 14px 16px; border: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); border-radius: 8px 8px 0 0; background: rgb(var(--v-theme-surface)); }
.tp__band--single { grid-template-columns: minmax(0, 1fr); }
.tp__band:empty { display: none; }
.tp__label { font-size: .75rem; font-weight: 600; color: rgba(var(--v-theme-on-surface), .72); margin-bottom: 4px; }
.tp__mine { display: flex; align-items: center; gap: 10px; padding-left: 24px; border-left: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.tp__band--single .tp__mine { padding-left: 0; border-left: 0; }
.tp__next { display: flex; align-items: center; gap: 10px; padding: 10px 16px; border: 1px solid #C9DAF3; border-top: 0; border-radius: 0 0 8px 8px; background: rgb(var(--v-theme-primary-soft)); color: rgb(var(--v-theme-on-primary-soft)); font-size: .9375rem; }
.tp__band:empty + .tp__next, .tp__next--alone { border-top: 1px solid #C9DAF3; border-radius: 8px; }
.tp__next-label { font-weight: 600; margin-right: 6px; }
@media (max-width: 1023px) {
  .tp__band { grid-template-columns: minmax(0, 1fr); }
  .tp__mine { padding-left: 0; border-left: 0; }
}
</style>
