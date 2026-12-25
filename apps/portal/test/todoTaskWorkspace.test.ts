// @vitest-environment happy-dom
import type { RequirementsData, TaskWithContext } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as vue from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import PanelBoundary from '../app/components/PanelBoundary.vue'
import TaskCodeReviewForm from '../app/components/task/CodeReviewForm.vue'
import TaskOutsideResult from '../app/components/task/OutsideResult.vue'
import TaskOutsideWork from '../app/components/task/OutsideWork.vue'
import TaskSubmitPreview from '../app/components/task/SubmitPreview.vue'
import TaskWorkspaceCard from '../app/components/task/WorkspaceCard.vue'
import TaskAiDraft from '../app/components/task/AiDraft.vue'
import TaskDesignReview from '../app/components/task/DesignReview.vue'
import { useDesignReview } from '../app/composables/useDesignReview'
import { useTaskAiDraft } from '../app/composables/useTaskAiDraft'
import { useTaskBriefing } from '../app/composables/useTaskBriefing'
import { useTaskDraft } from '../app/composables/useTaskDraft'
import { initialViewData } from '../app/utils/taskView'
import { testRoute, useI18n, useState } from './support/imports'

/**
 * 1.90.3: the BA's Clarify requirements task (ทำข้อกำหนดให้ชัดเจน) after the AI draft (ร่างข้อกำหนด) showed a blank page.
 * The page keeps its task in a deep `ref`, so the draft's requirements data reached `initialViewData` as a reactive
 * Proxy, and `structuredClone` of a Proxy throws DataCloneError: in the template (the outside-work card's seed) and
 * in the work card's set-up.
 */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

globalThis.visualViewport ??= Object.assign(new EventTarget(), { width: 1024, height: 768, offsetLeft: 0, offsetTop: 0, scale: 1 }) as never

const draft: RequirementsData = {
  view: 'requirements',
  version: 1,
  stories: [{ id: 'US-1', role: 'เจ้าหน้าที่ห้องยา', want: 'ให้ระบบเตือน cross-allergy', so: 'ไม่จ่ายยาที่ผู้ป่วยแพ้', ac: [{ id: 'AC-1.1', text: 'แสดงคำเตือนพร้อมชื่อยา' }, { id: 'AC-1.2', text: 'บันทึกเหตุผลเมื่อ override' }] }],
  outOfScope: ['ฐานข้อมูลยาภายนอก'],
  openQuestions: ['ข้อมูล cross-reactivity มาจากไหน'],
}

const ME = { id: 'p-ba', isStaff: true, isAdmin: false, name: 'BA' }

function clarifyTask(o: Partial<TaskWithContext> = {}): TaskWithContext {
  return {
    id: 't-clarify',
    workItemId: 'w1',
    projectId: 'p1',
    stepKey: 'analysis',
    templateTaskKey: 'clarify-requirements',
    attempt: 1,
    type: 'human',
    role: 'BA',
    executor: 'human',
    title: { th: 'ทำข้อกำหนดให้ชัดเจน', en: 'Clarify requirements' },
    instructions: { th: 'ร่างจาก AI ให้ชัดเจน', en: 'Clarify the draft' },
    feedback: null,
    state: 'open',
    assigneeId: ME.id,
    assigneeName: 'BA',
    proposedAssigneeId: null,
    proposedAssigneeName: null,
    result: null,
    aiStatus: null,
    aiFailReason: null,
    aiFailTests: null,
    capability: null,
    gate: null,
    view: 'requirements',
    checklist: [],
    example: null,
    workspace: 'requirements',
    createdAt: '2026-12-17T00:00:00.000Z',
    updatedAt: '2026-12-17T00:00:00.000Z',
    workItemTitle: 'T-HIS ระบบยา: ข้อมูลอ้างอิงยา',
    workItemPriority: 'normal',
    projectName: 'T-HIS',
    inputs: [
      {
        templateTaskKey: 'draft-requirements',
        kind: 'requirements',
        title: { th: 'ร่างข้อกำหนด', en: 'Draft requirements' },
        executor: 'ai',
        byViewer: false,
        result: { text: 'US-1 …', data: draft, confidence: 'low' },
        attachments: [],
      },
    ],
    viewerIsRequester: false,
    ...o,
  } as unknown as TaskWithContext
}

