import { describe, expect, it } from 'vitest'
import type { ActionCard, IntakeSummary, IntakeView, Message } from '@yoda/shared'
import { applySent, chatFailureOf, groupMessages, isNearBottom, isOwnKind, orderConversations, isSecretaryTyping, liveQuestionId, mergeLatest, mergeMessages, questionLive, scrollPlan, retryTextFor, summaryState, systemMarkerKey, threadIcon, workItemCardLink } from '../app/utils/chat'

let n = 0
function msg(over: Partial<Message> & { createdAt: string }): Message {
  n++
  return {
    id: crypto.randomUUID(),
    conversationId: '00000000-0000-4000-8000-000000000001',
    seq: n,
    authorKind: 'person',
    authorId: null,
    authorName: null,
    text: 'x',
    attachments: [],
    actions: [],
    ...over,
  }
}

describe('groupMessages', () => {
  it('splits messages across midnight Bangkok into two days, keeping order', () => {
    // 16:59Z = 23:59 in Bangkok (UTC+7); 17:01Z = 00:01 next day
    const a = msg({ createdAt: '2026-11-24T16:59:00Z' })
    const b = msg({ createdAt: '2026-11-24T17:01:00Z' })
    const c = msg({ createdAt: '2026-11-24T18:00:00Z' })
    const groups = groupMessages([a, b, c])
    expect(groups.map(g => g.day)).toEqual(['2026-11-24', '2026-11-25'])
    expect(groups[0]!.items).toEqual([a])
    expect(groups[1]!.items).toEqual([b, c])
  })
  it('returns [] for no messages', () => {
    expect(groupMessages([])).toEqual([])
  })
})

describe('mergeMessages', () => {
  it('dedupes by id and sorts by seq', () => {
    const a = msg({ createdAt: '2026-11-24T10:00:00Z' })
    const b = msg({ createdAt: '2026-11-24T10:01:00Z' })
    expect(mergeMessages([b], [a, b]).map(m => m.id)).toEqual([a.id, b.id])
  })
})

describe('isSecretaryTyping', () => {
  const now = Date.parse('2026-11-24T10:00:30Z')
  const person = msg({ createdAt: '2026-11-24T10:00:00Z' })
  it('is on for a fresh person message in a personal thread', () => {
    expect(isSecretaryTyping('personal', [person], now)).toBe(true)
    expect(isSecretaryTyping('intake', [person], now)).toBe(true)
  })
  it('in project and work_item threads only after a message that mentions @ai / @ผู้ช่วย', () => {
    expect(isSecretaryTyping('project', [person], now)).toBe(false)
    expect(isSecretaryTyping('work_item', [person], now)).toBe(false)
    const asked = msg({ text: '@AI ช่วยสรุป', createdAt: '2026-11-24T10:00:00Z' })
    expect(isSecretaryTyping('project', [asked], now)).toBe(true)
    expect(isSecretaryTyping('work_item', [msg({ text: '@ผู้ช่วย สรุป', createdAt: '2026-11-24T10:00:00Z' })], now)).toBe(true)
  })
  it('stops when a later system or ai message arrives', () => {
    const sys = msg({ authorKind: 'system', createdAt: '2026-11-24T10:00:05Z' })
    const ai = msg({ authorKind: 'ai', createdAt: '2026-11-24T10:00:05Z' })
    expect(isSecretaryTyping('personal', [person, sys], now)).toBe(false)
    expect(isSecretaryTyping('personal', [person, ai], now)).toBe(false)
  })
  it('stops after 60 seconds', () => {
    expect(isSecretaryTyping('personal', [person], now + 31_000)).toBe(false)
  })
  it('is off when there are no person messages', () => {
    expect(isSecretaryTyping('personal', [], now)).toBe(false)
  })
})

