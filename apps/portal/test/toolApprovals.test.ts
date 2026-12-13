// @vitest-environment happy-dom
import type { LiveEvent, ToolApprovalList, ToolApprovalView } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import ToolApprovals from '../app/components/runner/ToolApprovals.vue'
import { useI18n } from './support/imports'

/** 1.80.0: the agent's approvals on a task page: answer once / always / refuse, the decided ones, standing approvals. */

const TASK = '22222222-2222-4222-8222-222222222222'
const A1 = '33333333-3333-4333-8333-333333333333'

const approval = (o: Partial<ToolApprovalView> = {}): ToolApprovalView => ({
  id: A1,
  runId: '11111111-1111-4111-8111-111111111111',
  tool: 'Bash',
  command: 'awk 1 x',
  normalized: 'awk 1 x',
  cwd: '.',
  repoPath: 'his/his-service',
  purpose: 'Print the file',
  why: 'not on the list',
  status: 'pending',
  decidedBy: null,
  deciderName: null,
  aiRisk: 'medium',
  aiReason: 'Not sure what the script does.',
  note: null,
  scope: null,
  createdAt: '2026-12-13T01:00:00.000Z',
  decidedAt: null,
  waitUntil: '2026-12-13T01:30:00.000Z',
  alwaysAllowed: true,
  ...o,
})

function stub(list: () => ToolApprovalList) {
  const api = vi.fn(async (url: string) => (url.endsWith('/tool-approvals') ? list() : {}))
  vi.stubGlobal('useApi', () => api)
  vi.stubGlobal('useLiveEvents', (_fn: (e: LiveEvent) => void) => {})
  vi.stubGlobal('errorKey', () => 'errors.generic')
  for (const [k, v] of Object.entries({ ref, computed, watch, reactive, onMounted, onBeforeUnmount, useI18n })) vi.stubGlobal(k, v)
  return api
}

const mountIt = () => mount(ToolApprovals as never, { props: { taskId: TASK }, global: { plugins: [createVuetify({ components, directives })] }, attachTo: document.body })

afterEach(() => {
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('RunnerToolApprovals', () => {
  it('shows nothing for a task without approvals', async () => {
    stub(() => ({ approvals: [], canDecide: true, allowances: [], canRevoke: false }))
    const w = mountIt()
    await flushPromises()
    expect(w.find('[data-testid="tool-approvals"]').exists()).toBe(false)
  })

  it('a person who may decide approves once, for good, or refuses, with a note', async () => {
    const api = stub(() => ({ approvals: [approval()], canDecide: true, allowances: [], canRevoke: false }))
    const w = mountIt()
    await flushPromises()
    expect(w.text()).toContain('awk 1 x')
    expect(w.text()).toContain('Not sure what the script does.')
    await w.find('input').setValue('ok this once')
    await w.find('[data-testid="tool-approval-once"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`/tool-approvals/${A1}/decide`, { method: 'POST', body: { answer: 'once', note: 'ok this once' } })
    await w.find('[data-testid="tool-approval-deny"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith(`/tool-approvals/${A1}/decide`, { method: 'POST', body: { answer: 'deny', note: 'ok this once' } })
    expect(w.find('[data-testid="tool-approval-always"]').exists()).toBe(true)
  })

  it('hides "always" for hard risks and the buttons for someone who may not decide', async () => {
    stub(() => ({ approvals: [approval({ alwaysAllowed: false })], canDecide: true, allowances: [], canRevoke: false }))
    const w = mountIt()
    await flushPromises()
    expect(w.find('[data-testid="tool-approval-always"]').exists()).toBe(false)
    vi.unstubAllGlobals()
    document.body.innerHTML = ''
    stub(() => ({ approvals: [approval()], canDecide: false, allowances: [], canRevoke: false }))
    const w2 = mountIt()
    await flushPromises()
    expect(w2.find('[data-testid="tool-approval-once"]').exists()).toBe(false)
  })

  it('lists decided ones with who decided, and standing approvals a PM takes back', async () => {
    const api = stub(() => ({
      approvals: [approval({ status: 'approved', decidedBy: 'ai', aiRisk: 'low' }), approval({ id: '44444444-4444-4444-8444-444444444444', status: 'expired', decidedBy: 'timeout' })],
      canDecide: false,
      allowances: [{ id: '55555555-5555-4555-8555-555555555555', repoPath: 'his/his-service', tool: 'Bash', command: 'awk 1 x', createdByName: 'pm', createdAt: '2026-12-13T01:00:00.000Z' }],
      canRevoke: true,
    }))
    const w = mountIt()
    await flushPromises()
    expect(w.find('[data-testid="tool-approvals-decided"]').findAll('li')).toHaveLength(2)
    await w.find('[data-testid="tool-allowance-revoke"]').trigger('click')
    await flushPromises()
    expect(api).toHaveBeenCalledWith('/command-allowances/55555555-5555-4555-8555-555555555555/revoke', { method: 'POST' })
  })
})
