/**
 * In-memory sliding-window limits per key (installer proposal §8.4; one core process). Each limit is
 * `max` calls per `windowMs`; a call counts only when every limit lets it through.
 */
export type Limit = { max: number; windowMs: number }

/** Files one person may upload on one route (each upload may be parsed: security review of 1.76.0, L1). */
export const UPLOAD_LIMITS: Limit[] = [
  { max: 20, windowMs: 60_000 },
  { max: 120, windowMs: 3_600_000 },
]

export class RateLimiter {
  /** By key, in the order of each key's last counted call: the oldest first. */
  private hits = new Map<string, number[]>()
  private readonly longest: number

  /**
   * `maxKeys`: the most keys kept, for a limit anyone can fill with keys of their own (no sign-in). Beyond it the key
   * whose last call is the oldest is forgotten, so its count starts again.
   */
  constructor(
    private readonly limits: Limit[],
    private readonly now: () => number = Date.now,
    private readonly maxKeys = Infinity,
  ) {
    this.longest = Math.max(...limits.map((l) => l.windowMs))
  }

  /** Counts one call for `key`, or says how many seconds until the next one is allowed. */
  take(key: string): { ok: true } | { ok: false; retryAfter: number } {
    const now = this.now()
    const kept = this.kept(key, now)
    const wait = this.wait(kept, now)
    if (wait > 0) {
      this.hits.set(key, kept)
      return { ok: false, retryAfter: Math.max(1, Math.ceil(wait / 1000)) }
    }
    kept.push(now)
    this.hits.delete(key)
    this.hits.set(key, kept)
    // Drops the keys with nothing left in any window. They are the first ones, so a call looks only at what it drops.
    for (const [k, ts] of this.hits) {
      if (this.hits.size <= this.maxKeys && ts[ts.length - 1]! > now - this.longest) break
      this.hits.delete(k)
    }
    return { ok: true }
  }

  /** How many keys are kept. */
  get size(): number {
    return this.hits.size
  }

  /** As `take`, but never records a call: for limits that count only failures, checked before the attempt. */
  check(key: string): { ok: true } | { ok: false; retryAfter: number } {
    const now = this.now()
    const wait = this.wait(this.kept(key, now), now)
    return wait > 0 ? { ok: false, retryAfter: Math.max(1, Math.ceil(wait / 1000)) } : { ok: true }
  }

  private kept(key: string, now: number): number[] {
    return (this.hits.get(key) ?? []).filter((t) => t > now - this.longest)
  }

  private wait(kept: number[], now: number): number {
    let wait = 0
    for (const l of this.limits) {
      const inWindow = kept.filter((t) => t > now - l.windowMs)
      if (inWindow.length >= l.max) wait = Math.max(wait, inWindow[inWindow.length - l.max]! + l.windowMs - now)
    }
    return wait
  }
}
