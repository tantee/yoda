<script setup lang="ts">
import ApplicationReview from '~/components/staff/ApplicationReview.vue'
import ExamGroupPanel from '~/components/staff/ExamGroupPanel.vue'
import SkillEditDialog from '~/components/staff/SkillEditDialog.vue'
import AgendaPage from '~/pages/agendas/[id]/index.vue'
import RunnerQueuePage from '~/pages/runner-queue.vue'
import PlansPage from '~/pages/staff/plans.vue'
import PortfolioPage from '~/pages/staff/portfolio.vue'
import PortfoliosPage from '~/pages/staff/portfolios.vue'
import ReviewsPage from '~/pages/staff/reviews.vue'
import TimesheetPage from '~/pages/timesheet/index.vue'
import { hrMeFor } from '../staff/data'
import MockShell from '../task-views/MockShell.vue'
import { PROJECT, deploy, examGroup, marks, me, minutesProject, minutesSettings, minutesTasks, mockApi, project, proposal, templateTask } from './data'
import { mrCheckApi } from './mrCheck'

/**
 * The screens with a button beside a field that no other mockup shows, with sample data: /_mockups/form-rows/<view>,
 * `nuxt dev` only (nuxt.config.ts). Used to measure that a control is as tall as the field beside it (1.121.2).
 */
;(window as { __yodaMockApi?: unknown }).__yodaMockApi = String(useRoute().params.view).startsWith('mr-check') ? mrCheckApi : mockApi
useMe().me.value = me
useHr().hr.value = { ...hrMeFor('directory'), isSupervisor: true }
useState('hrMeFor').value = me.id
const PAGES = { agenda: AgendaPage, plans: PlansPage, portfolio: PortfolioPage, portfolios: PortfoliosPage, reviews: ReviewsPage, timesheet: TimesheetPage, 'runner-queue': RunnerQueuePage }
const view = computed(() => String(useRoute().params.view))
const page = computed(() => PAGES[view.value as keyof typeof PAGES])
const open = ref(true)
const phaseCard = ref<{ reload: () => Promise<void> } | null>(null)
const steps = ref(deploy)
const checks = ref(marks)
const task = ref(templateTask)
const context = { manage: true, reader: true, seesDrafts: true, canDraft: true, canDecide: true, window: null, aiBlock: null }
useHead({ title: `form rows ${view.value} · mockup` })
</script>

<template>
  <MockShell :crumbs="[{ label: view, to: '/' }]" active-path="/" :person="me">
    <component :is="page" v-if="page" />
    <ApplicationReview v-else-if="view === 'application'" id="sample" />
    <ExamGroupPanel v-else-if="view === 'exam'" :group="examGroup" />
    <SkillEditDialog v-else-if="view === 'skill'" v-model="open" :skill="null" :context="context" :competencies="[]" :tracks="[]" />
    <MeetingsMeetingDialog v-else-if="view === 'meeting'" v-model="open" :project-id="PROJECT" />
    <!-- Runner minutes a month (1.122.3): the department's card, a project's setting, and work that stops for them. -->
    <SettingsRunnerMinutesCard v-else-if="view === 'minutes'" :settings="minutesSettings" @saved="v => Object.assign(minutesSettings, v)" />
    <v-card v-else-if="view === 'minutes-project'"><div class="card-head"><h2>{{ $t('ai.runnerMinutes.label') }}</h2></div><div class="card-body">
      <ProjectRunnerMinutes :project="minutesProject" can-manage />
    </div></v-card>
    <div v-else-if="view === 'minutes-used'" class="d-flex flex-column ga-4">
      <AgentTaskCard v-for="x in minutesTasks" :key="x.id" :task="x" :can-decide="true" />
    </div>
    <!-- 1.128.3: a chip on a title's line with buttons beside it, one line. -->
    <div v-else-if="view === 'lines'" class="card-stack">
      <v-card><div class="card-body"><AgentFileTemplates :project-id="PROJECT" /></div></v-card>
      <ProjectTrainsCard :project-id="PROJECT" can-manage />
      <WorkItemPhasePanel :work-item-id="PROJECT" :project-id="PROJECT" active />
    </div>
    <!-- 1.128.5: "check MR status again" on every card that shows an open merge request. -->
    <div v-else-if="view === 'mr-check'" class="card-stack">
      <WorkItemCoordinatorPanel :work-item-id="PROJECT" @changed="phaseCard?.reload()" />
      <WorkItemPhasePanel ref="phaseCard" :work-item-id="PROJECT" :project-id="PROJECT" active />
    </div>
    <div v-else-if="view === 'mr-check-code'" class="card-stack">
      <WorkItemRepoWorkPanel :work-item-id="PROJECT" active />
      <WorkItemCodePanel :work-item-id="PROJECT" :project-id="PROJECT" can-manage active can-update-branch />
    </div>
    <v-card v-else><div class="card-body">
      <TaskDeployForm v-if="view === 'deploy'" v-model="steps" />
      <TaskOutsideResult v-else-if="view === 'outside'" task-id="sample" :can-brief="false" can-paste />
      <TodoTestChecklist v-else-if="view === 'checklist'" v-model="checks" :cases="[{ id: 'TC-01', title: 'เลือกวันนัด', uat: false } as never]" />
      <WorkflowTaskViewEditor v-else-if="view === 'task-view'" :task="task" :readonly="false" @update="(v) => (task = v)" />
      <ProjectAiWorkSettings v-else-if="view === 'ai-work'" :project="project" can-manage />
      <TimesheetPrefsCard v-else-if="view === 'prefs'" />
      <TriageSettings v-else-if="view === 'labels'" :project-id="PROJECT" can-manage />
      <ProposalDecide v-else-if="view === 'proposal'" :proposal="proposal" />
    </div></v-card>
  </MockShell>
</template>
