<script setup lang="ts">
import type { Task, WorkItemDetail } from '@yoda/shared'
import { useDisplay } from 'vuetify'
import { localized } from '~/utils/localized'
import { stepNeighbours, type ReviewStep } from '~/utils/stepReview'

/**
 * 1.102.0: one step of the work item, read-only, in a panel beside the task on screen: each task of the step with who
 * did it, its decision and result (the same result view as the task page), a link to its own page and to the workspace
 * it was made in, and the item's merge requests on a step that changes code. Previous / next step, and back to the task.
 * Nothing here is fetched again: the step's tasks come from the work item the page already holds. The open step lives in
 * the address (`?step=`), so the drawer must not close itself on that route change (`disable-route-watcher`).
 */
/** `staff`: the viewer sees the task as staff (AI confidence notes and runner checks show only then; security review L1). */
const props = defineProps<{ stepKey: string | null; steps: ReviewStep[]; own: string; item: WorkItemDetail; staff: boolean }>()
const emit = defineEmits<{ select: [string | null] }>()
const { t, locale } = useI18n()
const { dateTime } = useDateFormat()
const { lgAndUp, smAndDown } = useDisplay()

const step = computed(() => props.steps.find(s => s.key === props.stepKey) ?? null)
const around = computed(() => (props.stepKey ? stepNeighbours(props.steps, props.stepKey) : { prev: null, next: null }))
const name = (s: ReviewStep | null) => (s ? localized(s.step.name, locale.value) : '')
const changesCode = computed(() => !!step.value?.tasks.some(x => x.capability === 'code-change' || x.view === 'code-review'))
const showEarlier = ref(false)
watch(() => props.stepKey, () => (showEarlier.value = false))

/** Where a task's workspace opens: the version its result was made from, else the item's workspace of that kind. */
function workspaceOf(task: Task): { to: string; version: number | null } | null {
  if (task.result?.workspace) return { to: `/workspaces/${task.result.workspace.workspaceId}`, version: task.result.workspace.versionN }
  const kind = task.workspace ?? task.draftWorkspace
  const id = kind ? props.item.workspaces?.[kind] : null
  return id ? { to: `/workspaces/${id}`, version: null } : null
}
const who = (task: Task) => task.assigneeName ?? (task.executor === 'ai' ? t('task.steps.byAi') : t('task.unassigned'))

function onKey(e: KeyboardEvent) {
  if (!props.stepKey || e.altKey || e.ctrlKey || e.metaKey) return
  const target = e.target as HTMLElement | null
  if (target && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))) return
  if (e.key === 'Escape') emit('select', null)
}
onMounted(() => window.addEventListener('keydown', onKey))
onBeforeUnmount(() => window.removeEventListener('keydown', onKey))
</script>