describe('applySent', () => {
  const A = '00000000-0000-4000-8000-00000000000a'
  const B = '00000000-0000-4000-8000-00000000000b'
  it('merges a message into its own open conversation', () => {
    const m = msg({ conversationId: A, createdAt: '2026-11-24T10:00:00Z' })
    expect(applySent(A, [], m)).toEqual([m])
  })
  it('drops a message sent from a conversation that is no longer open', () => {
    const m = msg({ conversationId: A, createdAt: '2026-11-24T10:00:00Z' })
    const existing = msg({ conversationId: B, createdAt: '2026-11-24T10:00:00Z' })
    expect(applySent(B, [existing], m)).toEqual([existing])
    expect(applySent(null, [], m)).toEqual([])
  })
})

describe('mergeLatest', () => {
  const page = (n: number) => Array.from({ length: n }, () => msg({ createdAt: '2026-11-24T10:00:00Z' }))
  it('sets hasMore from a full page when the list was empty', () => {
    expect(mergeLatest([], false, page(50), 50).hasMore).toBe(true)
    expect(mergeLatest([], false, page(3), 50).hasMore).toBe(false)
  })
  it('keeps hasMore once the list is populated', () => {
    const existing = page(50)
    expect(mergeLatest(existing, true, page(2), 50).hasMore).toBe(true)
    expect(mergeLatest(existing, false, page(50), 50).hasMore).toBe(false)
  })
  it('drops messages taken back meanwhile, keeping older ones and one sent while the page was loading (1.117.7)', () => {
    const [old, a, undone, reply, sentNow] = page(5)
    const known = new Set([old, a, undone, reply].map((m) => m!.id))
    expect(mergeLatest([old!, a!, undone!, reply!, sentNow!], true, [a!], 1, known).messages.map((m) => m.id)).toEqual([old!.id, a!.id, sentNow!.id])
    expect(mergeLatest([undone!, reply!], false, [], 50, known).messages).toEqual([])
  })
})

describe('systemMarkerKey', () => {
  const at = '2026-11-24T10:00:00Z'
  it('maps a known marker in a system message to its i18n key', () => {
    expect(systemMarkerKey(msg({ authorKind: 'system', text: '[[secretary.not_ready]]', createdAt: at }))).toBe(
      'chat.marker.secretaryNotReady',
    )
  })
  it('maps the request-done marker', () => {
    expect(systemMarkerKey(msg({ authorKind: 'system', text: '[[request.done]]', createdAt: at }))).toBe('chat.marker.requestDone')
  })
  it('maps secretary failure markers by reason; an unknown reason falls back to the generic failure', () => {
    const key = (text: string) => systemMarkerKey(msg({ authorKind: 'system', text, createdAt: at }))
    expect(key('[[secretary.failed:budget_exceeded]]')).toBe('chat.marker.secretaryFailed.budget_exceeded')
    expect(key('[[secretary.failed:no_ai]]')).toBe('chat.marker.secretaryFailed.no_ai')
    expect(key('[[secretary.failed:ai_unavailable]]')).toBe('chat.marker.secretaryFailed.ai_unavailable')
    expect(key('[[secretary.failed:ai_failed]]')).toBe('chat.marker.secretaryFailed.ai_failed')
    expect(key('[[secretary.failed:something_new]]')).toBe('chat.marker.secretaryFailed.ai_failed')
    expect(key('[[secretary.not_ready:x]]')).toBeNull()
    // 1.40: the category with the failure log's id; finer reasons.
    expect(key('[[secretary.failed:timeout:0f8fad5b-d9cb-469f-a165-70867728950e]]')).toBe('chat.marker.secretaryFailed.timeout')
    expect(key('[[secretary.failed:tool_error]]')).toBe('chat.marker.secretaryFailed.tool_error')
  })
  it('chatFailureOf and retryTextFor: the failure id, and the viewer\'s own message to send again', () => {
    const fail = msg({ authorKind: 'system', text: '[[secretary.failed:busy:0f8fad5b-d9cb-469f-a165-70867728950e]]', createdAt: at })
    expect(chatFailureOf(fail)).toEqual({ reason: 'busy', failureId: '0f8fad5b-d9cb-469f-a165-70867728950e' })
    expect(chatFailureOf(msg({ authorKind: 'person', text: '[[secretary.failed:busy]]', createdAt: at }))).toBeNull()
    const mineMsg = msg({ authorKind: 'person', authorId: 'me', text: 'อยากให้ลอง design mockup ใหม่', createdAt: at })
    const ai = msg({ authorKind: 'ai', text: 'ok', createdAt: at })
    expect(retryTextFor([mineMsg, ai, fail], fail.id, 'me')).toBe('อยากให้ลอง design mockup ใหม่')
    expect(retryTextFor([mineMsg, fail], fail.id, 'someone-else')).toBeNull()
  })
  it('ignores unknown markers, plain text and non-system authors', () => {
    expect(systemMarkerKey(msg({ authorKind: 'system', text: '[[nope]]', createdAt: at }))).toBeNull()
    expect(systemMarkerKey(msg({ authorKind: 'system', text: 'hello', createdAt: at }))).toBeNull()
    expect(systemMarkerKey(msg({ authorKind: 'person', text: '[[secretary.not_ready]]', createdAt: at }))).toBeNull()
    expect(systemMarkerKey(msg({ authorKind: 'ai', text: '[[secretary.not_ready]]', createdAt: at }))).toBeNull()
  })
})

