// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils'
import { BUILTIN_REQUEST_TYPES } from '@yoda/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, defineComponent, h, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import TriageSettings from '../app/components/triage/TriageSettings.vue'
import WorkItemCreateDialog from '../app/components/WorkItemCreateDialog.vue'
import ChatActionCard from '../app/components/chat/ActionCard.vue'
import MessageList from '../app/components/chat/MessageList.vue'
import { errorKey } from '../app/utils/errors'
import { useDateFormat, useI18n, useMe } from './support/imports'

/** 1.116.4: a PM's new item is a request unless they switch on "start work now"; the settings show what skips triage. */
const PROJECT = '00000000-0000-4000-8000-0000000000aa'
const TEMPLATES = [{ key: 'new-feature', name: { th: 'ความสามารถใหม่', en: 'New feature' }, description: null, steps: [] }]

function setup(component: unknown, props: Record<string, unknown>) {
  const api = vi.fn(async (url: string, _opts?: { method?: string; body?: unknown }) => {
    if (url.endsWith('/workflow-templates')) return TEMPLATES
    if (url === '/people' || url.endsWith('/request-labels')) return []
    return { id: 'wi', requestId: 'r', number: 1, workItemId: null }
  })
  vi.stubGlobal('useApi', () => api)
  for (const [k, v] of Object.entries({ ref, computed, watch, reactive, onMounted, useI18n, errorKey, BUILTIN_REQUEST_TYPES })) vi.stubGlobal(k, v)
  const AppDialog = defineComponent({ setup: (_, { slots }) => () => h('div', [slots.default?.(), slots.actions?.()]) })
  const w = mount(component as never, { props: props as never, global: { plugins: [createVuetify({ components, directives })], stubs: { AppDialog, SkeletonList: true, TriageLabelChip: true } }, attachTo: document.body })
  return { w, api, posts: () => api.mock.calls.filter(([, o]) => o?.method === 'POST' || o?.method === 'PATCH').map(([url, o]) => [url, o!.body]) }
}
afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

async function create(startNow: boolean) {
  const s = setup(WorkItemCreateDialog, { modelValue: false, projectId: PROJECT, templates: TEMPLATES, members: [], mayStart: true })
  await s.w.setProps({ modelValue: true } as never)
  await flushPromises()
  await s.w.find('[data-testid="wi-title"] input').setValue('งาน')
  if (startNow) await s.w.find('[data-testid="wi-start-now"] input').setValue(true)
  await s.w.find('[data-testid="wi-submit"]').trigger('click')
  await flushPromises()
  return s.posts().map(([url]) => url)
}

describe('a PM creating from the project page', () => {
  it('files a request by default', async () => {
    expect(await create(false)).toEqual([`/projects/${PROJECT}/requests`])
  })
  it('starts the work only when they say so', async () => {
    expect(await create(true)).toEqual([`/projects/${PROJECT}/work-items`])
  })
})

describe('what may start without triage', () => {
  const at = (w: ReturnType<typeof setup>['w'], id: string) => w.find(`[data-testid="${id}"] input`)
  it('shows the defaults and saves one switch at a time', async () => {
    const { w, posts } = setup(TriageSettings, { projectId: PROJECT, triage: { enabled: true, alwaysReview: [], maxWaiting: null, autoAccept: false, incidentsAtOnce: true }, canManage: true })
    await flushPromises()
    expect((at(w, 'triage-auto-accept').element as HTMLInputElement).checked).toBe(false)
    expect((at(w, 'triage-incidents').element as HTMLInputElement).checked).toBe(true)
    await at(w, 'triage-auto-accept').setValue(true)
    await flushPromises()
    expect(posts()).toEqual([[`/projects/${PROJECT}`, { triage: { autoAccept: true } }]])
  })
  it('a member sees them but cannot change them', async () => {
    const { w } = setup(TriageSettings, { projectId: PROJECT, canManage: false })
    await flushPromises()
    expect(at(w, 'triage-auto-accept').attributes('disabled')).toBeDefined()
    expect(at(w, 'triage-incidents').attributes('disabled')).toBeDefined()
  })
})

describe('split requests in the chat', () => {
  it('shows the question above the buttons and keeps it actionable after the other request is sent', async () => {
    for (const [k, v] of Object.entries({ ref, computed, watch, nextTick, onMounted, onBeforeUnmount, useI18n, useMe })) vi.stubGlobal(k, v)
    vi.stubGlobal('useDateFormat', () => ({ ...useDateFormat(), time: String }))
    const summary = { title: 'AI ช่วยสร้าง template', typeLabel: { th: 'ความสามารถใหม่', en: 'Feature' }, fields: [], attachments: [], missing: [] }
    const question = { type: 'intake_question', intakeId: 'flow', field: 'urgency', question: 'เร่งแค่ไหนครับ', about: 'ย้ายและคุมเวอร์ชัน', choices: ['ปกติ', 'สูง'] }
    const date = '2026-12-23T10:00:00Z'
    const message = { id: 'reply', authorKind: 'ai', text: 'แยกเป็นสองเรื่องแล้ว', createdAt: date, attachments: [], actions: [
      { type: 'intake_summary', intakeId: 'ai', version: 2, summary }, question,
    ] }
    const flow = { id: 'flow', state: 'collecting' }
    const ai = { id: 'ai', state: 'summarised', version: 2 }
    const w = mount(MessageList, {
      props: { conversationId: 'chat', kind: 'personal', messages: [message], intakes: [flow, ai], proposals: {}, decidable: [], hasMore: false, typing: false } as never,
      global: {
        plugins: [createVuetify({ components, directives })],
        components: { ChatActionCard },
        stubs: {
          MarkdownView: true, ChatThinkingPanel: true, AttachmentList: true, StatusChip: true, PriorityMark: true,
          AgentChatTask: true, TimesheetLoggedCard: true, MeetingsProposalCard: true, MeetingsAnswerCard: true,
          MeetingsPersonalCard: true, InfraServerTargetsCard: true, InfraServerFactsCard: true, InfraServerPlanCard: true,
          InfraServerRunCard: true, XpDeliveredCard: true, XpAnswerCard: true, ErrorState: true, ProposalPreview: true,
          XpSendCardPreview: true, XpQuestionCardPreview: true, GuardNote: true, ProposalDecide: true,
        },
      },
    })
    expect(w.get('[data-testid="intake-title"]').text()).toBe(summary.title)
    expect(w.get('[data-testid="intake-question-about"]').text()).toContain(question.about)
    const q = w.get('[data-testid="intake-question"]')
    expect(q.text()).toBe(question.question)
    expect(q.element.nextElementSibling).toBe(w.get('[data-testid="intake-choices"]').element)
    await w.get('[data-testid="intake-confirm"]').trigger('click')
    expect(w.emitted('confirmIntake')).toEqual([['ai', 2]])
    const sent = { ...message, id: 'receipt', authorKind: 'system', text: '[[intake.sent]]', actions: [] }
    await w.setProps({ messages: [message, sent], intakes: [{ ...ai, state: 'confirmed' }, flow] } as never)
    expect(w.find('[data-testid="intake-confirm"]').exists()).toBe(false)
    await w.get('[data-testid="intake-choice"]').trigger('click')
    expect(w.emitted('answer')).toEqual([['ปกติ']])
    w.unmount()
  })
})
