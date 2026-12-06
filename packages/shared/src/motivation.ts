import { z } from 'zod'

/**
 * Task views phase D (docs/design/task-views-proposal.md §6, D9 and D10): "ทำได้ดี" from reviewers and approvers,
 * "ขอบคุณทีม" from requesters, a private progress panel, optional badges and streaks, and learning tips from
 * knowledge. Everything here is private to the person it is about: the server serves stats and badges only as
 * `/me/...`, and a kudos only to its receiver, its giver and the project's PMs. Never ranked, never in a report.
 */

const uuid = z.string().uuid()

/** What was good, picked from a fixed list (no free-form tags, nothing to rank by). */
export const KUDOS_TAGS = ['clear', 'complete', 'testable', 'well-tested', 'clean-code', 'well-written', 'quick', 'helpful'] as const
export const KudosTag = z.enum(KUDOS_TAGS)
/** The tags a requester's ขอบคุณทีม offers: the craft ones (tests, code) are for colleagues. */
export const THANKS_TAGS = ['clear', 'complete', 'quick', 'helpful'] as const satisfies readonly (typeof KUDOS_TAGS)[number][]
export type KudosTag = z.infer<typeof KudosTag>

/** `kudos`: ทำได้ดี from a reviewer or approver; `thanks`: ขอบคุณทีม from the requester at acceptance. */
export const KudosKind = z.enum(['kudos', 'thanks'])
export type KudosKind = z.infer<typeof KudosKind>

/** Sent with an approval (`POST /tasks/:id/submit`, `kudos`): at least a tag or a note. */
export const KudosInput = z
  .object({
    tags: z.array(KudosTag).max(5).default([]),
    note: z.string().trim().max(500).default(''),
  })
  .refine((k) => k.tags.length > 0 || k.note.length > 0, { message: 'empty_kudos' })
export type KudosInput = z.infer<typeof KudosInput>

const PersonRef = z.object({ id: uuid, displayName: z.string() })

/** One ทำได้ดี or ขอบคุณทีม, as its receiver, its giver or a PM of the project reads it. */
export const TaskKudos = z.object({
  id: uuid,
  kind: KudosKind,
  /** The task that was praised (the receiver's). */
  taskId: uuid,
  taskTitle: z.object({ th: z.string(), en: z.string() }),
  workItemTitle: z.string(),
  giver: PersonRef,
  receiver: PersonRef,
  tags: z.array(KudosTag),
  note: z.string(),
  createdAt: z.string(),
})
export type TaskKudos = z.infer<typeof TaskKudos>

export const TaskKudosList = z.object({ kudos: z.array(TaskKudos) })
export type TaskKudosList = z.infer<typeof TaskKudosList>

/** Badges for craft, not volume (D10): earned once, never counted against anyone. */
export const BADGE_KEYS = ['first-criteria', 'first-pass-10', 'first-kudos', 'evidence'] as const
export const BadgeKey = z.enum(BADGE_KEYS)
export type BadgeKey = z.infer<typeof BadgeKey>

export const Badge = z.object({
  key: BadgeKey,
  /** When it was earned (the task that earned it was accepted), else null. */
  earnedAt: z.string().nullable(),
  /** Toward a counted badge: how far along (`n` of `of`); null for one-off badges. */
  progress: z.object({ n: z.number().int(), of: z.number().int() }).nullable(),
})
export type Badge = z.infer<typeof Badge>

export const MonthStats = z.object({
  /** `YYYY-MM`, Bangkok time. */
  month: z.string(),
  /** The person's tasks accepted this month. */
  done: z.number().int(),
  /** Of those, accepted without being sent back. */
  firstTime: z.number().int(),
  /** ทำได้ดี and ขอบคุณทีม received this month. */
  kudos: z.number().int(),
})
export type MonthStats = z.infer<typeof MonthStats>

/** `GET /me/stats`: the caller's own progress; there is no way to ask for anyone else's. */
export const MyStats = z.object({
  month: MonthStats,
  /** The last six months, oldest first (this month last). */
  months: z.array(MonthStats),
  /** The latest kudos received (at most five). */
  recent: z.array(TaskKudos),
  /** Null while the admin switch is off (D10, the default). */
  badges: z
    .object({
      /** Weeks in a row (Bangkok, Monday first) with at least one task done, counting this week or the last. */
      streakWeeks: z.number().int(),
      items: z.array(Badge),
    })
    .nullable(),
})
export type MyStats = z.infer<typeof MyStats>

/** A knowledge entry tagged as a tip for a view (`#tip-<view>` in its title or body), one the caller may read. */
export const TaskTip = z.object({
  entryId: uuid,
  title: z.string(),
  /** First line of the body, as a teaser (plain text). */
  teaser: z.string(),
  /** A department entry (no project) or one of the task's project. */
  department: z.boolean(),
  projectId: uuid.nullable(),
})
export type TaskTip = z.infer<typeof TaskTip>

export const TaskTips = z.object({ tips: z.array(TaskTip) })
export type TaskTips = z.infer<typeof TaskTips>

/** The tag a knowledge entry carries to be offered as a tip on tasks with this view. */
export const tipTag = (view: string): string => `#tip-${view}`
