import { readFileSync } from 'node:fs'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 1.80.0: the agent's own Claude Code settings (docs/design/runner-supervised-approvals.md).
 *
 * Before 1.80 the runner's agent loaded the settings of the person whose machine it runs on: their hooks, permission
 * rules, plugins and CLAUDE.md. On the owner's Mac a hook rewrote every Bash command to `rtk <cmd>`, so `git status`
 * reached the permission check as `rtk git status`, which no rule allowed: the agent could not even see its worktree.
 * Their CLAUDE.md told it to use rtk as well. A repository's `.claude/settings.json` (which the agent itself can write)
 * would have been loaded the same way.
 *
 * Now an agent or code run starts with `--setting-sources ""` (no user, project or local settings, no CLAUDE.md
 * memory) and `--settings <file>`: this file, with every hook off and only the settings Claude Code needs to reach
 * its model (how it authenticates, which model, the provider's variables). Nothing else of the user's settings
 * comes along: no hooks, permission rules, plugins, status line or MCP servers.
 */

/** User settings an agent keeps: how Claude Code authenticates and which model it uses. */
const KEEP = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh', 'forceLoginMethod', 'forceLoginOrgUUID', 'model', 'otelHeadersHelper'] as const
/** Variables of the user settings' `env` an agent keeps: Claude Code's and its provider's own (as `agentEnv` does). */
const KEEP_ENV = /^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_|AWS_REGION$|AWS_PROFILE$|AWS_DEFAULT_REGION$|CLOUD_ML_REGION$|ANTHROPIC_VERTEX_|VERTEX_REGION|HTTPS?_PROXY$|NO_PROXY$|NODE_EXTRA_CA_CERTS$|DISABLE_|MAX_THINKING_TOKENS$|BASH_)/i
/** Never from the user's env, even under a kept prefix: what changes which settings or hooks load. */
const DROP_ENV = /^(CLAUDE_CONFIG_DIR|CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS|CLAUDE_ENV_FILE)$/

/** The settings file of the user Claude Code reads (`CLAUDE_CONFIG_DIR` or `~/.claude`), parsed; `{}` when none. */
export function readUserSettings(env: NodeJS.ProcessEnv = process.env): Record<string, unknown> {
  const dir = env.CLAUDE_CONFIG_DIR || join(env.HOME || homedir(), '.claude')
  try {
    const v = JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')) as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** The agent's settings from the user's: the kept keys and variables, every hook off. Exported for tests. */
export function agentSettings(user: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of KEEP) if (user[k] !== undefined) out[k] = user[k]
  const env = user.env && typeof user.env === 'object' && !Array.isArray(user.env) ? (user.env as Record<string, unknown>) : {}
  const keptEnv = Object.fromEntries(Object.entries(env).filter(([k, v]) => typeof v === 'string' && KEEP_ENV.test(k) && !DROP_ENV.test(k)))
  if (Object.keys(keptEnv).length) out.env = keptEnv
  out.disableAllHooks = true
  // Nothing of the user's: no permission rules (the runner's flags are the policy), no co-author lines it did not ask for.
  out.includeCoAuthoredBy = false
  return out
}

/**
 * Writes the agent's settings for one run (a private folder, file 0600: an apiKeyHelper or provider variables may be
 * in it) and returns the Claude Code arguments that load them and nothing else, with a cleanup.
 */
export async function isolatedSettingsArgs(env: NodeJS.ProcessEnv = process.env): Promise<{ args: string[]; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'yoda-runner-settings-'))
  await chmod(dir, 0o700)
  const file = join(dir, 'settings.json')
  await writeFile(file, JSON.stringify(agentSettings(readUserSettings(env))), { mode: 0o600 })
  return { args: ['--setting-sources', '', '--settings', file], cleanup: () => rm(dir, { recursive: true, force: true }) }
}
