import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mcpConfigFile, removeMcpConfigFile, RunnerConfig, RUNNER_SECRET_DENIALS, withMcpConfigFile } from '../src/config.js'
import { agentTools, claudeAutoModeSupport, claudeExecutor, resetClaudeAutoModeSupport } from '../src/executors/claude.js'
import { codexExecutor } from '../src/executors/codex.js'
import { fakeExecutor } from '../src/executors/fake.js'
import { childEnv, createExecutor } from '../src/executors/index.js'
import { git, isolateGit, makeOrigin, tempDir, TOKEN } from './helpers.js'

const tmp = tempDir()
const bin = join(tmp.dir, 'bin')
const out = join(tmp.dir, 'out')
let clone: string

const cfg = (over: Record<string, unknown> = {}) =>
  RunnerConfig.parse({ coreUrl: 'http://core.invalid/base/', token: TOKEN, workRoot: join(tmp.dir, 'work'), ...over })

/** Writes an executable stub named `name` into the temp PATH dir. */
function stub(name: string, script: string): void {
  writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`)
  chmodSync(join(bin, name), 0o755)
}
const env = () => ({ ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_OUT: out, YODA_RUNNER_TOKEN: TOKEN })

const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

beforeAll(() => {
  isolateGit(tmp.dir)
  ;({ clone } = makeOrigin(tmp.dir))
  mkdirSync(bin)
  mkdirSync(out)
})
afterAll(() => tmp.remove())

const claudeResult = {
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'Fixed the login button.',
  total_cost_usd: 0.42,
  usage: { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 30, output_tokens: 50 },
  modelUsage: {
    'claude-haiku-x': { inputTokens: 5, outputTokens: 5, costUSD: 0.01 },
    'claude-main-x': { inputTokens: 145, outputTokens: 45, costUSD: 0.41 },
  },
}

describe('mcpConfigFile', () => {
  it('writes the yoda server with a bearer header, mode 0600 in a private dir, and removes it', () => {
    const path = mcpConfigFile(cfg())
    expect(statSync(path).mode & 0o777).toBe(0o600)
    expect(statSync(dirname(path)).mode & 0o777).toBe(0o700)
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({
      mcpServers: { yoda: { type: 'http', url: 'http://core.invalid/base/mcp', headers: { Authorization: `Bearer ${TOKEN}` } } },
    })
    removeMcpConfigFile(path)
    expect(existsSync(path)).toBe(false)
    expect(existsSync(dirname(path))).toBe(false)
  })

  it('removes the file even when the run throws', async () => {
    let seen = ''
    await expect(
      withMcpConfigFile(cfg(), async (p) => {
        seen = p
        throw new Error('boom')
      }),
    ).rejects.toThrow('boom')
    expect(seen).not.toBe('')
    expect(existsSync(seen)).toBe(false)
  })
})

describe('claude executor', () => {
  it('passes the MCP config flags, sends the prompt on stdin and parses the JSON result', async () => {
    stub(
      'claude',
      `printf '%s\\n' "$@" > "$STUB_OUT/claude-args"
pwd > "$STUB_OUT/claude-cwd"
cat > "$STUB_OUT/claude-stdin"
printf '%s' "\${YODA_RUNNER_TOKEN:-unset}" > "$STUB_OUT/claude-token-env"
printf '%s\\n' '${JSON.stringify(claudeResult)}'`,
    )
    const ex = claudeExecutor(cfg({ extraArgs: ['--model', 'sonnet'] }), { env: env() })
    const mcp = mcpConfigFile(cfg())
    try {
      const r = await ex.run({ dir: clone, prompt: 'do the thing', mcpConfigPath: mcp, timeoutMs: 10_000 })
      expect(r).toEqual({
        ok: true,
        summary: 'Fixed the login button.',
        needsHuman: false,
        usage: { model: 'claude-main-x', inputTokens: 150, outputTokens: 50, costUsd: 0.42 },
      })
    } finally {
      removeMcpConfigFile(mcp)
    }
    const args = readFileSync(join(out, 'claude-args'), 'utf8').trim().split('\n')
    expect(args).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--mcp-config',
      mcp,
      '--strict-mcp-config',
      '--allowedTools',
      'mcp__yoda',
      'Bash(git add:*)',
      'Bash(git commit:*)',
      'Bash(git status:*)',
      'Bash(git diff:*)',
      'Bash(git log:*)',
      '--disallowedTools',
      'Bash(git push:*)',
      'Bash(git checkout:*)',
      'Bash(git switch:*)',
      'Bash(git branch:*)',
      'Bash(git reset --hard:*)',
      'Bash(git remote:*)',
      'mcp__yoda__list_available_tasks',
      'mcp__yoda__my_runs',
      'mcp__yoda__claim_task',
      'mcp__yoda__heartbeat',
      'mcp__yoda__open_merge_request',
      'mcp__yoda__submit_result',
      'mcp__yoda__release_task',
      'mcp__yoda__record_convention',
      'mcp__yoda__request_tool_approval',
      'mcp__yoda__tool_approval_status',
      'mcp__yoda__report_tool_decisions',
      'mcp__yoda__record_agent_push',
      'mcp__yoda__get_agent_baseline',
      'mcp__yoda__setup_scan_poll',
      'mcp__yoda__report_setup_scan',
      'mcp__yoda__infra_list_sources',
      'mcp__yoda__report_infra_snapshot',
      'mcp__yoda__infra_claim_step',
      'mcp__yoda__report_infra_step',
      'mcp__yoda__record_infra_verification',
      'mcp__yoda__infra_ssh_register_key',
      'mcp__yoda__infra_ssh_claim',
      'mcp__yoda__infra_ssh_job_active',
      'mcp__yoda__infra_ssh_ops_progress',
      'mcp__yoda__report_infra_ssh_job',
      ...RUNNER_SECRET_DENIALS(),
      '--permission-mode',
      'acceptEdits',
      '--model',
      'sonnet',
    ])
    expect(args.join(' ')).not.toContain(TOKEN)
    expect(readFileSync(join(out, 'claude-stdin'), 'utf8')).toBe('do the thing')
    expect(realpathSync(readFileSync(join(out, 'claude-cwd'), 'utf8').trim())).toBe(realpathSync(clone))
    expect(readFileSync(join(out, 'claude-token-env'), 'utf8')).toBe('unset')
  })

  it('reads the stream-json events as session steps, skips malformed lines and takes the final result', async () => {
    const lines = [
      { type: 'system', subtype: 'init', session_id: 's' },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Looking at the login form.' }, { type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: 'src/login.ts' } }] } },
      'not json at all',
      '{"type":"assistant","message":{"content":[{"type":"text","text":"broken',
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'line1\nline2\nconst password = "hunter22"' }] } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu2', name: 'Bash', input: { command: 'npm test' } }] } },
      { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu2', is_error: true, content: [{ type: 'text', text: 'FAIL token=abc123secret' }] }] } },
      claudeResult,
    ]
    const file = join(out, 'claude-stream.jsonl')
    writeFileSync(file, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n')
    stub('claude', `cat > /dev/null\ncat "${file}"`)
    const steps: unknown[] = []
    const r = await claudeExecutor(cfg(), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000, onSession: (s) => steps.push(s) })
    expect(r).toMatchObject({ ok: true, summary: 'Fixed the login button.', usage: { model: 'claude-main-x', costUsd: 0.42 } })
    expect(steps).toEqual([
      { kind: 'text', text: 'Looking at the login form.' },
      { kind: 'tool_call', tool: 'Read', text: 'src/login.ts' },
      // A file read shows its size only, never its contents.
      { kind: 'tool_result', tool: 'Read', ok: true, text: '3 lines read' },
      { kind: 'tool_call', tool: 'Bash', text: 'npm test' },
      { kind: 'tool_result', tool: 'Bash', ok: false, text: 'FAIL token=abc123secret' },
      { kind: 'result', text: 'Fixed the login button.', ok: true },
    ])
  })

  it('still reads the result when the stream holds only the result line (or a json-format object)', async () => {
    stub('claude', `cat > /dev/null\nprintf '%s' '${JSON.stringify(claudeResult)}'`)
    const r = await claudeExecutor(cfg(), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000 })
    expect(r).toMatchObject({ ok: true, summary: 'Fixed the login button.' })
  })

  it('takes the tool lists from config, and leaves out an empty allow list', async () => {
    stub('claude', `printf '%s\\n' "$@" > "$STUB_OUT/claude-args"\ncat > /dev/null\nprintf '%s\\n' '${JSON.stringify(claudeResult)}'`)
    const ex = claudeExecutor(cfg({ allowedTools: ['mcp__yoda', 'Read'], disallowedTools: [] }), { env: env() })
    await ex.run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000 })
    const args = readFileSync(join(out, 'claude-args'), 'utf8').trim().split('\n')
    expect(args.slice(7, 11)).toEqual(['--allowedTools', 'mcp__yoda', 'Read', '--disallowedTools'])
    // An empty operator denylist still denies the runner's own tools (security re-review N1).
    expect(args.slice(args.indexOf('--disallowedTools') + 1)).toEqual(expect.arrayContaining(['mcp__yoda__record_convention']))
  })

  it('1.70: a code run adds its git and build rules to the allow list, and reports the calls the policy refused', async () => {
    const withDenials = { ...claudeResult, permission_denials: [{ tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'java -jar app.jar' } }] }
    stub('claude', `printf '%s\\n' "$@" > "$STUB_OUT/claude-args"\ncat > /dev/null\nprintf '%s\\n' '${JSON.stringify(withDenials)}'`)
    const ex = claudeExecutor(cfg({ allowedTools: ['mcp__yoda'], disallowedTools: [] }), { env: env() })
    const r = await ex.run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000, code: { allow: ['Bash(git commit:*)', 'Bash(./mvnw:*)', 'mcp__yoda'] } })
    expect(r.denied).toEqual(['java -jar app.jar'])
    const args = readFileSync(join(out, 'claude-args'), 'utf8').trim().split('\n')
    expect(args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--disallowedTools'))).toEqual(['mcp__yoda', 'Bash(git commit:*)', 'Bash(./mvnw:*)'])
  })

  it('1.70.0 (security review B1, M1): a code run\'s agent has no credentials or secrets, cannot push with git, and may not touch .git or reach outside the worktree with git', async () => {
    // What the agent (or a build script it changed) would see and do: its environment, then a push.
    stub(
      'claude',
      `printf '%s\\n' "$@" > "$STUB_OUT/claude-args"\nenv > "$STUB_OUT/claude-env"\ngit push -q origin HEAD:refs/heads/stolen 2> "$STUB_OUT/push-err"; echo $? > "$STUB_OUT/push-code"\ncat > /dev/null\nprintf '%s\\n' '${JSON.stringify(claudeResult)}'`,
    )
    const withCreds = {
      ...env(),
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      GITLAB_TOKEN: 'glpat-x',
      GIT_ASKPASS: '/usr/local/bin/askpass',
      SONAR_TOKEN: 'sonar',
      DB_PASSWORD: 'pw',
      AWS_SECRET_ACCESS_KEY: 'aws',
      ANTHROPIC_API_KEY: 'sk-ant-kept',
      CLAUDE_CODE_OAUTH_TOKEN: 'oauth-kept',
      GIT_AUTHOR_NAME: 'Runner Bot',
      GIT_COMMITTER_EMAIL: 'bot@example.invalid',
      XAUTHORITY: '/tmp/xauth',
      GH_AUTH: 'gone',
    }
    await claudeExecutor(cfg(), { env: withCreds }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000, code: { allow: ['Bash(git commit:*)', 'Bash(./mvnw:*)'] } })
    const seen = Object.fromEntries(
      readFileSync(join(out, 'claude-env'), 'utf8')
        .trim()
        .split('\n')
        .filter((l) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(l))
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    )
    for (const k of ['SSH_AUTH_SOCK', 'GITLAB_TOKEN', 'GIT_ASKPASS', 'SONAR_TOKEN', 'DB_PASSWORD', 'AWS_SECRET_ACCESS_KEY', 'YODA_RUNNER_TOKEN']) expect(seen[k], k).toBeUndefined()
    // Claude Code's own credentials stay.
    expect(seen).toMatchObject({ ANTHROPIC_API_KEY: 'sk-ant-kept', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-kept', GIT_TERMINAL_PROMPT: '0' })
    // Not secrets, though their names look so (security re-review N2).
    expect(seen).toMatchObject({ GIT_AUTHOR_NAME: 'Runner Bot', GIT_COMMITTER_EMAIL: 'bot@example.invalid', XAUTHORITY: '/tmp/xauth' })
    expect(seen.GH_AUTH).toBeUndefined()
    // The agent's git is the guard (security re-review N1).
    expect(seen.PATH!.split(':')[0]).toMatch(/yoda-runner-git-/)
    const gitConfig = Object.fromEntries(Array.from({ length: Number(seen.GIT_CONFIG_COUNT) }, (_, i) => [seen[`GIT_CONFIG_KEY_${i}`], seen[`GIT_CONFIG_VALUE_${i}`]]))
    expect(gitConfig).toMatchObject({ 'credential.helper': '', 'core.hooksPath': '/dev/null', 'core.fsmonitor': 'false', 'commit.gpgSign': 'false', 'core.sshCommand': 'false' })
    // A push from the agent's environment goes nowhere, even to an origin that needs no credentials.
    expect(readFileSync(join(out, 'push-code'), 'utf8').trim()).not.toBe('0')
    expect(git(clone, 'ls-remote', 'origin', 'refs/heads/stolen')).toBe('')
    const args = readFileSync(join(out, 'claude-args'), 'utf8').trim().split('\n')
    const denied = args.slice(args.indexOf('--disallowedTools') + 1)
    expect(denied).toEqual(expect.arrayContaining(['Write(./.git)', 'Write(./.git/**)', 'Edit(./**/.git/**)', 'Bash(git diff --no-index:*)', 'Bash(git log * --output*)', 'Bash(git commit -F:*)', 'Bash(git push:*)']))
  })

  it('1.80.0: an agent or code run loads none of this machine\'s Claude Code settings, only its own (no hooks), and asks the supervisor', async () => {
    // The owner's settings: a hook that rewrites every command to rtk, permission rules, and how Claude Code logs in.
    const home = join(tmp.dir, 'claude-home')
    mkdirSync(home, { recursive: true })
    writeFileSync(
      join(home, 'settings.json'),
      JSON.stringify({
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'rtk-rewrite.sh' }] }] },
        permissions: { allow: ['Bash(rtk ls *)'], defaultMode: 'auto' },
        model: 'opus',
        apiKeyHelper: '/usr/local/bin/key-helper',
        // Security review M5: BASH_ENV and CLAUDE_CODE_SHELL_PREFIX run host code around every command.
        env: { ANTHROPIC_BASE_URL: 'https://llm.example.invalid', GITLAB_TOKEN: 'glpat-x', CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '1', BASH_ENV: '/x/env.sh', CLAUDE_CODE_SHELL_PREFIX: 'rtk', CLAUDE_CODE_SHELL: '/bin/zsh', CLAUDE_CONFIG_DIR: '/x' },
        enabledPlugins: { 'x@y': true },
      }),
    )
    stub('claude', `printf '%s\\n' "$@" > "$STUB_OUT/claude-args"\nprintf '%s' "$MCP_TOOL_TIMEOUT" > "$STUB_OUT/claude-mcp-timeout"\nenv > "$STUB_OUT/claude-env"\nfor a in "$@"; do case "$a" in */settings.json) cat "$a" > "$STUB_OUT/claude-settings";; esac; done\ncat > /dev/null\nprintf '%s\\n' '${JSON.stringify(claudeResult)}'`)
    await claudeExecutor(cfg(), { env: { ...env(), CLAUDE_CONFIG_DIR: home, BASH_ENV: '/x/env.sh', CLAUDE_CODE_SHELL_PREFIX: 'rtk', SHELL: '/bin/zsh' } }).run({
      dir: clone,
      prompt: 'p',
      mcpConfigPath: '/x',
      timeoutMs: 600_000,
      code: { allow: ['Bash(git commit:*)'], supervisor: { tool: 'mcp__yoda_supervisor__approve', server: 'yoda_supervisor' } },
    })
    const args = readFileSync(join(out, 'claude-args'), 'utf8').split('\n')
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('')
    expect(args[args.indexOf('--permission-prompt-tool') + 1]).toBe('mcp__yoda_supervisor__approve')
    expect(JSON.parse(readFileSync(join(out, 'claude-settings'), 'utf8'))).toEqual({
      model: 'opus',
      apiKeyHelper: '/usr/local/bin/key-helper',
      env: { ANTHROPIC_BASE_URL: 'https://llm.example.invalid' },
      disableAllHooks: true,
      includeCoAuthoredBy: false,
    })
    // Nothing wraps or precedes the agent's commands; they run in bash, from the worktree each time.
    const agentEnvText = readFileSync(join(out, 'claude-env'), 'utf8')
    expect(agentEnvText).not.toMatch(/^(BASH_ENV|CLAUDE_CODE_SHELL_PREFIX)=/m)
    if (existsSync('/bin/bash')) expect(agentEnvText).toMatch(/^SHELL=\/bin\/bash$/m)
    expect(agentEnvText).toMatch(/^CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR=1$/m)
    // The prompt tool's call may wait for a person for as long as the run.
    expect(readFileSync(join(out, 'claude-mcp-timeout'), 'utf8')).toBe('600000')
    const denied = args.slice(args.indexOf('--disallowedTools') + 1, args.indexOf('--permission-mode'))
    // The agent never calls the supervisor's tool itself; a code run may list branches, never change one.
    expect(denied).toEqual(expect.arrayContaining(['mcp__yoda_supervisor', 'Bash(git branch -D:*)', 'Bash(git branch * --delete*)']))
    expect(denied).not.toContain('Bash(git branch:*)')
    // The settings file is gone after the run.
    expect(existsSync(args[args.indexOf('--settings') + 1]!)).toBe(false)
  })

  it('1.83.0: a code run loads the agent baseline read-only, with auto-memory off; a plain run does not', async () => {
    stub('claude', `printf '%s\\n' "$@" > "$STUB_OUT/claude-args"\nenv > "$STUB_OUT/claude-env"\ncat > /dev/null\nprintf '%s\\n' '${JSON.stringify(claudeResult)}'`)
    const baseline = { dir: '/cache/rev', args: ['--append-system-prompt-file', '/cache/rev/instructions.md', '--plugin-dir', '/cache/rev/plugin'] }
    await claudeExecutor(cfg(), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000, code: { allow: [] }, baseline })
    const args = readFileSync(join(out, 'claude-args'), 'utf8').split('\n')
    expect(args[args.indexOf('--append-system-prompt-file') + 1]).toBe('/cache/rev/instructions.md')
    expect(args[args.indexOf('--plugin-dir') + 1]).toBe('/cache/rev/plugin')
    expect(args).toEqual(expect.arrayContaining(['Write(//cache/rev/**)', 'Edit(//cache/rev/**)']))
    expect(readFileSync(join(out, 'claude-env'), 'utf8')).toMatch(/^CLAUDE_CODE_DISABLE_AUTO_MEMORY=1$/m)
    await claudeExecutor(cfg(), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000, baseline })
    expect(readFileSync(join(out, 'claude-args'), 'utf8')).not.toContain('--plugin-dir')
  })

  it('1.81.0: a pinned token saver: its bare name finds it, its variables set, and the supervisor\'s hook is the agent\'s one hook', async () => {
    const fakeRtk = join(tmp.dir, 'pinned', 'rtk')
    mkdirSync(dirname(fakeRtk), { recursive: true })
    writeFileSync(fakeRtk, '#!/bin/sh\n', { mode: 0o755 })
    stub('rtk', 'echo planted')
    stub('claude', `printf '%s\\n' "$@" > "$STUB_OUT/claude-args"\nenv > "$STUB_OUT/claude-env"\nfor a in "$@"; do case "$a" in */settings.json) cat "$a" > "$STUB_OUT/claude-settings";; esac; done\np=$(command -v rtk); if [ -L "$p" ]; then readlink "$p"; else echo "$p"; fi > "$STUB_OUT/claude-rtk"\ncat > /dev/null\nprintf '%s\\n' '${JSON.stringify(claudeResult)}'`)
    const supervisor = { tool: 'mcp__yoda_supervisor__approve', server: 'yoda_supervisor' }
    const ownerEnv = { ...env(), RTK_TRUST_PROJECT_FILTERS: '1', RTK_DB_PATH: '/owner/history.db' }
    const hook = `'/usr/bin/node' '/tmp/sup/token-saver-hook.mjs' '/tmp/sup/s.sock'`
    const settings = () => JSON.parse(readFileSync(join(out, 'claude-settings'), 'utf8')) as Record<string, unknown>
    const allowedOf = () => {
      const args = readFileSync(join(out, 'claude-args'), 'utf8').split('\n')
      return args.slice(args.indexOf('--allowedTools') + 1, args.indexOf('--disallowedTools'))
    }
    await claudeExecutor(cfg(), { env: ownerEnv }).run({
      dir: clone,
      prompt: 'p',
      mcpConfigPath: '/x',
      timeoutMs: 10_000,
      code: { allow: ['Bash(git commit:*)', 'Bash(git mv:*)', 'Bash(git restore:*)', 'Bash(./mvnw:*)'], supervisor, tokenSaver: { name: 'rtk', path: fakeRtk, db: '/run/token-saver.db', hook } },
    })
    // The agent's bare rtk is the pinned one, not the one first on the runner's PATH.
    expect(readFileSync(join(out, 'claude-rtk'), 'utf8').trim()).toBe(fakeRtk)
    const agentEnvText = readFileSync(join(out, 'claude-env'), 'utf8')
    expect(agentEnvText).toMatch(/^RTK_TELEMETRY_DISABLED=1$/m)
    expect(agentEnvText).toMatch(/^RTK_DB_PATH=\/run\/token-saver.db$/m)
    expect(agentEnvText).not.toMatch(/^RTK_TRUST_PROJECT_FILTERS=/m)
    // The runner's hook, and only it; the rules as before (the rewritten call matches none, so it reaches the supervisor).
    // (1.87.0: on Read and Grep too, for masked .env reads.)
    expect(settings().hooks).toEqual({ PreToolUse: [{ matcher: 'Bash|Read|Grep', hooks: [{ type: 'command', command: hook, timeout: 10 }] }] })
    expect(settings().disableAllHooks).toBeUndefined()
    // Security re-review of 1.81.0 (R1): supervised, no allow rule lets a git command round the supervisor (the
    // runner's own, the configured defaults); the build commands stay.
    expect(allowedOf().filter((r) => r.startsWith('Bash(git'))).toEqual([])
    expect(allowedOf()).toEqual(expect.arrayContaining(['mcp__yoda', 'Bash(./mvnw:*)']))
    // Security review of 1.81.0 (L3, L5): without disableAllHooks, Claude Code's own folder is denied to the file
    // tools; rtk keeps no tee and reads no filters.toml.
    const deniedOf = () => {
      const args = readFileSync(join(out, 'claude-args'), 'utf8').split('\n')
      return args.slice(args.indexOf('--disallowedTools') + 1)
    }
    expect(deniedOf()).toEqual(expect.arrayContaining(['Write(./.claude/**)', 'Edit(./**/.claude/**)', 'MultiEdit(./.CLAUDE/**)']))
    // Security re-review (L3): every case spelling, 64 of them (APFS reads them as one folder).
    expect(deniedOf()).toEqual(expect.arrayContaining(['Write(./.cLaUdE/**)', 'Edit(./**/.clauDE/**)', 'NotebookEdit(./.CLAUDe/**)']))
    const spellings = deniedOf().filter((r) => /^Write\(\.\/\.claude\/\*\*\)$/i.test(r))
    expect(new Set(spellings).size).toBe(64)
    expect(agentEnvText).toMatch(/^RTK_TEE=0$/m)
    expect(agentEnvText).toMatch(/^RTK_NO_TOML=1$/m)

    // No saver (none found): no hook, the PATH as before, and no rtk variable of the owner's.
    await claudeExecutor(cfg(), { env: ownerEnv }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000, code: { allow: ['Bash(git commit:*)'], supervisor } })
    expect(settings()).toMatchObject({ disableAllHooks: true })
    expect(settings().hooks).toBeUndefined()
    expect(deniedOf()).not.toContain('Write(./.claude/**)')
    // Supervised without a saver: still no git allow rule (R1: the supervisor judges every git call since 1.80).
    expect(allowedOf().filter((r) => r.startsWith('Bash(git'))).toEqual([])
    expect(readFileSync(join(out, 'claude-rtk'), 'utf8').trim()).toBe(join(bin, 'rtk'))
    expect(readFileSync(join(out, 'claude-env'), 'utf8')).not.toMatch(/^RTK_/m)
    // 1.87.0: the supervisor's own hook, without a saver: on Bash, Read and Grep, Claude Code's folder denied, and the
    // agent never reads a .env file itself (the hook puts it onto its masked copy).
    const preHook = `'/usr/bin/node' '/tmp/sup/pre-tool-hook.mjs' '/tmp/sup/s.sock'`
    await claudeExecutor(cfg(), { env: ownerEnv }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000, code: { allow: ['Bash(git commit:*)'], supervisor: { ...supervisor, hook: preHook } } })
    expect(settings().hooks).toEqual({ PreToolUse: [{ matcher: 'Bash|Read|Grep', hooks: [{ type: 'command', command: preHook, timeout: 10 }] }] })
    expect(deniedOf()).toEqual(expect.arrayContaining(['Read(//**/.env)', 'Read(//**/.env.*)', 'Write(./.claude/**)']))
    expect(readFileSync(join(out, 'claude-env'), 'utf8')).not.toMatch(/^RTK_/m)
    // A saver without a supervisor is not used (nothing would judge the rewritten calls).
    await claudeExecutor(cfg(), { env: ownerEnv }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000, code: { allow: ['Bash(git commit:*)'], tokenSaver: { name: 'rtk', path: fakeRtk, db: '/x', hook } } })
    expect(settings()).toMatchObject({ disableAllHooks: true })
    expect(readFileSync(join(out, 'claude-rtk'), 'utf8').trim()).toBe(join(bin, 'rtk'))
    // 1.99.1 (re-review of PR #194, N4): an agent task with the tool sandbox runs its gate on every Bash call, and
    // yoda-check first on its PATH.
    const gate = `'/usr/bin/node' '/tmp/tools/yoda-tool-gate.mjs'`
    await claudeExecutor(cfg(), { env: ownerEnv }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000, agent: { exec: false, web: false, knowledge: false, files: true, toolRules: ['Bash(yoda-check run:*)'], pathDirs: ['/tmp/tools'], gate } })
    expect(settings().hooks).toEqual({ PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: gate, timeout: 10 }] }] })
    expect(readFileSync(join(out, 'claude-env'), 'utf8')).toMatch(/^PATH=.*\/tmp\/tools/m)
  })

  it('1.82.0: auto mode: --permission-mode auto, the supervisor\'s gate as the one hook (every tool), the session\'s mode read back', async () => {
    const init = JSON.stringify({ type: 'system', subtype: 'init', permissionMode: 'auto' })
    stub('claude', `printf '%s\\n' "$@" > "$STUB_OUT/claude-args"\nfor a in "$@"; do case "$a" in */settings.json) cat "$a" > "$STUB_OUT/claude-settings";; esac; done\ncat > /dev/null\nprintf '%s\\n' '${init}'\nprintf '%s\\n' '${JSON.stringify(claudeResult)}'`)
    const supervisor = { tool: 'mcp__yoda_supervisor__approve', server: 'yoda_supervisor' }
    const gate = `'/usr/bin/node' '/tmp/sup/auto-gate-hook.mjs' '/tmp/sup/s.sock'`
    const r = await claudeExecutor(cfg(), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000, code: { allow: [], supervisor, autoMode: { hook: gate } } })
    const args = readFileSync(join(out, 'claude-args'), 'utf8').trim().split('\n')
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('auto')
    expect(args).toContain('--permission-prompt-tool')
    // Security re-review of PR #163, A1: the gate sees every tool, and Claude Code's own web tools are denied outright.
    expect(JSON.parse(readFileSync(join(out, 'claude-settings'), 'utf8')).hooks).toEqual({ PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: gate, timeout: 10 }] }] })
    const denied = args.slice(args.indexOf('--disallowedTools') + 1, args.indexOf('--permission-mode'))
    expect(denied).toEqual(expect.arrayContaining(['WebFetch', 'WebSearch']))
    expect(r.permissionMode).toBe('auto')
    // Not without the supervisor (nothing would gate it), nor with the user's own settings (no room for the gate).
    await claudeExecutor(cfg(), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000, code: { allow: [], autoMode: { hook: gate } } })
    const plain = readFileSync(join(out, 'claude-args'), 'utf8').trim().split('\n')
    expect(plain[plain.indexOf('--permission-mode') + 1]).not.toBe('auto')
    await claudeExecutor(cfg({ agentSettings: 'user' }), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000, code: { allow: [], supervisor, autoMode: { hook: gate } } })
    const user = readFileSync(join(out, 'claude-args'), 'utf8').trim().split('\n')
    expect(user[user.indexOf('--permission-mode') + 1]).not.toBe('auto')
  })

  it('1.82.0: auto mode only where the CLI lists it among --permission-mode\'s choices', () => {
    try {
      resetClaudeAutoModeSupport()
      expect(claudeAutoModeSupport(() => '  --permission-mode <mode>   Permission mode\n      (choices: "acceptEdits", "auto",\n      "bypassPermissions", "manual", "dontAsk", "plan")\n')).toEqual({ ok: true, why: '' })
      resetClaudeAutoModeSupport()
      expect(claudeAutoModeSupport(() => '  --permission-mode <mode>  (choices: "acceptEdits", "bypassPermissions", "default", "plan")\n  --autocompact <auto|tokens>\n')).toMatchObject({ ok: false })
      resetClaudeAutoModeSupport()
      expect(claudeAutoModeSupport(() => '')).toMatchObject({ ok: false, why: expect.stringContaining('did not answer') })
    } finally {
      resetClaudeAutoModeSupport()
      claudeAutoModeSupport(() => '')
    }
  })

  it('1.80.0: agentSettings "user" keeps the old behaviour, and a plain run loads the user\'s settings as before', async () => {
    stub('claude', `printf '%s\\n' "$@" > "$STUB_OUT/claude-args"\ncat > /dev/null\nprintf '%s\\n' '${JSON.stringify(claudeResult)}'`)
    await claudeExecutor(cfg({ agentSettings: 'user' }), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000, code: { allow: [] } })
    expect(readFileSync(join(out, 'claude-args'), 'utf8')).not.toContain('--setting-sources')
    await claudeExecutor(cfg(), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000 })
    expect(readFileSync(join(out, 'claude-args'), 'utf8')).not.toContain('--setting-sources')
  })

  it("denies the runner's own tools to the agent of every code run, whatever the operator's denylist says", async () => {
    stub('claude', `printf '%s\\n' "$@" > "$STUB_OUT/claude-args"\ncat > /dev/null\nprintf '%s\\n' '${JSON.stringify(claudeResult)}'`)
    const own = ['mcp__yoda__record_convention', 'mcp__yoda__report_infra_snapshot', 'mcp__yoda__infra_claim_step', 'mcp__yoda__record_infra_verification', 'mcp__yoda__infra_ssh_claim', 'mcp__yoda__infra_ssh_job_active', 'mcp__yoda__infra_ssh_ops_progress', 'mcp__yoda__report_infra_ssh_job']
    for (const c of [cfg(), cfg({ disallowedTools: ['Bash(git push:*)'] }), cfg({ allowedTools: ['mcp__yoda'], disallowedTools: [] })]) {
      await claudeExecutor(c, { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000 })
      const args = readFileSync(join(out, 'claude-args'), 'utf8').trim().split('\n')
      const denied = args.slice(args.indexOf('--disallowedTools') + 1)
      expect(args).toContain('--disallowedTools')
      expect(denied).toEqual(expect.arrayContaining(own))
      expect(denied.filter((r) => r === 'mcp__yoda__record_convention')).toHaveLength(1)
    }
  })

  it('gives the agent the step folders beside the worktree with --add-dir', async () => {
    stub('claude', `printf '%s\\n' "$@" > "$STUB_OUT/claude-args"\ncat > /dev/null\nprintf '%s\\n' '${JSON.stringify(claudeResult)}'`)
    const ex = claudeExecutor(cfg(), { env: env() })
    await ex.run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000, extraDirs: [{ path: '/work/run/in', writable: false }, { path: '/work/run/out', writable: true }] })
    const args = readFileSync(join(out, 'claude-args'), 'utf8').trim().split('\n')
    const at = args.indexOf('--add-dir')
    expect(args.slice(at, at + 4)).toEqual(['--add-dir', '/work/run/in', '--add-dir', '/work/run/out'])
    // A read-only folder (an upstream checkout, in/) is denied file changes, not only told so (security review L4).
    const denied = args.slice(args.indexOf('--disallowedTools') + 1, at)
    expect(denied).toEqual(expect.arrayContaining(['Edit(//work/run/in/**)', 'Write(//work/run/in/**)', 'MultiEdit(//work/run/in/**)']))
    expect(denied.some((r) => r.includes('/work/run/out'))).toBe(false)
  })

  it('uses the read-only agent profile for agent tasks, with agentExecTools only when commands are allowed', async () => {
    stub('claude', `printf '%s\\n' "$@" > "$STUB_OUT/claude-args"\ncat > /dev/null\nprintf '%s\\n' '${JSON.stringify(claudeResult)}'`)
    const ex = claudeExecutor(cfg({ agentExecTools: ['Bash(pnpm test:*)'] }), { env: env() })
    await ex.run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000, agent: { exec: false } })
    let args = readFileSync(join(out, 'claude-args'), 'utf8').trim().split('\n')
    const between = (from: string, to: string) => args.slice(args.indexOf(from) + 1, args.indexOf(to))
    expect(between('--allowedTools', '--disallowedTools')).toEqual(expect.arrayContaining(['Read', 'Grep', 'Glob', 'Bash(git log:*)', 'mcp__yoda__post_progress']))
    expect(between('--allowedTools', '--disallowedTools')).not.toContain('Bash(pnpm test:*)')
    expect(between('--allowedTools', '--disallowedTools')).not.toContain('Bash(git commit:*)')
    expect(between('--disallowedTools', '--permission-mode')).toEqual(
      expect.arrayContaining(['Edit', 'Write', 'WebFetch', 'Bash(git commit:*)', 'Bash(git push:*)', 'mcp__yoda__write_knowledge', 'mcp__yoda__ask_human', 'mcp__yoda__open_merge_request', 'mcp__yoda__submit_result']),
    )
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('dontAsk')
    await ex.run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000, agent: { exec: true } })
    args = readFileSync(join(out, 'claude-args'), 'utf8').trim().split('\n')
    expect(between('--allowedTools', '--disallowedTools')).toContain('Bash(pnpm test:*)')
    // Without web: core's web tools denied; with web: allowed and no longer denied, Claude's own still denied.
    expect(between('--allowedTools', '--disallowedTools')).not.toContain('mcp__yoda__web_search')
    expect(between('--disallowedTools', '--permission-mode')).toContain('mcp__yoda__web_search')
    await ex.run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000, agent: { exec: false, web: true } })
    args = readFileSync(join(out, 'claude-args'), 'utf8').trim().split('\n')
    expect(between('--allowedTools', '--disallowedTools')).toEqual(expect.arrayContaining(['mcp__yoda__web_search', 'mcp__yoda__fetch_url']))
    expect(between('--disallowedTools', '--permission-mode')).not.toContain('mcp__yoda__fetch_url')
    expect(between('--disallowedTools', '--permission-mode')).toEqual(expect.arrayContaining(['WebFetch', 'WebSearch']))
    // An operator's own denial of a web tool holds even when the task allows the web.
    const denied = claudeExecutor(cfg({ disallowedTools: ['mcp__yoda__fetch_url'] }), { env: env() })
    await denied.run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000, agent: { exec: false, web: true } })
    args = readFileSync(join(out, 'claude-args'), 'utf8').trim().split('\n')
    expect(between('--allowedTools', '--disallowedTools')).toContain('mcp__yoda__web_search')
    expect(between('--allowedTools', '--disallowedTools')).not.toContain('mcp__yoda__fetch_url')
    expect(between('--disallowedTools', '--permission-mode')).toContain('mcp__yoda__fetch_url')
  })

  it('reports needsHuman when the agent asked a person', async () => {
    const asked = { ...claudeResult, result: 'ASKED_HUMAN\nWhich colour should the button be?' }
    stub('claude', `cat > /dev/null\nprintf '%s\\n' '${JSON.stringify(asked)}'`)
    const r = await claudeExecutor(cfg(), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/nonexistent', timeoutMs: 10_000 })
    expect(r.ok).toBe(true)
    expect(r.needsHuman).toBe(true)
    expect(r.summary).toBe('Which colour should the button be?')
  })

  it('fails on an error result, a non-zero exit or output that is not JSON', async () => {
    stub('claude', `cat > /dev/null\nprintf '%s\\n' '${JSON.stringify({ ...claudeResult, subtype: 'error_max_turns', is_error: true })}'`)
    const run = () => claudeExecutor(cfg(), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000 })
    expect((await run()).ok).toBe(false)
    stub('claude', 'cat > /dev/null\necho "something broke" >&2\nexit 3')
    const failed = await run()
    expect(failed.ok).toBe(false)
    expect(failed.summary).toContain('something broke')
    stub('claude', 'cat > /dev/null\necho not json')
    expect((await run()).ok).toBe(false)
  })

  // The 2026-12-02 false failure: `verbose: true` in the user's settings makes `--output-format json` print an
  // array of every message, which the runner did not read, so a finished run was released as failed.
  it('reads the result from stream-json lines, a verbose json array, or a single object', async () => {
    const run = () => claudeExecutor(cfg(), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000 })
    const init = { type: 'system', subtype: 'init', session_id: 's1' }
    const assistant = { type: 'assistant', message: { content: [{ type: 'text', text: 'working' }] } }
    const after = { type: 'system', subtype: 'session_state_changed', state: 'idle' }
    const lines = [init, assistant, claudeResult, after].map((m) => JSON.stringify(m)).join('\n')
    writeFileSync(join(out, 'stream.jsonl'), `${lines}\nnot json\n`)
    stub('claude', `cat > /dev/null\ncat "$STUB_OUT/stream.jsonl"`)
    expect(await run()).toMatchObject({ ok: true, summary: 'Fixed the login button.', usage: { model: 'claude-main-x' } })
    writeFileSync(join(out, 'array.json'), `${JSON.stringify([init, assistant, claudeResult])}\n`)
    stub('claude', `cat > /dev/null\ncat "$STUB_OUT/array.json"`)
    expect(await run()).toMatchObject({ ok: true, summary: 'Fixed the login button.' })
    writeFileSync(join(out, 'pretty.json'), JSON.stringify([init, claudeResult], null, 2))
    stub('claude', `cat > /dev/null\ncat "$STUB_OUT/pretty.json"`)
    expect(await run()).toMatchObject({ ok: true, summary: 'Fixed the login button.' })
  })

  it('starts a session with the run id, resumes it on request, and marks network and API outages retryable', async () => {
    const id = '00000000-0000-4000-8000-00000000abcd'
    stub('claude', `printf '%s\\n' "$@" > "$STUB_OUT/claude-args"\ncat > /dev/null\nprintf '%s\\n' '${JSON.stringify(claudeResult)}'`)
    const ex = claudeExecutor(cfg(), { env: env() })
    const args = () => readFileSync(join(out, 'claude-args'), 'utf8').trim().split('\n')
    await ex.run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000, session: { id, resume: false } })
    expect(args()[args().indexOf('--session-id') + 1]).toBe(id)
    expect(args()).not.toContain('--resume')
    await ex.run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000, session: { id, resume: true } })
    expect(args()[args().indexOf('--resume') + 1]).toBe(id)
    expect(args()).not.toContain('--session-id')

    const run = () => ex.run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000 })
    // An API outage ends the run with an error result.
    const apiDown = { ...claudeResult, subtype: 'success', is_error: true, result: 'API Error: 529 Overloaded', api_error_status: 529 }
    stub('claude', `cat > /dev/null\nprintf '%s\\n' '${JSON.stringify(apiDown)}'\nexit 1`)
    expect(await run()).toMatchObject({ ok: false, retryable: true })
    // The machine offline: no result at all, a connection error on stderr.
    stub('claude', 'cat > /dev/null\necho "API Error: Connection error. (getaddrinfo ENOTFOUND api.anthropic.com)" >&2\nexit 1')
    expect(await run()).toMatchObject({ ok: false, retryable: true })
    // A real failure is not retryable.
    stub('claude', `cat > /dev/null\nprintf '%s\\n' '${JSON.stringify({ ...claudeResult, subtype: 'error_max_turns', is_error: true })}'`)
    expect((await run()).retryable).toBeFalsy()
    // The session to resume is gone (another machine, cleaned up): sessionLost, so the runner starts over.
    const notFound = { type: 'result', subtype: 'error_during_execution', is_error: true, startup_failure_reason: 'resume_target_not_found' }
    stub('claude', `cat > /dev/null\necho "No conversation found with session ID: ${id}" >&2\nprintf '%s\\n' '${JSON.stringify(notFound)}'\nexit 1`)
    expect(await ex.run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000, session: { id, resume: true } })).toMatchObject({ ok: false, sessionLost: true })
  })

  it('keeps the newest output when the agent prints more than the cap, so the final result is still read', async () => {
    // ~20 MB of messages before the result line: the head is dropped, the result line kept.
    writeFileSync(join(out, 'big-line.json'), JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'x'.repeat(1024 * 1024) }] } }))
    stub('claude', `cat > /dev/null\ni=0; while [ $i -lt 20 ]; do cat "$STUB_OUT/big-line.json"; echo; i=$((i+1)); done\nprintf '%s\\n' '${JSON.stringify(claudeResult)}'`)
    const r = await claudeExecutor(cfg(), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 30_000 })
    expect(r).toMatchObject({ ok: true, summary: 'Fixed the login button.' })
  })

  it('kills the whole process tree on timeout', async () => {
    stub(
      'claude',
      `cat > /dev/null
