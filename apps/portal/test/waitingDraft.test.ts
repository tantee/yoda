// @vitest-environment happy-dom
import type { WaitingDraft } from '@yoda/shared'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as vue from 'vue'
import { createVuetify } from 'vuetify'
import * as components from 'vuetify/components'
import * as directives from 'vuetify/directives'
import ApplyDialog from '../app/components/agent/ApplyDialog.vue'
import DocumentDialog from '../app/components/workspace/DocumentDialog.vue'
import WorkspaceBehind from '../app/components/workspace/Behind.vue'
import TaskWaitingDraft from '../app/components/task/WaitingDraft.vue'
import { waitingDraftOf, waitingIds } from '../app/utils/waitingDraft'
import { useI18n } from './support/imports'

/** 1.117.15: a hand-off from a workspace or a runner's result names what it would delete, and goes on only when told. */

globalThis.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
} as never

const waiting: WaitingDraft = { taskId: 't1', files: [{ id: 'f1', fileName: 'minutes.txt' }], proposalId: 'p1' }
const refusal = (w: WaitingDraft) => Object.assign(new Error('409'), { data: { error: 'invalid_state', reason: 'draft_changed', waiting: w } })
const AppDialog = vue.defineComponent({ setup: (_p, { slots }) => () => vue.h('div', [slots.default?.(), slots.start?.(), slots.actions?.()]) })

function mountIt(component: unknown, props: Record<string, unknown>) {
  for (const k of ['ref', 'computed', 'watch', 'reactive'] as const) vi.stubGlobal(k, vue[k])
  vi.stubGlobal('useI18n', useI18n)
  vi.stubGlobal('errorKey', () => 'errors.generic')
  return mount(component as never, { props: props as never, global: { plugins: [createVuetify({ components, directives })], components: { AppDialog, TaskWaitingDraft, WorkspaceBehind } as never, stubs: { RouterLink: true } } })
}

afterEach(() => vi.unstubAllGlobals())

describe('what still waits in the person\u2019s task draft', () => {
  it('is read from that refusal only', () => {
    expect(waitingDraftOf(refusal(waiting))).toEqual(waiting)
    expect(waitingDraftOf({ data: { reason: 'draft_changed' } })).toBeNull()
    expect(waitingDraftOf(new Error('network'))).toBeNull()
  })

  it('the workspace document lists it and hands off again with exactly those ids', async () => {
    const base = { modelValue: true, doc: { n: 2, markdown: '', parts: [], checks: [], aiIntro: false }, loading: false, canHandOff: true, agreed: true, busy: false, error: '' }
    const w = mountIt(DocumentDialog, base)
    expect(w.find('[data-testid="waiting-draft"]').exists()).toBe(false)
    await w.setProps({ waiting } as never)
    expect(w.get('[data-testid="waiting-draft"]').text()).toContain('minutes.txt')
    expect(w.get('[data-testid="waiting-draft"]').text()).toContain('outside.waiting.proposal')
    await w.get('[data-testid="waiting-draft-drop"]').trigger('click')
    expect(w.emitted('handoff')).toEqual([[['f1', 'p1'], undefined]])
  })

  it('text typed on the task page is named and sent back too', () => {
    const typed = { ...waiting, typedId: 'typed:1' }
    expect(waitingIds(typed)).toEqual(['f1', 'p1', 'typed:1'])
    expect(mountIt(TaskWaitingDraft, { waiting: typed }).text()).toContain('outside.waiting.typed')
  })

  it('applying a runner\u2019s result asks for each task in turn and keeps what was agreed', async () => {
    const second: WaitingDraft = { taskId: 't2', files: [{ id: 'f2', fileName: 'b.txt' }], proposalId: null }
    const actions = [{ kind: 'follow_up', title: 'Next', description: '' }]
    const answers = [refusal(waiting), refusal(second)]
    const bodies: { dropDraft?: string[] }[] = []
    vi.stubGlobal('useApi', () => async (url: string, opts?: { method?: string; body?: { dropDraft?: string[] } }) => {
      if (!opts?.method) return { apply: { state: 'draft', actions, missing: [], confidence: 'high', source: 'ai', hold: null }, step: null, stale: false, tasks: [], discussions: [], sendBackTo: [], files: [], canSendBack: false, canDraft: true, canCancel: true }
      bodies.push(opts.body!)
      const e = answers.shift()
      if (e) throw e
      return undefined
    })
    const w = mountIt(ApplyDialog, { modelValue: true, task: { id: 'a1' } })
    await flushPromises()
    await w.get('[data-testid="agent-apply-submit"]').trigger('click')
    await flushPromises()
    expect(w.emitted('applied')).toBeUndefined()
    for (const name of ['minutes.txt', 'b.txt']) {
      expect(w.get('[data-testid="waiting-draft"]').text()).toContain(name)
      await w.get('[data-testid="waiting-draft-drop"]').trigger('click')
      await flushPromises()
    }
    expect(bodies.map((b) => b.dropDraft)).toEqual([undefined, ['f1', 'p1'], ['f1', 'p1', 'f2']])
    expect(w.emitted('applied')).toHaveLength(1)
  })
})

