import { HttpError } from '../auth/plugin.js'
import { BUSY_RETRY_SECONDS, ExtractionBusy } from './sandbox.js'

/**
 * An upload whose text cannot be read now (review of 1.76.0, L1): refused with Retry-After instead of being stored as
 * unreadable. 429 when this person already has one running and one waiting; 503 when the queue is full.
 */
export async function orBusy<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (e) {
    if (e instanceof ExtractionBusy) throw new HttpError(e.reason === 'owner_busy' ? 429 : 503, { error: 'extraction_busy', reason: e.reason, retryAfter: BUSY_RETRY_SECONDS })
    throw e
  }
}
