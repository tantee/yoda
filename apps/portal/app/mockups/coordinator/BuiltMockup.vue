<script setup lang="ts">
import MockShell from '../task-views/MockShell.vue'
import CoordinatorBoard from '~/components/workItem/CoordinatorBoard.vue'
import CoordinatorCard from '~/components/settings/CoordinatorCard.vue'
import CoordinatorAsk from '~/components/workItem/CoordinatorAsk.vue'
import CodeReviewForm from '~/components/task/CodeReviewForm.vue'
import type { CodeReviewData } from '@yoda/shared'
import { sampleActView, sampleMergeWaitView, sampleReleaseView, sampleReview, sampleReviewView, sampleView, sampleWaitingView } from './sample'

/**
 * Phase A and B screenshots of the phase coordinator as built (docs/design/phase-coordinator-proposal.md §11): the real
 * board, question card and settings card with sample data. Registered by `nuxt dev` only (nuxt.config.ts):
 * /_mockups/coordinator-built/<view>, where the view is `panel`, `paused`, `stopped`, `project`, `department`, and for
 * phase B `act` (it acts and asks), `budget` (a cap reached), `rules` (a noAi project) or `todo` (To-do), and for phase C
 * `review` (the independent review on the panel), `review-noai` (a noAi project: no AI review) or `code-review` (the
 * person's code-review task with the review above it), `waiting` (1.128.2: phases that wait for people), `merge` (1.128.5: a phase that waits for a merge), and for phase D `release` (a proposed re-plan, the merge order
 * and the release plan) or `release-auto` (an auto-assign project: it updates branches itself).
 */
const route = useRoute()
const view = computed(() => (typeof route.params.view === 'string' ? route.params.view : 'panel'))
const now = new Date()
const data = computed(() =>
  view.value === 'paused'
    ? sampleView(now, { state: 'paused', paused: { byName: 'วิภา ทองดี', at: new Date(now.getTime() - 25 * 60_000).toISOString(), reason: 'รอคุยขอบเขตเฟส 3 กับผู้ขอ' } })
    : view.value === 'stopped'
      ? sampleView(now, { state: 'stopped', canControl: false, acting: 'stopped' })
      : view.value === 'waiting'
        ? sampleWaitingView(now)
      : view.value === 'merge'
        ? sampleMergeWaitView(now)
      : view.value === 'act'
        ? sampleActView(now)
        : view.value === 'budget'
          ? sampleActView(now, { acting: 'budget', budget: { usd: 15.4, capUsd: 15, minutes: 340, capMinutes: 600 } })
          : view.value === 'release'
            ? sampleReleaseView(now)
          : view.value === 'release-auto'
            ? sampleReleaseView(now, { mode: 'auto-assign', mergeOrder: { ...sampleReleaseView(now).mergeOrder!, updatesBranches: true } })
          : view.value === 'review'
            ? sampleReviewView(now)
            : view.value === 'review-noai'
              ? sampleActView(now, { rulesOnly: true, phases: sampleActView(now).phases.map((p) => ({ ...p, reviewOff: p.childId && p.state !== 'cancelled' ? ('no_ai' as const) : null })) })
          : view.value === 'rules'
            ? sampleActView(now, { rulesOnly: true, asks: sampleActView(now).asks.map((a) => ({ ...a, recommended: 'take_over', recommendedBy: 'rules', aiReason: null, split: null, choices: a.choices.filter((c) => c !== 'split') })) })
            : sampleView(now),
)
const settings = computed(() => view.value === 'project' || view.value === 'department')
const todoAsks = computed(() => [
  { ...sampleActView(now).asks[0]!, itemTitle: 'OPD-214 นัดและเลื่อนนัดผ่าน LINE', projectName: 'OPD Digital' },
  { ...sampleActView(now).asks[0]!, id: 'b', phaseNumber: 1, reason: 'runner_gone' as const, params: { runner: 'lab-mac-05' }, choices: ['move_now', 'wait'] as const, recommended: 'move_now' as const, recommendedBy: 'rules' as const, aiReason: null, split: null, itemTitle: 'OPD-220 ใบนัดออนไลน์', projectName: 'OPD Digital' },
])
const crumbs = computed(() =>
  view.value === 'todo'
    ? [{ label: 'สิ่งที่ต้องทำ' }]
    : view.value === 'code-review'
    ? [{ label: 'สิ่งที่ต้องทำ', to: '#' }, { label: 'ตรวจโค้ด: เฟส 2 หน้าเลือกวันนัดใน LINE (LIFF)' }]
    : view.value === 'project'
    ? [{ label: 'โครงการ', to: '#' }, { label: 'OPD Digital', to: '#' }, { label: 'AI' }]
    : view.value === 'department'
      ? [{ label: 'ตั้งค่าระบบ', to: '#' }, { label: 'AI' }]
      : [{ label: 'งาน', to: '#' }, { label: 'OPD Digital', to: '#' }, { label: 'OPD-214 นัดและเลื่อนนัดผ่าน LINE' }],
)
const codeReview: CodeReviewData = { view: 'code-review', version: 1, checks: ['tests'], comments: [] }
const code = { repos: [], issues: [], connected: true, imported: null, mergeRequests: [{ id: 'mr', repoId: 'repo', mrIid: 418, title: 'เฟส 2: หน้าเลือกวันนัดใน LINE (LIFF)', url: 'https://git.example.invalid/opd/line/-/merge_requests/418', state: 'opened' as const, sourceBranch: 'phase-2-liff', pipeline: 'success' as const, updatedAt: now.toISOString(), changedFiles: ['apps/liff/src/api/slots.ts', 'apps/liff/src/pages/pick.vue', 'apps/liff/test/slots.test.ts'] }] }
// Phase C (D3): round 3 still blocking; the developer chose "ให้คนตรวจตัดสิน", so the person's review opened with the findings.
const reviews = { phase: true, rounds: [sampleReview(now, { round: 3, sentBack: false })], off: 'limit' as const, maxRounds: 3, gate: { state: 'open' as const, since: new Date(now.getTime() - 12 * 60_000).toISOString(), reason: 'limit' as const, byName: 'สมชาย ใจดี', note: 'ข้อ 1 ตั้งใจให้เห็นเฉพาะคลินิกตัวเอง ขอดูเองครับ', canSkip: false } }
const dept = { killSwitch: false, capUsd: 15, capRunnerMinutes: 600 }
useHead({ title: () => `ผู้ประสานงาน AI (${view.value}) · mockup` })
</script>

