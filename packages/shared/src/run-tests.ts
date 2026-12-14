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

/** A loopback host: `localhost`, `*.localhost`, `127.x.x.x`, `::1`. */
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '')
  return h === 'localhost' || h.endsWith('.localhost') || /^127(\.\d{1,3}){3}$/.test(h) || h === '::1'
}

/**
 * Why the app address of a dev profile may not be used for screenshots (D13), or null when it may: http(s) only, no
 * user or password, and the host a loopback one or one of `previewHosts` (the project's test or preview environment).
 * A production address is never one of those. `{port}` stands for a port.
 */
export function evidenceUrlProblem(url: string, previewHosts: readonly string[] = []): 'not_a_url' | 'not_local' | null {
  let u: URL
  try {
    u = new URL(url.replaceAll('{port}', '4173'))
  } catch {
    return 'not_a_url'
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return 'not_a_url'
  const host = u.hostname.toLowerCase()
  return isLoopbackHost(host) || previewHosts.some((h) => h.toLowerCase() === host) ? null : 'not_local'
}

/**
 * A repository's dev profile (large projects D11): how a runner installs, tests and checks the code, and how it starts
 * the app for screenshots. From `.yoda/dev.yml` on the default branch, else the project's repo settings. Commands run
 * in the worktree; `{files}` (changed files) and `{port}` are filled in by the runner.
 */
/**
 * Printable ASCII on one line, with runs of at most four spaces (security re-reviews N1, R1, R2): a carriage return, an
 * escape sequence, a bidi override or another format character can make a terminal show another command than the one
 * that runs, and padding can push its tail out of sight; `yoda-runner hand-back` shows these before asking. A longer
 * script belongs in the repository (`npm run …`, `make …`).
 */
const DevCommand = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .regex(/^[\x20-\x7e]*$/, 'printable ASCII on one line')
  .refine((v) => !/ {5,}/.test(v), 'no runs of more than four spaces')
export const DevProfile = z
  .object({
    install: DevCommand.optional(),
    test: DevCommand.optional(),
    testChanged: DevCommand.optional(),
    lint: DevCommand.optional(),
    typecheck: DevCommand.optional(),
    coverage: DevCommand.optional(),
    start: DevCommand.optional(),
    /** Where the started app answers: a loopback address (or the project's preview host, checked by core and the runner). */
    url: z
      .string()
      .trim()
      .max(300)
      .refine((v) => evidenceUrlProblem(v, ['*']) !== 'not_a_url', 'an http(s) address without a user or password')
      .optional(),
    seed: DevCommand.optional(),
    /**
     * 1.67.0: how the repo regenerates code from another repository's contract (e.g. GraphQL types from a backend's
     * schema): run after the upstream repository's change is checked out beside the worktree.
     */
    codegen: DevCommand.optional(),
    /** Paths (globs) of the user interface: a change there asks for screenshots as evidence. */
    ui: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
  })
  .strict()
export type DevProfile = z.infer<typeof DevProfile>