sleep 30 &
echo $! > "$STUB_OUT/child-pid"
echo $$ > "$STUB_OUT/parent-pid"
wait`,
    )
    const started = Date.now()
    const r = await claudeExecutor(cfg(), { env: env(), killGraceMs: 500 }).run({
      dir: clone,
      prompt: 'p',
      mcpConfigPath: '/x',
      timeoutMs: 700,
    })
    expect(r.ok).toBe(false)
    expect(r.summary).toMatch(/timed out/)
    expect(Date.now() - started).toBeLessThan(10_000)
    const child = Number(readFileSync(join(out, 'child-pid'), 'utf8'))
    const parent = Number(readFileSync(join(out, 'parent-pid'), 'utf8'))
    expect(alive(parent)).toBe(false)
    expect(alive(child)).toBe(false)
  })

  it('stops when the signal aborts', async () => {
    stub('claude', 'cat > /dev/null\nsleep 30')
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 200)
    const r = await claudeExecutor(cfg(), { env: env(), killGraceMs: 500 }).run({
      dir: clone,
      prompt: 'p',
      mcpConfigPath: '/x',
      timeoutMs: 60_000,
      signal: ac.signal,
    })
    expect(r.ok).toBe(false)
    expect(r.summary).toMatch(/stopped/)
  })
})

describe('codex enabled_tools', () => {
  it('follows disallowedTools from the config', async () => {
    stub('codex', `printf '%s\\n' "$@" > "$STUB_OUT/codex-args2"`)
    await codexExecutor(cfg({ disallowedTools: ['mcp__yoda__write_knowledge'] }), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 10_000 })
    const args = readFileSync(join(out, 'codex-args2'), 'utf8').trim().split('\n')
    const enabled = args.find((a) => a.startsWith('mcp_servers.yoda.enabled_tools='))!
    expect(enabled).not.toContain('write_knowledge')
    expect(enabled).toContain('claim_task')
  })
})

describe('codex agent profile', () => {
  it('runs read-only, outside a repository, with only the agent yoda tools', async () => {
    stub('codex', `printf '%s\\n' "$@" > "$STUB_OUT/codex-args3"`)
    await codexExecutor(cfg(), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 10_000, agent: { exec: false } })
    const args = readFileSync(join(out, 'codex-args3'), 'utf8').trim().split('\n')
    expect(args[args.indexOf('--sandbox') + 1]).toBe('read-only')
    expect(args).toContain('--skip-git-repo-check')
    expect(args.some((a) => a.startsWith('sandbox_workspace_write'))).toBe(false)
    const enabled = args.find((a) => a.startsWith('mcp_servers.yoda.enabled_tools='))!
    expect(enabled).toBe('mcp_servers.yoda.enabled_tools=["get_context_pack", "project_context", "search_knowledge", "post_progress", "infra_context", "get_infra_asset", "infra_graph"]')
  })
  it('adds core\'s web tools when the task allows the web', async () => {
    stub('codex', `printf '%s\\n' "$@" > "$STUB_OUT/codex-args4"`)
    await codexExecutor(cfg(), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 10_000, agent: { exec: false, web: true } })
    const args = readFileSync(join(out, 'codex-args4'), 'utf8').trim().split('\n')
    const enabled = args.find((a) => a.startsWith('mcp_servers.yoda.enabled_tools='))!
    expect(enabled).toBe('mcp_servers.yoda.enabled_tools=["get_context_pack", "project_context", "search_knowledge", "post_progress", "infra_context", "get_infra_asset", "infra_graph", "web_search", "fetch_url"]')
    // An operator's denial holds.
    await codexExecutor(cfg({ disallowedTools: ['mcp__yoda__web_search'] }), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 10_000, agent: { exec: false, web: true } })
    const again = readFileSync(join(out, 'codex-args4'), 'utf8').trim().split('\n').find((a) => a.startsWith('mcp_servers.yoda.enabled_tools='))!
    expect(again).toBe('mcp_servers.yoda.enabled_tools=["get_context_pack", "project_context", "search_knowledge", "post_progress", "infra_context", "get_infra_asset", "infra_graph", "fetch_url"]')
  })
})

describe('agent knowledge tools', () => {
  it('codex gets core\'s knowledge tools when the task hands back knowledge', async () => {
    stub('codex', `printf '%s\\n' "$@" > "$STUB_OUT/codex-args5"`)
    await codexExecutor(cfg(), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 10_000, agent: { exec: false, knowledge: true } })
    const enabled = readFileSync(join(out, 'codex-args5'), 'utf8').trim().split('\n').find((a) => a.startsWith('mcp_servers.yoda.enabled_tools='))!
    expect(enabled).toBe('mcp_servers.yoda.enabled_tools=["get_context_pack", "project_context", "search_knowledge", "post_progress", "infra_context", "get_infra_asset", "infra_graph", "write_knowledge", "list_stale_knowledge", "mark_knowledge_checked"]')
  })
  it('claude lifts only the fixed agent denials of the knowledge tools, never the operator\'s', () => {
    const plain = agentTools(cfg(), false)
    expect(plain.disallowed).toContain('mcp__yoda__write_knowledge')
    expect(plain.allowed).not.toContain('mcp__yoda__list_stale_knowledge')
    const k = agentTools(cfg(), false, false, true)
    expect(k.allowed).toEqual(expect.arrayContaining(['mcp__yoda__write_knowledge', 'mcp__yoda__list_stale_knowledge', 'mcp__yoda__mark_knowledge_checked']))
    expect(k.disallowed).not.toContain('mcp__yoda__write_knowledge')
    const denied = agentTools(cfg({ disallowedTools: ['mcp__yoda__write_knowledge'] }), false, false, true)
    expect(denied.allowed).not.toContain('mcp__yoda__write_knowledge')
    expect(denied.disallowed).toContain('mcp__yoda__write_knowledge')
  })
})

describe('agent write tasks (phase 5)', () => {
  it('claude may change files in the writable repo folder only; commits, pushes and branch changes stay denied', () => {
    const w = agentTools(cfg(), true, false, false, false, [], 'lab-report')
    expect(w.allowed).toEqual(expect.arrayContaining(['Write(./lab-report/**)', 'Edit(./lab-report/**)', 'MultiEdit(./lab-report/**)']))
    expect(w.allowed).not.toContain('Write(./out/**)')
    expect(w.disallowed).not.toContain('Edit')
    expect(w.disallowed).toEqual(expect.arrayContaining(['Bash(git commit:*)', 'Bash(git push:*)', 'Bash(git checkout:*)', 'Bash(git branch:*)', 'mcp__yoda__open_merge_request']))
    // Never its .git (the file git made, a nested one), even inside the folder it may change.
    expect(w.disallowed).toEqual(
      expect.arrayContaining(['Write(./lab-report/.git)', 'Write(./lab-report/.git/**)', 'Edit(./lab-report/.git/**)', 'MultiEdit(./lab-report/**/.git/**)']),
    )
    const ro = agentTools(cfg(), true)
    expect(ro.disallowed).toEqual(expect.arrayContaining(['Edit', 'Write', 'MultiEdit']))
  })
  it('an agent task runs with no SSH agent, askpass, credential helper or code-host token', async () => {
    stub('codex', `env > "$STUB_OUT/codex-env"`)
    const withCreds = { ...env(), SSH_AUTH_SOCK: '/tmp/agent.sock', GIT_ASKPASS: '/usr/local/bin/yoda-git-askpass', GITLAB_TOKEN: 'glpat', GIT_SSH_COMMAND: 'ssh -i key' }
    await codexExecutor(cfg(), { env: withCreds }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 10_000, agent: { exec: true, write: 'lab-report' } })
    const seen = Object.fromEntries(
      readFileSync(join(out, 'codex-env'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]),
    )
    for (const k of ['SSH_AUTH_SOCK', 'GIT_ASKPASS', 'GITLAB_TOKEN', 'GIT_SSH_COMMAND']) expect(seen[k], k).toBeUndefined()
    expect(seen).toMatchObject({
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_KEY_0: 'credential.helper',
      GIT_CONFIG_VALUE_0: '',
      GIT_CONFIG_KEY_1: 'core.askPass',
      GIT_CONFIG_KEY_2: 'core.sshCommand',
      GIT_CONFIG_VALUE_2: 'false',
    })
    // The MCP token is the one exception: codex reads it from its own variable.
    expect(seen.YODA_RUNNER_TOKEN).toBe(TOKEN)
    // ...for its MCP server only: the agent's shell commands never get it (security re-review N3).
  })
  it('codex works a write task in workspace-write', async () => {
    stub('codex', `printf '%s\\n' "$@" > "$STUB_OUT/codex-args-w"`)
    await codexExecutor(cfg(), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 10_000, agent: { exec: true, write: 'lab-report' } })
    const args = readFileSync(join(out, 'codex-args-w'), 'utf8').trim().split('\n')
    expect(args[args.indexOf('--sandbox') + 1]).toBe('workspace-write')
  })
  it('a codex code run keeps the runner token from the agent\'s shell commands (security re-review N3)', async () => {
    stub('codex', `printf '%s\\n' "$@" > "$STUB_OUT/codex-args-c"`)
    await codexExecutor(cfg(), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 10_000, code: { allow: [] } })
    const args = readFileSync(join(out, 'codex-args-c'), 'utf8').trim().split('\n')
    expect(args).toContain('shell_environment_policy.exclude=["YODA_RUNNER_TOKEN"]')
    expect(args).toContain('mcp_servers.yoda.bearer_token_env_var="YODA_RUNNER_TOKEN"')
  })
})

describe('missing executor binary', () => {
  it('claude and codex report notStarted when the command is not on PATH', async () => {
    const noPath = { ...process.env, PATH: join(tmp.dir, 'empty-bin') }
    const input = { dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 10_000 }
    const c = await claudeExecutor(cfg(), { env: noPath }).run(input)
    expect(c).toMatchObject({ ok: false, notStarted: true })
    expect(c.summary).toContain('ENOENT')
    expect(await codexExecutor(cfg(), { env: noPath }).run(input)).toMatchObject({ ok: false, notStarted: true })
  })
})

describe('codex executor', () => {
  it('configures the MCP server with -c overrides, keeps the token out of argv and reads the last message', async () => {
    stub(
      'codex',
      `printf '%s\\n' "$@" > "$STUB_OUT/codex-args"
