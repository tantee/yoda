import type { ActorKind, ChannelName, EventType, LiveEvent } from '@yoda/shared'
import type { Config } from '../config.js'
import type { Db, Tx } from '../db/client.js'
import { events } from '../db/schema.js'
import type { JobName, JobQueue, SendOptions } from '../jobs/queue.js'
import type { LiveBus } from '../live/bus.js'
import { configuredChannels } from '../notifications/channels/index.js'

export type WorkCtx = {
  tx: Tx
  actorId: string | null
  /** Who is acting: a person (actorId set), the system (actorId null) or the AI runner. */
  actorKind: ActorKind
  emitted: LiveEvent[]
  /** Jobs to send once the transaction has committed. */
  jobs: { name: JobName; id: string; opts?: SendOptions }[]
  /** Daily cap on automatic task assignments per person (config `dailyTaskCap`). */
  dailyTaskCap: number
  /** Outside notification channels configured in env; `notify` queues delivery only when one may apply. */
  channels: readonly ChannelName[]
}

export type Actor = { id: string | null; kind: ActorKind }

export type WorkDeps = {
  db: Db
  bus: LiveBus
  jobs: Pick<JobQueue, 'send'>
  /**
   * The full Config: its SMTP / LINE / Telegram fields decide which outside channels are configured, so a
   * partial object would silently turn every outside notification off.
   */
  config: Config
}

export async function runWork<T>(
  deps: WorkDeps,
  actor: Actor,
  fn: (ctx: WorkCtx) => Promise<T>,
): Promise<T> {
  const emitted: LiveEvent[] = []
  const jobs: WorkCtx['jobs'] = []
  const channels = configuredChannels(deps.config)
  const result = await deps.db.transaction((tx) => fn({
      tx,
      actorId: actor.id,
      actorKind: actor.kind,
      emitted,
      jobs,
      dailyTaskCap: deps.config.dailyTaskCap,
      channels,
    }),
  )
  for (const e of emitted) deps.bus.publish(e)
  for (const j of jobs) {
    // Committed work stays committed: a queue outage loses the job (it is logged), not the request.
    try {
      await deps.jobs.send(j.name, { id: j.id }, j.opts)
    } catch (err) {
      console.error(`jobs: failed to send ${j.name} ${j.id}`, err)
    }
  }
  return result
}

type RecordedEvent = { type: EventType; projectId: string; workItemId: string | null; taskId: string | null; payload?: Record<string, unknown> }
type EventHook = { types: ReadonlySet<EventType>; fn: (ctx: WorkCtx, e: RecordedEvent) => Promise<void> }
const eventHooks: EventHook[] = []

/**
 * 1.98.0: runs `fn` in the same transaction after each recorded event of one of `types` (the workspace keeps its owner
 * in step with its task's assignee, whichever path assigned it). A hook may record events of its own; it must ignore
 * those. 1.98.1 (re-review of #193, N5): a hook names its event types, so every other event costs no savepoint.
 */
export function onRecordedEvent(types: readonly EventType[], fn: (ctx: WorkCtx, e: RecordedEvent) => Promise<void>): void {
  eventHooks.push({ types: new Set(types), fn })
}

/** Tests see a hook's failure instead of a log line (re-review of #193, N5); production logs it and goes on. */
export const strictEventHooks = { on: process.env.VITEST === 'true' || process.env.NODE_ENV === 'test' }

export async function recordEvent(
  ctx: WorkCtx,
  e: {
    type: EventType
    projectId: string
    workItemId: string | null
    taskId: string | null
    /** Request triage (1.90.0): the request a `request.*` event is about. */
    requestId?: string | null
    reason?: string | null
    /** Defaults to the context's actor kind. */
    actorKind?: ActorKind
    payload?: Record<string, unknown>
  },
): Promise<void> {
  await ctx.tx.insert(events).values({
    projectId: e.projectId,
    workItemId: e.workItemId,
    taskId: e.taskId,
    requestId: e.requestId ?? null,
    type: e.type,
    actorId: ctx.actorId,
    actorKind: e.actorKind ?? ctx.actorKind,
    reason: e.reason ?? null,
    payload: onBehalfOf(ctx, e.actorKind ?? ctx.actorKind, e.payload ?? {}),
  })
  ctx.emitted.push({
    type: e.type,
    projectId: e.projectId,
    workItemId: e.workItemId,
    taskId: e.taskId,
    conversationId: null,
    personId: null,
  })
  // Each hook in its own savepoint (security review of #193, B1): a hook's failure is logged and undone, never the
  // transaction that recorded the event (an assignment must not fail because a workspace's team could not follow it).
  for (const hook of eventHooks) {
    if (!hook.types.has(e.type)) continue
    const emitted = ctx.emitted.length
    const jobs = ctx.jobs.length
    try {
      await ctx.tx.transaction(async (sp) => hook.fn({ ...ctx, tx: sp }, e))
    } catch (err) {
      ctx.emitted.length = emitted
      ctx.jobs.length = jobs
      if (strictEventHooks.on) throw err
      console.error(`event hook after ${e.type}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
}

/** The AI acting for a person (actor kind `ai` with that person's id) records `onBehalfOf` in event payloads. */
function onBehalfOf(ctx: WorkCtx, kind: ActorKind, payload: Record<string, unknown>): Record<string, unknown> {
  return kind === 'ai' && ctx.actorId ? { ...payload, onBehalfOf: ctx.actorId } : payload
}
