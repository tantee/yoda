import { describe, expect, it } from 'vitest'
import type { LiveEvent, WorkspacePresence, WorkspaceTeamPart } from '@yoda/shared'
import { HAND_IDLE_MS, handIdle, initials, liveAction, mentionable, mentionsIn, othersOn, presentNow, teamColour } from '../app/utils/workspaceTeam'

/** 1.98.0: teammates in a workspace (the page's pure parts). */
const ME = '00000000-0000-4000-8000-0000000000e1'
const NOK = '00000000-0000-4000-8000-0000000000e2'
const PAT = '00000000-0000-4000-8000-0000000000e3'
const PM = '00000000-0000-4000-8000-0000000000e4'
const NOW = Date.parse('2026-12-18T10:00:00Z')
const at = (secondsAgo: number) => new Date(NOW - secondsAgo * 1000).toISOString()
const here = (personId: string, name: string, secondsAgo: number, elementId: string | null = null): WorkspacePresence => ({ personId, name, tab: 'map', elementId, editing: false, at: at(secondsAgo) })

const part: WorkspaceTeamPart = {
  access: 'owner',
  canAgree: true,
  team: {
    owner: { personId: ME, name: 'วิภา ทองดี' },
    members: [{ personId: NOK, name: 'นก สายชล', role: 'editor', note: null, addedByName: 'วิภา ทองดี', addedAt: at(60), keptUntil: null }],
    byRole: [{ personId: PM, name: 'สมชาย ผู้จัดการ' }, { personId: NOK, name: 'นก สายชล' }],
    canManage: true,
    max: 8,
  },
  present: [],
  screenLocks: [],
  editedSinceAgreed: { names: [], ai: false },
  turn: null,
}

describe('workspace teammates (1.98.0)', () => {
  it('a person keeps one colour; initials take the first letter of two words', () => {
    expect(teamColour(NOK)).toBe(teamColour(NOK))
    expect(teamColour(null)).toBe('#607d8b')
    expect(initials('ภัทรา ใจดี')).toBe('ภใ')
    expect(initials('dev')).toBe('D')
    expect(initials('')).toBe('?')
  })

  it('who is here: seen within 30 seconds, the viewer first; others on an element, not the viewer', () => {
    const list = [here(PAT, 'ภัทรา', 5, 'US-3'), here(ME, 'วิภา', 1, 'US-3'), here(NOK, 'นก', 40, 'US-3'), here(PM, 'สมชาย', 2, 'S-1')]
    expect(presentNow(list, ME, NOW).map((p) => p.personId)).toEqual([ME, PAT, PM])
    const on = othersOn(list, ME, NOW)
    expect(on.get('US-3')?.map((p) => p.personId)).toEqual([PAT])
    expect(on.get('S-1')?.map((p) => p.personId)).toEqual([PM])
  })

  it('live events: presence and turns by their payload; stored workspace events of the same item read again', () => {
    const ws = { id: 'w1', workItemId: 'i1' }
    const e = (type: string, payload: Record<string, unknown> | null, workItemId: string | null = null) => ({ type, payload, workItemId }) as unknown as LiveEvent
    expect(liveAction(e('workspace.presence', { workspaceId: 'w1' }), ws)).toBe('presence')
    expect(liveAction(e('workspace.presence', { workspaceId: 'w2' }), ws)).toBeNull()
    expect(liveAction(e('workspace.turn', { workspaceId: 'w1' }), ws)).toBe('turn')
    expect(liveAction(e('workspace.screen_lock', { workspaceId: 'w1' }), ws)).toBe('read')
    expect(liveAction(e('workspace.version_saved', null, 'i1'), ws)).toBe('read')
    expect(liveAction(e('workspace.version_saved', null, 'i2'), ws)).toBeNull()
    expect(liveAction(e('task.assigned', null, 'i1'), ws)).toBeNull()
  })

  it('@mentions: the owner, teammates and role editors once each, never the writer; only names picked and still in the text', () => {
    expect(mentionable(part, NOK).map((p) => p.personId)).toEqual([ME, PM])
    expect(mentionable(part, ME).map((p) => p.personId)).toEqual([NOK, PM])
    expect(mentionable(null, ME)).toEqual([])
    const picked = [{ personId: NOK, name: 'นก สายชล' }, { personId: PM, name: 'สมชาย ผู้จัดการ' }]
    expect(mentionsIn('@นก สายชล ช่วยดู US-3 หน่อย', picked)).toEqual([NOK])
    expect(mentionsIn('ไม่ได้เรียกใคร @สมชาย', picked)).toEqual([])
  })
})

describe('handIdle (review of #193, L2)', () => {
  it('lets the lock go only after the idle limit without input', () => {
    expect(handIdle(1_000, 1_000 + HAND_IDLE_MS - 1)).toBe(false)
    expect(handIdle(1_000, 1_000 + HAND_IDLE_MS)).toBe(true)
  })
})
