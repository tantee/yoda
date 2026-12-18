import { describe, expect, it } from 'vitest'
import {
  WORKSPACE_MENTIONS_MAX,
  WORKSPACE_TEAM_MAX,
  WorkspaceMemberAction,
  WorkspaceMemberInput,
  WorkspaceMessageInput,
  WorkspacePresenceInput,
  WorkspaceScreenLockInput,
  WorkspaceTeamPart,
  defaultChannels,
  NotificationKind,
} from '../src/index.js'

/** 1.98.0: teammates in a workspace (docs/design/workspace-teammates.md phase 1). */
const ID = '00000000-0000-4000-8000-000000000001'

describe('workspace teammates (1.98.0)', () => {
  it('a team of at most 8 co-editors; a note of at most 300 characters', () => {
    expect(WORKSPACE_TEAM_MAX).toBe(8)
    expect(WorkspaceMemberInput.parse({ personId: ID, note: '  ช่วยหน้าจอ  ' })).toEqual({ personId: ID, note: 'ช่วยหน้าจอ' })
    expect(WorkspaceMemberInput.safeParse({ personId: 'nope' }).success).toBe(false)
    expect(WorkspaceMemberInput.safeParse({ personId: ID, note: 'x'.repeat(301) }).success).toBe(false)
    expect(WorkspaceMemberAction.safeParse({ action: 'keep' }).success).toBe(true)
    expect(WorkspaceMemberAction.safeParse({ action: 'owner' }).success).toBe(false)
  })

  it('presence: a known tab and an element id only (no free text reaches the others)', () => {
    expect(WorkspacePresenceInput.parse({})).toEqual({ tab: null, elementId: null, editing: false })
    expect(WorkspacePresenceInput.parse({ tab: 'map', elementId: 'US-12', editing: true })).toMatchObject({ elementId: 'US-12' })
    expect(WorkspacePresenceInput.safeParse({ tab: 'secrets' }).success).toBe(false)
    expect(WorkspacePresenceInput.safeParse({ elementId: '<img src=x>' }).success).toBe(false)
    expect(WorkspacePresenceInput.safeParse({ elementId: 'US-123456' }).success).toBe(false)
    expect(WorkspaceScreenLockInput.parse({})).toEqual({ takeOver: false })
  })

  it('a message mentions at most 8 people, by id; none by default', () => {
    expect(WORKSPACE_MENTIONS_MAX).toBe(8)
    expect(WorkspaceMessageInput.parse({ text: 'hi' }).mentions).toEqual([])
    expect(WorkspaceMessageInput.safeParse({ text: 'hi', mentions: ['Somchai'] }).success).toBe(false)
    expect(WorkspaceMessageInput.safeParse({ text: 'hi', mentions: Array.from({ length: 9 }, () => ID) }).success).toBe(false)
  })

  it('the team part fills its quiet defaults', () => {
    const p = WorkspaceTeamPart.parse({ access: 'teammate', canAgree: false, team: { owner: null, members: [], byRole: [], canManage: false, max: 8 } })
    expect(p).toMatchObject({ present: [], screenLocks: [], editedSinceAgreed: { names: [], ai: false }, turn: null })
  })

  it('being added reaches staff outside Yoda too (D11)', () => {
    expect(NotificationKind.options).toContain('workspace_team')
    expect(defaultChannels('workspace_team', true)).toEqual(expect.arrayContaining(['email']))
  })
})
