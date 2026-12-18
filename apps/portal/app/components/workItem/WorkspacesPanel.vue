<script setup lang="ts">
import { computed, useI18n } from '#imports'
import type { Task, WorkItemDetail } from '@yoda/shared'
import { localized } from '~/utils/localized'

/**
 * The work item's workspaces (1.95.1): the requirements and the design workspace, each opened from here, and when the
 * design workspace is not there yet, why: it opens at the SA step (items on 1.92.0 or later), it is turned on from that
 * step's tasks (items started before 1.92.0), or the item's workflow has no design step at all.
 */
const props = defineProps<{ workspaces: NonNullable<WorkItemDetail['workspaces']>; tasks: Task[] }>()
const { t, locale } = useI18n()

const stepName = computed(() => (props.workspaces.designStep ? localized(props.workspaces.designStep.name, locale.value) : ''))
/** The design step's newest open task (not AI first), to go to and turn the design workspace on from. */
const stepTask = computed(() => {
  const step = props.workspaces.designStep
  if (!step?.current) return null
  const open = props.tasks.filter((x) => x.stepKey === step.key && ['open', 'in_progress', 'proposed'].includes(x.state))
  return open.find((x) => x.type !== 'ai') ?? props.tasks.filter((x) => x.stepKey === step.key).at(-1) ?? null
})
const designNote = computed(() => {
  const w = props.workspaces
  if (w.design) return ''
  if (w.designMode === 'none') return t('workItems.workspaces.designNone')
  if (w.designMode === 'enable') return t(w.designStep?.current ? 'workItems.workspaces.designEnable' : 'workItems.workspaces.designEnableLater', { step: stepName.value })
  return t('workItems.workspaces.designLater', { step: stepName.value })
})
</script>

<template>
  <v-card class="mb-4" data-testid="side-workspaces">
    <div class="card-head"><h2 class="text-subtitle-2">{{ t('workItems.workspaces.title') }}</h2></div>
    <div class="card-body d-flex flex-column ga-3 text-body-2">
      <div class="d-flex align-center ga-2" data-testid="side-ws-requirements">
        <v-icon icon="mdi-sitemap-outline" size="18" color="primary" aria-hidden="true" />
        <span class="flex-grow-1">{{ t('workItems.workspaces.requirements') }}</span>
        <v-btn v-if="workspaces.requirements" data-testid="side-ws-requirements-open" size="small" variant="tonal" color="primary" :to="`/workspaces/${workspaces.requirements}`">{{ t('workItems.workspaces.open') }}</v-btn>
        <span v-else class="text-medium-emphasis">{{ t('workItems.workspaces.noRequirements') }}</span>
      </div>
      <div data-testid="side-ws-design" :data-mode="workspaces.designMode">
        <div class="d-flex align-center ga-2">
          <v-icon icon="mdi-vector-polyline" size="18" color="primary" aria-hidden="true" />
          <span class="flex-grow-1">{{ t('workItems.workspaces.design') }}</span>
          <v-btn v-if="workspaces.design" size="small" variant="tonal" color="primary" data-testid="side-ws-design-open" :to="`/workspaces/${workspaces.design}`">{{ t('workItems.workspaces.open') }}</v-btn>
        </div>
        <p v-if="designNote" class="text-caption text-medium-emphasis mt-1 mb-0" data-testid="side-ws-design-note">{{ designNote }}</p>
        <NuxtLink v-if="!workspaces.design && workspaces.designMode === 'enable' && stepTask" :to="`/todo/${stepTask.id}`" class="text-caption" data-testid="side-ws-design-step">
          {{ t('workItems.workspaces.goToStep', { step: localized(stepTask.title, locale) }) }}
        </NuxtLink>
      </div>
    </div>
  </v-card>
</template>