let enableFails: string | null = null
const refreshPanel = vi.fn(async () => undefined)
/** Answers a call before the defaults below; undefined leaves it to them. */
let answer: ((url: string, opts?: { method?: string; body?: Record<string, unknown> }) => unknown) | null = null
const project = { id: 'p1', name: 'T-HIS', members: [{ personId: ME.id, roles: ['BA'] }] }
const workItem = { id: 'w1', title: 'T-HIS', steps: [], description: '' }

/** The dialog's content in place, without the overlay. */
const AppDialog = vue.defineComponent({ props: ['modelValue'], setup: (p, { slots }) => () => (p.modelValue ? vue.h('div', [slots.default?.(), slots.actions?.()]) : null) })

async function mountPage(task: TaskWithContext, me: typeof ME = ME, roles: string[] = ['BA'], own: Record<string, vue.Component> = {}) {
  const api = vi.fn(async (url: string, _opts?: unknown) => {
    const own = answer?.(url, _opts as never)
    if (own !== undefined) return own
    if (url === '/tasks/t-clarify/workspace/enable' && enableFails) throw Object.assign(new Error('409'), { data: { reason: enableFails } })
    if (url === '/tasks/t-clarify/workspace' || url === '/tasks/t-clarify/workspace/enable') return { id: 'ws-1' }
    if (url === '/tasks/t-clarify') return task
    if (url === '/projects/p1') return { ...project, members: [{ personId: me.id, roles }] }
    if (url === '/work-items/w1') return workItem
    if (url.startsWith('/tasks/t-clarify/draft')) return null
    return null
  })
  for (const [k, v] of Object.entries(vue)) if (/^(ref|computed|watch|watchEffect|reactive|onMounted|onBeforeUnmount|onUnmounted|onScopeDispose|getCurrentScope|nextTick|toRaw|shallowRef|readonly)$/.test(k)) vi.stubGlobal(k, v)
  useState('me', () => me).value = me
  const stubs: Record<string, unknown> = {
    useI18n,
    useMe: () => ({ me: useState('me'), refresh: async () => undefined }),
    useRoute: () => ({ ...testRoute, params: { id: 't-clarify' }, query: {} }),
    useApi: () => api,
    useDateFormat: () => {
      const same = (v: unknown) => String(v ?? '')
      return { dateTime: same, dateTimeLong: same, date: same, relative: same }
    },
    useCounts: () => ({ refresh: async () => undefined }),
    definePageMeta: () => undefined,
    useBreadcrumb: () => undefined,
    useLiveEvents: () => undefined,
    errorKey: () => 'errors.generic',
    errorParams: () => ({}),
    useDesignReview,
    useTaskAiDraft,
    useTaskDraft,
    useTaskBriefing,
    useUpload: () => ({ removeDraftFile: async () => undefined }),
  }
  const navigateTo = vi.fn(async (_to: string) => undefined)
  stubs.navigateTo = navigateTo
  for (const [k, v] of Object.entries(stubs)) vi.stubGlobal(k, v)
  const errors: unknown[] = []
  const Page = (await import('../app/pages/todo/[id].vue')).default
  const w = mount(Page as never, {
    global: {
      plugins: [createVuetify({ components, directives })],
      components: { AppDialog, TaskAiDraft, TaskDesignReview, PanelBoundary, TaskWorkspaceCard, TaskOutsideWork: vue.defineComponent({ setup: (_p, { expose }) => (expose({ refresh: refreshPanel }), () => null) }), ...own },
      config: { errorHandler: (e: unknown) => void errors.push(e), warnHandler: () => undefined },
    },
    attachTo: document.body,
  })
  await flushPromises()
  await flushPromises()
  return { w, api, errors, navigateTo }
}

const unhandled: unknown[] = []
const onUnhandled = (e: unknown) => void unhandled.push(e)
process.on('unhandledRejection', onUnhandled)

afterEach(() => {
  enableFails = null
  answer = null
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
  unhandled.length = 0
})

