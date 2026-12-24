import type { WorkCtx } from '../work/context.js'

/** Seconds the job waits after a file arrives, so the files of one upload or hand-off are read together. */
export const SCREEN_DEBOUNCE_SECONDS = 45

/** Files arrived in the project: its screening job runs soon (one per project, `knowledge-screen`), after the commit. */
export function queueScreening(ctx: Pick<WorkCtx, 'jobs'>, projectId: string, startAfterSeconds = SCREEN_DEBOUNCE_SECONDS): void {
  if (!ctx.jobs.some((j) => j.name === 'knowledge-screen' && j.id === projectId)) ctx.jobs.push({ name: 'knowledge-screen', id: projectId, opts: { startAfterSeconds } })
}
