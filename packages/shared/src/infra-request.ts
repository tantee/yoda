import { z } from 'zod'
import { INFRA_CHANGE_MAX_ASSETS } from './infra-changes.js'

/**
 * The ways a change to some assets can be made, for the request dialog (1.125.0): on the servers themselves (the chat
 * plans typed steps over SSH), directly through a control panel, or as code (a merge request). Worked out before the
 * person sends, from the same rules core applies after, so nothing offered is refused for a reason already known.
 */

const uuid = z.string().uuid()

export const InfraRequestWaysQuery = z.object({
  assetIds: z.preprocess((v) => (typeof v === 'string' ? v.split(',').filter(Boolean) : v), z.array(uuid).min(1).max(INFRA_CHANGE_MAX_ASSETS)),
  projectId: uuid.optional(),
})

/** The time a change may run: `set` false when a window is needed and none is there. `late`: the next one opens after a plan made now has expired. */
export const RequestWindow = z.object({ needed: z.boolean(), set: z.boolean(), open: z.boolean(), nextOpen: z.string().nullable(), late: z.boolean() })
export type RequestWindow = z.infer<typeof RequestWindow>

/** Who could approve now, other than the person asking. */
export const RequestApprovers = z.object({
  names: z.array(z.string()),
  /** They would qualify, but an administrator set their sign-in within the last days. */
  cooling: z.array(z.string()),
  /** What is still missing if all of them approved (the words of a plan's `waitingFor`, or of a change's `needs`); empty: enough people. */
  missing: z.array(z.string()),
})
export type RequestApprovers = z.infer<typeof RequestApprovers>

export const InfraRequestWays = z.object({
  /** Null: none of the assets is a server. */
  server: z
    .object({
      ok: z.boolean(),
      /** Why it cannot be used yet, per asset (`infra.request.server.*`, or a blocker of the server's access). */
      problems: z.array(z.object({ assetId: uuid, name: z.string(), reason: z.string() })),
      /** `two`: any change to these servers needs two other people; `risk`: it depends on what the plan does. */
      rule: z.enum(['two', 'risk']),
      why: z.array(z.enum(['production', 'shared_host', 'patient_data', 'first_run'])),
      approvers: RequestApprovers,
      /** 1.126.0: the person asking is an admin who may approve this alone (the "one admin" setting is on). */
      alone: z.boolean().default(false),
      /** 1.126.0, admins only: too few people could approve, and the "one admin" setting would help but is off. */
      aloneOff: z.boolean().default(false),
      window: RequestWindow,
      canSetWindow: z.boolean(),
      /** Things a change will meet that reading does not: another open plan, or a login that cannot become root. */
      notes: z.array(z.enum(['host_busy', 'no_root'])),
    })
    .nullable(),
  /** Null: no control panel runs any of these assets. */
  panel: z.object({ ok: z.boolean(), reason: z.string().nullable() }).nullable(),
  /** Null: assets of this environment are never changed as code. */
  code: z
    .object({
      ok: z.boolean(),
      reason: z.string().nullable(),
      /** The repositories a change may be made in now. */
      repoIds: z.array(uuid),
      /** Production only. */
      approvers: RequestApprovers.nullable(),
      window: RequestWindow.nullable(),
    })
    .nullable(),
})
export type InfraRequestWays = z.infer<typeof InfraRequestWays>

/** `POST /infra/server-requests`: the person's words, sent to their own chat with these servers named. */
export const ServerRequestInput = z.object({ assetIds: z.array(uuid).min(1).max(INFRA_CHANGE_MAX_ASSETS), goal: z.string().trim().min(3).max(4000) })
export type ServerRequestInput = z.infer<typeof ServerRequestInput>
