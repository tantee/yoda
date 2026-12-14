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
/**
 * Variables of the user settings' `env` an agent keeps: how Claude Code reaches its model, and nothing else (security
 * review of PR #161, M5: a prefix such as `BASH_` or `CLAUDE_CODE_` also kept `BASH_ENV`, a file bash sources before
 * every command, and `CLAUDE_CODE_SHELL_PREFIX`, a program put before every command, both outside what the
 * supervisor judged). An explicit list; `DISABLE_*` are switches only.
 */
const KEEP_ENV = new Set([
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_VERTEX_PROJECT_ID', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_SKIP_BEDROCK_AUTH', 'CLAUDE_CODE_SKIP_VERTEX_AUTH',
  'CLAUDE_CODE_MAX_OUTPUT_TOKENS', 'CLAUDE_CODE_API_KEY_HELPER_TTL_MS', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_PROFILE',
  'AWS_BEARER_TOKEN_BEDROCK', 'CLOUD_ML_REGION', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'NODE_EXTRA_CA_CERTS', 'MAX_THINKING_TOKENS',
])
const keepEnv = (k: string) => KEEP_ENV.has(k.toUpperCase()) || /^(VERTEX_REGION_[A-Z0-9_]+|DISABLE_[A-Z_]+)$/i.test(k)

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

/**
 * The agent's settings from the user's: the kept keys and variables, every hook of theirs off. Exported for tests.
 * 1.81.0: `hook`, the runner's own token-saver hook (supervisor.ts), is the one hook the agent runs: it asks the
 * runner to put an allowed Bash call through the pinned token saver before Claude Code's permission check.
 */
export function agentSettings(user: Record<string, unknown>, hook: string | null = null, matcher = 'Bash'): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const k of KEEP) if (user[k] !== undefined) out[k] = user[k]
  const env = user.env && typeof user.env === 'object' && !Array.isArray(user.env) ? (user.env as Record<string, unknown>) : {}
  const keptEnv = Object.fromEntries(Object.entries(env).filter(([k, v]) => typeof v === 'string' && keepEnv(k)))
  if (Object.keys(keptEnv).length) out.env = keptEnv
  if (hook) out.hooks = { PreToolUse: [{ matcher, hooks: [{ type: 'command', command: hook, timeout: 10 }] }] }
  else out.disableAllHooks = true
  // Nothing of the user's: no permission rules (the runner's flags are the policy), no co-author lines it did not ask for.
  out.includeCoAuthoredBy = false
  return out
}

/**
 * Writes the agent's settings for one run (a private folder, file 0600: an apiKeyHelper or provider variables may be
 * in it) and returns the Claude Code arguments that load them and nothing else, with a cleanup.
 */
export async function isolatedSettingsArgs(env: NodeJS.ProcessEnv = process.env, hook: string | null = null, matcher = 'Bash'): Promise<{ args: string[]; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'yoda-runner-settings-'))
  await chmod(dir, 0o700)
  const file = join(dir, 'settings.json')
  await writeFile(file, JSON.stringify(agentSettings(readUserSettings(env), hook, matcher)), { mode: 0o600 })
  return { args: ['--setting-sources', '', '--settings', file], cleanup: () => rm(dir, { recursive: true, force: true }) }
}
