import { AgentApplyState, ApplyHold, ApplySkipReason } from '@yoda/shared'
import { describe, expect, it } from 'vitest'
import { actionsToSend, canOfferApply, type EditableAction } from '../app/utils/agentApply'
import en from '../i18n/locales/en.json'
import th from '../i18n/locales/th.json'

const LOCALES = { en, th } as Record<string, Record<string, unknown>>
const lookup = (o: unknown, key: string): unknown => key.split('.').reduce<unknown>((x, k) => (x && typeof x === 'object' ? (x as Record<string, unknown>)[k] : undefined), o)
const id = () => crypto.randomUUID()

describe('canOfferApply', () => {
  const base = { workItemId: id(), origin: 'person' as const, state: 'submitted' as const, result: { summary: 's', report: 'r', confidence: 'high' as const, evidence: [], patch: null, partial: null, decisions: [] }, apply: null }
  it('offers it on a submitted or kept result of a work item, not yet applied', () => {
    expect(canOfferApply(base)).toBe(true)
    expect(canOfferApply({ ...base, state: 'accepted' })).toBe(true)
    expect(canOfferApply({ ...base, apply: { state: 'draft', actions: 1, applyAt: null, appliedByName: null, appliedAt: null, auto: false, hold: null, error: null } })).toBe(true)
  })
  it('not on a workflow step\'s own task, a chat task, a running task, or an applied or scheduled one', () => {
    expect(canOfferApply({ ...base, origin: 'workflow' })).toBe(false)
    expect(canOfferApply({ ...base, workItemId: null })).toBe(false)
    expect(canOfferApply({ ...base, state: 'running' as never, result: null })).toBe(false)
    const s = { actions: 1, applyAt: null, appliedByName: null, appliedAt: null, auto: false, hold: null, error: null }
    expect(canOfferApply({ ...base, apply: { ...s, state: 'applied' } })).toBe(false)
    expect(canOfferApply({ ...base, apply: { ...s, state: 'scheduled' } })).toBe(false)
  })
})

describe('actionsToSend', () => {
  const task = (taskId = id()): EditableAction => ({ kind: 'task_result', taskId, text: '  result  ', attachmentIds: [], include: true })
  it('sends what is kept, trimmed, and drops empty parts', () => {
    const out = actionsToSend([task(), { kind: 'answer', discussionId: id(), text: ' ', include: true }, { kind: 'follow_up', title: 'x', description: '', include: false }])
    expect(out).toEqual([expect.objectContaining({ kind: 'task_result', text: 'result' })])
    expect(out[0]).not.toHaveProperty('include')
  })
  it('never sends results together with a send-back', () => {
    const out = actionsToSend([task(), { kind: 'send_back', toStep: 'ba', reason: 'need scope', include: true }])
    expect(out.map((a) => a.kind)).toEqual(['send_back'])
  })
})

describe('locales', () => {
  it('words every apply state, hold, skip reason and refusal in th and en', () => {
    for (const [name, l] of Object.entries(LOCALES)) {
      for (const h of ApplyHold.options.filter((x) => x !== 'not_auto')) expect(typeof lookup(l, `agentTasks.apply.hold.${h}`), `${name}: ${h}`).toBe('string')
      for (const s of ApplySkipReason.options) expect(typeof lookup(l, `agentTasks.apply.skip.${s}`), `${name}: ${s}`).toBe('string')
      for (const r of ['already_applied', 'apply_scheduled', 'no_draft', 'work_item_moved', 'not_assignee', 'approval_not_applicable', 'workflow_task']) {
        expect(typeof lookup(l, `agentTasks.reason.${r}`), `${name}: ${r}`).toBe('string')
      }
      expect(AgentApplyState.options).toContain('scheduled')
    }
  })
})