describe('isNearBottom / scrollPlan', () => {
  it('is near the bottom within the threshold', () => {
    expect(isNearBottom({ scrollHeight: 1000, scrollTop: 600, clientHeight: 380 })).toBe(true)
    expect(isNearBottom({ scrollHeight: 1000, scrollTop: 400, clientHeight: 380 })).toBe(false)
  })
  it('jumps to the bottom on switching threads, for own messages and when already near the bottom', () => {
    expect(scrollPlan({ switched: true, prepended: false, appended: false, nearBottom: false, lastMine: false })).toBe('bottom')
    expect(scrollPlan({ switched: false, prepended: false, appended: true, nearBottom: false, lastMine: true })).toBe('bottom')
    expect(scrollPlan({ switched: false, prepended: false, appended: true, nearBottom: true, lastMine: false })).toBe('bottom')
  })
  it('holds the position when older messages are prepended', () => {
    expect(scrollPlan({ switched: false, prepended: true, appended: false, nearBottom: false, lastMine: false })).toBe('hold')
  })
  it('shows the new-messages pill when someone else posts while the reader scrolled up', () => {
    expect(scrollPlan({ switched: false, prepended: false, appended: true, nearBottom: false, lastMine: false })).toBe('pill')
  })
  it('does nothing otherwise (e.g. the typing line changed while scrolled up)', () => {
    expect(scrollPlan({ switched: false, prepended: false, appended: false, nearBottom: false, lastMine: false })).toBe('none')
    expect(scrollPlan({ switched: false, prepended: false, appended: false, nearBottom: true, lastMine: false })).toBe('bottom')
  })
})

describe('threadIcon', () => {
  it('uses the assistant icon for personal threads and a kind icon otherwise', () => {
    expect(threadIcon('personal')).toBe('mdi-robot-outline')
    expect(threadIcon('project')).toBe('mdi-folder-outline')
    expect(threadIcon('work_item')).toBe('mdi-clipboard-text-outline')
  })
})

describe('workItemCardLink', () => {
  it('opens the work item for staff and the request page for the requester', () => {
    expect(workItemCardLink('wi-1', true)).toBe('/work-items/wi-1')
    expect(workItemCardLink('wi-1', false)).toBe('/requests/wi-1')
  })
})

