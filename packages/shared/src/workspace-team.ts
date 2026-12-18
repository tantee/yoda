import { z } from 'zod'

/**
 * 1.98.0, teammates in a workspace (docs/design/workspace-teammates.md, phase 1): co-editors added by the task's
 * assignee (the owner), a PM of the project or an admin; project members only; presence; a soft lock per screen in the
 * hand editor.
 */

/** Teammates a workspace may have at once (D13), a previous owner kept for a while included. */
export const WORKSPACE_TEAM_MAX = 8
/** A previous owner stays a teammate this long after a reassignment unless the new owner keeps them (D12). */
export const WORKSPACE_KEPT_MS = 7 * 24 * 60 * 60_000
/** Someone counts as here while their page sent a heartbeat within this long. */
export const WORKSPACE_PRESENCE_MS = 30_000
/** The page's heartbeat (and its refresh of a screen lock). */
export const WORKSPACE_HEARTBEAT_MS = 15_000
/** A screen lock without a heartbeat for this long has ended. */
export const WORKSPACE_SCREEN_LOCK_MS = 120_000
/** The page looks again this often while the live stream is down. */
export const WORKSPACE_POLL_MS = 20_000

/**
 * How the viewer stands in the workspace: `owner` (the assignee of its live task), `editor` (may edit and agree by
 * their project role, BA / PM / SA, or as an admin), `teammate` (an added co-editor: edits, chats, sketches; does not
 * agree, ask the requester, send back or hand in), `viewer` (reads).
 */
export const WorkspaceAccess = z.enum(['owner', 'editor', 'teammate', 'viewer'])
export type WorkspaceAccess = z.infer<typeof WorkspaceAccess>

export const WorkspaceTeammate = z.object({
  personId: z.string().uuid(),
  name: z.string(),
  role: z.literal('editor'),
  note: z.string().nullable(),
  addedByName: z.string().nullable(),
  addedAt: z.string(),
  /** A previous owner kept until then (null: a teammate with no end). */
  keptUntil: z.string().nullable(),
})
export type WorkspaceTeammate = z.infer<typeof WorkspaceTeammate>

export const WorkspaceTeam = z.object({
  owner: z.object({ personId: z.string().uuid(), name: z.string() }).nullable(),
  members: z.array(WorkspaceTeammate),
  /** Project members who may edit by their role (BA, PM, SA), besides the owner and the teammates (at most 20). */
  byRole: z.array(z.object({ personId: z.string().uuid(), name: z.string() })),
  /** The viewer may add and remove teammates (the owner, a PM, an admin), and the workspace takes changes. */
  canManage: z.boolean(),
  max: z.number().int(),
})
export type WorkspaceTeam = z.infer<typeof WorkspaceTeam>

/** The workspace page's tabs (both kinds), as presence names them. */
export const WorkspaceTab = z.enum(['map', 'tree', 'screens', 'data', 'diagrams', 'questions', 'history', 'overview', 'sequences', 'api', 'decisions', 'impact', 'requirement', 'chat'])
export type WorkspaceTab = z.infer<typeof WorkspaceTab>

/** An element id of the model (`US-7`, `S-3`) or nothing. */
const ElementRef = z
  .string()
  .regex(/^[A-Z]{1,4}-\d{1,5}$/)
  .nullable()

export const WorkspacePresence = z.object({
  personId: z.string().uuid(),
  name: z.string(),
  tab: WorkspaceTab.nullable(),
  elementId: ElementRef,
  /** An edit dialog or the screen editor is open on `elementId`. */
  editing: z.boolean(),
  at: z.string(),
})
export type WorkspacePresence = z.infer<typeof WorkspacePresence>

export const WorkspaceScreenLock = z.object({ screenKey: z.string(), personId: z.string().uuid(), name: z.string(), mine: z.boolean() })
export type WorkspaceScreenLock = z.infer<typeof WorkspaceScreenLock>

/** What `GET /workspaces/:id` adds for teammates (1.98.0). */
export const WorkspaceTeamPart = z.object({
  access: WorkspaceAccess,
  /** The viewer may agree a version (the owner and today's agreers; a teammate may not, D5). */
  canAgree: z.boolean(),
  team: WorkspaceTeam,
  present: z.array(WorkspacePresence).default([]),
  screenLocks: z.array(WorkspaceScreenLock).default([]),
  /** The main line's editors since the newest agreed version (people and the AI), for the agree button (§8.2). */
  editedSinceAgreed: z.object({ names: z.array(z.string()), ai: z.boolean() }).default({ names: [], ai: false }),
  /** The AI turn running now: who asked for it, and whether the viewer may stop it (the asker, the owner, a PM). */
  turn: z.object({ personId: z.string().uuid().nullable(), name: z.string().nullable(), canStop: z.boolean() }).nullable().default(null),
})
export type WorkspaceTeamPart = z.infer<typeof WorkspaceTeamPart>

export const WorkspaceMemberInput = z.object({ personId: z.string().uuid(), note: z.string().trim().max(300).optional() })
export type WorkspaceMemberInput = z.infer<typeof WorkspaceMemberInput>
/** `keep`: the owner keeps a previous owner with no end. */
export const WorkspaceMemberAction = z.object({ action: z.enum(['keep']) })

export const WorkspacePresenceInput = z.object({ tab: WorkspaceTab.nullable().default(null), elementId: ElementRef.default(null), editing: z.boolean().default(false) })
export type WorkspacePresenceInput = z.infer<typeof WorkspacePresenceInput>

export const WorkspaceScreenLockInput = z.object({ takeOver: z.boolean().default(false) })

/** A candidate to add: a staff member of the project, not already on the team. */
export const WorkspaceCandidate = z.object({ personId: z.string().uuid(), name: z.string(), roles: z.array(z.string()) })
export type WorkspaceCandidate = z.infer<typeof WorkspaceCandidate>

/** People a chat message mentions (@): the owner or a teammate; each gets a notification (D11). */
export const WORKSPACE_MENTIONS_MAX = 8