<template>
  <MockShell :crumbs="crumbs" :active-path="settings ? (view === 'project' ? '/projects' : '/admin') : '/projects'">
    <div class="page">
      <template v-if="view === 'project'">
        <PageHeader title="OPD Digital"><template #context>โครงการ · แท็บ AI</template></PageHeader>
        <CoordinatorCard mode="project" :value="{ enabled: true, capUsd: 10, capRunnerMinutes: null }" :department="dept" editable saved />
      </template>
      <template v-else-if="view === 'department'">
        <PageHeader title="AI"><template #context>ตั้งค่าระบบ</template></PageHeader>
        <CoordinatorCard mode="department" :value="dept" editable />
      </template>
      <template v-else-if="view === 'todo'">
        <PageHeader title="สิ่งที่ต้องทำ"><template #context>ผู้ประสานงาน AI ถาม</template></PageHeader>
        <div class="todo-grid">
          <CoordinatorAsk v-for="a in todoAsks" :key="a.id" :ask="{ ...a, choices: [...a.choices] }" :now="now" :item-title="a.itemTitle" :project-name="a.projectName" />
        </div>
      </template>
      <template v-else-if="view === 'code-review'">
        <PageHeader title="ตรวจโค้ด"><template #context>OPD-214 · เฟส 2 หน้าเลือกวันนัดใน LINE (LIFF)</template></PageHeader>
        <v-card variant="outlined" class="pa-4" max-width="860">
          <CodeReviewForm :model-value="codeReview" work-item-id="mock" :code="code" :reviews="reviews" />
        </v-card>
      </template>
      <template v-else>
        <PageHeader title="OPD-214 นัดและเลื่อนนัดผ่าน LINE"><template #context>OPD Digital · ขั้น พัฒนา</template></PageHeader>
        <CoordinatorBoard :view="data" :now="now" />
      </template>
    </div>
  </MockShell>
</template>

<style scoped>
.page { max-width: 1240px; }
.todo-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(320px, 1fr)); gap: 12px; }
</style>
