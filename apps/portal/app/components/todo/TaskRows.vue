<script setup lang="ts">
import type { TaskWithContext, TodoWorkItem } from '@yoda/shared'
import { localized } from '~/utils/localized'
import { groupRows, type TodoGroupBy } from '~/utils/todo'

/**
 * The To-do task tables (proposal §8.2, §6.3): "waiting for your confirmation" (what it waits for + actions) or
 * "my tasks" (state + due date). 1.102.0: each row leads with where the task comes from (the project's mark, its stream
 * or phase, the work item) and then the step to do; rows group by project or work item on request. Stacked rows when
 * `stacked`.
 */
const props = defineProps<{
  rows: TaskWithContext[]
  mode: 'confirmations' | 'mine'
  items: Record<string, TodoWorkItem>
  stacked?: boolean
  busyId?: string | null
  groupBy?: TodoGroupBy
}>()
const emit = defineEmits<{ assign: [TaskWithContext]; confirm: [TaskWithContext]; retried: [] }>()
const { t, locale } = useI18n()
const { date } = useDateFormat()

const by = computed(() => props.groupBy ?? 'none')
const groups = computed(() => groupRows(props.rows, by.value))
const COLUMNS = 5

const itemOf = (task: TaskWithContext) => props.items[task.workItemId]
/** Links only where the viewer sees the project as staff (the item's context came with the list). */
const projectLink = (task: TaskWithContext) => (itemOf(task) ? `/projects/${task.projectId}` : undefined)
const workLink = (task: TaskWithContext) => (itemOf(task) ? `/work-items/${task.workItemId}` : undefined)
const confirmable = (task: TaskWithContext) => task.state === 'proposed' && !!task.proposedAssigneeId
/** Without work item context (tasks in the requester view) there is nothing to say. */
const due = (task: TaskWithContext) => {
  const item = itemOf(task)
  if (!item) return ''
  return item.targetDate ? t('todo.due', { date: date(item.targetDate) }) : t('todo.noDue')
}
/** The step the task belongs to, by name, from the item's steps. */
const stepName = (task: TaskWithContext) => {
  const s = itemOf(task)?.steps.find(x => x.key === task.stepKey)
  const name = s ? localized(s.name, locale.value) : ''
  return name === localized(task.title, locale.value) ? '' : name
}
const groupItem = (key: string) => props.items[key]
</script>