cat > "$STUB_OUT/codex-stdin"
printf '%s' "$YODA_RUNNER_TOKEN" > "$STUB_OUT/codex-token-env"
last=""
prev=""
for a in "$@"; do
  if [ "$prev" = "--output-last-message" ]; then last="$a"; fi
  prev="$a"
done
printf 'Did it.' > "$last"
echo '{"type":"thread.started","thread_id":"t"}'
echo '{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":4,"output_tokens":3}}'
echo '{"type":"turn.completed","usage":{"input_tokens":5,"cached_input_tokens":0,"output_tokens":2}}'`,
    )
    const r = await codexExecutor(cfg(), { env: env() }).run({ dir: clone, prompt: 'do it', mcpConfigPath: '/unused', timeoutMs: 10_000 })
    expect(r).toEqual({ ok: true, summary: 'Did it.', needsHuman: false, usage: { model: 'codex', inputTokens: 15, outputTokens: 5 } })
    const args = readFileSync(join(out, 'codex-args'), 'utf8').trim().split('\n')
    expect(args[0]).toBe('exec')
    expect(args).toContain('mcp_servers.yoda.url="http://core.invalid/base/mcp"')
    expect(args).toContain('mcp_servers.yoda.bearer_token_env_var="YODA_RUNNER_TOKEN"')
    expect(args).toContain(
      'mcp_servers.yoda.enabled_tools=["get_context_pack", "project_context", "search_knowledge", "write_knowledge", "post_progress", "ask_human", "infra_context", "get_infra_asset", "infra_graph"]',
    )
    expect(args.at(-1)).toBe('-')
    expect(args.join(' ')).not.toContain(TOKEN)
    expect(readFileSync(join(out, 'codex-stdin'), 'utf8')).toBe('do it')
    expect(readFileSync(join(out, 'codex-token-env'), 'utf8')).toBe(TOKEN)
  })
})

describe('codex session steps', () => {
  it('turns codex exec --json item events into steps and ends with the last message', async () => {
    const events = [
      { type: 'thread.started', thread_id: 't' },
      { type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: 'I will run the tests.' } },
      { type: 'item.started', item: { id: 'i1', type: 'command_execution', command: 'bash -lc "npm test"', status: 'in_progress' } },
      { type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: 'bash -lc "npm test"', aggregated_output: 'ok 3 tests', exit_code: 0, status: 'completed' } },
      { type: 'item.completed', item: { id: 'i2', type: 'file_change', changes: [{ path: 'src/a.ts', kind: 'update' }], status: 'completed' } },
      { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
    ]
    const file = join(out, 'codex-stream.jsonl')
    writeFileSync(file, events.map((e) => JSON.stringify(e)).join('\n') + '\n{oops\n')
    stub(
      'codex',
      `cat > /dev/null
