import type { DevProfile, RunTests } from '@yoda/shared'
import { runProcess } from './executors/process.js'
import { childEnv } from './executors/types.js'
import { scrub } from './git.js'

export type Check = RunTests['checks'][number]

/** The end of a command's output kept per check (the agent and people read the failure from it). */
export const CHECK_OUTPUT_CHARS = 4000

/** The checks the runner runs, in order: install first (a failed install fails the rest), then typecheck, lint, tests. */
const ORDER = ['install', 'typecheck', 'lint', 'test'] as const

/** A command line for `sh -c`, with `{files}` (shell-quoted changed files) and `{port}` filled in. */
export function fillCommand(command: string, files: string[], port = 4173): string {
  const quoted = files.map((f) => `'${f.replace(/'/g, `'\\''`)}'`).join(' ')
  return command.replaceAll('{files}', quoted).replaceAll('{port}', String(port))
}

/**
 * Runs the profile's checks in `dir` (D12), each with `sh -c` in its own process group, the code agent's environment (no
 * runner token or config) and a timeout. Stops after a failed install. Output is the scrubbed end of
 * stdout and stderr.
 */
export async function runChecks(
  dir: string,
  profile: DevProfile,
  opts: { timeoutMs: number; signal?: AbortSignal; files?: string[]; env?: NodeJS.ProcessEnv },
): Promise<Check[]> {
  const out: Check[] = []
  for (const name of ORDER) {
    const raw = profile[name]
    if (!raw) continue
    const command = fillCommand(raw, opts.files ?? [])
    const p = await runProcess('sh', ['-c', command], {
      cwd: dir,
      env: { ...childEnv(opts.env ?? process.env), CI: 'true' },
      stdin: '',
      timeoutMs: opts.timeoutMs,
      signal: opts.signal,
    })
    const text = scrub(`${p.stdout}\n${p.stderr}`.replace(/yoda_rt_[A-Za-z0-9_-]+/g, 'yoda_rt_…')).trim()
    const why = p.spawnError ? `could not start: ${p.spawnError}` : p.timedOut ? `timed out after ${Math.round(opts.timeoutMs / 60_000)} min` : p.aborted ? 'stopped' : ''
    const ok = !why && p.code === 0
    out.push({ name, command: command.slice(0, 500), ok, output: [why, text.slice(-CHECK_OUTPUT_CHARS)].filter(Boolean).join('\n').slice(-CHECK_OUTPUT_CHARS) })
    if (!ok && name === 'install') break
    if (opts.signal?.aborted) break
  }
  return out
}

/** The text a person (and the agent) reads: one line per check, then each failure's output. */
export function checksSummary(checks: Check[]): string {
  const lines = checks.map((c) => `${c.ok ? 'PASS' : 'FAIL'}  ${c.name}: ${c.command}`)
  for (const c of checks.filter((x) => !x.ok)) lines.push('', `--- ${c.name} (${c.command}) ---`, c.output)
  return lines.join('\n')
}

/** The follow-up prompt that resumes the agent's session with the failures (same session, D12). */
export function retryPrompt(checks: Check[], attempt: number, max: number): string {
  return [
    `The runner ran the project's checks after you finished, and they fail (attempt ${attempt} of ${max} to fix them).`,
    'Fix the code (or the tests, only where a test is wrong; never skip, delete or weaken tests to make them pass), run the checks yourself, commit, and finish with the same summary format as before.',
    'If you cannot make them pass, stop and say clearly what fails and why.',
    '',
    checksSummary(checks),
  ].join('\n')
}
