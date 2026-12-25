<script setup lang="ts">
import MockShell from '../task-views/MockShell.vue'
import WorkspaceScreen from '~/components/workspace/Screen.vue'
import AskForm from '~/components/questions/AskForm.vue'
import WorkspaceTeamBar from '~/components/workspace/TeamBar.vue'
import { lookSample, sampleAsk, sampleBehind, sampleDoc, sampleDocument, samplePlainView, sampleView, diff7, SAMPLE_ME } from './sample'
import { applyOps, shown, type WorkspaceModel, type WsOp } from '@yoda/shared'
import { WORKSPACE_TEAM } from '~/utils/workspaceTeam'

/**
 * Screenshots of the requirements workspace as built (1.89.0): the real screen with sample data. Registered by
 * `nuxt dev` only (nuxt.config.ts): /_mockups/workspace/<view>, where the view is `map` (the story map beside the
 * chat), `tree`, `diagram` (a flow), `usecase`, `questions`, `history`, `doc` (the SRS before hand-off), `edit` (the
 * visual editor on a story), `noai` (a "no AI" project: no chat, the editor only) or `working` (the AI's steps live).
 * 1.93.0: `screens` (a mock screen in the sandboxed frame with pins), `screens-phone`, `data` (the ER diagram and the
 * entities), `state` (a lifecycle), `entity` (the editor on an entity), `alternative` (an alternative looked at) and
 * `plain` (the requester's plain view). 1.94.0: `ask` (the questions card asking the requester from the workspace),
 * `drafting` (the AI's first draft running), `answer` and `answered` (the requester's answer page). 1.94.1:
 * `map-marks` (the story map with a new and a changed activity marked too, for the change marks' colours). 1.95.0:
 * edits apply to the sample here (no core), so the story map's drag and drop and its undo can be tried on `map`.
 * 1.96.0: `screens-edit` (the hand editor on a mock screen, the heading selected).
 * 1.97.0: the diagrams open on the hand-editing canvas (`diagram`, `usecase`, `state`, `er`; edits apply to the sample
 * the same way), `diagram-picture` shows the Mermaid picture.
 * 1.98.0: every view shows the team bar (made-up teammates, one editing US-3); `team` (a teammate's AI turn running,
 * the stop button) and `screens-locked` (S-2 held by a teammate: the lock in the list and the take-over offer).
 * 1.119.0: `screens-look` (a screen in the look of the project's DESIGN.md), `screens-look-phone`, `screens-look-edit`,
 * `screens-look-neutral` (no confirmed document: the neutral look and why) and `plain-look` (what the requester sees of it).
 * 1.116.2: `done`, `done-screens` and `done-diagram`: a finished work item's workspace, read only (the note, no drag,
 * no edit controls on the story map, the mock screens and the diagram canvas).
 * 1.125.1: `behind` (the agreed version's document is older than the workspace) and `doc-behind` (that document).
 */
