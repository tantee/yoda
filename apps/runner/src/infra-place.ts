import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { InfraUpdateResult, UPDATE_CHECK_OVERDUE_MS } from '@yoda/shared'
import type { RawFile } from './config.js'

/**
 * Where install-runner.sh puts the infra runner, and the two files root keeps beside it (1.124.0). Everything here is
 * written by root only and may be read by anyone: neither file holds a secret.
 */
export const INFRA_DIR = '/opt/yoda-runner'
export const INFRA_COMMAND = '/usr/local/bin/yoda-runner-infra'
export const INFRA_SERVICE = 'yoda-runner-infra.service'
export const INFRA_UPDATE_SERVICE = 'yoda-runner-infra-update.service'
export const INFRA_UPDATE_TIMER = 'yoda-runner-infra-update.timer'
/** The one-liner that installs, and upgrades in place. */
export const INSTALL_ONE_LINER = 'curl -fsSL https://github.com/tantee/yoda/releases/latest/download/install-runner.sh | sh'
const TIMER_LINK = `/etc/systemd/system/timers.target.wants/${INFRA_UPDATE_TIMER}`

/** What install-runner.sh, run by a person, decided for the updates (`update.json`). */
export const InfraUpdateConfig = z
  .object({
    user: z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/),
    home: z.string().regex(/^\/[A-Za-z0-9/._-]+$/),
    /** An internal mirror (`--base-url`); none: the GitHub releases. */
    baseUrl: z.string().url().optional(),
    /** A test machine (`--allow-test-hooks`): another release key, another nodejs.org. */
    test: z.object({ pubkey: z.string().optional(), nodeDist: z.string().url().optional(), latestUrl: z.string().url().optional() }).strict().optional(),
  })
  .strict()
export type InfraUpdateConfig = z.infer<typeof InfraUpdateConfig>

/** The last check and update (`update-state.json`), for the menu, doctor and the Runners page. */
export const InfraUpdateState = z.object({
  checkedAt: z.string(),
  latest: z.string().nullable(),
  result: InfraUpdateResult,
  detail: z.string(),
  /** A version that did not come up here: not tried again for a day, unless a person asks. */
  bad: z.object({ version: z.string(), at: z.string() }).optional(),
})
export type InfraUpdateState = z.infer<typeof InfraUpdateState>

export const updateConfigPath = (dir = INFRA_DIR) => join(dir, 'update.json')
export const updateStatePath = (dir = INFRA_DIR) => join(dir, 'update-state.json')

const readJson = <T>(path: string, schema: z.ZodType<T>): T | null => {
  try {
    const p = schema.safeParse(JSON.parse(readFileSync(path, 'utf8')))
    return p.success ? p.data : null
  } catch {
    return null
  }
}
export const readUpdateConfig = (dir = INFRA_DIR) => readJson(updateConfigPath(dir), InfraUpdateConfig)
export const readUpdateState = (dir = INFRA_DIR) => readJson(updateStatePath(dir), InfraUpdateState)

/**
 * Automatic updates of the infra runner here: `none` when this install has no update timer (before 1.124.0), `stopped` when it
 * is turned on but does not run, so nothing would ever be checked (review of #289, S4).
 */
export type InfraAuto = 'on' | 'off' | 'stopped' | 'none'
type Systemctl = (cmd: string, args: string[]) => { status: number | null }
export function infraAuto(dir = INFRA_DIR, timerLink = TIMER_LINK, run: Systemctl = (cmd, args) => spawnSync(cmd, args, { timeout: 5000, stdio: 'ignore' })): InfraAuto {
  if (!existsSync(updateConfigPath(dir))) return 'none'
  try {
    lstatSync(timerLink)
  } catch {
    return 'off'
  }
  // 3 (4 on some versions): not active. Anything else that is not 0 is systemd not answering, which says nothing.
  return [3, 4].includes(run('systemctl', ['is-active', '--quiet', INFRA_UPDATE_TIMER]).status ?? 0) ? 'stopped' : 'on'
}

/** Whether checks should have come and did not: the last one is over a day old (they are about 6 hours apart). */
export const checkOverdue = (auto: InfraAuto, state: InfraUpdateState | null, now = Date.now()): boolean =>
  auto === 'stopped' || (auto === 'on' && !!state && now - Date.parse(state.checkedAt) > UPDATE_CHECK_OVERDUE_MS)

/** The last check in words, for the menu and doctor. */
export function autoLine(auto: InfraAuto, state: InfraUpdateState | null): string {
  if (auto === 'none') return `not set up: this install has no update timer. Run the installer once on this machine, from an admin account that runs no AI agent: ${INSTALL_ONE_LINER}`
  const last = state ? `last check ${state.checkedAt.slice(0, 16).replace('T', ' ')} UTC: ${state.detail}` : 'not checked yet'
  if (auto === 'stopped') return `on, but its timer does not run, so nothing is checked (start it: sudo yoda-runner-infra auto-update on); ${last}`
  return auto === 'on' ? `on, about every 6 h; ${last}${checkOverdue(auto, state) ? ' (over a day ago: sudo journalctl -u yoda-runner-infra-update)' : ''}` : `off (turn it on: sudo yoda-runner-infra auto-update on); ${last}`
}

/**
 * Whether this process is the infra runner's: started by its command or service (`YODA_RUNNER_INFRA`, set by both), or its
 * config runs SSH jobs, which only an infra runner may (it is the only runner of its OS user).
 */
export function isInfraRole(env: NodeJS.ProcessEnv, file?: RawFile): boolean {
  return env.YODA_RUNNER_INFRA === '1' || (file?.infra as { ssh?: unknown } | undefined)?.ssh === true
}

/** Whether the running program is the copy install-runner.sh put in /opt/yoda-runner (root updates that one). */
export function atInfraPlace(script = process.argv[1] ?? '', dir = INFRA_DIR): boolean {
  try {
    return realpathSync(script) === realpathSync(join(dir, 'yoda-runner.mjs'))
  } catch {
    return false
  }
}