<template>
  <div class="task-rows">
    <v-table v-if="!stacked" class="task-rows__table">
      <thead>
        <tr>
          <th class="task-rows__prio">{{ t('todo.cols.priority') }}</th>
          <th>{{ t('todo.cols.origin') }}</th>
          <th class="task-rows__step">{{ t('todo.cols.progress') }}</th>
          <th v-if="mode === 'confirmations'">{{ t('todo.cols.waiting') }}</th>
          <th v-else>{{ t('todo.cols.state') }}</th>
          <th class="text-right">{{ mode === 'confirmations' ? t('todo.cols.actions') : t('todo.cols.due') }}</th>
        </tr>
      </thead>
      <tbody v-for="g in groups" :key="g.key" :data-testid="by === 'none' ? undefined : `todo-group-${g.key}`">
        <tr v-if="by !== 'none'" class="task-rows__group">
          <th :colspan="COLUMNS" scope="rowgroup">
            <div class="task-rows__group-head">
              <ProjectMark :id="g.projectId" :name="g.projectName" :to="groupItem(g.rows[0]!.workItemId) ? `/projects/${g.projectId}` : undefined" :bare="by === 'work'" size="sm" />
              <template v-if="by === 'work'">
                <NuxtLink v-if="groupItem(g.key)" :to="`/work-items/${g.key}`" class="task-rows__group-title">{{ g.workItemTitle }}</NuxtLink>
                <span v-else class="task-rows__group-title">{{ g.workItemTitle }}</span>
                <StepTrack v-if="groupItem(g.key)?.steps.length" :steps="groupItem(g.key)!.steps" compact class="task-rows__group-track" />
              </template>
              <span class="task-rows__group-count tabular-nums">{{ t('todo.groupCount', { n: g.rows.length }) }}</span>
            </div>
          </th>
        </tr>
        <tr v-for="task in g.rows" :key="task.id" :data-testid="`todo-row-${task.id}`">
          <td class="task-rows__prio"><PriorityMark :priority="task.workItemPriority" data-testid="priority-chip" /></td>
          <td class="task-rows__title">
            <div v-if="by !== 'work'" class="task-rows__origin" data-testid="todo-origin">
              <ProjectMark v-if="by === 'none'" :id="task.projectId" :name="task.projectName" :to="projectLink(task)" />
              <template v-if="itemOf(task)?.streamName">
                <v-icon v-if="by === 'none'" icon="mdi-chevron-right" size="14" class="task-rows__sep" aria-hidden="true" />
                <span class="task-rows__tag" data-testid="todo-stream"><v-icon icon="mdi-source-branch" size="13" aria-hidden="true" />{{ itemOf(task)!.streamName }}</span>
              </template>
              <template v-if="itemOf(task)?.phase">
                <v-icon icon="mdi-chevron-right" size="14" class="task-rows__sep" aria-hidden="true" />
                <NuxtLink :to="`/work-items/${itemOf(task)!.phase!.parentId}`" class="task-rows__tag task-rows__tag--link" :title="itemOf(task)!.phase!.parentTitle" data-testid="todo-phase">
                  <v-icon icon="mdi-layers-outline" size="13" aria-hidden="true" />{{ t('todo.phaseOf', { n: itemOf(task)!.phase!.position, total: itemOf(task)!.phase!.total, title: itemOf(task)!.phase!.parentTitle }) }}
                </NuxtLink>
              </template>
            </div>
            <template v-if="by !== 'work'">
              <NuxtLink v-if="workLink(task)" :to="workLink(task)!" class="task-rows__work" data-testid="todo-work-link">{{ task.workItemTitle }}</NuxtLink>
              <div v-else class="task-rows__work">{{ task.workItemTitle }}</div>
            </template>
            <NuxtLink :to="`/todo/${task.id}`" class="task-rows__task" data-testid="todo-task-link">
              <span class="task-rows__task-step">{{ stepName(task) ? `${stepName(task)} ·` : '' }}</span>
              <span class="task-rows__task-title">{{ localized(task.title, locale) }}</span>
              <v-icon icon="mdi-arrow-right" size="14" aria-hidden="true" />
            </NuxtLink>
          </td>
          <td class="task-rows__step">
            <StepTrack v-if="itemOf(task)?.steps.length" :steps="itemOf(task)!.steps" compact class="task-rows__track" />
          </td>
          <td v-if="mode === 'confirmations'"><TodoWaiting :task="task" @retried="emit('retried')" /></td>
          <td v-else><StatusChip kind="task" :value="task.state" /></td>
          <td v-if="mode === 'confirmations'" class="text-right task-rows__actions">
            <template v-if="confirmable(task)">
              <v-btn variant="text" color="primary" size="small" data-testid="assign-open-btn" @click="emit('assign', task)">{{ t('todo.changePerson') }}</v-btn>
              <v-btn color="primary" size="small" :loading="busyId === task.id" data-testid="confirm-btn" @click="emit('confirm', task)">{{ t('todo.confirm') }}</v-btn>
            </template>
            <v-btn v-else variant="outlined" size="small" data-testid="assign-open-btn" @click="emit('assign', task)">{{ t('todo.assignPerson') }}</v-btn>
          </td>
          <td v-else class="text-right text-body-2 text-medium-emphasis tabular-nums task-rows__due">{{ due(task) }}</td>
        </tr>
      </tbody>
    </v-table>

    <div v-else class="task-rows__stack">
      <section v-for="g in groups" :key="g.key" :data-testid="by === 'none' ? undefined : `todo-group-${g.key}`">
        <div v-if="by !== 'none'" class="task-rows__group-head task-rows__group-head--stack">
          <ProjectMark :id="g.projectId" :name="g.projectName" :to="groupItem(g.rows[0]!.workItemId) ? `/projects/${g.projectId}` : undefined" :bare="by === 'work'" />
          <template v-if="by === 'work'">
            <NuxtLink v-if="groupItem(g.key)" :to="`/work-items/${g.key}`" class="task-rows__group-title">{{ g.workItemTitle }}</NuxtLink>
            <span v-else class="task-rows__group-title">{{ g.workItemTitle }}</span>
          </template>
          <span class="task-rows__group-count tabular-nums">{{ t('todo.groupCount', { n: g.rows.length }) }}</span>
        </div>
        <ul class="task-rows__list">
          <li v-for="task in g.rows" :key="task.id" class="task-rows__item" :data-testid="`todo-row-${task.id}`">
            <div v-if="by !== 'work'" class="task-rows__origin" data-testid="todo-origin">
              <ProjectMark v-if="by === 'none'" :id="task.projectId" :name="task.projectName" :to="projectLink(task)" />
              <span v-if="itemOf(task)?.streamName" class="task-rows__tag" data-testid="todo-stream"><v-icon icon="mdi-source-branch" size="13" aria-hidden="true" />{{ itemOf(task)!.streamName }}</span>
              <NuxtLink v-if="itemOf(task)?.phase" :to="`/work-items/${itemOf(task)!.phase!.parentId}`" class="task-rows__tag task-rows__tag--link" data-testid="todo-phase">
                <v-icon icon="mdi-layers-outline" size="13" aria-hidden="true" />{{ t('todo.phaseShort', { n: itemOf(task)!.phase!.position, total: itemOf(task)!.phase!.total }) }}
              </NuxtLink>
            </div>
            <template v-if="by !== 'work'">
              <NuxtLink v-if="workLink(task)" :to="workLink(task)!" class="task-rows__work" data-testid="todo-work-link">{{ task.workItemTitle }}</NuxtLink>
              <div v-else class="task-rows__work">{{ task.workItemTitle }}</div>
            </template>
            <NuxtLink :to="`/todo/${task.id}`" class="task-rows__task" data-testid="todo-task-link">
              <span class="task-rows__task-step">{{ stepName(task) ? `${stepName(task)} ·` : '' }}</span>
              <span class="task-rows__task-title">{{ localized(task.title, locale) }}</span>
              <v-icon icon="mdi-arrow-right" size="14" aria-hidden="true" />
            </NuxtLink>
            <div class="task-rows__meta text-caption">
              <PriorityMark :priority="task.workItemPriority" data-testid="priority-chip" />
              <StepTrack v-if="itemOf(task)?.steps.length" :steps="itemOf(task)!.steps" compact />
              <TodoWaiting v-if="mode === 'confirmations'" :task="task" @retried="emit('retried')" />
              <template v-else>
                <StatusChip kind="task" :value="task.state" />
                <span v-if="due(task)" class="tabular-nums">{{ due(task) }}</span>
              </template>
            </div>
            <div v-if="mode === 'confirmations'" class="task-rows__stack-actions">
              <template v-if="confirmable(task)">
                <v-btn variant="text" color="primary" size="small" data-testid="assign-open-btn" @click="emit('assign', task)">{{ t('todo.changePerson') }}</v-btn>
                <v-btn color="primary" size="small" :loading="busyId === task.id" data-testid="confirm-btn" @click="emit('confirm', task)">{{ t('todo.confirm') }}</v-btn>
              </template>
              <v-btn v-else variant="outlined" size="small" data-testid="assign-open-btn" @click="emit('assign', task)">{{ t('todo.assignPerson') }}</v-btn>
            </div>
          </li>
        </ul>
      </section>
    </div>
  </div>