<template>
  <v-navigation-drawer
    :model-value="!!step"
    location="right"
    temporary
    disable-route-watcher
    :scrim="!lgAndUp"
    :width="smAndDown ? 360 : 640"
    color="surface"
    class="step-review"
    data-testid="step-review"
    @update:model-value="(open: boolean) => !open && emit('select', null)"
  >
    <template v-if="step">
      <header class="step-review__head">
        <div class="step-review__titles">
          <div class="text-caption text-medium-emphasis">{{ t('task.steps.position', { n: step.n, total: steps.length }) }}</div>
          <h2 class="text-subtitle-1" data-testid="step-review-title">{{ name(step) }}</h2>
        </div>
        <StatusChip kind="step" :value="step.step.status" size="x-small" />
        <v-btn icon="mdi-close" variant="text" size="small" :aria-label="t('common.close')" data-testid="step-review-close" @click="emit('select', null)" />
      </header>
      <div class="step-review__nav">
        <v-btn
          variant="text"
          size="small"
          prepend-icon="mdi-chevron-left"
          :disabled="!around.prev"
          data-testid="step-review-prev"
          @click="around.prev && emit('select', around.prev.key === own ? null : around.prev.key)"
        >{{ around.prev ? name(around.prev) : t('task.steps.prev') }}</v-btn>
        <v-btn color="primary" variant="flat" size="small" prepend-icon="mdi-keyboard-return" data-testid="step-review-back" @click="emit('select', null)">
          {{ t('task.steps.backToTask') }}
        </v-btn>
        <v-btn
          variant="text"
          size="small"
          append-icon="mdi-chevron-right"
          :disabled="!around.next"
          data-testid="step-review-next"
          @click="around.next && emit('select', around.next.key === own ? null : around.next.key)"
        >{{ around.next ? name(around.next) : t('task.steps.next') }}</v-btn>
      </div>

      <div class="step-review__body">
        <p v-if="!step.tasks.length" class="text-body-2 text-medium-emphasis" data-testid="step-review-empty">{{ t('task.steps.noTasks') }}</p>
        <article v-for="task in step.tasks" :key="task.id" class="step-review__task" data-testid="step-review-task">
          <div class="step-review__task-head">
            <h3 class="text-subtitle-2">{{ localized(task.title, locale) }}</h3>
            <StatusChip kind="task" :value="task.state" size="x-small" />
            <v-chip
              v-if="task.result?.decision"
              size="x-small"
              variant="tonal"
              :color="task.result.decision === 'approve' ? 'success' : 'warning'"
              :prepend-icon="task.result.decision === 'approve' ? 'mdi-check-circle-outline' : 'mdi-undo-variant'"
              data-testid="step-review-decision"
            >{{ task.result.decision === 'approve' ? t('task.approve') : t('task.requestChanges') }}</v-chip>
          </div>
          <div class="step-review__meta text-caption">
            <span class="d-inline-flex align-center ga-1">
              <v-icon :icon="task.executor === 'ai' ? 'mdi-robot-outline' : 'mdi-account-outline'" size="14" aria-hidden="true" />{{ who(task) }}
            </span>
            <span class="tabular-nums">{{ dateTime(task.updatedAt) }}</span>
            <span v-if="task.attempt > 1">{{ t('task.steps.attempt', { n: task.attempt }) }}</span>
          </div>
          <TaskResultBody v-if="task.result" :result="task.result" :task-id="task.id" :executor="task.executor" :staff="staff" class="mt-2" />
          <p v-else class="text-body-2 text-medium-emphasis mt-2 mb-0">{{ t('task.steps.noResult') }}</p>
          <div class="step-review__links">
            <v-btn
              v-if="workspaceOf(task)"
              :to="workspaceOf(task)!.to"
              size="small"
              variant="outlined"
              prepend-icon="mdi-file-document-multiple-outline"
              data-testid="step-review-workspace"
            >{{ workspaceOf(task)!.version ? t('task.steps.openWorkspaceVersion', { n: workspaceOf(task)!.version }) : t('task.steps.openWorkspace') }}</v-btn>
            <v-btn v-if="task.result?.attachmentIds.length" :to="`/todo/${task.id}`" size="small" variant="text" prepend-icon="mdi-paperclip">
              {{ t('task.steps.attachments', { n: task.result.attachmentIds.length }) }}
            </v-btn>
            <v-btn :to="`/todo/${task.id}`" size="small" variant="text" color="primary" append-icon="mdi-arrow-right" data-testid="step-review-open">{{ t('task.steps.openTask') }}</v-btn>
          </div>
        </article>

        <PanelBoundary v-if="changesCode" :title="t('task.panelError.workItem')">
          <WorkItemCodePanel :work-item-id="item.id" :project-id="item.projectId" :can-manage="false" :active="false" class="mt-2" />
        </PanelBoundary>

        <template v-if="step.earlier.length">
          <v-btn variant="text" size="small" :prepend-icon="showEarlier ? 'mdi-chevron-up' : 'mdi-history'" data-testid="step-review-earlier" @click="showEarlier = !showEarlier">
            {{ t('task.steps.earlier', { n: step.earlier.length }) }}
          </v-btn>
          <template v-if="showEarlier">
            <article v-for="task in step.earlier" :key="task.id" class="step-review__task step-review__task--earlier">
              <div class="step-review__task-head">
                <h3 class="text-subtitle-2">{{ localized(task.title, locale) }}</h3>
                <span class="text-caption text-medium-emphasis">{{ t('task.steps.attempt', { n: task.attempt }) }}</span>
                <StatusChip kind="task" :value="task.state" size="x-small" />
              </div>
              <p v-if="task.feedback" class="text-body-2 mb-1"><b>{{ t('task.changesRequested') }}:</b> {{ task.feedback }}</p>
              <TaskResultBody v-if="task.result" :result="task.result" :task-id="task.id" :executor="task.executor" :staff="staff" />
              <v-btn :to="`/todo/${task.id}`" size="small" variant="text" color="primary" append-icon="mdi-arrow-right">{{ t('task.steps.openTask') }}</v-btn>
            </article>
          </template>
        </template>
      </div>
    </template>
  </v-navigation-drawer>
</template>

<style scoped>
.step-review { border-left: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.step-review__head { display: flex; align-items: center; gap: 8px; padding: 12px 12px 8px 16px; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.step-review__titles { flex: 1; min-width: 0; }
.step-review__titles h2 { margin: 0; font-weight: 600; overflow-wrap: anywhere; }
.step-review__nav { display: flex; align-items: center; justify-content: space-between; gap: 4px; padding: 6px 8px; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); background: rgb(var(--v-theme-background)); }
.step-review__nav .v-btn--variant-text { max-width: 36%; }
.step-review__nav .v-btn--variant-text :deep(.v-btn__content) { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: block; }
.step-review__body { padding: 12px 16px 24px; }
.step-review__task { padding: 12px 0 16px; border-bottom: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); min-width: 0; overflow-wrap: anywhere; }
.step-review__task:last-of-type { border-bottom: 0; }
.step-review__task--earlier { opacity: .85; }
.step-review__task-head { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 8px; }
.step-review__task-head h3 { margin: 0; font-weight: 600; }
.step-review__meta { display: flex; flex-wrap: wrap; gap: 4px 12px; margin-top: 2px; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.step-review__links { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 8px; margin-top: 8px; }
</style>