last=""; prev=""
for a in "$@"; do if [ "$prev" = "--output-last-message" ]; then last="$a"; fi; prev="$a"; done
printf 'All green.' > "$last"
cat "${file}"`,
    )
    const steps: unknown[] = []
    const r = await codexExecutor(cfg(), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 10_000, onSession: (s) => steps.push(s) })
    expect(r).toMatchObject({ ok: true, summary: 'All green.' })
    expect(steps).toEqual([
      { kind: 'text', text: 'I will run the tests.' },
      { kind: 'tool_call', tool: 'shell', text: 'bash -lc "npm test"' },
      { kind: 'tool_result', tool: 'shell', ok: true, text: 'exit 0\nok 3 tests' },
      { kind: 'tool_call', tool: 'file_change', text: 'update src/a.ts' },
      { kind: 'result', text: 'All green.', ok: true },
    ])
  })
})

describe('fake executor', () => {
  it('runs the supplied function', async () => {
    const ex = fakeExecutor(async ({ dir }) => ({ ok: true, summary: `worked in ${dir}`, needsHuman: false }))
    expect(ex.name).toBe('fake')
    expect(await ex.run({ dir: '/w', prompt: 'p', mcpConfigPath: '/x', timeoutMs: 1000 })).toEqual({
      ok: true,
      summary: 'worked in /w',
      needsHuman: false,
    })
  })

  it('by default appends a line to README.md and commits', async () => {
    const before = git(clone, 'rev-parse', 'HEAD')
    const r = await fakeExecutor().run({ dir: clone, prompt: 'p', mcpConfigPath: '/x', timeoutMs: 10_000 })
    expect(r.ok).toBe(true)
    expect(git(clone, 'rev-list', '--count', `${before}..HEAD`)).toBe('1')
    expect(readFileSync(join(clone, 'README.md'), 'utf8')).toMatch(/yoda fake runner/)
  })

  it('createExecutor picks by config', () => {
    expect(createExecutor(cfg({ executor: 'claude' })).name).toBe('claude')
    expect(createExecutor(cfg({ executor: 'codex' })).name).toBe('codex')
    expect(createExecutor(cfg({ executor: 'fake' })).name).toBe('fake')
  })
})

describe('childEnv', () => {
  it('drops the runner token, config path and git push credentials', () => {
    const env = childEnv({ PATH: '/bin', YODA_RUNNER_TOKEN: 'x', YODA_RUNNER_CONFIG: 'y', YODA_GIT_USERNAME: 'u', YODA_GIT_PASSWORD: 'p' })
    expect(env).toEqual({ PATH: '/bin' })
  })
})
