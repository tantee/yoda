/**
 * Runs a job's independent steps one after another, each on its own (re-review of #193, N3, 1.98.1): a step that
 * throws is logged and the others still run; the job then fails with the first error, so the queue still sees it.
 */
export async function runEach(job: string, steps: readonly (readonly [string, () => Promise<unknown>])[]): Promise<void> {
  let first: unknown = null
  for (const [label, step] of steps) {
    try {
      await step()
    } catch (err) {
      console.error(`${job}: ${label} failed: ${err instanceof Error ? err.message : String(err)}`)
      first ??= err
    }
  }
  if (first !== null) throw first
}