describe('the task page with the AI draft’s requirements as input', () => {
  it('initialViewData copies reactive input data instead of throwing DataCloneError', () => {
    const task = vue.reactive(clarifyTask())
    const data = initialViewData(task, false)
    expect(data).toEqual(draft)
    expect(vue.isProxy(data)).toBe(false)
    // A copy: editing the form never changes the input.
    ;(data as RequirementsData).stories[0]!.want = 'changed'
    expect(task.inputs[0]!.result.data).toEqual(draft)
  })

  it('also for the test-cases and design forms that start from an earlier input', () => {
    const tc = { view: 'test-cases', version: 1, cases: [{ id: 'TC-1', title: 'a', steps: 's', expected: 'e', priority: 'medium', ac: [], uat: false }] }
    const testing = vue.reactive(clarifyTask({ view: 'test-cases', inputs: [{ ...clarifyTask().inputs[0]!, kind: 'test-cases', result: { text: 'TC', data: tc } }] as never }))
    expect(initialViewData(testing, false)).toEqual(tc)
    const design = { view: 'design', version: 1, diagram: { kind: 'mermaid', text: 'flowchart TD\nA-->B' } }
    const designing = vue.reactive(clarifyTask({ view: 'design', inputs: [{ ...clarifyTask().inputs[0]!, kind: 'design', result: { text: 'D', data: design } }] as never }))
    expect((initialViewData(designing, false) as { diagram: unknown }).diagram).toEqual(design.diagram)
  })

  it('1.117.24: a check a person does by hand says why neither the deep AI nor a runner did it', async () => {
    const { w, errors } = await mountPage(clarifyTask({ byHandReason: 'no_deep_ai_no_repo' } as never))
    expect(w.find('[data-testid="by-hand"]').text()).toContain('no_deep_ai_no_repo')
    expect(errors).toEqual([])
    const plain = await mountPage(clarifyTask())
    expect(plain.w.find('[data-testid="by-hand"]').exists()).toBe(false)
  })

  it('1.117.11: a submit refused because a file reached the draft shows that file; only the next one sends it', async () => {
    const f = (id: string) => ({ id, fileName: `${id}.txt` })
    const sent: unknown[] = []
    let files = [f('seen')]
    answer = (url, opts) => {
      if (url === '/tasks/t-clarify/draft' && !opts?.method) return { draft: { data: null, text: 'typed', checks: [], updatedAt: 'x', attachments: files } }
      if (url !== '/tasks/t-clarify/submit') return undefined
      sent.push(opts?.body?.attachmentIds)
      if (sent.length > 1) return clarifyTask({ state: 'accepted' } as never)
      files = [f('seen'), f('late')]
      throw Object.assign(new Error('409'), { data: { error: 'invalid_state', reason: 'draft_changed' } })
    }
    const { w } = await mountPage(clarifyTask())
    const page = w.vm as unknown as { send: () => Promise<void>; text: string }
    await page.send()
    await flushPromises()
    expect(sent).toEqual([['seen']])
    expect(refreshPanel).toHaveBeenCalled()
    // What the person typed is still there.
    expect(page.text).toBe('typed')
    await page.send()
    expect(sent[1]).toEqual(['seen', 'late'])
  })

  it('1.123.1: a code review from outside is used without a reason; the reviewer ticks the checklist and approves', async () => {
    const mark = { mode: 'outside', by: ME.id, at: '2026-12-25T03:00:00Z', reason: null, source: 'person', assigneeId: ME.id, byName: 'BA', assigneeName: 'BA' }
    const data = { view: 'code-review', version: 1, checks: [], comments: [{ file: 'src/Payer.java', line: 177, text: 'old payer id' }] }
    const proposal = { id: 'r1', postedAt: '2026-12-25T03:34:00Z', data, text: 'One thing to fix', files: [], warnings: [], notes: [{ key: 'attestations_cleared', th: 'ติ๊กเอง', en: 'Tick it yourself' }], needsReason: false }
    let used = false
    const sent: Record<string, unknown>[] = []
    answer = (url, opts) => {
      if (url === '/tasks/t-clarify/outside')
        return { taskId: 't-clarify', mark, expected: { kind: 'decision', outputs: [{ kind: 'decision' }], checks: [] }, blocked: null, canPaste: true, canBrief: true, link: null, draftFiles: [], handoff: null, canRestore: used, proposal: used ? null : proposal }
      if (url === '/tasks/t-clarify/outside/proposal') {
        expect(opts?.body).toEqual({ action: 'use', id: 'r1' })
        used = true
        return { applied: true, needsReason: false }
      }
      if (url === '/tasks/t-clarify/draft' && !opts?.method) return { draft: used ? { data, text: proposal.text, checks: [], updatedAt: 'x', appliedId: 'a1' } : null }
      if (url !== '/tasks/t-clarify/submit') return undefined
      sent.push(opts!.body!)
      return clarifyTask({ state: 'accepted' } as never)
    }
    const task = clarifyTask({ type: 'review', view: 'code-review', templateTaskKey: 'review-code', workspace: null, inputs: [] } as never)
    const { w, errors } = await mountPage(task, ME, ['BA'], { TaskOutsideWork, TaskOutsideResult, TaskCodeReviewForm, TaskSubmitPreview })
    expect(w.find('[data-testid="outside-proposal-warnings"]').exists()).toBe(false)
    expect(w.find('[data-testid="outside-proposal-reason"]').exists()).toBe(false)
    expect(w.get('[data-testid="outside-proposal-use"]').attributes('disabled')).toBeUndefined()
    await w.get('[data-testid="outside-proposal-use"]').trigger('click')
    await flushPromises()
    await flushPromises()
    // In the form now, with nothing ticked for the reviewer (D16).
    expect(w.findAll('[data-testid="code-review-comment"]')).toHaveLength(1)
    const box = (k: string) => w.get(`[data-testid="code-review-check-${k}"] input`)
    for (const k of ['design', 'tests', 'noPatientData', 'pipeline']) expect((box(k).element as HTMLInputElement).checked).toBe(false)
    for (const k of ['design', 'tests', 'noPatientData']) await box(k).setValue(true)
    ;(w.vm as unknown as { approve: () => void }).approve()
    await flushPromises()
    // The normal rule at the decision: what is still unticked is named, and it can go on.
    expect(w.get('[data-testid="preview-unmet"]').findAll('li')).toHaveLength(1)
    expect(sent).toEqual([])
    await w.get('[data-testid="preview-send"]').trigger('click')
    await flushPromises()
    expect(sent).toMatchObject([{ decision: 'approve', text: 'One thing to fix', data: { checks: ['design', 'tests', 'noPatientData'], comments: [{ line: 177 }] } }])
    expect(errors).toEqual([])
  })

  it('1.117.15: a submit naming a file removed in another tab refreshes the files, so the next one goes through', async () => {
    const f = (id: string) => ({ id, fileName: `${id}.txt` })
    const sent: unknown[] = []
    let files = [f('kept'), f('gone')]
    answer = (url, opts) => {
      if (url === '/tasks/t-clarify/draft' && !opts?.method) return { draft: { data: null, text: 'typed', checks: [], updatedAt: 'x', attachments: files } }
      if (url !== '/tasks/t-clarify/submit') return undefined
      sent.push(opts?.body?.attachmentIds)
      if (sent.length > 1) return clarifyTask({ state: 'accepted' } as never)
      files = [f('kept')]
      throw Object.assign(new Error('404'), { statusCode: 404, data: { error: 'not_found' } })
    }
    const { w } = await mountPage(clarifyTask())
    const page = w.vm as unknown as { send: () => Promise<void>; text: string; error: string }
    await page.send()
    await flushPromises()
    expect(page.error).toBe('errors.draftFileGone')
    expect(page.text).toBe('typed')
    await page.send()
    expect(sent).toEqual([['kept', 'gone'], ['kept']])
  })

  it('mounts with the draft in the form and the workspace card (เปิดพื้นที่ทำงาน) shown', async () => {
    const { w, errors } = await mountPage(clarifyTask())
    expect(errors).toEqual([])
    expect(unhandled).toEqual([])
    expect(w.find('[data-testid="task-workspace"]').exists()).toBe(true)
    expect(w.find('[data-testid="open-workspace"]').text()).toContain('workspace.taskCard.open')
    // The draft's story is in the requirements form.
    expect(w.html()).toContain('ให้ระบบเตือน cross-allergy')
    w.unmount()
  })

  it('a work item on a workflow version from before 1.89.0 (no workspace on the task) mounts, offering to turn it on', async () => {
    const { w, errors } = await mountPage(clarifyTask({ workspace: undefined, enableWorkspace: 'requirements' }))
    expect(errors).toEqual([])
    expect(unhandled).toEqual([])
    expect(w.find('[data-testid="open-workspace"]').exists()).toBe(false)
    expect(w.find('[data-testid="enable-workspace"]').exists()).toBe(true)
    expect(w.html()).toContain('ให้ระบบเตือน cross-allergy')
    w.unmount()
  })

  it('1.90.3: the AI draft’s page links to the workspace it seeds', async () => {
    const draftTask = clarifyTask({ type: 'ai', executor: 'ai', role: 'BA', state: 'accepted', assigneeId: null, view: null, workspace: undefined, draftWorkspace: 'requirements', inputs: [], title: { th: 'ร่างข้อกำหนด', en: 'Draft requirements' } } as never)
    const { w, errors, api, navigateTo } = await mountPage(draftTask)
    expect(errors).toEqual([])
    expect(w.get('[data-testid="task-workspace"]').text()).toContain('workspace.taskCard.draftHint')
    expect(w.find('[data-testid="enable-workspace"]').exists()).toBe(false)
    await w.get('[data-testid="open-workspace"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/tasks/t-clarify/workspace', { method: 'POST' })
    expect(navigateTo).toHaveBeenCalledWith('/workspaces/ws-1')
    w.unmount()
  })

  it('1.90.3: on an item started before 1.89.0, the assignee or the PM turns the workspace on; a developer is not offered it', async () => {
    const old = clarifyTask({ workspace: undefined, enableWorkspace: 'requirements' })
    const { w, errors, api, navigateTo } = await mountPage(old)
    expect(errors).toEqual([])
    expect(w.get('[data-testid="task-workspace"]').text()).toContain('workspace.taskCard.enableHint')
    expect(w.find('[data-testid="open-workspace"]').exists()).toBe(false)
    await w.get('[data-testid="enable-workspace"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/tasks/t-clarify/workspace/enable', { method: 'POST' })
    expect(navigateTo).toHaveBeenCalledWith('/workspaces/ws-1')
    w.unmount()

    const pm = { ...ME, id: 'p-pm' }
    const asPm = await mountPage(old, pm, ['PM'])
    expect(asPm.w.find('[data-testid="enable-workspace"]').exists()).toBe(true)
    asPm.w.unmount()
    const dev = { ...ME, id: 'p-dev' }
    const asDev = await mountPage(old, dev, ['DEV'])
    expect(asDev.w.find('[data-testid="task-workspace"]').exists()).toBe(false)
    asDev.w.unmount()
  })

  /** The SA step of an item started before 1.92.0: the AI design draft, its review and approval (no design workspace). */
  const designDraft = (o: Partial<TaskWithContext> = {}) =>
    clarifyTask({ stepKey: 'sa', templateTaskKey: 'draft-design', type: 'ai', executor: 'ai', role: 'SA', state: 'accepted', assigneeId: null, view: null, workspace: undefined, enableWorkspace: 'design', inputs: [], title: { th: 'AI ร่างการออกแบบ', en: 'AI design draft' }, ...o } as never)

  it('1.95.1: on an item started before 1.92.0, an SA turns the design workspace on from the design draft; a developer is not offered it', async () => {
    const sa = { ...ME, id: 'p-sa' }
    const { w, errors, api, navigateTo } = await mountPage(designDraft(), sa, ['SA'])
    expect(errors).toEqual([])
    const card = w.get('[data-testid="task-workspace"]')
    expect(card.attributes('data-kind')).toBe('design')
    expect(card.text()).toContain('workspace.design.taskCard.title')
    expect(card.text()).toContain('workspace.design.taskCard.enableHint')
    expect(w.get('[data-testid="enable-workspace"]').text()).toContain('workspace.design.taskCard.enable')
    await w.get('[data-testid="enable-workspace"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/tasks/t-clarify/workspace/enable', { method: 'POST' })
    expect(navigateTo).toHaveBeenCalledWith('/workspaces/ws-1')
    w.unmount()
    const dev = { ...ME, id: 'p-dev' }
    const asDev = await mountPage(designDraft(), dev, ['DEV'])
    expect(asDev.w.find('[data-testid="task-workspace"]').exists()).toBe(false)
    asDev.w.unmount()
  })

  it('1.95.1: turning it on from the draft before the review is open says why', async () => {
    enableFails = 'no_design_task'
    const { w } = await mountPage(designDraft(), { ...ME, id: 'p-sa' }, ['SA'])
    await w.get('[data-testid="enable-workspace"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-testid="task-workspace"]').text()).toContain('workspace.design.taskCard.noDesignTask')
    w.unmount()
  })

  it('1.95.1: the review of the design links the design workspace by name', async () => {
    const review = clarifyTask({ stepKey: 'sa', templateTaskKey: 'review-feasibility', type: 'review', role: 'DEV', view: 'design', workspace: 'design', inputs: [] } as never)
    const { w, errors } = await mountPage(review, { ...ME, id: ME.id }, ['DEV'])
    expect(errors).toEqual([])
    expect(w.get('[data-testid="task-workspace"]').text()).toContain('workspace.design.taskCard.reviewHint')
    expect(w.get('[data-testid="open-workspace"]').text()).toContain('workspace.design.taskCard.open')
    w.unmount()
  })
})

