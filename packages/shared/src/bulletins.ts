import { z } from 'zod'

const uuid = z.string().uuid()

/**
 * A project's bulletin board (ประกาศ): updates and notes a member posts for the others to read and acknowledge. Not a
 * work item: no workflow, assignee or due date. The people asked to acknowledge a post are the project's current members
 * except its author, so someone who joins later is asked too and someone who left no longer counts.
 */
export const BULLETIN_TITLE_MAX = 200
export const BULLETIN_BODY_MAX = 10_000

const title = z.string().trim().min(1).max(BULLETIN_TITLE_MAX)
const body = z.string().trim().min(1).max(BULLETIN_BODY_MAX)

/** `POST /projects/:projectId/bulletins`: `pinned` is for the project's PMs and admins (403 for others). */
export const BulletinCreate = z.object({ title, body, pinned: z.boolean().default(false) }).strict()
export type BulletinCreate = z.infer<typeof BulletinCreate>

/** `PATCH …/bulletins/:bulletinId` (its author): acknowledgements stay as they are and nobody is notified again. */
export const BulletinPatch = z
  .object({ title, body })
  .partial()
  .strict()
  .refine((v) => Object.keys(v).length > 0, { message: 'at least one field is required' })
export type BulletinPatch = z.infer<typeof BulletinPatch>

/** `PUT …/bulletins/:bulletinId/pin` (the project's PMs and admins). */
export const BulletinPin = z.object({ pinned: z.boolean() }).strict()
export type BulletinPin = z.infer<typeof BulletinPin>

/** `unacked`: only the posts still waiting for the reader's acknowledgement. */
export const BulletinFilter = z.enum(['all', 'unacked'])
export type BulletinFilter = z.infer<typeof BulletinFilter>

export const BulletinListQuery = z.object({
  filter: BulletinFilter.default('all'),
  limit: z.coerce.number().int().min(1).max(500).default(20),
})
export type BulletinListQuery = z.infer<typeof BulletinListQuery>

export const Bulletin = z.object({
  id: uuid,
  projectId: uuid,
  author: z.object({ id: uuid, name: z.string() }),
  title: z.string(),
  /** Markdown, shown with the portal's own renderer (no HTML). */
  body: z.string(),
  pinned: z.boolean(),
  createdAt: z.string(),
  /** When its author last changed the text; null when never. */
  editedAt: z.string().nullable(),
  /** When the reader acknowledged it; null when not (or not asked to). */
  ackedAt: z.string().nullable(),
  /** The reader is asked to acknowledge it and has not yet. */
  needsAck: z.boolean(),
  /** Of the `audienceCount` people asked to acknowledge it, how many have. */
  ackedCount: z.number().int(),
  audienceCount: z.number().int(),
  canEdit: z.boolean(),
  canDelete: z.boolean(),
  canPin: z.boolean(),
  /** The author, the PMs and admins see who has not acknowledged; every member sees who has. */
  canSeePending: z.boolean(),
})
export type Bulletin = z.infer<typeof Bulletin>

/** `GET …/bulletins/summary`: what the project page's count needs. An archived project asks nobody: `unacked` is 0. */
export const BulletinSummary = z.object({ total: z.number().int(), unacked: z.number().int() })
export type BulletinSummary = z.infer<typeof BulletinSummary>

/** `GET …/bulletins`: pinned first, then newest; `matching` is how many the filter finds, for "show more". */
export const BulletinList = BulletinSummary.extend({
  items: z.array(Bulletin),
  matching: z.number().int(),
  canPost: z.boolean(),
  canPin: z.boolean(),
})
export type BulletinList = z.infer<typeof BulletinList>

/** `GET …/bulletins/:bulletinId/acks`: `pending` is null for a reader who may not see it (`canSeePending`). */
export const BulletinAcks = z.object({
  acked: z.array(z.object({ id: uuid, name: z.string(), at: z.string() })),
  pending: z.array(z.object({ id: uuid, name: z.string() })).nullable(),
})
export type BulletinAcks = z.infer<typeof BulletinAcks>
