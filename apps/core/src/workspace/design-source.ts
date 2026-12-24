import type { LookApp, MockNeutralReason } from '@yoda/shared'
import type { Db, Tx } from '../db/client.js'
import { projectDesignSystem } from '../knowledge/reads.js'

/** The project's design document as mock screens read it, or why there is none to follow. */
export type DesignSource =
  | { none: Exclude<MockNeutralReason, 'no_primary'> }
  | { none: null; entryId: string; version: number; apps: LookApp[]; /** The whole document, for a runner. */ markdown: string }

/**
 * Only a document a person confirmed, that AI features may use: a kept page goes on to the design AI and to runners, so
 * one marked "do not send to AI" gives no look either. A proposed new version changes nothing until it is accepted.
 */
export async function designSource(db: Db | Tx, projectId: string): Promise<DesignSource> {
  const doc = await projectDesignSystem(db, projectId)
  if (!doc) return { none: 'missing' }
  if (doc.status !== 'confirmed') return { none: 'unconfirmed' }
  if (doc.noAi) return { none: 'no_ai' }
  if (!doc.design) return { none: 'unreadable' }
  return { none: null, entryId: doc.entryId, version: doc.version, apps: doc.design.apps, markdown: doc.markdown }
}
