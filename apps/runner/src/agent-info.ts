import { homedir } from 'node:os'
import { join } from 'node:path'

/** The coding agents a runner can use (1.117.0), in the order the CLI lists them. */
export const AGENT_CHOICES = ['claude', 'codex', 'opencode'] as const
export type AgentChoice = (typeof AGENT_CHOICES)[number]

export const isAgentChoice = (s: unknown): s is AgentChoice => typeof s === 'string' && (AGENT_CHOICES as readonly string[]).includes(s)

/** The display name of each agent. */
export const AGENT_LABEL: Record<AgentChoice, string> = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode' }

/** The versions the runner was checked against (the installer and the runner image pin the same). */
export const AGENT_PACKAGES: Record<AgentChoice, string> = {
  claude: '@anthropic-ai/claude-code@2.1.332',
  codex: '@openai/codex@0.179.0',
  opencode: 'opencode-ai@1.2.26',
}

/** How to install an agent CLI without sudo, or with the installer. */
export const AGENT_INSTALL: Record<AgentChoice, string> = {
  claude: `npm install -g --prefix ~/.local ${AGENT_PACKAGES.claude} (or rerun install-runner.sh --executor claude)`,
  codex: `npm install -g --prefix ~/.local ${AGENT_PACKAGES.codex} (or rerun install-runner.sh --executor codex)`,
  opencode: `npm install -g --prefix ~/.local ${AGENT_PACKAGES.opencode} (or rerun install-runner.sh --executor opencode)`,
}

/** The runner's own Codex home unless the config sets `codexHome`. */
export const defaultCodexHome = () => join(homedir(), '.config', 'yoda-runner', 'codex-home')

/** The exact sign-in step for an agent, as `yoda-runner setup`, `agent` and doctor print it. */
export function signInHint(agent: AgentChoice, codexHome: string = defaultCodexHome()): string {
  if (agent === 'codex') {
    return `sign Codex in for the runner with: CODEX_HOME=${codexHome} codex login (or set OPENAI_API_KEY or CODEX_API_KEY for the service)`
  }
  if (agent === 'opencode') {
    return "sign OpenCode in as the runner's user with: opencode auth login (or set a provider key such as ANTHROPIC_API_KEY for the service)"
  }
  return 'sign Claude Code in with: claude (then /login), or set ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN for the service'
}
