import { z } from 'zod'

/** D12: what the runner's own check of the tests found (runner 1.42+). `failing` keeps the task for a person. */
export const RunTests = z.object({
  status: z.enum(['passing', 'failing', 'not_run']),
  /** Where the dev profile came from. */
  profile: z.enum(['repo', 'settings', 'none']),
  /** Each command the runner ran, whether it passed, and the end of its output. */
  checks: z
    .array(z.object({ name: z.string().max(40), command: z.string().max(500), ok: z.boolean(), output: z.string().max(4000) }))
    .max(8)
    .default([]),
  /** How many times the runner gave the agent the failures to fix (at most `verifyRetries`). */
  retries: z.number().int().min(0).max(10).default(0),
  /** Evidence files attached to the task (screenshots, the test summary). */
  evidence: z.array(z.string().max(200)).max(20).default([]),
})
export type RunTests = z.infer<typeof RunTests>

/** Evidence file types a runner may attach (D13), by extension. */
export const EVIDENCE_CONTENT_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  webm: 'video/webm',
  mp4: 'video/mp4',
  txt: 'text/plain',
  log: 'text/plain',
}
export const evidenceContentType = (fileName: string): string | null =>
  EVIDENCE_CONTENT_TYPES[/\.([a-z0-9]+)$/i.exec(fileName)?.[1]?.toLowerCase() ?? ''] ?? null

/**
 * A repository's dev profile (large projects D11): how a runner installs, tests and checks the code, and how it starts
 * the app for screenshots. From `.yoda/dev.yml` on the default branch, else the project's repo settings. Commands run
 * in the worktree; `{files}` (changed files) and `{port}` are filled in by the runner.
 */
const DevCommand = z.string().trim().min(1).max(500)
export const DevProfile = z
  .object({
    install: DevCommand.optional(),
    test: DevCommand.optional(),
    testChanged: DevCommand.optional(),
    lint: DevCommand.optional(),
    typecheck: DevCommand.optional(),
    coverage: DevCommand.optional(),
    start: DevCommand.optional(),
    url: z.string().trim().max(300).optional(),
    seed: DevCommand.optional(),
    /** Paths (globs) of the user interface: a change there asks for screenshots as evidence. */
    ui: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  })
  .strict()
export type DevProfile = z.infer<typeof DevProfile>