const route = useRoute()
const view = computed(() => (typeof route.params.view === 'string' ? route.params.view : 'map'))
/** `map-marks`: an activity new and one changed in this version too (a first version marks every activity new). */
const diff = computed(() =>
  view.value === 'map-marks'
    ? [...diff7, ...(['ACT-1', 'ACT-2'] as const).map((id, i) => ({ id, kind: 'activity' as const, change: i ? ('changed' as const) : ('added' as const), title: '', before: null, fields: [] }))]
    : diff7,
)
const look = view.value.includes('look') ? lookSample(view.value.endsWith('neutral') || view.value === 'plain-look') : null
const loadDoc = look?.loadDoc ?? sampleDoc
const data = computed(() => {
  const v = sampleView({ noAi: view.value === 'noai', line: view.value === 'alternative', ask: view.value === 'ask' || view.value === 'drafting', drafting: view.value === 'drafting' })
  const nok = v.team.members[0]!
  if (view.value === 'team') v.turn = { personId: nok.personId, name: nok.name, canStop: true }
  if (view.value === 'screens-locked') v.screenLocks = [{ screenKey: 'S-2', personId: nok.personId, name: nok.name, mine: false }]
  // 1.116.2: a finished work item: read only for everyone (core sends canEdit false and why).
  if (look) v.screens = look.rounds
  if (view.value === 'behind') Object.assign(v, { agreedN: v.headN, behind: sampleBehind(v.headN) })
  if (view.value.startsWith('done')) Object.assign(v, { canEdit: false, readOnly: 'item_done', canAgree: false, ai: { ...v.ai, available: false, reason: 'not_editor' } })
  return v
})
const teamPart = computed(() => data.value)
const present = computed(() => data.value.present)
provide(WORKSPACE_TEAM, {
  meId: ref(SAMPLE_ME),
  part: teamPart,
  present,
  report: () => {},
  lockScreen: async (key: string, takeOver?: boolean) => {
    const held = data.value.screenLocks.find((l) => l.screenKey === key && !l.mine)
    return held && !takeOver ? { ok: false as const, holder: held.name, canTakeOver: true } : { ok: true as const }
  },
  unlockScreen: () => {},
})
/** The send dialog's preview: the sample ask's questions as the requester reads them. */
const askPreview = async () => {
  const m = data.value.model
  const story = (id: string) => m.stories.find((x) => x.id === id)
  return {
    headN: data.value.headN,
    questions: m.questions
      .filter((q) => q.to === 'requester' && !shown(q.answer).trim())
      .map((q) => ({
        id: q.id,
        question: shown(q.title),
        blocks: q.blocks.flatMap((b) => {
          const st = story(b)
          return st ? [{ id: b, kind: 'story', title: shown(st.title), lines: [`ในฐานะ ${shown(st.role)} ต้องการ ${shown(st.want)} เพื่อ ${shown(st.so)}`, ...st.ac.map((c) => `• ${shown(c.text)}`)] }] : []
        }),
      })),
  }
}
const ask = computed(() => sampleAsk(view.value === 'answered' ? 'answered' : 'open'))
const requesterPage = computed(() => view.value === 'answer' || view.value === 'answered')
const plain = { ...samplePlainView(), ...(look ? { screens: look.rounds } : {}) }
const diagram = computed(() => ({ diagram: 'FL-1', 'diagram-picture': 'FL-1', 'done-diagram': 'FL-1', state: 'SM-1', usecase: 'usecases', er: 'er' })[view.value as 'diagram'])
const tab = computed(
  () =>
    (({ tree: 'tree', diagram: 'diagrams', 'done-diagram': 'diagrams', 'diagram-picture': 'diagrams', er: 'diagrams', usecase: 'diagrams', state: 'diagrams', questions: 'questions', ask: 'questions', history: 'history', screens: 'screens', 'screens-phone': 'screens', 'screens-edit': 'screens', 'screens-locked': 'screens', 'done-screens': 'screens', data: 'data', entity: 'data', alternative: 'history' }) as const)[view.value as 'tree'] ?? (look ? 'screens' : 'map'),
)
const chat = computed(() =>
  view.value === 'working' || view.value === 'team'
    ? { busy: true, error: '', working: [{ kind: 'lookup', label: 'ค้นความรู้โครงการ: "ใครแจ้งผู้ป่วยเมื่อแพทย์ลา"', status: 'done' as const }, { kind: 'lookup', label: 'อ่านข้อกำหนดฉบับ 7', status: 'done' as const }, { kind: 'workspace', label: 'ปรับข้อกำหนด 2 จุด', status: 'running' as const }] }
    : { busy: false, working: [], error: '' },
)
const docOpen = computed(() => view.value === 'doc' || view.value === 'doc-behind')
const doc = computed(() => ({ open: docOpen.value, loading: false, value: docOpen.value ? { ...sampleDocument(), ...(view.value === 'doc-behind' ? { behind: sampleBehind(5) } : {}) } : null, busy: false, error: '' }))
const crumbs = [{ label: 'โครงการ', to: '/projects' }, { label: 'OPD Digital', to: '/projects' }, { label: 'WI-482 นัดตรวจติดตามผู้ป่วยนอกออนไลน์', to: '/projects' }, { label: 'พื้นที่ทำงานข้อกำหนด' }]
const screen = ref<InstanceType<typeof WorkspaceScreen> | null>(null)
/** The sample as edited on this page (null: as it comes). */
const edited = shallowRef<WorkspaceModel | null>(null)
const model = computed(() => edited.value ?? data.value.model)
/** Applied to a plain copy (as core would get them as JSON): `applyOps` clones, and reactive proxies cannot be cloned. */
const plainCopy = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T
function edit(ops: WsOp[], done: (ok: boolean) => void) {
  const r = applyOps(plainCopy(model.value), plainCopy(ops), 'person')
  if (r.touched.length) edited.value = r.model
  done(!!r.touched.length)
}
onMounted(() => {
  if (view.value === 'edit') (screen.value as unknown as { open?: (id: string) => void })?.open?.('US-3')
  if (view.value === 'entity') (screen.value as unknown as { open?: (id: string) => void })?.open?.('E-3')
})
useHead({ title: () => `พื้นที่ทำงานข้อกำหนด (${view.value}) · mockup` })
</script>

<template>
  <MockShell v-if="requesterPage" requester :crumbs="[{ label: 'คำถามของฉัน', to: '/answers' }, { label: 'คำถามจากทีม' }]" active-path="/answers">
    <PageHeader title="คำถามจากทีม">
      <template #meta><span>{{ ask.workItemTitle }}</span><span class="text-medium-emphasis">· {{ ask.projectName }}</span></template>
    </PageHeader>
    <AskForm :ask="ask" />
  </MockShell>
  <MockShell v-else :crumbs="crumbs" active-path="/projects">
    <v-alert v-if="data.drafting" type="info" variant="tonal" density="compact" class="mb-3" icon="mdi-creation-outline">{{ $t('workspace.drafting') }}</v-alert>
    <WorkspaceTeamBar v-if="!view.startsWith('plain') && view !== 'noai'" class="mb-3" :part="data" :present="data.present" :me-id="SAMPLE_ME" :load-candidates="async () => []" />
    <WorkspacePlainView v-if="view === 'plain' || view === 'plain-look'" :view="plain" :load-doc="loadDoc" :busy="false" error="" class="ws-mock-plain" />
    <WorkspaceScreen
      v-else
      ref="screen"
      :view="data"
      :viewing="data.headN"
      :model="model"
      :diff="diff"
      :chat="chat"
      :saving="false"
      edit-error=""
      :doc="doc"
      :initial-tab="tab"
      :initial-diagram="diagram"
      :initial-diagram-view="view === 'diagram-picture' ? 'picture' : 'canvas'"
      :load-doc="loadDoc"
      :load-ask-preview="askPreview"
      :screens="{ busy: false, error: '' }"
      :initial-screen="view.startsWith('screens') || view === 'done-screens' ? 'S-2' : undefined"
      :initial-device="view.endsWith('phone') ? 'phone' : 'desktop'"
      :initial-edit="view === 'screens-edit' ? '2.0.1' : view === 'screens-look-edit' ? '0.1.1.0' : undefined"
      :initial-pane="view === 'phone-chat' || view === 'working' ? 'chat' : 'visual'"
      @edit="edit"
    />
  </MockShell>
</template>