describe('asking for changes: which step the item goes back to', () => {
  const sendBack = { options: [{ key: 'study', name: { th: 'ศึกษา', en: 'Study' }, used: 0, max: 3 }], auto: 'study' as string | null }
  const review = (o: Partial<TaskWithContext> = {}) =>
    clarifyTask({ type: 'review', role: 'PM', view: 'approval', workspace: undefined, inputs: [], sendBack, ...o } as never)
  type Page = { openChanges: () => void; sendChanges: () => Promise<void>; changesReason: string; changesStep: string; changesSteps: { value: string; title: string }[]; changesError: string }

  async function open(task: TaskWithContext) {
    const sent: Record<string, unknown>[] = []
    answer = (url, opts) => {
      if (url !== '/tasks/t-clarify/submit') return undefined
      sent.push(opts!.body!)
      return { ...task, state: 'rejected' }
    }
    const { w, errors } = await mountPage(task)
    const page = w.vm as unknown as Page
    page.openChanges()
    await flushPromises()
    page.changesReason = 'fix it'
    return { w, page, sent, errors }
  }

  it.each(['review', 'approval'] as const)('%s: the first task starts on its earlier step and sends it', async (type) => {
    const { w, page, sent, errors } = await open(review({ type }))
    expect(errors).toEqual([])
    expect(page.changesSteps.map(s => s.value)).toEqual(['study', ''])
    expect(page.changesStep).toBe('study')
    await page.sendChanges()
    expect(sent).toMatchObject([{ decision: 'changes', text: 'fix it', sendBackToStep: 'study' }])
    w.unmount()
  })

  it('another task starts on redo in this step, sent as null; the requester may choose too', async () => {
    const { w, page, sent } = await open(review({ role: 'REQUESTER', viewerIsRequester: true, sendBack: { ...sendBack, auto: null } } as never))
    expect(page.changesStep).toBe('')
    await page.sendChanges()
    expect(sent[0]!.sendBackToStep).toBeNull()
    w.unmount()
  })

  it('no choice and no field when the step sends nothing back', async () => {
    const { w, page, sent } = await open(review({ sendBack: undefined }))
    expect(page.changesSteps).toEqual([])
    await page.sendChanges()
    expect(sent[0]).not.toHaveProperty('sendBackToStep')
    w.unmount()
  })

  it('the select shows only with steps to choose, and says when the limit is used up', async () => {
    const none = await open(review({ sendBack: undefined }))
    expect(none.w.find('[data-testid="changes-reason"]').exists()).toBe(true)
    expect(none.w.find('[data-testid="changes-step"]').exists()).toBe(false)
    none.w.unmount()
    const { w, page } = await open(review({ sendBack: { ...sendBack, options: [{ ...sendBack.options[0]!, used: 3 }] } }))
    expect(w.get('[data-testid="changes-step"]').text()).toContain('task.sendBackToStep')
    expect(w.find('[data-testid="changes-limit"]').exists()).toBe(true)
    page.changesStep = ''
    await flushPromises()
    expect(w.find('[data-testid="changes-limit"]').exists()).toBe(false)
    expect(w.get('[data-testid="changes-step"]').text()).toContain('task.redoInStep')
    w.unmount()
  })
})

