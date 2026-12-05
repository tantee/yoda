import { join } from 'node:path'
import type { RunTests } from '@yoda/shared'
import type { RunnerConfig } from './config.js'
import type { RunCode } from './core.js'
import { loadDevProfile } from './devprofile.js'
import { changedFiles, type Workspace } from './git.js'
import { planChecks, runChecks } from './verify.js'

/**
 * Large projects phase D (runner 1.46): a conflict resolution's checks and notes. The checks are the repository's
 * dev profile commands (as on the default branch, never the worktree's copy), run in the runner's sandbox exactly as
 * for a code run; core lets a person confirm the resolution only when they passed in a sandbox at the pushed commit.
 */

export type ResolveChecks = { tests: RunTests; sandbox: 'container' | 'host' | 'off'; why: string | null }

export async function resolveChecks(
  cfg: RunnerConfig,
  code: Pick<RunCode, 'checks'>,
  repo: RunCode['repos'][number],
  ws: Workspace,
  o: { runId: string; signal: AbortSignal; base: string },
): Promise<ResolveChecks> {
  const dev = await loadDevProfile(ws, `origin/${repo.defaultBranch}`, repo.devProfile)
  const notRun = (why: string): ResolveChecks => ({ tests: { status: 'not_run', profile: dev.source, checks: [], retries: 0, evidence: [] }, sandbox: 'off', why })
  if (!dev.profile?.test) return notRun(dev.problem ?? 'the dev profile has no test command')
  const plan = await planChecks(cfg, code.checks?.allowUnsandboxed ?? false)
  if (plan.mode === 'off') return notRun(plan.why)
  const checks = await runChecks(ws.dir, dev.profile, {
    timeoutMs: cfg.verifyTimeoutMinutes * 60_000,
    signal: o.signal,
    files: await changedFiles(ws, o.base),
    plan,
    sandbox: cfg,
    gitDirs: [join(ws.clone, '.git'), ws.gitDir],
    name: o.runId.slice(0, 8),
  })
  return {
    tests: { status: checks.length && checks.every((c) => c.ok) ? 'passing' : 'failing', profile: dev.source, checks, retries: 0, evidence: [] },
    sandbox: plan.mode === 'container' ? 'container' : 'host',
    why: null,
  }
}

/**
 * The agent's note per conflicted file, from its report: a line naming the path followed by `:`, `—` or `-` and how
 * it was resolved (the preset asks for `path: how`). A file the report does not mention has no note.
 */
export function resolutionNotes(report: string, conflicted: string[]): { path: string; note: string }[] {
  const lines = report.split('\n')
  const out: { path: string; note: string }[] = []
  for (const path of conflicted) {
    for (const line of lines) {
      const i = line.indexOf(path)
      if (i < 0) continue
      const rest = line.slice(i + path.length).replace(/^[`*_]+/, '')
      const m = /^\s*(?::|—|–|-)\s*(.+)$/.exec(rest)
      if (m?.[1]?.trim()) {
        out.push({ path, note: [...m[1].trim()].slice(0, 2000).join('') })
        break
      }
    }
  }
  return out
}
