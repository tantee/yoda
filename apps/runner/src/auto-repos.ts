import type { RunnerRepo } from '@yoda/shared'
import { runnerInfo, type Fetch } from './api.js'
import { envSwitch, readConfigFile, RepoSource, resolveConfig, updateConfigFile, type RunnerConfig } from './config.js'

/**
 * 1.117.20: the background service picks up the repositories linked to its projects. A runner is offered only tasks on
 * repositories it advertises, so a repository linked after `yoda-runner setup` used to stay invisible to it until setup
 * was run again. Every few minutes each instance asks core for the list setup offers (`GET /runner/info` with its own
 * token) and adds the ones it does not have as `{ cloneUrl }`, in memory (the next poll advertises them) and in the
 * config file. It only adds: an entry in the config is never changed or removed.
 */

/** How often each instance asks core for its linked repositories. */
export const REPO_SYNC_MS = 5 * 60_000

export const autoReposSettings = (env: NodeJS.ProcessEnv, cfg: Pick<RunnerConfig, 'autoRepos'>): { on: boolean; why: string } => {
  const fromEnv = envSwitch(env.YODA_RUNNER_AUTO_REPOS)
  return { on: fromEnv ?? cfg.autoRepos, why: fromEnv === null ? '"autoRepos" in the config' : 'YODA_RUNNER_AUTO_REPOS' }
}

/** The keys a repository may be configured under, the one setup writes first (as `repoSource` in git.ts finds it). */
export const repoKeys = (r: Pick<RunnerRepo, 'host' | 'path'>): string[] => (r.host ? [`${r.host}/${r.path}`, r.path] : [r.path])

const lookup = <T>(repos: Record<string, T>, r: RunnerRepo): T | undefined => {
  const key = repoKeys(r).find((k) => Object.hasOwn(repos, k))
  return key === undefined ? undefined : repos[key]
}

/** For the log: no control characters from a project's name. */
const plain = (s: string) => s.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').slice(0, 200)

export type RepoSync = (cfg: RunnerConfig, log: (line: string) => void) => Promise<void>

/**
 * The sync of `yoda-runner start`. It never throws: a problem is logged once, and again only when it changes or comes
 * back after a sync that worked. The config is read again each time, so `autoRepos` and `autoReposOff` need no restart.
 */
export function repoSync(o: { env: NodeJS.ProcessEnv; fetch?: Fetch }): RepoSync {
  const problems = new Map<string, string>()
  return async (cfg, log) => {
    const problem = (what: string, err: unknown) => {
      const line = `yoda-runner: auto-repos: ${what}: ${plain(err instanceof Error ? err.message : String(err))}`
      if (problems.get(cfg.name) !== line) log(line)
      problems.set(cfg.name, line)
    }
    /** This instance as the config file has it now; none once it was removed or moved to another Yoda. */
    const current = () => resolveConfig(o.env).instances.find((i) => i.name === cfg.name && i.coreUrl === cfg.coreUrl)

    let offered: RunnerRepo[]
    let now: RunnerConfig | undefined
    try {
      now = current()
      if (!now || !autoReposSettings(o.env, now).on) return
      const info = await runnerInfo(cfg, o.fetch)
      // An infra runner works no repositories.
      if (info.runner.kind === 'infra') return
      // Read again: the owner may have changed the config while core answered.
      now = current()
      if (!now || !autoReposSettings(o.env, now).on) return
      const off = new Set(now.autoReposOff)
      offered = info.repos.filter((r) => /^https?:\/\//i.test(r.cloneUrl) && !repoKeys(r).some((k) => off.has(k)))
    } catch (err) {
      return problem('cannot look for linked repositories now', err)
    }

    for (const r of offered) {
      if (lookup(cfg.repos, r)) continue
      const key = repoKeys(r)[0]!
      // An entry the owner wrote since the start (a clonePath, say) wins over a new clone. Changed in place: runs and
      // polls share this object.
      cfg.repos[key] = lookup(now.repos, r) ?? RepoSource.parse({ cloneUrl: r.cloneUrl })
      log(`yoda-runner: added repo ${plain(key)} (linked to project ${plain(r.projects.join(', '))}); keep one out with "autoReposOff"`)
    }

    try {
      const unsaved = offered.filter((r) => !lookup(now.repos, r))
      // An instance that comes from the environment only has no file entry: it finds its repositories at each start.
      if (unsaved.length && readConfigFile(o.env).file.instances.some((i) => i.name === cfg.name)) {
        // No waiting for the lock: that would block the runs' event loop. The next sync tries again.
        updateConfigFile(
          o.env,
          (file, path) => {
            const inst = file.instances.find((i) => i.name === cfg.name)
            if (!inst) return
            const repos = (inst.repos ??= {})
            for (const r of unsaved) if (lookup(repos, r) === undefined) repos[repoKeys(r)[0]!] = { cloneUrl: r.cloneUrl }
            resolveConfig(o.env, { path, exists: true, legacy: false, file })
          },
          0,
        )
      }
      problems.delete(cfg.name)
    } catch (err) {
      problem('added repositories work until the next restart, but the config cannot be saved', err)
    }
  }
}