</template>

<style scoped>
.task-rows__table :deep(th) { white-space: nowrap; }
.task-rows__prio { width: 104px; }
.task-rows__step { width: 200px; }
.task-rows__title { min-width: 260px; padding-top: 10px !important; padding-bottom: 10px !important; }
.task-rows__origin { display: flex; flex-wrap: wrap; align-items: center; gap: 2px 6px; font-size: .75rem; line-height: 20px; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); min-width: 0; }
.task-rows__origin :deep(.project-mark__name) { font-weight: 600; color: rgb(var(--v-theme-on-surface)); }
.task-rows__sep { color: rgba(var(--v-theme-on-surface), .38); }
.task-rows__tag { display: inline-flex; align-items: center; gap: 3px; min-width: 0; max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.task-rows__tag--link { color: inherit; text-decoration: none; }
.task-rows__tag--link:hover { text-decoration: underline; color: rgb(var(--v-theme-primary)); }
.task-rows__work { display: block; margin-top: 2px; font-size: .9375rem; font-weight: 600; color: rgb(var(--v-theme-on-surface)); text-decoration: none; overflow-wrap: anywhere; line-height: 1.4; }
a.task-rows__work:hover { text-decoration: underline; }
.task-rows__task {
  display: inline-flex; align-items: center; gap: 4px; margin-top: 4px; padding: 1px 8px; border-radius: 4px; max-width: 100%;
  font-size: .8125rem; color: rgb(var(--v-theme-primary)); background: rgba(var(--v-theme-primary), .07); text-decoration: none;
}
.task-rows__task:hover { background: rgba(var(--v-theme-primary), .14); }
.task-rows__task-step { font-weight: 600; white-space: nowrap; }
.task-rows__task-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.task-rows__actions { white-space: nowrap; }
.task-rows__actions .v-btn + .v-btn { margin-left: 4px; }
.task-rows__due { white-space: nowrap; }
.task-rows__group th { background: rgb(var(--v-theme-background)); height: 40px !important; }
.task-rows__group-head { display: flex; align-items: center; flex-wrap: wrap; gap: 6px 10px; min-width: 0; font-weight: 400; }
.task-rows__group-head :deep(.project-mark__name) { font-weight: 600; }
.task-rows__group-head--stack { padding: 10px 16px; background: rgb(var(--v-theme-background)); border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.task-rows__group-title { font-weight: 600; color: rgb(var(--v-theme-on-surface)); text-decoration: none; overflow-wrap: anywhere; }
a.task-rows__group-title:hover { text-decoration: underline; }
.task-rows__group-track { flex: none; }
.task-rows__group-count { font-size: .75rem; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.task-rows__stack section:first-child .task-rows__group-head--stack { border-top: 0; }
.task-rows__list { list-style: none; margin: 0; padding: 0; }
.task-rows__item { padding: 12px 16px; border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); min-width: 0; }
.task-rows__stack section:first-child .task-rows__list .task-rows__item:first-child { border-top: 0; }
.task-rows__stack section:first-child .task-rows__group-head--stack + .task-rows__list .task-rows__item:first-child { border-top: 1px solid rgba(var(--v-border-color), var(--v-border-opacity)); }
.task-rows__meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; margin-top: 8px; color: rgba(var(--v-theme-on-surface), var(--v-medium-emphasis-opacity)); }
.task-rows__stack-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 8px; }
</style>
