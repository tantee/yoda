import { z } from 'zod'

const uuid = z.string().uuid()

/** Work across projects phase B (1.108.0): the types a request in B's inbox needs (xp.ts has the rest). */

/** §6.2: when A counts the request as delivered. */
export const XpCondition = z.enum(['released', 'merged', 'deployed', 'done'])
export type XpCondition = z.infer<typeof XpCondition>

/** The proposed interface (§5.2): API elements in the design model's words, shown to B as a readable card. */
export const XpInterfaceKind = z.enum(['component_prop', 'graphql', 'rest', 'event', 'other'])
export type XpInterfaceKind = z.infer<typeof XpInterfaceKind>
export const XpInterfaceItem = z.object({
  kind: XpInterfaceKind,
  name: z.string().trim().min(1).max(200),
  detail: z.string().trim().max(2000).default(''),
})
export type XpInterfaceItem = z.infer<typeof XpInterfaceItem>

/** The request details B's inbox shows for a request from another project. */
export const XpInboxDetails = z.object({
  fromProject: z.object({ id: uuid, name: z.string() }),
  reason: z.string(),
  acceptance: z.string(),
  interface: z.array(XpInterfaceItem),
  neededBy: z.string().nullable(),
  condition: XpCondition,
  versionRange: z.string().nullable(),
  blocks: z.array(z.object({ title: z.string(), targetDate: z.string().nullable(), neededBy: z.string().nullable() })),
})
export type XpInboxDetails = z.infer<typeof XpInboxDetails>
