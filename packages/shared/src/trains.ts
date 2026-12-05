import { z } from 'zod'

/**
 * Large projects phase D: the release train (§9, "merge in this order"). A project, or one of its streams, departs on
 * a schedule: before each departure Yoda opens the train's next release with the items that are ready, carries over
 * what the last one held or did not get merged, and tells the PM and the stream lead. People still confirm every
 * merge and the tag (D6); the train only plans.
 */

const uuid = z.string().uuid()

export const TrainCadence = z.enum(['weekly', 'biweekly', 'monthly'])
export type TrainCadence = z.infer<typeof TrainCadence>

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/

export const ReleaseTrain = z.object({
  id: uuid,
  projectId: uuid,
  streamId: uuid.nullable(),
  streamName: z.string().nullable(),
  name: z.string(),
  cadence: TrainCadence,
  /** Weekly and biweekly: 1 (Monday) … 7 (Sunday). Monthly: the day of the month, 1 … 28. */
  day: z.number().int(),
  /** Departure time, Asia/Bangkok. */
  time: z.string(),
  /** Days before the departure the candidate list is built (the release opens). */
  leadDays: z.number().int(),
  active: z.boolean(),
  /** The next departure (ISO); null when paused. */
  nextDeparture: z.string().nullable(),
  /** The release the train has open (planning), if any. */
  openRelease: z.object({ id: uuid, version: z.string(), itemCount: z.number().int() }).nullable(),
  createdAt: z.string(),
})
export type ReleaseTrain = z.infer<typeof ReleaseTrain>

export const ReleaseTrainInput = z
  .object({
    name: z.string().trim().min(1).max(120),
    streamId: uuid.nullable().default(null),
    cadence: TrainCadence,
    day: z.number().int().min(1).max(28),
    time: z.string().regex(HHMM).default('10:00'),
    leadDays: z.number().int().min(0).max(14).default(2),
    active: z.boolean().default(true),
  })
  .strict()
  .refine((v) => v.cadence === 'monthly' || v.day <= 7, { message: 'weekday 1-7', path: ['day'] })
export type ReleaseTrainInput = z.infer<typeof ReleaseTrainInput>

export const ReleaseTrainPatch = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    cadence: TrainCadence.optional(),
    day: z.number().int().min(1).max(28).optional(),
    time: z.string().regex(HHMM).optional(),
    leadDays: z.number().int().min(0).max(14).optional(),
    active: z.boolean().optional(),
  })
  .strict()
export type ReleaseTrainPatch = z.infer<typeof ReleaseTrainPatch>

/** Bangkok is UTC+7 all year (no daylight saving). */
const BKK_OFFSET_MS = 7 * 3600_000

/**
 * The next departure strictly after `after` for a cadence, day and time (Asia/Bangkok). Biweekly counts two weeks
 * from `anchor` (the train's creation): every other matching weekday.
 */
export function nextDeparture(t: { cadence: TrainCadence; day: number; time: string }, after: Date, anchor: Date): Date {
  const [hh, mm] = t.time.split(':').map(Number) as [number, number]
  // Work in "Bangkok wall clock as UTC" and convert back at the end.
  const local = new Date(after.getTime() + BKK_OFFSET_MS)
  const at = (y: number, m: number, d: number) => new Date(Date.UTC(y, m, d, hh, mm) - BKK_OFFSET_MS)
  if (t.cadence === 'monthly') {
    for (let i = 0; i < 3; i++) {
      const cand = at(local.getUTCFullYear(), local.getUTCMonth() + i, t.day)
      if (cand.getTime() > after.getTime()) return cand
    }
  }
  const weekday = (d: Date) => ((new Date(d.getTime() + BKK_OFFSET_MS).getUTCDay() + 6) % 7) + 1
  /** The Bangkok day number of the Monday of `d`'s week (weeks compare by it). */
  const monday = (d: Date) => Math.floor((d.getTime() + BKK_OFFSET_MS) / 86400_000) - (weekday(d) - 1)
  const anchorMonday = monday(anchor)
  for (let i = 0; i < 22; i++) {
    const cand = at(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + i)
    if (cand.getTime() <= after.getTime() || weekday(cand) !== t.day) continue
    if (t.cadence === 'biweekly') {
      if (((monday(cand) - anchorMonday) / 7) % 2 !== 0) continue
    }
    return cand
  }
  throw new Error('no departure found')
}