/** 1.125.1: a document older than its workspace says so, offers one button, and asks before it is handed in. */
describe('an out-of-date workspace document', () => {
  const behind = {
    n: 2,
    state: 's1',
    canUpdate: true,
    total: 2,
    changes: [
      { id: 'S-1', kind: 'screen', change: 'changed', title: 'Appointments', picture: true, content: false, part: 'requirements' },
      { id: 'US-2', kind: 'story', change: 'added', title: 'Cancel', picture: false, content: true, part: 'requirements' },
    ],
  }
  const props = (b: Record<string, unknown> = {}) => ({ modelValue: true, doc: { n: 2, markdown: '', parts: [], checks: [], aiIntro: false, behind: { ...behind, ...b } }, loading: false, canHandOff: true, agreed: true, busy: false, error: '' })

  it('names what changed and the button brings in exactly what was shown', async () => {
    const w = mountIt(DocumentDialog, props())
    const items = w.get('[data-testid="ws-behind"]').findAll('li').map((l) => l.text())
    expect(items[0]).toContain('S-1')
    expect(items[0]).toContain('workspace.behind.picture')
    expect(items[0]).not.toContain('workspace.behind.changed')
    expect(items[1]).toContain('workspace.behind.added')
    await w.get('[data-testid="ws-behind-update"]').trigger('click')
    expect(w.emitted('update')).toEqual([['s1']])
    expect(w.emitted('handoff')).toBeUndefined()
  })

  it('handing it in asks first, then sends the state the person saw; newer changes ask again', async () => {
    const w = mountIt(DocumentDialog, props())
    await w.get('[data-testid="ws-handoff"]').trigger('click')
    expect(w.emitted('handoff')).toBeUndefined()
    expect(w.get('[data-testid="ws-behind"]').text()).toContain('workspace.behind.sending')
    await w.get('[data-testid="ws-behind-send"]').trigger('click')
    expect(w.emitted('handoff')).toEqual([[undefined, 's1']])
    await w.setProps(props({ state: 's2' }) as never)
    await w.get('[data-testid="ws-handoff"]').trigger('click')
    expect(w.emitted('handoff')).toHaveLength(1)
  })

  it('who may not update it reads whom to ask; the design says the requirements are agreed too', async () => {
    const w = mountIt(DocumentDialog, props({ canUpdate: false }))
    expect(w.find('[data-testid="ws-behind-update"]').exists()).toBe(false)
    expect(w.text()).toContain('workspace.behind.askOwner')
    expect(mountIt(DocumentDialog, { ...props(), kind: 'design' }).text()).toContain('workspace.behind.hintBoth')
  })

  it('an up to date document is handed in at once', async () => {
    const w = mountIt(DocumentDialog, { ...props(), doc: { ...props().doc, behind: null } })
    expect(w.find('[data-testid="ws-behind"]').exists()).toBe(false)
    await w.get('[data-testid="ws-handoff"]').trigger('click')
    expect(w.emitted('handoff')).toEqual([[undefined, undefined]])
  })
})
