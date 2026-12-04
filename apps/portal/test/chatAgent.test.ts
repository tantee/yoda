import { describe, expect, it } from 'vitest'
import type { ChatProgress, LiveEvent, Message } from '@yoda/shared'
import { activeProgress, chatAgentIssue, elapsedSeconds, hasTrace, planIcon, progressFor, stepIcon, stopOnLeave } from '../app/utils/chatAgent'

const CID = '00000000-0000-4000-8000-0000000000c1'
const TRIGGER = '00000000-0000-4000-8000-0000000000a1'
const progress = (over: Partial<ChatProgress> = {}): ChatProgress => ({
  conversationId: CID,
  triggerId: TRIGGER,
  phase: 'working',
  plan: [],
  steps: [{ kind: 'code', label: 'อ่านไฟล์ a.ts', status: 'running' }],
  reasoning: null,
  text: '',
  startedAt: '2026-12-04T00:00:00.000Z',
  ...over,
})
const event = (payload: unknown): LiveEvent => ({ type: 'chat.progress', projectId: null, workItemId: null, taskId: null, conversationId: null, personId: CID, payload: payload as Record<string, unknown> })
const msg = (id: string, seq: number, authorKind: Message['authorKind'], trace: Message['trace'] = null): Message =>
  ({ id, conversationId: CID, seq, authorKind, authorId: null, authorName: null, text: '', attachments: [], actions: [], source: 'web', trace, createdAt: '' }) as Message

describe('chat agent progress (1.41.0)', () => {
  it('takes progress for the open conversation only', () => {
    expect(progressFor(event(progress()), CID)?.steps).toHaveLength(1)
    expect(progressFor(event(progress()), '00000000-0000-4000-8000-0000000000c2')).toBeNull()
    expect(progressFor(event({ junk: true }), CID)).toBeNull()
    expect(progressFor({ ...event(progress()), type: 'message.created' }, CID)).toBeNull()
  })

  it('hides the live panel once done or once the reply arrived', () => {
    const trigger = msg(TRIGGER, 5, 'person')
    expect(activeProgress(progress(), [trigger])).not.toBeNull()
    expect(activeProgress(progress({ phase: 'done' }), [trigger])).toBeNull()
    expect(activeProgress(progress(), [trigger, msg('00000000-0000-4000-8000-0000000000b1', 6, 'ai')])).toBeNull()
    expect(activeProgress(null, [])).toBeNull()
  })

  it('a trace shows when it has a plan, steps or reasoning', () => {
    const stats = { steps: 1, toolCalls: 0, inputTokens: 1, outputTokens: 1, ms: 1, stop: 'answered' as const, reasoning: 'off' as const }
    expect(hasTrace(msg('x', 1, 'ai'))).toBe(false)
    expect(hasTrace(msg('x', 1, 'ai', { plan: [], steps: [], reasoning: null, stats }))).toBe(false)
    expect(hasTrace(msg('x', 1, 'ai', { plan: [{ text: 'a', status: 'done' }], steps: [], reasoning: null, stats }))).toBe(true)
  })

  it('icons and the clock', () => {
    expect(stepIcon('code')).toBe('mdi-code-tags')
    expect(stepIcon('nope')).toBe('mdi-wrench-outline')
    expect(planIcon('done')).toBe('mdi-check-circle')
    expect(elapsedSeconds('2026-12-04T00:00:00.000Z', Date.parse('2026-12-04T00:00:42.400Z'))).toBe(42)
  })

  it('validates limits: department needs every value; a project stays within the department', () => {
    expect(chatAgentIssue({ steps: '30', seconds: '240' }, null, true)).toBeNull()
    expect(chatAgentIssue({ steps: '', seconds: '240' }, null, true)?.key).toBe('chatAgent.settings.invalid.steps')
    expect(chatAgentIssue({ steps: '0', seconds: '240' }, null, true)?.key).toBe('chatAgent.settings.invalid.steps')
    const dept = { maxSteps: 20, maxSeconds: 120, maxTokens: 100_000, reasoning: 'medium' as const }
    expect(chatAgentIssue({ steps: '', seconds: '' }, dept, false)).toBeNull()
    expect(chatAgentIssue({ steps: '25', seconds: '' }, dept, false)).toMatchObject({ key: 'chatAgent.settings.invalid.steps', params: { max: 20 } })
    expect(chatAgentIssue({ steps: '10', seconds: '200' }, dept, false)?.key).toBe('chatAgent.settings.invalid.seconds')
    // Time stays within 7 minutes (the job limit); tokens within the department's.
    expect(chatAgentIssue({ steps: '30', seconds: '600' }, null, true)).toMatchObject({ key: 'chatAgent.settings.invalid.seconds', params: { max: 420 } })
    expect(chatAgentIssue({ steps: '30', seconds: '240', tokens: '200000' }, null, true)).toBeNull()
    expect(chatAgentIssue({ steps: '30', seconds: '240', tokens: '' }, null, true)?.key).toBe('chatAgent.settings.invalid.tokens')
    expect(chatAgentIssue({ steps: '30', seconds: '240', tokens: '1000' }, null, true)?.key).toBe('chatAgent.settings.invalid.tokens')
    expect(chatAgentIssue({ steps: '', seconds: '', tokens: '150000' }, dept, false)).toMatchObject({ key: 'chatAgent.settings.invalid.tokens', params: { max: 100_000 } })
  })

  it('leaving a conversation stops the turn the secretary works on there, only that one', () => {
    expect(stopOnLeave(progress(), CID)).toBe(CID)
    expect(stopOnLeave(progress(), '00000000-0000-4000-8000-0000000000c2')).toBeNull()
    expect(stopOnLeave(progress({ phase: 'done' }), CID)).toBeNull()
    expect(stopOnLeave(null, CID)).toBeNull()
    expect(stopOnLeave(progress(), null)).toBeNull()
  })
})
