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
/** A command as stored before 1.85.0 (and still read so): any text of up to 500 characters. */
const StoredDevCommand = z.string().trim().min(1).max(500)

/**
 * What keeps a command from being written, run or offered since 1.85.0 (security re-reviews N1, R1, R2): it must be
 * printable ASCII on one line, with runs of at most four spaces. A carriage return, an escape sequence, a bidi override
 * or another format character can make a terminal show another command than the one that runs, and padding can push
 * its tail out of sight; `yoda-runner hand-back` shows these before asking. A longer script belongs in the repository
 * (`npm run …`, `make …`).
 */
export type DevCommandProblem = 'not_plain_ascii' | 'long_space_run'
export function devCommandProblem(cmd: string): DevCommandProblem | null {
  if (!/^[\x20-\x7e]*$/.test(cmd)) return 'not_plain_ascii'
  if (/ {5,}/.test(cmd)) return 'long_space_run'
  return null
}

const DevCommand = StoredDevCommand.superRefine((v, ctx) => {
  const problem = devCommandProblem(v)
  if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem === 'not_plain_ascii' ? 'printable ASCII on one line' : 'no runs of more than four spaces' })
})

/** The commands of a dev profile (every field but `url` and `ui`). */
export const DEV_PROFILE_COMMANDS = ['install', 'test', 'testChanged', 'lint', 'typecheck', 'coverage', 'start', 'seed', 'codegen'] as const
export type DevProfileCommand = (typeof DEV_PROFILE_COMMANDS)[number]

function devProfileWith<C extends z.ZodTypeAny>(cmd: C) {
  return z
    .object({
      install: cmd.optional(),
      test: cmd.optional(),
      testChanged: cmd.optional(),
      lint: cmd.optional(),
      typecheck: cmd.optional(),
      coverage: cmd.optional(),
      start: cmd.optional(),
      /** Where the started app answers: a loopback address (or the project's preview host, checked by core and the runner). */
      url: z
        .string()
        .trim()
        .max(300)
        .refine((v) => evidenceUrlProblem(v, ['*']) !== 'not_a_url', 'an http(s) address without a user or password')
        .optional(),
      seed: cmd.optional(),
      /**
       * 1.67.0: how the repo regenerates code from another repository's contract (e.g. GraphQL types from a backend's
       * schema): run after the upstream repository's change is checked out beside the worktree.
       */
      codegen: cmd.optional(),
      /** Paths (globs) of the user interface: a change there asks for screenshots as evidence. */
      ui: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
      /**
       * 1.87.0: environment for checks. A runner masks every .env file for the whole run; values a build needs are
       * set here (a PM or admin, in Yoda only: a `.yoda/dev.yml` cannot set them) and written over the masked copies.
       * The agent sees them: never a secret.
       */
      checkEnv: z
        .array(
          z
            .object({
              name: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'a variable name').max(100),
              value: z
                .string()
                .max(2000)
                .refine((v) => !/[\r\n\0]/.test(v), 'one line')
                // Security re-review 2 of PR #170, V6: written in single quotes; a value with one and `$`, a backquote, a
                // backslash or a double quote cannot be written so that a shell sourcing the file runs nothing.
                .refine((v) => !(v.includes("'") && /[$`\\"]/.test(v)), 'no single quote together with $, ` , \\ or "'),
            })
            .strict(),
        )
        .max(50)
        .optional(),
    })
    .strict()
}

/** A dev profile as written (the settings page, `.yoda/dev.yml`): every command passes `devCommandProblem`. */
export const DevProfile = devProfileWith(DevCommand)
/**
 * A dev profile as read (security re-review 3, F1): one stored before 1.85.0 may hold a command the rule above now
 * refuses (Thai text, a tab, aligned spaces). Reading it never fails; `runnableDevProfile` leaves such a command out
 * of what runs, and `devProfileNeedsFix` names it on the project's dev profile page.
 */
export const StoredDevProfile = devProfileWith(StoredDevCommand)
export type StoredDevProfile = z.infer<typeof StoredDevProfile>

/** The commands of a stored profile that the 1.85.0 rule refuses, with why. */
export function devProfileNeedsFix(p: StoredDevProfile | null | undefined): { command: DevProfileCommand; problem: DevCommandProblem }[] {
  if (!p) return []
  return DEV_PROFILE_COMMANDS.flatMap((command) => {
    const v = p[command]
    const problem = typeof v === 'string' ? devCommandProblem(v) : null
    return problem ? [{ command, problem }] : []
  })
}

/** A stored profile without the commands that need a fix: what a runner runs and a developer is offered. */
export function runnableDevProfile(p: StoredDevProfile | null | undefined): DevProfile | null {
  if (!p) return null
  const out: Record<string, unknown> = { ...p }
  for (const { command } of devProfileNeedsFix(p)) delete out[command]
  return out as DevProfile
}
export type DevProfile = z.infer<typeof DevProfile>