describe('intake cards', () => {
  const intakeId = '00000000-0000-4000-8000-0000000000aa'
  const view = (over: Partial<IntakeView> = {}): IntakeView => ({ id: intakeId, state: 'collecting', version: 0, type: 'bug', questionsAsked: 1, maxQuestions: 6, summary: null, workItemId: null, proposalId: null, ...over })
  const question: ActionCard = { type: 'intake_question', intakeId, field: 'since', choices: ['วันนี้', 'เมื่อวาน'] }
  const summary = { title: 't', type: 'bug', typeLabel: { th: 'แจ้งปัญหา', en: 'Bug' }, templateKey: 'bug-fix', projectId: null, projectName: null, description: '', fields: [], urgency: null, attachments: [], complete: true, confidence: 'high', missing: [] } as IntakeSummary
  const summaryCard: ActionCard = { type: 'intake_summary', intakeId, version: 2, summary }

  it('answer buttons are live only on the newest message, while the intake collects', () => {
    const asked = msg({ createdAt: '2026-12-01T03:00:00Z', authorKind: 'ai', actions: [question] })
    expect(liveQuestionId([asked])).toBe(asked.id)
    expect(liveQuestionId([asked, msg({ createdAt: '2026-12-01T03:01:00Z', text: 'วันนี้' })])).toBeNull()
    // The first of two requests was sent meanwhile (1.117.2): the question about the second still counts.
    expect(liveQuestionId([asked, msg({ createdAt: '2026-12-01T03:01:00Z', authorKind: 'system', text: '[[intake.sent]]' })])).toBe(asked.id)
    expect(questionLive(question, view(), true)).toBe(true)
    expect(questionLive(question, view(), false)).toBe(false)
    expect(questionLive(question, view({ state: 'summarised' }), true)).toBe(false)
    expect(questionLive(question, view({ id: '00000000-0000-4000-8000-0000000000bb' }), true)).toBe(false)
    expect(questionLive(question, null, true)).toBe(false)
  })

  it('a summary is live for its own version only, then sent or outdated', () => {
    expect(summaryState(summaryCard, view({ state: 'summarised', version: 2 }))).toBe('live')
    expect(summaryState(summaryCard, view({ state: 'confirmed', version: 2 }))).toBe('sent')
    // Edited since (version bumped), or a later summary: this one can no longer be confirmed.
    expect(summaryState(summaryCard, view({ state: 'collecting', version: 3 }))).toBe('outdated')
    expect(summaryState(summaryCard, view({ state: 'summarised', version: 4 }))).toBe('outdated')
    expect(summaryState(summaryCard, null)).toBe('outdated')
    expect(summaryState(question, view())).toBeNull()
  })

  it('the outcome markers are localized', () => {
    expect(systemMarkerKey({ authorKind: 'system', text: '[[intake.sent]]' })).toBe('chat.marker.intakeSent')
    expect(systemMarkerKey({ authorKind: 'system', text: '[[intake.accepted]]' })).toBe('chat.marker.intakeAccepted')
    expect(systemMarkerKey({ authorKind: 'system', text: '[[intake.created]]' })).toBe('chat.marker.intakeCreated')
  })
})

describe('several conversations', () => {
  it('isOwnKind is true for the person\'s own chats only', () => {
    expect(isOwnKind('personal')).toBe(true)
    expect(isOwnKind('intake')).toBe(true)
    expect(isOwnKind('project')).toBe(false)
    expect(isOwnKind('work_item')).toBe(false)
  })

  it('orders own conversations first, pinned first, then by latest activity', () => {
    const list = [
      { id: 'team', kind: 'project' as const, pinned: false, lastMessageAt: '2026-12-03T10:00:00Z' },
      { id: 'old', kind: 'personal' as const, pinned: false, lastMessageAt: '2026-12-01T10:00:00Z' },
      { id: 'new', kind: 'personal' as const, pinned: false, lastMessageAt: '2026-12-02T10:00:00Z' },
      { id: 'pin', kind: 'personal' as const, pinned: true, lastMessageAt: '2026-11-01T10:00:00Z' },
      { id: 'empty', kind: 'personal' as const, pinned: false, lastMessageAt: null },
    ]
    expect(orderConversations(list).map(c => c.id)).toEqual(['pin', 'new', 'old', 'empty', 'team'])
  })

  it('a project choice card on the last message is the live question', () => {
    const m = msg({ createdAt: '2026-12-03T10:00:00Z', authorKind: 'ai', actions: [{ type: 'choice', purpose: 'project', choices: ['HIS', 'LIS', 'ไม่ใช่ทั้งหมดนี้'] }] })
    expect(liveQuestionId([m])).toBe(m.id)
    expect(liveQuestionId([m, msg({ createdAt: '2026-12-03T10:01:00Z' })])).toBeNull()
  })
})
