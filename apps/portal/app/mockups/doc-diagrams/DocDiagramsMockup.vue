<script setup lang="ts">
import { applyOps, designMarkdown, seedDesign, shown, srsMarkdown, type Task, type WorkItemDetail, type WsOp } from '@yoda/shared'
import MockShell from '../task-views/MockShell.vue'
import { v7 } from '../workspace/sample'

/**
 * 1.94.3 screenshots: the real task page pieces with sample data. Registered by `nuxt dev` only (nuxt.config.ts):
 * /_mockups/doc-diagrams/<view>. `srs` (the SA's task with the SRS handed in from the requirements workspace as its
 * input: the flows drawn, the source behind a toggle), `design-doc` (the design document as the review reads it),
 * `design-draft` (the SA step's AI design draft of an item started before 1.92.0: turn the design workspace on, and
 * the work item's workspaces card), `design-review` (its DEV review once it is on), `no-design` (a workflow without a
 * design step). `?before=1` on the design views: the same page as 1.94.1 drew it (no card, no workspaces panel).
 */
const route = useRoute()
const view = computed(() => (typeof route.params.view === 'string' ? route.params.view : 'srs'))
const before = computed(() => route.query.before === '1')

// The AI put the flow's id in its title and quotes in a step, as in the owner's report.
const flow = v7.flows[0]!
const m = applyOps(v7, [
  {
    op: 'update',
    id: flow.id,
    fields: {
      title: `${flow.id} Flow หลัก: ${shown(flow.title)}`,
      nodes: flow.nodes.map((n) => ({ id: n.id, type: n.type, lane: n.lane, label: n.id === 'call' ? 'แสดงสถานะ "โทรหาคลินิก" และเหตุผล' : shown(n.label) })),
    },
  } as WsOp,
], 'person').model
const srs = srsMarkdown(m, { lang: 'th', title: 'นัดตรวจติดตามผู้ป่วยนอกออนไลน์', versionN: 7, agreedAt: '2026-12-16T10:00:00.000Z' })
const design = designMarkdown(seedDesign(m, { workspaceId: '00000000-0000-4000-8000-000000000007', n: 7 }), { lang: 'th', title: 'นัดตรวจติดตามผู้ป่วยนอกออนไลน์', versionN: 2, agreedAt: '2026-12-17T10:00:00.000Z' })

const sa = { key: 'sa', name: { th: 'ออกแบบระบบ', en: 'System design' }, current: true }
const L = (th: string, en = th) => ({ th, en })
const tasks = [
  { id: 'draft', stepKey: 'sa', type: 'ai', state: 'accepted', title: L('AI ร่างการออกแบบ', 'AI design draft') },
  { id: 'review', stepKey: 'sa', type: 'review', state: 'open', title: L('ตรวจความเป็นไปได้', 'Review feasibility') },
] as unknown as Task[]
const sample = computed(() => {
  const v = view.value
  if (v === 'design-review') return { task: { type: 'review', workspace: 'design' as const, draftWorkspace: undefined }, kind: 'design' as const, title: 'ตรวจความเป็นไปได้', ws: { requirements: 'r', design: 'd', designMode: 'enable', designStep: sa } }
  if (v === 'no-design') return { task: null, kind: null, title: 'แก้ไขข้อความบนหน้าจอนัด', ws: { requirements: null, design: null, designMode: 'none', designStep: null } }
  return { task: { type: 'ai', workspace: undefined, draftWorkspace: undefined }, kind: 'design' as const, title: 'AI ร่างการออกแบบ', ws: { requirements: 'r', design: null, designMode: 'enable', designStep: sa } }
})
const crumbs = [{ label: 'โครงการ', to: '/projects' }, { label: 'OPD Digital', to: '/projects' }, { label: 'WI-482 นัดตรวจติดตามผู้ป่วยนอกออนไลน์', to: '/projects' }]
useHead({ title: () => `doc-diagrams (${view.value}) · mockup` })
</script>

<template>
  <MockShell :crumbs="crumbs" active-path="/todo">
    <div v-if="view === 'srs' || view === 'design-doc'" class="mk-page">
      <PageHeader :title="view === 'srs' ? 'ออกแบบระบบ' : 'ตรวจความเป็นไปได้'" />
      <v-card class="mb-4">
        <div class="card-head"><h2 class="text-subtitle-1">{{ view === 'srs' ? 'ทำข้อกำหนดให้ชัดเจน' : 'ออกแบบระบบ' }}</h2></div>
        <div class="card-body"><MarkdownView :source="view === 'srs' ? srs : design" :links="false" diagrams /></div>
      </v-card>
    </div>
    <div v-else class="mk-grid">
      <div>
        <PageHeader :title="sample.title" />
        <TaskWorkspaceCard v-if="!before && sample.task && sample.kind" :task="sample.task as never" :kind="sample.kind" />
        <v-card class="mb-4"><div class="card-body text-body-2 text-medium-emphasis">…</div></v-card>
      </div>
      <aside>
        <WorkItemWorkspacesPanel v-if="!before" :workspaces="sample.ws as NonNullable<WorkItemDetail['workspaces']>" :tasks="tasks" />
        <v-card class="mb-4"><div class="card-head"><h2 class="text-subtitle-2">รายละเอียด</h2></div><div class="card-body text-body-2 text-medium-emphasis">…</div></v-card>
      </aside>
    </div>
  </MockShell>
</template>

<style scoped>
.mk-page { max-width: 1100px; }
.mk-grid { display: grid; grid-template-columns: minmax(0, 1fr) 340px; gap: 24px; max-width: 1200px; }
</style>