describe('the AI draft of the task (1.117.28)', () => {
  const ready = (o: Record<string, unknown> = {}) => ({ state: 'ready', reason: null, runsLeft: 2, mine: true, draft: { text: '', data: draft, confidence: 'medium', missing: [], byRunner: false, at: 'x' }, ...o })
  /** An empty form: nothing of an earlier step or of the person in it. */
  const blank = (o: Partial<TaskWithContext> = {}) => clarifyTask({ inputs: [], workspace: undefined, ...o } as never)
  let help: unknown
  let saved: unknown
  const calls: string[] = []
  const serve = () => {
    calls.length = 0
    answer = (url, opts) => {
      if (url === '/tasks/t-clarify/draft' && !opts?.method) return saved
      if (url === '/tasks/t-clarify/ai-draft') {
        calls.push(opts?.method ?? 'GET')
        return help
      }
      return undefined
    }
  }
  type Page = { viewData: RequirementsData; text: string }
  const story = (w: { vm: unknown }) => (w.vm as Page).viewData.stories[0]?.want

  it('fills a form nobody has touched, never sends it, and can be undone', async () => {
    help = ready()
    saved = null
    serve()
    const { w, api, errors } = await mountPage(blank())
    expect(errors).toEqual([])
    expect(story(w)).toBe('ให้ระบบเตือน cross-allergy')
    expect(api.mock.calls.some(([url]) => url.endsWith('/submit'))).toBe(false)
    await w.get('[data-testid="task-ai-draft-undo"]').trigger('click')
    expect(story(w) ?? '').toBe('')
    expect(w.find('[data-testid="task-ai-draft-use"]').exists()).toBe(true)
    w.unmount()
  })

  it('leaves saved work alone, and asks before replacing it', async () => {
    const mine = { ...draft, stories: [{ ...draft.stories[0]!, want: 'ของฉัน' }] }
    help = ready()
    saved = { draft: { data: mine, text: '', checks: [], updatedAt: 'x', attachments: [] } }
    serve()
    const { w } = await mountPage(blank())
    expect(story(w)).toBe('ของฉัน')
    await w.get('[data-testid="task-ai-draft-use"]').trigger('click')
    await flushPromises()
    expect(story(w)).toBe('ของฉัน')
    const yes = document.querySelector<HTMLElement>('[data-testid="task-ai-draft-replace-yes"]')!
    yes.click()
    await flushPromises()
    expect(story(w)).toBe('ให้ระบบเตือน cross-allergy')
    await w.get('[data-testid="task-ai-draft-undo"]').trigger('click')
    expect(story(w)).toBe('ของฉัน')
    w.unmount()
  })

  it('a draft that arrives after the page opened waits for a click', async () => {
    help = { state: 'failed', reason: 'failed', runsLeft: 2, mine: true, draft: null }
    saved = null
    serve()
    const { w } = await mountPage(blank())
    help = ready()
    await w.get('[data-testid="task-ai-draft-redraft"]').trigger('click')
    await flushPromises()
    expect(calls).toEqual(['GET', 'POST'])
    expect(story(w) ?? '').toBe('')
    expect(w.find('[data-testid="task-ai-draft-use"]').exists()).toBe(true)
    w.unmount()
  })

  it('for an approval, the findings wait for a click and no decision is made', async () => {
    help = ready({ draft: { text: 'พบ: ข้อ 2 ยังไม่มีเกณฑ์', data: null, confidence: 'medium', missing: [], byRunner: false, at: 'x' } })
    saved = null
    serve()
    const { w, api, errors } = await mountPage(blank({ type: 'approval', view: 'approval', templateTaskKey: 'approve' } as never))
    expect(errors).toEqual([])
    const page = w.vm as unknown as Page
    expect(page.text).toBe('')
    await w.get('[data-testid="task-ai-draft-use"]').trigger('click')
    expect(page.text).toBe('พบ: ข้อ 2 ยังไม่มีเกณฑ์')
    expect(api.mock.calls.some(([url]) => /approve|reject|submit/.test(url))).toBe(false)
    w.unmount()
  })

  it('a finished task asks for no draft', async () => {
    help = ready()
    saved = null
    serve()
    const { w } = await mountPage(blank({ state: 'accepted' } as never))
    expect(calls).toEqual([])
    expect(w.find('[data-testid="task-ai-draft"]').exists()).toBe(false)
    w.unmount()
  })
})

describe('the approval of a design has the deep review instead of a draft', () => {
  const SA = { ...ME, name: 'SA' }
  const review = (o: Record<string, unknown> = {}) => ({ state: 'ready', reason: null, review: null, gaps: [], questions: [], openCount: 2, stale: false, designN: 1, updatedAt: 'x', canAnswer: true, runsLeft: 9, answersLeft: 300, checks: true, runner: { state: 'none', reason: null, note: '', byName: null, at: null, designN: null, summary: null, progress: null, waitReasons: [], blocked: null, runsLeft: 10 }, ...o })
  const approval = (o: Record<string, unknown> = {}) => clarifyTask({ type: 'approval', view: 'approval', role: 'SA', templateTaskKey: 'approve-design', inputs: [], workspace: 'design', ...o } as never)
  const open = async (task: TaskWithContext, body: unknown, me = SA) => {
    const calls: string[] = []
    answer = (url, opts) => {
      if (!/ai-draft|design-review/.test(url)) return undefined
      calls.push(`${opts?.method ?? 'GET'} ${url.replace('/tasks/t-clarify/', '')}`)
      return body
    }
    return { ...(await mountPage(task, me, ['SA'])), calls }
  }

  it('one AI card, the open questions said beside the decision, and the decision still possible', async () => {
    const { w, errors, calls } = await open(approval(), review())
    expect(errors).toEqual([])
    expect(calls).toEqual(['GET design-review'])
    expect(w.find('[data-testid="design-review"]').exists()).toBe(true)
    expect(w.find('[data-testid="task-ai-draft"]').exists()).toBe(false)
    expect(w.get('[data-testid="design-open-questions"]').text()).toContain('beforeApprove.open')
    expect(w.find('.task-card-actions').exists()).toBe(true)
    w.unmount()
  })

  it('nothing open: no warning; out of date: said', async () => {
    const clear = await open(approval(), review({ openCount: 0 }))
    expect(clear.w.find('[data-testid="design-open-questions"]').exists()).toBe(false)
    clear.w.unmount()
    const old = await open(approval(), review({ openCount: 0, stale: true }))
    expect(old.w.get('[data-testid="design-open-questions"]').text()).toContain('beforeApprove.stale')
    old.w.unmount()
    const base = review({ openCount: 0 })
    const live = await open(approval(), { ...base, runner: { ...base.runner, state: 'running' } })
    expect(live.w.get('[data-testid="design-open-questions"]').text()).toContain('beforeApprove.runner')
    live.w.unmount()
  })

  it('a decided one still shows its review; another approval keeps the draft', async () => {
    const done = await open(approval({ state: 'accepted' }), review({ canAnswer: false }))
    expect(done.w.find('[data-testid="design-review"]').exists()).toBe(true)
    done.w.unmount()
    const other = await open(approval({ templateTaskKey: 'approve', workspace: undefined }), null)
    expect(other.calls).toEqual(['GET ai-draft'])
    other.w.unmount()
  })
})
